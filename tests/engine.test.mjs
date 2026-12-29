import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { SyncEngine } from '../lib/sync-engine.js';
import { runGit } from '../lib/git.js';
import { cloneJson, eventsDigest, hasConversationContent, sha256Hex } from '../lib/util.js';

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const bundledGit = path.resolve(testsDir, '..', '..', '.tools', 'git', 'cmd', 'git.exe');
const gitPath = fs.existsSync(bundledGit) ? bundledGit : 'git';

function ev(seq, text, extra = {}) {
  return {
    type: 'user/message',
    seq,
    time: 1_700_000_000_000 + seq,
    data: { role: 'user', content: [{ type: 'text', text }], ...extra },
  };
}

function delivery(seq, sessionId) {
  return {
    type: 'session-log-deepseek/delivery-accepted',
    seq,
    time: 1_700_000_000_000 + seq,
    data: { sessionFormatVersion: 4, throughSeq: seq - 1, sessionId },
  };
}

function makeWorld(root, label) {
  fs.mkdirSync(root, { recursive: true });
  const world = {
    label,
    root,
    defaultDir: path.join(root, 'default-workspace'),
    workspaces: [],
    sessions: new Map(),
    trash: new Map(),
    attachments: new Map(),
    live: new Set(),
    runningSessions: new Set(),
    running: false,
    idCounter: 0,
    adapter: null,
    engine: null,
  };
  fs.mkdirSync(world.defaultDir, { recursive: true });
  world.workspaces.push({ id: 'ws-default', path: world.defaultDir, title: 'Test workspace' });
  world.adapter = {
    async listSessionSnapshots() {
      return [...world.sessions.values()].map((snap) => cloneJson(snap));
    },
    isAnySessionRunning: () => world.running,
    isSessionLive: (id) => world.live.has(id),
    isSessionRunning: (id) => world.runningSessions.has(id),
    newSessionId: () => `session-branch-${label}-${++world.idCounter}`,
    async importSession({ id, header, events, workspacePath, branchFrom }) {
      const cwd = workspacePath || header.cwd;
      world.sessions.set(id, {
        header: { ...cloneJson(header), id, cwd, isSeeded: true, ...(branchFrom ? { parentSession: branchFrom } : {}) },
        inheritedEventCount: events.length,
        events: cloneJson(events),
      });
    },
    async appendSession(id, events) {
      const snap = world.sessions.get(id);
      if (!snap) throw new Error(`missing session ${id}`);
      const appended = cloneJson(events);
      if (world.live.has(id)) {
        if (world.runningSessions.has(id)) throw new Error('session is running');
        // DSH's live Session.append() API stamps the receiving PC's current
        // time instead of accepting the remote event envelope's timestamp.
        for (const event of appended) event.time = 1_900_000_000_000 + event.seq;
        snap.events.push(...appended);
        return appended;
      }
      snap.events.push(...appended);
    },
    async listLocalSessionHeaders() {
      return [...world.sessions.values()].map((snap) => ({
        id: snap.header.id,
        createdAt: snap.header.createdAt,
        cwd: snap.header.cwd || '',
        title: '',
      }));
    },
    async trashLocalSession(sessionId, payloadDir) {
      if (world.runningSessions.has(sessionId)) throw new Error('session is running');
      const snap = world.sessions.get(sessionId);
      if (!snap) throw new Error(`missing session ${sessionId}`);
      world.sessions.delete(sessionId);
      world.trash.set(sessionId, { snapshot: cloneJson(snap), payloadDir });
      return {
        sessionId,
        title: '',
        createdAt: snap.header.createdAt,
        cwd: snap.header.cwd || '',
        sourceDir: path.join(world.root, 'sessions', sessionId),
        workspaceIds: ['ws-default'],
        cachePath: '',
        deletedAt: new Date().toISOString(),
      };
    },
    async restoreLocalSession(meta) {
      const entry = world.trash.get(meta.sessionId);
      if (!entry) throw new Error('trash entry missing');
      world.sessions.set(meta.sessionId, cloneJson(entry.snapshot));
      world.trash.delete(meta.sessionId);
      return { sessionId: meta.sessionId };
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
    getGitCandidates: () => [],
  };
  world.addSession = (id, cwd, events) => {
    world.sessions.set(id, {
      header: { version: 4, id, createdAt: 1_700_000_000_000, cwd: cwd || world.defaultDir, isSeeded: false },
      inheritedEventCount: 0,
      events: cloneJson(events),
    });
  };
  world.appendLocal = (id, events) => {
    world.sessions.get(id).events.push(...cloneJson(events));
  };
  world.addAttachment = (kind, data, name = 'test.bin', extra = {}) => {
    const buffer = Buffer.from(data);
    const ref = { attachmentId: `sha256:${sha256Hex(buffer)}`, bytes: buffer.length, name, ...extra };
    world.attachments.set(`${kind}:${ref.attachmentId}`, { data: buffer, ref });
    return ref;
  };
  world.file = (relative, content) => {
    const full = path.join(world.defaultDir, relative);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    return full;
  };
  return world;
}

async function setup(t, engineConfig = {}) {
  const tempBase = process.env.PC_SYNC_TEST_TMP || path.join(os.tmpdir(), 'dsh-pc-sync-tests');
  fs.mkdirSync(tempBase, { recursive: true });
  const root = fs.mkdtempSync(path.join(tempBase, 'run-'));
  t.after(() => {
    try {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    } catch {
      // best-effort cleanup of temp test data
    }
  });
  const remote = path.join(root, 'remote.git');
  fs.mkdirSync(remote, { recursive: true });
  await runGit(gitPath, ['init', '--bare', '-b', 'main'], { cwd: remote });
  const worldA = makeWorld(path.join(root, 'pc-a'), 'PC-A');
  const worldB = makeWorld(path.join(root, 'pc-b'), 'PC-B');
  for (const world of [worldA, worldB]) {
    world.engine = new SyncEngine({
      adapter: world.adapter,
      dataDir: path.join(world.root, 'sync-data'),
      gitPath,
      config: {
        maxFileBytes: 1024 * 1024,
        maxAttachmentBytes: 10 * 1024 * 1024,
        ...engineConfig,
      },
    });
    await world.engine.init();
    await world.engine.configure({ remoteUrl: remote, machineName: world.label, gitPath });
  }
  return { root, remote, a: worldA, b: worldB };
}

test('round trip, file merge, sequential continuation, and idempotence', async (t) => {
  const { a, b } = await setup(t);
  a.addSession('session-00000000-0000-4000-8000-000000000001', a.defaultDir, [ev(0, 'hello from A'), ev(1, 'reply from A')]);
  a.file('notes.txt', 'base from A\n');
  a.file('nested/data.json', '{"from":"A"}\n');

  const firstA = await a.engine.syncNow('test');
  assert.equal(firstA.ok, true);
  assert.equal(firstA.stats.sessionsExported, 1);
  assert.equal(firstA.stats.workspaceCommits, 1, JSON.stringify(firstA.warnings));

  const firstB = await b.engine.syncNow('test');
  assert.equal(firstB.ok, true);
  assert.equal(firstB.stats.sessionsImported, 1);
  assert.equal(b.sessions.get('session-00000000-0000-4000-8000-000000000001').events.length, 2);
  assert.equal(b.sessions.get('session-00000000-0000-4000-8000-000000000001').header.cwd, b.defaultDir);
  assert.equal(fs.readFileSync(path.join(b.defaultDir, 'notes.txt'), 'utf8'), 'base from A\n');
  assert.equal(fs.readFileSync(path.join(b.defaultDir, 'nested/data.json'), 'utf8'), '{"from":"A"}\n');

  // B continues the same session and changes files; A must receive both later.
  b.appendLocal('session-00000000-0000-4000-8000-000000000001', [ev(2, 'continued on B'), ev(3, 'second on B')]);
  b.file('notes.txt', 'updated on B\n');
  b.file('new-from-b.txt', 'new B file\n');
  const secondB = await b.engine.syncNow('test');
  assert.equal(secondB.ok, true);
  assert.equal(secondB.stats.workspaceCommits, 1);

  const secondA = await a.engine.syncNow('test');
  assert.equal(secondA.ok, true);
  assert.equal(secondA.stats.sessionsUpdated, 1);
  assert.equal(secondA.stats.sessionsBranched, 0);
  assert.equal(a.sessions.get('session-00000000-0000-4000-8000-000000000001').events.length, 4);
  assert.deepEqual(
    a.sessions.get('session-00000000-0000-4000-8000-000000000001').events,
    b.sessions.get('session-00000000-0000-4000-8000-000000000001').events,
  );
  assert.equal(fs.readFileSync(path.join(a.defaultDir, 'notes.txt'), 'utf8'), 'updated on B\n');
  assert.equal(fs.readFileSync(path.join(a.defaultDir, 'new-from-b.txt'), 'utf8'), 'new B file\n');

  const thirdA = await a.engine.syncNow('test');
  const thirdB = await b.engine.syncNow('test');
  assert.equal(thirdA.ok, true);
  assert.equal(thirdB.ok, true);
  assert.equal(a.sessions.size, 1);
  assert.equal(b.sessions.size, 1);
  assert.equal(a.engine.state.conflicts.length, 0);
});

test('attachments round-trip and local attachment references stay valid', async (t) => {
  const { a, b } = await setup(t);
  const fileRef = a.addAttachment('file', 'attachment bytes\n', 'report.txt');
  const imageRef = a.addAttachment('image', Buffer.from('fake image bytes'), 'pic.png', { mediaType: 'image/png', width: 2, height: 2 });
  a.addSession('session-attachments', a.defaultDir, [{
    type: 'user/message',
    seq: 0,
    time: 1_700_000_000_000,
    data: {
      role: 'user',
      content: [
        { type: 'text', text: 'see attached' },
        { type: 'file', attachment: fileRef },
        { type: 'image', attachment: imageRef },
      ],
    },
  }]);
  const resultA = await a.engine.syncNow('test');
  assert.equal(resultA.ok, true);
  assert.equal(resultA.stats.attachmentsUploaded, 2);

  const resultB = await b.engine.syncNow('test');
  assert.equal(resultB.ok, true);
  assert.equal(resultB.stats.sessionsImported, 1);
  assert.equal(resultB.stats.attachmentsImported, 2);
  assert.deepEqual(Buffer.from(b.attachments.get(`file:${fileRef.attachmentId}`).data), Buffer.from('attachment bytes\n'));
  assert.deepEqual(Buffer.from(b.attachments.get(`image:${imageRef.attachmentId}`).data), Buffer.from('fake image bytes'));
  const blocks = b.sessions.get('session-attachments').events[0].data.content;
  assert.equal(blocks[1].attachment.attachmentId, fileRef.attachmentId);
  assert.equal(blocks[2].attachment.attachmentId, imageRef.attachmentId);
  assert.equal(blocks[2].attachment.name, 'pic.png');
  assert.equal(b.engine.state.conflicts.length, 0);
});

test('absolute file paths in imported events are localized to the receiving PC', async (t) => {
  const { a, b } = await setup(t);
  const id = 'session-00000000-0000-4000-8000-000000000004';
  const remoteRoot = a.defaultDir;
  const localRoot = b.defaultDir;
  const remoteForward = remoteRoot.replaceAll('\\', '/');
  const localForward = localRoot.replaceAll('\\', '/');
  const remoteFile = `${remoteRoot}\\工作台\\报告.pptx`;
  const localFile = `${localRoot}\\工作台\\报告.pptx`;
  const remoteLink = `[报告](</${remoteForward}/工作台/报告.pptx>)`;
  const localLink = `[报告](</${localForward}/工作台/报告.pptx>)`;
  a.addSession(id, a.defaultDir, [
    ev(0, `请打开 ${remoteFile}`),
    {
      type: 'tool/call',
      seq: 1,
      time: 1_700_000_000_001,
      data: { turn: 1, step: 1, callId: 'call-1', name: 'read_file', arguments: JSON.stringify({ file_path: remoteFile }) },
    },
    {
      type: 'tool/result',
      seq: 2,
      time: 1_700_000_000_002,
      data: {
        turn: 1,
        step: 1,
        message: { role: 'tool', content: [{ type: 'text', text: `已生成 ${remoteFile}` }] },
      },
    },
    {
      type: 'deliverables/presented',
      seq: 3,
      time: 1_700_000_000_003,
      data: { turn: 1, callId: 'call-1', files: [{ path: remoteFile, description: '报告' }] },
    },
    ev(4, remoteLink),
  ]);
  await a.engine.syncNow('test');
  const imported = await b.engine.syncNow('test');
  assert.equal(imported.ok, true);
  assert.equal(imported.stats.sessionsImported, 1);
  const copy = b.sessions.get(id);
  assert.equal(copy.header.cwd, localRoot);
  assert.equal(copy.events[0].data.content[0].text, `请打开 ${localFile}`);
  assert.equal(JSON.parse(copy.events[1].data.arguments).file_path, localFile);
  assert.equal(copy.events[2].data.message.content[0].text, `已生成 ${localFile}`);
  assert.equal(copy.events[3].data.files[0].path, localFile);
  assert.equal(copy.events[4].data.content[0].text, localLink);
  const serialized = JSON.stringify(copy.events);
  assert.equal(serialized.includes(remoteRoot.replaceAll('\\', '\\\\')), false);
  assert.equal(serialized.includes(remoteForward), false);

  // The localized snapshot is a regular continuation of the same session:
  // exchanging it again must not be mistaken for a fork.
  const repeatB = await b.engine.syncNow('test');
  assert.equal(repeatB.ok, true);
  assert.equal(repeatB.stats.sessionsBranched, 0);
  const repeatA = await a.engine.syncNow('test');
  assert.equal(repeatA.ok, true);
  assert.equal(repeatA.stats.sessionsBranched, 0);
  assert.equal(a.sessions.size, 1);
  assert.equal(b.sessions.size, 1);
  // A receives B's localized export; the path maps back to A's own root.
  assert.equal(b.sessions.get(id).events[3].data.files[0].path, localFile);
  assert.equal(a.sessions.get(id).events[3].data.files[0].path, remoteFile);
});

test('a session imported by the old plugin is localized for comparison and export instead of branching', async (t) => {
  const { a, b } = await setup(t);
  const id = 'session-00000000-0000-4000-8000-000000000005';
  const remoteFile = `${a.defaultDir}\\out\\report.md`;
  a.addSession(id, a.defaultDir, [ev(0, `旧插件导入了 ${remoteFile}`)]);
  await a.engine.syncNow('test');

  // Simulate what 0.2.14 left behind: the local header was already mapped to
  // B, but the imported event body still contained A's absolute path.
  const stale = cloneJson(a.sessions.get(id));
  stale.header.cwd = b.defaultDir;
  b.sessions.set(id, stale);

  const synced = await b.engine.syncNow('test');
  assert.equal(synced.ok, true);
  assert.equal(synced.stats.sessionsBranched, 0);
  assert.equal(synced.stats.sessionsImported, 0);
  assert.equal(synced.stats.sessionsUpdated, 0);
  assert.equal(b.sessions.size, 1);
  // The fake store still holds the old bytes (the real UI keeps its own live
  // Session); the export path proves the localized view is what gets shared.
  assert.equal(stale.events[0].data.content[0].text, `旧插件导入了 ${remoteFile}`);
  const deviceDir = path.join(b.engine.reposDir, 'sessions', 'devices', b.engine.state.machineId);
  const manifest = JSON.parse(fs.readFileSync(path.join(deviceDir, 'manifest.json'), 'utf8'));
  const exported = JSON.parse(fs.readFileSync(path.resolve(deviceDir, manifest.sessions[id].file), 'utf8'));
  assert.equal(exported.events[0].data.content[0].text, `旧插件导入了 ${b.defaultDir}\\out\\report.md`);
});

test('an already path-collapsed snapshot from 0.2.15 does not create a branch on the other PC', async (t) => {
  const { a, b } = await setup(t);
  const id = 'session-00000000-0000-4000-8000-000000000016';
  // A path inside JSON-encoded tool arguments normally carries four
  // backslashes at this nesting depth. 0.2.15 path localization changed some
  // copies to two while the other PC still had four.
  const nestedCall = (root, depth) => {
    const separators = '\\'.repeat(depth);
    const pathInCode = `${root.replaceAll('\\', separators)}${separators}tmp_verify`;
    return {
      type: 'tool/call',
      seq: 1,
      time: 1_700_000_000_001,
      data: {
        turn: 1,
        step: 1,
        callId: 'call-path',
        name: 'pwsh',
        arguments: JSON.stringify({ code: `const outDir = '${pathInCode}';` }),
      },
    };
  };
  a.addSession(id, a.defaultDir, [ev(0, '路径测试'), nestedCall(a.defaultDir, 2)]);
  await a.engine.syncNow('test');

  // Simulate the local snapshot written by an older build after it had already
  // collapsed four backslashes to two on the other device.
  b.addSession(id, b.defaultDir, [ev(0, '路径测试'), nestedCall(b.defaultDir, 1)]);
  const bAfter = await b.engine.syncNow('test');
  assert.equal(bAfter.ok, true);
  assert.equal(bAfter.stats.sessionsBranched, 0, JSON.stringify(bAfter.warnings));
  assert.equal(b.sessions.size, 1);

  const aAfter = await a.engine.syncNow('test');
  assert.equal(aAfter.ok, true);
  assert.equal(aAfter.stats.sessionsBranched, 0);
  assert.equal(a.sessions.size, 1);
});

test('a remote snapshot whose plugin record lost ignorable after an old live append does not branch', async (t) => {
  const { a, b } = await setup(t);
  const id = 'session-00000000-0000-4000-8000-000000000017';
  const pluginRecord = (seq, text, extra = {}) => ({
    type: 'plugin:translator/request',
    seq,
    time: 1_700_000_000_000 + seq,
    data: { requestSeq: seq, text },
    ignorable: true,
    ...extra,
  });
  a.addSession(id, a.defaultDir, [ev(0, 'hello'), pluginRecord(1, 'translated')]);
  await a.engine.syncNow('test');

  // 0.2.16's live batch append dropped this envelope marker and restamped the
  // timestamp. The conversation itself is still identical.
  const legacy = cloneJson(a.sessions.get(id));
  legacy.header.cwd = b.defaultDir;
  delete legacy.events[1].ignorable;
  legacy.events[1].time = 1_900_000_000_001;
  b.sessions.set(id, legacy);

  const bAfter = await b.engine.syncNow('test');
  assert.equal(bAfter.ok, true);
  assert.equal(bAfter.stats.sessionsBranched, 0, JSON.stringify(bAfter.warnings));
  assert.equal(bAfter.stats.sessionsImported, 0);
  assert.equal(b.sessions.size, 1);
  assert.equal(b.sessions.get(id).events.length, 2);

  // A later genuine continuation must still append to the same session. The
  // new tail includes another plugin record, which must survive the append.
  a.appendLocal(id, [ev(2, 'continued after repair'), pluginRecord(3, 'new translation')]);
  await a.engine.syncNow('test');
  const bNext = await b.engine.syncNow('test');
  assert.equal(bNext.ok, true);
  assert.equal(bNext.stats.sessionsBranched, 0, JSON.stringify(bNext.warnings));
  assert.equal(bNext.stats.sessionsUpdated, 1);
  assert.equal(b.sessions.size, 1);
  assert.equal(b.sessions.get(id).events.length, 4);
  assert.equal(b.sessions.get(id).events[1].type, 'plugin:translator/request');
  assert.equal(b.sessions.get(id).events[3].ignorable, true);

  // The other PC recognizes B's repaired continuation as the same lineage.
  const aFinal = await a.engine.syncNow('test');
  assert.equal(aFinal.ok, true);
  assert.equal(aFinal.stats.sessionsBranched, 0, JSON.stringify(aFinal.warnings));
  assert.equal(a.sessions.size, 1);
});

test('parallel edits produce conflict copies and deletions propagate', async (t) => {
  const { a, b } = await setup(t);
  a.file('doc.txt', 'base\n');
  a.file('to-delete.txt', 'remove me\n');
  await a.engine.syncNow('test');
  await b.engine.syncNow('test');
  assert.equal(fs.readFileSync(path.join(b.defaultDir, 'doc.txt'), 'utf8'), 'base\n');

  // Both edit doc.txt while disconnected.
  a.file('doc.txt', 'version from A\n');
  b.file('doc.txt', 'version from B\n');
  // A deletes a file that B did not touch.
  fs.rmSync(path.join(a.defaultDir, 'to-delete.txt'));
  const resultA = await a.engine.syncNow('test');
  assert.equal(resultA.ok, true);
  const resultB = await b.engine.syncNow('test');
  assert.equal(resultB.ok, true);
  assert.equal(resultB.stats.conflictCopies, 1);
  assert.equal(b.engine.state.conflicts.length, 1);
  assert.equal(fs.readFileSync(path.join(b.defaultDir, 'doc.txt'), 'utf8'), 'version from B\n');
  const conflict = b.engine.state.conflicts[0];
  assert.ok(conflict.copyPath.startsWith('doc.txt.conflict-'));
  assert.equal(fs.readFileSync(path.join(b.defaultDir, conflict.copyPath), 'utf8'), 'version from A\n');
  assert.equal(fs.readFileSync(path.join(b.defaultDir, 'doc.txt'), 'utf8').includes('<<<<'), false);
  assert.equal(fs.existsSync(path.join(b.defaultDir, 'to-delete.txt')), false);

  // The conflict copy is ordinary synchronized content; A sees it after pulling.
  const thirdB = await b.engine.syncNow('test');
  assert.equal(thirdB.ok, true);
  const thirdA = await a.engine.syncNow('test');
  assert.equal(thirdA.ok, true);
  assert.equal(fs.readFileSync(path.join(a.defaultDir, conflict.copyPath), 'utf8'), 'version from A\n');
  assert.equal(fs.readFileSync(path.join(a.defaultDir, 'doc.txt'), 'utf8'), 'version from B\n');

  // Acknowledging clears the notice without touching files.
  await b.engine.acknowledgeConflicts();
  assert.equal(b.engine.state.conflicts.length, 0);
  assert.equal(fs.existsSync(path.join(b.defaultDir, conflict.copyPath)), true);
});

test('delete-versus-modify conflicts preserve both sides instead of silently dropping work', async (t) => {
  const { a, b } = await setup(t);
  for (const name of ['deleted-remotely.txt', 'modified-remotely.txt']) {
    a.file(name, 'base\n');
  }
  await a.engine.syncNow('test');
  await b.engine.syncNow('test');

  // A deletes while B edits: B keeps its edited file.
  fs.rmSync(path.join(a.defaultDir, 'deleted-remotely.txt'));
  b.file('deleted-remotely.txt', 'edited locally\n');
  await a.engine.syncNow('test');
  const resultB = await b.engine.syncNow('test');
  assert.equal(resultB.ok, true);
  assert.equal(fs.readFileSync(path.join(b.defaultDir, 'deleted-remotely.txt'), 'utf8'), 'edited locally\n');
  const kept = b.engine.state.conflicts.find((item) => item.kind === 'remote-deleted-local-modified');
  assert.ok(kept);
  assert.equal(kept.path, 'deleted-remotely.txt');
  assert.equal(kept.copyPath, null);
  await b.engine.acknowledgeConflicts();
  await b.engine.syncNow('test');
  await a.engine.syncNow('test');

  // B deletes while A edits: original path stays deleted and A's edited
  // version is preserved in a conflict copy.
  fs.rmSync(path.join(b.defaultDir, 'modified-remotely.txt'));
  a.file('modified-remotely.txt', 'edited on A\n');
  await a.engine.syncNow('test');
  const secondB = await b.engine.syncNow('test');
  assert.equal(secondB.ok, true);
  assert.equal(fs.existsSync(path.join(b.defaultDir, 'modified-remotely.txt')), false);
  const copy = b.engine.state.conflicts.find((item) => item.kind === 'local-deleted-remote-modified');
  assert.ok(copy);
  assert.equal(copy.path, 'modified-remotely.txt');
  assert.ok(copy.copyPath.startsWith('modified-remotely.txt.conflict-'));
  assert.equal(fs.readFileSync(path.join(b.defaultDir, copy.copyPath), 'utf8'), 'edited on A\n');
});

test('divergent sessions become separate branch copies', async (t) => {
  const { a, b } = await setup(t);
  const originalId = 'session-00000000-0000-4000-8000-000000000002';
  a.addSession(originalId, a.defaultDir, [ev(0, 'root'), ev(1, 'shared reply')]);
  await a.engine.syncNow('test');
  await b.engine.syncNow('test');
  // Both continue the same log independently.
  a.appendLocal(originalId, [ev(2, 'continued on A'), delivery(3, originalId)]);
  b.appendLocal(originalId, [ev(2, 'continued on B'), delivery(3, originalId)]);
  await a.engine.syncNow('test');
  const bAfter = await b.engine.syncNow('test');
  assert.equal(bAfter.ok, true);
  assert.equal(bAfter.stats.sessionsBranched, 1);
  assert.equal(b.sessions.size, 2);
  assert.equal(b.sessions.get(originalId).events[2].data.content[0].text, 'continued on B');
  const branch = [...b.sessions.entries()].find(([id]) => id !== originalId);
  assert.ok(branch);
  assert.equal(branch[1].header.parentSession, originalId);
  assert.equal(branch[1].events[2].data.content[0].text, 'continued on A');
  assert.equal(branch[1].events[3].data.sessionId, branch[0]);

  // A receives B's divergent branch.
  const aAfter = await a.engine.syncNow('test');
  assert.equal(aAfter.ok, true);
  assert.equal(a.sessions.size, 2);
  const aBranch = [...a.sessions.entries()].find(([id]) => id !== originalId);
  assert.equal(aBranch[1].events[2].data.content[0].text, 'continued on B');
  assert.equal(aBranch[1].events[3].data.sessionId, aBranch[0]);

  // Further syncs do not create more copies.
  await b.engine.syncNow('test');
  await a.engine.syncNow('test');
  await b.engine.syncNow('test');
  assert.equal(a.sessions.size, 2);
  assert.equal(b.sessions.size, 2);

  // If the original branch continues on A, B extends the earlier branch copy
  // instead of creating yet another copy.
  a.appendLocal(originalId, [ev(4, 'A continues the original'), delivery(5, originalId)]);
  await a.engine.syncNow('test');
  const extended = await b.engine.syncNow('test');
  assert.equal(extended.ok, true);
  assert.equal(extended.stats.sessionsUpdated, 1);
  assert.equal(extended.stats.sessionsBranched, 0);
  assert.equal(b.sessions.size, 2);
  const extendedCopy = [...b.sessions.entries()].find(([id]) => id !== originalId);
  assert.equal(extendedCopy[1].events.length, 6);
  assert.equal(extendedCopy[1].events[4].data.content[0].text, 'A continues the original');
  assert.equal(extendedCopy[1].events[5].data.sessionId, extendedCopy[0]);

});

test('an open idle session receives remote updates without a restart, while a running one waits', async (t) => {
  const { a, b } = await setup(t);
  const id = 'session-00000000-0000-4000-8000-000000000003';
  // A restored DSH Session ends with its own bare end-seed marker. Both PCs
  // have it in the shared prefix; the remote tail must continue after it
  // without copying that marker a second time.
  a.addSession(id, a.defaultDir, [
    ev(0, 'normal root'),
    ev(1, 'normal reply'),
    { type: 'session/end-seed', seq: 2, time: 1_700_000_000_002, data: {} },
  ]);
  await a.engine.syncNow('test');
  await b.engine.syncNow('test');

  // B has the Session loaded in DSH (for example because its tab is open),
  // but its Agent is idle. This must not wait for a DSH restart.
  a.appendLocal(id, [ev(3, 'more from A')]);
  await a.engine.syncNow('test');
  b.live.add(id);
  const updated = await b.engine.syncNow('test');
  assert.equal(updated.ok, true);
  assert.equal(updated.stats.sessionsUpdated, 1);
  assert.equal(updated.stats.sessionsWaiting, 0);
  assert.equal(updated.stats.sessionsBranched, 0);
  assert.equal(b.sessions.get(id).events.length, 4);
  assert.equal(b.sessions.get(id).events[3].data.content[0].text, 'more from A');
  assert.equal(b.sessions.get(id).events[3].time, 1_900_000_000_003);
  assert.ok(updated.warnings.every((line) => !line.includes('重启 DSH')));

  // The live append stamped a local receipt time. The next sync must still
  // recognize the same log as the remote lineage instead of creating a copy.
  const repeatB = await b.engine.syncNow('test');
  assert.equal(repeatB.ok, true);
  assert.equal(repeatB.stats.sessionsBranched, 0);
  const repeatA = await a.engine.syncNow('test');
  assert.equal(repeatA.ok, true);
  assert.equal(repeatA.stats.sessionsBranched, 0);
  assert.equal(a.sessions.size, 1);
  assert.equal(b.sessions.size, 1);

  // Another remote extension is applied to the same still-loaded Session.
  a.appendLocal(id, [ev(4, 'one more from A')]);
  await a.engine.syncNow('test');
  const extended = await b.engine.syncNow('test');
  assert.equal(extended.ok, true);
  assert.equal(extended.stats.sessionsUpdated, 1);
  assert.equal(extended.stats.sessionsBranched, 0);
  assert.equal(b.sessions.get(id).events.length, 5);
  assert.equal(b.sessions.get(id).events[4].data.content[0].text, 'one more from A');
  assert.equal(b.sessions.size, 1);

  // An active Agent turn must never be interleaved with remote events. It is
  // retried automatically after turn/end by the plugin's existing trigger.
  a.appendLocal(id, [ev(5, 'only after the local turn')]);
  await a.engine.syncNow('test');
  b.runningSessions.add(id);
  const waiting = await b.engine.syncNow('test');
  assert.equal(waiting.ok, true);
  assert.equal(waiting.stats.sessionsWaiting, 1);
  assert.equal(waiting.stats.sessionsUpdated, 0);
  assert.equal(b.sessions.get(id).events.length, 5);
  assert.ok(waiting.warnings.some((line) => line.includes('正在本机运行当前回合')));
  b.runningSessions.delete(id);
  const resumed = await b.engine.syncNow('test');
  assert.equal(resumed.ok, true);
  assert.equal(resumed.stats.sessionsUpdated, 1);
  assert.equal(resumed.stats.sessionsWaiting, 0);
  assert.equal(b.sessions.get(id).events.length, 6);
  assert.equal(b.sessions.get(id).events[5].data.content[0].text, 'only after the local turn');
});

test('unfinished remote snapshots wait instead of becoming branch copies', async (t) => {
  const { a, b } = await setup(t);
  const id = 'session-00000000-0000-4000-8000-000000000010';
  const turnStart = { type: 'turn/start', seq: 0, time: 1_700_000_000_000, data: { turn: 1 } };
  const turnEnd = {
    type: 'turn/end',
    seq: 2,
    time: 1_700_000_000_002,
    data: { turn: 1, reason: { kind: 'completed' } },
  };
  a.addSession(id, a.defaultDir, [turnStart, ev(1, 'running on A')]);
  await a.engine.syncNow('test');

  // B sees an in-flight backup from A. It must not import the open turn,
  // because DSH would synthesize interrupted tool results on opening it.
  const waiting = await b.engine.syncNow('test');
  assert.equal(waiting.ok, true);
  assert.equal(waiting.stats.sessionsImported, 0);
  assert.equal(waiting.stats.sessionsBranched, 0);
  assert.equal(waiting.stats.sessionsWaiting, 1);
  assert.equal(b.sessions.has(id), false);
  assert.ok(waiting.warnings.some((line) => line.includes('尚未结束当前回合')));

  // Once A's turn is complete, the normal import proceeds without a branch.
  a.appendLocal(id, [turnEnd]);
  await a.engine.syncNow('test');
  const imported = await b.engine.syncNow('test');
  assert.equal(imported.ok, true);
  assert.equal(imported.stats.sessionsImported, 1);
  assert.equal(imported.stats.sessionsBranched, 0);
  assert.equal(b.sessions.get(id).events.length, 3);

  await a.engine.syncNow('test');
  await b.engine.syncNow('test');
  await a.engine.syncNow('test');
  assert.equal(a.sessions.size, 1);
  assert.equal(b.sessions.size, 1);
});

test('a title or UI-setting divergence does not create a duplicate session', async (t) => {
  const { a, b } = await setup(t);
  const originalId = 'session-00000000-0000-4000-8000-000000000011';
  a.addSession(originalId, a.defaultDir, [ev(0, 'root'), ev(1, 'shared reply')]);
  await a.engine.syncNow('test');
  await b.engine.syncNow('test');

  // A continues the conversation. B only changes local presentation settings
  // (title/model), which DSH records in the same append-only event log.
  a.appendLocal(originalId, [ev(2, 'continued on A')]);
  b.appendLocal(originalId, [
    { type: 'session/title', seq: 2, time: 1_700_000_000_020, data: { title: 'renamed on B', messageSeqs: [], source: { kind: 'user' } } },
    { type: 'model/selection', seq: 3, time: 1_700_000_000_021, data: { provider: 'p', model: 'm' } },
  ]);
  await a.engine.syncNow('test');
  const bAfter = await b.engine.syncNow('test');
  assert.equal(bAfter.ok, true);
  assert.equal(bAfter.stats.sessionsBranched, 0);
  assert.equal(bAfter.stats.sessionsUpdated, 0);
  assert.equal(bAfter.stats.sessionsSkipped >= 1, true);
  assert.equal(b.sessions.size, 1);
  assert.equal(b.sessions.get(originalId).events.length, 4);
  assert.ok(bAfter.warnings.some((line) => line.includes('标题或界面设置不同') && line.includes('避免生成重复副本')));

  // The same rule holds in the other direction: the shorter remote copy (with
  // metadata-only changes) is not appended as a new branch on A either.
  const aAfter = await a.engine.syncNow('test');
  assert.equal(aAfter.ok, true);
  assert.equal(aAfter.stats.sessionsBranched, 0);
  assert.equal(a.sessions.size, 1);
  assert.ok(aAfter.warnings.some((line) => line.includes('标题或界面设置不同')));
});

test('a real conversation fork still creates a branch when local UI metadata differs', async (t) => {
  const { a, b } = await setup(t);
  const originalId = 'session-00000000-0000-4000-8000-000000000012';
  a.addSession(originalId, a.defaultDir, [ev(0, 'root'), ev(1, 'shared reply')]);
  await a.engine.syncNow('test');
  await b.engine.syncNow('test');
  a.appendLocal(originalId, [ev(2, 'real work on A')]);
  b.appendLocal(originalId, [
    { type: 'session/title', seq: 2, time: 1_700_000_000_030, data: { title: 'forked later', messageSeqs: [], source: { kind: 'user' } } },
    ev(3, 'real work on B'),
  ]);
  await a.engine.syncNow('test');
  const bAfter = await b.engine.syncNow('test');
  assert.equal(bAfter.ok, true);
  assert.equal(bAfter.stats.sessionsBranched, 1);
  assert.equal(b.sessions.size, 2);
  const copy = [...b.sessions.entries()].find(([id]) => id !== originalId);
  assert.ok(copy);
  assert.equal(copy[1].events[2].data.content[0].text, 'real work on A');
});

test('blank setup-only session shells never sync and legacy manifest entries are pruned', async (t) => {
  const { a, b } = await setup(t);
  const blankId = 'session-00000000-0000-4000-8000-000000000013';
  const blankEvents = [
    { type: 'permission/preset', seq: 0, time: 1_700_000_000_100, data: { preset: 'workspace-write' } },
    { type: 'sandbox/mode', seq: 1, time: 1_700_000_000_101, data: { mode: 'workspace-write' } },
    { type: 'approval/policy', seq: 2, time: 1_700_000_000_102, data: { policy: 'ask' } },
    { type: 'session/end-seed', seq: 3, time: 1_700_000_000_103, data: {} },
  ];
  a.addSession(blankId, a.defaultDir, blankEvents);
  const firstA = await a.engine.syncNow('test');
  assert.equal(firstA.ok, true);
  assert.equal(firstA.stats.sessionsExported, 0);
  assert.equal(hasConversationContent(blankEvents), false);

  const manifestPath = path.join(a.engine.reposDir, 'sessions', 'devices', a.engine.state.machineId, 'manifest.json');
  let manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.sessions[blankId], undefined);
  const firstB = await b.engine.syncNow('test');
  assert.equal(firstB.ok, true);
  assert.equal(firstB.stats.sessionsImported, 0);
  assert.equal(b.sessions.has(blankId), false);

  // Old versions could leave a blank shell in their manifest. New versions
  // must prune that entry and its snapshot instead of preserving it forever
  // as if it were an unreadable real session.
  const oldId = 'session-00000000-0000-4000-8000-000000000014';
  a.addSession(oldId, a.defaultDir, [ev(0, 'temporarily real')]);
  await a.engine.syncNow('test');
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.ok(manifest.sessions[oldId]);
  a.sessions.get(oldId).events = cloneJson(blankEvents);
  const cleanup = await a.engine.syncNow('test');
  assert.equal(cleanup.ok, true);
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.sessions[oldId], undefined);
  const hasOldSnapshot = fs.readdirSync(path.join(a.engine.reposDir, 'sessions', 'devices', a.engine.state.machineId, 'sessions'))
    .some((file) => JSON.parse(fs.readFileSync(path.join(a.engine.reposDir, 'sessions', 'devices', a.engine.state.machineId, 'sessions', file), 'utf8')).sessionId === oldId);
  assert.equal(hasOldSnapshot, false);

  // Also guard the import path against a legacy manifest that still points at
  // a setup-only snapshot on the remote. The presence of only setup events
  // must be enough to skip it without touching branches, waiting counters or
  // attachments.
  const legacyId = 'session-00000000-0000-4000-8000-000000000015';
  const stats = { sessionsImported: 0, sessionsUpdated: 0, sessionsBranched: 0, sessionsSkipped: 0, sessionsWaiting: 0, attachmentsImported: 0 };
  const warnings = [];
  const snapshot = {
    schemaVersion: 1,
    sessionId: legacyId,
    header: { version: 4, id: legacyId, createdAt: 1_700_000_000_000, cwd: b.defaultDir, isSeeded: false },
    inheritedEventCount: 0,
    events: cloneJson(blankEvents),
  };
  const legacySnapshotFile = path.join(b.root, 'legacy-blank-shell.json');
  fs.writeFileSync(legacySnapshotFile, JSON.stringify(snapshot));
  await b.engine._importRemoteSessions('unused', {
    sessions: [{
      sessionId: legacyId,
      file: legacySnapshotFile,
      header: snapshot.header,
      eventDigest: eventsDigest(snapshot.events),
      workspaceKey: null,
    }],
    attachments: new Map(),
  }, b.workspaces, warnings, stats, { initial: [], snapshots: [] });
  assert.equal(b.sessions.has(legacyId), false);
  assert.equal(stats.sessionsImported, 0);
  assert.equal(warnings.length, 0);
});

test('extra remote workspaces are created locally and excluded or oversized files are not uploaded', async (t) => {
  const { a, b } = await setup(t, { maxFileBytes: 1024 });
  const extraDir = path.join(a.root, 'extra');
  fs.mkdirSync(extraDir, { recursive: true });
  a.workspaces.push({ id: 'ws-extra', path: extraDir, title: 'Extra project' });
  fs.writeFileSync(path.join(extraDir, 'plan.txt'), 'extra plan\n');
  fs.writeFileSync(path.join(a.defaultDir, '.gitignore'), 'ignored-by-git.txt\n');
  a.file('ignored-by-git.txt', 'not synced\n');
  a.file('.env', 'TOP_SECRET=do-not-sync\n');
  a.file('node_modules/pkg/index.js', 'not synced\n');
  a.file('big.bin', Buffer.alloc(2000, 7));
  a.file('ok.txt', 'keep\n');
  const resultA = await a.engine.syncNow('test');
  assert.equal(resultA.ok, true);
  assert.ok(resultA.warnings.some((line) => line.includes('big.bin') && line.includes('超过')));
  const resultB = await b.engine.syncNow('test');
  assert.equal(resultB.ok, true);
  assert.equal(fs.readFileSync(path.join(b.defaultDir, 'ok.txt'), 'utf8'), 'keep\n');
  assert.equal(fs.readFileSync(path.join(b.defaultDir, '.gitignore'), 'utf8'), 'ignored-by-git.txt\n');
  assert.equal(fs.existsSync(path.join(b.defaultDir, 'ignored-by-git.txt')), false);
  assert.equal(fs.existsSync(path.join(b.defaultDir, '.env')), false);
  assert.equal(fs.existsSync(path.join(b.defaultDir, 'node_modules', 'pkg', 'index.js')), false);
  assert.equal(fs.existsSync(path.join(b.defaultDir, 'big.bin')), false);
  const extra = b.workspaces.find((ws) => path.basename(ws.path) === 'extra');
  assert.ok(extra, 'remote extra workspace should be created locally');
  assert.equal(extra.title, 'Extra project');
  assert.equal(fs.readFileSync(path.join(extra.path, 'plan.txt'), 'utf8'), 'extra plan\n');
  assert.ok(resultB.stats.workspacesCreated >= 1);
});

test('remote URLs with inline credentials are rejected', async () => {
  const { validateRemoteUrl } = await import('../lib/sync-engine.js');
  assert.throws(() => validateRemoteUrl('https://user:token@github.com/name/repo.git'), /凭据/);
  assert.equal(validateRemoteUrl('https://github.com/name/repo.git'), 'https://github.com/name/repo.git');
  assert.equal(validateRemoteUrl('git@github.com:name/repo.git'), 'git@github.com:name/repo.git');
});

test('an active conversation allows a backup-only sync and the next idle sync is complete', async (t) => {
  const { a, b } = await setup(t);
  const id = 'session-00000000-0000-4000-8000-000000000004';
  a.addSession(id, a.defaultDir, [ev(0, 'started while active')]);
  a.file('backup.txt', 'backed up\n');
  a.running = true;
  const partial = await a.engine.syncNow('test');
  assert.equal(partial.ok, true);
  assert.equal(partial.partial, true);
  assert.equal(partial.stats.sessionsExported, 1);
  assert.equal(partial.stats.workspaceCommits, 0);
  assert.ok(partial.warnings.some((line) => line.includes('仅备份')));
  assert.equal(Object.keys(a.engine.state.workspaceMap).length, 0);
  assert.equal(fs.existsSync(path.join(a.defaultDir, '.dsh-pc-sync', 'workspaces')), false);

  a.running = false;
  const full = await a.engine.syncNow('test');
  assert.equal(full.ok, true);
  assert.equal(Boolean(full.partial), false);
  assert.ok(full.stats.workspaceCommits >= 1);
  assert.ok(Object.keys(a.engine.state.workspaceMap).length >= 1);
  assert.equal(fs.existsSync(path.join(a.defaultDir, '.dsh-pc-sync', 'workspaces')), true);
  assert.equal(fs.existsSync(path.join(b.defaultDir, '.dsh-pc-sync')), false);

  const resultB = await b.engine.syncNow('test');
  assert.equal(resultB.ok, true);
  assert.equal(b.sessions.size, 1);
  assert.equal(fs.readFileSync(path.join(b.defaultDir, 'backup.txt'), 'utf8'), 'backed up\n');
});

test('session deletion propagates through tombstones and can be restored', async (t) => {
  const { a, b } = await setup(t);
  const id = 'session-00000000-0000-4000-8000-000000000006';
  a.addSession(id, a.defaultDir, [ev(0, 'delete me'), ev(1, 'second')]);
  await a.engine.syncNow('test');
  await b.engine.syncNow('test');
  assert.equal(b.sessions.has(id), true);

  await a.engine.trashLocalSession(id);
  assert.equal(a.sessions.has(id), false);
  assert.equal(a.engine.state.tombstones[id].state, 'deleted');
  assert.equal(a.engine.listTrashEntries().some((entry) => entry.sessionId === id), true);
  await a.engine.syncNow('test');
  await b.engine.syncNow('test');
  assert.equal(b.sessions.has(id), false);
  assert.equal(b.engine.state.tombstones[id].state, 'deleted');
  assert.equal(b.engine.listTrashEntries().some((entry) => entry.sessionId === id), true);
  const ui = await b.engine.publicUiState();
  assert.equal(ui.sessions.some((session) => session.id === id), false);
  assert.equal(ui.trash.some((entry) => entry.sessionId === id), true);

  await b.engine.restoreTrashSession(id);
  assert.equal(b.sessions.has(id), true);
  assert.equal(b.engine.state.tombstones[id].state, 'restored');
  assert.equal(b.engine.listTrashEntries().some((entry) => entry.sessionId === id), false);
  await b.engine.syncNow('test');
  await a.engine.syncNow('test');
  assert.equal(a.sessions.has(id), true);
  assert.equal(a.engine.state.tombstones[id].state, 'restored');

  await a.engine.trashLocalSession(id);
  await a.engine.syncNow('test');
  await b.engine.syncNow('test');
  assert.equal(b.sessions.has(id), false);
  await b.engine.purgeTrashSession(id);
  assert.equal(b.engine.listTrashEntries().some((entry) => entry.sessionId === id), false);
  assert.equal(b.engine.state.tombstones[id].state, 'deleted');
});

test('a loaded but idle session can be trashed while a running one cannot', async (t) => {
  const { a } = await setup(t);
  const id = 'session-00000000-0000-4000-8000-000000000008';
  a.addSession(id, a.defaultDir, [ev(0, 'loaded but idle')]);
  // DSH can keep a Session object in its Host store after the user switches
  // to another conversation. That is not an active agent turn.
  a.live.add(id);
  await a.engine.trashLocalSession(id);
  assert.equal(a.sessions.has(id), false);
  assert.equal(a.engine.state.tombstones[id].state, 'deleted');

  await a.engine.restoreTrashSession(id);
  a.live.add(id);
  a.runningSessions.add(id);
  await assert.rejects(
    () => a.engine.trashLocalSession(id),
    /会话正在运行中/,
  );
  assert.equal(a.sessions.has(id), true);
});

test('a bare end-seed on a branch copy does not create a second duplicate', async (t) => {
  const { a, b } = await setup(t);
  const originalId = 'session-00000000-0000-4000-8000-000000000007';
  a.addSession(originalId, a.defaultDir, [ev(0, 'root'), ev(1, 'shared')]);
  await a.engine.syncNow('test');
  await b.engine.syncNow('test');
  a.appendLocal(originalId, [ev(2, 'from A')]);
  b.appendLocal(originalId, [ev(2, 'from B')]);
  await a.engine.syncNow('test');
  await b.engine.syncNow('test');
  const branch = [...b.sessions.entries()].find(([id]) => id !== originalId);
  assert.ok(branch);
  const branchLength = branch[1].events.length;
  b.appendLocal(branch[0], [{ type: 'session/end-seed', seq: branchLength, time: 1_700_000_009_999, data: {} }]);
  const repeated = await b.engine.syncNow('test');
  assert.equal(repeated.ok, true);
  assert.equal(repeated.stats.sessionsBranched, 0);
  assert.equal(b.sessions.size, 2);
});

test('sessions marked as not synced stay local and can be resumed', async (t) => {
  const { a, b } = await setup(t);
  const id = 'session-00000000-0000-4000-8000-000000000008';
  a.addSession(id, a.defaultDir, [ev(0, 'private local session'), ev(1, 'local only')]);
  await a.engine.setSessionIgnored(id, true);
  assert.equal(a.sessions.has(id), true);
  assert.equal(a.engine.publicState().ignoredSessions[id].state || Boolean(a.engine.publicState().ignoredSessions[id]), true);
  const withheld = await a.engine.syncNow('test');
  assert.equal(withheld.ok, true);
  assert.equal(withheld.stats.sessionsExported, 0);
  await b.engine.syncNow('test');
  assert.equal(b.sessions.has(id), false);
  const ui = await a.engine.publicUiState();
  assert.equal(ui.sessions.find((session) => session.id === id)?.ignored, true);

  await a.engine.setSessionIgnored(id, false);
  await a.engine.syncNow('test');
  await b.engine.syncNow('test');
  assert.equal(b.sessions.has(id), true);
  assert.equal((await a.engine.publicUiState()).sessions.find((session) => session.id === id)?.ignored, false);
});

test('startup update check pauses auto sync once and manual re-enable allows later auto sync', async (t) => {
  const { a, b } = await setup(t);
  const id = 'session-00000000-0000-4000-8000-000000000009';
  a.addSession(id, a.defaultDir, [ev(0, 'exported only after the user manually re-enables auto sync')]);
  a.engine.pluginDir = path.join(a.root, 'fake-plugin-dir');
  a.engine.runningVersion = '0.1.0';
  let checks = 0;
  a.engine.checkPluginUpdate = async () => {
    checks += 1;
    a.engine.state.update = {
      available: true, restartPending: false, currentVersion: '0.1.0', latestVersion: '9.9.9', checkedAt: new Date().toISOString(),
    };
    return a.engine.state.update;
  };
  await a.engine.startupPluginUpdateCheck();
  assert.equal(checks, 1);
  assert.equal(a.engine.state.paused, true);
  assert.equal(a.engine.state.pausedByUpdateCheck, true);
  // Automatic scheduling checks `paused` and skips. No data was exported.
  await b.engine.syncNow('test');
  assert.equal(b.sessions.has(id), false);

  // A manual toggle clears the update-induced pause. Later auto syncs run
  // without checking the plugin version again.
  await a.engine.setPaused(false);
  assert.equal(a.engine.state.paused, false);
  assert.equal(a.engine.state.pausedByUpdateCheck, false);
  const result = await a.engine.syncNow('auto');
  assert.equal(result.ok, true);
  assert.equal(result.stats.sessionsExported, 1);
  assert.equal(checks, 1);
  await b.engine.syncNow('test');
  assert.equal(b.sessions.has(id), true);
});

test('a failed startup update check pauses auto sync until a later startup check passes', async (t) => {
  const { a } = await setup(t);
  a.engine.pluginDir = path.join(a.root, 'fake-plugin-dir');
  a.engine.runningVersion = '0.1.0';
  a.engine.checkPluginUpdate = async () => {
    a.engine.state.update = {
      available: false, restartPending: false, currentVersion: '0.1.0', latestVersion: '0.2.1', checkedAt: new Date().toISOString(), error: 'offline',
    };
    return a.engine.state.update;
  };
  await a.engine.startupPluginUpdateCheck();
  assert.equal(a.engine.state.paused, true);
  assert.equal(a.engine.state.pausedByUpdateCheck, true);
  assert.equal(a.engine.state.update.error, 'offline');

  a.engine.runningVersion = '0.2.1';
  a.engine.checkPluginUpdate = async () => {
    a.engine.state.update = {
      available: false, restartPending: false, currentVersion: '0.2.1', latestVersion: '0.2.1', checkedAt: new Date().toISOString(), error: null,
    };
    return a.engine.state.update;
  };
  await a.engine.startupPluginUpdateCheck();
  assert.equal(a.engine.state.paused, false);
  assert.equal(a.engine.state.pausedByUpdateCheck, false);
});

test('manual full backup can restore corrupted local data and turns off automatic sync', async (t) => {
  const { a } = await setup(t);
  const previousHome = process.env.DSH_HOME;
  const fakeHome = path.join(a.root, 'fake-dsh-home');
  const sessionFile = path.join(fakeHome, 'sessions', 'project', 'session-backup-test', 'session.v4.jsonl.zstd');
  fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
  fs.writeFileSync(sessionFile, 'original-session-bytes');
  const workspaceFile = path.join(fakeHome, 'storages', 'workspace.json');
  fs.mkdirSync(path.dirname(workspaceFile), { recursive: true });
  fs.writeFileSync(workspaceFile, '{"good":true}');
  fs.mkdirSync(path.join(fakeHome, 'attachments'), { recursive: true });
  fs.writeFileSync(path.join(fakeHome, 'attachments', 'sample.bin'), Buffer.from([1, 2, 3]));
  process.env.DSH_HOME = fakeHome;
  t.after(() => {
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
  });

  const backup = a.engine.createBackup();
  assert.equal(backup.sessionCount, 1);
  assert.equal(a.engine.listBackups().some((item) => item.id === backup.id), true);
  fs.writeFileSync(sessionFile, 'corrupted-session-bytes');
  fs.writeFileSync(workspaceFile, '{"good":false}');
  fs.rmSync(path.join(fakeHome, 'attachments', 'sample.bin'));
  a.engine.state.paused = false;
  a.engine.saveState();

  const restored = await a.engine.restoreBackup(backup.id);
  assert.equal(restored.restored, true);
  assert.equal(restored.paused, true);
  assert.equal(fs.readFileSync(sessionFile, 'utf8'), 'original-session-bytes');
  assert.equal(fs.readFileSync(workspaceFile, 'utf8'), '{"good":true}');
  assert.deepEqual([...fs.readFileSync(path.join(fakeHome, 'attachments', 'sample.bin'))], [1, 2, 3]);
  assert.equal(a.engine.state.paused, true);
  assert.equal(JSON.parse(fs.readFileSync(a.engine.stateFile, 'utf8')).paused, true);
});

test('the removed timer interval setting is dropped when loading old state', async (t) => {
  const { a } = await setup(t);
  a.engine.state.syncIntervalMinutes = 45;
  a.engine.saveState();
  a.engine.loadState();
  assert.equal('syncIntervalMinutes' in a.engine.state, false);
  assert.equal('syncIntervalMinutes' in a.engine.publicState(), false);
  assert.equal('autoIntervalSec' in a.engine.publicState(), false);
});

test('Git for Windows astextplain textconv cannot block committing an Office file', async (t) => {
  const { a, b } = await setup(t);
  const relative = '工作台/资料/2027年发展规划草案.docx';
  const bytes = Buffer.concat([Buffer.from('PK\x03\x04', 'binary'), Buffer.from('office-document-payload')]);
  a.file(relative, bytes);
  a.file('工作台/资料/~$2027年发展规划草案.docx', 'word lock');
  const first = await a.engine.syncNow('test');
  assert.equal(first.ok, true);
  assert.equal(first.stats.workspaceCommits, 1, JSON.stringify(first.warnings));
  assert.equal(first.warnings.some((line) => line.includes('unsupported filetype') || line.includes('工作区“Test workspace”同步失败')), false);
  const second = await b.engine.syncNow('test');
  assert.equal(second.ok, true);
  assert.deepEqual(fs.readFileSync(path.join(b.defaultDir, ...relative.split('/'))), bytes);
  assert.equal(fs.existsSync(path.join(b.defaultDir, '工作台', '资料', '~$2027年发展规划草案.docx')), false);
});
