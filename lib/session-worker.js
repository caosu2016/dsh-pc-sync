/**
 * Isolated worker for work that would otherwise expand a whole Session log in
 * the DSH Host heap. It speaks newline-delimited JSON over stdio and never
 * imports Cordis or any Host service, so it can be killed and respawned
 * without touching live Sessions.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { constants, zstdCompressSync } from 'node:zlib';
import {
  attachmentKey,
  collectAttachmentRefs,
  conversationLineageEvent,
  createArrayDigest,
  eventsDigest,
  lineageDigestEvent,
  rewriteAttachmentRefs,
  rewriteDeliverySessionIds,
} from './util.js';
import { createWorkspacePathRewriter } from './path-mapping.js';
import { compareNormalized, lineagePrefixRawLength } from './session-compare.js';
import { withPluginRecordMarkers } from './session-log-repair.js';
import {
  SessionSummaryAccumulator,
  openSnapshotV2Stream,
  openStoredSessionStream,
  writeSnapshotV2,
} from './session-stream.js';

function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}

async function scanLocal(payload) {
  const rewriter = createWorkspacePathRewriter(payload.pathMappings || []);
  const stream = await openStoredSessionStream(String(payload.file || ''));
  const header = rewriter(stream.header);
  const acc = new SessionSummaryAccumulator();
  for await (const event of stream.events) {
    acc.add(rewriter(event));
  }
  return {
    header,
    inheritedEventCount: stream.inheritedEventCount,
    ...acc.finish(),
  };
}

async function exportLocal(payload) {
  const rewriter = createWorkspacePathRewriter(payload.pathMappings || []);
  const stream = await openStoredSessionStream(String(payload.file || ''));
  const header = rewriter(stream.header);
  const sessionId = header.id;
  async function* localized() {
    for await (const event of stream.events) yield rewriter(event);
  }
  const meta = await writeSnapshotV2({
    directory: String(payload.directory || ''),
    sessionId,
    header,
    inheritedEventCount: payload.inheritedEventCount ?? stream.inheritedEventCount,
    events: localized(),
    workspaceKey: payload.workspaceKey ?? null,
    exportedBy: payload.exportedBy || '',
    exportedAt: payload.exportedAt || new Date().toISOString(),
    maxShardBytes: payload.maxShardBytes,
    batchEvents: payload.batchEvents,
    batchBytes: payload.batchBytes,
  });
  return meta;
}

async function createRemoteSource(descriptor, rewriter) {
  if (descriptor.format === 'v2') {
    const metaFile = String(descriptor.file || '');
    // Read the small meta envelope once for identity and stream a fresh
    // decompressor for every pass over the event body.
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    if (!meta || meta.snapshotVersion !== 2 || typeof meta.sessionId !== 'string' || !meta.header) {
      throw new Error('v2 远程会话快照格式无效');
    }
    return {
      header: meta.header,
      localizedHeader: rewriter(meta.header),
      inheritedEventCount: meta.inheritedEventCount ?? 0,
      eventCount: meta.eventCount,
      eventDigest: meta.eventDigest || '',
      streamFactory: () => (async function* () {
        const opened = await openSnapshotV2Stream(metaFile);
        for await (const event of opened.events) yield rewriter(event);
      })(),
    };
  }
  if (descriptor.format === 'v1') {
    const snapshot = JSON.parse(fs.readFileSync(String(descriptor.file || ''), 'utf8'));
    if (snapshot?.schemaVersion !== 1 || !snapshot.header || !Array.isArray(snapshot.events)) {
      throw new Error('v1 远程会话快照格式无效');
    }
    return {
      header: snapshot.header,
      localizedHeader: rewriter(snapshot.header),
      inheritedEventCount: snapshot.inheritedEventCount ?? 0,
      eventCount: snapshot.events.length,
      eventDigest: snapshot.eventDigest || '',
      streamFactory: () => (async function* () {
        for (const event of snapshot.events) yield rewriter(event);
      })(),
    };
  }
  throw new Error('未知的远程会话快照格式');
}

function localLocalizedFactory(file, rewriter) {
  return () => (async function* () {
    const stream = await openStoredSessionStream(file);
    for await (const event of stream.events) yield rewriter(event);
  })();
}

async function inspectTrailingBareEndSeeds(file) {
  const stream = await openStoredSessionStream(file);
  let eventCount = 0;
  let trailing = 0;
  for await (const event of stream.events) {
    eventCount += 1;
    if (event?.type === 'session/end-seed' && event?.data?.inherited !== true) trailing += 1;
    else trailing = 0;
  }
  return { eventCount, trailing };
}

function localTrimmedLocalizedFactory(file, rewriter, keepCount) {
  return () => (async function* () {
    const stream = await openStoredSessionStream(file);
    let index = 0;
    for await (const event of stream.events) {
      if (index >= keepCount) break;
      index += 1;
      yield rewriter(event);
    }
  })();
}

function createNdjsonWriter(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'w');
  let lines = [];
  let bytes = 0;
  const flush = () => {
    if (lines.length === 0) return;
    fs.writeSync(fd, `${lines.join('\n')}\n`);
    lines = [];
    bytes = 0;
  };
  let closed = false;
  return {
    add(event) {
      const line = JSON.stringify(event);
      if (typeof line !== 'string') throw new Error('计划输出事件无法序列化');
      lines.push(line);
      bytes += Buffer.byteLength(line, 'utf8') + 1;
      if (lines.length >= 64 || bytes >= 1024 * 1024) flush();
    },
    finish() {
      if (closed) return;
      flush();
      fs.closeSync(fd);
      closed = true;
    },
    abort() {
      if (closed) return;
      try { fs.closeSync(fd); } catch { /* best effort */ }
      closed = true;
    },
  };
}

/**
 * Write the events Host should install for a planned append/import.
 * Delivery markers and plugin-record envelope markers are finalized here;
 * attachment references are left in their remote form for the Host to remap
 * once it has saved attachment objects.
 */
async function writePlannedEvents({
  remote,
  rewriter,
  outputFile,
  startIndex,
  targetId,
  deliveryInherited,
  importMode,
}) {
  const writer = createNdjsonWriter(outputFile);
  const refs = new Map();
  let sourceIndex = 0;
  let written = 0;
  let markerAtCut = false;
  try {
    for await (const stored of remote.rawStreamFactory()) {
      const index = sourceIndex;
      sourceIndex += 1;
      if (index < startIndex) continue;
      if (stored?.type === 'session/end-seed' && stored?.data?.inherited === true
        && index === remote.inheritedEventCount) {
        markerAtCut = true;
      }
      let event = rewriter(stored);
      event = rewriteDeliverySessionIds([event], deliveryInherited, targetId)[0];
      event = withPluginRecordMarkers([event]).events[0];
      writer.add(event);
      written += 1;
      for (const { kind, ref } of collectAttachmentRefs([event])) {
        const key = attachmentKey(kind, ref);
        if (!refs.has(key)) refs.set(key, { kind, ref });
      }
    }
    let effectiveInherited = deliveryInherited;
    if (importMode && remote.localizedHeader.isSeeded && !markerAtCut) {
      // Mirrors sessionData.create's seeded import repair: when the snapshot
      // lost its inherited cut marker, the whole seed becomes inherited and a
      // fresh marker is appended at the end.
      const markerSeq = written;
      const marker = {
        type: 'session/end-seed',
        seq: markerSeq,
        time: Date.now(),
        data: { inherited: true },
      };
      writer.add(marker);
      written += 1;
      effectiveInherited = markerSeq;
    }
    writer.finish();
    return {
      inheritedEventCount: effectiveInherited,
      eventCount: written,
      attachmentRefs: [...refs.values()],
    };
  } catch (error) {
    writer.abort();
    throw error;
  }
}

async function planRemote(payload) {
  const rewriter = createWorkspacePathRewriter(payload.pathMappings || []);
  const remote = await createRemoteSource(payload.remote || {}, rewriter);
  // For writing we need the raw (unlocalized) event stream, because
  // writePlannedEvents applies the localizer exactly once.
  remote.rawStreamFactory = async function* () {
    if ((payload.remote || {}).format === 'v2') {
      const opened = await openSnapshotV2Stream(String(payload.remote.file || ''));
      for await (const event of opened.events) yield event;
    } else if ((payload.remote || {}).format === 'v1') {
      const snapshot = JSON.parse(fs.readFileSync(String(payload.remote.file || ''), 'utf8'));
      for (const event of snapshot.events) yield event;
    } else {
      throw new Error('未知的远程会话快照格式');
    }
  };
  const remoteFactory = remote.streamFactory;
  const local = payload.local || null;
  const localFactory = local ? localLocalizedFactory(local.file, rewriter) : null;
  const target = {
    targetId: '',
    targetKind: '',
    targetFile: '',
    targetInheritedEventCount: 0,
  };

  const makeAppendPlan = async (kind, id, file, inherited, boundary, rawCount) => {
    if (!Number.isSafeInteger(boundary) || boundary < 0) {
      return { action: 'none', reason: '会话前缀无法对齐' };
    }
    if (boundary >= remote.eventCount) {
      return { action: 'none', reason: '远端没有比本机更新的尾部事件' };
    }
    const tail = await writePlannedEvents({
      remote,
      rewriter,
      outputFile: `${String(payload.outputFile)}`,
      startIndex: boundary,
      targetId: id,
      deliveryInherited: inherited,
      importMode: false,
    });
    return {
      action: 'append',
      targetId: id,
      targetKind: kind,
      targetFile: file,
      targetStat: fs.statSync(file),
      targetInheritedEventCount: inherited,
      tailIndex: boundary,
      sourceRawCount: rawCount,
      outputFile: String(payload.outputFile),
      ...tail,
    };
  };

  const planFromPrefix = async (kind, id, file, inherited, rawCount, factory, relation) => {
    const boundary = await lineagePrefixRawLength(factory, remoteFactory, {
      prefixRawCount: rawCount,
      normalizedPrefixCount: relation.leftCount,
    });
    if (boundary === rawCount) {
      return await makeAppendPlan(kind, id, file, inherited, boundary, rawCount);
    }
    // DSH appends a bare end-seed marker when a restored Session closes. If
    // the remote tail continued after that point, trim only those trailing
    // markers (never content), then continue from the shorter raw prefix.
    const tail = await inspectTrailingBareEndSeeds(file);
    const keep = tail.eventCount - tail.trailing;
    if (tail.trailing > 0 && keep === rawCount - tail.trailing) {
      const trimmedFactory = localTrimmedLocalizedFactory(file, rewriter, keep);
      const trimmedRelation = await compareNormalized(trimmedFactory, remoteFactory, lineageDigestEvent);
      if (trimmedRelation.relation === 'left-prefix' || trimmedRelation.relation === 'equal') {
        const trimmedBoundary = await lineagePrefixRawLength(trimmedFactory, remoteFactory, {
          prefixRawCount: keep,
          normalizedPrefixCount: trimmedRelation.leftCount,
        });
        if (trimmedBoundary === keep) {
          const plan = await makeAppendPlan(kind, id, file, inherited, trimmedBoundary, rawCount);
          if (plan.action === 'append') {
            plan.trimTrailingBareEndSeeds = tail.trailing;
            plan.originalEventCount = rawCount;
          }
          return plan;
        }
      }
    }
    return {
      action: 'append-blocked',
      reason: `会话尾部空标记导致事件序号与远端更新无法对齐（本机 ${rawCount} 条，边界 ${boundary}）`,
      trailingBareEndSeeds: tail.trailing,
    };
  };

  if (local) {
    const lineage = await compareNormalized(localFactory, remoteFactory, lineageDigestEvent);
    if (lineage.relation === 'right-prefix' || lineage.relation === 'equal') {
      return { action: 'skip-contained' };
    }
    if (lineage.relation === 'left-prefix') {
      return await planFromPrefix(
        'existing',
        String(local.id || remote.localizedHeader.id),
        local.file,
        local.inheritedEventCount ?? 0,
        local.eventCount,
        localFactory,
        lineage,
      );
    }
  }

  // The original ID diverged, but an earlier branch copy of the same lineage
  // may be missing the new tail. Extend the longest qualifying copy.
  const candidates = Array.isArray(payload.branchCopies) ? [...payload.branchCopies] : [];
  candidates.sort((left, right) => (right.eventCount || 0) - (left.eventCount || 0));
  for (const candidate of candidates) {
    const candidateFactory = localLocalizedFactory(candidate.file, rewriter);
    const lineage = await compareNormalized(candidateFactory, remoteFactory, lineageDigestEvent);
    if (lineage.relation !== 'left-prefix' && lineage.relation !== 'equal') continue;
    const plan = await planFromPrefix(
      'branch-copy',
      String(candidate.id),
      candidate.file,
      candidate.inheritedEventCount ?? 0,
      candidate.eventCount,
      candidateFactory,
      lineage,
    );
    if (plan.action === 'append' || plan.action === 'none') return plan;
  }

  if (local) {
    const conversation = await compareNormalized(localFactory, remoteFactory, conversationLineageEvent);
    if (conversation.relation === 'left-prefix' || conversation.relation === 'right-prefix' || conversation.relation === 'equal') {
      return {
        action: 'skip-ui-differs',
        warning: `会话“${remote.localizedHeader.id}”在本机与远端只有标题或界面设置不同，对话正文一致或一方是另一方的延续；为避免生成重复副本，本次跳过该会话的更新。请只在一台 PC 上继续该会话，另一台把旧副本设为“停止同步”。`,
      };
    }
  }

  const isBranch = Boolean(local);
  const targetId = isBranch ? String(payload.newBranchTargetId || '') : String(remote.localizedHeader.id);
  if (!targetId) throw new Error('导入分支会话缺少新的目标会话 ID');
  const written = await writePlannedEvents({
    remote,
    rewriter,
    outputFile: String(payload.outputFile),
    startIndex: 0,
    targetId,
    deliveryInherited: remote.inheritedEventCount,
    importMode: true,
  });
  return {
    action: 'import',
    targetId,
    isBranch,
    branchFrom: isBranch ? String(remote.localizedHeader.id) : null,
    header: remote.localizedHeader,
    sourceEventCount: remote.eventCount,
    outputFile: String(payload.outputFile),
    ...written,
  };
}

function decodeRemap(payload) {
  const maps = { image: new Map(), file: new Map() };
  for (const kind of ['image', 'file']) {
    const source = payload?.[kind];
    if (!source || typeof source !== 'object') continue;
    for (const [oldId, newRef] of Object.entries(source)) maps[kind].set(oldId, newRef);
  }
  return maps;
}

/**
 * Append a pre-localized, pre-rewritten tail to a cold native DSH session log.
 * The original remains untouched until a complete copy has been built and
 * verified; a same-directory temporary file is then renamed over it.
 */
async function appendNative(payload) {
  const targetFile = String(payload.targetFile || '');
  const eventsFile = String(payload.eventsFile || '');
  const expectedEventCount = Number(payload.expectedEventCount);
  const expectedInheritedEventCount = Number(payload.expectedInheritedEventCount ?? 0);
  const trimTrailingBareEndSeeds = Number(payload.trimTrailingBareEndSeeds ?? 0);
  if (!Number.isSafeInteger(expectedEventCount) || expectedEventCount < 0) {
    throw new Error('本机追加缺少有效的事件数');
  }
  if (!Number.isSafeInteger(trimTrailingBareEndSeeds) || trimTrailingBareEndSeeds < 0) {
    throw new Error('本机追加的尾部清理数量无效');
  }
  const stat = fs.statSync(targetFile);
  const expectedStat = payload.expectedStat;
  if (expectedStat && (stat.size !== expectedStat.size || Math.abs(stat.mtimeMs - expectedStat.mtimeMs) > 0.5)) {
    throw new Error('本机会话文件在规划后发生变化，本次追加已取消');
  }
  const remap = decodeRemap(payload.attachmentRemaps || {});
  const temporary = `${targetFile}.dsh-pc-sync-${process.pid}-${Date.now()}.tmp`;
  let fd = -1;
  let appended = 0;
  let nextSeq = expectedEventCount;
  let lines = [];
  let bytes = 0;

  const writeCompressed = (text) => {
    const frame = zstdCompressSync(Buffer.from(text, 'utf8'), {
      params: { [constants.ZSTD_c_checksumFlag]: 1 },
    });
    fs.writeSync(fd, frame);
  };
  const flushBatch = () => {
    if (lines.length === 0) return;
    writeCompressed(`${lines.join('\n')}\n`);
    lines = [];
    bytes = 0;
  };
  const addPhysicalEvent = (event) => {
    const physical = JSON.stringify(event);
    lines.push(physical);
    bytes += Buffer.byteLength(physical, 'utf8') + 1;
    if (lines.length >= 128 || bytes >= 4 * 1024 * 1024) flushBatch();
  };

  try {
    if (trimTrailingBareEndSeeds > 0) {
      // Rebuild the original record without its trailing bare end-seeds, then
      // append the remote tail. All other header/event bytes are produced
      // through the same current-format logical->physical conversion.
      const original = await openStoredSessionStream(targetFile);
      fd = fs.openSync(temporary, 'w');
      writeCompressed(`${JSON.stringify({ type: 'session', ...original.header })}\n`);
      let kept = 0;
      for await (const event of original.events) {
        if (kept >= expectedEventCount) continue;
        addPhysicalEvent(event);
        kept += 1;
      }
      if (kept !== expectedEventCount || original.eventCount !== expectedEventCount + trimTrailingBareEndSeeds) {
        throw new Error(`本机会话尾部空标记数量与规划不一致：原有 ${original.eventCount} 条，保留 ${kept} 条，清理 ${trimTrailingBareEndSeeds} 条`);
      }
    } else {
      fs.copyFileSync(targetFile, temporary);
      fd = fs.openSync(temporary, 'a');
    }
    const input = readline.createInterface({
      input: fs.createReadStream(eventsFile, { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });
    for await (const line of input) {
      if (!line.trim()) continue;
      let event = JSON.parse(line);
      if (event?.seq !== nextSeq) {
        throw new Error(`追加事件序号不连续：期望 ${nextSeq}，实际 ${String(event?.seq)}`);
      }
      event = rewriteAttachmentRefs(event, remap);
      addPhysicalEvent(event);
      nextSeq += 1;
      appended += 1;
    }
    flushBatch();
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = -1;
    if (appended === 0 && trimTrailingBareEndSeeds === 0) {
      fs.rmSync(temporary, { force: true });
      return {
        appendedEvents: 0,
        finalEventCount: expectedEventCount,
        inheritedEventCount: expectedInheritedEventCount,
      };
    }
    const check = await openStoredSessionStream(temporary);
    let checked = 0;
    for await (const _event of check.events) checked += 1;
    if (checked !== expectedEventCount + appended) {
      throw new Error(`追加后校验事件数不符：期望 ${expectedEventCount + appended}，实际 ${checked}`);
    }
    if (check.inheritedEventCount !== expectedInheritedEventCount) {
      throw new Error(`追加后继承切点变化：期望 ${expectedInheritedEventCount}，实际 ${check.inheritedEventCount}`);
    }
    try {
      // Node on Windows replaces an existing file atomically when nothing
      // holds it open. A fallback two-step rename keeps the original
      // recoverable if that precondition is not met.
      fs.renameSync(temporary, targetFile);
    } catch (renameError) {
      const backup = `${targetFile}.dsh-pc-sync-backup-${Date.now()}`;
      fs.renameSync(targetFile, backup);
      try {
        fs.renameSync(temporary, targetFile);
      } catch (secondError) {
        try { fs.renameSync(backup, targetFile); } catch { /* leave backup for recovery */ }
        throw secondError;
      }
      try { fs.rmSync(backup, { force: true }); } catch { /* best effort */ }
    }
    return {
      appendedEvents: appended,
      trimmedTrailingBareEndSeeds: trimTrailingBareEndSeeds,
      finalEventCount: checked,
      inheritedEventCount: check.inheritedEventCount,
      fileSize: fs.statSync(targetFile).size,
    };
  } catch (error) {
    if (fd >= 0) {
      try { fs.closeSync(fd); } catch { /* best effort */ }
    }
    try { fs.rmSync(temporary, { force: true }); } catch { /* best effort */ }
    throw error;
  }
}

async function summarizeRemote(payload) {
  const rewriter = createWorkspacePathRewriter(payload.pathMappings || []);
  const descriptor = payload.snapshot || {};
  const localizedAcc = new SessionSummaryAccumulator();
  const storedAcc = createArrayDigest();
  let header;
  let inheritedEventCount = 0;
  let sessionId = '';
  let storedDigestFromMeta = '';
  let eventCountFromMeta;
  let headerFromSource;

  if (descriptor.format === 'v2') {
    const opened = await openSnapshotV2Stream(String(descriptor.file || ''));
    const meta = opened.meta;
    sessionId = meta.sessionId;
    inheritedEventCount = meta.inheritedEventCount ?? 0;
    storedDigestFromMeta = meta.eventDigest || '';
    eventCountFromMeta = meta.eventCount;
    headerFromSource = meta.header;
    for await (const event of opened.events) {
      storedAcc.add(event);
      localizedAcc.add(rewriter(event));
    }
  } else if (descriptor.format === 'v1') {
    const snapshot = JSON.parse(fs.readFileSync(String(descriptor.file || ''), 'utf8'));
    if (snapshot?.schemaVersion !== 1 || !snapshot.header || !Array.isArray(snapshot.events)) {
      throw new Error('v1 远程会话快照格式无效');
    }
    sessionId = String(snapshot.sessionId || snapshot.header.id || '');
    inheritedEventCount = snapshot.inheritedEventCount ?? 0;
    storedDigestFromMeta = snapshot.eventDigest || '';
    eventCountFromMeta = snapshot.events.length;
    headerFromSource = snapshot.header;
    for (const event of snapshot.events) {
      storedAcc.add(event);
      localizedAcc.add(rewriter(event));
    }
  } else {
    throw new Error('未知的远程会话快照格式');
  }

  header = rewriter(headerFromSource);
  const storedDigest = storedAcc.digest();
  const summary = localizedAcc.finish();
  return {
    sessionId,
    header,
    inheritedEventCount,
    storedDigest,
    storedDigestMatchesMeta: !storedDigestFromMeta || storedDigest === storedDigestFromMeta,
    storedDigestMatchesExpected: !descriptor.expectedEventDigest || storedDigest === descriptor.expectedEventDigest,
    eventCountFromMeta,
    ...summary,
  };
}

/** Compare one stored event's exact logical form with the full-session v1 helper (used only for diagnostics). */
async function legacyDigest(payload) {
  const snapshot = JSON.parse(fs.readFileSync(String(payload.file || ''), 'utf8'));
  if (!Array.isArray(snapshot.events)) throw new Error('快照缺少事件数组');
  return { eventDigest: eventsDigest(snapshot.events) };
}

async function handle(request) {
  switch (request.cmd) {
    case 'ping':
      return { worker: process.pid };
    case 'scan-local':
      return await scanLocal(request);
    case 'export-local':
      return await exportLocal(request);
    case 'summarize-remote':
      return await summarizeRemote(request);
    case 'plan-remote':
      return await planRemote(request);
    case 'append-native':
      return await appendNative(request);
    case 'legacy-digest':
      return await legacyDigest(request);
    default:
      throw new Error(`未知的会话 worker 命令：${String(request.cmd)}`);
  }
}

let pending = 0;
const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on('line', (line) => {
  if (!line.trim()) return;
  pending += 1;
  let request;
  try {
    request = JSON.parse(line);
  } catch (error) {
    process.stdout.write(`${JSON.stringify({ id: null, ok: false, error: errorText(error) })}\n`);
    pending -= 1;
    return;
  }
  Promise.resolve()
    .then(() => handle(request))
    .then((result) => {
      process.stdout.write(`${JSON.stringify({ id: request.id, ok: true, result })}\n`);
    })
    .catch((error) => {
      process.stdout.write(`${JSON.stringify({ id: request.id, ok: false, error: errorText(error) })}\n`);
    })
    .finally(() => {
      pending -= 1;
      if (pending === 0 && input.closed) process.exit(0);
    });
});
input.on('close', () => {
  if (pending === 0) process.exit(0);
});
process.on('uncaughtException', (error) => {
  process.stderr.write(`session worker uncaught: ${error && error.stack || error}\n`);
  process.exit(1);
});
process.on('unhandledRejection', (error) => {
  process.stderr.write(`session worker rejection: ${error && error.stack || error}\n`);
  process.exit(1);
});
