/**
 * Streaming equivalents of the lineage/conversation comparisons in util.js.
 * Factories open a fresh event stream on each call, so a comparison can make
 * several bounded-memory passes without keeping either event array alive.
 */
import { canonicalJson, lineageDigestEvent, lineageEvent } from './util.js';

async function readNext(iterator, transform) {
  for (;;) {
    const result = await iterator.next();
    if (result.done) return { done: true };
    const normalized = transform(result.value);
    if (normalized !== null) return { done: false, value: normalized };
  }
}

/**
 * Compare normalized event streams pairwise until one ends or they diverge.
 * Returns which side is a normalized prefix of the other (or `equal`), plus
 * each side's normalized event count consumed up to that point.
 */
export async function compareNormalized(leftFactory, rightFactory, transform) {
  let leftIterator;
  let rightIterator;
  try {
    leftIterator = (await leftFactory())[Symbol.asyncIterator]();
    rightIterator = (await rightFactory())[Symbol.asyncIterator]();
    let leftCount = 0;
    let rightCount = 0;
    for (;;) {
      const left = await readNext(leftIterator, transform);
      if (left.done) {
        // Drain the right only far enough to know whether it is also complete.
        const right = await readNext(rightIterator, transform);
        if (right.done) return { relation: 'equal', leftCount, rightCount };
        return { relation: 'left-prefix', leftCount, rightCount };
      }
      const right = await readNext(rightIterator, transform);
      if (right.done) return { relation: 'right-prefix', leftCount, rightCount };
      leftCount += 1;
      rightCount += 1;
      if (canonicalJson(left.value) !== canonicalJson(right.value)) {
        return { relation: 'diverge', leftCount, rightCount };
      }
    }
  } finally {
    try { if (leftIterator?.return) await leftIterator.return(); } catch { /* best effort */ }
    try { if (rightIterator?.return) await rightIterator.return(); } catch { /* best effort */ }
  }
}

/**
 * Raw index in the full stream immediately after the normalized prefix
 * represented by a local stream. This is the streaming counterpart of
 * util.lineagePrefixRawLength(). The caller may pass the already-computed
 * normalized prefix count to avoid another pass over the local stream.
 */
export async function lineagePrefixRawLength(prefixFactory, fullFactory, {
  prefixRawCount,
  normalizedPrefixCount,
} = {}) {
  if (!Number.isSafeInteger(prefixRawCount) || prefixRawCount < 0) {
    throw new Error('lineagePrefixRawLength 需要 prefixRawCount');
  }
  // Fast path: the literal leading raw events are equivalent under lineage
  // normalization (including any trailing bare end-seed markers).
  if (prefixRawCount > 0) {
    let prefixIterator;
    let fullIterator;
    try {
      prefixIterator = (await prefixFactory())[Symbol.asyncIterator]();
      fullIterator = (await fullFactory())[Symbol.asyncIterator]();
      let same = true;
      for (let index = 0; index < prefixRawCount; index += 1) {
        const prefixNext = await prefixIterator.next();
        const fullNext = await fullIterator.next();
        if (prefixNext.done || fullNext.done) {
          same = false;
          break;
        }
        if (canonicalJson(lineageEvent(prefixNext.value)) !== canonicalJson(lineageEvent(fullNext.value))) {
          same = false;
          break;
        }
      }
      if (same) return prefixRawCount;
    } finally {
      try { if (prefixIterator?.return) await prefixIterator.return(); } catch { /* best effort */ }
      try { if (fullIterator?.return) await fullIterator.return(); } catch { /* best effort */ }
    }
  } else {
    return 0;
  }

  let normalizedTarget = normalizedPrefixCount;
  if (!Number.isSafeInteger(normalizedTarget) || normalizedTarget < 0) {
    let prefixIterator;
    try {
      prefixIterator = (await prefixFactory())[Symbol.asyncIterator]();
      normalizedTarget = 0;
      for (;;) {
        const next = await prefixIterator.next();
        if (next.done) break;
        if (lineageDigestEvent(next.value) !== null) normalizedTarget += 1;
      }
    } finally {
      try { if (prefixIterator?.return) await prefixIterator.return(); } catch { /* best effort */ }
    }
  }
  if (normalizedTarget === 0) return 0;

  let fullIterator;
  try {
    fullIterator = (await fullFactory())[Symbol.asyncIterator]();
    let rawIndex = 0;
    let normalizedSeen = 0;
    for (;;) {
      const next = await fullIterator.next();
      if (next.done) return -1;
      if (lineageDigestEvent(next.value) !== null) {
        normalizedSeen += 1;
        if (normalizedSeen === normalizedTarget) return rawIndex + 1;
      }
      rawIndex += 1;
    }
  } finally {
    try { if (fullIterator?.return) await fullIterator.return(); } catch { /* best effort */ }
  }
}
