import test from 'node:test';
import assert from 'node:assert/strict';
import { POLICY_FACT_KEYS } from '../src/contracts/policy-facts.js';
import { FACT_LINE_NAME, buildDeterministicAnswer } from '../src/features/insurance-rules/chat-answer.js';
import { formatFactValue } from '../src/features/insurance-rules/fact-format.js';
import { guardTurnAnswer } from '../src/backend/services/chat-answer-card.js';

// W5: a deterministic fact line is code, not model text, and must never be dropped by the answer guard. Every registry key is rendered
// through the real template with a synthetic value and guarded as chat guards it (the fact's quote plus formatted value as evidence).
const SAMPLE = {
  money: { amountMinor: 50000000 }, date: { iso: '2026-11-01' }, date_range: { startIso: '2026-11-01', endIso: '2027-10-31' }, duration: { days: 30 },
  percent: { bp: 1000 }, number: { n: 2 }, enum: { value: 'single_private_room' }, bool: { value: true }, text: { text: 'Synthetic term text.' },
};
const TIERS = [['own_pdf', 'extracted_unverified'], ['ida_wording', 'extracted_unverified'], ['ida_wording', 'reviewed_reference'], ['user_declaration', 'user_confirmed']];

test('W5: every registry fact line is released by the answer guard, for every tier label', () => {
  const dropped = [];
  for (const entry of POLICY_FACT_KEYS) {
    const value = SAMPLE[entry.type];
    const valueText = formatFactValue(entry.type, value);
    if (valueText === null) continue;
    for (const [sourceTier, status] of TIERS) {
      const fact = { factKey: entry.key, entry, status, value, sourceIds: [`row-${entry.key}`], sourceTier, checkWithInsurer: false };
      const { text, usedFacts } = buildDeterministicAnswer({ intent: 'fact_question', factKeys: [entry.key], primaryKeys: [entry.key], facts: [fact] });
      assert.equal(usedFacts.length, 1, entry.key);
      const guarded = guardTurnAnswer({ status: 'evidence_found', text, wording: [], facts: [{ factId: `row-${entry.key}`, factKey: entry.key, status, tier: sourceTier, page: 1, quote: `Synthetic quote ${valueText}`, valueText }] });
      if (!guarded.released) dropped.push(`${entry.key} [${sourceTier}|${status}] ${guarded.failedChecks.join(',')}: ${text}`);
    }
  }
  assert.deepEqual(dropped, []);
});

test('W5: the free look line leads with its statement name, and the name map only holds registry keys', () => {
  const entry = POLICY_FACT_KEYS.find((item) => item.key === 'free_look_period');
  const fact = { factKey: entry.key, entry, status: 'extracted_unverified', value: { days: 30 }, sourceIds: ['row-fl'], sourceTier: 'own_pdf', checkWithInsurer: false };
  const { text } = buildDeterministicAnswer({ intent: 'fact_question', factKeys: [entry.key], primaryKeys: [entry.key], facts: [fact] });
  assert.match(text, /^- Free look period: 30 days \(/);
  assert.doesNotMatch(text, /you have/i);
  for (const key of Object.keys(FACT_LINE_NAME)) assert.ok(POLICY_FACT_KEYS.some((item) => item.key === key), key);
});
