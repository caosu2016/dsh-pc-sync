import assert from 'node:assert/strict';
import test from 'node:test';
import {
  hasUnfinishedTurn,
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

test('unfinished turn detection only waits while a turn is open', () => {
  const start = { type: 'turn/start', seq: 0, time: 1000, data: { turn: 1 } };
  const end = { type: 'turn/end', seq: 1, time: 1001, data: { turn: 1, reason: { kind: 'completed' } } };
  assert.equal(hasUnfinishedTurn([start]), true);
  assert.equal(hasUnfinishedTurn([start, end]), false);
  assert.equal(hasUnfinishedTurn([start, end, { ...start, seq: 2 }]), true);
  assert.equal(hasUnfinishedTurn([]), false);
});
