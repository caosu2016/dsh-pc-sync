import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDshAdapter } from './lib/dsh-adapter.js';
import { SyncEngine } from './lib/sync-engine.js';
import { errorMessage } from './lib/util.js';

export const inject = [
  'webServer',
  'sessions',
  'sessionQuery',
  'sessionData',
  'agents',
  'workspaceRegistry',
  'attachments',
  'workingDirectory',
];

const API_PREFIX = '/api/dsh-pc-sync';

function sendJson(response, body, status = 200) {
  const data = Buffer.from(JSON.stringify(body), 'utf8');
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(data.length),
  });
  response.end(data);
}

function readJsonBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    request.on('data', (chunk) => {
      size += chunk.length;
      if (size > 64 * 1024) {
        reject(new Error('请求内容过大。'));
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        const value = text ? JSON.parse(text) : {};
        resolve(value && typeof value === 'object' && !Array.isArray(value) ? value : {});
      } catch {
        reject(new Error('请求内容不是有效的 JSON。'));
      }
    });
    request.on('error', reject);
  });
}

function createHttpHandler(engine, logger, onIntervalChanged = () => {}) {
  const scheduleSync = () => {
    if (!engine.state.remoteUrl || engine.state.paused) return;
    // Session/recycle-bin actions must not wait for a long Git round trip.
    void engine.syncNow('manual').catch((error) => logger(`background sync after session change failed: ${errorMessage(error)}`));
  };

  return async function handlePcSyncRequest(request, response) {
    const url = new URL(request.url || '/', 'http://localhost');
    if (!url.pathname.startsWith(API_PREFIX)) {
      sendJson(response, { ok: false, error: 'Not found' }, 404);
      return;
    }
    const endpoint = url.pathname.slice(API_PREFIX.length).replace(/\/+$/g, '') || '/';
    const method = String(request.method || 'GET').toUpperCase();
    try {
      if (method === 'GET' && (endpoint === '/state' || endpoint === '/')) {
        sendJson(response, { ok: true, state: await engine.publicUiState() });
        return;
      }
      if (method === 'POST' && endpoint === '/config') {
        const body = await readJsonBody(request);
        const state = await engine.configure({
          remoteUrl: body.remoteUrl,
          machineName: body.machineName,
          ...(Object.prototype.hasOwnProperty.call(body, 'gitPath') ? { gitPath: body.gitPath } : {}),
        });
        sendJson(response, { ok: true, state: await engine.publicUiState() });
        return;
      }
      if (method === 'POST' && endpoint === '/sync') {
        try {
          const outcome = await engine.syncNow('manual');
          sendJson(response, { ok: true, outcome, state: await engine.publicUiState() });
        } catch (error) {
          sendJson(response, { ok: false, error: errorMessage(error), state: await engine.publicUiState() });
        }
        return;
      }
      if (method === 'POST' && endpoint === '/pause') {
        const body = await readJsonBody(request);
        await engine.setPaused(Boolean(body.paused));
        sendJson(response, { ok: true, state: await engine.publicUiState() });
        return;
      }
      if (method === 'POST' && endpoint === '/sync-interval') {
        const body = await readJsonBody(request);
        await engine.setSyncIntervalMinutes(body.minutes);
        onIntervalChanged();
        sendJson(response, { ok: true, state: await engine.publicUiState() });
        return;
      }
      if (method === 'POST' && endpoint === '/ack-conflicts') {
        await engine.acknowledgeConflicts();
        sendJson(response, { ok: true, state: await engine.publicUiState() });
        return;
      }
      if (method === 'POST' && endpoint === '/trash-session') {
        const body = await readJsonBody(request);
        const sessionId = String(body.sessionId || '').trim();
        if (!sessionId) throw new Error('缺少会话 ID');
        await engine.trashLocalSession(sessionId);
        scheduleSync();
        sendJson(response, { ok: true, state: await engine.publicUiState() });
        return;
      }
      if (method === 'POST' && endpoint === '/restore-trash') {
        const body = await readJsonBody(request);
        const sessionId = String(body.sessionId || '').trim();
        if (!sessionId) throw new Error('缺少会话 ID');
        await engine.restoreTrashSession(sessionId);
        scheduleSync();
        sendJson(response, { ok: true, state: await engine.publicUiState() });
        return;
      }
      if (method === 'POST' && endpoint === '/purge-trash') {
        const body = await readJsonBody(request);
        const sessionId = String(body.sessionId || '').trim();
        if (!sessionId) throw new Error('缺少会话 ID');
        await engine.purgeTrashSession(sessionId);
        sendJson(response, { ok: true, state: await engine.publicUiState() });
        return;
      }
      if (method === 'POST' && endpoint === '/ignore-session') {
        const body = await readJsonBody(request);
        const sessionId = String(body.sessionId || '').trim();
        if (!sessionId) throw new Error('缺少会话 ID');
        await engine.setSessionIgnored(sessionId, Boolean(body.ignored));
        scheduleSync();
        sendJson(response, { ok: true, state: await engine.publicUiState() });
        return;
      }
      if (method === 'POST' && endpoint === '/check-update') {
        await engine.checkPluginUpdate();
        sendJson(response, { ok: true, state: await engine.publicUiState() });
        return;
      }
      if (method === 'POST' && endpoint === '/plugin-update') {
        const result = await engine.updatePlugin();
        sendJson(response, { ok: true, ...result });
        return;
      }
      if (method === 'POST' && endpoint === '/backup-create') {
        const backup = engine.createBackup();
        sendJson(response, { ok: true, backup, state: await engine.publicUiState() });
        return;
      }
      if (method === 'POST' && endpoint === '/backup-restore') {
        const body = await readJsonBody(request);
        const result = await engine.restoreBackup(String(body.backupId || '').trim());
        sendJson(response, { ok: true, ...result, state: await engine.publicUiState() });
        return;
      }
      sendJson(response, { ok: false, error: 'Not found' }, 404);
    } catch (error) {
      logger(`sync request failed: ${errorMessage(error)}`);
      sendJson(response, { ok: false, error: errorMessage(error), state: await engine.publicUiState().catch(() => engine.publicState()) }, 400);
    }
  };
}

export async function apply(ctx, rawConfig = {}) {
  const config = rawConfig && typeof rawConfig === 'object' ? rawConfig : {};
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const dataDir = config.dataDir ? path.resolve(String(config.dataDir)) : path.join(dshHome, 'plugin-data', 'dsh-pc-sync');
  fs.mkdirSync(dataDir, { recursive: true });
  const logger = (...args) => console.info('[dsh-pc-sync]', ...args);
  const adapter = createDshAdapter(ctx, (...args) => logger(...args));
  const reposDir = config.reposDir ? String(config.reposDir) : '';
  const pluginDir = path.dirname(fileURLToPath(import.meta.url));
  const engine = new SyncEngine({
    adapter,
    config,
    dataDir,
    reposDir,
    gitPath: String(config.gitPath || ''),
    pluginDir,
    logger: (...args) => logger(...args),
  });
  await engine.init();
  await engine.reconcileTrashVisibility();
  await engine.startupPluginUpdateCheck();

  let rescheduleAuto = () => {};
  const handler = createHttpHandler(engine, (...args) => logger(...args), () => rescheduleAuto());
  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: API_PREFIX, auth: 'required', handler }),
    'pc-sync: HTTP API',
  );

  const triggerAuto = () => {
    if (engine.state.paused || !engine.state.remoteUrl || engine.activeSync) return;
    void engine.syncNow('auto').catch((error) => logger(`automatic sync failed: ${errorMessage(error)}`));
  };

  ctx.effect(() => {
    let debounce = null;
    let intervalTimer = null;
    const initial = setTimeout(triggerAuto, 4000);
    const scheduleNext = () => {
      if (intervalTimer) clearTimeout(intervalTimer);
      intervalTimer = null;
      const intervalMs = engine.autoSyncIntervalMs();
      // 0 disables only the periodic timer; startup, end-of-turn and manual
      // sync still use their existing paths.
      if (intervalMs <= 0) return;
      intervalTimer = setTimeout(() => {
        intervalTimer = null;
        triggerAuto();
        scheduleNext();
      }, intervalMs);
    };
    rescheduleAuto = scheduleNext;
    scheduleNext();
    const off = ctx.on('session/event', (_session, event) => {
      if (event?.type !== 'turn/end') return;
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => {
        debounce = null;
        triggerAuto();
      }, 1500);
    });
    return () => {
      clearTimeout(initial);
      if (intervalTimer) clearTimeout(intervalTimer);
      rescheduleAuto = () => {};
      if (debounce) clearTimeout(debounce);
      if (typeof off === 'function') off();
    };
  }, 'pc-sync: automatic schedule');

  logger(`loaded with data directory ${dataDir}`);
}
