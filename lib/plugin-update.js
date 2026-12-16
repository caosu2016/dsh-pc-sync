import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const PLUGIN_UPDATE_REPO = 'caosu2016/dsh-pc-sync';
export const PLUGIN_UPDATE_BRANCH = 'main';
const VERSION_API_URL = `https://api.github.com/repos/${PLUGIN_UPDATE_REPO}/contents/package.json?ref=${PLUGIN_UPDATE_BRANCH}`;
const VERSION_RAW_URL = `https://raw.githubusercontent.com/${PLUGIN_UPDATE_REPO}/${PLUGIN_UPDATE_BRANCH}/package.json`;
const ARCHIVE_URL = `https://codeload.github.com/${PLUGIN_UPDATE_REPO}/tar.gz/refs/heads/${PLUGIN_UPDATE_BRANCH}`;

export function readPluginPackage(pluginDir) {
  try {
    const file = path.join(String(pluginDir || ''), 'package.json');
    const value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
    return value && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}

export function readPluginVersion(pluginDir) {
  const pkg = readPluginPackage(pluginDir);
  return typeof pkg?.version === 'string' ? pkg.version : '';
}

export function compareVersions(left, right) {
  const a = String(left || '').split('-')[0].split('.').map((value) => Number(value) || 0);
  const b = String(right || '').split('-')[0].split('.').map((value) => Number(value) || 0);
  const length = Math.max(a.length, b.length, 3);
  for (let index = 0; index < length; index += 1) {
    const difference = (a[index] || 0) - (b[index] || 0);
    if (difference !== 0) return difference > 0 ? 1 : -1;
  }
  return 0;
}

export async function fetchLatestPluginVersion() {
  const validate = (pkg) => {
    if (typeof pkg?.version !== 'string' || !/^\d+(?:\.\d+){0,2}(?:[-+][\w.-]+)?$/.test(pkg.version)) {
      throw new Error('远端 package.json 缺少有效版本号');
    }
    return { version: pkg.version, name: pkg.name || '' };
  };
  let lastError = null;
  // The Contents API is fresher than raw.githubusercontent.com (which can
  // serve a pre-release package.json for several minutes). Fall back to raw
  // when the API is rate-limited or unavailable.
  try {
    const response = await fetch(`${VERSION_API_URL}&t=${Date.now()}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(20000),
      headers: { 'user-agent': 'dsh-pc-sync', accept: 'application/vnd.github+json' },
    });
    if (!response.ok) throw new Error(`GitHub API 返回 HTTP ${response.status}`);
    const value = await response.json();
    const pkg = typeof value?.content === 'string'
      ? JSON.parse(Buffer.from(value.content.replace(/\s+/g, ''), 'base64').toString('utf8'))
      : value;
    return validate(pkg);
  } catch (error) {
    lastError = error;
  }
  const response = await fetch(`${VERSION_RAW_URL}?t=${Date.now()}`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(20000),
    headers: { 'user-agent': 'dsh-pc-sync' },
  });
  if (!response.ok) throw new Error(`${lastError ? `${lastError.message}；` : ''}GitHub raw 返回 HTTP ${response.status}`);
  return validate(await response.json());
}

function safeArchiveParts(name) {
  const parts = String(name || '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (!parts.length || parts.some((part) => part === '.' || part === '..')) return [];
  return parts;
}

/**
 * Minimal tar extractor for the codeload tarball. It intentionally extracts
 * only regular files and directories and rejects any path traversal.
 */
function extractTarGz(archive, destination) {
  const tar = zlib.gunzipSync(archive);
  let offset = 0;
  let longName = '';
  while (offset + 512 <= tar.length) {
    const block = tar.subarray(offset, offset + 512);
    offset += 512;
    if (block.every((byte) => byte === 0)) break;
    let name = block.subarray(0, 100).toString('utf8').replace(/\0.*$/, '');
    const prefix = block.subarray(345, 500).toString('utf8').replace(/\0.*$/, '');
    if (prefix) name = `${prefix}/${name}`;
    const size = parseInt(block.subarray(124, 136).toString('ascii').trim() || '0', 8) || 0;
    const type = String.fromCharCode(block[156] || 48);
    const data = tar.subarray(offset, offset + size);
    offset += Math.ceil(size / 512) * 512;
    if (type === 'L') {
      longName = data.toString('utf8').replace(/\0.*$/, '');
      continue;
    }
    if (type === 'x' || type === 'g') {
      const match = data.toString('utf8').match(/(?:^|\n)\d+ path=([^\n]+)/);
      if (match) longName = match[1];
      continue;
    }
    if (longName) {
      name = longName;
      longName = '';
    }
    const parts = safeArchiveParts(name);
    if (!parts.length) continue;
    const target = path.join(destination, ...parts);
    if (type === '5') {
      fs.mkdirSync(target, { recursive: true });
    } else if (type === '0' || type === '\0') {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, data);
    }
  }
}

/**
 * Download the current main branch archive, verify it is the same plugin at a
 * newer version, then copy its contents over the installed plugin directory.
 * The running module stays old until DSH restarts; callers set restartPending.
 */
export async function applyPluginUpdate({ pluginDir, workDir, expectedVersion }) {
  const localPackage = readPluginPackage(pluginDir);
  if (!localPackage?.name || !localPackage?.version) throw new Error('无法读取当前插件版本信息');
  if (compareVersions(expectedVersion, localPackage.version) <= 0) throw new Error('当前已是最新版本');
  fs.mkdirSync(workDir, { recursive: true });
  const archivePath = path.join(workDir, 'update.tgz');
  const stagingDir = path.join(workDir, 'staging');
  fs.rmSync(stagingDir, { recursive: true, force: true });
  const response = await fetch(`${ARCHIVE_URL}?t=${Date.now()}`, {
    cache: 'no-store',
    signal: AbortSignal.timeout(120000),
    headers: { 'user-agent': 'dsh-pc-sync' },
  });
  if (!response.ok) throw new Error(`下载插件更新失败：HTTP ${response.status}`);
  fs.writeFileSync(archivePath, Buffer.from(await response.arrayBuffer()));
  fs.mkdirSync(stagingDir, { recursive: true });
  extractTarGz(fs.readFileSync(archivePath), stagingDir);
  const roots = fs.readdirSync(stagingDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  if (roots.length !== 1) throw new Error('插件更新包结构无效');
  const sourceDir = path.join(stagingDir, roots[0].name);
  const incoming = readPluginPackage(sourceDir);
  if (!incoming || incoming.name !== localPackage.name) throw new Error('下载的更新包不属于当前插件');
  if (incoming.version !== expectedVersion) throw new Error(`更新包版本不匹配（期望 ${expectedVersion}，实际 ${incoming.version || '未知'}）`);
  // Copy only after every validation passed. The top-level files are replaced
  // in place; .git and unrelated local files (if any) are left intact.
  for (const entry of fs.readdirSync(sourceDir, { withFileTypes: true })) {
    if (entry.name === '.git') continue;
    fs.cpSync(path.join(sourceDir, entry.name), path.join(pluginDir, entry.name), { recursive: true, force: true });
  }
  return { version: incoming.version, name: incoming.name };
}
