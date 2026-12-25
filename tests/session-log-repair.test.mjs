import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { zstdCompressSync } from 'node:zlib';
import { createDshAdapter } from '../lib/dsh-adapter.js';
import {
  hasMissingPluginRecordMarker,
  inferInheritedEventCount,
  readStoredSessionLog,
  repairPluginRecordMarkersInFile,
} from '../lib/session-log-repair.js';

function writeFixture(file, header, events) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const headerFrame = zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`, 'utf8'));
  const bodyFrame = zstdCompressSync(Buffer.from(`${events.map((event) => JSON.stringify(event)).join('\n')}\n`, 'utf8'));
  fs.writeFileSync(file, Buffer.concat([headerFrame, bodyFrame]));
}

function pluginFixture() {
  const header = {
    type: 'session',
    version: 4,
    id: 'session-repair',
    createdAt: 1,
    cwd: path.resolve('.'),
    isSeeded: true,
    delegationDepth: 0,
    agentPreset: 'standard',
  };
  const events = [
    { type: 'user/message', seq: 0, time: 1000, data: { role: 'user', content: [{ type: 'text', text: 'hello' }] } },
    { type: 'session/end-seed', seq: 1, time: 1001, data: { inherited: true } },
    { type: 'plugin:translator/request', seq: 2, time: 1002, data: { requestSeq: 0, text: 'hello' } },
    { type: 'plugin:translator/result', seq: 3, time: 1003, data: { requestSeq: 0, text: '你好' }, ignorable: true },
    { type: 'plugin:other/record', seq: 4, time: 1004, data: { value: 1 } },
  ];
  return { header, events };
}

test('missing ignorable markers on plugin records are repaired with an original-bytes backup', (t) => {
  const base = process.env.PC_SYNC_TEST_TMP || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'dsh-pc-sync-repair-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'sessions', 'workspace', 'session-repair', 'session.v4.jsonl.zstd');
  const { header, events } = pluginFixture();
  writeFixture(file, header, events);
  const originalBytes = fs.readFileSync(file);
  const backupDir = path.join(root, 'repairs');

  const result = repairPluginRecordMarkersInFile(file, { backupDir });
  assert.equal(result.changed, true);
  assert.equal(result.inheritedEventCount, 1);
  assert.equal(hasMissingPluginRecordMarker(result.events), false);
  assert.equal(result.events[2].ignorable, true);
  assert.equal(result.events[4].ignorable, true);
  assert.deepEqual(result.events[0], events[0]);
  assert.deepEqual(result.events[2].data, events[2].data);
  assert.deepEqual(result.events[3], events[3]);
  assert.ok(fs.existsSync(result.backupPath));
  assert.deepEqual(fs.readFileSync(result.backupPath), originalBytes);

  const reread = readStoredSessionLog(file);
  assert.deepEqual(reread.header, header);
  assert.equal(hasMissingPluginRecordMarker(reread.events), false);
  assert.equal(reread.events[2].ignorable, true);
  assert.equal(reread.events[4].ignorable, true);
  assert.equal(inferInheritedEventCount(reread.header, reread.events), 1);

  const again = repairPluginRecordMarkersInFile(file, { backupDir });
  assert.equal(again.changed, false);
  assert.equal(fs.readdirSync(backupDir).length, 1);
});

test('the DSH adapter repairs and returns an unreadable legacy plugin-record session', async (t) => {
  const base = process.env.PC_SYNC_TEST_TMP || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const root = fs.mkdtempSync(path.join(base, 'dsh-pc-sync-adapter-repair-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'sessions', 'workspace', 'session-repair', 'session.v4.jsonl.zstd');
  const { header, events } = pluginFixture();
  writeFixture(file, header, events);
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = root;
  t.after(() => {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
  });

  const ctx = {
    get(name) {
      if (name !== 'sessionQuery') return undefined;
      return {
        async listSessions() {
          return [{ header: { id: 'session-repair' } }];
        },
        async readSession(id) {
          const log = readStoredSessionLog(file);
          if (hasMissingPluginRecordMarker(log.events)) {
            throw new Error(`failed to read stored session "${id}": session "${id}" contains event type "plugin:translator/request" (seq 2) unknown to this harness and not marked ignorable; refusing to interpret the log (raw log: ${file})`);
          }
          return {
            session: log.header,
            events: log.events,
            inheritedEventCount: inferInheritedEventCount(log.header, log.events),
          };
        },
      };
    },
  };
  const adapter = createDshAdapter(ctx);
  const snapshots = await adapter.listSessionSnapshots();
  assert.equal(snapshots.length, 1);
  assert.equal(snapshots[0].header.id, 'session-repair');
  assert.equal(snapshots[0].events[2].ignorable, true);
  assert.equal(snapshots[0].events[4].ignorable, true);
  assert.equal(snapshots[0].inheritedEventCount, 1);
  assert.deepEqual(adapter.takeReadErrors(), []);
  assert.equal(hasMissingPluginRecordMarker(readStoredSessionLog(file).events), false);

  // A later sync reads the repaired file normally rather than repairing again.
  const second = await adapter.listSessionSnapshots();
  assert.equal(second.length, 1);
  assert.equal(second[0].events[2].ignorable, true);
});
