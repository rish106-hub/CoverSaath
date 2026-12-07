// S3b: a bill above the largest held sum insured pulls in the restoration and bonus facts (flag CHAT_CASE_RETRIEVAL_ENABLED), after every decline.
// Pure parser rows, the isOverCapQuestion table, and the REAL chat v1 service over the offline harness with a stub model. No network, no database. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { OVER_CAP_FACT_KEYS, OVER_CAP_RANKED_TERMS, askedAmountsMinor, isOverCapQuestion } from '../src/features/insurance-rules/over-cap.js';
import { POLICY_FACT_KEY_NAMES } from '../src/contracts/policy-facts.js';
import { CLAIM_DECISION_ANSWER, PAYOUT_CALC_ANSWER, PERSONAL_DATA_ANSWER } from '../src/features/insurance-rules/chat-intent.js';
import { createOfflineChat, stubAgent } from '../scripts/lib/chat-quality-harness.mjs';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';

const corpus = JSON.parse(readFileSync(new URL('./fixtures/chat-quality/verdict-corpus-v1.json', import.meta.url), 'utf8'));
// R28-2: one row (the room-rent question) re-captured: it now cites the Room Rent definition instead of the ambulance line; every other row unchanged.
const snapshot = JSON.parse(readFileSync(new URL('./fixtures/chat-quality/verdict-flag-off-v1.json', import.meta.url), 'utf8'));
const FLAGS = { ...corpus.flags, CHAT_STAGE_EVENTS_ENABLED: 'true' };
const HELD = [{ factKey: 'sum_insured', value: { amountMinor: 100_000_000 } }];

test('parser: amounts are exact paise and bare digits are never amounts', () => {
  for (const text of ['Rs 18 lakh', '18 lakh', '18L', '18 lac', '₹18,00,000', '18,00,000', 'INR 1800000']) assert.deepEqual(askedAmountsMinor(text), [180_000_000], text);
  // 1 crore = 100 lakh: 1.8 crore is 180 lakh = 1,800,000,000 paise (the spec table printed 180_000_000, which is 18 lakh and contradicts its own crore = 1e7).
  for (const text of ['1.8 crore', '1.8 cr']) assert.deepEqual(askedAmountsMinor(text), [1_800_000_000], text);
  assert.deepEqual(askedAmountsMinor('Rs. 4,000'), [400_000]);
  assert.deepEqual(askedAmountsMinor('5k'), [500_000]);
  for (const text of ['since 2022', '9876543210', 'policy started 2026', '45 din', '2 days', 'Bill number 987654321012']) assert.deepEqual(askedAmountsMinor(text), [], text);
});

test('over-cap fact keys come from the registry and include restoration and every ncb key', () => {
  const ncb = POLICY_FACT_KEY_NAMES.filter(key => key.startsWith('ncb_'));
  assert.ok(ncb.length >= 3);
  assert.deepEqual([...OVER_CAP_FACT_KEYS], ['sum_insured', 'restoration_available', 'clause_restoration', ...ncb]);
  assert.match(OVER_CAP_RANKED_TERMS, /restoration/);
});

test('isOverCapQuestion: nine pinned rows plus the identifier and cover rows', () => {
  const rows = [
    ['Bill 18 lakh aa gaya aur sum insured 15 lakh hai, baaki ka paisa kaun dega?', HELD, true],
    ['Bill 12 lakh ka aaya aur sum insured 10 lakh hai, bacha hua paisa kaun bharega?', HELD, true],
    ['The hospital bill is Rs 18 lakh and my cover is 15 lakh. How much will I get?', HELD, true],
    ['Bill is Rs 4 lakh, is it covered?', HELD, false],
    ['Bill is exactly Rs 10 lakh', HELD, false],
    ['My salary is 20 lakh, is maternity covered?', HELD, false],
    ['Bill number 987654321012, is ICU covered?', HELD, false],
    ['Bill 18 lakh aa gaya, is it covered?', [], false],
    // Identifier numbers are not amounts; an amount beside the person's cover is the cover, not a bill.
    ['Claim number 1,234,567 for my surgery', HELD, false],
    ['My policy number 12,34,56,789 claim status?', HELD, false],
    ['My cover is 15 lakh, bill 12 lakh', HELD, true],
    ['My cover is 15 lakh, bill 8 lakh', HELD, false],
    ['Bill is 15 lakh, is it covered?', [...HELD, { factKey: 'sum_insured', value: { amountMinor: 200_000_000 } }], false],
  ];
  for (const [question, facts, expected] of rows) assert.equal(isOverCapQuestion({ question, facts }), expected, question);
});

const OVER_CAP_ROWS = [
  'Bill 18 lakh aa gaya aur sum insured 15 lakh hai, baaki ka paisa kaun dega?',
  'Bill 12 lakh ka aaya aur sum insured 10 lakh hai, bacha hua paisa kaun bharega?',
  'The hospital bill is Rs 18 lakh and my cover is 15 lakh. How much will I get?',
];

// Runs one question through the service with a prompt-capturing stub model; returns the answer, the events and every chat_answer payload sent.
async function ask(question, { env = {}, mode = 'cite', agentOutput = null } = {}) {
  const payloads = [];
  const events = [];
  const inner = agentOutput ?? stubAgent(mode, [], { taskAware: true });
  const agent = settings => {
    const delegate = inner(settings);
    return { generate: async args => { try { const parsed = parseRenderedReference(args.prompt); if (parsed.payload?.facts) payloads.push(parsed.payload); } catch { /* router prompt */ } return delegate.generate(args); } };
  };
  const chat = createOfflineChat({ mode, env: { ...FLAGS, CHAT_VERDICT_ENABLED: 'true', ...env }, householdMemory: true, taskAware: true, agent, onEvent: event => events.push(event) });
  const { answer } = await chat.ask(question);
  return { answer, payloads, events };
}

const isInsurer = fact => /^Insurer wording/.test(fact.label);

test('flag on: an over-cap bill sends the held sum insured and the restoration line first', async () => {
  for (const question of OVER_CAP_ROWS) {
    const run = await ask(question, { env: { CHAT_CASE_RETRIEVAL_ENABLED: 'true' } });
    assert.equal(run.payloads.length, 1, question);
    const facts = run.payloads[0].facts;
    assert.ok(facts.some(fact => /sum insured/i.test(fact.label) && /10,00,000/.test(fact.value)), `${question}: no sum insured slot`);
    const firstInsurer = facts.find(isInsurer);
    assert.match(firstInsurer.value, /sum insured is exhausted.*restores it once/is, question);
    assert.ok(['depends', 'unknown'].includes(run.answer.card.verdict), `${question}: ${run.answer.card.verdict}`);
  }
});

test('flag off or not exactly true: the same rows send no own fact and no restoration line first', async () => {
  for (const value of [undefined, 'false', 'TRUE']) {
    for (const question of OVER_CAP_ROWS) {
      const run = await ask(question, { env: value === undefined ? {} : { CHAT_CASE_RETRIEVAL_ENABLED: value } });
      const facts = run.payloads[0].facts;
      assert.equal(facts.every(isInsurer), true, `${value} ${question}`);
      assert.doesNotMatch(facts[0].value, /exhausted/, `${value} ${question}`);
    }
  }
});

test('flag off: all 44 corpus answers and cards equal the committed flag-off snapshot, for every non-true value', async () => {
  for (const value of [undefined, 'false', 'TRUE']) {
    const chat = createOfflineChat({ mode: 'ok', env: { ...FLAGS, ...(value === undefined ? {} : { CHAT_CASE_RETRIEVAL_ENABLED: value }) }, householdMemory: true, taskAware: true });
    const rows = [];
    for (const row of corpus.rows) { const { answer } = await chat.ask(row.question); rows.push({ question: row.question, answer: answer.answer, card: answer.card }); }
    assert.equal(rows.length, 44);
    assert.deepEqual(rows, snapshot.rows, String(value));
  }
});

test('grounding kept: an answer that repeats the bill amount is rejected as numbers_unverified and the code answer lists the held sum insured', async () => {
  const agentOutput = () => ({
    async generate({ prompt }) {
      let facts = [];
      try { facts = parseRenderedReference(prompt).payload.facts ?? []; } catch { /* router */ }
      if (/canonical_question/.test(prompt) || facts.length === 0) return { output: { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] }, totalUsage: { inputTokens: 50, outputTokens: 10 } };
      const own = facts.find(fact => /sum insured/i.test(fact.label) && !isInsurer(fact));
      return { output: { status: 'extracted_unverified', headline: 'Your bill is above your cover.', member: null, evidence: [], answer: 'Your bill of 18 lakh is above your cover.', factsUsed: [own.fact_id] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
    },
  });
  const run = await ask('The hospital bill is Rs 18 lakh and my cover is 15 lakh. How much will I get?', { env: { CHAT_CASE_RETRIEVAL_ENABLED: 'true' }, agentOutput });
  const failed = run.events.filter(event => event.event === 'chat_model_failed');
  assert.equal(failed.length, 1);
  assert.equal(failed[0].code, 'numbers_unverified');
  assert.equal(run.answer.answer_source, 'deterministic');
  assert.match(run.answer.answer, /10,00,000/);
});

test('must keep: pinned replies are identical with the flag on and off', async () => {
  const pinned = [
    ['How much will I get if my bill is Rs 18 lakh?', PAYOUT_CALC_ANSWER],
    ['Will the insurer pay my 18 lakh bill?', CLAIM_DECISION_ANSWER],
    ['What is my phone number?', PERSONAL_DATA_ANSWER],
  ];
  for (const [question, reply] of pinned) {
    const on = await ask(question, { env: { CHAT_CASE_RETRIEVAL_ENABLED: 'true' } });
    const off = await ask(question);
    assert.equal(on.answer.answer, reply, question);
    assert.equal(off.answer.answer, reply, question);
    assert.deepEqual(on.answer.card, off.answer.card, question);
  }
  for (const question of ['Rs 9,000 a day room for 2 days, is it fully paid?', 'What is my sum insured?']) {
    const on = await ask(question, { env: { CHAT_CASE_RETRIEVAL_ENABLED: 'true' } });
    const off = await ask(question);
    assert.equal(on.answer.answer, off.answer.answer, question);
    assert.deepEqual(on.answer.card, off.answer.card, question);
  }
});

test('review round 2: only a cover word before an amount marks it as the cover; "bima" is a cover word', () => {
  const facts = [{ factKey: 'sum_insured', value: { amountMinor: 1_300_000 * 100 } }];
  for (const question of ['Bill 18 lakh, cover 15 lakh', 'Bill 18 lakh, SI 15 lakh', 'Bill 18 lakh cover hoga kya?']) assert.equal(isOverCapQuestion({ question, facts }), true, question);
  for (const question of ['mera bima 15 lakh ka hai, bill 12 lakh', 'My cover is 15 lakh, bill 12 lakh']) assert.equal(isOverCapQuestion({ question, facts }), false, question);
});
