// AGE co-payment entry-age Depends (CHAT_LIMIT_DEPENDS_ENABLED) through the real chat v1 service: offline, stub model, synthetic wording pages only.
// Why: chat holds no member ages, so a model "Yes" on a co-payment line the wording prints only from an entry age ("aged 61 years and above") is
// wrong for younger households. Code turns that Yes into a Depends lead naming the age; every other reply, and the flag off, stays byte-equal.
// "Keep" rows compare the flag-on reply with the flag-off reply of the same tree, so the flag-off reply is the base.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadTree } from './fixtures/chat-quality/clause-verdict-harness.mjs';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { copayEntryAge } from '../src/features/insurance-rules/limit-depends.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tree = await loadTree(ROOT);

const FILLER = { pageNumber: 1, text: 'Section A. Definitions.\nHospital means an institution with at least ten inpatient beds.\nSection B. General conditions apply to every claim.' };
const page = (n, text) => ({ pageNumber: n, text });
const COPAY_Q = 'Does a co-payment apply to our claims?';
const A1_PAGE = page(39, 'I. Co-payment: This policy is subject to co-payment of 10% of each and every claim amount for fresh as well as renewal policies for Insured Persons whose age at the time of entry is 61 years and above.');
// WHY both lines carry the co-pay word: the harness ranks only topic lines into the model call. The prod shape (second line without the word) is unit U1.
const A2_PAGE = page(39, 'I. Co-payment: This policy is subject to co-payment of 10% of each and every claim amount for fresh as well as renewal iii.\nThe co-payment applies for Insured Persons whose age at the time of entry is 61 years and above.');
const YES_ANSWER = 'Yes, a 10% co-payment applies to each and every claim for insured persons whose age at entry is 61 years and above.';
const FLAT_PAGE = page(6, 'Co-payment: a co-payment of 10% applies to each and every claim.');
const FLAT_ANSWER = 'Yes, a 10% co-payment applies to every claim.';
const rows = [
  { id: 'A1-one-line', expect: 'fire', age: 61, q: COPAY_Q, pages: [FILLER, A1_PAGE], answer: YES_ANSWER, picks: [/Co-payment/] },
  { id: 'A2-split-lines', expect: 'fire', age: 61, q: COPAY_Q, pages: [FILLER, A2_PAGE], answer: YES_ANSWER, picks: [/Co-payment/, /61 years/] },
  { id: 'A3-two-bands', expect: 'fire', age: 60, q: COPAY_Q, pages: [FILLER, page(6, 'Co-payment: a co-payment of 20% applies to each claim for Insured Persons aged 60 years and above at entry.')], answer: 'Yes, a 20% co-payment applies to each claim for insured persons aged 60 years and above.', picks: [/Co-payment/] },
  { id: 'K1-no-lead', mark: 'A 10% co-payment applies', expect: 'keep', q: COPAY_Q, pages: [FILLER, A1_PAGE], answer: 'A 10% co-payment applies to insured persons aged 61 years and above at entry.', picks: [/Co-payment/] },
  { id: 'K2-no-lead-no', mark: 'co-payment applies only', expect: 'keep', q: COPAY_Q, pages: [FILLER, A1_PAGE], answer: 'No, a co-payment applies only to insured persons aged 61 years and above at entry.', picks: [/Co-payment/] },
  { id: 'K3-flat', mark: 'applies to every claim', expect: 'keep', q: COPAY_Q, pages: [FILLER, FLAT_PAGE], answer: FLAT_ANSWER, picks: [/Co-payment/] },
  { id: 'K4-eligibility', mark: 'applies to every claim', expect: 'keep', q: COPAY_Q, pages: [FILLER, page(6, 'Co-payment: a co-payment of 10% applies to each and every claim.\nMinimum entry age 18 years and above for Insured Persons.')], answer: FLAT_ANSWER, picks: [/Co-payment/, /entry age/] },
  { id: 'K5-age-no-copay-cited', mark: 'applies to every claim', expect: 'keep', q: COPAY_Q, pages: [FILLER, FLAT_PAGE, page(8, 'Health check-up is available for Insured Persons aged 45 years and above.')], answer: FLAT_ANSWER, picks: [/Co-payment/] },
  { id: 'K6-room-question', expect: 'cap-yes', q: 'Is there a limit on room rent? How much per day?', pages: [FILLER, A1_PAGE, page(4, 'Room Rent: up to 1% of Sum Insured per day.')], answer: 'Yes, room rent is limited to 1% of the sum insured per day.', picks: [/Room Rent/, /Co-payment/] },
  { id: 'K7-flag-off', expect: 'keep', flagOff: true, q: COPAY_Q, pages: [FILLER, A1_PAGE], answer: YES_ANSWER, picks: [/Co-payment/] },
  { id: 'K8-story-question', expect: 'keep', q: 'My father is 62. Does a co-payment apply to our claims?', pages: [FILLER, A1_PAGE], answer: YES_ANSWER, picks: [/Co-payment/] },
];

const lead = answer => (/^\s*(yes|no|depends)\b/i.exec(String(answer ?? '')) ?? [])[1]?.toLowerCase() ?? null;
// Multi-cite stub: cites every fact whose value matches one of `picks` (the stock stub cites only one).
const multiAgent = row => settings => ({ async generate({ prompt }) {
  if (/canonical_question/.test(String(settings.instructions))) return { output: { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] }, totalUsage: { inputTokens: 50, outputTokens: 10 } };
  const hits = (parseRenderedReference(prompt).payload.facts ?? []).filter(fact => row.picks.some(pick => pick.test(String(fact.value))));
  if (hits.length === 0) return { output: { status: 'unknown', headline: 'x', answer: 'The documents do not say.', member: null, evidence: [], factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
  return { output: { status: 'extracted_unverified', headline: 'Answer from the documents.', member: null, evidence: [], answer: row.answer, factsUsed: hits.map(hit => hit.fact_id) }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
} });
async function ask(row, flagOn) {
  const env = { REVIEWED_TERMS_ENABLED: 'true', CHAT_CLAUSE_VERDICT_ENABLED: 'true', ...(flagOn ? { CHAT_LIMIT_DEPENDS_ENABLED: 'true' } : {}) };
  const res = await tree.createChat({ pages: row.pages, agent: multiAgent(row), env }).ask(row.q);
  return { res, answer: res.answer?.answer ?? '', card: res.answer?.card ?? null, error: res.error?.code ?? null };
}

for (const row of rows) {
  test(`AGE ${row.id}: ${row.expect === 'fire' ? 'Depends lead naming the age' : row.expect === 'cap-yes' ? 'code Yes lead' : 'reply unchanged'}`, async () => {
    const base = await ask(row, false);
    const on = await ask(row, !row.flagOff);
    if (row.expect === 'cap-yes') {
      // R28-1b: an unconditional room cap now gets the code Yes. lead (see #570 for a limit class).
      assert.equal(lead(on.answer), 'yes', on.answer);
      assert.equal(on.card?.verdict, 'covered');
      assert.ok(on.answer.includes('1% of Sum Insured'), on.answer);
    } else if (row.expect === 'fire') {
      // R28-1: code strips the model's own Yes/No on a limit question, so the base reply has no lead.
      assert.equal(lead(base.answer), null);
      assert.equal(lead(on.answer), 'depends');
      assert.ok(on.answer.includes(String(row.age)), on.answer);
      assert.doesNotMatch(on.answer, /^\s*yes\b/i);
      assert.ok(on.answer.includes(`aged ${row.age} or above at entry`), on.answer);
    } else {
      if (row.mark) assert.ok(base.answer.includes(row.mark), `model path not reached: ${base.answer}`);
      assert.equal(on.answer, base.answer);
      assert.equal(on.card?.verdict ?? null, base.card?.verdict ?? null);
    }
  });
}

const A2_LINES = [
  'I. Co-payment: This policy is subject to conditions of this policy co-payment of 10% of each and every claim amount for fresh as well as renewal iii.',
  'I f the amount to be claimed exceeds policies for Insured Persons whose age the Sum Insured under a single at the time of entry is 61 years and above. policy,',
];
test('AGE U1: the two split prod lines give age 61', () => {
  const found = copayEntryAge(A2_LINES);
  assert.equal(found?.kind, 'age');
  assert.equal(found?.age, 61);
});
test('AGE U2: a flat co-payment line gives null', () => assert.equal(copayEntryAge(['Co-payment of 10% on every claim.']), null));
test('AGE U3: an eligibility entry-age line gives null', () => assert.equal(copayEntryAge(['Co-payment of 10% on every claim.', 'Minimum entry age 18 years and above.']), null));
test('AGE U4: an age line with no co-pay line cited gives null', () => assert.equal(copayEntryAge(['Insured Persons aged 61 years and above get a free check-up.']), null));
test('AGE U5: an age below 18 gives null', () => assert.equal(copayEntryAge(['Co-payment applies to Insured Persons aged 5 years and above.']), null));
