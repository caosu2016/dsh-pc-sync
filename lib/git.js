import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';

const DEFAULT_MAX_BUFFER = 96 * 1024 * 1024;
const SYSTEM_SSH = process.platform === 'win32' && fs.existsSync('C:/Windows/System32/OpenSSH/ssh.exe')
  ? 'C:/Windows/System32/OpenSSH/ssh.exe'
  : '';

export class GitError extends Error {
  constructor(message, { args = [], code = null, stdout = '', stderr = '' } = {}) {
    super(message);
    this.name = 'GitError';
    this.args = args;
    this.code = code;
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

function appendLimited(chunks, state, chunk, maxBuffer) {
  if (state.length >= maxBuffer) return;
  const remaining = maxBuffer - state.length;
  const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
  chunks.push(slice);
  state.length += slice.length;
}

/** Kill the whole process tree, not just git.exe's wrapper child. */
function killProcessTree(child) {
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    // A timed-out fetch/push otherwise leaves ssh.exe and pack-objects alive,
    // holding repository locks and network sockets for the next sync.
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
      windowsHide: true,
      stdio: 'ignore',
    });
    return;
  }
  try {
    child.kill('SIGKILL');
  } catch {
    // already gone
  }
}

/**
 * Run git without a shell. Returns buffered stdout/stderr and never throws for
 * a plain non-zero exit; callers pass the exit codes they accept.
 */
export function runGit(gitPath, args, options = {}) {
  const {
    cwd,
    allowExit = [0],
    input,
    timeoutMs = 120000,
    maxBuffer = DEFAULT_MAX_BUFFER,
    env = {},
    onSpawn,
  } = options;
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(gitPath, args, {
        cwd,
        env: {
          ...process.env,
          ...(SYSTEM_SSH && !process.env.GIT_SSH && !process.env.GIT_SSH_COMMAND
            ? { GIT_SSH: SYSTEM_SSH, GIT_SSH_VARIANT: 'ssh' }
            : {}),
          GIT_TERMINAL_PROMPT: '0',
          GIT_LFS_SKIP_SMUDGE: '1',
          GIT_OPTIONAL_LOCKS: '0',
          ...env,
        },
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      reject(error);
      return;
    }
    if (onSpawn) onSpawn(child);

    const outChunks = [];
    const errChunks = [];
    const outState = { length: 0 };
    const errState = { length: 0 };
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      killProcessTree(child);
      reject(
        new GitError(`Git command timed out after ${Math.round(timeoutMs / 1000)}s: git ${args.join(' ')}`, {
          args,
          code: 'TIMEOUT',
          stdout: Buffer.concat(outChunks).toString('utf8'),
          stderr: Buffer.concat(errChunks).toString('utf8'),
        }),
      );
    }, timeoutMs);

    child.stdout.on('data', (chunk) => appendLimited(outChunks, outState, chunk, maxBuffer));
    child.stderr.on('data', (chunk) => appendLimited(errChunks, errState, chunk, maxBuffer));
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks);
      const stderr = Buffer.concat(errChunks);
      const result = {
        code: code ?? (signal ? 128 : 0),
        signal,
        stdout,
        stderr,
        stdoutText: stdout.toString('utf8'),
        stderrText: stderr.toString('utf8'),
      };
      if (!allowExit.includes(result.code)) {
        const detail = (result.stderrText || result.stdoutText || '').trim().split(/\r?\n/).slice(-3).join(' | ');
        reject(new GitError(`git ${args.join(' ')} failed (exit ${result.code})${detail ? `: ${detail}` : ''}`, {
          args,
          code: result.code,
          stdout: result.stdoutText,
          stderr: result.stderrText,
        }));
        return;
      }
      resolve(result);
    });

    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

export class GitClient {
  constructor(gitPath, cwd, options = {}) {
    this.gitPath = gitPath;
    this.cwd = cwd;
    this.defaultTimeoutMs = options.timeoutMs ?? 120000;
    this.defaultEnv = options.env ?? {};
  }

  run(args, options = {}) {
    return runGit(this.gitPath, args, {
      cwd: this.cwd,
      timeoutMs: this.defaultTimeoutMs,
      env: this.defaultEnv,
      ...options,
    });
  }

  text(args, options = {}) {
    return this.run(args, options).then((result) => result.stdoutText);
  }
}

export async function isGitAvailable(gitPath) {
  try {
    const result = await runGit(gitPath, ['--version'], { timeoutMs: 10000 });
    return { available: true, version: result.stdoutText.trim() };
  } catch (error) {
    return { available: false, error: error instanceof Error ? error.message : String(error) };
  }
}
