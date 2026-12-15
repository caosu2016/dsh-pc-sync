import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloneJson, newSessionId, safeName } from './util.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const packageDir = path.resolve(here, '..');

function plainWorkspace(workspace) {
  return {
    id: String(workspace.id),
    path: String(workspace.path),
    title: String(workspace.title || ''),
  };
}

/**
 * Bridge between the framework-independent SyncEngine and the running DSH Host.
 * All session access goes through DSH's public services; this module never reads
 * or edits the on-disk session or attachment stores directly.
 */
export function createDshAdapter(ctx, logger = () => {}) {
  const readErrors = [];
  const requireService = (name) => {
    const service = ctx.get(name);
    if (!service) throw new Error(`DSH 服务不可用：${name}`);
    return service;
  };

  return {
    async listSessionSnapshots() {
      const query = requireService('sessionQuery');
      const records = await query.listSessions();
      const snapshots = [];
      for (const record of records) {
        const sessionId = record?.header?.id ?? record?.id;
        try {
          const snapshot = await query.readSession(sessionId);
          // SessionLogSnapshot names its header field `session`; keep the
          // fallback so a test double with a plain `header` still works.
          const header = snapshot?.session ?? snapshot?.header;
          if (header && Array.isArray(snapshot.events)) {
            snapshots.push({
              header: cloneJson(header),
              inheritedEventCount: snapshot.inheritedEventCount ?? 0,
              events: cloneJson(snapshot.events),
            });
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          readErrors.push(`${sessionId}: ${message}`);
          logger(`skip unreadable local session ${sessionId}: ${message}`);
        }
      }
      return snapshots;
    },

    takeReadErrors() {
      return readErrors.splice(0);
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
      const seed = cloneJson(events);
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
          const workspace = registry?.list().find((item) => path.resolve(item.path) === path.resolve(workspacePath));
          if (workspace) await workspace.attachSession(id);
        } catch (error) {
          logger(`could not attach imported session ${id} to its workspace: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      return id;
    },

    async appendSession(id, events) {
      const sessionData = requireService('sessionData');
      const data = await sessionData.open(id, { mode: 'write' });
      try {
        data.append(cloneJson(events));
        await data.flush();
      } finally {
        await data.close();
      }
    },

    async listWorkspaces() {
      const registry = ctx.get('workspaceRegistry');
      if (!registry) return [];
      return registry.list().map(plainWorkspace);
    },

    getDefaultDirectory() {
      try {
        const list = ctx.get('workspaceRegistry')?.list() || [];
        const cwd = path.resolve(process.cwd()).toLowerCase();
        const containsCwd = list.find((item) => {
          const wsPath = path.resolve(item.path).toLowerCase();
          return cwd === wsPath || cwd.startsWith(`${wsPath}${path.sep}`);
        });
        const namedDefault = list.find((item) => path.basename(item.path).toLowerCase() === 'default-workspace');
        return (containsCwd || namedDefault || list[0])?.path || '';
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
      if (fs.existsSync(dir) && !fs.statSync(dir).isDirectory()) {
        dir = path.join(parent, `${leaf}-${String(remoteWs.key || '').slice(0, 6)}`);
      }
      fs.mkdirSync(dir, { recursive: true });
      const workspace = await registry.create(dir, remoteWs.title || leaf);
      return plainWorkspace(workspace);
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
