import fs from 'node:fs';
import path from 'node:path';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';
import { isPluginRecordType } from './util.js';

/**
 * DSH 0.3 writes plugin records as events marked `ignorable: true`. The marker
 * is part of the durable envelope: a reader that does not know the plugin type
 * must be allowed to skip it. Older 0.2.x builds replayed records through
 * Session.append(), which silently dropped the marker. These helpers identify
 * and repair exactly that damage; they never rewrite ordinary conversation
 * payloads and never guess a marker for non-plugin events.
 */
export function hasMissingPluginRecordMarker(events) {
  return Array.isArray(events)
    && events.some((event) => isPluginRecordType(event?.type) && event.ignorable === undefined);
}

export function withPluginRecordMarkers(events) {
  let changed = false;
  const output = events.map((event) => {
    if (!isPluginRecordType(event?.type) || event.ignorable !== undefined) return event;
    changed = true;
    return { ...event, ignorable: true };
  });
  return { events: changed ? output : events, changed };
}

export function readStoredSessionLog(filePath) {
  const text = zstdDecompressSync(fs.readFileSync(filePath)).toString('utf8');
  const lines = text.split('\n');
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 0) throw new Error('会话日志为空');
  const header = JSON.parse(lines[0]);
  if (!header || header.type !== 'session') throw new Error('会话日志缺少有效的会话头');
  const events = lines.slice(1).map((line, index) => {
    try {
      return JSON.parse(line);
    } catch (error) {
      throw new Error(`会话日志第 ${index + 1} 条事件无法解析：${error instanceof Error ? error.message : String(error)}`);
    }
  });
  return { header, events };
}

export function inferInheritedEventCount(header, events, fallback) {
  if (!header?.isSeeded) return 0;
  const marker = events.findIndex((event) => event?.type === 'session/end-seed'
    && event?.data?.inherited === true);
  if (marker >= 0) return marker;
  return Number.isInteger(fallback) && fallback >= 0 ? fallback : 0;
}

function writeStoredSessionLog(filePath, header, events) {
  const headerFrame = zstdCompressSync(Buffer.from(`${JSON.stringify(header)}\n`, 'utf8'));
  const frames = [headerFrame];
  if (events.length > 0) {
    const body = `${events.map((event) => JSON.stringify(event)).join('\n')}\n`;
    frames.push(zstdCompressSync(Buffer.from(body, 'utf8')));
  }
  const temporary = `${filePath}.repair-${process.pid}-${Date.now()}.tmp`;
  fs.writeFileSync(temporary, Buffer.concat(frames));
  try {
    fs.renameSync(temporary, filePath);
  } catch (error) {
    fs.rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * Restore the ignorable envelope marker on DSH plugin records in one raw v4
 * session log. The original bytes are backed up before the file is replaced.
 */
export function repairPluginRecordMarkersInFile(filePath, { backupDir } = {}) {
  const { header, events } = readStoredSessionLog(filePath);
  const { events: repairedEvents, changed } = withPluginRecordMarkers(events);
  const inheritedEventCount = inferInheritedEventCount(header, repairedEvents);
  if (!changed) {
    return { changed: false, header, events: repairedEvents, inheritedEventCount };
  }

  let backupPath = '';
  if (backupDir) {
    fs.mkdirSync(backupDir, { recursive: true });
    const sessionId = path.basename(path.dirname(filePath));
    backupPath = path.join(backupDir, `${sessionId}.${Date.now()}.zstd`);
    fs.copyFileSync(filePath, backupPath);
  }
  writeStoredSessionLog(filePath, header, repairedEvents);
  return { changed: true, header, events: repairedEvents, inheritedEventCount, backupPath };
}

function isBareEndSeed(event) {
  return event?.type === 'session/end-seed' && event?.data?.inherited !== true;
}

/**
 * DSH appends a bare `session/end-seed` when a restored Session is closed.
 * If a remote snapshot continued the same session after that point, the local
 * raw event list is one entry longer than the shared lineage prefix and its
 * sequence number collides with the remote tail. Remove only trailing bare
 * end-seed markers (never conversation events), after backing up the exact
 * original bytes, so the normal append path can continue with contiguous
 * sequence numbers.
 */
export function trimTrailingBareEndSeedInFile(filePath, {
  backupDir,
  expectedLength,
  expectedTrailingCount,
} = {}) {
  const { header, events } = readStoredSessionLog(filePath);
  const inheritedEventCount = inferInheritedEventCount(header, events);
  if (Number.isInteger(expectedLength) && events.length !== expectedLength) {
    throw new Error(`本地会话事件数不符：磁盘 ${events.length}，内存快照 ${expectedLength}`);
  }
  let trailing = 0;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    if (!isBareEndSeed(events[index])) break;
    trailing += 1;
  }
  if (trailing === 0) {
    return { changed: false, header, events, inheritedEventCount };
  }
  if (Number.isInteger(expectedTrailingCount) && trailing !== expectedTrailingCount) {
    throw new Error(`本地会话尾部空标记数量不符：磁盘 ${trailing}，内存快照 ${expectedTrailingCount}`);
  }
  const trimmedEvents = events.slice(0, events.length - trailing);
  let backupPath = '';
  if (backupDir) {
    fs.mkdirSync(backupDir, { recursive: true });
    const sessionId = path.basename(path.dirname(filePath));
    backupPath = path.join(backupDir, `${sessionId}.trim-end-seed-${Date.now()}.zstd`);
    fs.copyFileSync(filePath, backupPath);
  }
  writeStoredSessionLog(filePath, header, trimmedEvents);
  return {
    changed: true,
    header,
    events: trimmedEvents,
    trimmed: trailing,
    inheritedEventCount: inferInheritedEventCount(header, trimmedEvents),
    backupPath,
  };
}

export function findStoredSessionFile(sessionsRoot, sessionId) {
  if (!fs.existsSync(sessionsRoot)) return '';
  for (const project of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
    if (!project.isDirectory()) continue;
    const file = path.join(sessionsRoot, project.name, sessionId, 'session.v4.jsonl.zstd');
    if (fs.existsSync(file)) return file;
  }
  return '';
}

export function errorOnlyCausedByMissingPluginRecordMarker(error) {
  const message = error instanceof Error ? error.message : String(error);
  return /unknown to this harness and not marked ignorable/i.test(message)
    && /contains event type "plugin:/i.test(message);
}
