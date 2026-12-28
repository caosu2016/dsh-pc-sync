import assert from 'node:assert/strict';
import test from 'node:test';
import { createAutoSyncController } from '../index.js';

test('an automatic sync request arriving while one is active is replayed after it settles', async () => {
  let releaseFirst;
  const first = new Promise((resolve) => { releaseFirst = resolve; });
  let active = first;
  let calls = 0;
  const engine = {
    state: { paused: false, remoteUrl: 'ssh://example/repo.git' },
    get activeSync() { return active; },
    syncNow() {
      calls += 1;
      return Promise.resolve({ ok: true });
    },
  };
  const controller = createAutoSyncController(engine, () => {}, { retryMs: 10 });
  controller.triggerAuto(); // First request sees the existing active sync and waits.
  assert.equal(calls, 0);
  active = null;
  releaseFirst();
  await first;
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.equal(calls, 1);
  controller.dispose();
});

test('queued automatic sync is dropped when the user pauses syncing', async () => {
  let releaseFirst;
  const first = new Promise((resolve) => { releaseFirst = resolve; });
  const engine = {
    state: { paused: false, remoteUrl: 'ssh://example/repo.git' },
    activeSync: first,
    syncNow() {
      throw new Error('must not start while paused');
    },
  };
  const controller = createAutoSyncController(engine, () => {}, { retryMs: 10 });
  controller.triggerAuto();
  engine.state.paused = true;
  engine.activeSync = null;
  releaseFirst();
  await first;
  await new Promise((resolve) => setTimeout(resolve, 45));
  controller.dispose();
});
