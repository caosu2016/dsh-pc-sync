import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

export function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

export function sha256Text(text) {
  return sha256Hex(Buffer.from(text, 'utf8'));
}

/** Deterministic JSON with sorted object keys, used only for equality and digests. */
export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  return `{${Object.keys(value)
    .filter((key) => value[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    .join(',')}}`;
}

/**
 * Feed the exact same byte stream as canonicalJson() into a hash without ever
 * materializing the whole canonical string. Session logs can be tens of MB of
 * pretty-printed JSON; their canonical form can be hundreds of MB of strings.
 */
export function updateCanonicalJsonHash(hash, value) {
  if (value === null || typeof value !== 'object') {
    hash.update(JSON.stringify(value) ?? 'null');
    return;
  }
  if (Array.isArray(value)) {
    hash.update('[');
    for (let index = 0; index < value.length; index += 1) {
      if (index > 0) hash.update(',');
      updateCanonicalJsonHash(hash, value[index]);
    }
    hash.update(']');
    return;
  }
  const keys = Object.keys(value).filter((key) => value[key] !== undefined).sort();
  hash.update('{');
  for (let index = 0; index < keys.length; index += 1) {
    if (index > 0) hash.update(',');
    hash.update(JSON.stringify(keys[index]));
    hash.update(':');
    updateCanonicalJsonHash(hash, value[keys[index]]);
  }
  hash.update('}');
}

export function canonicalJsonDigest(value) {
  const hash = createHash('sha256');
  updateCanonicalJsonHash(hash, value);
  return hash.digest('hex');
}

/**
 * Incremental digest of a JSON array. `add()` feeds one array element at a
 * time, so a multi-hundred-MB event array never has to be materialized as a
 * single string (or even a single in-memory array) just to hash it.
 */
export function createArrayDigest() {
  const hash = createHash('sha256');
  hash.update('[');
  let count = 0;
  let finished = false;
  return {
    add(value) {
      if (finished) throw new Error('canonical array digest is already finished');
      if (count > 0) hash.update(',');
      updateCanonicalJsonHash(hash, value);
      count += 1;
    },
    digest() {
      if (!finished) {
        hash.update(']');
        finished = true;
      }
      return hash.digest('hex');
    },
  };
}

export function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

export function eventsDigest(events) {
  return canonicalJsonDigest(events);
}

export function equalEvents(a, b) {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (canonicalJson(a[index]) !== canonicalJson(b[index])) return false;
  }
  return true;
}

export function isEventsPrefix(prefix, full) {
  if (prefix.length > full.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (canonicalJson(prefix[index]) !== canonicalJson(full[index])) return false;
  }
  return true;
}

/** Native generation-owned delivery markers must name the Session that owns them. */
function isCurrentDeliveryMarker(event) {
  return event?.type === 'session-log-deepseek/delivery-accepted'
    && event.data !== null
    && typeof event.data === 'object'
    && event.data.sessionFormatVersion === 4
    && typeof event.data.sessionId === 'string';
}

/**
 * A copied session gets its own identity, so its own-generation delivery
 * markers must name the new Session id. Markers in the inherited prefix stay
 * untouched because DSH ignores their Session id for ownership checks.
 */
export function rewriteDeliverySessionIds(events, inheritedEventCount, targetSessionId) {
  let changed = false;
  const output = events.map((event, index) => {
    const seq = typeof event?.seq === 'number' ? event.seq : index;
    if (seq < inheritedEventCount) return event;
    if (!isCurrentDeliveryMarker(event) || event.data.sessionId === targetSessionId) return event;
    changed = true;
    return { ...event, data: { ...event.data, sessionId: targetSessionId } };
  });
  return changed ? output : events;
}

const COMPARABLE_WINDOWS_PATH = /(?<![A-Za-z0-9_])[A-Za-z]:[\\/][^\r\n"'`]*/g;

/**
 * Comparison-only normalization for Windows paths embedded in event strings.
 * The same path may be serialized with different backslash depths (plain
 * text, JSON tool arguments, or JSON inside code strings), and the 0.2.15 path
 * localizer once collapsed four backslashes to two. Those strings describe the
 * same location, so treating them as different conversations creates a false
 * fork. Do not use this for persisted or exported events; it exists only for
 * lineage comparisons.
 */
function normalizeComparablePathsInString(text) {
  if (!text.includes(':\\') && !text.includes(':/')) return text;
  const normalized = text.replace(COMPARABLE_WINDOWS_PATH, (path) => path.replace(/[\\/]+/g, '/'));
  return normalized === text ? text : normalized;
}

function normalizeComparableStrings(value) {
  if (typeof value === 'string') return normalizeComparablePathsInString(value);
  if (Array.isArray(value)) {
    let changed = false;
    const output = value.map((item) => {
      const next = normalizeComparableStrings(item);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? output : value;
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const output = {};
    for (const [key, child] of Object.entries(value)) {
      const next = normalizeComparableStrings(child);
      if (next !== child) changed = true;
      output[key] = next;
    }
    return changed ? output : value;
  }
  return value;
}

export function lineageEvent(event) {
  const normalized = isCurrentDeliveryMarker(event)
    ? { ...event, data: { ...event.data, sessionId: '<session>' } }
    : event;
  // Writing a remote tail through DSH's live Session.append() API gives each
  // event the local receipt time. The event time is local bookkeeping, not
  // conversation content, so it must not make the same lineage look forked
  // when the two PCs exchange snapshots. `ignorable` is an envelope-level
  // compatibility marker (in particular for plugin records) that DSH's batch
  // append API cannot carry, so its presence is not part of the lineage either.
  const { time: _localReceiptTime, ignorable: _ignorableMarker, ...lineage } = normalized;
  return normalizeComparableStrings(lineage);
}

/**
 * DSH appends a bare end-seed marker when a copied Session is closed/persisted.
 * It carries no conversation content and must not make an otherwise identical
 * lineage look like a brand-new snapshot.
 */
export function isBareEndSeed(event) {
  return event?.type === 'session/end-seed' && event?.data?.inherited !== true;
}

/** Per-event lineage transform; `null` means this event is ignored for lineage. */
export function lineageDigestEvent(event) {
  return isBareEndSeed(event) ? null : lineageEvent(event);
}

function lineageEvents(events) {
  return events.filter((event) => !isBareEndSeed(event)).map(lineageEvent);
}

/** Digest that treats delivery markers naming different local copies as the same lineage. */
export function lineageEventsDigest(events) {
  return canonicalJsonDigest(lineageEvents(events));
}

export function isLineagePrefix(prefix, full) {
  const normalizedPrefix = lineageEvents(prefix);
  const normalizedFull = lineageEvents(full);
  if (normalizedPrefix.length > normalizedFull.length) return false;
  for (let index = 0; index < normalizedPrefix.length; index += 1) {
    if (canonicalJson(normalizedPrefix[index]) !== canonicalJson(normalizedFull[index])) return false;
  }
  return true;
}

/**
 * Local display choices that DSH records as ordinary log events. They do not
 * change what was said in a conversation, so a title/model/preset change on
 * one PC must not be treated as a conversation fork. `session/end-seed` is
 * also local session bookkeeping rather than content.
 */
const LOCAL_UI_EVENT_TYPES = new Set([
  'session/title',
  'session/title-llm-request',
  'model/selection',
  'agent-preset/selected',
  'permission/preset',
  'sandbox/mode',
  'approval/policy',
]);

/** Per-event conversation-lineage transform; `null` means local-only metadata. */
export function conversationLineageEvent(event) {
  if (event?.type === 'session/end-seed'
    || event?.type === 'session-log-deepseek/delivery-accepted'
    || LOCAL_UI_EVENT_TYPES.has(event?.type)) return null;
  const { time: _localReceiptTime, ignorable: _ignorableMarker, ...withoutLocalEnvelope } = stripLocalSequenceFields(event);
  return normalizeComparableStrings(withoutLocalEnvelope);
}

/**
 * A UI-only event consumes one local seq number. Event payloads after that
 * point (surface ranges, delivery markers, etc.) may therefore carry different
 * seq numbers for the exact same conversation. Sequence bookkeeping is local
 * ordering metadata, not conversational content, so drop seq-like keys from
 * the classification view and compare the semantic event tree in log order.
 */
function stripLocalSequenceFields(value) {
  if (Array.isArray(value)) return value.map(stripLocalSequenceFields);
  if (value === null || typeof value !== 'object') return value;
  const result = {};
  for (const [key, child] of Object.entries(value)) {
    if (/seq/i.test(key)) continue;
    result[key] = stripLocalSequenceFields(child);
  }
  return result;
}

/**
 * Conversation-bearing portion of a session log. Used only to classify a
 * divergence: if two logs still describe the same conversation and differ
 * only in local UI events, creating a branch copy would be a false duplicate.
 * Never use this view as the payload for appending events: seq continuity is
 * checked against the real stored log and remains unchanged by this helper.
 */
export function conversationLineage(events) {
  const result = [];
  for (const event of events) {
    const normalized = conversationLineageEvent(event);
    if (normalized !== null) result.push(normalized);
  }
  return result;
}

export function conversationLineageDigest(events) {
  return canonicalJsonDigest(conversationLineage(events));
}

export function isConversationLineagePrefix(prefix, full) {
  const normalizedPrefix = conversationLineage(prefix);
  const normalizedFull = conversationLineage(full);
  if (normalizedPrefix.length > normalizedFull.length) return false;
  for (let index = 0; index < normalizedPrefix.length; index += 1) {
    if (canonicalJson(normalizedPrefix[index]) !== canonicalJson(normalizedFull[index])) return false;
  }
  return true;
}

/**
 * A session created by DSH can exist with only setup events (permission,
 * sandbox, approval and maybe a title) when the user opens a blank session and
 * never starts a conversation. Such shells are not user content and must not
 * be uploaded or copied to another PC. A draft or queued message is not yet
 * conversation history either; it starts syncing once DSH writes a real
 * user/assistant message event.
 */
export function hasConversationContent(events) {
  return events.some((event) => event?.type === 'user/message' || event?.type === 'assistant/message');
}

/**
 * Raw index in `full` immediately after the non-ignored events represented by
 * `prefix`. Use this instead of slicing by raw array lengths: DSH may have
 * appended bare end-seed markers to a local branch copy.
 */
export function lineagePrefixRawLength(prefix, full) {
  const normalizedPrefix = lineageEvents(prefix);
  if (!isLineagePrefix(prefix, full)) return -1;
  // A Session restored by DSH usually ends with its own bare end-seed marker.
  // That marker is not part of the lineage, but it is still a real event that
  // must not be copied a second time when remote events continue after it.
  // If both sides contain the same leading raw prefix, keep its complete raw
  // length (including trailing bare end-seed markers); otherwise fall back to
  // the index after the last lineage-bearing event.
  const leading = full.slice(0, prefix.length);
  if (leading.length === prefix.length) {
    let same = true;
    for (let index = 0; index < prefix.length; index += 1) {
      if (canonicalJson(lineageEvent(leading[index])) !== canonicalJson(lineageEvent(prefix[index]))) {
        same = false;
        break;
      }
    }
    if (same) return prefix.length;
  }
  if (normalizedPrefix.length === 0) return 0;
  let seen = 0;
  for (let index = 0; index < full.length; index += 1) {
    if (isBareEndSeed(full[index])) continue;
    seen += 1;
    if (seen === normalizedPrefix.length) return index + 1;
  }
  return -1;
}

/**
 * Tombstones are shared as latest-wins records so a later restore on one PC
 * overrides an older deletion seen from another PC.
 */
export function mergeTombstones(...maps) {
  const merged = {};
  const rank = (entry) => {
    const time = Date.parse(entry?.at);
    return Number.isFinite(time) ? time : 0;
  };
  for (const map of maps) {
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    for (const [sessionId, entry] of Object.entries(map)) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.state !== 'deleted' && entry.state !== 'restored') continue;
      if (!Object.hasOwn(merged, sessionId) || rank(entry) > rank(merged[sessionId])) {
        merged[sessionId] = entry;
      }
    }
  }
  return merged;
}

/** Whether the effective tombstone deletes this exact Session identity. */
export function tombstoneDeleted(tombstones, header) {
  const entry = tombstones?.[header?.id];
  if (!entry || entry.state !== 'deleted') return false;
  if (entry.createdAt !== undefined && header?.createdAt !== undefined && entry.createdAt !== header.createdAt) {
    return false;
  }
  return true;
}

/**
 * Whether the latest turn in a session snapshot has no closing `turn/end`.
 * Such snapshots are in-flight backups (for example, a sync taken while a
 * session is running or an upload interrupted by a network failure). DSH
 * synthesizes an interrupted tool result when it opens one of these, so
 * importing it as a completed session makes its history diverge from the
 * source session and can create a new branch copy on every sync.
 */
export function hasUnfinishedTurn(events) {
  let open = false;
  for (const event of events) {
    if (event?.type === 'turn/start') open = true;
    else if (event?.type === 'turn/end') open = false;
  }
  return open;
}

export function safeName(value, fallback = 'workspace') {
  const base = String(value ?? '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f<>:"/\\|?*]+/g, '-')
    .replace(/[. ]+$/g, '')
    .trim();
  return base && base !== '.' && base !== '..' ? base.slice(0, 80) : fallback;
}

/** Stable workspace key derived from the directory's final path segment. */
export function workspaceKeyForPath(workspacePath) {
  const resolved = path.resolve(workspacePath);
  const base = path.basename(resolved).normalize('NFC').toLowerCase() || 'root';
  return sha256Text(base).slice(0, 16);
}

export function encodeSessionFile(sessionId) {
  return `${Buffer.from(sessionId, 'utf8').toString('base64url')}.json`;
}

export function toIso(value = Date.now()) {
  return new Date(value).toISOString();
}

export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

export function newSessionId() {
  return `session-${randomUUID()}`;
}

const PLUGIN_RECORD_TYPE = /^plugin:[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/u;

/** DSH plugin records are written with `ignorable: true` by definition. */
export function isPluginRecordType(type) {
  return typeof type === 'string' && PLUGIN_RECORD_TYPE.test(type);
}

export function sanitizeMachineName(value) {
  const cleaned = String(value ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 80);
  return cleaned || 'PC';
}

export function defaultMachineName() {
  try {
    const host = String(osHostname()).split('.')[0].trim();
    return sanitizeMachineName(host || 'PC');
  } catch {
    return 'PC';
  }
}

function osHostname() {
  // Kept separate so tests can override `defaultMachineName` without touching os.
  return globalThis.process?.env?.COMPUTERNAME || 'PC';
}

export function attachmentHash(ref) {
  const id = String(ref?.attachmentId ?? '');
  const match = /^sha256:([0-9a-f]{64})$/i.exec(id);
  return match ? match[1].toLowerCase() : undefined;
}

export function attachmentKey(kind, ref) {
  return `${kind}:${ref.attachmentId}`;
}

/** Collect every { type: 'image' | 'file', attachment } block in a session log. */
export function collectAttachmentRefs(events) {
  const out = new Map();
  const visit = (value) => {
    if (value === null || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if ((value.type === 'image' || value.type === 'file') && value.attachment?.attachmentId) {
      const kind = value.type;
      const ref = value.attachment;
      const key = attachmentKey(kind, ref);
      if (!out.has(key)) out.set(key, { kind, ref });
    }
    for (const child of Object.values(value)) visit(child);
  };
  visit(events);
  return [...out.values()];
}

/**
 * Replace attachment references using maps keyed by kind and original id.
 * `maps.image` / `maps.file` are Map<oldAttachmentId, newRef>.
 */
export function rewriteAttachmentRefs(value, maps) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((item) => rewriteAttachmentRefs(item, maps));
  const output = {};
  const kind = value.type === 'image' || value.type === 'file' ? value.type : undefined;
  for (const [key, child] of Object.entries(value)) {
    if (key === 'attachment' && kind && child?.attachmentId) {
      const replacement = maps?.[kind]?.get(child.attachmentId);
      output[key] = replacement
        ? {
            ...replacement,
            ...(child.originalDimensions && !replacement.originalDimensions
              ? { originalDimensions: child.originalDimensions }
              : {}),
          }
        : rewriteAttachmentRefs(child, maps);
    } else {
      output[key] = rewriteAttachmentRefs(child, maps);
    }
  }
  return output;
}

export function isPathInside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function normalizeForCompare(value) {
  return path.resolve(value).replaceAll('\\', '/').replace(/\/+$/g, '').toLowerCase();
}
