/**
 * Streaming primitives for large Session logs.
 *
 * DSH's public session query returns a validated logical event array. That is
 * convenient for ordinary reads, but on a multi-tens-of-MB zstd log it turns
 * one compressed snapshot into hundreds of MB of parsed objects in the Host
 * heap. These helpers never retain the event stream: they decode the current
 * on-disk v4 format one line at a time and write/read compressed, chunked v2
 * snapshots with an event digest that is byte-for-byte the same as the legacy
 * `eventsDigest()`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import { createZstdDecompress, zstdCompressSync } from 'node:zlib';
import {
  attachmentKey,
  collectAttachmentRefs,
  conversationLineageEvent,
  createArrayDigest,
  isPathInside,
  lineageDigestEvent,
} from './util.js';

export const SNAPSHOT_V2_VERSION = 2;
export const SNAPSHOT_V2_META = 'meta.json';
export const SNAPSHOT_V2_SHARD_BYTES = 32 * 1024 * 1024;

/** Split a decompressed byte stream into LF-terminated JSONL records without materializing the file. */
async function* readLinesFromStream(stream, cleanup = () => {}) {
  const decoder = new StringDecoder('utf8');
  let pending = '';
  try {
    for await (const chunk of stream) {
      pending += decoder.write(chunk);
      let newline;
      while ((newline = pending.indexOf('\n')) >= 0) {
        let line = pending.slice(0, newline);
        pending = pending.slice(newline + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        yield line;
      }
    }
    pending += decoder.end();
    if (pending.length > 0) {
      if (pending.endsWith('\r')) pending = pending.slice(0, -1);
      yield pending;
    }
  } finally {
    try {
      cleanup();
    } catch {
      // Cleanup must not hide the decode error that ended the stream.
    }
  }
}

function zstdFileLines(filePath) {
  const source = fs.createReadStream(filePath);
  const decompress = createZstdDecompress();
  source.on('error', (error) => decompress.destroy(error));
  source.pipe(decompress);
  return readLinesFromStream(decompress, () => {
    if (!decompress.destroyed) decompress.destroy();
    if (!source.destroyed) source.destroy();
  });
}

/**
 * Expand DSH's lossless `sourceEventSeqs` range form back into the exact
 * logical array. Short runs are stored as plain members; long runs as
 * [start, end] pairs (see the released v2 physical row decoder).
 */
function expandSourceEventSeqs(value) {
  if (!Array.isArray(value) || !value.some(Array.isArray)) return value;
  const output = [];
  for (const entry of value) {
    if (Array.isArray(entry)) {
      if (entry.length !== 2 || !Number.isSafeInteger(entry[0]) || !Number.isSafeInteger(entry[1])
        || entry[0] > entry[1] || entry[0] < 0) {
        throw new Error('sourceEventSeqs 区间格式无效');
      }
      for (let current = entry[0]; current <= entry[1]; current += 1) output.push(current);
    } else {
      if (!Number.isSafeInteger(entry) || entry < 0) throw new Error('sourceEventSeqs 成员格式无效');
      output.push(entry);
    }
  }
  return output;
}

function logicalStoredEvent(row, index) {
  if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.type !== 'string') {
    throw new Error(`第 ${index} 条会话事件格式无效`);
  }
  if (row.seq !== index) {
    throw new Error(`第 ${index} 条会话事件序号不连续（seq=${String(row.seq)}）`);
  }
  if (row.sourceEventSeqs === undefined) return row;
  const expanded = expandSourceEventSeqs(row.sourceEventSeqs);
  return expanded === row.sourceEventSeqs ? row : { ...row, sourceEventSeqs: expanded };
}

/**
 * Open a current on-disk DSH v4 zstd session log as a streaming event source.
 * The header becomes the logical SessionHeader (without the physical `type`
 * discriminator). `inheritedEventCount` is filled as the stream reaches its
 * inherited seed marker and is final after iteration completes.
 */
export async function openStoredSessionStream(filePath) {
  const lines = zstdFileLines(filePath);
  const first = await lines.next();
  if (first.done || !first.value) throw new Error('会话日志为空');
  let physical;
  try {
    physical = JSON.parse(first.value);
  } catch (error) {
    throw new Error(`会话日志头部无法解析：${error instanceof Error ? error.message : String(error)}`);
  }
  if (!physical || physical.type !== 'session') throw new Error('会话日志缺少有效的会话头');
  if (physical.version !== 4) throw new Error(`流式读取仅支持会话格式 v4（实际为 v${String(physical.version)}）`);
  const { type: _physicalType, ...header } = physical;

  let eventCount = 0;
  let inheritedEventCount = 0;
  let inheritedSeen = false;

  async function* events() {
    for await (const line of lines) {
      if (!line) continue;
      let row;
      try {
        row = JSON.parse(line);
      } catch (error) {
        throw new Error(`第 ${eventCount} 条会话事件无法解析：${error instanceof Error ? error.message : String(error)}`);
      }
      const event = logicalStoredEvent(row, eventCount);
      if (event.type === 'session/end-seed' && event.data?.inherited === true && !inheritedSeen) {
        inheritedEventCount = eventCount;
        inheritedSeen = true;
      }
      eventCount += 1;
      yield event;
    }
  }

  return {
    header,
    events: events(),
    get inheritedEventCount() { return inheritedEventCount; },
    get eventCount() { return eventCount; },
  };
}

/** Per-session summary computed in one pass over events without retaining them. */
export class SessionSummaryAccumulator {
  constructor() {
    this.eventCount = 0;
    this.rawDigest = createArrayDigest();
    this.lineageDigest = createArrayDigest();
    this.conversationDigest = createArrayDigest();
    this.hasConversationContent = false;
    this.turnOpen = false;
    this.latestEventTime = 0;
    this.attachments = new Map();
    this.finished = null;
  }

  add(event) {
    this.eventCount += 1;
    this.rawDigest.add(event);
    if (event?.type === 'user/message' || event?.type === 'assistant/message') {
      this.hasConversationContent = true;
    }
    if (event?.type === 'turn/start') this.turnOpen = true;
    else if (event?.type === 'turn/end') this.turnOpen = false;
    if (typeof event?.time === 'number' && event.time > this.latestEventTime) {
      this.latestEventTime = event.time;
    }
    const lineage = lineageDigestEvent(event);
    if (lineage !== null) this.lineageDigest.add(lineage);
    const conversation = conversationLineageEvent(event);
    if (conversation !== null) this.conversationDigest.add(conversation);
    for (const { kind, ref } of collectAttachmentRefs([event])) {
      const key = attachmentKey(kind, ref);
      if (!this.attachments.has(key)) this.attachments.set(key, { kind, ref });
    }
  }

  finish() {
    if (this.finished) return this.finished;
    this.finished = {
      eventCount: this.eventCount,
      eventDigest: this.rawDigest.digest(),
      lineageDigest: this.lineageDigest.digest(),
      conversationDigest: this.conversationDigest.digest(),
      hasConversationContent: this.hasConversationContent,
      hasUnfinishedTurn: this.turnOpen,
      latestEventTime: this.latestEventTime,
      attachmentRefs: [...this.attachments.values()],
    };
    return this.finished;
  }
}

function assertSafeSessionId(sessionId) {
  if (typeof sessionId !== 'string' || sessionId.length === 0) throw new Error('v2 快照缺少会话 ID');
}

/** One shard file's metadata, used by the v2 snapshot reader. */
function shardMetadata(file, bytes, sha256) {
  return { file, bytes, sha256 };
}

/**
 * Write one v2 session snapshot into a fresh directory. Events must already be
 * in their exported (path-localized) logical form. The function creates
 * `meta.json` plus one or more zstd-compressed JSONL shards, each bounded well
 * below GitHub's per-file limit.
 */
export async function writeSnapshotV2({
  directory,
  sessionId,
  header,
  inheritedEventCount = 0,
  events,
  workspaceKey = null,
  exportedBy = '',
  exportedAt = new Date().toISOString(),
  maxShardBytes = SNAPSHOT_V2_SHARD_BYTES,
  batchEvents = 128,
  batchBytes = 4 * 1024 * 1024,
}) {
  assertSafeSessionId(sessionId);
  if (fs.existsSync(directory)) throw new Error(`v2 快照目录已存在：${directory}`);
  fs.mkdirSync(directory, { recursive: true });
  const accumulator = new SessionSummaryAccumulator();
  const shards = [];
  let shardIndex = 0;
  let shardFd = -1;
  let shardHash = null;
  let shardBytes = 0;
  let shardFile = '';
  let lines = [];
  let lineBytes = 0;

  const closeShard = () => {
    if (shardFd < 0) return;
    fs.fsyncSync(shardFd);
    fs.closeSync(shardFd);
    shardFd = -1;
    shards.push(shardMetadata(shardFile, shardBytes, shardHash.digest('hex')));
    shardHash = null;
    shardBytes = 0;
    shardFile = '';
    shardIndex += 1;
  };

  const flushBatch = () => {
    if (lines.length === 0) return;
    const frame = zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8'));
    if (shardFd < 0) {
      shardFile = `part-${String(shardIndex).padStart(6, '0')}.zst`;
      shardFd = fs.openSync(path.join(directory, shardFile), 'w');
      shardHash = createHash('sha256');
      shardBytes = 0;
    } else if (shardBytes > 0 && shardBytes + frame.length > maxShardBytes) {
      closeShard();
      shardFile = `part-${String(shardIndex).padStart(6, '0')}.zst`;
      shardFd = fs.openSync(path.join(directory, shardFile), 'w');
      shardHash = createHash('sha256');
      shardBytes = 0;
    }
    fs.writeSync(shardFd, frame);
    shardHash.update(frame);
    shardBytes += frame.length;
    lines = [];
    lineBytes = 0;
  };

  try {
    for await (const event of events) {
      let line;
      try {
        line = JSON.stringify(event);
      } catch (error) {
        throw new Error(`事件无法序列化：${error instanceof Error ? error.message : String(error)}`);
      }
      if (typeof line !== 'string') throw new Error('事件无法序列化为 JSON');
      lines.push(line);
      lineBytes += Buffer.byteLength(line, 'utf8') + 1;
      accumulator.add(event);
      if (lines.length >= batchEvents || lineBytes >= batchBytes) flushBatch();
    }
    flushBatch();
    closeShard();
  } catch (error) {
    try { if (shardFd >= 0) fs.closeSync(shardFd); } catch { /* best-effort */ }
    throw error;
  }

  const summary = accumulator.finish();
  const meta = {
    snapshotVersion: SNAPSHOT_V2_VERSION,
    sessionId,
    header,
    inheritedEventCount,
    eventCount: summary.eventCount,
    eventDigest: summary.eventDigest,
    lineageDigest: summary.lineageDigest,
    conversationDigest: summary.conversationDigest,
    hasConversationContent: summary.hasConversationContent,
    hasUnfinishedTurn: summary.hasUnfinishedTurn,
    latestEventTime: summary.latestEventTime,
    workspaceKey,
    exportedBy,
    exportedAt,
    shards,
  };
  fs.writeFileSync(path.join(directory, SNAPSHOT_V2_META), JSON.stringify(meta), 'utf8');
  return meta;
}

function readSnapshotMeta(metaFile) {
  const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  if (!meta || meta.snapshotVersion !== SNAPSHOT_V2_VERSION || typeof meta.sessionId !== 'string'
    || !meta.header || !Array.isArray(meta.shards)) {
    throw new Error('v2 会话快照格式无效');
  }
  return meta;
}

/**
 * Open a v2 session snapshot as a streaming event source. Every shard stays
 * compressed until its lines are decoded. Event digest verification is left to
 * the caller's accumulator so it can hash the localized stream it actually
 * installs.
 */
export async function openSnapshotV2Stream(metaFile) {
  const meta = readSnapshotMeta(metaFile);
  const directory = path.dirname(metaFile);

  async function* events() {
    let count = 0;
    for (const shard of meta.shards) {
      const file = path.resolve(directory, String(shard?.file || ''));
      if (!isPathInside(directory, file)) throw new Error('v2 快照分片路径越界');
      for await (const line of zstdFileLines(file)) {
        if (!line) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch (error) {
          throw new Error(`v2 快照第 ${count} 条事件无法解析：${error instanceof Error ? error.message : String(error)}`);
        }
        if (event?.seq !== count) throw new Error(`v2 快照第 ${count} 条事件序号不连续`);
        count += 1;
        yield event;
      }
    }
    if (typeof meta.eventCount === 'number' && count !== meta.eventCount) {
      throw new Error(`v2 快照事件数不符：meta ${meta.eventCount}，实际 ${count}`);
    }
  }

  return { meta, header: meta.header, events: events() };
}
