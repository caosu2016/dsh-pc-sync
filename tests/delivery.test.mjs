import assert from 'node:assert/strict';
import test from 'node:test';
import {
  conversationLineageDigest,
  hasConversationContent,
  hasUnfinishedTurn,
  isConversationLineagePrefix,
  isLineagePrefix,
  lineageEventsDigest,
  lineagePrefixRawLength,
  rewriteDeliverySessionIds,
} from '../lib/util.js';

function delivery(seq, sessionId) {
  return {
    type: 'session-log-deepseek/delivery-accepted',
    seq,
    time: 1000 + seq,
    data: { sessionFormatVersion: 4, throughSeq: seq - 1, sessionId },
  };
}

test('copied sessions rewrite only own-generation delivery markers', () => {
  const events = [delivery(0, 'session-parent'), delivery(1, 'session-parent'), delivery(2, 'session-other')];
  const rewritten = rewriteDeliverySessionIds(events, 1, 'session-copy');
  assert.equal(rewritten[0].data.sessionId, 'session-parent');
  assert.equal(rewritten[1].data.sessionId, 'session-copy');
  assert.equal(rewritten[2].data.sessionId, 'session-copy');
  assert.equal(events[1].data.sessionId, 'session-parent');
});

test('lineage comparisons ignore the local Session id but still compare everything else', () => {
  const original = [delivery(0, 'session-original')];
  const copy = [delivery(0, 'session-copy')];
  assert.equal(lineageEventsDigest(original), lineageEventsDigest(copy));
  assert.equal(isLineagePrefix(original, copy), true);
  const changed = [{ ...copy[0], data: { ...copy[0].data, throughSeq: 9 } }];
  assert.notEqual(lineageEventsDigest(original), lineageEventsDigest(changed));
});

test('a bare end-seed appended by DSH does not change lineage identity', () => {
  const content = [delivery(0, 'session-original')];
  const appended = [...content, { type: 'session/end-seed', seq: 1, time: 1001, data: {} }];
  assert.equal(lineageEventsDigest(content), lineageEventsDigest(appended));
  assert.equal(isLineagePrefix(content, appended), true);
  assert.equal(lineagePrefixRawLength(content, appended), content.length);
  const advanced = [...content, { type: 'user/message', seq: 1, time: 1002, data: {} }];
  assert.notEqual(lineageEventsDigest(content), lineageEventsDigest(advanced));
  assert.equal(isLineagePrefix(content, advanced), true);
});

test('live-append receipt timestamps do not make the same conversation look forked', () => {
  const original = [
    delivery(0, 'session-original'),
    { type: 'user/message', seq: 1, time: 1001, data: { role: 'user', content: [{ type: 'text', text: 'hello' }] }, surfaceOp: 'append' },
  ];
  const liveAppended = original.map((event) => ({ ...event, time: event.time + 500_000 }));
  assert.equal(lineageEventsDigest(original), lineageEventsDigest(liveAppended));
  assert.equal(conversationLineageDigest(original), conversationLineageDigest(liveAppended));
  assert.equal(isLineagePrefix(original, liveAppended), true);
  assert.equal(isLineagePrefix(liveAppended, original), true);
  assert.equal(isConversationLineagePrefix(original, liveAppended), true);

  // An actual payload change at the same timestamp offset is still a fork.
  const changed = [{ ...liveAppended[0] }, { ...liveAppended[1], data: { ...liveAppended[1].data, content: [{ type: 'text', text: 'different' }] } }];
  assert.notEqual(lineageEventsDigest(original), lineageEventsDigest(changed));
  assert.equal(isLineagePrefix(original, changed), false);
});

test('a prefix already ending in a bare end-seed keeps its full raw length', () => {
  const content = [delivery(0, 'session-original')];
  const restored = [...content, { type: 'session/end-seed', seq: 1, time: 1001, data: {} }];
  const remote = [
    ...restored,
    { type: 'user/message', seq: 2, time: 1002, data: { role: 'user', content: [{ type: 'text', text: 'next' }] }, surfaceOp: 'append' },
  ];
  assert.equal(lineagePrefixRawLength(restored, remote), restored.length);
  const receiptTimes = restored.map((event) => ({ ...event, time: event.time + 20_000 }));
  assert.equal(lineagePrefixRawLength(receiptTimes, [...receiptTimes, remote[2]]), restored.length);
  // If the remote has already advanced past a marker that exists only in
  // local storage, alignment must fail instead of copying that marker again.
  const withoutMarker = [content[0], remote[2]];
  assert.equal(lineagePrefixRawLength(restored, withoutMarker), content.length);
});

test('unfinished turn detection only waits while a turn is open', () => {
  const start = { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } };
  const end = { type: 'turn/end', seq: 1, time: 1001, data: { turn: 1, reason: { kind: 'completed' } } };
  assert.equal(hasUnfinishedTurn([start]), true);
  assert.equal(hasUnfinishedTurn([start, end]), false);
  assert.equal(hasUnfinishedTurn([start, end, { ...start, seq: 2 }]), true);
  assert.equal(hasUnfinishedTurn([]), false);
});

test('UI-only session changes do not make two copies look like a conversation fork', () => {
  const message = (seq, text) => ({
    type: 'user/message',
    seq,
    time: 2000 + seq,
    data: { role: 'user', content: [{ type: 'text', text }] },
  });
  const base = [message(0, 'hello'), message(1, 'continued')];
  const metadataEvents = [
    { type: 'session/title', seq: 2, time: 3000, data: { title: 'renamed', messageSeqs: [], source: { kind: 'user' } } },
    { type: 'session/title-llm-request', seq: 2, time: 3000, data: {} },
    { type: 'model/selection', seq: 2, time: 3000, data: { provider: 'p', model: 'm' } },
    { type: 'agent-preset/selected', seq: 2, time: 3000, data: { agentPreset: 'standard' } },
    { type: 'permission/preset', seq: 2, time: 3000, data: { preset: 'workspace-write' } },
    { type: 'sandbox/mode', seq: 2, time: 3000, data: { mode: 'workspace-write' } },
    { type: 'approval/policy', seq: 2, time: 3000, data: { policy: 'ask' } },
    { type: 'session/end-seed', seq: 2, time: 3000, data: {} },
  ];
  for (const metadata of metadataEvents) {
    const withLocalSetting = [...base, metadata];
    assert.equal(conversationLineageDigest(withLocalSetting), conversationLineageDigest(base), metadata.type);
    if (metadata.type !== 'session/end-seed') {
      assert.equal(isLineagePrefix(withLocalSetting, base), false, metadata.type);
    }
    assert.equal(isConversationLineagePrefix(withLocalSetting, base), true, metadata.type);
    const advanced = [...base, message(3, 'more content')];
    assert.equal(isConversationLineagePrefix(withLocalSetting, advanced), true, metadata.type);
    assert.equal(isConversationLineagePrefix(advanced, withLocalSetting), false, metadata.type);
  }
  const changed = [...base.slice(0, 1), message(1, 'different content')];
  assert.equal(isConversationLineagePrefix(base, changed), false);
  assert.equal(isConversationLineagePrefix(changed, base), false);

  // Inserting a title on one PC shifts every later local seq by one. The same
  // subsequent message is still the same conversation content, not a fork.
  const direct = [...base, message(2, 'same next message'), delivery(3, 'session-original')];
  const titleShifted = [
    ...base,
    { type: 'session/title', seq: 2, time: 3000, data: { title: 'renamed', messageSeqs: [], source: { kind: 'user' } } },
    { ...message(3, 'same next message'), time: direct[2].time },
    delivery(4, 'session-original'),
  ];
  assert.equal(conversationLineageDigest(direct), conversationLineageDigest(titleShifted));
  assert.equal(isConversationLineagePrefix(direct, titleShifted), true);
  const actualFork = [...titleShifted.slice(0, 3), message(3, 'different next message'), delivery(4, 'session-original')];
  assert.equal(isConversationLineagePrefix(direct, actualFork), false);
  assert.equal(isConversationLineagePrefix(actualFork, direct), false);
});

test('blank session shells are not treated as conversation content', () => {
  const setup = [
    { type: 'permission/preset', seq: 0, time: 1, data: { preset: 'workspace-write' } },
    { type: 'sandbox/mode', seq: 1, time: 2, data: { mode: 'workspace-write' } },
    { type: 'approval/policy', seq: 2, time: 3, data: { policy: 'ask' } },
    { type: 'session/title', seq: 3, time: 4, data: { title: 'unnamed', messageSeqs: [], source: { kind: 'user' } } },
    { type: 'session/end-seed', seq: 4, time: 5, data: {} },
  ];
  assert.equal(hasConversationContent(setup), false);
  assert.equal(hasConversationContent([]), false);
  assert.equal(hasConversationContent([...setup, {
    type: 'user/message', seq: 5, time: 6, data: { role: 'user', content: [{ type: 'text', text: 'hello' }] },
  }]), true);
  assert.equal(hasConversationContent([{ type: 'assistant/message', seq: 0, time: 1, data: {} }]), true);
});

test('a missing ignorable envelope marker on a plugin record does not make a fork', () => {
  const pluginRecord = {
    type: 'plugin:translator/request',
    seq: 0,
    time: 1_700_000_000_000,
    data: { requestSeq: 0, text: '同一个问题' },
    ignorable: true,
  };
  const missingMarker = { ...pluginRecord };
  delete missingMarker.ignorable;
  assert.equal(lineageEventsDigest([pluginRecord]), lineageEventsDigest([missingMarker]));
  assert.equal(conversationLineageDigest([pluginRecord]), conversationLineageDigest([missingMarker]));
  assert.equal(isLineagePrefix([pluginRecord], [missingMarker]), true);
  assert.equal(isConversationLineagePrefix([pluginRecord], [missingMarker]), true);

  const changed = [{ ...missingMarker, data: { requestSeq: 0, text: '不同的问题' } }];
  assert.notEqual(lineageEventsDigest([pluginRecord]), lineageEventsDigest(changed));
  assert.equal(isLineagePrefix([pluginRecord], changed), false);
});

test('lineage comparisons tolerate equivalent Windows path escaping from different sync generations', () => {
  const pathAtDepth = (depth) => `C:${'\\'.repeat(depth)}Users${'\\'.repeat(depth)}admin${'\\'.repeat(depth)}out.txt`;
  const event = (seq, path) => ({
    type: 'tool/call',
    seq,
    time: 1_700_000_000_000 + seq,
    data: { turn: 1, step: 1, callId: 'call-1', name: 'read_file', arguments: JSON.stringify({ file_path: path }) },
  });
  const oldDeep = [event(0, pathAtDepth(4))];
  const migratedShallow = [event(0, pathAtDepth(2))];
  const forwardSlash = [event(0, pathAtDepth(2).replaceAll('\\', '/'))];
  assert.equal(lineageEventsDigest(oldDeep), lineageEventsDigest(migratedShallow));
  assert.equal(lineageEventsDigest(oldDeep), lineageEventsDigest(forwardSlash));
  assert.equal(isLineagePrefix(oldDeep, migratedShallow), true);
  assert.equal(conversationLineageDigest(oldDeep), conversationLineageDigest(migratedShallow));
  assert.equal(isConversationLineagePrefix(oldDeep, forwardSlash), true);
  // Only separator encoding differs; a real path change still differs.
  const moved = [event(0, pathAtDepth(4).replace('out.txt', 'other.txt'))];
  assert.notEqual(lineageEventsDigest(oldDeep), lineageEventsDigest(moved));
  assert.equal(isLineagePrefix(oldDeep, moved), false);
});
