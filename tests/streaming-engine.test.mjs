import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { zstdCompressSync } from 'node:zlib';
import { runGit } from '../lib/git.js';
import { openStoredSessionStream } from '../lib/session-stream.js';
import { SyncEngine } from '../lib/sync-engine.js';
import { cloneJson, sha256Hex } from '../lib/util.js';

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const bundledGit = path.resolve(testsDir, '..', '..', '.tools', 'git', 'cmd', 'git.exe');
const gitPath = fs.existsSync(bundledGit) ? bundledGit : 'git';

function ev(seq, text, role = seq % 2 === 0 ? 'user' : 'assistant') {
  return {
    type: role === 'user' ? 'user/message' : 'assistant/message',
    seq,
    time: 1_700_000_000_000 + seq,
    data: { role, content: [{ type: 'text', text }] },
  };
}

function writeSessionFile(file, header, events) {
  const frames = [zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'session', ...header })}\n`))];
  const frameSize = 10;
  for (let index = 0; index < events.length; index += frameSize) {
    const chunk = events.slice(index, index + frameSize);
    frames.push(zstdCompressSync(Buffer.from(`${chunk.map((event) => JSON.stringify(event)).join('\n')}\n`)));
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat(frames));
}

async function readSessionFile(file) {
  const stream = await openStoredSessionStream(file);
  const events = [];
  for await (const event of stream.events) events.push(event);
  return { header: stream.header, inheritedEventCount: stream.inheritedEventCount, events };
}

function makeWorld(root, label) {
  fs.mkdirSync(root, { recursive: true });
  const defaultDir = path.join(root, 'default-workspace');
  fs.mkdirSync(defaultDir, { recursive: true });
  const sessionsDir = path.join(root, 'dsh-sessions');
  fs.mkdirSync(sessionsDir, { recursive: true });
  const world = {
    label,
    root,
    defaultDir,
    sessionsDir,
    headers: new Map(),
    live: new Set(),
    runningSessions: new Set(),
    running: false,
    idCounter: 0,
    workspaces: [{ id: 'ws-default', path: defaultDir, title: 'Test workspace' }],
    attachments: new Map(),
  };
  world.fileFor = (id) => path.join(sessionsDir, id, 'session.v4.jsonl.zstd');
  world.addSession = (id, events, header = {}) => {
    const fullHeader = {
      version: 4, id, createdAt: 1_700_000_000_000, cwd: defaultDir, isSeeded: false, ...header,
    };
    writeSessionFile(world.fileFor(id), fullHeader, events);
    world.headers.set(id, fullHeader);
    return fullHeader;
  };
  world.appendLocal = async (id, extra) => {
    const current = await readSessionFile(world.fileFor(id));
    writeSessionFile(world.fileFor(id), current.header, [...current.events, ...cloneJson(extra)]);
  };
  world.events = async (id) => (await readSessionFile(world.fileFor(id))).events;
  world.adapter = {
    isAnySessionRunning: () => world.running,
    isSessionLive: (id) => world.live.has(id),
    isSessionRunning: (id) => world.runningSessions.has(id),
    newSessionId: () => `session-branch-${label}-${++world.idCounter}`,
    takeReadErrors: () => [],
    async listSessionStreamInfo({ skipSessionIds = [] } = {}) {
      const skip = new Set(skipSessionIds);
      const items = [];
      for (const [id, header] of world.headers) {
        if (skip.has(id)) continue;
        const file = world.fileFor(id);
        if (!fs.existsSync(file)) continue;
        const stat = fs.statSync(file);
        items.push({ sessionId: id, file, size: stat.size, mtimeMs: stat.mtimeMs, header });
      }
      return items;
    },
    async getSessionStreamInfo(id) {
      if (!world.headers.has(id)) return null;
      const file = world.fileFor(id);
      if (!fs.existsSync(file)) return null;
      const stat = fs.statSync(file);
      return { sessionId: id, file, size: stat.size, mtimeMs: stat.mtimeMs };
    },
    async importSessionStream({ id, header, inheritedEventCount, batches, workspacePath, branchFrom }) {
      const events = [];
      for await (const batch of batches) events.push(...batch);
      const nextHeader = {
        version: 4,
        id,
        createdAt: typeof header?.createdAt === 'number' ? header.createdAt : Date.now(),
        isSeeded: Boolean(header?.isSeeded),
      };
      const cwd = workspacePath || header?.cwd;
      if (cwd) nextHeader.cwd = cwd;
      if (branchFrom) nextHeader.parentSession = branchFrom;
      else if (header?.parentSession) nextHeader.parentSession = header.parentSession;
      if (header?.agentPreset) nextHeader.agentPreset = header.agentPreset;
      if (header?.delegationDepth !== undefined) nextHeader.delegationDepth = header.delegationDepth;
      if (!branchFrom && header?.origin) nextHeader.origin = header.origin;
      writeSessionFile(world.fileFor(id), nextHeader, events);
      world.headers.set(id, nextHeader);
      return id;
    },
    async appendSessionStream(id, batches) {
      const current = await readSessionFile(world.fileFor(id));
      const appended = [];
      for await (const batch of batches) appended.push(...batch);
      const nextEvents = [...current.events, ...appended];
      writeSessionFile(world.fileFor(id), current.header, nextEvents);
      return appended.length;
    },
    async readAttachment(kind, ref) {
      const stored = world.attachments.get(`${kind}:${ref.attachmentId}`);
      if (!stored) throw new Error(`fake attachment missing ${ref.attachmentId}`);
      return new Uint8Array(stored.data);
    },
    async saveAttachment(kind, ref, data) {
      const id = `sha256:${sha256Hex(Buffer.from(data))}`;
      world.attachments.set(`${kind}:${ref.attachmentId}`, { data: Buffer.from(data), ref: { ...ref, attachmentId: id } });
      return { ...ref, attachmentId: id };
    },
    async listLocalSessionHeaders() {
      return [...world.headers.values()].map((header) => ({
        id: header.id,
        createdAt: header.createdAt,
        cwd: header.cwd || '',
        title: '',
      }));
    },
    async trashLocalSession() {
      throw new Error('trash is not exercised by this streaming test fixture');
    },
    async listWorkspaces() {
      return world.workspaces.map((ws) => ({ ...ws }));
    },
    getDefaultDirectory: () => world.defaultDir,
    async createWorkspace(remoteWs) {
      const dir = path.join(root, remoteWs.baseName || `workspace-${remoteWs.key}`);
      fs.mkdirSync(dir, { recursive: true });
      const ws = { id: `ws-created-${++world.idCounter}`, path: dir, title: remoteWs.title || remoteWs.baseName };
      world.workspaces.push(ws);
      return { ...ws };
    },
    getGitCandidates: () => [],
  };
  world.adapter.listSessionSnapshots = async () => {
    const snapshots = [];
    for (const [id, header] of world.headers) {
      const file = world.fileFor(id);
      if (!fs.existsSync(file)) continue;
      const current = await readSessionFile(file);
      snapshots.push({
        header: { ...current.header, id: id || header.id },
        inheritedEventCount: current.inheritedEventCount,
        events: current.events,
      });
    }
    return snapshots;
  };
  return world;
}

async function setup(t, engineConfig = {}) {
  const tempBase = process.env.PC_SYNC_TEST_TMP || path.join(os.tmpdir(), 'dsh-pc-sync-stream-tests');
  fs.mkdirSync(tempBase, { recursive: true });
  const root = fs.mkdtempSync(path.join(tempBase, 'stream-run-'));
  t.after(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // best-effort cleanup
    }
  });
  const remote = path.join(root, 'remote.git');
  fs.mkdirSync(remote, { recursive: true });
  await runGit(gitPath, ['init', '--bare', '-b', 'main'], { cwd: remote });
  const a = makeWorld(path.join(root, 'pc-a'), 'PC-A');
  const b = makeWorld(path.join(root, 'pc-b'), 'PC-B');
  for (const world of [a, b]) {
    world.engine = new SyncEngine({
      adapter: world.adapter,
      dataDir: path.join(world.root, 'sync-data'),
      gitPath,
      config: {
        maxFileBytes: 1024 * 1024,
        maxAttachmentBytes: 10 * 1024 * 1024,
        sessionSyncMode: 'streaming',
        sessionSnapshotShardBytes: 4096,
        ...engineConfig,
      },
    });
    await world.engine.init();
    await world.engine.configure({ remoteUrl: remote, machineName: world.label, gitPath });
  }
  return { root, remote, a, b };
}

test('streaming sync round-trips, continues a cold session in place, and is idempotent', async (t) => {
  const { a, b } = await setup(t);
  const id = 'session-00000000-0000-4000-8000-000000000001';
  a.addSession(id, [ev(0, 'hello from A'), ev(1, 'reply from A')]);

  const firstA = await a.engine.syncNow('test');
  assert.equal(firstA.ok, true);
  assert.equal(firstA.stats.sessionsExported, 1, firstA.warnings.join('\n'));
  const manifestA = JSON.parse(fs.readFileSync(
    path.join(a.engine.reposDir, 'sessions', 'devices', a.engine.state.machineId, 'manifest.json'), 'utf8',
  ));
  assert.equal(manifestA.sessions[id].snapshotVersion, 2);
  assert.equal(manifestA.sessions[id].file, `sessions/${Buffer.from(id, 'utf8').toString('base64url')}.v2/meta.json`);

  const firstB = await b.engine.syncNow('test');
  assert.equal(firstB.ok, true);
  assert.equal(firstB.stats.sessionsImported, 1, firstB.warnings.join('\n'));
  const imported = await readSessionFile(b.fileFor(id));
  assert.deepEqual(imported.events, [ev(0, 'hello from A'), ev(1, 'reply from A')]);
  assert.equal(imported.header.cwd, b.defaultDir);

  const idleB = await b.engine.syncNow('test');
  assert.equal(idleB.ok, true);
  assert.equal(idleB.stats.sessionsImported, 0);
  assert.equal(idleB.stats.sessionsUpdated, 0);
  assert.equal(idleB.stats.sessionsExported, 0);
  assert.equal(idleB.stats.sessionsBranched, 0);

  // B continues the same session locally.
  await b.appendLocal(id, [ev(2, 'continued on B'), ev(3, 'second on B')]);
  const secondB = await b.engine.syncNow('test');
  assert.equal(secondB.ok, true);
  assert.equal(secondB.stats.sessionsExported, 1, secondB.warnings.join('\n'));
  assert.equal(secondB.stats.sessionsBranched, 0);

  // A is cold: the streaming engine appends through the native worker path.
  const secondA = await a.engine.syncNow('test');
  assert.equal(secondA.ok, true, secondA.warnings.join('\n'));
  assert.equal(secondA.stats.sessionsUpdated, 1, secondA.warnings.join('\n'));
  assert.equal(secondA.stats.sessionsBranched, 0);
  assert.deepEqual(await a.events(id), [
    ev(0, 'hello from A'), ev(1, 'reply from A'), ev(2, 'continued on B'), ev(3, 'second on B'),
  ]);

  const idleA = await a.engine.syncNow('test');
  assert.equal(idleA.ok, true);
  assert.equal(idleA.stats.sessionsUpdated, 0);
  assert.equal(idleA.stats.sessionsImported, 0);
  assert.equal(idleA.stats.sessionsExported, 0);
  assert.equal(idleA.stats.sessionsBranched, 0);

  const idleBAfterA = await b.engine.syncNow('test');
  assert.equal(idleBAfterA.ok, true);
  assert.equal(idleBAfterA.stats.sessionsUpdated, 0);
  assert.equal(idleBAfterA.stats.sessionsImported, 0);
  assert.equal(idleBAfterA.stats.sessionsBranched, 0);
});

test('a v2 snapshot larger than one shard round-trips with identical event digests', async (t) => {
  const { a, b } = await setup(t, { sessionSnapshotShardBytes: 1024, maxSessionLogBytes: 16 });
  const id = 'session-00000000-0000-4000-8000-000000000002';
  const events = [];
  let seed = 987654321;
  for (let index = 0; index < 300; index += 1) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    events.push(ev(index, `${index}:${seed.toString(36).repeat(20)}`));
  }
  a.addSession(id, events);
  const firstA = await a.engine.syncNow('test');
  assert.equal(firstA.ok, true, firstA.warnings.join('\n'));
  const deviceSessions = path.join(a.engine.reposDir, 'sessions', 'devices', a.engine.state.machineId, 'sessions');
  const base = Buffer.from(id, 'utf8').toString('base64url');
  const meta = JSON.parse(fs.readFileSync(path.join(deviceSessions, `${base}.v2`, 'meta.json'), 'utf8'));
  assert.equal(meta.eventCount, 300);
  assert.ok(meta.shards.length >= 2, `expected multiple shards, got ${meta.shards.length}`);
  for (const shard of meta.shards) assert.ok(shard.bytes <= 32 * 1024 * 1024);

  const firstB = await b.engine.syncNow('test');
  assert.equal(firstB.ok, true, firstB.warnings.join('\n'));
  assert.equal(firstB.stats.sessionsImported, 1, firstB.warnings.join('\n'));
  assert.deepEqual(await b.events(id), events);

  const manifestB = JSON.parse(fs.readFileSync(
    path.join(b.engine.reposDir, 'sessions', 'devices', b.engine.state.machineId, 'manifest.json'), 'utf8',
  ));
  assert.equal(manifestB.sessions[id].eventDigest, meta.eventDigest);
  assert.equal(manifestB.sessions[id].eventCount, 300);
});

test('streaming sync trims trailing bare end-seeds before appending a remote tail', async (t) => {
  const { a, b } = await setup(t);
  const id = 'session-00000000-0000-4000-8000-000000000005';
  a.addSession(id, [ev(0, 'base user'), ev(1, 'base reply')]);
  assert.equal((await a.engine.syncNow('test')).ok, true);
  assert.equal((await b.engine.syncNow('test')).ok, true);
  await b.appendLocal(id, [ev(2, 'B continuation'), ev(3, 'B reply')]);
  assert.equal((await b.engine.syncNow('test')).ok, true);

  // Simulate a restored DSH Session that closed with its own bare end-seed.
  await a.appendLocal(id, [{ type: 'session/end-seed', seq: 2, time: 1002, data: {} }]);
  const result = await a.engine.syncNow('test');
  assert.equal(result.ok, true, result.warnings.join('\n'));
  assert.equal(result.stats.sessionsUpdated, 1, result.warnings.join('\n'));
  assert.match(result.warnings.join('\n'), /尾部有 1 个本地空结束标记/);
  assert.deepEqual((await a.events(id)).map((event) => event.data.content[0].text), [
    'base user', 'base reply', 'B continuation', 'B reply',
  ]);
});

test('an active streaming sync performs a local-only backup and the next idle sync completes', async (t) => {
  const { a, b } = await setup(t);
  const id = 'session-00000000-0000-4000-8000-000000000006';
  a.addSession(id, [ev(0, 'base user'), ev(1, 'base reply')]);
  assert.equal((await a.engine.syncNow('test')).ok, true);
  assert.equal((await b.engine.syncNow('test')).ok, true);

  // Simulate a turn still running while the local log has already gained events.
  await a.appendLocal(id, [ev(2, 'written during the turn'), ev(3, 'still running')]);
  a.running = true;
  const partial = await a.engine.syncNow('test');
  assert.equal(partial.ok, true, partial.warnings.join('\n'));
  assert.equal(partial.partial, true);
  assert.equal(partial.stats.sessionsExported, 1, partial.warnings.join('\n'));
  assert.equal(partial.stats.sessionsUpdated, 0);
  assert.equal(partial.stats.sessionsImported, 0);
  assert.ok(partial.warnings.some((line) => /仅备份本机会话/.test(line)));

  a.running = false;
  const complete = await b.engine.syncNow('test');
  assert.equal(complete.ok, true, complete.warnings.join('\n'));
  assert.equal(complete.stats.sessionsUpdated, 1, complete.warnings.join('\n'));
  assert.deepEqual((await b.events(id)).map((event) => event.data.content[0].text), [
    'base user', 'base reply', 'written during the turn', 'still running',
  ]);
});

test('streaming sync imports a legacy v1 snapshot and uploads/imports session attachments', async (t) => {
  const { a, b } = await setup(t);
  const id = 'session-00000000-0000-4000-8000-000000000003';
  const data = Buffer.from('fake-png-bytes-for-streaming-sync');
  const ref = {
    attachmentId: `sha256:${sha256Hex(data)}`,
    bytes: data.length,
    name: 'picture.png',
    mediaType: 'image/png',
  };
  a.attachments.set(`image:${ref.attachmentId}`, { data, ref });
  a.addSession(id, [{
    type: 'assistant/message',
    seq: 0,
    time: 1_700_000_000_000,
    data: {
      role: 'assistant',
      content: [{ type: 'text', text: 'look at this' }, { type: 'image', attachment: ref }],
    },
  }]);

  // Legacy exporter: remote contains the older whole-JSON snapshot format.
  a.engine.config.sessionSyncMode = 'legacy';
  const legacyA = await a.engine.syncNow('test');
  assert.equal(legacyA.ok, true, legacyA.warnings.join('\n'));
  assert.equal(legacyA.stats.sessionsExported, 1);
  assert.equal(legacyA.stats.attachmentsUploaded, 1);
  const manifestA = JSON.parse(fs.readFileSync(
    path.join(a.engine.reposDir, 'sessions', 'devices', a.engine.state.machineId, 'manifest.json'), 'utf8',
  ));
  assert.equal(manifestA.sessions[id].snapshotVersion, undefined);
  assert.ok(manifestA.attachments[`image:${ref.attachmentId}`]);

  const firstB = await b.engine.syncNow('test');
  assert.equal(firstB.ok, true, firstB.warnings.join('\n'));
  assert.equal(firstB.stats.sessionsImported, 1, firstB.warnings.join('\n'));
  assert.equal(firstB.stats.attachmentsImported, 1, firstB.warnings.join('\n'));
  assert.ok(b.attachments.has(`image:${ref.attachmentId}`));
  assert.deepEqual(b.attachments.get(`image:${ref.attachmentId}`).data, data);
  const imported = await b.events(id);
  assert.equal(imported[0].data.content[1].attachment.attachmentId, ref.attachmentId);
});

test('streaming sync saves a diverged remote conversation as a branch copy', async (t) => {
  const { a, b } = await setup(t);
  const id = 'session-00000000-0000-4000-8000-000000000004';
  a.addSession(id, [ev(0, 'base user'), ev(1, 'base reply')]);
  assert.equal((await a.engine.syncNow('test')).ok, true);
  const imported = await b.engine.syncNow('test');
  assert.equal(imported.ok, true, imported.warnings.join('\n'));
  assert.equal(imported.stats.sessionsImported, 1);

  await a.appendLocal(id, [ev(2, 'A-side continuation'), ev(3, 'A-side second')]);
  await b.appendLocal(id, [ev(2, 'B-side continuation'), ev(3, 'B-side second')]);
  assert.equal((await a.engine.syncNow('test')).ok, true);
  const branchSync = await b.engine.syncNow('test');
  assert.equal(branchSync.ok, true, branchSync.warnings.join('\n'));
  assert.equal(branchSync.stats.sessionsBranched, 1, branchSync.warnings.join('\n'));
  const branches = [...b.headers.values()].filter((header) => header.id !== id && header.parentSession === id);
  assert.equal(branches.length, 1);
  const branchEvents = await b.events(branches[0].id);
  assert.deepEqual(branchEvents.map((event) => event.data.content[0].text), [
    'base user', 'base reply', 'A-side continuation', 'A-side second',
  ]);
  assert.deepEqual((await b.events(id)).map((event) => event.data.content[0].text), [
    'base user', 'base reply', 'B-side continuation', 'B-side second',
  ]);

  const idle = await b.engine.syncNow('test');
  assert.equal(idle.ok, true, idle.warnings.join('\n'));
  assert.equal(idle.stats.sessionsBranched, 0);
  assert.equal(idle.stats.sessionsImported, 0);
});
