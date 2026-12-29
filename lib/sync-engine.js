import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import { GitClient, GitError, isGitAvailable, runGit } from './git.js';
import { SessionWorkerClient } from './session-worker-client.js';
import {
  applyPluginUpdate,
  compareVersions,
  fetchLatestPluginVersion,
  readPluginVersion,
} from './plugin-update.js';
import { buildWorkspacePathMappings, rewriteWorkspacePaths } from './path-mapping.js';
import {
  attachmentHash,
  attachmentKey,
  canonicalJson,
  cloneJson,
  collectAttachmentRefs,
  conversationLineageDigest,
  defaultMachineName,
  encodeSessionFile,
  equalEvents,
  errorMessage,
  eventsDigest,
  hasConversationContent,
  hasUnfinishedTurn,
  isConversationLineagePrefix,
  isEventsPrefix,
  isLineagePrefix,
  isPathInside,
  lineageEventsDigest,
  lineagePrefixRawLength,
  mergeTombstones,
  rewriteAttachmentRefs,
  rewriteDeliverySessionIds,
  safeName,
  sanitizeMachineName,
  sha256Hex,
  sha256Text,
  tombstoneDeleted,
  toIso,
  workspaceKeyForPath,
} from './util.js';

export const ENGINE_SCHEMA_VERSION = 1;
const SESSIONS_BRANCH = 'refs/heads/dsh-sync/sessions';
const WORKSPACE_BRANCH_PREFIX = 'dsh-sync/workspaces/';

const getDshHome = () => process.env.DSH_HOME || path.join(os.homedir(), '.dsh');

/**
 * Read only the small envelope prefix of a session snapshot. The `header`
 * comes before the potentially tens-of-MB `events` array, so path mappings
 * and ignored/tombstone decisions do not require parsing the whole log.
 */
function readRemoteSnapshotHeader(file) {
  const fd = fs.openSync(file, 'r');
  let text;
  try {
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
    text = buffer.subarray(0, length).toString('utf8').replace(/^\uFEFF/, '');
  } finally {
    fs.closeSync(fd);
  }
  const schema = /^\s*\{\s*"schemaVersion"\s*:\s*(\d+)/.exec(text);
  const session = /"sessionId"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(text);
  const headerStart = /"header"\s*:\s*\{/.exec(text);
  if (!schema || !session || !headerStart) return null;
  let start = text.indexOf('{', headerStart.index + '"header"'.length);
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let end = -1;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
      continue;
    }
    if (char === '"') quoted = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) { end = index; break; }
    }
  }
  if (end < 0) return null;
  try {
    const header = JSON.parse(text.slice(start, end + 1));
    const inherited = /"inheritedEventCount"\s*:\s*(\d+)/.exec(text.slice(end + 1));
    return {
      schemaVersion: Number(schema[1]),
      sessionId: JSON.parse(session[1]),
      header,
      inheritedEventCount: inherited ? Number(inherited[1]) : 0,
    };
  } catch {
    return null;
  }
}

const DEFAULT_EXCLUDES = [
  '# dsh-pc-sync defaults: local caches, build caches, and credential files',
  '.git/',
  'node_modules/',
  '.venv/',
  'venv/',
  'env/',
  '__pycache__/',
  '.pytest_cache/',
  '.mypy_cache/',
  '.ruff_cache/',
  '.cache/',
  '.next/',
  '.nuxt/',
  '.turbo/',
  '.parcel-cache/',
  'coverage/',
  '.dsh-pc-sync/',
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
  '~$*',
  '.env',
  '.env.local',
  '.env.*.local',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  'id_rsa',
  'id_rsa.*',
  'id_ed25519',
  'id_ed25519.*',
  '.npmrc',
  '.netrc',
  '.pypirc',
  'credentials.json',
  'service-account*.json',
].join('\n');

const COMMON_GIT_CANDIDATES = [
  'C:\\Program Files\\Git\\cmd\\git.exe',
  'C:\\Program Files\\Git\\bin\\git.exe',
  'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
  process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe') : '',
  '/usr/bin/git',
  '/usr/local/bin/git',
  '/opt/homebrew/bin/git',
].filter(Boolean);

function splitNul(text) {
  return text.split('\0').filter(Boolean);
}

function normalizeRemote(value) {
  return String(value ?? '').trim();
}

export function validateRemoteUrl(input) {
  const value = normalizeRemote(input);
  if (!value) throw new Error('请填写私有 Git 仓库地址。');
  if (value.length > 1000 || /[\u0000-\u001f]/.test(value)) throw new Error('仓库地址格式无效。');
  if (/^https?:\/\//i.test(value)) {
    let url;
    try {
      url = new URL(value);
    } catch {
      throw new Error('HTTPS 仓库地址格式无效。');
    }
    if (url.username || url.password) throw new Error('请不要把用户名或令牌写进仓库地址；凭据交给 Git 凭据管理器保存。');
    if (!url.pathname || url.pathname === '/') throw new Error('仓库地址需要包含仓库路径，例如 https://github.com/用户名/仓库名.git。');
    return value;
  }
  if (/^ssh:\/\//i.test(value)) {
    let url;
    try {
      url = new URL(value);
    } catch {
      throw new Error('SSH 仓库地址格式无效。');
    }
    if (url.password) throw new Error('请不要把密码写进 SSH 仓库地址。');
    return value;
  }
  if (/^git@[^:\s]+:.+/.test(value) || /^[A-Za-z0-9._-]+@[^:\s]+:.+/.test(value)) return value;
  if (/^file:\/\//i.test(value)) return value;
  if ((/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('/') || value.startsWith('\\\\')) && !/[<>|"?*\u0000-\u001f]/.test(value)) {
    return value;
  }
  throw new Error('仅支持 HTTPS、SSH 或以本机绝对路径表示的测试仓库。');
}

export class SyncEngine {
  constructor({ adapter, config = {}, dataDir, reposDir = '', gitPath = '', pluginDir = '', logger = () => {} }) {
    this.adapter = adapter;
    this.logger = logger;
    this.config = {
      maxFileBytes: 50 * 1024 * 1024,
      maxAttachmentBytes: 95 * 1024 * 1024,
      // Reading a compressed session expands its whole event log into the
      // Host heap. Keep a hard safety limit for local session logs; oversized
      // sessions are reported and skipped rather than risking another OOM.
      maxSessionLogBytes: 32 * 1024 * 1024,
      // Large-session path: streaming snapshots + isolated worker when the
      // DSH adapter provides session-file/stream operations. 'legacy' keeps
      // the old whole-array path for explicit rollback/tests.
      sessionSyncMode: 'auto',
      sessionWorkerMaxOldSpaceMb: 1536,
      sessionWorkerRequestTimeoutMs: 300000,
      // Each shard is its own Git blob. Keeping shards modest means an
      // append-only session only rewrites its last shard on each sync, while
      // staying far below GitHub's per-file limit.
      sessionSnapshotShardBytes: 8 * 1024 * 1024,
      autoCreateWorkspaces: true,
      networkTimeoutMs: 300000,
      ...config,
    };
    this.dataDir = path.resolve(dataDir);
    // On Windows the DSH sandbox may let Node write its own state directory
    // while blocking a Git child process from creating a repository outside a
    // workspace. resolveReposDir() probes candidates and picks a writable one;
    // the store is excluded from workspace file sync.
    this.reposDirOption = reposDir ? path.resolve(reposDir) : '';
    this.reposDir = this.reposDirOption || path.join(this.dataDir, 'repos');
    this.reposDirResolved = false;
    this.emptyHooksDir = path.join(this.dataDir, 'empty-hooks');
    this.trashDir = path.join(this.dataDir, 'trash');
    this.backupDir = path.join(this.dataDir, 'backups');
    this.pluginDir = pluginDir ? path.resolve(pluginDir) : '';
    this.runningVersion = this.pluginDir ? readPluginVersion(this.pluginDir) : '';
    this.stateFile = path.join(this.dataDir, 'state.json');
    this.gitPath = '';
    this.gitInfo = null;
    this.state = this.defaultState();
    this.activeSync = null;
    this.progress = '';
  }

  defaultState() {
    return {
      schemaVersion: ENGINE_SCHEMA_VERSION,
      machineId: randomUUID(),
      machineName: defaultMachineName(),
      remoteUrl: '',
      gitPathOverride: '',
      paused: false,
      pausedByUpdateCheck: false,
      workspaceMap: {},
      conflicts: [],
      tombstones: {},
      ignoredSessions: {},
      update: null,
      lastSync: null,
      createdAt: toIso(),
    };
  }

  async init() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.mkdirSync(this.emptyHooksDir, { recursive: true });
    this.loadState();
    await this.resolveGit();
  }

  loadState() {
    if (!fs.existsSync(this.stateFile)) {
      this.state = this.defaultState();
      this.saveState();
      return;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.stateFile, 'utf8'));
      if (parsed.schemaVersion !== ENGINE_SCHEMA_VERSION || typeof parsed.machineId !== 'string') {
        throw new Error('状态文件版本不匹配');
      }
      this.state = { ...this.defaultState(), ...parsed };
      this.state.workspaceMap ||= {};
      this.state.conflicts ||= [];
      this.state.tombstones ||= {};
      this.state.ignoredSessions ||= {};
      this.state.pausedByUpdateCheck = Boolean(this.state.pausedByUpdateCheck);
      // The old time-based polling feature was removed. Drop its persisted
      // setting; sync now only runs on its event/manual triggers.
      delete this.state.syncIntervalMinutes;
    } catch (error) {
      const broken = `${this.stateFile}.broken-${Date.now()}`;
      try {
        fs.renameSync(this.stateFile, broken);
      } catch {
        // Keep the original file if it cannot be moved; a fresh state is still usable.
      }
      this.state = this.defaultState();
      this.state.lastSync = {
        ok: false,
        error: `读取同步状态失败，已重新初始化（原文件备份为 ${path.basename(broken)}）：${errorMessage(error)}`,
        finishedAt: toIso(),
      };
      this.saveState();
    }
  }

  saveState() {
    fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
    const tmp = `${this.stateFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.stateFile);
  }

  async resolveGit() {
    const candidates = [];
    if (this.state.gitPathOverride) candidates.push(this.state.gitPathOverride);
    if (this.config.gitPath) candidates.push(this.config.gitPath);
    candidates.push('git');
    if (typeof this.adapter.getGitCandidates === 'function') candidates.push(...this.adapter.getGitCandidates());
    candidates.push(...COMMON_GIT_CANDIDATES);
    const tried = new Set();
    for (const candidate of candidates) {
      if (!candidate || tried.has(candidate)) continue;
      tried.add(candidate);
      const info = await isGitAvailable(candidate);
      if (info.available) {
        this.gitPath = candidate;
        this.gitInfo = info;
        return this.gitPath;
      }
    }
    this.gitPath = '';
    this.gitInfo = null;
    return '';
  }

  async resolveReposDir(force = false) {
    if (!force && this.reposDirResolved) return this.reposDir;
    if (!this.gitPath) await this.resolveGit();
    if (!this.gitPath) throw new Error('未找到 Git。');
    const candidates = [];
    if (this.reposDirOption) candidates.push(this.reposDirOption);
    if (typeof this.adapter.getReposDirCandidates === 'function') {
      candidates.push(...this.adapter.getReposDirCandidates());
    }
    try {
      for (const workspace of await this.adapter.listWorkspaces()) {
        candidates.push(path.join(workspace.path, '.dsh-pc-sync'));
      }
    } catch {
      // A workspace-list failure must not hide the remaining candidates.
    }
    candidates.push(path.join(this.dataDir, 'repos'));
    const seen = new Set();
    const errors = [];
    for (const raw of candidates) {
      if (!raw) continue;
      const resolved = path.resolve(String(raw));
      if (seen.has(resolved.toLowerCase())) continue;
      seen.add(resolved.toLowerCase());
      const probe = path.join(resolved, `.probe-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`);
      try {
        fs.mkdirSync(probe, { recursive: true });
        await runGit(this.gitPath, ['init', '-b', 'main'], { cwd: probe, timeoutMs: 20000 });
        fs.rmSync(probe, { recursive: true, force: true });
        this.reposDir = resolved;
        this.reposDirResolved = true;
        return resolved;
      } catch (error) {
        errors.push(`${resolved}: ${errorMessage(error)}`);
        try {
          fs.rmSync(probe, { recursive: true, force: true });
        } catch {
          // best effort cleanup
        }
      }
    }
    throw new Error(`无法找到 Git 可写的仓库缓存目录。请在插件配置中把 reposDir 指向工作区内的目录。已尝试：${errors.slice(0, 3).join('；')}`);
  }

  publicState() {
    const state = this.state;
    return {
      configured: Boolean(state.remoteUrl),
      remoteUrl: state.remoteUrl || '',
      machineId: state.machineId,
      machineName: state.machineName,
      paused: Boolean(state.paused),
      pausedByUpdateCheck: Boolean(state.pausedByUpdateCheck),
      busy: Boolean(this.activeSync),
      progress: this.progress || '',
      lastSync: state.lastSync || null,
      conflicts: state.conflicts || [],
      ignoredSessions: state.ignoredSessions || {},
      update: state.update || null,
      pluginVersion: this.runningVersion || '',
      workspaces: Object.entries(state.workspaceMap).map(([key, value]) => ({
        key,
        localId: value.localId,
        path: value.path,
        title: value.title || '',
        remoteTitle: value.remoteTitle || value.title || '',
        created: Boolean(value.created),
      })),
      gitAvailable: Boolean(this.gitPath),
      gitPath: this.gitPath || '',
      gitVersion: this.gitInfo?.version || '',
      dataDir: this.dataDir,
      defaults: { machineName: defaultMachineName() },
      limits: {
        maxFileBytes: this.config.maxFileBytes,
        maxAttachmentBytes: this.config.maxAttachmentBytes,
        maxSessionLogBytes: this.config.maxSessionLogBytes,
      },
    };
  }

  async configure(input) {
    if (this.activeSync) await this.activeSync.catch(() => {});
    const remoteUrl = validateRemoteUrl(input?.remoteUrl);
    const machineName = sanitizeMachineName(input?.machineName || this.state.machineName || defaultMachineName());
    const previous = normalizeRemote(this.state.remoteUrl);
    this.state.remoteUrl = remoteUrl;
    this.state.machineName = machineName;
    if (Object.prototype.hasOwnProperty.call(input ?? {}, 'gitPath')) {
      this.state.gitPathOverride = String(input.gitPath ?? '').trim();
    }
    this.saveState();
    await this.resolveGit();
    if (previous && previous !== remoteUrl) {
      this.state.workspaceMap = {};
      this.state.conflicts = [];
      this.state.tombstones = {};
      this.state.lastSync = null;
      this.reposDirResolved = false;
      if (this.gitPath) {
        try {
          await this.resolveReposDir(true);
          fs.rmSync(this.reposDir, { recursive: true, force: true });
        } catch {
          // The next sync will retry and report the concrete directory error.
        }
      }
      this.saveState();
    }
    return this.publicState();
  }

  async setPaused(paused) {
    this.state.paused = Boolean(paused);
    // A manual toggle takes ownership of the pause state. In particular,
    // manually enabling auto-sync overrides the startup update-check pause.
    this.state.pausedByUpdateCheck = false;
    this.saveState();
    return this.publicState();
  }

  async acknowledgeConflicts() {
    this.state.conflicts = [];
    this.saveState();
    return this.publicState();
  }

  async publicUiState() {
    const state = this.publicState();
    try {
      const headers = await this.adapter.listLocalSessionHeaders?.() ?? [];
      state.sessions = headers
        .filter((header) => !tombstoneDeleted(this.state.tombstones, header))
        .map((header) => ({
          id: header.id,
          title: header.title || '',
          createdAt: header.createdAt || 0,
          cwd: header.cwd || '',
          ignored: Boolean(this.state.ignoredSessions?.[header.id]),
        }));
    } catch (error) {
      state.sessions = [];
      state.sessionsError = errorMessage(error);
    }
    try {
      state.trash = this.listTrashEntries();
    } catch (error) {
      state.trash = [];
      state.trashError = errorMessage(error);
    }
    try {
      state.backups = this.listBackups();
    } catch (error) {
      state.backups = [];
      state.backupsError = errorMessage(error);
    }
    return state;
  }

  _trashDirFor(sessionId) {
    if (typeof sessionId !== 'string' || !/^[\w.~-]+$/.test(sessionId)) {
      throw new Error('无效的会话 ID');
    }
    return path.join(this.trashDir, sessionId);
  }

  _readTrashMeta(sessionId) {
    const dir = this._trashDirFor(sessionId);
    const metaFile = path.join(dir, 'meta.json');
    if (!fs.existsSync(metaFile)) throw new Error('回收站中找不到该会话');
    return JSON.parse(fs.readFileSync(metaFile, 'utf8'));
  }

  listTrashEntries() {
    if (!fs.existsSync(this.trashDir)) return [];
    const entries = [];
    for (const entry of fs.readdirSync(this.trashDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(this.trashDir, entry.name, 'meta.json'), 'utf8'));
        if (typeof meta?.sessionId !== 'string') continue;
        entries.push({
          sessionId: meta.sessionId,
          title: meta.title || '',
          createdAt: meta.createdAt || 0,
          cwd: meta.cwd || '',
          deletedAt: meta.deletedAt || '',
          workspaceIds: Array.isArray(meta.workspaceIds) ? meta.workspaceIds : [],
        });
      } catch {
        // An unreadable trash entry is left on disk for manual recovery.
      }
    }
    return entries.sort((left, right) => String(right.deletedAt).localeCompare(String(left.deletedAt)));
  }

  /** Whether DSH is actively running a turn for this live Agent. */
  _isSessionRunning(sessionId) {
    return typeof this.adapter.isSessionRunning === 'function'
      ? this.adapter.isSessionRunning(sessionId)
      : this.adapter.isSessionLive(sessionId);
  }

  /**
   * Move one local session into this plugin's recycle bin. The caller records
   * the tombstone (UI delete records a fresh one; applying a remote deletion
   * keeps the remote timestamp).
   */
  async _trashLocalSession(sessionId, tombstone) {
    if (this._isSessionRunning(sessionId)) throw new Error('会话正在运行中，请等待当前回合结束后再移动回回收站');
    const entryDir = this._trashDirFor(sessionId);
    if (fs.existsSync(entryDir)) throw new Error('回收站中已有该会话');
    const payloadDir = path.join(entryDir, 'payload');
    const meta = await this.adapter.trashLocalSession(sessionId, payloadDir);
    if (!meta?.sessionId) throw new Error('删除会话失败');
    const record = {
      sessionId,
      title: meta.title || '',
      createdAt: meta.createdAt || 0,
      cwd: meta.cwd || '',
      deletedAt: meta.deletedAt || toIso(),
      sourceDir: meta.sourceDir,
      workspaceIds: meta.workspaceIds || [],
      cachePath: meta.cachePath || '',
      wasArchived: Boolean(meta.wasArchived),
    };
    fs.mkdirSync(entryDir, { recursive: true });
    fs.writeFileSync(path.join(entryDir, 'meta.json'), JSON.stringify(record, null, 2), 'utf8');
    this.state.tombstones[sessionId] = {
      state: 'deleted',
      at: tombstone?.at || record.deletedAt,
      createdAt: tombstone?.createdAt ?? record.createdAt,
    };
    this.saveState();
    return record;
  }

  async trashLocalSession(sessionId) {
    if (this.state.tombstones[sessionId]?.state === 'deleted') throw new Error('该会话已经删除');
    await this._trashLocalSession(sessionId);
    return this.publicUiState();
  }

  async restoreTrashSession(sessionId) {
    const meta = this._readTrashMeta(sessionId);
    const entryDir = this._trashDirFor(sessionId);
    await this.adapter.restoreLocalSession(meta, path.join(entryDir, 'payload'));
    this.state.tombstones[sessionId] = {
      state: 'restored',
      at: toIso(),
      createdAt: meta.createdAt || 0,
    };
    this.saveState();
    fs.rmSync(entryDir, { recursive: true, force: true });
    return this.publicUiState();
  }

  async purgeTrashSession(sessionId) {
    const meta = this._readTrashMeta(sessionId);
    fs.rmSync(this._trashDirFor(sessionId), { recursive: true, force: true });
    try {
      await this.adapter.unarchiveSessionInDsh?.(sessionId);
    } catch {
      // The session log is gone; a stale archive id must not block purging.
    }
    if (this.state.tombstones[sessionId]?.state !== 'deleted') {
      this.state.tombstones[sessionId] = {
        state: 'deleted',
        at: toIso(),
        createdAt: meta.createdAt || 0,
      };
      this.saveState();
    }
    return this.publicUiState();
  }

  /**
   * Old trash records created before the DSH archive-set integration may
   * still be visible under "Ungrouped". Archive every recycled session still
   * known to this DSH process so it disappears from the sidebar immediately.
   */
  async reconcileTrashVisibility() {
    if (typeof this.adapter.archiveSessionInDsh !== 'function') return;
    for (const entry of this.listTrashEntries()) {
      if (this.adapter.isSessionLive(entry.sessionId)) continue;
      try {
        await this.adapter.archiveSessionInDsh(entry.sessionId);
      } catch (error) {
        // Missing sessions are harmless here: they are already absent from
        // the sidebar (for example when DSH was restarted after trashing).
        this.logger(`trash visibility reconcile skipped ${entry.sessionId}: ${errorMessage(error)}`);
      }
      try {
        this.adapter.notifySessionRemovedInDsh?.(entry.sessionId);
      } catch {
        // Best effort UI refresh for entries still cached by this DSH process.
      }
    }
  }

  async setSessionIgnored(sessionId, ignored) {
    if (typeof sessionId !== 'string' || !/^[\w.~-]+$/.test(sessionId)) throw new Error('无效的会话 ID');
    const headers = await this.adapter.listLocalSessionHeaders?.() ?? [];
    const header = headers.find((item) => item.id === sessionId);
    if (!header) throw new Error('本地会话列表中找不到该会话');
    if (ignored) {
      this.state.ignoredSessions[sessionId] = {
        at: toIso(),
        createdAt: header.createdAt || 0,
      };
    } else {
      delete this.state.ignoredSessions[sessionId];
    }
    this.saveState();
    return this.publicUiState();
  }

  async checkPluginUpdate() {
    if (!this.pluginDir || !this.runningVersion) {
      this.state.update = {
        ...(this.state.update || {}),
        available: false,
        currentVersion: this.runningVersion || '',
        checkedAt: toIso(),
        error: null,
        skipped: true,
      };
      return this.state.update;
    }
    const previous = this.state.update || {};
    try {
      const latest = await fetchLatestPluginVersion();
      const available = compareVersions(latest.version, this.runningVersion) > 0;
      this.state.update = {
        available,
        restartPending: available ? Boolean(previous.restartPending) : false,
        currentVersion: this.runningVersion,
        latestVersion: latest.version,
        checkedAt: toIso(),
        error: null,
        skipped: false,
      };
    } catch (error) {
      // A failed check must not erase a previously detected required update.
      this.state.update = {
        ...previous,
        currentVersion: this.runningVersion,
        checkedAt: toIso(),
        error: errorMessage(error),
        skipped: false,
      };
    }
    this.saveState();
    return this.state.update;
  }

  /**
   * Run once when the plugin starts with DSH. A missing/failed check or a
   * non-latest version pauses automatic synchronization; the user may either
   * update and restart, or explicitly turn auto-sync back on. Later syncs do
   * not call this check again.
   */
  async startupPluginUpdateCheck() {
    if (!this.pluginDir || !this.runningVersion) return this.state.update;
    const update = await this.checkPluginUpdate();
    if (update.available || update.error) {
      const wasPaused = Boolean(this.state.paused);
      this.state.paused = true;
      this.state.pausedByUpdateCheck = wasPaused ? Boolean(this.state.pausedByUpdateCheck) : true;
      this.saveState();
    } else if (this.state.pausedByUpdateCheck) {
      // The previously missing update is now installed and running.
      this.state.paused = false;
      this.state.pausedByUpdateCheck = false;
      this.saveState();
    }
    return update;
  }

  async updatePlugin() {
    if (this.activeSync) throw new Error('同步正在进行，请稍后再更新插件');
    if (!this.pluginDir) throw new Error('无法定位插件安装目录');
    const update = await this.checkPluginUpdate();
    if (update.restartPending) {
      return { updated: false, restartRequired: true, update, state: await this.publicUiState() };
    }
    if (!update.available) {
      return { updated: false, restartRequired: false, update, state: await this.publicUiState() };
    }
    const applied = await applyPluginUpdate({
      pluginDir: this.pluginDir,
      workDir: path.join(this.dataDir, 'plugin-update'),
      expectedVersion: update.latestVersion,
    });
    this.state.update = {
      ...update,
      available: false,
      restartPending: true,
      latestVersion: applied.version,
      updatedAt: toIso(),
      error: null,
    };
    this.saveState();
    return { updated: true, restartRequired: true, update: this.state.update, state: await this.publicUiState() };
  }

  _backupPathFor(backupId) {
    if (typeof backupId !== 'string' || !/^[A-Za-z0-9._-]+$/.test(backupId)) throw new Error('无效的备份 ID');
    return path.join(this.backupDir, backupId);
  }

  _measureBackup(dir) {
    let files = 0;
    let bytes = 0;
    const visit = (current) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const target = path.join(current, entry.name);
        if (entry.isDirectory()) visit(target);
        else if (entry.isFile()) {
          files += 1;
          bytes += fs.statSync(target).size;
        }
      }
    };
    visit(dir);
    return { files, bytes };
  }

  listBackups() {
    if (!fs.existsSync(this.backupDir)) return [];
    const backups = [];
    for (const entry of fs.readdirSync(this.backupDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(this.backupDir, entry.name, 'meta.json'), 'utf8'));
        if (meta?.id && meta?.createdAt) backups.push(meta);
      } catch {
        // Incomplete backup folders stay on disk but are not offered for restore.
      }
    }
    return backups.sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)));
  }

  createBackup() {
    const dsh = getDshHome();
    const createdAt = toIso();
    const id = `${createdAt.replace(/[-:.TZ]/g, '').slice(0, 14)}-${randomUUID().slice(0, 6)}`;
    const dir = this._backupPathFor(id);
    fs.mkdirSync(dir, { recursive: true });
    const copyDir = (source, name) => {
      if (!fs.existsSync(source)) return;
      fs.cpSync(source, path.join(dir, name), { recursive: true, force: true });
    };
    copyDir(path.join(dsh, 'sessions'), 'sessions');
    copyDir(path.join(dsh, 'attachments'), 'attachments');
    copyDir(path.join(dsh, 'storages'), 'storages');
    fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
    if (fs.existsSync(this.stateFile)) fs.copyFileSync(this.stateFile, path.join(dir, 'state.json'));
    const measured = this._measureBackup(dir);
    let sessionCount = 0;
    const sessionVisit = (current) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        const target = path.join(current, entry.name);
        if (entry.isDirectory()) sessionVisit(target);
        else if (entry.isFile() && entry.name === 'session.v4.jsonl.zstd') sessionCount += 1;
      }
    };
    if (fs.existsSync(path.join(dir, 'sessions'))) sessionVisit(path.join(dir, 'sessions'));
    const meta = {
      schemaVersion: 1,
      id,
      createdAt,
      pluginVersion: this.runningVersion || '',
      machineId: this.state.machineId || '',
      sessionCount,
      fileCount: measured.files,
      totalBytes: measured.bytes,
    };
    fs.writeFileSync(path.join(dir, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8');
    return meta;
  }

  async restoreBackup(backupId) {
    const dir = this._backupPathFor(backupId);
    const metaFile = path.join(dir, 'meta.json');
    if (!fs.existsSync(metaFile)) throw new Error('找不到该备份');
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    const backupStateFile = path.join(dir, 'state.json');
    let restoredState = null;
    if (fs.existsSync(backupStateFile)) {
      // Parse before touching live data. A corrupt backup state must fail
      // while the current sessions are still untouched.
      restoredState = JSON.parse(fs.readFileSync(backupStateFile, 'utf8').replace(/^\uFEFF/, ''));
    }
    // Turn off automatic synchronization first: the restored files must not
    // be immediately pushed over the Git history before the user restarts.
    this.state.paused = true;
    this.saveState();
    if (this.activeSync) await this.activeSync.catch(() => {});
    const dsh = getDshHome();
    const stamp = `${process.pid}-${Date.now()}`;
    const swapped = [];
    try {
      for (const name of ['sessions', 'attachments', 'storages']) {
        const source = path.join(dir, name);
        if (!fs.existsSync(source)) continue;
        const target = path.join(dsh, name);
        const stage = path.join(dsh, `.${name}.dsh-pc-sync-restore-${stamp}`);
        const previous = path.join(dsh, `.${name}.dsh-pc-sync-before-${stamp}`);
        let previousMoved = false;
        let newMoved = false;
        try {
          // Copy the complete backup next to the live folder first. Only once
          // that copy succeeded do we move the live folder aside and swap the
          // new one in. The old implementation deleted live data first, so a
          // locked file or disk-full condition halfway through destroyed the
          // very data the user was trying to recover.
          fs.rmSync(stage, { recursive: true, force: true });
          fs.cpSync(source, stage, { recursive: true });
          const hadPrevious = fs.existsSync(target);
          if (hadPrevious) {
            fs.renameSync(target, previous);
            previousMoved = true;
          }
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.renameSync(stage, target);
          newMoved = true;
          swapped.push({ target, previous, hadPrevious });
        } catch (error) {
          try {
            if (newMoved && fs.existsSync(target)) fs.rmSync(target, { recursive: true, force: true });
            if (previousMoved && !fs.existsSync(target)) fs.renameSync(previous, target);
          } catch {
            // Best-effort current item rollback; the outer rollback below
            // still restores every previously swapped directory.
          }
          try {
            if (fs.existsSync(stage)) fs.rmSync(stage, { recursive: true, force: true });
          } catch {
            // A leftover hidden staging folder is harmless.
          }
          throw new Error(`恢复备份目录“${name}”失败，未替换的数据保持原样：${errorMessage(error)}`);
        }
      }
    } catch (error) {
      for (const item of swapped.reverse()) {
        try {
          if (fs.existsSync(item.target)) fs.rmSync(item.target, { recursive: true, force: true });
          if (item.hadPrevious && fs.existsSync(item.previous)) fs.renameSync(item.previous, item.target);
        } catch (rollbackError) {
          this.logger(`restore rollback warning for ${item.target}: ${errorMessage(rollbackError)}`);
        }
      }
      throw error;
    }
    // The new data is fully in place. Remove the temporary previous copies;
    // a failure here leaves a harmless hidden recovery folder rather than
    // deleting live data.
    for (const item of swapped) {
      if (!item.hadPrevious) continue;
      try {
        fs.rmSync(item.previous, { recursive: true, force: true });
      } catch (error) {
        this.logger(`restore cleanup warning for ${item.previous}: ${errorMessage(error)}`);
      }
    }
    if (restoredState) {
      this.state = { ...this.defaultState(), ...restoredState, paused: true };
      this.state.workspaceMap ||= {};
      this.state.conflicts ||= [];
      this.state.tombstones ||= {};
      this.state.ignoredSessions ||= {};
    }
    this.saveState();
    return { restored: true, restartRequired: true, paused: true, backupId, createdAt: meta.createdAt || '' };
  }

  async syncNow(reason = 'manual') {
    if (this.activeSync) return this.activeSync;
    this.activeSync = this._runSync(reason).finally(() => {
      this.activeSync = null;
      this.progress = '';
    });
    return this.activeSync;
  }

  _setProgress(text) {
    this.progress = text;
  }

  _useStreamingSessions() {
    const mode = String(this.config.sessionSyncMode || 'auto');
    if (mode === 'legacy') return false;
    if (mode === 'streaming') return true;
    return typeof this.adapter.listSessionStreamInfo === 'function'
      && typeof this.adapter.importSessionStream === 'function'
      && typeof this.adapter.appendSessionStream === 'function';
  }

  _newSessionWorker() {
    return new SessionWorkerClient({
      nodeExecutable: this.config.sessionWorkerNode || process.env.DSH_NODE_EXECUTABLE || process.execPath,
      maxOldSpaceMb: Number(this.config.sessionWorkerMaxOldSpaceMb) || 1536,
      requestTimeoutMs: Number(this.config.sessionWorkerRequestTimeoutMs) || 300000,
      logger: (...args) => this.logger(...args),
    });
  }

  async _runSync(reason) {
    if (this._useStreamingSessions()) return this._runSyncStreaming(reason);
    return this._runSyncLegacy(reason);
  }

  async _runSyncLegacy(reason) {
    const startedMs = Date.now();
    const startedAt = toIso(startedMs);
    if (!this.state.remoteUrl) throw new Error('尚未配置同步仓库。');
    if (!this.gitPath) await this.resolveGit();
    if (!this.gitPath) {
      throw new Error('未找到 Git。请安装 Git for Windows，或在同步设置里填写 Git 可执行文件路径。');
    }
    const sessionsActive = this.adapter.isAnySessionRunning();
    const warnings = [];
    const stats = emptyStats();
    if (sessionsActive) {
      warnings.push('有会话正在运行：本次仅备份本机会话与附件，不拉取远端会话，也不会应用工作区文件变化。对话结束后会自动完成完整同步。');
    }
    this.state.lastSync = {
      ok: null,
      partial: sessionsActive,
      reason,
      startedAt,
      finishedAt: null,
      error: null,
      warnings: [],
      stats,
    };
    this.saveState();
    try {
      const self = this;
      const sessionState = { initial: null, snapshots: [] };

      this._setProgress('准备 Git 仓库缓存…');
      await this.resolveReposDir();
      this._setProgress('连接私有同步仓库…');
      const sessionsRepo = await this._prepareSessionsRepo(warnings);
      this._setProgress('读取远程会话与附件索引…');
      const remote = this._readRemoteState(sessionsRepo, {
        tombstones: this.state.tombstones,
        ignoredSessionIds: Object.keys(this.state.ignoredSessions || {}),
      });
      warnings.push(...remote.warnings);
      for (const ws of Object.values(remote.workspaces)) {
        if (ws?.key) remote.workspaces[ws.key] = ws;
      }
      // Deletions are latest-wins records shared through every device
      // manifest; a later restore on another PC can lift an older deletion.
      this.state.tombstones = mergeTombstones(this.state.tombstones, remote.tombstones);
      this.saveState();

      const workspaceRecords = {};
      let localWorkspaces = [];
      let pathMappings = [];
      if (sessionsActive) {
        // A live turn must not receive imported logs or changed workspace files.
        // Backing up this PC's own logs is safe and still useful while a turn runs.
        localWorkspaces = await this.adapter.listWorkspaces();
        localWorkspaces.defaultDirectory = typeof this.adapter.getDefaultDirectory === 'function'
          ? (this.adapter.getDefaultDirectory() || '')
          : '';
        pathMappings = buildWorkspacePathMappings({
          workspaceMap: this.state.workspaceMap,
          remoteSnapshots: remote.sessions,
          localHome: os.homedir(),
        });
      } else {
        this._setProgress('匹配工作区…');
        localWorkspaces = await this._ensureWorkspaceMappings(remote.workspaces, warnings, stats);
        pathMappings = buildWorkspacePathMappings({
          workspaceMap: this.state.workspaceMap,
          remoteSnapshots: remote.sessions,
          localHome: os.homedir(),
        });
        sessionState.pathMappings = pathMappings;
        const workspaceList = Object.entries(this.state.workspaceMap).map(([key, value]) => ({ ...value, key }));
        await this._applyRemoteTombstones(warnings);
        sessionState.initial = await this._readLocalSnapshots(warnings, stats, pathMappings);

        this._setProgress('拉取远程会话…');
        await this._importRemoteSessions(sessionsRepo, remote, localWorkspaces, warnings, stats, sessionState);
        // The import only needs these snapshots while comparing/importing.
        // Release them before re-reading local state for export so both large
        // local snapshot sets are never retained at the same time.
        sessionState.initial = null;
        this._clearRestoredTrash();
        this.saveState();

        this._setProgress('同步工作区文件…');
        for (const mapping of workspaceList) {
          const workspace = localWorkspaces.find((ws) => ws.id === mapping.localId)
            || { id: mapping.localId, path: mapping.path, title: mapping.title };
          if (!mapping.path || !fs.existsSync(mapping.path) || !fs.statSync(mapping.path).isDirectory()) {
            warnings.push(`工作区目录不存在，已跳过文件同步：${mapping.path || mapping.title}`);
            continue;
          }
          try {
            const result = await this._syncWorkspace(mapping, workspace);
            warnings.push(...result.warnings);
            stats.workspaceCommits += result.commits;
            stats.workspaceMerges += result.merges;
            stats.conflictCopies += result.conflicts.length;
            for (const conflict of result.conflicts) {
              if (!this.state.conflicts.some((item) => item.copyPath === conflict.copyPath)) {
                this.state.conflicts.push(conflict);
              }
            }
            workspaceRecords[mapping.key] = {
              key: mapping.key,
              title: workspace.title || mapping.title || '',
              baseName: path.basename(mapping.path),
              isDefault: normalizePath(mapping.path) === normalizePath(localWorkspaces.defaultDirectory || ''),
              fileCount: result.fileCount,
              updatedAt: toIso(),
            };
          } catch (error) {
            warnings.push(`工作区“${mapping.title || mapping.key}”同步失败，其他内容仍会继续：${errorMessage(error)}`);
            workspaceRecords[mapping.key] = {
              key: mapping.key,
              title: workspace.title || mapping.title || '',
              baseName: path.basename(mapping.path),
              isDefault: normalizePath(mapping.path) === normalizePath(localWorkspaces.defaultDirectory || ''),
              updatedAt: toIso(),
            };
          }
        }
        this.saveState();
      }

      this._setProgress('导出本机会话与附件…');
      const afterSnapshots = await this._readLocalSnapshots(warnings, stats, pathMappings);
      await this._writeLocalExport(sessionsRepo, afterSnapshots, workspaceRecords, warnings, stats);

      this._setProgress('上传到远程仓库…');
      await this._commitAndPushSessions(sessionsRepo);

      this.state.lastSync = {
        ok: true,
        partial: sessionsActive,
        reason,
        startedAt,
        finishedAt: toIso(),
        durationMs: Date.now() - startedMs,
        error: null,
        warnings,
        stats,
      };
      this.saveState();
      this.logger(`sync completed: ${JSON.stringify(stats)}`);
      return { ok: true, ...this.state.lastSync };
    } catch (error) {
      this.state.lastSync = {
        ok: false,
        reason,
        startedAt,
        finishedAt: toIso(),
        durationMs: Date.now() - startedMs,
        error: errorMessage(error),
        warnings,
        stats,
      };
      this.saveState();
      throw error;
    }
  }

  async _readLocalSnapshots(warnings, stats, pathMappings = []) {
    const skipSessionIds = new Set(Object.keys(this.state.ignoredSessions || {}));
    for (const [sessionId, entry] of Object.entries(this.state.tombstones || {})) {
      if (entry?.state === 'deleted') skipSessionIds.add(sessionId);
    }
    const raw = await this.adapter.listSessionSnapshots({
      skipSessionIds: [...skipSessionIds],
      maxSessionLogBytes: this.config.maxSessionLogBytes,
    });
    if (typeof this.adapter.takeReadErrors === 'function') {
      for (const message of this.adapter.takeReadErrors()) warnings.push(`无法读取本机会话：${message}`);
    }
    const snapshots = [];
    for (const item of raw) {
      if (!item?.header?.id || !Array.isArray(item.events) || item.events.length === 0) continue;
      let snapshot = {
        header: cloneJson(item.header),
        inheritedEventCount: item.inheritedEventCount ?? 0,
        // listSessionSnapshots owns this array and SyncEngine treats it as
        // read-only until replaced by a new array (never mutates events in
        // place). Cloning it again would double the largest allocation.
        events: item.events,
      };
      // Sessions imported by an older plugin may already contain the source
      // PC's absolute paths. Project them through the same localizer for
      // comparisons and exports, so those records neither create a branch nor
      // keep publishing the broken paths after the fix.
      snapshot = rewriteWorkspacePaths(snapshot, pathMappings);
      snapshot.eventDigest = eventsDigest(snapshot.events);
      snapshot.workspaceKey = await this._workspaceKeyForCwd(snapshot.header.cwd);
      if (this.state.ignoredSessions?.[snapshot.header.id]) continue;
      if (tombstoneDeleted(this.state.tombstones, snapshot.header)) continue;
      snapshots.push(snapshot);
    }
    return snapshots;
  }

  async _applyRemoteTombstones(warnings) {
    if (typeof this.adapter.listLocalSessionHeaders !== 'function') return;
    let headers;
    try {
      headers = await this.adapter.listLocalSessionHeaders();
    } catch (error) {
      warnings.push(`读取本地会话列表失败，未应用远端删除记录：${errorMessage(error)}`);
      return;
    }
    for (const header of headers) {
      if (!tombstoneDeleted(this.state.tombstones, header)) continue;
      if (this.adapter.isSessionLive(header.id)) {
        warnings.push(`会话“${header.id}”已在其他 PC 删除，但本机仍在打开，将在关闭后移入回收站。`);
        continue;
      }
      try {
        await this._trashLocalSession(header.id, this.state.tombstones[header.id]);
        warnings.push(`已按其他 PC 的删除记录将会话“${header.id}”移入本机回收站。`);
      } catch (error) {
        warnings.push(`应用远端删除失败“${header.id}”：${errorMessage(error)}`);
      }
    }
  }

  _clearRestoredTrash() {
    for (const [sessionId, entry] of Object.entries(this.state.tombstones || {})) {
      if (entry?.state !== 'restored') continue;
      try {
        const dir = this._trashDirFor(sessionId);
        if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of a recycle-bin entry superseded by remote restore.
      }
    }
  }

  async _workspaceKeyForCwd(cwd) {
    if (!cwd) return null;
    const target = normalizePath(cwd);
    const mappings = Object.values(this.state.workspaceMap);
    let best = null;
    let bestLength = -1;
    for (const mapping of mappings) {
      const base = normalizePath(mapping.path);
      if (!base) continue;
      if (target === base || target.startsWith(`${base}/`)) {
        if (base.length > bestLength) {
          best = mapping.key;
          bestLength = base.length;
        }
      }
    }
    return best;
  }

  async _prepareSessionsRepo(warnings = []) {
    const repoDir = path.join(this.reposDir, 'sessions');
    const git = await this._ensureRepo(repoDir);
    await this._recoverInterruptedMerge(git, path.join(repoDir, '.git'), '会话同步缓存', warnings);
    await this._setRemote(git);
    const fetched = await this._fetchBranch(git, SESSIONS_BRANCH, 'refs/remotes/origin/dsh-sync/sessions');
    const head = await this._hasHead(git);
    if (fetched.exists) {
      if (!head) {
        await git.run(['checkout', '-B', 'main', fetched.trackingRef]);
      } else if (!(await this._isAncestor(git, fetched.trackingRef, 'HEAD'))) {
        await this._merge(git, fetched.trackingRef, 'Merge remote DSH sync state', false);
      }
    }
    return repoDir;
  }

  async _commitAndPushSessions(repoDir) {
    const git = new GitClient(this.gitPath, repoDir);
    const unmerged = await this._unmergedPaths(git);
    if (unmerged.length > 0) {
      throw new Error(`会话同步缓存仍有未解决的合并冲突（${unmerged.slice(0, 3).join('、')}），已停止提交，避免把冲突标记当快照推到远端。`);
    }
    await git.run(['add', '-A']);
    await this._gitCommit(git, 'Update DSH sync snapshot', { allowEmpty: false });
    try {
      await git.run(['push', 'origin', `HEAD:${SESSIONS_BRANCH}`], { timeoutMs: this.config.networkTimeoutMs });
    } catch (firstError) {
      // Another PC may have pushed between our fetch and push. Merge its device files and try once more.
      const fetched = await this._fetchBranch(git, SESSIONS_BRANCH, 'refs/remotes/origin/dsh-sync/sessions');
      if (!fetched.exists) throw firstError;
      if (!(await this._isAncestor(git, fetched.trackingRef, 'HEAD'))) {
        await this._merge(git, fetched.trackingRef, 'Merge remote DSH sync state', false);
      }
      await git.run(['push', 'origin', `HEAD:${SESSIONS_BRANCH}`], { timeoutMs: this.config.networkTimeoutMs });
    }
  }

  _readRemoteState(sessionsRepo, { tombstones: knownTombstones = {}, ignoredSessionIds = [] } = {}) {
    const warnings = [];
    const manifests = [];
    const sessions = [];
    const attachments = new Map();
    const workspaces = {};
    let tombstones = {};
    const devicesDir = path.join(sessionsRepo, 'devices');
    if (!fs.existsSync(devicesDir)) return { manifests, sessions, attachments, workspaces, tombstones, warnings };
    const devices = [];
    // First read only the small manifests. Their tombstones are needed before
    // deciding whether any snapshot file should be opened at all.
    for (const deviceId of fs.readdirSync(devicesDir).sort()) {
      const manifestPath = path.join(devicesDir, deviceId, 'manifest.json');
      if (!fs.existsSync(manifestPath)) continue;
      let manifest;
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      } catch (error) {
        warnings.push(`跳过无法读取的远程设备清单 ${deviceId}：${errorMessage(error)}`);
        continue;
      }
      if (manifest.schemaVersion !== ENGINE_SCHEMA_VERSION) {
        warnings.push(`跳过版本不兼容的远程设备清单 ${deviceId}（schema ${manifest.schemaVersion}）`);
        continue;
      }
      manifests.push(manifest);
      devices.push({ deviceId, manifest });
      tombstones = mergeTombstones(tombstones, manifest.tombstones);
      for (const [key, value] of Object.entries(manifest.attachments || {})) {
        if (value?.ref?.attachmentId && value.sha256) attachments.set(key, value);
      }
      for (const ws of Object.values(manifest.workspaces || {})) {
        if (ws?.key) workspaces[ws.key] = ws;
      }
    }
    const combinedTombstones = mergeTombstones(knownTombstones, tombstones);
    const ignored = new Set(ignoredSessionIds);
    // Read only the tiny envelope header of each candidate snapshot. The
    // events are not touched until the import pass actually needs that
    // session, and only one full snapshot is parsed at a time. This also skips
    // tombstoned/ignored snapshots entirely, closing the gap where recycled
    // sessions were still read before the deletion record was consulted.
    for (const { deviceId, manifest } of devices) {
      for (const [sessionId, entry] of Object.entries(manifest.sessions || {})) {
        if (ignored.has(sessionId)) continue;
        if (combinedTombstones?.[sessionId]?.state === 'deleted') continue;
        if (!entry?.file) continue;
        const file = path.resolve(devicesDir, deviceId, entry.file);
        if (!isPathInside(devicesDir, file) || !fs.existsSync(file)) {
          warnings.push(`远程会话 ${sessionId} 的快照文件缺失，已跳过。`);
          continue;
        }
        if (entry.snapshotVersion === 2) {
          // Compressed, sharded snapshot: the tiny manifest entry carries the
          // envelope needed for indexing, so no body is opened here.
          if (!entry.header || !Array.isArray(entry.shards)) {
            warnings.push(`远程会话 ${sessionId} 的 v2 清单条目格式无效，已跳过。`);
            continue;
          }
          sessions.push({
            deviceId,
            sessionId,
            file,
            entry,
            header: entry.header,
            inheritedEventCount: entry.inheritedEventCount ?? 0,
            eventDigest: entry.eventDigest || null,
            workspaceKey: entry.workspaceKey ?? null,
            updatedAt: entry.updatedAt || manifest.updatedAt || '',
            snapshotVersion: 2,
          });
          continue;
        }
        const prefix = readRemoteSnapshotHeader(file);
        if (!prefix || prefix.schemaVersion !== ENGINE_SCHEMA_VERSION
          || prefix.sessionId !== sessionId || !prefix.header) {
          warnings.push(`远程会话 ${sessionId} 的快照格式无效，已跳过。`);
          continue;
        }
        sessions.push({
          deviceId,
          sessionId,
          file,
          entry,
          header: prefix.header,
          inheritedEventCount: prefix.inheritedEventCount,
          eventDigest: entry.eventDigest || null,
          workspaceKey: entry.workspaceKey ?? null,
          updatedAt: entry.updatedAt || manifest.updatedAt || '',
        });
      }
    }
    // Prefer the newest observed snapshot for each device/session pair; deterministic order.
    sessions.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return { manifests, sessions, attachments, workspaces, tombstones, warnings };
  }

  _loadRemoteSnapshot(item, warnings) {
    let snapshot;
    try {
      snapshot = JSON.parse(fs.readFileSync(item.file, 'utf8'));
    } catch (error) {
      warnings.push(`远程会话 ${item.sessionId} 的快照无法重新读取，已跳过：${errorMessage(error)}`);
      return null;
    }
    if (snapshot.schemaVersion !== ENGINE_SCHEMA_VERSION || snapshot.sessionId !== item.sessionId
      || !snapshot.header || !Array.isArray(snapshot.events)) {
      warnings.push(`远程会话 ${item.sessionId} 的快照格式无效，已跳过。`);
      return null;
    }
    const digest = eventsDigest(snapshot.events);
    if (item.eventDigest && digest !== item.eventDigest) {
      warnings.push(`远程会话 ${item.sessionId} 的校验和不匹配，已跳过。`);
      return null;
    }
    if (!item.eventDigest) item.eventDigest = digest;
    return snapshot;
  }

  async _ensureWorkspaceMappings(remoteWorkspaces, warnings, stats) {
    const local = (await this.adapter.listWorkspaces()).map((ws) => ({
      id: String(ws.id),
      path: path.resolve(ws.path),
      title: ws.title || '',
    }));
    const localById = new Map(local.map((ws) => [ws.id, ws]));
    const defaultDirectory = typeof this.adapter.getDefaultDirectory === 'function'
      ? (this.adapter.getDefaultDirectory() || '')
      : '';

    // Drop stale mappings.
    const map = this.state.workspaceMap;
    for (const [key, value] of Object.entries(map)) {
      const match = localById.get(value.localId);
      if (!match || normalizePath(match.path) !== normalizePath(value.path)) {
        delete map[key];
      }
    }

    const mappedLocalIds = () => new Set(Object.values(map).map((item) => item.localId));
    const remoteSorted = Object.values(remoteWorkspaces)
      .filter((ws) => ws?.key)
      .sort((a, b) => String(a.key).localeCompare(String(b.key)));

    for (const remoteWs of remoteSorted) {
      const key = String(remoteWs.key);
      if (map[key] && localById.has(map[key].localId)) continue;
      const used = mappedLocalIds();
      const available = local.filter((ws) => !used.has(ws.id));
      const baseName = String(remoteWs.baseName || '').toLowerCase();
      let chosen = available.find((ws) => workspaceKeyForPath(ws.path) === key)
        || (baseName ? available.find((ws) => path.basename(ws.path).toLowerCase() === baseName) : undefined)
        || (remoteWs.title ? available.find((ws) => ws.title.trim().toLowerCase() === String(remoteWs.title).trim().toLowerCase()) : undefined)
        || (remoteWs.isDefault && defaultDirectory
          ? available.find((ws) => normalizePath(ws.path) === normalizePath(defaultDirectory))
          : undefined);
      if (!chosen && remoteWs.isDefault && defaultDirectory && !used.has(this._defaultWorkspaceId(local, defaultDirectory))) {
        chosen = available.find((ws) => normalizePath(ws.path) === normalizePath(defaultDirectory));
      }
      if (chosen) {
        map[key] = {
          key,
          localId: chosen.id,
          path: chosen.path,
          title: chosen.title,
          remoteTitle: remoteWs.title || chosen.title,
          created: false,
        };
        stats.workspacesMapped++;
        continue;
      }
      if (this.config.autoCreateWorkspaces && typeof this.adapter.createWorkspace === 'function') {
        try {
          const created = await this.adapter.createWorkspace({
            key,
            title: remoteWs.title || remoteWs.baseName || key,
            baseName: remoteWs.baseName || remoteWs.title || key,
            isDefault: Boolean(remoteWs.isDefault),
          });
          if (created?.id && created?.path) {
            map[key] = {
              key,
              localId: String(created.id),
              path: path.resolve(created.path),
              title: created.title || remoteWs.title || '',
              remoteTitle: remoteWs.title || '',
              created: true,
            };
            local.push({ id: String(created.id), path: path.resolve(created.path), title: created.title || '' });
            localById.set(String(created.id), local[local.length - 1]);
            stats.workspacesCreated++;
            warnings.push(`已在“${created.path}”创建并关联远程工作区“${remoteWs.title || remoteWs.baseName || key}”。`);
            continue;
          }
        } catch (error) {
          warnings.push(`无法为远程工作区“${remoteWs.title || key}”创建本地目录：${errorMessage(error)}`);
        }
      }
      warnings.push(`远端工作区“${remoteWs.title || key}”尚未匹配到本机目录，相关会话与文件暂不同步。`);
    }

    // Add every remaining local workspace under its basename-derived key.
    const used = mappedLocalIds();
    for (const ws of local) {
      if (used.has(ws.id)) continue;
      let key = workspaceKeyForPath(ws.path);
      if (map[key] && map[key].localId !== ws.id) {
        key = `${key}-${sha256Text(normalizePath(ws.path)).slice(0, 6)}`;
      }
      if (map[key] && map[key].localId !== ws.id) {
        warnings.push(`工作区目录名冲突，已跳过“${ws.path}”的文件同步。`);
        continue;
      }
      map[key] = {
        key,
        localId: ws.id,
        path: ws.path,
        title: ws.title,
        remoteTitle: ws.title,
        created: false,
      };
      used.add(ws.id);
    }
    this.saveState();
    const result = [...localById.values()];
    result.defaultDirectory = defaultDirectory;
    return result;
  }

  _defaultWorkspaceId(local, defaultDirectory) {
    const target = normalizePath(defaultDirectory);
    return local.find((ws) => normalizePath(ws.path) === target)?.id;
  }

  async _importRemoteSessions(sessionsRepo, remote, localWorkspaces, warnings, stats, sessionState) {
    const pathMappings = sessionState.pathMappings ?? buildWorkspacePathMappings({
      workspaceMap: this.state.workspaceMap,
      remoteSnapshots: remote.sessions,
      localHome: os.homedir(),
    });
    const localById = new Map(sessionState.initial.map((snap) => [snap.header.id, snap]));
    const localDigests = new Set(sessionState.initial.map((snap) => snap.eventDigest));
    const lineageDigests = new Set(sessionState.initial.map((snap) => lineageEventsDigest(snap.events)));
    const conversationDigests = new Set(sessionState.initial.map((snap) => conversationLineageDigest(snap.events)));
    const attachmentCache = new Map();
    const originalList = [...remote.sessions];
    for (const item of originalList) {
      if (this.state.ignoredSessions?.[item.sessionId]) continue;
      if (tombstoneDeleted(this.state.tombstones, item.header)) continue;
      // An exact raw digest match means no import is needed; avoid parsing
      // this snapshot a second time.
      if (item.eventDigest && localDigests.has(item.eventDigest)) continue;
      const remoteSnapshot = this._loadRemoteSnapshot(item, warnings);
      if (!remoteSnapshot) {
        stats.sessionsSkipped++;
        continue;
      }
      const { workspaceKey } = item;
      // The manifest checksum was verified against the original remote bytes.
      // From here on, compare and import the receiver-localized view of its
      // events: DSH's absolute paths are host-local references, so two PCs'
      // otherwise identical logs differ only by those roots.
      const snapshot = rewriteWorkspacePaths(remoteSnapshot, pathMappings);
      const eventDigest = eventsDigest(snapshot.events);
      if (this.state.ignoredSessions?.[snapshot.header.id]) continue;
      if (tombstoneDeleted(this.state.tombstones, snapshot.header)) continue;
      // A DSH session shell with only permission/sandbox/approval setup events
      // is not a conversation. Never copy such an unnamed empty session to
      // another PC (or resurrect an old empty snapshot from a legacy client).
      if (!hasConversationContent(snapshot.events)) continue;
      // A live backup can end mid-turn. Importing that incomplete snapshot
      // makes DSH synthesize interrupted tool results, producing a history
      // that diverges from the still-running source session. The next sync
      // then saves that divergence as a branch copy. Leave in-flight
      // snapshots untouched and wait for a completed turn.
      if (hasUnfinishedTurn(snapshot.events)) {
        warnings.push(`远端会话“${snapshot.header.id}”的快照尚未结束当前回合（可能来自运行中的备份或中断的上传），本次跳过，等完整快照后再同步。`);
        stats.sessionsWaiting++;
        continue;
      }
      // Delivery markers name the local Session that owns them, so two copies
      // of the same lineage can have different raw digests. Compare lineage
      // digests as well; otherwise a correctly imported branch would be
      // re-imported on every sync.
      if (localDigests.has(eventDigest)
        || lineageDigests.has(lineageEventsDigest(snapshot.events))
        || conversationDigests.has(conversationLineageDigest(snapshot.events))) continue;
      let existing = localById.get(snapshot.header.id);
      if (existing && isLineagePrefix(snapshot.events, existing.events)) {
        // Local copy already contains this remote state and possibly more.
        continue;
      }
      if (existing && isLineagePrefix(existing.events, snapshot.events)) {
        if (this._isSessionRunning(snapshot.header.id)) {
          warnings.push(`会话“${snapshot.header.id}”正在本机运行当前回合，收到远端更新后需等该回合结束再写入本机副本。`);
          stats.sessionsWaiting++;
          continue;
        }
        try {
          this._setProgress(`写入会话更新 ${snapshot.header.id.slice(0, 18)}…`);
          let tailIndex = lineagePrefixRawLength(existing.events, snapshot.events);
          if (tailIndex !== existing.events.length) {
            // A restored local Session can end with one or more local-only bare
            // end-seed markers. If the remote lineage continued after that
            // point, those markers consume the sequence number of the remote
            // tail. Remove only the trailing bare markers (never content),
            // back up the raw log first, and then append normally so the
            // session converges in place instead of creating a duplicate.
            let trailing = 0;
            for (let index = existing.events.length - 1; index >= 0; index -= 1) {
              if (!isBareEndSeedEvent(existing.events[index])) break;
              trailing += 1;
            }
            if (trailing > 0
              && typeof this.adapter.trimTrailingBareEndSeed === 'function'
              && !this.adapter.isSessionLive?.(snapshot.header.id)) {
              const candidate = existing.events.slice(0, existing.events.length - trailing);
              if (lineagePrefixRawLength(candidate, snapshot.events) === candidate.length) {
                try {
                  const repaired = await this.adapter.trimTrailingBareEndSeed(snapshot.header.id, {
                    expectedLength: existing.events.length,
                    expectedTrailingCount: trailing,
                  });
                  if (repaired?.changed) {
                    warnings.push(`会话“${snapshot.header.id}”尾部有 ${trailing} 个本地空结束标记，导致事件序号与远端更新错位；已备份并修复本地日志，改为原地追加远端更新。`);
                    existing.events = candidate;
                    tailIndex = candidate.length;
                  }
                } catch (repairError) {
                  warnings.push(`会话“${snapshot.header.id}”尾部空标记自动修复失败，未改动任何一方：${errorMessage(repairError)}`);
                }
              }
            }
          }
          if (tailIndex !== existing.events.length) {
            warnings.push(`会话“${snapshot.header.id}”的事件序号与远端更新无法对齐，已跳过本次写入。`);
            stats.sessionsSkipped++;
            continue;
          }
          const tail = snapshot.events.slice(tailIndex);
          const remaps = await this._importAttachmentsForEvents(
            sessionsRepo, tail, remote.attachments, attachmentCache, warnings, stats,
          );
          const rewrittenTail = rewriteDeliverySessionIds(
            rewriteAttachmentRefs(cloneJson(tail), remaps),
            existing.inheritedEventCount ?? 0,
            existing.header.id,
          );
          const appended = await this.adapter.appendSession(snapshot.header.id, rewrittenTail);
          const actualTail = Array.isArray(appended) && appended.length === rewrittenTail.length
            ? appended
            : rewrittenTail;
          const nextEvents = [...existing.events, ...actualTail];
          const nextDigest = eventsDigest(nextEvents);
          localById.set(snapshot.header.id, { ...existing, events: nextEvents, eventDigest: nextDigest });
          localDigests.add(nextDigest);
          lineageDigests.add(lineageEventsDigest(nextEvents));
          conversationDigests.add(conversationLineageDigest(nextEvents));
          stats.sessionsUpdated++;
          continue;
        } catch (error) {
          warnings.push(`无法把远端更新写入会话“${snapshot.header.id}”：${errorMessage(error)}`);
          stats.sessionsSkipped++;
          continue;
        }
      }

      // The original ID diverged on this PC, but an earlier branch copy of that
      // same original may simply be missing the new tail. Extend that copy
      // instead of creating another copy on every future continuation.
      const branchCopies = [...localById.values()]
        .filter((candidate) => candidate.header.id !== snapshot.header.id
          && candidate.header.parentSession === snapshot.header.id
          && lineagePrefixRawLength(candidate.events, snapshot.events) === candidate.events.length)
        .sort((left, right) => right.events.length - left.events.length);
      const extendCopy = branchCopies[0];
      if (extendCopy) {
        if (this._isSessionRunning(extendCopy.header.id)) {
          warnings.push(`会话“${extendCopy.header.id}”的分支副本正在本机运行当前回合，收到远端更新后需等该回合结束再写入。`);
          stats.sessionsWaiting++;
          continue;
        }
        try {
          this._setProgress(`写入分支副本更新 ${extendCopy.header.id.slice(0, 18)}…`);
          const tail = snapshot.events.slice(extendCopy.events.length);
          const remaps = await this._importAttachmentsForEvents(
            sessionsRepo, tail, remote.attachments, attachmentCache, warnings, stats,
          );
          const rewrittenTail = rewriteDeliverySessionIds(
            rewriteAttachmentRefs(cloneJson(tail), remaps),
            extendCopy.inheritedEventCount ?? 0,
            extendCopy.header.id,
          );
          const appended = await this.adapter.appendSession(extendCopy.header.id, rewrittenTail);
          const actualTail = Array.isArray(appended) && appended.length === rewrittenTail.length
            ? appended
            : rewrittenTail;
          const nextEvents = [...extendCopy.events, ...actualTail];
          const nextDigest = eventsDigest(nextEvents);
          localById.set(extendCopy.header.id, { ...extendCopy, events: nextEvents, eventDigest: nextDigest });
          localDigests.add(nextDigest);
          lineageDigests.add(lineageEventsDigest(nextEvents));
          conversationDigests.add(conversationLineageDigest(nextEvents));
          stats.sessionsUpdated++;
          continue;
        } catch (error) {
          warnings.push(`无法更新分支副本“${extendCopy.header.id}”：${errorMessage(error)}`);
          stats.sessionsSkipped++;
          continue;
        }
      }

      // A title/model/permission/preset change is recorded by DSH as a normal
      // log event. If the other PC continued the same conversation (or both
      // sides only have the same conversation), this is not a real fork: do
      // not manufacture another session just because local UI metadata made
      // the raw event arrays differ. Appending the tail here would break DSH's
      // contiguous seq invariant, so leave the original untouched and explain
      // why. A real conversation divergence still reaches the branch path below.
      if (existing
        && (isConversationLineagePrefix(existing.events, snapshot.events)
          || isConversationLineagePrefix(snapshot.events, existing.events))) {
        warnings.push(`会话“${snapshot.header.id}”在本机与远端只有标题或界面设置不同，对话正文一致或一方是另一方的延续；为避免生成重复副本，本次跳过该会话的更新。请只在一台 PC 上继续该会话，另一台把旧副本设为“停止同步”。`);
        stats.sessionsSkipped++;
        continue;
      }

      // No local copy, or true divergence: import the remote log as a local session.
      const isBranch = Boolean(existing);
      let targetId = snapshot.header.id;
      let branchFrom = null;
      if (isBranch) {
        targetId = this.adapter.newSessionId();
        branchFrom = snapshot.header.id;
      } else if (localById.has(targetId)) {
        targetId = this.adapter.newSessionId();
        branchFrom = snapshot.header.id;
      }
      let mappedPath;
      if (workspaceKey) {
        const mapping = this.state.workspaceMap[workspaceKey];
        if (!mapping) {
          warnings.push(`远端工作区“${workspaceKey}”没有本机目录，已跳过会话“${snapshot.header.id}”的导入。`);
          stats.sessionsSkipped++;
          continue;
        }
        mappedPath = mapping.path;
      } else if (snapshot.header.cwd) {
        mapping: {
          const ws = localWorkspaces.find((candidate) => normalizePath(candidate.path) === normalizePath(snapshot.header.cwd));
          if (ws) mappedPath = ws.path;
        }
      }
      try {
        this._setProgress(isBranch ? `保存分叉会话 ${targetId.slice(0, 18)}…` : `导入远程会话 ${targetId.slice(0, 18)}…`);
        const remaps = await this._importAttachmentsForEvents(
          sessionsRepo, snapshot.events, remote.attachments, attachmentCache, warnings, stats,
        );
        const rewrittenEvents = rewriteDeliverySessionIds(
          rewriteAttachmentRefs(cloneJson(snapshot.events), remaps),
          snapshot.inheritedEventCount ?? 0,
          targetId,
        );
        const nextHeader = {
          ...snapshot.header,
          ...(isBranch ? { parentSession: branchFrom } : {}),
          ...(mappedPath ? { cwd: mappedPath } : {}),
        };
        await this.adapter.importSession({
          id: targetId,
          header: nextHeader,
          events: rewrittenEvents,
          workspacePath: mappedPath,
          branchFrom,
          inheritedEventCount: snapshot.inheritedEventCount ?? 0,
        });
        const nextDigest = eventsDigest(rewrittenEvents);
        const nextSnapshot = {
          header: { ...nextHeader, id: targetId },
          inheritedEventCount: snapshot.inheritedEventCount ?? 0,
          events: rewrittenEvents,
          eventDigest: nextDigest,
          workspaceKey,
        };
        localById.set(targetId, nextSnapshot);
        localDigests.add(nextDigest);
        lineageDigests.add(lineageEventsDigest(rewrittenEvents));
        conversationDigests.add(conversationLineageDigest(rewrittenEvents));
        if (isBranch) {
          stats.sessionsBranched++;
          warnings.push(`会话“${snapshot.header.id}”在不同 PC 上出现分叉，已把远端版本另存为“${targetId}”（原副本保留）。`);
        } else {
          stats.sessionsImported++;
        }
      } catch (error) {
        warnings.push(`导入远程会话“${snapshot.header.id}”失败：${errorMessage(error)}`);
        stats.sessionsSkipped++;
      }
    }
  }

  async _importAttachmentsForEvents(sessionsRepo, events, remoteAttachments, cache, warnings, stats) {
    const refs = collectAttachmentRefs(events);
    const maps = { image: new Map(), file: new Map() };
    if (refs.length === 0) return maps;
    for (const { kind, ref } of refs) {
      const key = attachmentKey(kind, ref);
      if (cache.has(key)) {
        const cached = cache.get(key);
        if (cached && cached.attachmentId !== ref.attachmentId) maps[kind].set(ref.attachmentId, cached);
        continue;
      }
      const meta = remoteAttachments.get(key);
      if (!meta) throw new Error(`远程附件元数据缺失（${ref.attachmentId}）`);
      if (!/^[0-9a-f]{64}$/i.test(String(meta.sha256))) throw new Error(`远程附件索引无效（${ref.attachmentId}）`);
      const objectPath = path.join(sessionsRepo, 'attachments', 'objects', String(meta.sha256).toLowerCase());
      if (!fs.existsSync(objectPath)) throw new Error(`远程附件对象缺失（${ref.attachmentId}）`);
      const data = fs.readFileSync(objectPath);
      if (sha256Hex(data) !== String(meta.sha256).toLowerCase()) {
        throw new Error(`远程附件校验失败（${ref.attachmentId}）`);
      }
      const localRef = await this.adapter.saveAttachment(kind, ref, new Uint8Array(data));
      cache.set(key, localRef);
      if (localRef.attachmentId !== ref.attachmentId) maps[kind].set(ref.attachmentId, localRef);
      stats.attachmentsImported++;
    }
    return maps;
  }

  async _writeLocalExport(sessionsRepo, snapshots, workspaceRecords, warnings, stats) {
    const deviceDir = path.join(sessionsRepo, 'devices', this.state.machineId);
    const sessionsDir = path.join(deviceDir, 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const manifestPath = path.join(deviceDir, 'manifest.json');
    let previousManifest = null;
    if (fs.existsSync(manifestPath)) {
      try {
        previousManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      } catch {
        previousManifest = null;
      }
    }
    const tombstonedIds = new Set(Object.entries(this.state.tombstones || {})
      .filter(([, entry]) => entry?.state === 'deleted')
      .map(([sessionId]) => sessionId));
    const ignoredIds = new Set(Object.keys(this.state.ignoredSessions || {}));
    const exportSnapshots = snapshots.filter((snapshot) => hasConversationContent(snapshot.events));
    const emptyIds = new Set(snapshots
      .filter((snapshot) => !hasConversationContent(snapshot.events))
      .map((snapshot) => snapshot.header.id));
    const manifest = {
      schemaVersion: ENGINE_SCHEMA_VERSION,
      deviceId: this.state.machineId,
      machineName: this.state.machineName,
      updatedAt: toIso(),
      sessions: { ...(previousManifest?.sessions || {}) },
      // Keep metadata for preserved manifest entries (for example a session
      // that could not be read this round). Rebuilding this map from only the
      // freshly exported snapshots would leave those entries pointing at
      // snapshots whose attachments are no longer resolvable remotely.
      attachments: { ...(previousManifest?.attachments || {}) },
      workspaces: { ...(previousManifest?.workspaces || {}), ...workspaceRecords },
      tombstones: { ...(this.state.tombstones || {}) },
    };
    // Confirmed deletions (tombstones) disappear from the manifest and the
    // snapshot store. A missing session with no tombstone is treated as a
    // transient read failure and kept for now.
    for (const [sessionId, entry] of Object.entries(previousManifest?.sessions || {})) {
      if (!snapshots.some((snap) => snap.header.id === sessionId)
        && !tombstonedIds.has(sessionId)
        && !emptyIds.has(sessionId)) {
        manifest.sessions[sessionId] = entry;
      }
    }
    // Also remove old manifest entries for a blank DSH session shell. New
    // versions never export one, and a legacy manifest entry must disappear
    // instead of being preserved forever by the transient-read protection.
    for (const sessionId of new Set([...tombstonedIds, ...ignoredIds, ...emptyIds])) {
      delete manifest.sessions[sessionId];
      fs.rmSync(path.join(sessionsDir, encodeSessionFile(sessionId)), { force: true });
    }
    const objectDir = path.join(sessionsRepo, 'attachments', 'objects');
    fs.mkdirSync(objectDir, { recursive: true });
    for (const snapshot of exportSnapshots) {
      const id = snapshot.header.id;
      const file = encodeSessionFile(id);
      const envelope = {
        schemaVersion: ENGINE_SCHEMA_VERSION,
        sessionId: id,
        header: snapshot.header,
        inheritedEventCount: snapshot.inheritedEventCount ?? 0,
        events: snapshot.events,
        eventDigest: snapshot.eventDigest || eventsDigest(snapshot.events),
        workspaceKey: snapshot.workspaceKey ?? null,
        exportedBy: this.state.machineId,
        exportedAt: toIso(),
      };
      const target = path.join(sessionsDir, file);
      let previousText = null;
      try {
        previousText = fs.readFileSync(target, 'utf8');
      } catch {
        // new file
      }
      const newText = JSON.stringify(envelope);
      if (previousText !== newText) {
        fs.writeFileSync(target, newText, 'utf8');
        stats.sessionsExported++;
      }
      manifest.sessions[id] = {
        file: `sessions/${file}`,
        eventDigest: envelope.eventDigest,
        eventCount: snapshot.events.length,
        inheritedEventCount: envelope.inheritedEventCount,
        workspaceKey: snapshot.workspaceKey ?? null,
        updatedAt: toIso(latestEventTime(snapshot.events) || Date.now()),
      };
      for (const { kind, ref } of collectAttachmentRefs(snapshot.events)) {
        const key = attachmentKey(kind, ref);
        const hash = attachmentHash(ref);
        if (!hash) {
          throw new Error(`不支持的附件标识（${ref.attachmentId}）。`);
        }
        if (ref.bytes > this.config.maxAttachmentBytes) {
          throw new Error(`附件 ${ref.name || ref.attachmentId} 超过 ${Math.round(this.config.maxAttachmentBytes / 1048576)} MiB，无法通过 GitHub 普通 Git 仓库同步。`);
        }
        const objectPath = path.join(objectDir, hash);
        const already = fs.existsSync(objectPath);
        if (!already || fs.statSync(objectPath).size !== ref.bytes) {
          if (!already) stats.attachmentsUploaded++;
          const data = await this.adapter.readAttachment(kind, ref);
          const buffer = Buffer.from(data);
          if (sha256Hex(buffer) !== hash) {
            throw new Error(`本机附件校验失败（${ref.attachmentId}）。`);
          }
          fs.writeFileSync(objectPath, buffer);
        }
        manifest.attachments[key] = {
          kind,
          ref,
          sha256: hash,
          bytes: ref.bytes,
        };
      }
    }
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
  }

  // ---------------------------------------------------------------------------
  // Git helpers
  // ---------------------------------------------------------------------------

  async _ensureRepo(repoDir) {
    fs.mkdirSync(repoDir, { recursive: true });
    if (!fs.existsSync(path.join(repoDir, '.git'))) {
      await runGit(this.gitPath, ['init', '-b', 'main'], { cwd: repoDir, timeoutMs: 30000 });
    }
    const git = new GitClient(this.gitPath, repoDir);
    await git.run(['config', 'user.name', 'DSH PC Sync']);
    await git.run(['config', 'user.email', 'dsh-pc-sync@localhost']);
    await git.run(['config', 'core.autocrlf', 'false']);
    await git.run(['config', 'core.safecrlf', 'false']);
    await git.run(['config', 'core.quotepath', 'false']);
    await git.run(['config', 'core.longpaths', 'true']);
    await git.run(['config', 'core.hooksPath', this.emptyHooksDir]);
    await git.run(['config', 'commit.gpgsign', 'false']);
    await git.run(['config', 'tag.gpgsign', 'false']);
    await git.run(['config', 'advice.detachedHead', 'false']);
    await git.run(['config', 'http.postBuffer', '524288000']);
    if (process.platform === 'win32') {
      // Some Windows sandboxed contexts cannot use Schannel's credential
      // handle. OpenSSL is bundled with Git for Windows and works there.
      await git.run(['config', 'http.sslBackend', 'openssl']);
      const winSsh = 'C:\\Windows\\System32\\OpenSSH\\ssh.exe';
      if (fs.existsSync(winSsh)) {
        // GIT_SSH points at the system ssh.exe from lib/git.js. A repo-level
        // core.sshCommand would be run through Git for Windows' MSYS shell,
        // which is unavailable in some sandboxed hosts, so make sure stale
        // values do not override the direct executable.
        await git.run(['config', '--unset-all', 'core.sshCommand'], { allowExit: [0, 5] });
      }
    }
    return git;
  }

  async _setRemote(git) {
    const remoteList = (await git.text(['remote'])).split(/\r?\n/).map((item) => item.trim()).filter(Boolean);
    if (remoteList.includes('origin')) {
      await git.run(['remote', 'set-url', 'origin', this.state.remoteUrl]);
    } else {
      await git.run(['remote', 'add', 'origin', this.state.remoteUrl]);
    }
  }

  async _fetchBranch(git, remoteRef, trackingRef) {
    const ls = await git.run(['ls-remote', '--heads', 'origin', remoteRef], {
      timeoutMs: this.config.networkTimeoutMs,
    });
    const lines = ls.stdoutText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length === 0) return { exists: false, trackingRef };
    await git.run(['fetch', '--no-tags', 'origin', `+${remoteRef}:${trackingRef}`], {
      timeoutMs: this.config.networkTimeoutMs,
    });
    return { exists: true, trackingRef };
  }

  async _hasHead(git) {
    const result = await git.run(['rev-parse', '--verify', 'HEAD'], { allowExit: [0, 1, 128] });
    return result.code === 0;
  }

  async _isAncestor(git, ancestor, descendant) {
    const result = await git.run(['merge-base', '--is-ancestor', ancestor, descendant], { allowExit: [0, 1] });
    return result.code === 0;
  }

  async _recoverInterruptedMerge(git, gitDir, label, warnings) {
    const mergeHead = path.join(gitDir, 'MERGE_HEAD');
    if (!fs.existsSync(mergeHead)) return false;
    let abortNote = '';
    try {
      const abort = await git.run(['merge', '--abort'], { allowExit: [0, 1, 128] });
      if (abort.code !== 0) abortNote = `exit ${abort.code}`;
    } catch (error) {
      abortNote = errorMessage(error);
    }
    const unmerged = await this._unmergedPaths(git).catch((error) => [`无法检查：${errorMessage(error)}`]);
    if (fs.existsSync(mergeHead) || unmerged.length > 0) {
      throw new Error(`${label}存在上次中断的合并，自动回滚未完成${abortNote ? `（${abortNote}）` : ''}。为保护数据，本次不继续写入；请保留现场并检查该缓存的 Git 合并状态。`);
    }
    warnings.push(`${label}检测到上次中断的合并，已自动回滚到合并前状态，本次将重新同步。`);
    return true;
  }

  async _merge(git, remoteRef, message, allowConflict) {
    const base = await git.run(['merge-base', 'HEAD', remoteRef], { allowExit: [0, 1] });
    const args = ['merge', '--no-edit', '--no-ff', '-m', message];
    if (base.code !== 0) args.push('--allow-unrelated-histories');
    args.push(remoteRef);
    const merge = await git.run(args, { allowExit: [0, 1] });
    if (merge.code === 0) return;
    const unmerged = await this._unmergedPaths(git);
    await git.run(['merge', '--abort'], { allowExit: [0, 1, 128] });
    if (!allowConflict || unmerged.length === 0) {
      throw new Error(`合并同步仓库失败：${(merge.stderrText || merge.stdoutText).trim().slice(-800)}`);
    }
    throw new Error('同步仓库出现冲突，已取消本次合并。');
  }

  async _unmergedPaths(git) {
    const result = await git.run(['diff', '--name-only', '--diff-filter=U', '--no-textconv', '-z'], { allowExit: [0, 1] });
    return splitNul(result.stdoutText);
  }

  async _gitCommit(git, message, { allowEmpty = false } = {}) {
    const dirty = await git.run(['diff', '--cached', '--quiet', '--no-textconv'], { allowExit: [0, 1] });
    if (dirty.code === 0) {
      if (!allowEmpty) return false;
      await git.run(['commit', '--allow-empty', '-m', message]);
      return true;
    }
    await git.run(['commit', '-m', message]);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Workspace (shadow Git repository whose worktree is the real local folder)
  // ---------------------------------------------------------------------------

  async _syncWorkspace(mapping, workspace) {
    const warnings = [];
    const conflicts = [];
    let commits = 0;
    let merges = 0;
    const repoDir = path.join(this.reposDir, 'workspaces', mapping.key);
    const setupGit = await this._ensureRepo(repoDir);
    await setupGit.run(['config', 'core.worktree', mapping.path]);
    await setupGit.run(['config', 'core.bare', 'false']);
    const excludeFile = path.join(repoDir, '.git', 'info', 'exclude');
    fs.mkdirSync(path.dirname(excludeFile), { recursive: true });
    fs.writeFileSync(excludeFile, `${DEFAULT_EXCLUDES}\n`, 'utf8');
    // The Git directory lives inside the workspace (under the excluded
    // `.dsh-pc-sync/`). Running Git with its cwd inside that excluded directory
    // makes status/ls-files/pathspec commands scope to the ignored subfolder.
    // Pin GIT_DIR + GIT_WORK_TREE and run from the worktree root instead.
    const git = new GitClient(this.gitPath, mapping.path, {
      env: {
        GIT_DIR: path.join(repoDir, '.git'),
        GIT_WORK_TREE: mapping.path,
      },
    });
    await this._recoverInterruptedMerge(git, path.join(repoDir, '.git'), `工作区“${mapping.title || mapping.key}”`, warnings);
    await this._setRemote(git);

    const branch = `${WORKSPACE_BRANCH_PREFIX}${mapping.key}`;
    const remoteRef = `refs/heads/${branch}`;
    const trackingRef = `refs/remotes/origin/${branch}`;
    const fetched = await this._fetchBranch(git, remoteRef, trackingRef);

    let hasHead = await this._hasHead(git);
    if (!hasHead) {
      const initial = await this._stageAndCommit(git, mapping.path, {
        message: 'Initialize local workspace snapshot',
        allowEmpty: true,
        warnings,
      });
      hasHead = true;
      if (initial) commits++;
    }
    if (fetched.exists) {
      // Commit local work before merging so Git can perform a real three-way
      // merge. Merging over uncommitted changes would refuse to run and lose
      // the opportunity to preserve both sides as a conflict copy.
      const localBeforeMerge = await this._stageAndCommit(git, mapping.path, {
        message: `Sync workspace from ${this.state.machineName}`,
        allowEmpty: false,
        warnings,
      });
      if (localBeforeMerge) commits++;
      const isAncestor = await this._isAncestor(git, fetched.trackingRef, 'HEAD');
      if (!isAncestor) {
        const base = await git.run(['merge-base', 'HEAD', fetched.trackingRef], { allowExit: [0, 1] });
        const args = ['merge', '--no-edit', '--no-ff', '-m', 'Merge remote workspace changes'];
        if (base.code !== 0) args.push('--allow-unrelated-histories');
        args.push(fetched.trackingRef);
        const merge = await git.run(args, { allowExit: [0, 1] });
        if (merge.code === 0) {
          merges++;
        } else {
          const unmerged = await this._unmergedPaths(git);
          if (unmerged.length === 0) {
            await git.run(['merge', '--abort'], { allowExit: [0, 1, 128] });
            throw new Error(`合并工作区失败：${(merge.stderrText || merge.stdoutText).trim().slice(-700)}`);
          }
          const resolved = await this._resolveWorkspaceConflicts(git, mapping.path, unmerged);
          conflicts.push(...resolved.conflicts);
          warnings.push(...resolved.warnings);
          await git.run(['add', '-A']);
          const left = await this._unmergedPaths(git);
          if (left.length > 0) {
            await git.run(['merge', '--abort'], { allowExit: [0, 1, 128] });
            throw new Error(`仍有未解决的同步冲突：${left.slice(0, 5).join(', ')}`);
          }
          await git.run(['commit', '-m', 'Merge remote workspace changes (conflicts preserved)']);
          merges++;
          commits++;
        }
      }
    }
    const staged = await this._stageAndCommit(git, mapping.path, {
      message: `Sync workspace from ${this.state.machineName}`,
      allowEmpty: false,
      warnings,
    });
    if (staged) commits++;
    if (conflicts.length > 0) {
      // Conflict copies are part of the local commit just made; do not warn twice.
    }

    await git.run(['push', 'origin', `HEAD:${branch}`], { timeoutMs: this.config.networkTimeoutMs });
    const files = await git.text(['ls-files', '--cached', '-z']);
    return { warnings, conflicts, commits, merges, fileCount: splitNul(files).length };
  }

  async _stageAndCommit(git, worktree, { message, allowEmpty, warnings }) {
    // A hard-killed Host can leave a previous git merge half-finished. Never
    // stage unresolved paths as if they were ordinary content; conflict
    // markers must not be committed into the workspace or pushed remotely.
    const unmerged = await this._unmergedPaths(git);
    if (unmerged.length > 0) {
      throw new Error(`同步缓存存在未解决的合并冲突（${unmerged.slice(0, 3).join('、')}），已停止暂存；请先处理上次中断的合并状态。`);
    }
    await git.run(['add', '-A']);
    const stagedText = await git.text(['diff', '--cached', '--name-only', '--diff-filter=ACM', '--no-textconv', '-z']);
    const stagedPaths = splitNul(stagedText);
    const oversized = [];
    for (const rel of stagedPaths) {
      const full = path.resolve(worktree, ...rel.split('/'));
      if (!isPathInside(worktree, full)) continue;
      let stat;
      try {
        stat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isFile() && stat.size > this.config.maxFileBytes) oversized.push({ rel, size: stat.size });
    }
    if (oversized.length > 0) {
      const hasHead = await this._hasHead(git);
      const trackedSet = new Set();
      if (hasHead) {
        const tracked = await git.text(['ls-tree', '-r', '-z', '--name-only', 'HEAD']);
        for (const item of splitNul(tracked)) trackedSet.add(item);
      }
      const existing = oversized.filter((item) => trackedSet.has(item.rel)).map((item) => item.rel);
      const fresh = oversized.filter((item) => !trackedSet.has(item.rel)).map((item) => item.rel);
      if (existing.length > 0) {
        await git.run(['reset', '-q', 'HEAD', '--', ...existing]);
      }
      if (fresh.length > 0) {
        await git.run(['rm', '--cached', '-q', '--', ...fresh], { allowExit: [0, 1, 128] });
      }
      for (const item of oversized) {
        warnings.push(`工作区文件超过 ${Math.round(this.config.maxFileBytes / 1048576)} MiB，已跳过同步：${item.rel}（${(item.size / 1048576).toFixed(1)} MiB）`);
      }
    }
    const dirty = await git.run(['diff', '--cached', '--quiet', '--no-textconv'], { allowExit: [0, 1] });
    if (dirty.code === 0) {
      if (!allowEmpty) return false;
      await git.run(['commit', '--allow-empty', '-m', message]);
      return true;
    }
    await git.run(['commit', '-m', message]);
    return true;
  }

  async _resolveWorkspaceConflicts(git, worktree, paths) {
    const conflicts = [];
    const warnings = [];
    for (const rel of paths) {
      const full = path.resolve(worktree, ...rel.split('/'));
      if (!isPathInside(worktree, full)) throw new Error(`冲突路径越出工作区：${rel}`);
      const ours = await git.run(['show', `:2:${rel}`], { allowExit: [0, 128, 1], maxBuffer: this.config.maxFileBytes + 1024 * 1024 });
      const theirs = await git.run(['show', `:3:${rel}`], { allowExit: [0, 128, 1], maxBuffer: this.config.maxFileBytes + 1024 * 1024 });
      const hasOurs = ours.code === 0;
      const hasTheirs = theirs.code === 0;
      if (hasOurs && hasTheirs) {
        const hash = sha256Hex(theirs.stdout).slice(0, 8);
        const copyRel = `${rel}.conflict-${hash}`;
        const copyFull = path.resolve(worktree, ...copyRel.split('/'));
        if (!isPathInside(worktree, copyFull)) throw new Error(`冲突副本路径越出工作区：${copyRel}`);
        fs.mkdirSync(path.dirname(copyFull), { recursive: true });
        fs.writeFileSync(copyFull, theirs.stdout);
        await git.run(['checkout', '--ours', '--', rel]);
        await git.run(['add', '--', rel, copyRel]);
        conflicts.push({
          path: rel,
          copyPath: copyRel,
          kind: 'both-modified',
          at: toIso(),
          message: '两台 PC 都修改了这个文件；本地版本保留在原路径，远端版本另存为冲突副本。',
        });
      } else if (hasOurs) {
        await git.run(['checkout', '--ours', '--', rel]);
        await git.run(['add', '--', rel]);
        conflicts.push({
          path: rel,
          copyPath: null,
          kind: 'remote-deleted-local-modified',
          at: toIso(),
          message: '远端删除了这个文件，但本地有修改；已保留本地版本。',
        });
      } else if (hasTheirs) {
        const hash = sha256Hex(theirs.stdout).slice(0, 8);
        const copyRel = `${rel}.conflict-${hash}`;
        const copyFull = path.resolve(worktree, ...copyRel.split('/'));
        if (!isPathInside(worktree, copyFull)) throw new Error(`冲突副本路径越出工作区：${copyRel}`);
        fs.mkdirSync(path.dirname(copyFull), { recursive: true });
        fs.writeFileSync(copyFull, theirs.stdout);
        await git.run(['update-index', '--force-remove', '--', rel]);
        // Git leaves their version in the worktree for this conflict shape.
        // The chosen resolution is "local deletion wins at the original path",
        // so remove that file before the next `git add -A`.
        fs.rmSync(full, { force: true });
        await git.run(['add', '--', copyRel]);
        conflicts.push({
          path: rel,
          copyPath: copyRel,
          kind: 'local-deleted-remote-modified',
          at: toIso(),
          message: '本地删除了这个文件，但远端有修改；原路径保持删除，远端版本另存为冲突副本。',
        });
      } else {
        await git.run(['update-index', '--force-remove', '--', rel]);
        warnings.push(`冲突文件“${rel}”在两个版本中都不存在，已按删除处理。`);
      }
    }
    return { conflicts, warnings };
  }

  // ---------------------------------------------------------------------------
  // Streaming large-session sync
  // ---------------------------------------------------------------------------

  _streamSessionBase(sessionId) {
    return encodeSessionFile(sessionId).replace(/\.json$/, '');
  }

  _loadStreamingManifest(sessionsRepo) {
    const deviceDir = path.join(sessionsRepo, 'devices', this.state.machineId);
    const sessionsDir = path.join(deviceDir, 'sessions');
    fs.mkdirSync(sessionsDir, { recursive: true });
    const manifestPath = path.join(deviceDir, 'manifest.json');
    let previous = null;
    try {
      if (fs.existsSync(manifestPath)) previous = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch {
      previous = null;
    }
    const manifest = {
      schemaVersion: ENGINE_SCHEMA_VERSION,
      deviceId: this.state.machineId,
      machineName: this.state.machineName,
      updatedAt: toIso(),
      sessions: { ...(previous?.sessions || {}) },
      attachments: { ...(previous?.attachments || {}) },
      workspaces: { ...(previous?.workspaces || {}) },
      tombstones: { ...(this.state.tombstones || {}) },
    };
    return { deviceDir, sessionsDir, manifestPath, manifest };
  }

  _snapshotFilesPresent(deviceDir, entry) {
    if (!entry || entry.snapshotVersion !== 2 || !entry.file || !Array.isArray(entry.shards)) return false;
    const metaPath = path.resolve(deviceDir, entry.file);
    if (!isPathInside(deviceDir, metaPath) || !fs.existsSync(metaPath)) return false;
    const directory = path.dirname(metaPath);
    for (const shard of entry.shards) {
      const file = path.resolve(directory, String(shard?.file || ''));
      if (!isPathInside(directory, file) || !fs.existsSync(file)) return false;
    }
    return true;
  }

  async _streamScanOne(worker, info, pathMappings) {
    const raw = await worker.request('scan-local', {
      file: info.file,
      pathMappings,
    });
    if (!raw || !raw.header || typeof raw.header.id !== 'string') {
      throw new Error('会话扫描结果缺少有效头部');
    }
    const summary = {
      ...raw,
      id: raw.header.id,
      file: info.file,
      workspaceKey: await this._workspaceKeyForCwd(raw.header.cwd),
    };
    return summary;
  }

  async _uploadSessionAttachments(sessionsRepo, refs, manifest, stats) {
    const objectDir = path.join(sessionsRepo, 'attachments', 'objects');
    fs.mkdirSync(objectDir, { recursive: true });
    for (const { kind, ref } of refs || []) {
      if (!ref?.attachmentId) continue;
      const key = attachmentKey(kind, ref);
      const hash = attachmentHash(ref);
      if (!hash) throw new Error(`不支持的附件标识（${ref.attachmentId}）。`);
      if (ref.bytes > this.config.maxAttachmentBytes) {
        throw new Error(`附件 ${ref.name || ref.attachmentId} 超过 ${Math.round(this.config.maxAttachmentBytes / 1048576)} MiB，无法通过 GitHub 普通 Git 仓库同步。`);
      }
      const objectPath = path.join(objectDir, hash);
      const already = fs.existsSync(objectPath);
      if (!already || fs.statSync(objectPath).size !== ref.bytes) {
        if (!already) stats.attachmentsUploaded++;
        const data = await this.adapter.readAttachment(kind, ref);
        const buffer = Buffer.from(data);
        if (sha256Hex(buffer) !== hash) throw new Error(`本机附件校验失败（${ref.attachmentId}）。`);
        fs.writeFileSync(objectPath, buffer);
      }
      manifest.attachments[key] = { kind, ref, sha256: hash, bytes: ref.bytes };
    }
  }

  _replaceSnapshotDirectory(stagingDir, finalDir) {
    let backup = '';
    if (fs.existsSync(finalDir)) {
      backup = `${finalDir}.old-${process.pid}-${Date.now()}`;
      fs.renameSync(finalDir, backup);
    }
    try {
      fs.renameSync(stagingDir, finalDir);
    } catch (error) {
      if (backup && !fs.existsSync(finalDir) && fs.existsSync(backup)) {
        try { fs.renameSync(backup, finalDir); } catch { /* keep backup */ }
      }
      throw error;
    }
    if (backup) {
      try { fs.rmSync(backup, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }

  async _streamExportOne(worker, sessionsRepo, deviceDir, manifest, summary, pathMappings, stats) {
    const sessionsDir = path.join(deviceDir, 'sessions');
    const base = this._streamSessionBase(summary.id);
    const finalDir = path.join(sessionsDir, `${base}.v2`);
    const stagingDir = path.join(sessionsDir, `.staging-${base}-${process.pid}-${Date.now()}`);
    let meta;
    try {
      meta = await worker.request('export-local', {
        file: summary.file,
        directory: stagingDir,
        pathMappings,
        workspaceKey: summary.workspaceKey ?? null,
        exportedBy: this.state.machineId,
        exportedAt: toIso(),
        inheritedEventCount: summary.inheritedEventCount,
        maxShardBytes: this.config.sessionSnapshotShardBytes,
      });
      if (meta.eventDigest !== summary.eventDigest || meta.eventCount !== summary.eventCount
        || meta.header?.id !== summary.id) {
        throw new Error('导出结果与扫描摘要不一致，会话可能在读取期间被更新');
      }
      await this._uploadSessionAttachments(sessionsRepo, summary.attachmentRefs, manifest, stats);
      this._replaceSnapshotDirectory(stagingDir, finalDir);
      fs.rmSync(path.join(sessionsDir, `${base}.json`), { force: true });
    } catch (error) {
      try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch { /* best effort */ }
      throw error;
    }
    const entry = {
      file: `sessions/${base}.v2/meta.json`,
      snapshotVersion: 2,
      eventDigest: meta.eventDigest,
      lineageDigest: meta.lineageDigest,
      conversationDigest: meta.conversationDigest,
      eventCount: meta.eventCount,
      inheritedEventCount: meta.inheritedEventCount,
      workspaceKey: meta.workspaceKey ?? null,
      updatedAt: toIso(meta.latestEventTime || Date.now()),
      header: meta.header,
      shards: meta.shards.map((shard) => ({
        file: shard.file,
        bytes: shard.bytes,
        sha256: shard.sha256,
      })),
    };
    manifest.sessions[summary.id] = entry;
    stats.sessionsExported++;
    return entry;
  }

  async _streamScanAndExportAll(worker, sessionsRepo, deviceDir, manifest, warnings, stats, pathMappings, options = {}) {
    const skipSessionIds = new Set(Object.keys(this.state.ignoredSessions || {}));
    for (const [sessionId, entry] of Object.entries(this.state.tombstones || {})) {
      if (entry?.state === 'deleted') skipSessionIds.add(sessionId);
    }
    const infos = await this.adapter.listSessionStreamInfo({ skipSessionIds: [...skipSessionIds] });
    if (typeof this.adapter.takeReadErrors === 'function') {
      for (const message of this.adapter.takeReadErrors()) warnings.push(`无法读取本机会话：${message}`);
    }
    const summaries = new Map();
    const emptyIds = new Set();
    const scannedIds = new Set();
    const onlyIds = options.onlyIds || null;
    for (const info of infos) {
      if (onlyIds && !onlyIds.has(info.sessionId)) continue;
      try {
        const summary = await this._streamScanOne(worker, info, pathMappings);
        scannedIds.add(summary.id);
        if (!summary.hasConversationContent) {
          emptyIds.add(summary.id);
          continue;
        }
        summaries.set(summary.id, summary);
        const previous = manifest.sessions[summary.id];
        const same = Boolean(previous)
          && previous.snapshotVersion === 2
          && previous.eventDigest === summary.eventDigest
          && previous.eventCount === summary.eventCount
          && previous.inheritedEventCount === summary.inheritedEventCount
          && (previous.workspaceKey ?? null) === (summary.workspaceKey ?? null)
          && canonicalJson(previous.header) === canonicalJson(summary.header)
          && this._snapshotFilesPresent(deviceDir, previous);
        if (!same) {
          await this._streamExportOne(worker, sessionsRepo, deviceDir, manifest, summary, pathMappings, stats);
        }
      } catch (error) {
        warnings.push(`无法读取或导出本机会话“${info.sessionId}”：${errorMessage(error)}`);
      }
    }
    return { summaries, emptyIds, scannedIds };
  }

  async _streamRescanTarget(worker, targetId, pathMappings) {
    const info = await this.adapter.getSessionStreamInfo(targetId);
    if (!info) throw new Error('导入或追加后找不到会话文件');
    return await this._streamScanOne(worker, info, pathMappings);
  }

  async _importAttachmentRefs(sessionsRepo, refs, remoteAttachments, cache, warnings, stats) {
    const maps = { image: new Map(), file: new Map() };
    for (const { kind, ref } of refs || []) {
      const key = attachmentKey(kind, ref);
      if (cache.has(key)) {
        const cached = cache.get(key);
        if (cached && cached.attachmentId !== ref.attachmentId) maps[kind].set(ref.attachmentId, cached);
        continue;
      }
      const meta = remoteAttachments.get(key);
      if (!meta) throw new Error(`远程附件元数据缺失（${ref.attachmentId}）`);
      if (!/^[0-9a-f]{64}$/i.test(String(meta.sha256))) throw new Error(`远程附件索引无效（${ref.attachmentId}）`);
      const objectPath = path.join(sessionsRepo, 'attachments', 'objects', String(meta.sha256).toLowerCase());
      if (!fs.existsSync(objectPath)) throw new Error(`远程附件对象缺失（${ref.attachmentId}）`);
      const data = fs.readFileSync(objectPath);
      if (sha256Hex(data) !== String(meta.sha256).toLowerCase()) {
        throw new Error(`远程附件校验失败（${ref.attachmentId}）`);
      }
      const localRef = await this.adapter.saveAttachment(kind, ref, new Uint8Array(data));
      cache.set(key, localRef);
      if (localRef.attachmentId !== ref.attachmentId) maps[kind].set(ref.attachmentId, localRef);
      stats.attachmentsImported++;
    }
    return maps;
  }

  _hasAttachmentRemaps(maps) {
    return Boolean(maps && ((maps.image?.size || 0) > 0 || (maps.file?.size || 0) > 0));
  }

  _attachmentRemapPayload(maps) {
    return {
      image: Object.fromEntries(maps?.image || []),
      file: Object.fromEntries(maps?.file || []),
    };
  }

  async *_readPlanBatches(outputFile, remaps) {
    const input = fs.createReadStream(outputFile, { encoding: 'utf8' });
    const lines = readline.createInterface({ input, crlfDelay: Infinity });
    const rewrite = this._hasAttachmentRemaps(remaps);
    let batch = [];
    let bytes = 0;
    try {
      for await (const rawLine of lines) {
        const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
        if (!line.trim()) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch (error) {
          throw new Error(`计划事件文件无法解析：${errorMessage(error)}`);
        }
        batch.push(event);
        bytes += Buffer.byteLength(line, 'utf8') + 1;
        if (batch.length >= 512 || bytes >= 8 * 1024 * 1024) {
          yield rewrite ? rewriteAttachmentRefs(batch, remaps) : batch;
          batch = [];
          bytes = 0;
        }
      }
      if (batch.length > 0) yield rewrite ? rewriteAttachmentRefs(batch, remaps) : batch;
    } finally {
      lines.close();
      input.destroy();
    }
  }

  async _streamImportRemote(worker, sessionsRepo, remote, localSummaries, localWorkspaces, pathMappings, warnings, stats) {
    const changedIds = new Set();
    const localDigests = new Set([...localSummaries.values()].map((snap) => snap.eventDigest));
    const lineageDigests = new Set([...localSummaries.values()].map((snap) => snap.lineageDigest));
    const conversationDigests = new Set([...localSummaries.values()].map((snap) => snap.conversationDigest));
    const addDigests = (summary) => {
      if (summary.eventDigest) localDigests.add(summary.eventDigest);
      if (summary.lineageDigest) lineageDigests.add(summary.lineageDigest);
      if (summary.conversationDigest) conversationDigests.add(summary.conversationDigest);
    };
    const attachmentCache = new Map();
    const stagingDir = path.join(this.dataDir, 'session-staging');
    fs.mkdirSync(stagingDir, { recursive: true });

    for (const item of [...remote.sessions]) {
      // Our own device manifest is a write-only export of this PC's state;
      // importing it back can only create churn (and its files are already
      // being replaced by the current scan).
      if (item.deviceId === this.state.machineId) continue;
      if (this.state.ignoredSessions?.[item.sessionId]) continue;
      if (tombstoneDeleted(this.state.tombstones, item.header)) continue;
      const entry = item.entry || {};
      if ((item.eventDigest && localDigests.has(item.eventDigest))
        || (entry.lineageDigest && lineageDigests.has(entry.lineageDigest))
        || (entry.conversationDigest && conversationDigests.has(entry.conversationDigest))) continue;
      const descriptor = {
        format: item.snapshotVersion === 2 ? 'v2' : 'v1',
        file: item.file,
        ...(item.eventDigest ? { expectedEventDigest: item.eventDigest } : {}),
      };
      const outputFile = path.join(stagingDir, `plan-${this.state.machineId}-${Date.now()}-${randomUUID()}.ndjson`);
      try {
        const summary = await worker.request('summarize-remote', {
          snapshot: descriptor,
          pathMappings,
        });
        if (!summary.storedDigestMatchesMeta || !summary.storedDigestMatchesExpected) {
          warnings.push(`远程会话 ${item.sessionId} 的校验和不匹配，已跳过。`);
          stats.sessionsSkipped++;
          continue;
        }
        if (this.state.ignoredSessions?.[item.sessionId]) continue;
        if (tombstoneDeleted(this.state.tombstones, summary.header)) continue;
        if (!summary.hasConversationContent) continue;
        if (summary.hasUnfinishedTurn) {
          warnings.push(`远端会话“${item.sessionId}”的快照尚未结束当前回合（可能来自运行中的备份或中断的上传），本次跳过，等完整快照后再同步。`);
          stats.sessionsWaiting++;
          continue;
        }
        if (localDigests.has(summary.eventDigest)
          || lineageDigests.has(summary.lineageDigest)
          || conversationDigests.has(summary.conversationDigest)) continue;

        const existing = localSummaries.get(item.sessionId) || null;
        const branchCopies = [...localSummaries.values()]
          .filter((candidate) => candidate.id !== item.sessionId
            && candidate.header?.parentSession === item.sessionId)
          .map((candidate) => ({
            id: candidate.id,
            file: candidate.file,
            eventCount: candidate.eventCount,
            inheritedEventCount: candidate.inheritedEventCount,
            parentSession: candidate.header?.parentSession,
          }));
        const plan = await worker.request('plan-remote', {
          remote: descriptor,
          pathMappings,
          local: existing ? {
            id: existing.id,
            file: existing.file,
            eventCount: existing.eventCount,
            inheritedEventCount: existing.inheritedEventCount,
          } : null,
          branchCopies,
          newBranchTargetId: existing ? this.adapter.newSessionId() : undefined,
          outputFile,
        });
        if (plan.action === 'skip-contained') continue;
        if (plan.action === 'skip-ui-differs') {
          warnings.push(plan.warning);
          stats.sessionsSkipped++;
          continue;
        }
        if (plan.action === 'append-blocked') {
          warnings.push(`会话“${item.sessionId}”无法追加：${plan.reason}`);
          stats.sessionsSkipped++;
          continue;
        }
        if (plan.action === 'none') {
          if (plan.reason) warnings.push(`会话“${item.sessionId}”：${plan.reason}`);
          continue;
        }
        if (plan.action === 'append') {
          if (this.adapter.isSessionRunning?.(plan.targetId)) {
            warnings.push(`会话“${plan.targetId}”正在本机运行当前回合，收到远端更新后需等该回合结束再写入本机副本。`);
            stats.sessionsWaiting++;
            continue;
          }
          const live = typeof this.adapter.isSessionLive === 'function' && this.adapter.isSessionLive(plan.targetId);
          if (live && plan.trimTrailingBareEndSeeds > 0) {
            warnings.push(`会话“${plan.targetId}”尾部有 ${plan.trimTrailingBareEndSeeds} 个本地空结束标记，且会话当前已加载；为避免改动在线日志，本次跳过，关闭该会话后再同步。`);
            stats.sessionsSkipped++;
            continue;
          }
          const maps = await this._importAttachmentRefs(
            sessionsRepo, plan.attachmentRefs, remote.attachments, attachmentCache, warnings, stats,
          );
          if (live) {
            this._setProgress(`写入会话更新 ${plan.targetId.slice(0, 18)}…`);
            await this.adapter.appendSessionStream(plan.targetId, this._readPlanBatches(plan.outputFile, maps));
          } else {
            this._setProgress(`原生追加会话 ${plan.targetId.slice(0, 18)}…`);
            await worker.request('append-native', {
              targetFile: plan.targetFile,
              eventsFile: plan.outputFile,
              expectedEventCount: plan.tailIndex,
              expectedInheritedEventCount: plan.targetInheritedEventCount,
              expectedStat: plan.targetStat ? { size: plan.targetStat.size, mtimeMs: plan.targetStat.mtimeMs } : undefined,
              attachmentRemaps: this._attachmentRemapPayload(maps),
              trimTrailingBareEndSeeds: plan.trimTrailingBareEndSeeds || 0,
            });
            if (typeof this.adapter.notifySessionAddedInDsh === 'function') {
              await this.adapter.notifySessionAddedInDsh(plan.targetId);
            }
            if (plan.trimTrailingBareEndSeeds > 0) {
              warnings.push(`会话“${plan.targetId}”尾部有 ${plan.trimTrailingBareEndSeeds} 个本地空结束标记，导致事件序号与远端更新错位；已原子重建本地日志并追加远端更新。`);
            }
          }
          stats.sessionsUpdated++;
          changedIds.add(plan.targetId);
          try {
            const refreshed = await this._streamRescanTarget(worker, plan.targetId, pathMappings);
            localSummaries.set(plan.targetId, refreshed);
            addDigests(refreshed);
          } catch (refreshError) {
            warnings.push(`更新后无法重新读取会话“${plan.targetId}”：${errorMessage(refreshError)}`);
          }
          continue;
        }
        if (plan.action === 'import') {
          let mappedPath;
          if (item.workspaceKey) {
            const mapping = this.state.workspaceMap[item.workspaceKey];
            if (!mapping) {
              warnings.push(`远端工作区“${item.workspaceKey}”没有本机目录，已跳过会话“${item.sessionId}”的导入。`);
              stats.sessionsSkipped++;
              continue;
            }
            mappedPath = mapping.path;
          } else if (plan.header?.cwd) {
            const ws = localWorkspaces.find((candidate) => normalizePath(candidate.path) === normalizePath(plan.header.cwd));
            if (ws) mappedPath = ws.path;
          }
          const header = {
            ...plan.header,
            id: plan.targetId,
            ...(plan.isBranch ? { parentSession: plan.branchFrom } : {}),
            ...(mappedPath ? { cwd: mappedPath } : {}),
          };
          const maps = await this._importAttachmentRefs(
            sessionsRepo, plan.attachmentRefs, remote.attachments, attachmentCache, warnings, stats,
          );
          this._setProgress(plan.isBranch ? `保存分叉会话 ${plan.targetId.slice(0, 18)}…` : `导入远程会话 ${plan.targetId.slice(0, 18)}…`);
          await this.adapter.importSessionStream({
            id: plan.targetId,
            header,
            inheritedEventCount: plan.inheritedEventCount,
            batches: this._readPlanBatches(plan.outputFile, maps),
            workspacePath: mappedPath,
            branchFrom: plan.branchFrom,
          });
          if (plan.isBranch) {
            stats.sessionsBranched++;
            warnings.push(`会话“${item.sessionId}”在不同 PC 上出现分叉，已把远端版本另存为“${plan.targetId}”（原副本保留）。`);
          } else {
            stats.sessionsImported++;
          }
          changedIds.add(plan.targetId);
          try {
            const refreshed = await this._streamRescanTarget(worker, plan.targetId, pathMappings);
            localSummaries.set(plan.targetId, refreshed);
            addDigests(refreshed);
          } catch (refreshError) {
            warnings.push(`导入后无法重新读取会话“${plan.targetId}”：${errorMessage(refreshError)}`);
          }
        }
      } catch (error) {
        warnings.push(`导入远程会话“${item.sessionId}”失败：${errorMessage(error)}`);
        stats.sessionsSkipped++;
      } finally {
        try { fs.rmSync(outputFile, { force: true }); } catch { /* best effort */ }
      }
    }
    return { changedIds };
  }

  _removeSnapshotFiles(deviceDir, sessionId) {
    const sessionsDir = path.join(deviceDir, 'sessions');
    const base = this._streamSessionBase(sessionId);
    fs.rmSync(path.join(sessionsDir, `${base}.json`), { force: true });
    fs.rmSync(path.join(sessionsDir, `${base}.v2`), { recursive: true, force: true });
  }

  _finalizeStreamingManifest(deviceDir, manifest, emptyIds) {
    const removeIds = new Set([...(emptyIds || [])]);
    for (const sessionId of Object.keys(this.state.ignoredSessions || {})) removeIds.add(sessionId);
    for (const [sessionId, entry] of Object.entries(this.state.tombstones || {})) {
      if (entry?.state === 'deleted') removeIds.add(sessionId);
    }
    for (const sessionId of removeIds) {
      delete manifest.sessions[sessionId];
      this._removeSnapshotFiles(deviceDir, sessionId);
    }
    const sessionsDir = path.join(deviceDir, 'sessions');
    try {
      for (const entry of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith('.staging-')) {
          fs.rmSync(path.join(sessionsDir, entry.name), { recursive: true, force: true });
        }
      }
    } catch {
      // Best-effort cleanup of crashed export staging directories.
    }
    manifest.tombstones = { ...(this.state.tombstones || {}) };
    manifest.updatedAt = toIso();
  }

  async _runSyncStreaming(reason) {
    const startedMs = Date.now();
    const startedAt = toIso(startedMs);
    if (!this.state.remoteUrl) throw new Error('尚未配置同步仓库。');
    if (!this.gitPath) await this.resolveGit();
    if (!this.gitPath) {
      throw new Error('未找到 Git。请安装 Git for Windows，或在同步设置里填写 Git 可执行文件路径。');
    }
    const sessionsActive = this.adapter.isAnySessionRunning();
    const warnings = [];
    const stats = emptyStats();
    if (sessionsActive) {
      warnings.push('有会话正在运行：本次仅备份本机会话与附件，不拉取远端会话，也不会应用工作区文件变化。对话结束后会自动完成同步。');
    }
    this.state.lastSync = {
      ok: null,
      partial: sessionsActive,
      reason,
      startedAt,
      finishedAt: null,
      error: null,
      warnings: [],
      stats,
    };
    this.saveState();
    const worker = this._newSessionWorker();
    const stagingRoot = path.join(this.dataDir, 'session-staging');
    try {
      fs.mkdirSync(stagingRoot, { recursive: true });
      this._setProgress('准备 Git 仓库缓存…');
      await this.resolveReposDir();
      this._setProgress('连接私有同步仓库…');
      const sessionsRepo = await this._prepareSessionsRepo(warnings);
      this._setProgress('读取远程会话与附件索引…');
      const remote = this._readRemoteState(sessionsRepo, {
        tombstones: this.state.tombstones,
        ignoredSessionIds: Object.keys(this.state.ignoredSessions || {}),
      });
      warnings.push(...remote.warnings);
      this.state.tombstones = mergeTombstones(this.state.tombstones, remote.tombstones);
      this.saveState();

      const manifestStore = this._loadStreamingManifest(sessionsRepo);
      const { deviceDir, manifestPath, manifest } = manifestStore;
      let localWorkspaces = [];
      let pathMappings = [];
      let workspaceRecords = {};
      let localSummaries = new Map();
      let emptyIds = new Set();

      if (sessionsActive) {
        localWorkspaces = await this.adapter.listWorkspaces();
        localWorkspaces.defaultDirectory = typeof this.adapter.getDefaultDirectory === 'function'
          ? (this.adapter.getDefaultDirectory() || '')
          : '';
        pathMappings = buildWorkspacePathMappings({
          workspaceMap: this.state.workspaceMap,
          remoteSnapshots: remote.sessions,
          localHome: os.homedir(),
        });
        this._setProgress('流式备份本机会话…');
        const local = await this._streamScanAndExportAll(
          worker, sessionsRepo, deviceDir, manifest, warnings, stats, pathMappings, {},
        );
        localSummaries = local.summaries;
        emptyIds = local.emptyIds;
      } else {
        this._setProgress('匹配工作区…');
        localWorkspaces = await this._ensureWorkspaceMappings(remote.workspaces, warnings, stats);
        pathMappings = buildWorkspacePathMappings({
          workspaceMap: this.state.workspaceMap,
          remoteSnapshots: remote.sessions,
          localHome: os.homedir(),
        });
        await this._applyRemoteTombstones(warnings);
        this._setProgress('流式读取本机会话…');
        const local = await this._streamScanAndExportAll(
          worker, sessionsRepo, deviceDir, manifest, warnings, stats, pathMappings, {},
        );
        localSummaries = local.summaries;
        emptyIds = local.emptyIds;

        this._setProgress('拉取远程会话…');
        const imported = await this._streamImportRemote(
          worker, sessionsRepo, remote, localSummaries, localWorkspaces, pathMappings, warnings, stats,
        );
        if (imported.changedIds.size > 0) {
          this._setProgress('导出刚导入或更新的会话…');
          const updated = await this._streamScanAndExportAll(
            worker, sessionsRepo, deviceDir, manifest, warnings, stats, pathMappings,
            { onlyIds: imported.changedIds },
          );
          for (const [id, summary] of updated.summaries) localSummaries.set(id, summary);
          for (const id of updated.emptyIds) emptyIds.add(id);
        }
        this._clearRestoredTrash();
        this.saveState();

        this._setProgress('同步工作区文件…');
        const workspaceList = Object.entries(this.state.workspaceMap).map(([key, value]) => ({ ...value, key }));
        for (const mapping of workspaceList) {
          const workspace = localWorkspaces.find((ws) => ws.id === mapping.localId)
            || { id: mapping.localId, path: mapping.path, title: mapping.title };
          if (!mapping.path || !fs.existsSync(mapping.path) || !fs.statSync(mapping.path).isDirectory()) {
            warnings.push(`工作区目录不存在，已跳过文件同步：${mapping.path || mapping.title}`);
            continue;
          }
          try {
            const result = await this._syncWorkspace(mapping, workspace);
            warnings.push(...result.warnings);
            stats.workspaceCommits += result.commits;
            stats.workspaceMerges += result.merges;
            stats.conflictCopies += result.conflicts.length;
            for (const conflict of result.conflicts) {
              if (!this.state.conflicts.some((item) => item.copyPath === conflict.copyPath)) {
                this.state.conflicts.push(conflict);
              }
            }
            workspaceRecords[mapping.key] = {
              key: mapping.key,
              title: workspace.title || mapping.title || '',
              baseName: path.basename(mapping.path),
              isDefault: normalizePath(mapping.path) === normalizePath(localWorkspaces.defaultDirectory || ''),
              fileCount: result.fileCount,
              updatedAt: toIso(),
            };
          } catch (error) {
            warnings.push(`工作区“${mapping.title || mapping.key}”同步失败，其他内容仍会继续：${errorMessage(error)}`);
            workspaceRecords[mapping.key] = {
              key: mapping.key,
              title: workspace.title || mapping.title || '',
              baseName: path.basename(mapping.path),
              isDefault: normalizePath(mapping.path) === normalizePath(localWorkspaces.defaultDirectory || ''),
              updatedAt: toIso(),
            };
          }
        }
        this.saveState();
      }

      manifest.schemaVersion = ENGINE_SCHEMA_VERSION;
      manifest.deviceId = this.state.machineId;
      manifest.machineName = this.state.machineName;
      manifest.workspaces = { ...(manifest.workspaces || {}), ...workspaceRecords };
      this._finalizeStreamingManifest(deviceDir, manifest, emptyIds);
      fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');

      this._setProgress('上传到远程仓库…');
      await this._commitAndPushSessions(sessionsRepo);

      this.state.lastSync = {
        ok: true,
        partial: sessionsActive,
        reason,
        startedAt,
        finishedAt: toIso(),
        durationMs: Date.now() - startedMs,
        error: null,
        warnings,
        stats,
      };
      this.saveState();
      this.logger(`sync completed: ${JSON.stringify(stats)}`);
      return { ok: true, ...this.state.lastSync };
    } catch (error) {
      this.state.lastSync = {
        ok: false,
        reason,
        startedAt,
        finishedAt: toIso(),
        durationMs: Date.now() - startedMs,
        error: errorMessage(error),
        warnings,
        stats,
      };
      this.saveState();
      throw error;
    } finally {
      await worker.close();
      try { fs.rmSync(stagingRoot, { recursive: true, force: true }); } catch { /* best effort */ }
    }
  }
}

function isBareEndSeedEvent(event) {
  return event?.type === 'session/end-seed' && event?.data?.inherited !== true;
}

function emptyStats() {
  return {
    sessionsImported: 0,
    sessionsUpdated: 0,
    sessionsBranched: 0,
    sessionsExported: 0,
    sessionsSkipped: 0,
    sessionsWaiting: 0,
    attachmentsImported: 0,
    attachmentsUploaded: 0,
    workspacesMapped: 0,
    workspacesCreated: 0,
    workspaceCommits: 0,
    workspaceMerges: 0,
    conflictCopies: 0,
  };
}

function latestEventTime(events) {
  let latest = 0;
  for (const event of events) {
    if (typeof event?.time === 'number' && event.time > latest) latest = event.time;
  }
  return latest;
}

function normalizePath(value) {
  if (!value) return '';
  return path.resolve(value).replaceAll('\\', '/').replace(/\/+$/g, '').toLowerCase();
}
