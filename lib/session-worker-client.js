/**
 * Parent-side handle for the isolated session worker. One worker is spawned
 * lazily per SyncEngine run and closed when the run finishes; nothing about a
 * large log's parsed event graph survives in the Host heap between runs.
 */
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const DEFAULT_WORKER_PATH = fileURLToPath(new URL('./session-worker.js', import.meta.url));

export class SessionWorkerClient {
  constructor({
    workerPath = DEFAULT_WORKER_PATH,
    nodeExecutable = process.env.DSH_NODE_EXECUTABLE || process.execPath,
    requestTimeoutMs = 300000,
    maxOldSpaceMb = 1536,
    logger = () => {},
    env = {},
  } = {}) {
    this.workerPath = workerPath;
    this.nodeExecutable = nodeExecutable;
    this.requestTimeoutMs = requestTimeoutMs;
    this.maxOldSpaceMb = maxOldSpaceMb;
    this.logger = logger;
    this.env = env;
    this.child = null;
    this.lines = null;
    this.stderr = '';
    this.nextId = 1;
    this.pending = new Map();
    this.closing = null;
  }

  _spawn() {
    const args = [];
    if (Number.isFinite(this.maxOldSpaceMb) && this.maxOldSpaceMb > 0) {
      args.push(`--max-old-space-size=${Math.floor(this.maxOldSpaceMb)}`);
    }
    args.push(this.workerPath);
    const child = spawn(this.nodeExecutable, args, {
      env: { ...process.env, ...this.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-16384);
    });
    const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      if (!line.trim()) return;
      let message;
      try {
        message = JSON.parse(line);
      } catch (error) {
        this.logger(`session worker emitted invalid JSON: ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.ok) waiter.resolve(message.result);
      else waiter.reject(new Error(String(message.error || 'session worker request failed')));
    });
    const fail = (reason) => {
      const tail = this.stderr.trim().split(/\r?\n/).slice(-4).join(' | ');
      const error = new Error(`会话 worker 退出：${reason}${tail ? `（${tail}）` : ''}`);
      for (const waiter of this.pending.values()) {
        clearTimeout(waiter.timer);
        waiter.reject(error);
      }
      this.pending.clear();
      if (this.child === child) this.child = null;
      if (this.lines === lines) this.lines = null;
    };
    child.on('error', (error) => fail(error.message));
    child.on('exit', (code, signal) => {
      if (this.closing) {
        for (const waiter of this.pending.values()) {
          clearTimeout(waiter.timer);
          waiter.reject(new Error('会话 worker 已关闭'));
        }
        this.pending.clear();
      } else {
        fail(signal ? `signal ${signal}` : `exit ${String(code)}`);
      }
      if (this.child === child) this.child = null;
    });
    this.child = child;
    this.lines = lines;
    this.closing = null;
  }

  _ensure() {
    if (this.child && this.child.exitCode === null && !this.child.killed) return;
    this.stderr = '';
    this._spawn();
  }

  request(cmd, payload = {}, timeoutMs = this.requestTimeoutMs) {
    this._ensure();
    const id = this.nextId;
    this.nextId += 1;
    const line = `${JSON.stringify({ id, cmd, ...payload })}\n`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`会话 worker 请求超时：${cmd}`));
        // A wedged worker (for example a bad zstd stream) should not hold the
        // Host or leak a runaway process. The next request starts a fresh one.
        try { this.child?.kill(); } catch { /* best effort */ }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.child.stdin.write(line, (error) => {
        if (!error) return;
        const waiter = this.pending.get(id);
        if (!waiter) return;
        this.pending.delete(id);
        clearTimeout(waiter.timer);
        waiter.reject(error);
      });
    });
  }

  async close() {
    const child = this.child;
    if (!child) return;
    if (this.closing) return this.closing;
    this.closing = new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* best effort */ }
        finish();
      }, 3000);
      child.once('exit', finish);
      try { child.stdin.end(); } catch { finish(); }
    });
    await this.closing;
    this.closing = null;
  }
}
