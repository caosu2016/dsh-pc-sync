import assert from 'node:assert/strict';
import test from 'node:test';
import { mergeTombstones, tombstoneDeleted } from '../lib/util.js';

test('tombstones merge latest-wins across devices', () => {
  const deleted = { state: 'deleted', at: '2026-01-01T00:00:00.000Z', createdAt: 1 };
  const restored = { state: 'restored', at: '2026-01-02T00:00:00.000Z', createdAt: 1 };
  const merged = mergeTombstones({ a: deleted }, { a: restored });
  assert.deepEqual(merged.a, restored);
  const deletedAgain = mergeTombstones(merged, {
    a: { state: 'deleted', at: '2026-01-03T00:00:00.000Z', createdAt: 1 },
  });
  assert.equal(deletedAgain.a.state, 'deleted');
});

test('a tombstone only deletes the same Session identity', () => {
  const tombstones = { a: { state: 'deleted', at: '2026-01-01T00:00:00.000Z', createdAt: 1 } };
  assert.equal(tombstoneDeleted(tombstones, { id: 'a', createdAt: 1 }), true);
  assert.equal(tombstoneDeleted(tombstones, { id: 'a', createdAt: 2 }), false);
  assert.equal(tombstoneDeleted(tombstones, { id: 'b', createdAt: 1 }), false);
  assert.equal(tombstoneDeleted({ a: { state: 'restored', at: '2026-01-02T00:00:00.000Z', createdAt: 1 } }, { id: 'a', createdAt: 1 }), false);
});
