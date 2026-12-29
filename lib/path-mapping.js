/**
 * DSH stores absolute host paths inside Session events: Markdown links,
 * `present` paths, tool arguments/results, job records, and workspace diffs.
 * Those paths identify files on the PC that recorded the event. Before events
 * cross to another PC, roots that belong to a synced workspace (or to the
 * remote user's home directory) must be translated to the receiving PC's
 * paths. Otherwise the file bytes sync correctly but every recorded reference
 * still points at a directory that does not exist on the receiving PC.
 */
import fs from 'node:fs';

function comparablePath(value) {
  return String(value ?? '').replaceAll('\\', '/').replace(/\/+$/g, '').toLowerCase();
}

function sameLocation(left, right) {
  if (comparablePath(left) === comparablePath(right)) return true;
  try {
    return comparablePath(fs.realpathSync.native(left)) === comparablePath(fs.realpathSync.native(right));
  } catch {
    return false;
  }
}

function regexEscape(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isWindowsPath(value) {
  return /^[A-Za-z]:[\\/]/.test(value) || /^\\\\/.test(value);
}

/**
 * Build a regex for one old root. Separator runs allow normal paths, forward
 * slash Markdown targets, and JSON-encoded tool arguments (double backslashes)
 * to share one rule. The trailing guard avoids touching sibling directories
 * whose name merely starts with the old workspace name.
 */
function rootPattern(root) {
  const normalized = String(root).replaceAll('\\', '/').replace(/\/+$/g, '');
  const parts = normalized.split('/').filter(Boolean).map(regexEscape);
  if (parts.length === 0) return null;
  const drive = /^[A-Za-z]:$/.test(parts[0]);
  const absoluteUnix = !drive && normalized.startsWith('/');
  let body = parts.join('[\\\\/]+');
  if (absoluteUnix) body = `[\\\\/]+${body}`;
  return `${body}(?![\\p{L}\\p{N}_.-])`;
}

function formatTarget(target, matched) {
  if (!isWindowsPath(target)) return target.replaceAll('\\', '/');
  const forward = target.replaceAll('\\', '/').replace(/\/+$/g, '');
  // Event payloads can contain the same path at several encoding depths:
  // ordinary text uses one backslash, JSON-encoded tool arguments use two, and
  // a JSON-encoded string nested inside another JSON-encoded string can use
  // four. Copy the separator width from the matched root instead of collapsing
  // every backslash run to two. Otherwise rewriting a four-backslash path
  // changes its text, so two PCs' otherwise identical logs look like a fork.
  // Forward-slash paths (Markdown links) stay forward-slash paths.
  const rootSeparator = /^[A-Za-z]:([\\/]+)/.exec(matched)?.[1]
    ?? /^([\\/]+)/.exec(matched)?.[1]
    ?? '\\';
  if (rootSeparator.includes('/')) return forward;
  return forward.replaceAll('/', '\\'.repeat(rootSeparator.length));
}

function compileRules(mappings) {
  const seen = new Set();
  const rules = [];
  for (const mapping of mappings ?? []) {
    if (!mapping?.from || !mapping?.to) continue;
    if (sameLocation(mapping.from, mapping.to)) continue;
    const key = comparablePath(mapping.from);
    if (seen.has(key)) continue;
    const pattern = rootPattern(mapping.from);
    if (!pattern) continue;
    seen.add(key);
    rules.push({ pattern, to: String(mapping.to) });
  }
  // Longest root first so a workspace below a mapped home directory is
  // translated to its actual local workspace path, not to local Documents.
  rules.sort((left, right) => right.pattern.length - left.pattern.length);
  return {
    rules,
    combined: rules.length === 0
      ? null
      : new RegExp(rules.map((rule) => `(${rule.pattern})`).join('|'), 'giu'),
  };
}

/**
 * Compile the path rules once. Callers that translate many individual events
 * (large logs are no longer decoded as one array) should reuse this function
 * instead of recompiling one combined regular expression per event.
 */
export function createWorkspacePathRewriter(mappings) {
  const { rules, combined } = compileRules(mappings);
  if (combined === null) return (value) => value;
  const rewriteString = (text) => {
    combined.lastIndex = 0;
    let result = '';
    let previous = 0;
    let match;
    while ((match = combined.exec(text)) !== null) {
      let index = 0;
      while (index < rules.length && match[index + 1] === undefined) index += 1;
      result += text.slice(previous, match.index) + formatTarget(rules[index].to, match[0]);
      previous = combined.lastIndex;
    }
    return previous === 0 ? text : result + text.slice(previous);
  };
  const rewrite = (node) => {
    if (typeof node === 'string') return rewriteString(node);
    if (Array.isArray(node)) {
      let changed = false;
      const output = node.map((item) => {
        const next = rewrite(item);
        if (next !== item) changed = true;
        return next;
      });
      return changed ? output : node;
    }
    if (node && typeof node === 'object') {
      let changed = false;
      const output = {};
      for (const [key, item] of Object.entries(node)) {
        const next = rewrite(item);
        if (next !== item) changed = true;
        output[key] = next;
      }
      return changed ? output : node;
    }
    return node;
  };
  return rewrite;
}

/**
 * Recursively translate path strings in a JSON-shaped Session value. Unchanged
 * branches are returned by identity, so passing an already-local value back
 * through these mappings is cheap. Only string contents change: attachment
 * ids, event sequence numbers, and every non-path field remain untouched.
 */
export function rewriteWorkspacePaths(value, mappings) {
  return createWorkspacePathRewriter(mappings)(value);
}

const WINDOWS_HOME = /^([A-Za-z]:[\\/]+Users[\\/]+[^\\/]+)(?:[\\/]|$)/i;
const UNIX_HOME = /^(\/(?:home|Users)\/[^/]+)(?:\/|$)/;

/** Extract the user-home prefix from a remote working directory. */
export function remoteHomePrefix(cwd) {
  const value = String(cwd ?? '');
  const windows = WINDOWS_HOME.exec(value);
  if (windows) return windows[1];
  const unix = UNIX_HOME.exec(value);
  return unix ? unix[1] : '';
}

/**
 * Build old-root -> local-root mappings from the workspace registry and the
 * per-device Session headers. A Session header remains the recording PC's
 * absolute cwd even after the same Session is imported or continued elsewhere,
 * so it is the authoritative list of source roots for that workspace key.
 */
export function buildWorkspacePathMappings({
  workspaceMap = {},
  remoteSnapshots = [],
  localHome = '',
} = {}) {
  const rootsByWorkspace = new Map();
  const remoteRoots = new Set();
  const addRoot = (key, cwd) => {
    if (!key || !cwd) return;
    if (!rootsByWorkspace.has(key)) rootsByWorkspace.set(key, new Set());
    rootsByWorkspace.get(key).add(String(cwd));
    remoteRoots.add(String(cwd));
  };
  for (const item of remoteSnapshots) {
    addRoot(item?.workspaceKey, item?.header?.cwd ?? item?.snapshot?.header?.cwd);
  }

  const mappings = [];
  const seen = new Set();
  const addMapping = (from, to) => {
    const key = comparablePath(from);
    if (seen.has(key)) return;
    seen.add(key);
    mappings.push({ from, to });
  };
  const targets = new Set();
  for (const [key, roots] of rootsByWorkspace) {
    const target = workspaceMap?.[key]?.path;
    if (!target) continue;
    targets.add(comparablePath(target));
    for (const from of roots) {
      if (sameLocation(from, target)) continue;
      addMapping(from, target);
    }
  }

  // Files outside the workspace (for example attachments referenced from a
  // WXWork cache) still carry the recording user's home prefix. Usernames are
  // PC-local, so translate that prefix as a best-effort fallback. Workspace
  // rules sort first as the longer, more specific roots.
  if (localHome) {
    for (const root of remoteRoots) {
      const home = remoteHomePrefix(root);
      if (!home || sameLocation(home, localHome) || targets.has(comparablePath(home))) continue;
      addMapping(home, localHome);
    }
  }
  return mappings;
}
