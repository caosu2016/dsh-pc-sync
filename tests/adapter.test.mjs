import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { appendEventsToLiveSession, createDshAdapter } from '../lib/dsh-adapter.js';

function makeAdapter(created) {
  const ctx = {
    get(name) {
      if (name === 'sessionData') {
        return {
          async create(id, meta, options) {
            created.push({ id, meta, options });
            return { async flush() {}, async close() {} };
          },
        };
      }
      return undefined;
    },
  };
  return createDshAdapter(ctx);
}

const ev = (seq) => ({ type: 'user/message', seq, time: 1000 + seq, data: { role: 'user' } });

test('legacy plugin records regain their ignorable marker before import', async () => {
  const created = [];
  const legacy = {
    type: 'plugin:translator/request',
    seq: 0,
    time: 1000,
    data: { requestSeq: 0, text: 'hello' },
  };
  await makeAdapter(created).importSession({
    id: 'session-legacy-record',
    header: { createdAt: 1, isSeeded: false },
    events: [legacy],
  });
  assert.equal(legacy.ignorable, undefined);
  assert.equal(created[0].options.seed[0].ignorable, true);
  assert.deepEqual(created[0].options.seed[0].data, legacy.data);
});

test('unseeded snapshots are imported unseeded', async () => {
  const created = [];
  const events = [ev(0)];
  await makeAdapter(created).importSession({
    id: 'session-a',
    header: { createdAt: 1, isSeeded: false },
    events,
  });
  assert.equal(created.length, 1);
  assert.equal(created[0].meta.isSeeded, false);
  assert.deepEqual(created[0].options, { seed: events });
});

test('seeded snapshots keep their inherited cut and marker', async () => {
  const created = [];
  const events = [ev(0), { type: 'session/end-seed', seq: 1, time: 1001, data: { inherited: true } }];
  await makeAdapter(created).importSession({
    id: 'session-b',
    header: { createdAt: 1, isSeeded: true },
    events,
    inheritedEventCount: 1,
  });
  assert.equal(created[0].meta.isSeeded, true);
  assert.equal(created[0].options.inheritedEventCount, 1);
  assert.equal(created[0].options.seed.length, 2);
  assert.deepEqual(created[0].options.seed[1], events[1]);
});

test('seeded snapshots without a valid marker get a full inherited marker', async () => {
  const created = [];
  const events = [ev(0), ev(1)];
  await makeAdapter(created).importSession({
    id: 'session-c',
    header: { createdAt: 1, isSeeded: true },
    events,
    inheritedEventCount: 0,
  });
  assert.equal(created[0].meta.isSeeded, true);
  assert.equal(created[0].options.inheritedEventCount, 2);
  assert.equal(created[0].options.seed.length, 3);
  assert.equal(created[0].options.seed[2].type, 'session/end-seed');
  assert.equal(created[0].options.seed[2].seq, 2);
  assert.equal(created[0].options.seed[2].data.inherited, true);
});

test('imported sessions are announced to the DSH client session list', async () => {
  const emitted = [];
  const summary = { sessionId: 'session-announce', updatedAt: 1, running: false, agentAvailable: false, blank: false };
  const ctx = {
    get(name) {
      if (name === 'sessionData') {
        return {
          async create() {
            return { async flush() {}, async close() {} };
          },
        };
      }
      if (name === 'sessionController') return { list: async () => ({ items: [summary] }) };
      return undefined;
    },
    emit(...args) {
      emitted.push(args);
    },
  };
  const adapter = createDshAdapter(ctx);
  await adapter.importSession({ id: 'session-announce', header: { createdAt: 1, isSeeded: false }, events: [ev(0)] });
  assert.deepEqual(emitted, [['api-session/added', summary]]);
  adapter.notifySessionRemovedInDsh('session-announce');
  assert.deepEqual(emitted[1], ['api-session/removed', 'session-announce']);
});

test('an idle loaded session appends through the live Session API and advances the driver turn cache', async () => {
  const inputs = [];
  const emitted = [];
  let openedDisk = 0;
  let flushed = null;
  const summary = { sessionId: 'session-live', updatedAt: 2, running: false, agentAvailable: true, blank: false };
  const live = {
    append(batch) {
      inputs.push(batch);
      return batch.map(([type, data, opts], index) => ({
        type,
        seq: 2 + index,
        time: 9_000 + index,
        data,
        ...(opts?.surfaceOp === undefined ? {} : { surfaceOp: opts.surfaceOp }),
        ...(opts?.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: opts.sourceEventSeqs }),
      }));
    },
  };
  const agent = { status: 'idle', phase: { kind: 'idle', lastTurn: 2 } };
  const ctx = {
    get(name) {
      if (name === 'sessions') return { get: (id) => (id === 'session-live' ? live : undefined), flush: async (session) => { flushed = session; } };
      if (name === 'agents') return { get: (id) => (id === 'session-live' ? agent : undefined) };
      if (name === 'sessionController') return { list: async () => ({ items: [summary] }) };
      if (name === 'sessionData') {
        return {
          async open() {
            openedDisk++;
            throw new Error('live append must not open a second writer');
          },
        };
      }
      return undefined;
    },
    emit(...args) {
      emitted.push(args);
    },
  };
  const adapter = createDshAdapter(ctx);
  const userMessage = { role: 'user', content: [{ type: 'text', text: 'from remote' }] };
  const replace = { op: 'replace', startSeq: 0, endSeq: 1 };
  const returned = await adapter.appendSession('session-live', [
    { type: 'user/message', seq: 2, time: 100, data: userMessage, surfaceOp: 'append', sourceEventSeqs: [0] },
    { type: 'turn/start', seq: 3, time: 101, data: { turn: 5 } },
    { type: 'tool/result', seq: 4, time: 102, data: { role: 'tool' }, surfaceOp: replace, sourceEventSeqs: [1] },
  ]);
  assert.equal(openedDisk, 0);
  assert.equal(flushed, live);
  assert.deepEqual(inputs, [[
    ['user/message', userMessage, { surfaceOp: 'append', sourceEventSeqs: [0] }],
    ['turn/start', { turn: 5 }],
    ['tool/result', { role: 'tool' }, { surfaceOp: replace, sourceEventSeqs: [1] }],
  ]]);
  assert.equal(returned.length, 3);
  assert.equal(returned[0].time, 9_000);
  assert.equal(agent.phase.lastTurn, 5);
  assert.deepEqual(emitted, [['api-session/added', summary]]);
});

test('live appends write plugin records through DSH and preserve their order and marker', async () => {
  let nextSeq = 3;
  const stored = [];
  const normalBatches = [];
  const recordCalls = [];
  const live = {
    append(batch) {
      normalBatches.push(batch);
      return batch.map(([type, data, opts]) => {
        const event = {
          type,
          seq: nextSeq++,
          time: 9_000 + stored.length,
          data,
          ...(opts?.surfaceOp === undefined ? {} : { surfaceOp: opts.surfaceOp }),
          ...(opts?.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: opts.sourceEventSeqs }),
        };
        stored.push(event);
        return event;
      });
    },
    eventAt(seq) {
      return stored.find((event) => event.seq === seq);
    },
  };
  const agent = { status: 'idle', phase: { kind: 'idle', lastTurn: 2 } };
  let flushed = null;
  const ctx = {
    get(name) {
      if (name === 'sessions') return { get: () => live, flush: async (session) => { flushed = session; } };
      if (name === 'agents') return { get: () => agent };
      return undefined;
    },
  };
  const appendPluginRecord = (_session, type, data) => {
    recordCalls.push([type, data]);
    const event = { type, seq: nextSeq++, time: 8_000 + stored.length, data, ignorable: true };
    stored.push(event);
    return event.seq;
  };
  const adapter = createDshAdapter(ctx, () => {}, {
    getAppendPluginRecord: async () => appendPluginRecord,
  });
  const request = { requestSeq: 0, text: 'before' };
  const result = { requestSeq: 0, text: 'after' };
  const message = { role: 'user', content: [{ type: 'text', text: 'next' }] };
  const returned = await adapter.appendSession('session-plugin', [
    { type: 'turn/start', seq: 5, time: 100, data: { turn: 6 } },
    { type: 'plugin:translator/request', seq: 6, time: 101, data: request },
    { type: 'plugin:translator/result', seq: 7, time: 102, data: result, ignorable: true },
    { type: 'user/message', seq: 8, time: 103, data: message, surfaceOp: 'append' },
  ]);

  assert.equal(flushed, live);
  assert.deepEqual(normalBatches.map((batch) => batch.map(([type]) => type)), [
    ['turn/start'],
    ['user/message'],
  ]);
  assert.deepEqual(recordCalls, [
    ['plugin:translator/request', request],
    ['plugin:translator/result', result],
  ]);
  assert.deepEqual(returned.map((event) => event.type), [
    'turn/start', 'plugin:translator/request', 'plugin:translator/result', 'user/message',
  ]);
  assert.equal(returned[1].ignorable, true);
  assert.equal(returned[2].ignorable, true);
  assert.equal(returned[3].surfaceOp, 'append');
  assert.equal(agent.phase.lastTurn, 6);
});

test('an unsupported ignorable marker refuses the append before writing anything', async () => {
  let appended = 0;
  await assert.rejects(
    () => appendEventsToLiveSession({ append() { appended += 1; return []; } }, [{
      type: 'user/message',
      seq: 0,
      time: 1,
      data: { role: 'user', content: [] },
      ignorable: true,
    }], () => {
      throw new Error('must not be called');
    }),
    /ignorable/,
  );
  assert.equal(appended, 0);
});

test('a running session and an unexpected live driver layout refuse remote appends', async () => {
  let appended = 0;
  const live = { append() { appended++; return []; } };
  const state = { status: 'running', phase: { kind: 'running', lastTurn: 2 } };
  const ctx = {
    get(name) {
      if (name === 'sessions') return { get: () => live, flush: async () => {} };
      if (name === 'agents') return { get: () => state };
      return undefined;
    },
  };
  const adapter = createDshAdapter(ctx);
  await assert.rejects(() => adapter.appendSession('session-live', [ev(1)]), /正在本机运行当前回合/);
  assert.equal(appended, 0);

  state.status = 'idle';
  state.phase = { kind: 'maintenance', lastTurn: 2 };
  await assert.rejects(() => adapter.appendSession('session-live', [ev(1)]), /驱动状态不兼容/);
  assert.equal(appended, 0);

  state.phase = { kind: 'idle' };
  await assert.rejects(() => adapter.appendSession('session-live', [ev(1)]), /驱动状态不兼容/);
  assert.equal(appended, 0);
});

test('DSH 0.4 workspaces resolve directories through their default environment', async () => {
  const base = path.join(os.tmpdir(), 'dsh-pc-sync-adapter-env');
  const defaultDir = path.join(base, 'default-workspace');
  const legacyDir = path.join(base, 'legacy-workspace');
  const registry = {
    list: () => [
      { id: 'ws-env', title: '生活思考', defaultEnvironmentId: 'env-1' },
      { id: 'ws-legacy', title: '旧版工作区', path: legacyDir, defaultEnvironmentId: 'env-2' },
      { id: 'ws-broken', title: '没有目录', defaultEnvironmentId: 'env-missing' },
    ],
    environments: {
      mainDirectory(id) {
        if (id === 'env-1') return defaultDir;
        if (id === 'env-2') return legacyDir;
        return '';
      },
    },
  };
  const adapter = createDshAdapter({
    get(name) {
      return name === 'workspaceRegistry' ? registry : undefined;
    },
  });
  assert.deepEqual(await adapter.listWorkspaces(), [
    { id: 'ws-env', path: defaultDir, title: '生活思考' },
    { id: 'ws-legacy', path: legacyDir, title: '旧版工作区' },
  ]);
  assert.equal(adapter.getDefaultDirectory(), defaultDir);
});

test('importSession attaches through the async DSH 0.4 workspace resolver', async () => {
  const created = [];
  const attached = [];
  const workspaceDir = path.join(os.tmpdir(), 'dsh-pc-sync-adapter-import');
  const workspace = {
    id: 'ws-env',
    title: '生活思考',
    defaultEnvironmentId: 'env-1',
    async attachSession(id) {
      attached.push(id);
    },
  };
  const registry = {
    list: () => [workspace],
    async resolveByPath(directory) {
      return directory === workspaceDir ? workspace : undefined;
    },
    environments: { mainDirectory: () => workspaceDir },
  };
  const ctx = {
    get(name) {
      if (name === 'sessionData') {
        return {
          async create(id, meta, options) {
            created.push({ id, meta, options });
            return { async flush() {}, async close() {} };
          },
        };
      }
      if (name === 'workspaceRegistry') return registry;
      return undefined;
    },
    emit() {},
  };
  const adapter = createDshAdapter(ctx);
  await adapter.importSession({
    id: 'session-env-import',
    header: { createdAt: 1, isSeeded: false },
    events: [ev(0)],
    workspacePath: workspaceDir,
  });
  assert.equal(created[0].meta.cwd, workspaceDir);
  assert.deepEqual(attached, ['session-env-import']);
});

test('a local session larger than maxSessionLogBytes is skipped before readSession', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-pc-sync-oversize-'));
  const file = path.join(tempDir, 'session.v4.jsonl.zstd');
  fs.writeFileSync(file, Buffer.alloc(64));
  let read = false;
  const ctx = {
    get(name) {
      if (name === 'sessionQuery') {
        return {
          async listSessions() { return [{ header: { id: 'session-big' } }]; },
          async readSession() {
            read = true;
            throw new Error('must not expand an oversized session');
          },
        };
      }
      if (name === 'sessionPersistence') {
        return { async stat() { return { location: { path: file } }; } };
      }
      return undefined;
    },
  };
  try {
    const adapter = createDshAdapter(ctx);
    const snapshots = await adapter.listSessionSnapshots({ maxSessionLogBytes: 10 });
    assert.equal(snapshots.length, 0);
    assert.equal(read, false);
    const errors = adapter.takeReadErrors();
    assert.equal(errors.length, 1);
    assert.match(errors[0], /超过同步上限/);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('streamed import builds the current DSH header and writes batches through persistence', async () => {
  const created = [];
  const appended = [];
  let flushed = false;
  let closed = false;
  const attached = [];
  const ctx = {
    get(name) {
      if (name === 'sessionPersistence') {
        return {
          async create(header, options) {
            created.push({ header, options });
            return {
              async append(batch) { appended.push(batch); },
              async flush() { flushed = true; },
              async close() { closed = true; },
            };
          },
        };
      }
      if (name === 'workspaceRegistry') {
        return {
          async resolveByPath(directory) {
            return { async attachSession(id) { attached.push({ id, directory }); } };
          },
        };
      }
      return undefined;
    },
  };
  const adapter = createDshAdapter(ctx);
  const first = [ev(0), ev(1)];
  const second = [ev(2)];
  async function* batches() {
    yield first;
    yield second;
  }
  await adapter.importSessionStream({
    id: 'session-streamed-import',
    header: {
      createdAt: 1234,
      cwd: 'C:\\Remote\\workspace',
      isSeeded: false,
      agentPreset: 'standard',
    },
    inheritedEventCount: 0,
    batches: batches(),
    workspacePath: 'C:\\Local\\workspace',
    branchFrom: null,
  });
  assert.equal(created.length, 1);
  assert.equal(created[0].header.version, 4);
  assert.equal(created[0].header.id, 'session-streamed-import');
  assert.equal(created[0].header.createdAt, 1234);
  assert.equal(created[0].header.cwd, 'C:\\Local\\workspace');
  assert.equal(created[0].header.isSeeded, false);
  assert.equal(created[0].header.agentPreset, 'standard');
  assert.deepEqual(created[0].options, { inheritedEventCount: 0 });
  assert.deepEqual(appended, [first, second]);
  assert.equal(flushed, true);
  assert.equal(closed, true);
  assert.deepEqual(attached, [{ id: 'session-streamed-import', directory: 'C:\\Local\\workspace' }]);
});

test('streamed live append writes every batch, updates the turn cache, and flushes once', async () => {
  const liveEvents = [];
  let flushes = 0;
  const live = {
    append(inputs) {
      const appended = inputs.map(([type, data]) => {
        const event = {
          type,
          seq: liveEvents.length,
          time: 5000 + liveEvents.length,
          ...(data === undefined ? {} : { data }),
        };
        liveEvents.push(event);
        return event;
      });
      return appended;
    },
    eventAt(seq) { return liveEvents[seq]; },
  };
  const phase = { kind: 'idle', lastTurn: 3 };
  const agent = { status: 'idle', phase };
  const ctx = {
    get(name) {
      if (name === 'sessions') {
        return {
          get: (id) => (id === 'session-live-stream' ? live : undefined),
          async flush() { flushes += 1; },
        };
      }
      if (name === 'agents') {
        return { get: (id) => (id === 'session-live-stream' ? agent : undefined) };
      }
      return undefined;
    },
  };
  const adapter = createDshAdapter(ctx);
  async function* batches() {
    yield [
      { type: 'user/message', seq: 0, time: 1, data: { role: 'user' } },
      { type: 'turn/start', seq: 1, time: 2, data: { turn: 4 } },
    ];
    yield [
      { type: 'assistant/message', seq: 2, time: 3, data: { role: 'assistant' } },
      { type: 'turn/end', seq: 3, time: 4, data: { turn: 4 } },
    ];
  }
  const count = await adapter.appendSessionStream('session-live-stream', batches());
  assert.equal(count, 4);
  assert.equal(liveEvents.length, 4);
  assert.equal(liveEvents[1].type, 'turn/start');
  assert.equal(phase.lastTurn, 4);
  assert.equal(flushes, 1);
});
