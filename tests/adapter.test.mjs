import assert from 'node:assert/strict';
import test from 'node:test';
import { createDshAdapter } from '../lib/dsh-adapter.js';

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
