import assert from 'node:assert/strict';
import test from 'node:test';
import { compareNormalized, lineagePrefixRawLength } from '../lib/session-compare.js';
import {
  conversationLineageEvent,
  isConversationLineagePrefix,
  isLineagePrefix,
  lineageDigestEvent,
  lineagePrefixRawLength as legacyLineagePrefixRawLength,
} from '../lib/util.js';

function iterableFactory(events) {
  return () => (async function* () { yield* events; })();
}

function event(seq, type = 'user/message', extra = {}) {
  return { type, seq, time: 100 + seq, data: { text: `event-${seq}`, ...extra.data }, ...extra };
}

test('compareNormalized classifies every prefix direction like util.js', async () => {
  const base = [event(0), event(1), event(2), event(3)];
  const cases = [
    [base.slice(0, 2), base],
    [base, base.slice(0, 2)],
    [base, base],
    [[event(0), event(9)], [event(0), event(2)]],
    [[], base],
    [base, []],
  ];
  for (const [left, right] of cases) {
    const result = await compareNormalized(
      iterableFactory(left), iterableFactory(right), lineageDigestEvent,
    );
    const leftPrefix = isLineagePrefix(left, right);
    const rightPrefix = isLineagePrefix(right, left);
    if (leftPrefix && rightPrefix) assert.equal(result.relation, 'equal');
    else if (leftPrefix) assert.equal(result.relation, 'left-prefix');
    else if (rightPrefix) assert.equal(result.relation, 'right-prefix');
    else assert.equal(result.relation, 'diverge');
  }
});

test('streaming lineage boundary matches the legacy helper with bare end-seeds and local timestamps', async () => {
  const bare = { type: 'session/end-seed', seq: 2, time: 3, data: {} };
  const cases = [
    {
      prefix: [event(0), event(1)],
      full: [event(0), event(1), event(2)],
    },
    {
      prefix: [event(0), event(1), bare],
      full: [event(0), event(1), event(2)],
    },
    {
      prefix: [event(0), event(1)],
      full: [event(0), event(1), { ...bare, seq: 2, data: { inherited: false } }, event(3)],
    },
    {
      // Same lineage content, different local receipt time.
      prefix: [event(0), { ...event(1), time: 99999 }],
      full: [event(0), event(1), event(2)],
    },
    {
      // Delivery markers naming different local copies normalize identically.
      prefix: [
        event(0),
        {
          type: 'session-log-deepseek/delivery-accepted',
          seq: 1,
          time: 1,
          data: { sessionFormatVersion: 4, sessionId: 'session-a' },
        },
      ],
      full: [
        event(0),
        {
          type: 'session-log-deepseek/delivery-accepted',
          seq: 1,
          time: 2,
          data: { sessionFormatVersion: 4, sessionId: 'session-b' },
        },
        event(2),
      ],
    },
    {
      prefix: [bare],
      full: [bare, event(1)],
    },
  ];
  for (const [index, { prefix, full }] of cases.entries()) {
    assert.equal(isLineagePrefix(prefix, full), true, `case ${index} must be a lineage prefix`);
    const relation = await compareNormalized(
      iterableFactory(prefix), iterableFactory(full), lineageDigestEvent,
    );
    assert.ok(relation.relation === 'left-prefix' || relation.relation === 'equal', `case ${index}: ${relation.relation}`);
    const expected = legacyLineagePrefixRawLength(prefix, full);
    const actual = await lineagePrefixRawLength(
      iterableFactory(prefix), iterableFactory(full), {
        prefixRawCount: prefix.length,
        normalizedPrefixCount: relation.leftCount,
      },
    );
    assert.equal(actual, expected, `case ${index}`);
  }
});

test('conversation comparison ignores UI-only events but still detects divergence', async () => {
  const base = [event(0), event(1, 'assistant/message')];
  const uiOnly = [event(0, 'session/title', { data: { title: 'renamed' } }), ...base];
  const prefixOnly = [event(0)];
  assert.equal(isConversationLineagePrefix(base, uiOnly), true);
  assert.equal(isConversationLineagePrefix(uiOnly, base), true);
  const uiCompare = await compareNormalized(
    iterableFactory(base), iterableFactory(uiOnly), conversationLineageEvent,
  );
  assert.equal(uiCompare.relation, 'equal');
  const prefixCompare = await compareNormalized(
    iterableFactory(prefixOnly), iterableFactory(base), conversationLineageEvent,
  );
  assert.equal(prefixCompare.relation, 'left-prefix');
  assert.equal(isConversationLineagePrefix(prefixOnly, base), true);
  const divergedLeft = [event(0), event(5)];
  const divergedRight = [event(0), event(2)];
  assert.equal(isConversationLineagePrefix(divergedLeft, divergedRight), false);
  const divergedCompare = await compareNormalized(
    iterableFactory(divergedLeft), iterableFactory(divergedRight), conversationLineageEvent,
  );
  assert.equal(divergedCompare.relation, 'diverge');
});
