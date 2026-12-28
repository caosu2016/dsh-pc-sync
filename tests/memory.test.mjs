import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SyncEngine } from '../lib/sync-engine.js';
import {
  canonicalJson,
  eventsDigest,
  isEventsPrefix,
  isLineagePrefix,
  sha256Text,
} from '../lib/util.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pc-sync-memory-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function engineFor(dataDir, adapter = {}) {
  return new SyncEngine({
    adapter: {
      isAnySessionRunning: () => false,
      ...adapter,
    },
    dataDir,
    gitPath: 'git',
  });
}

test('streaming digest and prefix checks match the legacy canonical-JSON semantics', () => {
  const events = [
    { type: 'user/message', seq: 0, time: 1, data: { text: 'a\\b', list: [1, 'x', true, undefined], z: null } },
    { type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
  ];
  assert.equal(eventsDigest(events), sha256Text(canonicalJson(events)));
  assert.equal(isEventsPrefix(events.slice(0, 1), events), true);
  assert.equal(isEventsPrefix([{ ...events[1] }], events), false);
  assert.equal(isLineagePrefix(events, events), true);
});

test('remote index reads headers only and never opens tombstoned or ignored snapshots', (t) => {
  const root = tempDir(t);
  const repo = path.join(root, 'sessions-repo');
  const deviceDir = path.join(repo, 'devices', 'device-a');
  const sessionsDir = path.join(deviceDir, 'sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const events = [{ type: 'user/message', seq: 0, time: 1, data: { text: 'hello' } }];
  const snapshot = {
    schemaVersion: 1,
    sessionId: 'session-active',
    header: { version: 4, id: 'session-active', createdAt: 1, cwd: 'C:\\Old\\workspace' },
    inheritedEventCount: 2,
    events,
  };
  fs.writeFileSync(path.join(sessionsDir, 'active.json'), JSON.stringify(snapshot));
  // These files are intentionally invalid JSON: the reader must skip them
  // before parsing because their tombstones/ignored records are already known.
  fs.writeFileSync(path.join(sessionsDir, 'deleted.json'), '{not valid json');
  fs.writeFileSync(path.join(sessionsDir, 'ignored.json'), '{not valid json');
  const manifest = {
    schemaVersion: 1,
    deviceId: 'device-a',
    machineName: 'PC-A',
    updatedAt: '2026-12-28T00:00:00.000Z',
    sessions: {
      'session-active': {
        file: 'sessions/active.json',
        eventDigest: eventsDigest(events),
        eventCount: 1,
        inheritedEventCount: 2,
        workspaceKey: 'ws-key',
        updatedAt: '2026-12-28T00:00:00.000Z',
      },
      'session-deleted': {
        file: 'sessions/deleted.json',
        eventDigest: 'deadbeef',
        eventCount: 1,
        workspaceKey: 'ws-key',
      },
      'session-ignored': {
        file: 'sessions/ignored.json',
        eventDigest: 'deadbeef',
        eventCount: 1,
        workspaceKey: 'ws-key',
      },
    },
    tombstones: {
      'session-deleted': { state: 'deleted', at: '2026-12-27T00:00:00.000Z', createdAt: 1 },
    },
  };
  fs.writeFileSync(path.join(deviceDir, 'manifest.json'), JSON.stringify(manifest));
  const engine = engineFor(path.join(root, 'data'));
  const remote = engine._readRemoteState(repo, { ignoredSessionIds: ['session-ignored'] });
  assert.deepEqual(remote.warnings, []);
  assert.equal(remote.sessions.length, 1);
  const [item] = remote.sessions;
  assert.equal(item.sessionId, 'session-active');
  assert.equal(item.header.cwd, 'C:\\Old\\workspace');
  assert.equal(item.inheritedEventCount, 2);
  assert.equal(item.workspaceKey, 'ws-key');
  assert.equal(item.eventDigest, eventsDigest(events));
  assert.equal(item.events, undefined);
  assert.equal(item.snapshot, undefined);
  // The full body is still parsed and checksum-verified on demand.
  const loaded = engine._loadRemoteSnapshot(item, remote.warnings);
  assert.equal(loaded.events.length, 1);
  assert.deepEqual(remote.warnings, []);
  assert.deepEqual(
    (() => { const bad = { ...item, eventDigest: 'wrong' }; return engine._loadRemoteSnapshot(bad, remote.warnings); })(),
    null,
  );
  assert.match(remote.warnings[0], /校验和不匹配/);
});

test('local snapshot enumeration skips ignored and tombstoned ids before reading', async (t) => {
  const root = tempDir(t);
  let requested = null;
  const snapshots = [{
    header: { version: 4, id: 'session-local', createdAt: 1, cwd: path.join(root, 'workspace') },
    inheritedEventCount: 0,
    events: [{ type: 'user/message', seq: 0, time: 1, data: { text: 'local' } }],
  }];
  const engine = engineFor(path.join(root, 'data'), {
    async listSessionSnapshots(options = {}) {
      requested = options.skipSessionIds || null;
      return snapshots;
    },
  });
  await engine.init();
  engine.state.ignoredSessions = { 'session-ignored': { at: '2026-12-28T00:00:00.000Z' } };
  engine.state.tombstones = {
    'session-deleted': { state: 'deleted', at: '2026-12-28T00:00:00.000Z', createdAt: 1 },
  };
  const warnings = [];
  const result = await engine._readLocalSnapshots(warnings, {}, []);
  assert.deepEqual(warnings, []);
  assert.deepEqual(new Set(requested), new Set(['session-ignored', 'session-deleted']));
  assert.equal(result.length, 1);
  assert.equal(result[0].header.id, 'session-local');
  assert.equal(result[0].eventDigest, eventsDigest(snapshots[0].events));
});
