import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { GitClient } from '../lib/git.js';
import { SyncEngine } from '../lib/sync-engine.js';
import {
  readStoredSessionLog,
  trimTrailingBareEndSeedInFile,
} from '../lib/session-log-repair.js';
import {
  canonicalJson,
  eventsDigest,
  isEventsPrefix,
  isLineagePrefix,
  sha256Text,
} from '../lib/util.js';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pc-sync-memory-'));
  t.after(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {
      // Windows may briefly keep a just-exited Git child's directory handle
      // open; the temp directory is disposable and the assertions have run.
    }
  });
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
  let requestedMax = null;
  const snapshots = [{
    header: { version: 4, id: 'session-local', createdAt: 1, cwd: path.join(root, 'workspace') },
    inheritedEventCount: 0,
    events: [{ type: 'user/message', seq: 0, time: 1, data: { text: 'local' } }],
  }];
  const engine = engineFor(path.join(root, 'data'), {
    async listSessionSnapshots(options = {}) {
      requested = options.skipSessionIds || null;
      requestedMax = options.maxSessionLogBytes ?? null;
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
  assert.equal(requestedMax, engine.config.maxSessionLogBytes);
  assert.equal(result.length, 1);
  assert.equal(result[0].header.id, 'session-local');
  assert.equal(result[0].eventDigest, eventsDigest(snapshots[0].events));
});

test('export keeps attachment metadata for preserved legacy manifest entries', async (t) => {
  const root = tempDir(t);
  const engine = engineFor(path.join(root, 'data'));
  await engine.init();
  engine.state.machineId = 'device-test';
  const repo = path.join(root, 'sessions-repo');
  const device = path.join(repo, 'devices', 'device-test');
  fs.mkdirSync(device, { recursive: true });
  const oldAttachment = {
    kind: 'image',
    ref: { attachmentId: 'sha256:' + 'a'.repeat(64), name: 'old.png', mediaType: 'image/png', bytes: 12 },
    sha256: 'a'.repeat(64),
    bytes: 12,
  };
  const attachmentKey = `image:sha256:${'a'.repeat(64)}`;
  fs.writeFileSync(path.join(device, 'manifest.json'), JSON.stringify({
    schemaVersion: 1,
    deviceId: 'device-test',
    machineName: 'PC',
    updatedAt: '2026-12-28T00:00:00.000Z',
    sessions: {
      'session-unreadable': {
        file: 'sessions/unreadable.json',
        eventDigest: 'b'.repeat(64),
        eventCount: 2,
        workspaceKey: 'ws',
      },
    },
    attachments: { [attachmentKey]: oldAttachment },
    workspaces: {},
    tombstones: {},
  }));
  const warnings = [];
  const stats = { sessionsExported: 0, attachmentsUploaded: 0 };
  await engine._writeLocalExport(repo, [], {}, warnings, stats);
  const manifest = JSON.parse(fs.readFileSync(path.join(device, 'manifest.json'), 'utf8'));
  assert.equal(manifest.sessions['session-unreadable'].eventDigest, 'b'.repeat(64));
  assert.deepEqual(manifest.attachments[attachmentKey], oldAttachment);
  assert.deepEqual(warnings, []);
});

test('a corrupt backup state is rejected before live session data is replaced', async (t) => {
  const root = tempDir(t);
  const fakeHome = path.join(root, 'fake-dsh-home');
  const sessionFile = path.join(fakeHome, 'sessions', 'project', 'session-backup-test', 'session.v4.jsonl.zstd');
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, 'backup-version');
  fs.mkdirSync(path.join(fakeHome, 'attachments'), { recursive: true });
  const previousHome = process.env.DSH_HOME;
  process.env.DSH_HOME = fakeHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
  });
  const engine = engineFor(path.join(root, 'data'));
  await engine.init();
  engine.state.paused = false;
  const backup = engine.createBackup();
  fs.writeFileSync(sessionFile, 'live-newer-version');
  fs.writeFileSync(path.join(engine.backupDir, backup.id, 'state.json'), '{broken json');
  await assert.rejects(() => engine.restoreBackup(backup.id), /JSON|Unexpected|property/i);
  assert.equal(fs.readFileSync(sessionFile, 'utf8'), 'live-newer-version');
  assert.equal(engine.state.paused, false);
});

test('a trailing bare end-seed is trimmed only after backing up the exact log', (t) => {
  const root = tempDir(t);
  const sessionDir = path.join(root, 'sessions', 'project', 'session-trim');
  fs.mkdirSync(sessionDir, { recursive: true });
  const file = path.join(sessionDir, 'session.v4.jsonl.zstd');
  const header = { type: 'session', version: 4, id: 'session-trim', createdAt: 1, cwd: root };
  const events = [
    { type: 'user/message', seq: 0, time: 1, data: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
    { type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'session/end-seed', seq: 2, time: 3, data: {} },
  ];
  const frames = [
    zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`)),
    zstdCompressSync(Buffer.from(`${events.map((event) => JSON.stringify(event)).join('\n')}\n`)),
  ];
  fs.writeFileSync(file, Buffer.concat(frames));
  const original = fs.readFileSync(file);
  const backupDir = path.join(root, 'repairs');
  const result = trimTrailingBareEndSeedInFile(file, {
    backupDir,
    expectedLength: 3,
    expectedTrailingCount: 1,
  });
  assert.equal(result.changed, true);
  assert.equal(result.trimmed, 1);
  assert.equal(result.events.length, 2);
  assert.deepEqual(fs.readFileSync(result.backupPath), original);
  const reread = readStoredSessionLog(file);
  assert.equal(reread.events.length, 2);
  assert.equal(reread.events[1].type, 'turn/end');
});

test('an interrupted git merge is detected and aborted before new sync work', async (t) => {
  const root = tempDir(t);
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const git = new GitClient('git', repo);
  await git.run(['init', '-b', 'main']);
  await git.run(['config', 'user.name', 'test']);
  await git.run(['config', 'user.email', 'test@example.invalid']);
  await git.run(['config', 'core.autocrlf', 'false']);
  const file = path.join(repo, 'a.txt');
  fs.writeFileSync(file, 'base\n');
  await git.run(['add', '-A']);
  await git.run(['commit', '-m', 'base']);
  await git.run(['branch', 'other']);
  fs.writeFileSync(file, 'main change\n');
  await git.run(['add', '-A']);
  await git.run(['commit', '-m', 'main']);
  await git.run(['checkout', 'other']);
  fs.writeFileSync(file, 'other change\n');
  await git.run(['add', '-A']);
  await git.run(['commit', '-m', 'other']);
  await git.run(['checkout', 'main']);
  const merge = await git.run(['merge', 'other'], { allowExit: [0, 1, 128] });
  assert.notEqual(merge.code, 0);
  const mergeHead = path.join(repo, '.git', 'MERGE_HEAD');
  assert.equal(fs.existsSync(mergeHead), true);
  const engine = engineFor(path.join(root, 'data'));
  const warnings = [];
  const recovered = await engine._recoverInterruptedMerge(git, path.join(repo, '.git'), '测试缓存', warnings);
  assert.equal(recovered, true);
  assert.equal(fs.existsSync(mergeHead), false);
  assert.equal(fs.readFileSync(file, 'utf8'), 'main change\n');
  assert.match(warnings[0], /自动回滚/);
});

test('a remote continuation appends in place after trimming only the local bare end-seed', async (t) => {
  const root = tempDir(t);
  const remoteEvents = [
    { type: 'user/message', seq: 0, time: 1, data: { text: 'hello', role: 'user' } },
    { type: 'turn/end', seq: 1, time: 2, data: { turn: 1, reason: { kind: 'completed' } } },
    { type: 'turn/start', seq: 2, time: 3, data: { turn: 2 } },
    { type: 'turn/end', seq: 3, time: 4, data: { turn: 2, reason: { kind: 'completed' } } },
  ];
  const header = { version: 4, id: 'session-continued', createdAt: 1, cwd: root };
  const snapshot = {
    schemaVersion: 1,
    sessionId: 'session-continued',
    header,
    inheritedEventCount: 0,
    events: remoteEvents,
    workspaceKey: null,
  };
  const remoteFile = path.join(root, 'remote.json');
  fs.writeFileSync(remoteFile, JSON.stringify(snapshot));
  let diskEvents = [remoteEvents[0], remoteEvents[1], { type: 'session/end-seed', seq: 2, time: 2, data: {} }];
  let trimCalls = 0;
  let appended = [];
  const localSnapshot = {
    header: { ...header },
    inheritedEventCount: 0,
    events: diskEvents,
    eventDigest: eventsDigest(diskEvents),
  };
  const engine = engineFor(path.join(root, 'data'), {
    isSessionLive: () => false,
    isSessionRunning: () => false,
    async trimTrailingBareEndSeed(sessionId, options) {
      trimCalls += 1;
      assert.equal(sessionId, 'session-continued');
      assert.equal(options.expectedLength, 3);
      assert.equal(options.expectedTrailingCount, 1);
      diskEvents = diskEvents.slice(0, -1);
      return { changed: true, trimmed: 1, backupPath: 'backup.zstd' };
    },
    async appendSession(sessionId, tail) {
      appended = tail;
      diskEvents = [...diskEvents, ...tail];
      return tail;
    },
  });
  await engine.init();
  const warnings = [];
  const stats = {
    sessionsImported: 0,
    sessionsUpdated: 0,
    sessionsBranched: 0,
    sessionsSkipped: 0,
    sessionsWaiting: 0,
    attachmentsImported: 0,
  };
  await engine._importRemoteSessions(root, {
    sessions: [{
      sessionId: 'session-continued',
      file: remoteFile,
      header: { ...header },
      eventDigest: eventsDigest(remoteEvents),
      workspaceKey: null,
      updatedAt: '2026-12-28T00:00:00.000Z',
    }],
    attachments: new Map(),
  }, [], warnings, stats, {
    initial: [localSnapshot],
    pathMappings: [],
  });
  assert.equal(trimCalls, 1, warnings.join('\n'));
  assert.equal(stats.sessionsUpdated, 1);
  assert.equal(stats.sessionsSkipped, 0);
  assert.deepEqual(appended, [remoteEvents[2], remoteEvents[3]]);
  assert.deepEqual(diskEvents, remoteEvents);
  assert.match(warnings.join('\n'), /已备份并修复本地日志/);
});
