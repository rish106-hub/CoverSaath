// VQ1 limit Depends lead (CHAT_LIMIT_DEPENDS_ENABLED) through the real chat v1 service: offline, stub model, synthetic wording pages only.
// Why: a limit question ("Is there a limit on room rent?", "Does a co-payment apply?") whose cited insurer line defers to the schedule, a named plan or a
// zone/tier gets a code Depends lead with a reason; every other shape, and the flag off, must stay byte-equal to today's reply, and code must never add a Yes or No.
// "Keep" rows compare the flag-on reply with the flag-off reply of the same tree, so the flag-off reply is the base.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadTree } from './fixtures/chat-quality/clause-verdict-harness.mjs';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { classifyChatMessage } from '../src/features/insurance-rules/chat-intent.js';
import { needsRouter } from '../src/features/insurance-rules/chat-router.js';
import { isLimitAsk, limitDependsReason } from '../src/features/insurance-rules/limit-depends.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tree = await loadTree(ROOT);

const FILLER = { pageNumber: 1, text: 'Section A. Definitions.\nHospital means an institution with at least ten inpatient beds.\nSection B. General conditions apply to every claim.' };
const page = (n, text) => ({ pageNumber: n, text });
const ROOM_Q = 'Is there a limit on room rent? How much per day?';
const COPAY_Q = 'Does a co-payment apply to our claims?';
const rows = [
  { id: 'F1-schedule', expect: 'fire', q: ROOM_Q, pages: [FILLER, page(4, 'Room Rent: Room and boarding expenses up to a Single Private room or as specified in the Policy Schedule.')], answer: 'The plan wording covers room and boarding up to a Single Private room or as specified in the Policy Schedule.', pick: /Policy Schedule/ },
  { id: 'F2-plan', expect: 'fire', q: ROOM_Q, pages: [FILLER, page(4, 'Room Rent up to a Single Private AC room in all the plans except twin sharing room for Silver and Bronze Plan.')], answer: 'The plan wording covers room rent up to a Single Private AC room, or a twin sharing room for Silver and Bronze Plan.', pick: /Silver and Bronze/ },
  { id: 'F3-tier', expect: 'fire', q: COPAY_Q, pages: [FILLER, page(6, 'Co-payment of 15% applies if an Insured Person from Zone 3 takes treatment in a Zone 1 city.')], answer: 'A 15% co-payment applies when treatment is taken in a higher zone city than the policy zone.', pick: /Zone 3/ },
  { id: 'F4-copay-is-there', expect: 'fire', q: 'Is there a co-payment?', pages: [FILLER, page(6, 'Co-payment: the co-payment percentage, if any, as stated in the Policy Schedule shall apply to each claim.')], answer: 'The plan wording applies a co-payment percentage if one is stated in the Policy Schedule.', pick: /Policy Schedule/ },
  { id: 'K1-model-yes', expect: 'keep', q: ROOM_Q, pages: [FILLER, page(4, 'Room Rent: up to 1% of Sum Insured per day or as specified in the Policy Schedule.')], answer: 'Yes, room rent is limited to 1% of the sum insured per day.', pick: /1% of Sum Insured/ },
  { id: 'K2-model-no', expect: 'keep', q: COPAY_Q, pages: [FILLER, page(6, 'Co-payment: any co-payment shall be as specified in the Policy Schedule.')], answer: 'No, the wording prints no co-payment percentage.', pick: /Policy Schedule/ },
  { id: 'K3-no-marker', expect: 'keep', q: ROOM_Q, pages: [FILLER, page(4, 'Room Rent: Actuals up to Sum Insured.')], answer: 'Room rent is paid at actuals up to the sum insured.', pick: /Actuals/ },
  { id: 'K4-lowercase-plan', expect: 'keep', q: ROOM_Q, pages: [FILLER, page(4, 'Room Rent up to a Single Private room for this plan.')], answer: 'Room rent is covered up to a Single Private room.', pick: /this plan/ },
  { id: 'K5-icu-shape', expect: 'keep', q: 'Is there a limit on room rent for ICU?', pages: [FILLER, page(4, 'ICU charges up to 2% of Sum Insured per day or as specified in the Policy Schedule.')], answer: 'ICU charges are covered up to 2% of the sum insured per day.', pick: /ICU charges/ },
  { id: 'K6-value-question', expect: 'keep', q: 'What is the co-payment for senior citizens?', pages: [FILLER, page(6, 'Co-payment: as specified in the Policy Schedule for Insured Persons aged 61 years and above.')], answer: 'The co-payment for older members is as printed in the Policy Schedule.', pick: /Policy Schedule/ },
  { id: 'K7-verdict-question', expect: 'keep', q: 'Is room rent covered?', pages: [FILLER, page(4, 'Room Rent: Room and boarding expenses up to a Single Private room or as specified in the Policy Schedule.')], answer: 'The plan wording covers room and boarding up to a Single Private room or as specified in the Policy Schedule.', pick: /Policy Schedule/ },
  { id: 'K8-two-asks', expect: 'keep', q: 'Does a co-payment apply to our claims? Is maternity covered?', pages: [FILLER, page(6, 'Co-payment: as specified in the Policy Schedule.')], answer: 'Any co-payment is as specified in the Policy Schedule.', pick: /Policy Schedule/ },
  { id: 'K9-story-first', expect: 'keep', q: 'My father is 62. Does a co-payment apply to our claims?', pages: [FILLER, page(6, 'Co-payment: as specified in the Policy Schedule.')], answer: 'Any co-payment is as specified in the Policy Schedule.', pick: /Policy Schedule/ },
  { id: 'K10-deductible', expect: 'keep', q: 'Is there a deductible?', pages: [FILLER, page(6, 'Deductible: as specified in the Policy Schedule.')], answer: 'Any deductible is as specified in the Policy Schedule.', pick: /Deductible/ },
  { id: 'K11-hinglish', expect: 'keep', q: 'Kya room rent ki limit hai?', pages: [FILLER, page(4, 'Room Rent: up to a Single Private room or as specified in the Policy Schedule.')], answer: 'Room rent is covered up to a Single Private room or as specified in the Policy Schedule.', pick: /Policy Schedule/ },
  { id: 'K12-model-unknown', expect: 'keep', q: ROOM_Q, pages: [FILLER, page(4, 'Room Rent: as specified in the Policy Schedule.')], answer: null, pick: /Policy Schedule/ },
  { id: 'K13-waiting', expect: 'keep', q: 'Is there a waiting period for cataract surgery? How long?', pages: [FILLER, page(9, 'Specified disease waiting period: as specified in the Policy Schedule, for the following: a. Cataract.')], answer: 'The waiting period for cataract is as specified in the Policy Schedule.', pick: /Cataract/ },
  { id: 'K14-age-only-L1', expect: 'keep', q: COPAY_Q, pages: [FILLER, page(6, 'Co-payment of 20% applies to Insured Persons aged 61 years and above.')], answer: 'A 20% co-payment applies to members aged 61 years and above.', pick: /aged 61/ },
  { id: 'K15-yes-no-punct', expect: 'keep', q: COPAY_Q, pages: [FILLER, page(6, 'Co-payment of 10% applies if an Insured Person from Zone 2 takes treatment in a Zone 1 city.')], answer: 'Yes - a 10% co-payment applies for treatment in a higher zone city.', pick: /Zone 2/ },
  { id: 'K16-flag-off', expect: 'keep', flagOff: true, q: ROOM_Q, pages: [FILLER, page(4, 'Room Rent: Room and boarding expenses up to a Single Private room or as specified in the Policy Schedule.')], answer: 'The plan wording covers room and boarding up to a Single Private room or as specified in the Policy Schedule.', pick: /Policy Schedule/ },
  { id: 'K18-pro-rata', expect: 'cap-yes', q: ROOM_Q, pages: [FILLER, page(4, 'Room Rent up to 1% of Sum Insured per day.\nIf the Insured Person opts for a room higher than that specified in the Policy Schedule, Associated Medical Expenses are paid pro-rata.')], answer: 'Room rent is covered up to 1% of the sum insured per day; a higher room makes other expenses pro-rata.', picks: [/1% of Sum Insured/, /pro-rata/] },
  { id: 'K19-off-topic-marker', expect: 'cap-yes', q: ROOM_Q, pages: [FILLER, page(4, 'Room Rent up to 1% of Sum Insured per day.'), page(7, 'Co-payment: as specified in the Policy Schedule.')], answer: 'Room rent is covered up to 1% of the sum insured per day.', picks: [/1% of Sum Insured/, /Co-payment: as specified/] },
  { id: 'K20-accepted-no-to-depends', expect: 'fire', q: COPAY_Q, pages: [FILLER, page(6, 'No co-payment shall apply if an Insured Person from a lower tier avails treatment in a higher tier city.')], answer: 'No co-payment applies to your claims.', pick: /lower tier/ },
  { id: 'K21-for-plan-sentence-start', expect: 'cap-yes', q: ROOM_Q, pages: [FILLER, page(4, 'Room Rent: up to 1% of Sum Insured per day. Ambulance cover under the Gold Plan is Rs 2,000.')], answer: 'Room rent is covered up to 1% of the sum insured per day.', pick: /1% of Sum Insured/ },
  { id: 'K17-sum-insured-q', expect: 'keep', q: 'Is there a limit on the sum insured?', pages: [FILLER, page(3, 'Sum Insured: as specified in the Policy Schedule.')], answer: 'The sum insured is as specified in the Policy Schedule.', pick: /Sum Insured/ },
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
  const agent = row.picks ? multiAgent(row) : tree.stubAgent({ answer: () => (row.answer ? { answer: row.answer, pick: row.pick } : null), log: [] });
  const env = { REVIEWED_TERMS_ENABLED: 'true', CHAT_CLAUSE_VERDICT_ENABLED: 'true', ...(flagOn ? { CHAT_LIMIT_DEPENDS_ENABLED: 'true' } : {}) };
  const res = await tree.createChat({ pages: row.pages, agent, env }).ask(row.q);
  return { res, answer: res.answer?.answer ?? '', card: res.answer?.card ?? null, error: res.error?.code ?? null };
}

for (const row of rows) {
  test(`VQ1 ${row.id}: ${row.expect === 'fire' ? 'Depends lead' : row.expect === 'cap-yes' ? 'code Yes lead' : 'reply unchanged'}`, async () => {
    const base = await ask(row, false);
    const on = await ask(row, !row.flagOff);
    if (row.expect === 'cap-yes') {
      // R28-1b: an unconditional room cap now gets the code Yes. lead (see #570 for a limit class).
      assert.equal(lead(on.answer), 'yes', on.answer);
      assert.equal(on.card?.verdict, 'covered');
      assert.ok(on.answer.includes('1% of Sum Insured'), on.answer);
      return;
    }
    const newYesNo = ['yes', 'no'].includes(lead(on.answer)) && lead(on.answer) !== lead(base.answer);
    assert.equal(newYesNo, false, 'code never adds a Yes or No lead');
    if (row.expect === 'fire') {
      assert.notEqual(lead(base.answer), 'depends');
      assert.equal(lead(on.answer), 'depends');
      assert.equal(on.card?.verdict, 'depends');
    } else {
      assert.equal(on.answer, base.answer);
      assert.equal(on.card?.verdict ?? null, base.card?.verdict ?? null);
    }
  });
}

const byId = id => rows.find(row => row.id === id);

test('VQ1 R26: F1 with the flag on has verdict depends, the turn rule id and the schedule reason', async () => {
  const on = await ask(byId('F1-schedule'), true);
  assert.equal(on.card.verdict, 'depends');
  assert.ok(JSON.stringify(on.res.answer).includes('answer_depends:turn'));
  assert.ok(on.answer.startsWith('Depends - check with your insurer. Your policy schedule decides this'), on.answer);
});

test('VQ1 R27: F3 sources and pages are byte-equal to the flag-off reply', async () => {
  const base = await ask(byId('F3-tier'), false);
  const on = await ask(byId('F3-tier'), true);
  assert.deepEqual(on.res.answer.sources, base.res.answer.sources);
  assert.deepEqual(on.card.sources ?? null, base.card.sources ?? null);
  assert.ok((on.res.answer.sources ?? []).length > 0, 'the row cites a source');
});

test('VQ1 R28: a model "No, no co-payment applies." citing a tier line keeps the base reply', async () => {
  const row = { ...byId('F3-tier'), answer: 'No, no co-payment applies.' };
  const base = await ask(row, false);
  const on = await ask(row, true);
  // R28-1: code strips the model's 'No,' opener; the served sentence starts 'No co-payment'.
  assert.match(base.answer, /^No co-payment applies/);
  assert.doesNotMatch(base.answer, /^No,/);
  assert.equal(on.answer, base.answer);
});

test('VQ1 R29: the joined pro-rata sentence gives no Depends reason', async () => {
  const joined = 'If the room category is higher than that specified in the Policy Schedule or the Room Rent limit, Associated Medical Expenses are paid pro-rata.';
  assert.equal(limitDependsReason([joined], { topic: 'room' }), null);
  const row = { id: 'R29', q: 'Is there a limit on room rent? How much per day?', pages: [byId('K3-no-marker').pages[0], { pageNumber: 4, text: joined }], answer: 'A higher room category makes associated expenses pro-rata.', pick: /pro-rata/ };
  const base = await ask(row, false);
  const on = await ask(row, true);
  assert.equal(on.answer, base.answer);
});

test('VQ1 R30: the three limit shapes stay on the keyword path (no router call) with topic keys', () => {
  for (const question of ['Is there a limit on room rent? How much per day?', 'Does a co-payment apply to our claims?', 'Is there a co-payment?']) {
    const { factKeys } = classifyChatMessage(question);
    assert.ok(factKeys.length > 0, `${question} has topic keys`);
    assert.equal(needsRouter({ message: question, factKeys }), false, question);
    assert.notEqual(isLimitAsk(question), null, question);
  }
});
