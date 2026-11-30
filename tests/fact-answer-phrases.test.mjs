import test from 'node:test';
import assert from 'node:assert/strict';
import { POLICY_FACT_KEYS, getPolicyFactKey } from '../src/contracts/policy-facts.js';
import { buildDeterministicAnswer } from '../src/features/insurance-rules/chat-answer.js';
import { PHRASED_FACT_KEYS, factAnswerPhrase } from '../src/features/insurance-rules/fact-answer-phrases.js';
import { formatFactValue } from '../src/features/insurance-rules/fact-format.js';
import { guardTurnAnswer, splitAnswerText } from '../src/backend/services/chat-answer-card.js';

// T3.6b: a deterministic fact line says the answer first and never repeats the question. Synthetic values only; no database, no model.
const SAMPLE = {
  money: { amountMinor: 50000000 }, date: { iso: '2026-11-01' }, date_range: { startIso: '2026-11-01', endIso: '2027-10-31' }, duration: { days: 30 },
  percent: { bp: 1000 }, number: { n: 2 }, enum: { value: 'single_private_room' }, bool: { value: true }, text: { text: 'Synthetic term text.' },
};
const factOf = (key, value, extra = {}) => {
  const entry = getPolicyFactKey(key);
  return { factKey: key, entry, status: 'extracted_unverified', value: value ?? SAMPLE[entry.type], sourceIds: [`row-${key}`], sourceTier: 'own_pdf', checkWithInsurer: false, holdingId: 'h', ...extra };
};
const days = count => ({ days: count });

test('waiting_ped: whole years are shown beside the days, other day counts show no years', () => {
  assert.equal(factAnswerPhrase(factOf('waiting_ped', days(1095))), '1095 days (3 years) waiting period for pre-existing diseases.');
  assert.equal(factAnswerPhrase(factOf('waiting_ped', days(365))), '365 days (1 year) waiting period for pre-existing diseases.');
  const odd = factAnswerPhrase(factOf('waiting_ped', days(1000)));
  assert.equal(odd, '1000 days waiting period for pre-existing diseases.');
  assert.doesNotMatch(odd, /years/);
});

test('waiting_initial, sum insured and room rent phrases', () => {
  assert.equal(factAnswerPhrase(factOf('waiting_initial', days(30))), '30 days initial waiting period.');
  assert.equal(factAnswerPhrase(factOf('sum_insured', { amountMinor: 50000000 })), 'Sum insured: INR 5,00,000.');
  assert.equal(factAnswerPhrase(factOf('base_sum_insured', { amountMinor: 50000000 }, { entry: getPolicyFactKey('sum_insured') })), 'Sum insured: INR 5,00,000.');
  assert.equal(factAnswerPhrase(factOf('room_rent_text', { text: 'Single private AC room' })), 'Room rent: Single private AC room.');
  assert.equal(factAnswerPhrase(factOf('room_rent', { text: 'At actuals' }, { entry: getPolicyFactKey('room_rent_text') })), 'Room rent: At actuals.');
});

test('O4: a yes/no day-one question on a waiting period leads with No', () => {
  const question = 'Are pre-existing illnesses covered from day one?';
  assert.equal(factAnswerPhrase(factOf('waiting_ped', days(1095)), { question }), 'No: 1095 days (3 years) waiting period for pre-existing diseases.');
  assert.equal(factAnswerPhrase(factOf('waiting_ped', days(1095)), { question: 'How long is the PED wait?' }), '1095 days (3 years) waiting period for pre-existing diseases.');
  assert.equal(factAnswerPhrase(factOf('waiting_ped', days(0)), { question }), '0 days waiting period for pre-existing diseases.', 'no waiting period: no polarity word');
  const built = buildDeterministicAnswer({ intent: 'fact_question', factKeys: ['waiting_ped'], primaryKeys: ['waiting_ped'], facts: [factOf('waiting_ped', days(1095))], question });
  assert.match(splitAnswerText(built.text).headline, /^No: 1095 days/);
});

test('O1 and O5: the headline is a statement, not the question and not a registry label', () => {
  const labels = new Set(POLICY_FACT_KEYS.map(entry => entry.label));
  for (const [key, count] of [['waiting_ped', days(1095)], ['waiting_initial', days(30)], ['free_look_period', days(30)]]) {
    const built = buildDeterministicAnswer({ intent: 'fact_question', factKeys: [key], primaryKeys: [key], facts: [factOf(key, count)] });
    const { headline } = splitAnswerText(built.text);
    assert.ok(!headline.endsWith('?'), headline);
    assert.ok(![...labels].some(label => headline.includes(label)), headline);
    assert.ok(!built.text.startsWith('- '), built.text);
  }
});

test('every registry key has a phrase, and the phrase holds exactly the fact value (no new number)', () => {
  const missing = POLICY_FACT_KEYS.map(entry => entry.key).filter(key => !PHRASED_FACT_KEYS.includes(key));
  assert.deepEqual(missing, []);
  for (const entry of POLICY_FACT_KEYS) {
    const value = SAMPLE[entry.type];
    const valueText = formatFactValue(entry.type, value);
    const phrase = factAnswerPhrase(factOf(entry.key, value));
    assert.ok(phrase.includes(valueText), `${entry.key}: ${phrase}`);
    assert.ok(phrase.endsWith('.'), phrase);
    assert.ok(!phrase.includes('?'), phrase);
    const digits = text => (text.match(/\d+/g) ?? []).join(' ');
    assert.equal(digits(phrase), digits(valueText), `${entry.key}: ${phrase}`);
  }
});

test('a phrase is released by the answer guard for every tier (headline numbers are grounded, years included)', () => {
  const tiers = [['own_pdf', 'extracted_unverified'], ['ida_wording', 'extracted_unverified'], ['ida_wording', 'reviewed_reference'], ['user_declaration', 'user_confirmed']];
  const cases = [['waiting_ped', days(1095), 'Are pre-existing illnesses covered from day one?'], ['waiting_ped', days(1095), ''], ['waiting_initial', days(30), ''], ['sum_insured', SAMPLE.money, '']];
  for (const [key, value, question] of cases) {
    for (const [sourceTier, status] of tiers) {
      const fact = factOf(key, value, { sourceTier, status });
      const { text } = buildDeterministicAnswer({ intent: 'fact_question', factKeys: [key], primaryKeys: [key], facts: [fact], question });
      const valueText = formatFactValue(fact.entry.type, value);
      const guarded = guardTurnAnswer({ status: 'evidence_found', text, wording: [], facts: [{ factId: `row-${key}`, factKey: key, status, tier: sourceTier, page: 1, quote: `Synthetic quote ${valueText}`, valueText }] });
      assert.ok(guarded.released, `${key} ${sourceTier}|${status}: ${guarded.failedChecks.join(',')} ${text}`);
    }
  }
});
