import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { cloneJson, isPluginRecordType, newSessionId, safeName } from './util.js';
import {
  errorOnlyCausedByMissingPluginRecordMarker,
  findStoredSessionFile,
  hasMissingPluginRecordMarker,
  repairPluginRecordMarkersInFile,
  trimTrailingBareEndSeedInFile,
  withPluginRecordMarkers,
} from './session-log-repair.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.resolve(here, '..');

/**
 * DSH 0.3 exposes a Workspace's directory as `workspace.path`.
 * DSH 0.4 moved directories into the workspace's Environment; the
 * Workspace now carries `defaultEnvironmentId` instead. Keep both shapes
 * working so the same plugin release can serve PCs on either DSH version.
 */
function workspaceDirectory(registry, workspace) {
  if (!workspace) return '';
  if (typeof workspace.path === 'string' && workspace.path) return workspace.path;
  const environmentId = workspace.defaultEnvironmentId;
  const environments = registry?.environments;
  if (environmentId && environments && typeof environments.mainDirectory === 'function') {
    try {
      const directory = environments.mainDirectory(environmentId);
      if (typeof directory === 'string' && directory) return directory;
    } catch {
      // Fall through to an empty path; the caller skips or reports the workspace.
    }
  }
  return '';
}

function plainWorkspace(registry, workspace) {
  return {
    id: String(workspace.id),
    path: String(workspaceDirectory(registry, workspace)),
    title: String(workspace.title || ''),
  };
}

/**
 * Convert a stored Session event into the public Session.append() input shape.
 * DSH stamps the new local seq/time itself; all conversation data and surface
 * intent must survive unchanged so the live Agent can continue this log.
 */
function sessionAppendInput(event) {
  const input = [event.type, event.data];
  if (event.surfaceOp !== undefined) {
    input.push({
      surfaceOp: event.surfaceOp,
      ...(event.sourceEventSeqs === undefined ? {} : { sourceEventSeqs: event.sourceEventSeqs }),
    });
  }
  return input;
}

let cachedAppendPluginRecord = null;
let cachedBuildSessionHeader = null;

/**
 * Resolve the installed Session package's header builder. Streamed imports
 * write batches through the persistence service directly instead of building
 * an entire PersistedSessionData array in the Host heap.
 */
export async function loadDshSessionExports() {
  if (cachedBuildSessionHeader) return cachedBuildSessionHeader;
  const specifier = '@deepseek-ai/dsh-session';
  const failures = [];
  try {
    const mod = await import(specifier);
    if (typeof mod.buildSessionHeader === 'function') {
      cachedBuildSessionHeader = mod;
      return cachedBuildSessionHeader;
    }
    failures.push('直接导入未导出 buildSessionHeader');
  } catch (error) {
    failures.push(`直接导入：${error instanceof Error ? error.message : String(error)}`);
  }
  const roots = [
    process.env.DSH_INSTALL_DIR,
    process.argv[2],
    process.argv[1] ? path.dirname(process.argv[1]) : '',
    process.resourcesPath ? path.join(process.resourcesPath, 'app.asar', 'dsh') : '',
  ].filter((value, index, all) => typeof value === 'string' && value && all.indexOf(value) === index);
  for (const root of roots) {
    try {
      const require = createRequire(path.join(root, 'package.json'));
      const resolved = require.resolve(specifier);
      const mod = await import(pathToFileURL(resolved).href);
      if (typeof mod.buildSessionHeader === 'function') {
        cachedBuildSessionHeader = mod;
        return cachedBuildSessionHeader;
      }
      failures.push(`${root}: 未导出 buildSessionHeader`);
    } catch (error) {
      failures.push(`${root}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`无法加载 DSH 会话头构造函数 ${specifier}：${failures.join('；')}`);
}

/**
 * DSH's Session.append() API cannot set the envelope-level `ignorable` marker.
 * Its session store exports appendPluginRecord() specifically for plugin
 * records, which always carry that marker. Resolve the store from the plugin's
 * own module graph first, then from the installed DSH package directory.
 */
export async function loadAppendPluginRecord() {
  if (cachedAppendPluginRecord) return cachedAppendPluginRecord;
  const specifier = '@deepseek-ai/dsh-session-store';
  const failures = [];
  try {
    const mod = await import(specifier);
    if (typeof mod.appendPluginRecord === 'function') {
      cachedAppendPluginRecord = mod.appendPluginRecord;
      return cachedAppendPluginRecord;
    }
    failures.push('直接导入未导出 appendPluginRecord');
  } catch (error) {
    failures.push(`直接导入：${error instanceof Error ? error.message : String(error)}`);
  }

  // DSH's profile plugin process does not inherit the CLI's DSH_INSTALL_DIR.
  // Its argv names the Host entry and installation directory, and packaged
  // Desktop keeps the same tree under resources/app.asar/dsh.
  const roots = [
    process.env.DSH_INSTALL_DIR,
    process.argv[2],
    process.argv[1] ? path.dirname(process.argv[1]) : '',
    process.resourcesPath ? path.join(process.resourcesPath, 'app.asar', 'dsh') : '',
  ].filter((value, index, all) => typeof value === 'string' && value && all.indexOf(value) === index);
  for (const root of roots) {
    try {
      const require = createRequire(path.join(root, 'package.json'));
      const resolved = require.resolve(specifier);
      const mod = await import(pathToFileURL(resolved).href);
      if (typeof mod.appendPluginRecord === 'function') {
        cachedAppendPluginRecord = mod.appendPluginRecord;
        return cachedAppendPluginRecord;
      }
      failures.push(`${root}: 未导出 appendPluginRecord`);
    } catch (error) {
      failures.push(`${root}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  throw new Error(`无法加载 DSH 插件记录接口 ${specifier}：${failures.join('；')}`);
}

/**
 * Append a remote batch to a live Session without losing plugin-record
 * envelope markers. Ordinary events keep using the atomic batch API; plugin
 * records use DSH's dedicated record writer at their original positions. The
 * latter always receives `ignorable: true`, which also repairs an old remote
 * snapshot produced by 0.2.16 after a live append dropped that marker.
 */
export async function appendEventsToLiveSession(live, events, appendPluginRecord) {
  for (const event of events) {
    if (isPluginRecordType(event?.type)) {
      if (event.surfaceOp !== undefined || event.sourceEventSeqs !== undefined) {
        throw new Error(`无法追加带界面元数据的插件记录“${event.type}”`);
      }
    } else if (event?.ignorable === true) {
      throw new Error(`当前 DSH 会话追加接口无法保留事件“${event?.type}”的 ignorable 标记，已跳过本次写入`);
    }
  }
  if (events.some((event) => isPluginRecordType(event?.type)) && typeof appendPluginRecord !== 'function') {
    throw new Error('缺少 DSH appendPluginRecord 接口，无法保存插件记录');
  }

  const appended = [];
  let index = 0;
  while (index < events.length) {
    const event = events[index];
    if (isPluginRecordType(event.type)) {
      const seq = appendPluginRecord(live, event.type, event.data);
      const actual = typeof live.eventAt === 'function'
        ? live.eventAt(seq)
        : (typeof live.snapshotEvents === 'function' ? live.snapshotEvents(seq, seq + 1)?.[0] : undefined);
      appended.push(actual ?? {
        ...cloneJson(event),
        seq,
        time: Date.now(),
        ignorable: true,
      });
      index += 1;
      continue;
    }
    let next = index + 1;
    while (next < events.length && !isPluginRecordType(events[next]?.type)) next += 1;
    appended.push(...live.append(events.slice(index, next).map(sessionAppendInput)));
    index = next;
  }
  return appended;
}

/**
 * Bridge between the framework-independent SyncEngine and the running DSH Host.
 * Normal session access goes through DSH's public services. The sole raw-file
 * exception is recovery of DSH plugin records whose envelope marker was lost
 * in 0.2.16: only that narrow shape is rewritten, after backing up the file.
 */
export function createDshAdapter(ctx, logger = () => {}, options = {}) {
  const readErrors = [];
  const dshHome = () => process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const getAppendPluginRecord = options.getAppendPluginRecord || loadAppendPluginRecord;
  const repairLocalSession = (sessionId) => {
    const file = findStoredSessionFile(path.join(dshHome(), 'sessions'), sessionId);
    if (!file) return null;
    const result = repairPluginRecordMarkersInFile(file, {
      backupDir: path.join(dshHome(), 'plugin-data', 'dsh-pc-sync', 'repairs'),
    });
    if (result.changed) {
      logger(`repaired missing ignorable markers on DSH plugin records for ${sessionId}; backup: ${result.backupPath}`);
    }
    return result;
  };
  const readCachedTitle = (sessionId) => {
    try {
      const file = path.join(dshHome(), 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      const value = record?.record?.rows?.title?.val;
      return typeof value === 'string' ? value : '';
    } catch {
      return '';
    }
  };
  const requireService = (name) => {
    const service = ctx.get(name);
    if (!service) throw new Error(`DSH 服务不可用：${name}`);
    return service;
  };

  return {
    async listSessionSnapshots(options = {}) {
      const query = requireService('sessionQuery');
      const records = await query.listSessions();
      const skipIds = new Set(options.skipSessionIds || []);
      const maxSessionLogBytes = Number(options.maxSessionLogBytes) || 0;
      const sessionPersistence = ctx.get('sessionPersistence');
      const snapshots = [];
      for (const record of records) {
        const sessionId = record?.header?.id ?? record?.id;
        // Reading a session expands its entire compressed event log. Ignored
        // sessions (for example a huge local-only conversation) and deleted
        // tombstones never participate in sync, so skip them before paying
        // that memory cost instead of filtering after the read.
        if (skipIds.has(sessionId)) continue;
        if (maxSessionLogBytes > 0 && sessionPersistence?.stat) {
          try {
            const stat = await sessionPersistence.stat(sessionId);
            const file = stat?.location?.path;
            if (file && fs.existsSync(file)) {
              const size = fs.statSync(file).size;
              if (size > maxSessionLogBytes) {
                const message = `${sessionId}: 会话日志 ${(size / 1048576).toFixed(1)} MiB 超过同步上限 ${(maxSessionLogBytes / 1048576).toFixed(1)} MiB，已跳过；请把该会话设为“停止同步”或提高 maxSessionLogBytes`;
                readErrors.push(message);
                logger(`skip oversized local session ${message}`);
                continue;
              }
            }
          } catch {
            // If the persistence service cannot provide a path, fall through
            // to the normal read path; correctness matters more than the guard.
          }
        }
        try {
          const snapshot = await query.readSession(sessionId);
          // SessionLogSnapshot names its header field `session`; keep the
          // fallback so a test double with a plain `header` still works.
          let header = snapshot?.session ?? snapshot?.header;
          let events = snapshot?.events;
          let inheritedEventCount = snapshot?.inheritedEventCount ?? 0;
          if (header && Array.isArray(events) && hasMissingPluginRecordMarker(events)) {
            // A loaded Session can still hold the invalid in-memory log that
            // 0.2.16 appended, while its on-disk file is repaired here. Read
            // the repaired raw view so both export and DSH's next start are
            // valid without discarding newer conversation events.
            const repaired = repairLocalSession(sessionId);
            if (repaired) {
              header = repaired.header;
              events = repaired.events;
              inheritedEventCount = repaired.inheritedEventCount;
            }
          }
          if (header && Array.isArray(events)) {
            // The returned snapshot is treated as read-only by SyncEngine.
            // Avoid cloning the full event array here: on multi-tens-of-MB
            // sessions a JSON round trip is a major transient memory spike.
            snapshots.push({
              header: cloneJson(header),
              inheritedEventCount,
              events,
            });
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (errorOnlyCausedByMissingPluginRecordMarker(error)) {
            try {
              const repaired = repairLocalSession(sessionId);
              if (repaired) {
                snapshots.push({
                  header: cloneJson(repaired.header),
                  inheritedEventCount: repaired.inheritedEventCount,
                  events: repaired.events,
                });
                continue;
              }
            } catch (repairError) {
              const repairMessage = repairError instanceof Error ? repairError.message : String(repairError);
              logger(`could not repair plugin record markers for ${sessionId}: ${repairMessage}`);
            }
          }
          readErrors.push(`${sessionId}: ${message}`);
          logger(`skip unreadable local session ${sessionId}: ${message}`);
        }
      }
      return snapshots;
    },

    takeReadErrors() {
      return readErrors.splice(0);
    },

    /**
     * Enumerate local session files for the streaming pipeline. Only the
     * session list metadata and a stat are touched here; event bodies are read
     * later, one at a time, inside the session worker.
     */
    async listSessionStreamInfo(options = {}) {
      const query = requireService('sessionQuery');
      const records = await query.listSessions();
      const skipIds = new Set(options.skipSessionIds || []);
      const sessionPersistence = ctx.get('sessionPersistence');
      const items = [];
      for (const record of records) {
        const sessionId = record?.header?.id ?? record?.id;
        if (typeof sessionId !== 'string' || skipIds.has(sessionId)) continue;
        try {
          if (!sessionPersistence?.stat) {
            readErrors.push(`${sessionId}: 会话持久化服务不可用，跳过流式读取`);
            continue;
          }
          const stat = await sessionPersistence.stat(sessionId);
          const file = stat?.location?.path;
          // A created-but-never-materialized blank session has no artifact and
          // has nothing to sync.
          if (!file || !fs.existsSync(file)) continue;
          if (!/session\.v4\.jsonl\.zstd$/i.test(file)) {
            readErrors.push(`${sessionId}: 会话日志不是当前 v4 zstd 格式，未纳入流式同步：${path.basename(file)}`);
            continue;
          }
          const info = fs.statSync(file);
          items.push({
            sessionId,
            file,
            size: info.size,
            mtimeMs: info.mtimeMs,
          });
        } catch (error) {
          readErrors.push(`${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return items;
    },

    async getSessionStreamInfo(sessionId) {
      const sessionPersistence = ctx.get('sessionPersistence');
      if (!sessionPersistence?.stat) return null;
      const stat = await sessionPersistence.stat(sessionId);
      const file = stat?.location?.path;
      if (!file || !fs.existsSync(file)) return null;
      if (!/session\.v4\.jsonl\.zstd$/i.test(file)) {
        throw new Error(`会话日志不是当前 v4 zstd 格式：${path.basename(file)}`);
      }
      const info = fs.statSync(file);
      return { sessionId, file, size: info.size, mtimeMs: info.mtimeMs };
    },

    /**
     * Import a new cold Session in bounded batches without materializing its
     * whole seed array in the Host heap. Writes go through the persistence
     * service directly; header construction keeps the same field mapping as
     * the legacy importSession path.
     */
    async importSessionStream({ id, header, inheritedEventCount, batches, workspacePath, branchFrom }) {
      const persistence = requireService('sessionPersistence');
      const session = await loadDshSessionExports();
      const meta = {
        createdAt: typeof header?.createdAt === 'number' ? header.createdAt : Date.now(),
        isSeeded: Boolean(header && header.isSeeded),
      };
      const cwd = workspacePath || header?.cwd;
      if (cwd) meta.cwd = cwd;
      if (branchFrom) meta.parentSession = branchFrom;
      else if (header?.parentSession) meta.parentSession = header.parentSession;
      if (header?.agentPreset) meta.agentPreset = header.agentPreset;
      if (!branchFrom && header?.origin) meta.origin = header.origin;
      if (header?.delegationDepth !== undefined) meta.delegationDepth = header.delegationDepth;
      const nextHeader = session.buildSessionHeader(id, meta);
      const handle = await persistence.create(nextHeader, {
        inheritedEventCount: inheritedEventCount ?? 0,
      });
      try {
        for await (const batch of batches) {
          if (!Array.isArray(batch) || batch.length === 0) continue;
          await handle.append(batch);
        }
        await handle.flush();
      } finally {
        await handle.close();
      }
      if (workspacePath) {
        try {
          const registry = ctx.get('workspaceRegistry');
          let workspace;
          if (registry && typeof registry.resolveByPath === 'function') {
            try {
              workspace = await registry.resolveByPath(workspacePath);
            } catch {
              // A missing/deleted local directory should not abort import; try the list below.
            }
          }
          if (!workspace) {
            workspace = registry?.list().find((item) => {
              const directory = workspaceDirectory(registry, item);
              return directory && path.resolve(directory).toLowerCase() === path.resolve(workspacePath).toLowerCase();
            });
          }
          if (workspace) await workspace.attachSession(id);
        } catch (error) {
          logger(`could not attach imported session ${id} to its workspace: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      await this.notifySessionAddedInDsh(id);
      return id;
    },

    /**
     * Append a remote tail in bounded batches. A live idle Session keeps using
     * DSH's public append interfaces so its in-memory surface stays current;
     * the engine routes large cold targets to the native worker append path.
     */
    async appendSessionStream(id, batches) {
      const sessions = ctx.get('sessions');
      const live = sessions?.get?.(id);
      if (live) {
        const agents = ctx.get('agents');
        const agent = agents?.get?.(id);
        if (agent?.status === 'running') {
          throw new Error('会话正在本机运行当前回合，请等该回合结束后再同步');
        }
        const phase = agent?.phase;
        if (agent && (agent.status !== 'idle' || phase?.kind !== 'idle' || !Number.isInteger(phase?.lastTurn))) {
          throw new Error('DSH 会话当前正忙或驱动状态不兼容，暂时无法写入远端更新');
        }
        if (typeof live.append !== 'function') throw new Error('DSH 会话不支持在线追加');
        let lastTurn = phase?.lastTurn;
        let total = 0;
        for await (const events of batches) {
          if (!Array.isArray(events) || events.length === 0) continue;
          const hasPluginRecords = events.some((event) => isPluginRecordType(event?.type));
          const appendPluginRecord = hasPluginRecords ? await getAppendPluginRecord() : undefined;
          const appended = await appendEventsToLiveSession(live, events, appendPluginRecord);
          total += appended.length;
          for (const event of appended) {
            if (event?.type === 'turn/start' && Number.isInteger(event.data?.turn)) {
              lastTurn = Math.max(lastTurn ?? 0, event.data.turn);
            }
          }
        }
        if (agent && Number.isInteger(lastTurn)) phase.lastTurn = lastTurn;
        if (typeof sessions.flush === 'function') await sessions.flush(live);
        await this.notifySessionAddedInDsh(id);
        return total;
      }
      const persistence = requireService('sessionPersistence');
      const handle = await persistence.open(id, 'write');
      let total = 0;
      try {
        for await (const events of batches) {
          if (!Array.isArray(events) || events.length === 0) continue;
          await handle.append(events);
          total += events.length;
        }
        await handle.flush();
      } finally {
        await handle.close();
      }
      await this.notifySessionAddedInDsh(id);
      return total;
    },

    /**
     * One-time repair for a non-live local session whose trailing bare
     * end-seed marker prevents appending a continued remote lineage. Never
     * touch a session that is currently loaded/live in DSH.
     */
    async trimTrailingBareEndSeed(sessionId, { expectedLength, expectedTrailingCount } = {}) {
      if (ctx.get('sessions')?.get?.(sessionId)) return { changed: false, reason: 'live' };
      const file = findStoredSessionFile(path.join(dshHome(), 'sessions'), sessionId);
      if (!file) return { changed: false, reason: 'missing' };
      const result = trimTrailingBareEndSeedInFile(file, {
        backupDir: path.join(dshHome(), 'plugin-data', 'dsh-pc-sync', 'repairs'),
        expectedLength,
        expectedTrailingCount,
      });
      if (result.changed) {
        logger(`trimmed ${result.trimmed} trailing bare end-seed marker(s) from ${sessionId}; backup: ${result.backupPath}`);
        return {
          changed: true,
          trimmed: result.trimmed,
          backupPath: result.backupPath,
        };
      }
      return { changed: false, reason: 'no-trailing-marker' };
    },

    /**
     * DSH's registry-global archive set is the supported way to hide a
     * session from every grouping/search surface without deleting its log.
     * Workspace detach alone is not enough: the session then appears under
     * "Ungrouped" until DSH restarts.
     */
    async archiveSessionInDsh(sessionId) {
      const registry = ctx.get('workspaceRegistry');
      if (!registry || typeof registry.archiveSession !== 'function') return null;
      const wasArchived = Boolean(registry.archivedSessionIds?.includes?.(sessionId));
      if (wasArchived) return { wasArchived: true, changed: false };
      await registry.archiveSession(sessionId);
      return { wasArchived: false, changed: true };
    },

    async unarchiveSessionInDsh(sessionId) {
      const registry = ctx.get('workspaceRegistry');
      if (!registry || typeof registry.unarchiveSession !== 'function') return;
      await registry.unarchiveSession(sessionId);
    },

    notifySessionRemovedInDsh(sessionId) {
      try {
        // The session list keeps its own client-side summaries. Removing the
        // files alone does not publish a removal (it is not a live Session),
        // so archived rows would still show while the archive filter is
        // "show". Tell the session controller the summary is gone for this
        // process; a fresh Host listing also no longer finds the moved log.
        ctx.emit('api-session/removed', sessionId);
      } catch (error) {
        logger(`could not notify DSH session list removal ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
      }
    },

    async notifySessionAddedInDsh(sessionId) {
      try {
        const controller = ctx.get('sessionController');
        if (!controller || typeof controller.list !== 'function') return false;
        const listed = await controller.list({}, AbortSignal.timeout(10000));
        const summary = (listed?.items ?? []).find((item) => item?.sessionId === sessionId);
        if (!summary) return false;
        ctx.emit('api-session/added', summary);
        return true;
      } catch (error) {
        logger(`could not notify DSH session list restore ${sessionId}: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      }
    },

    async listLocalSessionHeaders() {
      const query = requireService('sessionQuery');
      const records = await query.listSessions();
      return records.flatMap((record) => {
        const header = record?.header ?? record;
        if (typeof header?.id !== 'string') return [];
        return [{
          id: header.id,
          createdAt: header.createdAt,
          cwd: header.cwd || '',
          title: readCachedTitle(header.id),
        }];
      });
    },

    /**
     * Move a local session directory outside DSH's visible session root into
     * this plugin's recycle bin. The caller records the tombstone and metadata.
     */
    async trashLocalSession(sessionId, payloadDir) {
      if (this.isSessionRunning(sessionId)) throw new Error('会话正在运行中，请等待当前回合结束后再删除');
      const query = requireService('sessionQuery');
      const records = await query.listSessions();
      const record = records.find((item) => (item?.header?.id ?? item?.id) === sessionId);
      let header = record?.header;
      const sessionsRoot = path.join(dshHome(), 'sessions');
      const resolvedRoot = path.resolve(sessionsRoot) + path.sep;
      let sessionDir = '';
      try {
        const stat = await ctx.get('sessionPersistence')?.stat(sessionId);
        if (stat?.location?.path && fs.existsSync(stat.location.path)) {
          sessionDir = path.dirname(stat.location.path);
          header ||= stat.header;
        }
      } catch {
        // Fall through to the directory scan below.
      }
      if (!sessionDir || !fs.existsSync(path.join(sessionDir, 'session.v4.jsonl.zstd'))) {
        sessionDir = '';
        for (const project of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
          if (!project.isDirectory()) continue;
          const candidate = path.join(sessionsRoot, project.name, sessionId);
          if (fs.existsSync(path.join(candidate, 'session.v4.jsonl.zstd'))) {
            sessionDir = candidate;
            break;
          }
        }
      }
      if (!sessionDir || path.basename(sessionDir) !== sessionId) throw new Error('找不到会话存储目录');
      const resolvedDir = path.resolve(sessionDir);
      if (!resolvedDir.startsWith(resolvedRoot)) throw new Error('会话存储路径异常');
      const title = readCachedTitle(sessionId);
      const cachePath = path.join(dshHome(), 'storages', 'session_projcache', 'sessions', `${sessionId}.json`);
      const workspaceIds = [];
      const registry = ctx.get('workspaceRegistry');
      let archiveState = null;
      try {
        archiveState = await this.archiveSessionInDsh(sessionId);
      } catch (error) {
        throw new Error(`无法把该会话从 DSH 列表隐藏：${error instanceof Error ? error.message : String(error)}`);
      }
      for (const workspace of registry?.list() ?? []) {
        let ids = [];
        try {
          ids = Array.from(workspace.sessionIds || []);
        } catch {
          ids = [];
        }
        if (!ids.includes(sessionId)) continue;
        try {
          await workspace.detachSession(sessionId);
          workspaceIds.push(String(workspace.id));
        } catch (error) {
          logger(`could not detach session ${sessionId} from workspace: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const destination = path.join(payloadDir, 'session');
      let moved = false;
      try {
        fs.mkdirSync(payloadDir, { recursive: true });
        fs.renameSync(resolvedDir, destination);
        moved = true;
        if (fs.existsSync(cachePath)) fs.renameSync(cachePath, path.join(payloadDir, 'cache.json'));
      } catch (error) {
        if (moved && !fs.existsSync(resolvedDir)) {
          try {
            fs.renameSync(destination, resolvedDir);
          } catch {
            // Leave the moved payload for manual recovery if rollback fails.
          }
        }
        if (archiveState?.changed) {
          try {
            await this.unarchiveSessionInDsh(sessionId);
          } catch {
            // Best effort rollback; the original error is more useful.
          }
        }
        throw error;
      }
      this.notifySessionRemovedInDsh(sessionId);
      return {
        sessionId,
        title,
        createdAt: header?.createdAt,
        cwd: header?.cwd || '',
        sourceDir: resolvedDir,
        workspaceIds,
        cachePath: fs.existsSync(path.join(payloadDir, 'cache.json')) ? cachePath : '',
        wasArchived: Boolean(archiveState?.wasArchived),
        deletedAt: new Date().toISOString(),
      };
    },

    async restoreLocalSession(meta, payloadDir) {
      const source = path.join(payloadDir, 'session');
      if (!fs.existsSync(source)) throw new Error('回收站会话文件缺失');
      const target = path.resolve(String(meta?.sourceDir || ''));
      const resolvedRoot = path.resolve(path.join(dshHome(), 'sessions')) + path.sep;
      if (!target.startsWith(resolvedRoot) || path.basename(target) !== meta.sessionId) throw new Error('回收站记录无效');
      if (fs.existsSync(target)) throw new Error('原位置已有同名会话，无法恢复');
      if (meta.wasArchived !== true) await this.unarchiveSessionInDsh(meta.sessionId);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.renameSync(source, target);
      const cacheSource = path.join(payloadDir, 'cache.json');
      if (meta.cachePath && fs.existsSync(cacheSource)) {
        fs.mkdirSync(path.dirname(meta.cachePath), { recursive: true });
        fs.renameSync(cacheSource, meta.cachePath);
      }
      const registry = ctx.get('workspaceRegistry');
      for (const workspaceId of meta.workspaceIds || []) {
        try {
          const workspace = registry?.get?.(workspaceId)
            ?? registry?.list?.().find((item) => String(item.id) === workspaceId);
          if (workspace && typeof workspace.attachSession === 'function') await workspace.attachSession(meta.sessionId);
        } catch (error) {
          logger(`could not reattach restored session ${meta.sessionId}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      await this.notifySessionAddedInDsh(meta.sessionId);
      return { sessionId: meta.sessionId };
    },

    isAnySessionRunning() {
      const agents = ctx.get('agents');
      if (!agents) return false;
      return agents.list().some((agent) => agent.status === 'running');
    },

    isSessionLive(sessionId) {
      const sessions = ctx.get('sessions');
      return Boolean(sessions?.get(sessionId));
    },

    /**
     * Whether this session's agent is actually executing a turn. A Session
     * object can remain loaded in the Host after the user switches to another
     * conversation; that alone is not a reason to block moving it to trash.
     */
    isSessionRunning(sessionId) {
      return ctx.get('agents')?.get?.(sessionId)?.status === 'running';
    },

    newSessionId() {
      return newSessionId();
    },

    async importSession({ id, header, events, workspacePath, branchFrom, inheritedEventCount }) {
      const sessionData = requireService('sessionData');
      const meta = {
        createdAt: typeof header?.createdAt === 'number' ? header.createdAt : Date.now(),
        isSeeded: Boolean(header && header.isSeeded),
      };
      const cwd = workspacePath || header?.cwd;
      if (cwd) meta.cwd = cwd;
      if (branchFrom) meta.parentSession = branchFrom;
      else if (header?.parentSession) meta.parentSession = header.parentSession;
      if (header?.agentPreset) meta.agentPreset = header.agentPreset;
      if (!branchFrom && header?.origin) meta.origin = header.origin;
      if (header?.delegationDepth !== undefined) meta.delegationDepth = header.delegationDepth;
      // DSH requires plugin records (including ones received from an older
      // 0.2.16 snapshot) to keep `ignorable: true`. Restore the marker before
      // the seed is validated so an imported conversation stays readable.
      const seed = withPluginRecordMarkers(cloneJson(events)).events;
      const options = { seed };
      if (meta.isSeeded) {
        // A seeded Session needs its inherited end-seed marker at the cut.
        // Imported snapshots carry that marker; when the cut is missing or does
        // not point at one (e.g. an older snapshot), mark the whole seed as
        // inherited so the stored log stays valid.
        const markerAtCut = Number.isInteger(inheritedEventCount)
          && inheritedEventCount >= 0
          && inheritedEventCount < seed.length
          && seed[inheritedEventCount]?.type === 'session/end-seed'
          && seed[inheritedEventCount]?.data?.inherited === true;
        if (markerAtCut) {
          options.inheritedEventCount = inheritedEventCount;
        } else {
          const markerSeq = seed.length;
          options.inheritedEventCount = markerSeq;
          seed.push({ type: 'session/end-seed', seq: markerSeq, time: Date.now(), data: { inherited: true } });
        }
      }
      const data = await sessionData.create(id, meta, options);
      try {
        await data.flush();
      } finally {
        await data.close();
      }
      if (workspacePath) {
        try {
          const registry = ctx.get('workspaceRegistry');
          let workspace;
          if (registry && typeof registry.resolveByPath === 'function') {
            try {
              workspace = await registry.resolveByPath(workspacePath);
            } catch {
              // A missing/deleted local directory should not abort import; try the list below.
            }
          }
          if (!workspace) {
            workspace = registry?.list().find((item) => {
              const directory = workspaceDirectory(registry, item);
              return directory && path.resolve(directory).toLowerCase() === path.resolve(workspacePath).toLowerCase();
            });
          }
          if (workspace) await workspace.attachSession(id);
        } catch (error) {
          logger(`could not attach imported session ${id} to its workspace: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      await this.notifySessionAddedInDsh(id);
      return id;
    },

    async appendSession(id, events) {
      const sessions = ctx.get('sessions');
      const live = sessions?.get?.(id);
      if (live) {
        const agents = ctx.get('agents');
        const agent = agents?.get?.(id);
        if (agent?.status === 'running') {
          throw new Error('会话正在本机运行当前回合，请等该回合结束后再同步');
        }
        // The public Session.append() path advances the live log and its
        // projection consumers, but ReactLoopAgent caches the next turn number
        // in its idle phase. DSH has no public setter for it; refuse rather
        // than append with an incompatible driver layout, and advance that
        // cache after the accepted batch so the user's next local turn does
        // not reuse a remote turn number.
        const phase = agent?.phase;
        if (agent && (agent.status !== 'idle' || phase?.kind !== 'idle' || !Number.isInteger(phase?.lastTurn))) {
          throw new Error('DSH 会话当前正忙或驱动状态不兼容，暂时无法写入远端更新');
        }
        if (!live || typeof live.append !== 'function') throw new Error('DSH 会话不支持在线追加');
        const hasPluginRecords = events.some((event) => isPluginRecordType(event?.type));
        const appendPluginRecord = hasPluginRecords ? await getAppendPluginRecord() : undefined;
        const appended = await appendEventsToLiveSession(live, events, appendPluginRecord);
        if (agent) {
          let lastTurn = phase.lastTurn;
          for (const event of appended) {
            if (event?.type === 'turn/start' && Number.isInteger(event.data?.turn)) {
              lastTurn = Math.max(lastTurn, event.data.turn);
            }
          }
          phase.lastTurn = lastTurn;
        }
        if (typeof sessions.flush === 'function') await sessions.flush(live);
        await this.notifySessionAddedInDsh(id);
        return appended;
      }
      const sessionData = requireService('sessionData');
      const data = await sessionData.open(id, { mode: 'write' });
      const normalized = withPluginRecordMarkers(cloneJson(events)).events;
      try {
        data.append(normalized);
        await data.flush();
      } finally {
        await data.close();
      }
      await this.notifySessionAddedInDsh(id);
      return normalized;
    },

    async listWorkspaces() {
      const registry = ctx.get('workspaceRegistry');
      if (!registry) return [];
      return registry.list()
        .map((workspace) => plainWorkspace(registry, workspace))
        .filter((workspace) => workspace.path);
    },

    getDefaultDirectory() {
      try {
        const registry = ctx.get('workspaceRegistry');
        const list = (registry?.list() || [])
          .map((workspace) => ({ workspace, directory: workspaceDirectory(registry, workspace) }))
          .filter((item) => item.directory);
        if (list.length === 0) return '';
        const cwd = path.resolve(process.cwd()).toLowerCase();
        const containsCwd = list.find(({ directory }) => {
          const wsPath = path.resolve(directory).toLowerCase();
          return cwd === wsPath || cwd.startsWith(`${wsPath}${path.sep}`);
        });
        const namedDefault = list.find(({ directory }) => path.basename(directory).toLowerCase() === 'default-workspace');
        return (containsCwd || namedDefault || list[0]).directory;
      } catch {
        return '';
      }
    },

    async createWorkspace(remoteWs) {
      const registry = requireService('workspaceRegistry');
      const defaultDir = this.getDefaultDirectory();
      const parent = defaultDir ? path.dirname(defaultDir) : path.join(os.homedir(), 'Documents', 'deepseek-harness');
      const leaf = safeName(remoteWs.baseName || remoteWs.title || `workspace-${remoteWs.key}`, `workspace-${remoteWs.key}`);
      let dir = path.join(parent, leaf);
      if (fs.existsSync(dir)) {
        // Never adopt an existing directory that merely happens to share the
        // remote workspace's name: it may hold unrelated local files. Pick a
        // fresh sibling and create it ourselves.
        const suffix = String(remoteWs.key || Date.now()).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 6) || 'sync';
        dir = path.join(parent, `${leaf}-${suffix}`);
        let counter = 2;
        while (fs.existsSync(dir)) {
          dir = path.join(parent, `${leaf}-${suffix}-${counter}`);
          counter += 1;
        }
      }
      fs.mkdirSync(dir, { recursive: true });
      const workspace = await registry.create(dir, remoteWs.title || leaf);
      return plainWorkspace(registry, workspace);
    },

    async readAttachment(kind, ref) {
      const attachments = requireService('attachments');
      if (kind === 'image') {
        const stored = await attachments.readImage(ref);
        return stored.data;
      }
      const chunks = [];
      for await (const chunk of attachments.readFileStream(ref)) {
        chunks.push(Buffer.from(chunk));
      }
      return new Uint8Array(Buffer.concat(chunks));
    },

    async saveAttachment(kind, ref, data) {
      const attachments = requireService('attachments');
      if (kind === 'image') {
        return attachments.saveImage({
          data,
          mediaType: ref.mediaType,
          ...(ref.name ? { name: ref.name } : {}),
        });
      }
      return attachments.saveFile({
        data,
        ...(ref.name ? { name: ref.name } : {}),
      });
    },

    getGitCandidates() {
      return [
        path.join(packageDir, '..', '.tools', 'git', 'cmd', 'git.exe'),
        path.join(process.cwd(), '.tools', 'git', 'cmd', 'git.exe'),
        process.env.DSH_HOME ? path.join(process.env.DSH_HOME, 'tools', 'git', 'cmd', 'git.exe') : '',
        process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'scoop', 'shims', 'git.exe') : '',
      ].filter(Boolean);
    },

    getReposDirCandidates() {
      return [
        path.join(packageDir, '..', '.dsh-pc-sync'),
        path.join(process.cwd(), '.dsh-pc-sync'),
      ].filter(Boolean);
    },
  };
}
