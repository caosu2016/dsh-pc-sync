import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { SessionWorkerClient } from '../lib/session-worker-client.js';
import { openStoredSessionStream, writeSnapshotV2 } from '../lib/session-stream.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pc-sync-worker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function ev(seq, type = 'user/message', text = `m${seq}`, extra = {}) {
  return { type, seq, time: 1000 + seq, data: { text }, ...extra };
}

function writeV4(file, header, events, frames = []) {
  const chunks = [zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'session', ...header })}\n`))];
  if (frames.length === 0) frames = events.length ? [events] : [];
  for (const frame of frames) {
    chunks.push(zstdCompressSync(Buffer.from(`${frame.map((event) => JSON.stringify(event)).join('\n')}\n`)));
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat(chunks));
}

async function makeRemote(root, id, events, header = {}) {
  const meta = await writeSnapshotV2({
    directory: path.join(root, `${id}.v2`),
    sessionId: id,
    header: { version: 4, id, createdAt: 1, cwd: root, isSeeded: false, ...header },
    inheritedEventCount: 0,
    events,
    exportedBy: 'remote-device',
  });
  return { format: 'v2', file: path.join(root, `${id}.v2`, 'meta.json'), expectedEventDigest: meta.eventDigest };
}

function readNdjson(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('the session worker produces append, import, skip, UI-only and branch-copy plans', async (t) => {
  const root = tempDir(t);
  const client = new SessionWorkerClient();
  t.after(() => client.close());
  const base = [ev(0), ev(1, 'assistant/message'), ev(2)];
  const extended = [...base, ev(3)];

  // local prefix -> append only the new tail
  {
    const header = { version: 4, id: 'session-s1', createdAt: 1, cwd: root, isSeeded: false };
    const localFile = path.join(root, 'local-s1.v4.zst');
    writeV4(localFile, header, base);
    const remote = await makeRemote(root, 'session-s1', extended, header);
    const outputFile = path.join(root, 'append.ndjson');
    const plan = await client.request('plan-remote', {
      remote,
      pathMappings: [],
      local: { id: 'session-s1', file: localFile, eventCount: 3, inheritedEventCount: 0 },
      branchCopies: [],
      outputFile,
    });
    assert.equal(plan.action, 'append');
    assert.equal(plan.tailIndex, 3);
    assert.equal(plan.targetId, 'session-s1');
    assert.equal(plan.eventCount, 1);
    assert.deepEqual(readNdjson(outputFile), [ev(3)]);

    const appended = await client.request('append-native', {
      targetFile: localFile,
      eventsFile: outputFile,
      expectedEventCount: 3,
      expectedInheritedEventCount: 0,
      expectedStat: { size: plan.targetStat.size, mtimeMs: plan.targetStat.mtimeMs },
    });
    assert.equal(appended.appendedEvents, 1);
    assert.equal(appended.finalEventCount, 4);
    const reread = await openStoredSessionStream(localFile);
    const replay = [];
    for await (const event of reread.events) replay.push(event);
    assert.deepEqual(replay, extended);

    await assert.rejects(
      client.request('append-native', {
        targetFile: localFile,
        eventsFile: outputFile,
        expectedEventCount: 3,
        expectedInheritedEventCount: 0,
        expectedStat: { size: plan.targetStat.size, mtimeMs: plan.targetStat.mtimeMs },
      }),
      /规划后发生变化/,
    );
  }

  // no local copy -> full import
  {
    const remote = await makeRemote(root, 'session-s2', extended);
    const outputFile = path.join(root, 'import.ndjson');
    const plan = await client.request('plan-remote', {
      remote,
      pathMappings: [],
      local: null,
      branchCopies: [],
      outputFile,
    });
    assert.equal(plan.action, 'import');
    assert.equal(plan.targetId, 'session-s2');
    assert.equal(plan.eventCount, 4);
    assert.equal(plan.isBranch, false);
    assert.deepEqual(readNdjson(outputFile), extended);
  }

  // remote shorter than local -> contained, skip
  {
    const header = { version: 4, id: 'session-s3', createdAt: 1, cwd: root, isSeeded: false };
    const localFile = path.join(root, 'local-s3.v4.zst');
    writeV4(localFile, header, extended);
    const remote = await makeRemote(root, 'session-s3', base);
    const plan = await client.request('plan-remote', {
      remote,
      pathMappings: [],
      local: { id: 'session-s3', file: localFile, eventCount: 4, inheritedEventCount: 0 },
      branchCopies: [],
      outputFile: path.join(root, 'contained.ndjson'),
    });
    assert.equal(plan.action, 'skip-contained');
  }

  // title-only local event must not manufacture a branch
  {
    const localEvents = [
      ev(0, 'session/title', 'renamed'),
      { ...ev(0), seq: 1, time: 2000 },
      { ...ev(1, 'assistant/message'), seq: 2, time: 2001, data: { ...ev(1).data, text: 'm1' } },
    ];
    const remoteEvents = [ev(0), ev(1, 'assistant/message')];
    const header = { version: 4, id: 'session-s4', createdAt: 1, cwd: root, isSeeded: false };
    const localFile = path.join(root, 'local-s4.v4.zst');
    writeV4(localFile, header, localEvents);
    const remote = await makeRemote(root, 'session-s4', remoteEvents);
    const plan = await client.request('plan-remote', {
      remote,
      pathMappings: [],
      local: { id: 'session-s4', file: localFile, eventCount: 3, inheritedEventCount: 0 },
      branchCopies: [],
      outputFile: path.join(root, 'ui-only.ndjson'),
    });
    assert.equal(plan.action, 'skip-ui-differs');
    assert.match(plan.warning, /只有标题或界面设置不同/);
  }

  // missing inherited seed marker: append one at the end and report the new cut
  {
    const header = { version: 4, id: 'session-seeded', createdAt: 1, cwd: root, isSeeded: true };
    const remote = await makeRemote(root, 'session-seeded', [ev(0), ev(1, 'assistant/message')], header);
    const outputFile = path.join(root, 'seeded.ndjson');
    const plan = await client.request('plan-remote', {
      remote,
      pathMappings: [],
      local: null,
      branchCopies: [],
      outputFile,
    });
    assert.equal(plan.action, 'import');
    assert.equal(plan.inheritedEventCount, 2);
    assert.equal(plan.eventCount, 3);
    const written = readNdjson(outputFile);
    assert.deepEqual(written.slice(0, 2), [ev(0), ev(1, 'assistant/message')]);
    assert.equal(written[2].type, 'session/end-seed');
    assert.equal(written[2].data.inherited, true);
    assert.equal(written[2].seq, 2);
  }

  // true divergence -> branch import with a fresh target id; delivery marker is rewritten
  {
    const delivery = {
      type: 'session-log-deepseek/delivery-accepted',
      seq: 0,
      time: 1000,
      data: { sessionFormatVersion: 4, sessionId: 'session-diverged' },
    };
    const header = { version: 4, id: 'session-diverged', createdAt: 1, cwd: root, isSeeded: false };
    const localFile = path.join(root, 'local-diverged.v4.zst');
    writeV4(localFile, header, [delivery, ev(1, 'assistant/message', 'local answer')]);
    const remoteEvents = [delivery, ev(1, 'assistant/message', 'remote answer'), ev(2)];
    const remote = await makeRemote(root, 'session-diverged', remoteEvents, header);
    const outputFile = path.join(root, 'branch-import.ndjson');
    const plan = await client.request('plan-remote', {
      remote,
      pathMappings: [],
      local: { id: 'session-diverged', file: localFile, eventCount: 2, inheritedEventCount: 0 },
      branchCopies: [],
      newBranchTargetId: 'session-new-branch',
      outputFile,
    });
    assert.equal(plan.action, 'import');
    assert.equal(plan.isBranch, true);
    assert.equal(plan.branchFrom, 'session-diverged');
    assert.equal(plan.targetId, 'session-new-branch');
    const written = readNdjson(outputFile);
    assert.equal(written.length, 3);
    assert.equal(written[0].data.sessionId, 'session-new-branch');
  }

  // no same-ID local, but an existing branch copy can be extended in place
  {
    const header = { version: 4, id: 'session-parent', createdAt: 1, cwd: root, isSeeded: false };
    const copyHeader = { ...header, id: 'session-copy', parentSession: 'session-parent' };
    const copyFile = path.join(root, 'copy.v4.zst');
    writeV4(copyFile, copyHeader, base);
    const remote = await makeRemote(root, 'session-parent', extended, header);
    const outputFile = path.join(root, 'branch-copy.ndjson');
    const plan = await client.request('plan-remote', {
      remote,
      pathMappings: [],
      local: null,
      branchCopies: [{ id: 'session-copy', file: copyFile, eventCount: 3, inheritedEventCount: 0, parentSession: 'session-parent' }],
      outputFile,
    });
    assert.equal(plan.action, 'append');
    assert.equal(plan.targetKind, 'branch-copy');
    assert.equal(plan.targetId, 'session-copy');
    assert.equal(plan.eventCount, 1);
    assert.deepEqual(readNdjson(outputFile), [ev(3)]);
  }
});

test('the worker summarizes a v1 snapshot and reports stored-digest mismatches', async (t) => {
  const root = tempDir(t);
  const client = new SessionWorkerClient();
  t.after(() => client.close());
  const id = 'session-v1';
  const events = [ev(0), ev(1)];
  const snapshot = {
    schemaVersion: 1,
    sessionId: id,
    header: { version: 4, id, createdAt: 1, cwd: 'C:\\Old\\root', isSeeded: false },
    inheritedEventCount: 0,
    events,
  };
  const file = path.join(root, 'old.json');
  fs.writeFileSync(file, JSON.stringify(snapshot));
  const mapped = await client.request('summarize-remote', {
    snapshot: { format: 'v1', file, expectedEventDigest: 'wrong' },
    pathMappings: [{ from: 'C:\\Old\\root', to: root }],
  });
  assert.equal(mapped.header.cwd, root);
  assert.equal(mapped.eventCount, 2);
  assert.equal(mapped.storedDigestMatchesExpected, false);
  assert.equal(mapped.storedDigestMatchesMeta, true);
});

test('the worker trims only trailing bare end-seeds before a native append', async (t) => {
  const root = tempDir(t);
  const client = new SessionWorkerClient();
  t.after(() => client.close());
  const header = { version: 4, id: 'session-trim', createdAt: 1, cwd: root, isSeeded: false };
  const bare = { type: 'session/end-seed', seq: 2, time: 1002, data: {} };
  const localEvents = [ev(0), ev(1, 'assistant/message'), bare];
  const remoteEvents = [ev(0), ev(1, 'assistant/message'), ev(2), ev(3, 'assistant/message')];
  const localFile = path.join(root, 'local-trim.v4.zst');
  writeV4(localFile, header, localEvents);
  const remote = await makeRemote(root, 'session-trim', remoteEvents, header);
  const outputFile = path.join(root, 'trim-append.ndjson');
  const plan = await client.request('plan-remote', {
    remote,
    pathMappings: [],
    local: { id: 'session-trim', file: localFile, eventCount: 3, inheritedEventCount: 0 },
    branchCopies: [],
    outputFile,
  });
  assert.equal(plan.action, 'append');
  assert.equal(plan.trimTrailingBareEndSeeds, 1);
  assert.equal(plan.tailIndex, 2);
  assert.equal(plan.eventCount, 2);
  assert.deepEqual(readNdjson(outputFile), [ev(2), ev(3, 'assistant/message')]);

  const native = await client.request('append-native', {
    targetFile: localFile,
    eventsFile: outputFile,
    expectedEventCount: plan.tailIndex,
    expectedInheritedEventCount: 0,
    expectedStat: { size: plan.targetStat.size, mtimeMs: plan.targetStat.mtimeMs },
    trimTrailingBareEndSeeds: plan.trimTrailingBareEndSeeds,
  });
  assert.equal(native.appendedEvents, 2);
  assert.equal(native.finalEventCount, 4);
  const stream = await openStoredSessionStream(localFile);
  const replay = [];
  for await (const event of stream.events) replay.push(event);
  assert.deepEqual(replay, remoteEvents);
});
