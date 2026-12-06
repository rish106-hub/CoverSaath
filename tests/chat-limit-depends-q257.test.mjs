// Q257 Q2-V and Q7-U through the real chat v1 service: offline, stub model, synthetic wording pages only.
// Why: two more shapes join the CHAT_LIMIT_DEPENDS_ENABLED path. (Q2-V) a PED wait answer that rests on a per-plan wait list gets the code Depends lead;
// (Q7-U) a co-payment question the model could not answer, while a line sent to it defers to the schedule or a zone/tier, shows that line with the
// Depends lead instead of the not-found text. Code never adds a Yes or No, and every other shape plus the flag off must stay byte-equal.
// "Keep" rows compare the flag-on reply with the flag-off reply of the same tree, so the flag-off reply is the base.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadTree } from './fixtures/chat-quality/clause-verdict-harness.mjs';
import { isLimitAsk, limitDependsReason } from '../src/features/insurance-rules/limit-depends.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tree = await loadTree(ROOT);

const FILLER = { pageNumber: 1, text: 'Section A. Definitions.\nHospital means an institution with at least ten inpatient beds.\nSection B. General conditions apply to every claim.' };
const page = (n, text) => ({ pageNumber: n, text });
const PED = 'What is the waiting period for pre-existing diseases?';
const COPAY = 'Does a co-payment apply to our claims?';
const rows = [
  // Q2-V per-plan PED list
  { id: 'P1-plan-list', expect: 'fire', q: PED, pages: [FILLER, page(5, 'A 48 months waiting period applies for any Pre-existing disease for Gold, a 36 months waiting period for Silver and Bronze plan.')], answer: 'The pre-existing disease wait is 48 months for Gold and 36 months for Silver and Bronze.', pick: /for Gold/ },
  { id: 'P2-one-plan', expect: 'keep', q: PED, pages: [FILLER, page(5, 'A 36 months waiting period applies for Pre-existing diseases for Gold.')], answer: 'The pre-existing disease wait is 36 months.', pick: /for Gold/ },
  { id: 'P3-optional-reduction', expect: 'keep', q: PED, pages: [FILLER, page(5, 'Pre-existing diseases are excluded until 36 months of continuous coverage; this may be reduced to 24 months on payment of extra premium.')], answer: 'The pre-existing disease wait is 36 months.', pick: /36 months/ },
  { id: 'P4-wait-names', expect: 'keep', q: PED, pages: [FILLER, page(5, 'Pre-existing diseases: 48 months, 24 months for Specified Diseases and 30 days for Initial Waiting Period.')], answer: 'The pre-existing disease wait is 48 months.', pick: /48 months/ },
  { id: 'P5-schedule-ped', expect: 'keep', q: PED, pages: [FILLER, page(5, 'Pre-existing diseases are excluded until 36 months or as specified in the Policy Schedule.')], answer: 'The pre-existing disease wait is 36 months.', pick: /36 months/ },
  { id: 'P6-other-wording', expect: 'keep', q: 'How long do I wait for pre-existing diseases?', pages: [FILLER, page(5, 'A 48 months waiting period applies for any Pre-existing disease for Gold, a 36 months waiting period for Silver.')], answer: 'The pre-existing disease wait is 48 months for Gold and 36 months for Silver.', pick: /for Gold/ },
  // Q7-U model unknown on a co-payment question
  { id: 'U1-schedule', expect: 'fire', q: COPAY, pages: [FILLER, page(30, 'iii. Co-payment (if applicable) as specified in the Policy Schedule shall be applicable on the amount payable.')], answer: null, pick: /x^/ },
  { id: 'U2-voluntary-only', expect: 'keep', q: COPAY, pages: [FILLER, page(30, 'If opted voluntarily, You shall bear 10% co-payment on each claim.')], answer: null, pick: /x^/ },
  { id: 'U3-room-ask', expect: 'keep', q: 'Is there a limit on room rent?', pages: [FILLER, page(30, 'Room Rent: as specified in the Policy Schedule.')], answer: null, pick: /x^/ },
  { id: 'U4-tier', expect: 'fire', q: COPAY, pages: [FILLER, page(30, 'Co-payment of 15% applies if an Insured Person from Zone 3 takes treatment in a Zone 1 city.')], answer: null, pick: /x^/ },
  { id: 'U5-story', expect: 'keep', q: 'My father is 62. Does a co-payment apply to our claims?', pages: [FILLER, page(30, 'Co-payment: as specified in the Policy Schedule.')], answer: null, pick: /x^/ },
  { id: 'U6-flag-off', expect: 'keep', flagOff: true, q: COPAY, pages: [FILLER, page(30, 'Co-payment: as specified in the Policy Schedule.')], answer: null, pick: /x^/ },
  { id: 'U7-pro-rata-copay', expect: 'keep', q: COPAY, pages: [FILLER, page(30, 'A co-payment of 10% applies if the room is higher than that specified in the Policy Schedule, and expenses are pro-rata.')], answer: null, pick: /x^/ },
];

const lead = answer => (/^\s*(yes|no|depends)\b/i.exec(String(answer ?? '')) ?? [])[1]?.toLowerCase() ?? null;
async function ask(row, flagOn) {
  const agent = tree.stubAgent({ answer: () => (row.answer ? { answer: row.answer, pick: row.pick } : null), log: [] });
  const env = { REVIEWED_TERMS_ENABLED: 'true', CHAT_CLAUSE_VERDICT_ENABLED: 'true', ...(flagOn ? { CHAT_LIMIT_DEPENDS_ENABLED: 'true' } : {}) };
  const res = await tree.createChat({ pages: row.pages, agent, env }).ask(row.q);
  return { res, answer: res.answer?.answer ?? '', card: res.answer?.card ?? null, error: res.error?.code ?? null };
}

for (const row of rows) {
  test(`Q257 ${row.id}: ${row.expect === 'fire' ? 'Depends lead' : 'reply unchanged'}`, async () => {
    const base = await ask(row, false);
    const on = await ask(row, !row.flagOff);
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

test('Q257 flag off: the PED per-plan list reply is byte-equal to the reply without the flag, with sources', async () => {
  const row = byId('P1-plan-list');
  const off = await ask(row, false);
  const again = await ask(row, false);
  assert.equal(off.answer, again.answer);
  assert.notEqual(lead(off.answer), 'depends');
  assert.deepEqual(off.res.answer.sources, again.res.answer.sources);
});

test('Q257 flag off: the co-payment not-found turn keeps the not-found text and shows no insurer line', async () => {
  const row = byId('U1-schedule');
  const off = await ask(row, false);
  assert.notEqual(lead(off.answer), 'depends');
  assert.ok(!off.answer.includes('Policy Schedule'), off.answer);
});

test('Q257 P1: reason is the plan reason and the per-plan PED line is cited', async () => {
  const on = await ask(byId('P1-plan-list'), true);
  assert.ok(on.answer.startsWith('Depends - check with your insurer. It depends on which plan you hold'), on.answer);
  assert.ok((on.res.answer.sources ?? []).length > 0, 'the row cites a source');
});

test('Q257 U1: the schedule reason, the sent line shown with its page', async () => {
  const on = await ask(byId('U1-schedule'), true);
  assert.ok(on.answer.startsWith('Depends - check with your insurer. Your policy schedule decides this'), on.answer);
  assert.ok(on.answer.includes('Policy Schedule'), 'the deferring line is shown');
  const insurerSources = (on.res.answer.sources ?? []).filter(source => source.kind === 'insurer_wording');
  assert.ok(insurerSources.length > 0 && insurerSources.length <= 2, 'one or two shown lines');
  assert.equal(insurerSources[0].page, 30);
});

test('Q257 U4: the tier reason is used for a zone line', async () => {
  const on = await ask(byId('U4-tier'), true);
  assert.ok(on.answer.startsWith('Depends - check with your insurer. It depends on your zone or tier'), on.answer);
});

test('Q257 isLimitAsk: ped topic only with the option and only for the whole-question shapes', () => {
  assert.equal(isLimitAsk(PED), null);
  assert.equal(isLimitAsk(PED, { ped: true }), 'ped');
  assert.equal(isLimitAsk('How long is the waiting period for pre-existing conditions?', { ped: true }), 'ped');
  for (const question of ['How long do I wait for pre-existing diseases?', 'What is the waiting period for pre-existing diseases? How much per day?', 'My mother has diabetes. What is the waiting period for pre-existing diseases?']) {
    assert.equal(isLimitAsk(question, { ped: true }), null, question);
  }
  assert.equal(isLimitAsk(COPAY, { ped: true }), 'copay');
});

test('Q257 limitDependsReason ped: only a per-plan list of two waits and two plan names counts', () => {
  const ped = line => limitDependsReason([line], { topic: 'ped' });
  assert.equal(ped('A 48 months waiting period applies for any Pre-existing disease for Gold, a 36 months waiting period for Silver and Bronze plan.')?.kind, 'plan');
  assert.equal(ped('A 3 years wait for Pre-existing disease for Gold, a 2 years wait for Silver plan.')?.kind, 'plan');
  assert.equal(ped('Pre-existing diseases are excluded until 36 months or as specified in the Policy Schedule.'), null);
  assert.equal(ped('Pre-existing diseases: 48 months, 24 months for Specified Diseases and 30 days for Initial Waiting Period.'), null);
  assert.equal(ped('A 48 months wait for Pre-existing disease for Gold, and a 48 months wait for Silver plan.'), null, 'same wait twice is not a per-plan difference');
  assert.equal(ped('Room Rent: as specified in the Policy Schedule.'), null);
});
