import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import {
  SessionSummaryAccumulator,
  openSnapshotV2Stream,
  openStoredSessionStream,
  writeSnapshotV2,
} from '../lib/session-stream.js';
import {
  canonicalJsonDigest,
  conversationLineageDigest,
  eventsDigest,
  lineageEventsDigest,
} from '../lib/util.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pc-sync-stream-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeV4Log(file, header, eventFrames) {
  const frames = [zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'session', ...header })}\n`))];
  for (const frame of eventFrames) {
    frames.push(zstdCompressSync(Buffer.from(`${frame.map((event) => JSON.stringify(event)).join('\n')}\n`)));
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat(frames));
}

test('a streaming v4 log read expands packed source ranges and matches legacy digests', async (t) => {
  const root = tempDir(t);
  const file = path.join(root, 'session.v4.jsonl.zstd');
  const header = {
    version: 4,
    id: 'session-stream',
    createdAt: 1,
    cwd: root,
    isSeeded: false,
  };
  const packed = {
    type: 'assistant/message',
    seq: 3,
    time: 40,
    data: { text: 'packed sources' },
    sourceEventSeqs: [0, [1, 2]],
  };
  const rawFrames = [
    [
      { type: 'user/message', seq: 0, time: 10, data: { text: 'first' } },
      { type: 'user/message', seq: 1, time: 20, data: { text: 'second' } },
      { type: 'assistant/message', seq: 2, time: 30, data: { text: 'third' } },
    ],
    [packed],
  ];
  writeV4Log(file, header, rawFrames);
  const expanded = [rawFrames[0][0], rawFrames[0][1], rawFrames[0][2], { ...packed, sourceEventSeqs: [0, 1, 2] }];

  const stream = await openStoredSessionStream(file);
  assert.deepEqual(stream.header, header);
  const events = [];
  for await (const event of stream.events) events.push(event);
  assert.deepEqual(events, expanded);
  assert.equal(stream.inheritedEventCount, 0);

  const acc = new SessionSummaryAccumulator();
  for (const event of events) acc.add(event);
  const summary = acc.finish();
  assert.equal(summary.eventCount, 4);
  assert.equal(summary.eventDigest, eventsDigest(events));
  assert.equal(summary.lineageDigest, lineageEventsDigest(events));
  assert.equal(summary.conversationDigest, conversationLineageDigest(events));
  assert.equal(summary.eventDigest, canonicalJsonDigest(events));
  assert.equal(summary.hasConversationContent, true);
  assert.equal(summary.hasUnfinishedTurn, false);
  assert.equal(summary.latestEventTime, 40);
});

test('a streaming v4 log records the inherited seed marker and unfinished turn state', async (t) => {
  const root = tempDir(t);
  const file = path.join(root, 'session.v4.jsonl.zstd');
  const header = {
    version: 4,
    id: 'session-seeded',
    createdAt: 1,
    cwd: root,
    isSeeded: true,
    parentSession: 'session-parent',
  };
  const events = [
    { type: 'user/message', seq: 0, time: 1, data: { text: 'inherited' } },
    { type: 'session/end-seed', seq: 1, time: 2, data: { inherited: true } },
    { type: 'turn/start', seq: 2, time: 3, data: { turn: 1 } },
  ];
  writeV4Log(file, header, [events]);
  const stream = await openStoredSessionStream(file);
  const read = [];
  for await (const event of stream.events) read.push(event);
  assert.equal(stream.inheritedEventCount, 1);
  assert.equal(read.length, 3);
  const acc = new SessionSummaryAccumulator();
  for (const event of read) acc.add(event);
  const summary = acc.finish();
  assert.equal(summary.hasUnfinishedTurn, true);
});

test('v2 snapshots round-trip events across bounded compressed shards', async (t) => {
  const root = tempDir(t);
  const events = [];
  let seed = 123456789;
  for (let index = 0; index < 80; index += 1) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    events.push({
      type: 'assistant/message',
      seq: index,
      time: 1000 + index,
      data: { text: `${index}:${seed.toString(36).repeat(12)}`, nested: { list: [index, seed % 7, true, null] } },
    });
  }
  const header = { version: 4, id: 'session-v2', createdAt: 1, cwd: root, isSeeded: false };
  const directory = path.join(root, 'snapshot.v2');
  const meta = await writeSnapshotV2({
    directory,
    sessionId: 'session-v2',
    header,
    inheritedEventCount: 0,
    events: events[Symbol.asyncIterator] ? (async function* () { yield* events; })() : events,
    workspaceKey: 'ws-key',
    exportedBy: 'device-test',
    exportedAt: '2026-12-29T00:00:00.000Z',
    maxShardBytes: 1024,
    batchEvents: 5,
    batchBytes: 1024 * 1024,
  });
  assert.equal(meta.snapshotVersion, 2);
  assert.equal(meta.eventCount, events.length);
  assert.equal(meta.eventDigest, eventsDigest(events));
  assert.equal(meta.lineageDigest, lineageEventsDigest(events));
  assert.equal(meta.conversationDigest, conversationLineageDigest(events));
  assert.ok(meta.shards.length >= 2, `expected multiple shards, got ${meta.shards.length}`);
  for (const shard of meta.shards) {
    const file = path.join(directory, shard.file);
    assert.equal(fs.statSync(file).size, shard.bytes);
    assert.ok(shard.bytes <= 32 * 1024 * 1024);
  }
  assert.equal(fs.existsSync(path.join(directory, 'meta.json')), true);

  const opened = await openSnapshotV2Stream(path.join(directory, 'meta.json'));
  assert.deepEqual(opened.header, header);
  const read = [];
  for await (const event of opened.events) read.push(event);
  assert.deepEqual(read, events);
});

test('a truncated v2 snapshot event count is rejected', async (t) => {
  const root = tempDir(t);
  const events = [
    { type: 'user/message', seq: 0, time: 1, data: { text: 'one' } },
    { type: 'assistant/message', seq: 1, time: 2, data: { text: 'two' } },
  ];
  const directory = path.join(root, 'snapshot.v2');
  await writeSnapshotV2({
    directory,
    sessionId: 'session-short',
    header: { version: 4, id: 'session-short', createdAt: 1, isSeeded: false },
    events,
  });
  const metaFile = path.join(directory, 'meta.json');
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  meta.eventCount = 3;
  fs.writeFileSync(metaFile, JSON.stringify(meta));
  const opened = await openSnapshotV2Stream(metaFile);
  await assert.rejects(async () => {
    for await (const _event of opened.events) { /* drain */ }
  }, /事件数不符/);
});
