// Two policies, a policy with only a start date (#844). F1: a co-pay or bonus amount is shown only beside the row of the policy it comes from.
// F2: a government scheme that must pay first keeps first place in the first line while its wait cannot be shown to be over or running.
// Frozen rows: the "same" rows pin what the answer said before the fix. Synthetic data only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildClaimRouteScenario } from '../src/features/insurance-rules/claim-route-inputs.js';
import { routeClaim } from '../src/features/insurance-rules/claim-route.js';
import { buildClaimRouteCard, buildNeedsAnswersCard } from '../src/features/insurance-rules/claim-route-card.js';
import { createClaimRoutePort } from '../src/backend/services/claim-route-port.js';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';

const TODAY = '2026-12-07';
const OLD = '2015-04-01';
const RECENT = '2026-04-01';
const AMOUNT_KEYS = ['copayInr', 'cbKeptInr', 'cbAtRiskInr'];
const KINDS = { group: 'group_health', retail: 'retail_health', topup: 'top_up', govt: 'govt_scheme', second: 'retail_health' };

const pedQuote = (months) => `Pre-existing disease waiting period: ${months} months`;
const factList = (c) => [
  ['sum_insured', { amountMinor: 50000000 }, `${c.insurer} schedule. Sum insured: Rs 5,00,000`],
  ['start_date', { iso: c.start }, `Policy start date: ${c.start}`],
  ...(c.ped === undefined ? [] : [['waiting_ped', { days: (c.ped / 12) * 365 }, pedQuote(c.ped)]]),
  ...(c.ncb === undefined ? [] : [['ncb_current', { bp: c.ncb }, `${c.insurer} no claim bonus: ${c.ncb / 100}%`]]),
  ...(c.copay === undefined ? [] : [['copay_percent', { bp: c.copay }, `${c.insurer} co-payment: ${c.copay / 100}%`]]),
  ...(c.room === undefined ? [] : [['room_rent_limit', { amountMinor: c.room * 100 }, `Room rent limit: Rs ${c.room} per day`]]),
];
const coverAnswer = (c) => ({ kind: KINDS[c.id], cashlessHere: c.cashless ?? true, siLeftInr: 500000, cbOnClaim: c.cb ?? 'kept', ...(c.primary ? { primary: true } : {}), ...(c.id === 'topup' ? { deductibleInr: 0 } : {}) });
const memberRow = (c) => ({ memberId: 'm-asha', state: c.state ?? 'confirmed', insuredSince: c.since ?? null });
const DECLARED = [{ memberId: 'm-asha', kind: 'pre_existing_disease', label: 'Hypertension', declaredToInsurer: true }];
const question = (bill, urgent = '') => `Which policy should I claim from for Asha's ${urgent}heart bypass, bill Rs ${bill}?`;

/** covers: { id, insurer, start, since?, ped?, ncb?, copay?, cb?, cashless?, primary?, noRow?: factKey[] (the reading has no printed row) } */
function run({ covers, bill = 90000, cash = 0, priority = 'money', urgent }) {
  const facts = [];
  const places = new Map();
  for (const c of covers) {
    for (const [factKey, value, quote] of factList(c)) {
      const id = `${c.id}-${factKey}`;
      facts.push({ factKey, value, sourceIds: [id], holdingId: c.id, status: 'extracted_unverified', sourceTier: 'own_pdf' });
      if (!c.noRow?.includes(factKey)) places.set(id, { documentId: `doc-${c.id}`, page: 1, quote });
    }
  }
  const loaded = buildClaimRouteScenario({
    holdingIds: covers.map((c) => c.id), facts, places, conflicts: [], today: TODAY,
    memberRows: Object.fromEntries(covers.map((c) => [c.id, [memberRow(c)]])),
    declarations: DECLARED, members: [{ id: 'm-asha', relation: 'self', names: ['Asha'] }],
    scopedSubLimits: covers.filter((c) => c.limit !== undefined).map((c) => ({ factKey: 'sub_limit', scopeKey: 'cardiac', holdingId: c.id, value: { amountMinor: c.limit * 100 }, quote: `Cardiac limit: Rs ${c.limit}`, page: 2, documentId: `doc-${c.id}`, status: 'extracted_unverified', sourceTier: 'own_pdf' })),
    resolved: { hits: [{ memberId: 'm-asha' }], ambiguous: false }, message: question(bill, urgent),
    answers: { household: { priority, cashComfortInr: cash, groupExitWithinMonths: null }, covers: Object.fromEntries(covers.map((c) => [c.id, coverAnswer(c)])) },
  });
  if (loaded.kind !== 'scenario') {
    const card = buildNeedsAnswersCard(loaded);
    return { loaded, card, text: card.lines.map((line) => line.text), show: {}, rows: (card.wording ?? []).map((item) => item.text) };
  }
  const result = routeClaim(loaded.scenario, { asOf: loaded.asOf });
  const card = buildClaimRouteCard({ result, labels: loaded.labels, wording: loaded.wording, exclusionsRead: loaded.exclusionsRead });
  const money = card.lines.find((line) => line.id === 'money')?.text ?? '';
  return { loaded, result, card, money, text: card.lines.map((line) => line.text), show: result.showValues, rows: card.wording.map((item) => item.text) };
}

const RETAIL = { id: 'retail', insurer: 'Star Health', start: OLD, ped: 36, ncb: 5000, cb: 'lost', copay: 1000 };
const NEW_GROUP = { id: 'group', insurer: 'HDFC ERGO', start: RECENT, since: RECENT, ped: 36 };
const GROUP = { id: 'group', insurer: 'HDFC ERGO', start: '2022-04-01', since: '2022-04-01', ped: 12 };
const GOVT = { id: 'govt', insurer: 'State scheme', start: OLD, ped: 36, primary: true };
const COPAY_ROW = 'Star Health co-payment: 10%';
const BONUS_ROW = 'Star Health no claim bonus: 50%';

// ---------- F1 ----------

test('F1: a left-out policy shows its co-pay and bonus only beside their own rows', () => {
  const out = run({ cash: 100000, covers: [RETAIL, NEW_GROUP] });
  assert.match(out.money, /your co-pay share is Rs 9,000/);
  assert.match(out.money, /bonus at stake: Rs 2,50,000/);
  assert.ok(out.rows.includes(COPAY_ROW), 'co-pay row cited');
  assert.ok(out.rows.includes(BONUS_ROW), 'bonus row cited');
});

test('F1: with no printed co-pay row the co-pay amount is not shown, the bonus stays', () => {
  const out = run({ cash: 100000, covers: [{ ...RETAIL, noRow: ['copay_percent'] }, NEW_GROUP] });
  assert.doesNotMatch(out.money, /co-pay share/);
  assert.match(out.money, /bonus at stake: Rs 2,50,000/);
  assert.ok(out.rows.includes(BONUS_ROW));
  assert.ok(!(out.card.ruleResult.traces ?? []).some((trace) => trace.key === 'copayInr'));
});

test('F1: with no printed bonus row the bonus amount is not shown, the co-pay stays', () => {
  const out = run({ cash: 100000, covers: [{ ...RETAIL, noRow: ['ncb_current'] }, NEW_GROUP] });
  assert.doesNotMatch(out.money, /bonus/);
  assert.match(out.money, /your co-pay share is Rs 9,000/);
  assert.ok(out.rows.includes(COPAY_ROW));
  assert.ok(!out.card.ruleResult.values.some((value) => value.amountMinor === 25000000));
});

test('F1: two left-out policies, a bonus sum with one row missing is not shown', () => {
  const second = { id: 'second', insurer: 'Niva Bupa', start: OLD, ped: 36, ncb: 5000, cb: 'lost', copay: 1000, noRow: ['ncb_current'] };
  const out = run({ cash: 100000, covers: [RETAIL, second, NEW_GROUP] });
  assert.equal(out.loaded.kind, 'scenario');
  assert.match(out.money, /your co-pay share/);
  assert.doesNotMatch(out.money, /bonus/);
  for (const key of AMOUNT_KEYS) {
    const shown = out.card.ruleResult.traces.find((trace) => trace.key === key);
    if (key !== 'copayInr' && shown?.computedFrom.some((ref) => ref.startsWith('covers.second.cumulativeBonusInr'))) assert.fail(`${key} rests on a policy with no bonus row`);
  }
});

// ---------- F2 ----------

const SCHEME_FIRST = /^The govt scheme goes first if its waiting period is over for this treatment\. When did the patient join it\? If that wait is not over: /;

test('F2: a scheme over by its start date, no joining date: the scheme is named first on a condition', () => {
  const out = run({ covers: [GROUP, GOVT] });
  assert.match(out.text[0], SCHEME_FIRST);
  assert.match(out.text[0], /claim this on your group cover\.$/);
  assert.ok(out.rows.includes(pedQuote(36)), 'the scheme wait row is cited');
  assert.match(out.money, /^If that wait is not over, /);
  assert.ok(!out.text.some((line) => /govt scheme may also pay/i.test(line)));
});

test('F2: a scheme whose wait is open from its start date, no joining date', () => {
  const out = run({ covers: [GROUP, { ...GOVT, start: '2025-04-01' }] });
  assert.match(out.text[0], SCHEME_FIRST);
  assert.ok(!out.text.some((line) => /waiting period on the govt scheme is over for this treatment, so check/.test(line)));
});

test('F2: the claimed cover leaves part of the bill: the scheme is not also said to pay the rest', () => {
  const out = run({ covers: [GROUP, GOVT], bill: 700000 });
  assert.match(out.text[0], SCHEME_FIRST);
  assert.ok(!out.text.some((line) => /govt scheme may pay/i.test(line)));
});

test('F2: nothing shown to pay and another policy leads on its own joining date', () => {
  const retail = { id: 'retail', insurer: 'Care Health', start: OLD, ped: 36 };
  const out = run({ covers: [retail, { ...GOVT, start: '2025-04-01' }] });
  assert.equal(out.loaded.kind, 'needs_answers');
  assert.match(out.text[0], SCHEME_FIRST);
  assert.match(out.text[0], /your personal policy/);
});

// Review 1: everything the card says about today's answer is under the same condition.
const ON_CONDITION = /^(If that wait is not over, |Why, for you, if that wait is not over: )/;
const conditioned = (out) => {
  for (const line of out.card.lines.slice(1)) if (['money', 'why', 'other_option', 'route_aside'].includes(line.id)) assert.match(line.text, ON_CONDITION, line.id);
};

test('F2: the unpaid part of the bill is still stated', () => {
  for (const covers of [[GROUP, GOVT], [GROUP, { ...GOVT, start: '2025-04-01' }], [GROUP, GOVT, { id: 'second', insurer: 'Niva Bupa', start: '2025-04-01', ped: 36 }]]) {
    const out = run({ covers, bill: 700000 });
    assert.match(out.text[0], SCHEME_FIRST);
    assert.ok(out.text.some((line) => line.includes('Rs 2,00,000')), out.text.join('\n'));
    conditioned(out);
  }
});

test("F2: no other policy's wait date is shown beside the scheme's condition", () => {
  const out = run({ covers: [{ ...NEW_GROUP }, { id: 'retail', insurer: 'Care Health', start: OLD, since: OLD, ped: 36 }, GOVT] });
  assert.match(out.text[0], SCHEME_FIRST);
  assert.ok(!out.text.some((line) => /waiting period ends on/.test(line)), out.text.join('\n'));
  conditioned(out);
});

test('F2: an emergency reason that names another policy first is under the condition', () => {
  const out = run({ covers: [GROUP, GOVT], urgent: 'emergency ' });
  assert.match(out.text[0], SCHEME_FIRST);
  assert.ok(out.text.some((line) => /goes first\./.test(line) && line.startsWith('Why, for you, if that wait is not over: ')), out.text.join('\n'));
  conditioned(out);
});

test('F2: the line that sets a limit aside is under the condition', () => {
  const out = run({ covers: [{ ...GROUP, room: 5000 }, GOVT] });
  assert.match(out.text[0], SCHEME_FIRST);
  assert.ok(out.card.lines.some((line) => line.id === 'route_aside'));
  conditioned(out);
});

// Review 2.
const bare = (c) => ({ ...c, noRow: ['sum_insured', 'waiting_ped'] });
const SECOND = { id: 'second', insurer: 'Niva Bupa', start: '2025-04-01', ped: 36 };
const UNPAID_NO_AMOUNT = 'If that wait is not over, part of the bill is left unpaid.';

test('F2: with no printed row for any amount, the answer still says part of the bill is unpaid', () => {
  for (const covers of [[bare(GROUP), bare(GOVT)], [bare(GROUP), bare(GOVT), bare(SECOND)]]) {
    const out = run({ covers, bill: 700000 });
    assert.match(out.text[0], SCHEME_FIRST);
    assert.equal(out.money, '');
    assert.ok(out.text.includes(UNPAID_NO_AMOUNT), out.text.join('\n'));
  }
});

test('F2: a line that does not rest on the scheme keeps its own words', () => {
  const out = run({ covers: [GROUP, GOVT, SECOND], bill: 700000 });
  assert.ok(out.text.some((line) => line.startsWith('I could not confirm that the waiting period on your personal policy')), out.text.join('\n'));
  assert.ok(!out.text.some((line) => / i /.test(line)));
  assert.match(out.money, /That claim leaves Rs 2,00,000 of the bill unpaid\./);
});

test('F2: a used treatment limit is under the condition', () => {
  const out = run({ covers: [{ ...GROUP, limit: 50000 }, GOVT] });
  assert.match(out.text[0], SCHEME_FIRST);
  const used = out.card.lines.filter((line) => line.id.startsWith('cap_used'));
  assert.ok(used.length > 0, out.text.join('\n'));
  for (const line of used) assert.match(line.text, /^If that wait is not over, /);
});

// ---------- must not change ----------

const SAME = {
  'scheme wait proven over': { covers: [GROUP, { ...GOVT, since: OLD }] },
  'scheme wait proven running': { covers: [GROUP, { ...GOVT, start: RECENT, since: RECENT }] },
  'scheme with no wait printed': { covers: [GROUP, { ...GOVT, ped: 0 }] },
  'no government scheme, one policy left out': { covers: [GROUP, { ...RETAIL, ncb: undefined, copay: undefined }] },
  'a scheme that need not pay first': { covers: [GROUP, { ...GOVT, primary: false }] },
  'a scheme that is not cashless here': { covers: [GROUP, { ...GOVT, cashless: false }] },
  'a scheme not cashless here that would still pay the most': { covers: [{ ...GROUP, ped: 36, start: '2025-04-01', since: null }, { ...GOVT, start: '2025-04-01', cashless: false }, { id: 'retail', insurer: 'Care Health', start: OLD, since: OLD, ped: 36, noRow: [] }], bill: 700000, cash: 1000000 },
  'a patient not confirmed on the scheme': { covers: [GROUP, { ...GOVT, state: 'read' }] },
  'bonus and co-pay with citable rows, nothing left out': { covers: [{ ...RETAIL, since: OLD }, GROUP], bill: 700000 },
  'several left-out policies, no co-pay or bonus': { covers: [GROUP, { id: 'retail', insurer: 'Care Health', start: OLD, ped: 36 }, { id: 'second', insurer: 'Niva Bupa', start: OLD, ped: 36 }] },
};
const BEFORE = {
  "a scheme not cashless here that would still pay the most": [
    "Claim on your personal policy first.",
    "Money, before the items I have not read: the personal policy pays Rs 5,00,000; paying yourself costs Rs 7,00,000.",
    "I could not confirm that the waiting period on your group cover is over for this treatment, so check with the insurer before you count on it.",
    "I could not confirm that the waiting period on the govt scheme is over for this treatment, so check with the insurer before you count on it.",
    "I have not read the co-pay for your personal policy, so you may pay more.",
    "I have not read the room rent limit for your personal policy, so you may pay more.",
    "I have not read any limit for this treatment on your personal policy, so you may pay more.",
    "I have not read the deductible for your personal policy, so you may pay more.",
    "I have not read the no-claim bonus for your personal policy, so a claim may cost you a bonus I have not counted.",
    "Why, for you: Your personal policy is cashless at this hospital. Your personal policy has less sum insured left than the bill.",
    "Other option: pay this bill yourself and keep your covers unclaimed.",
    "I have not checked exclusions for this treatment.",
    "The final claim decision is your insurer's.",
  ],
  "scheme wait proven over": [
    "Claim this on the govt scheme.",
    "I have not read the co-pay for your group cover and the govt scheme, so you may pay more.",
    "I have not read the room rent limit for your group cover and the govt scheme, so you may pay more.",
    "I have not read any limit for this treatment on your group cover and the govt scheme, so you may pay more.",
    "I have not read the deductible for your group cover and the govt scheme, so you may pay more.",
    "Why, for you: The government scheme's rules put it first at this hospital.",
    "I have not checked exclusions for this treatment.",
    "The final claim decision is your insurer's.",
  ],
  "scheme wait proven running": [
    "Claim this on your group cover.",
    "Money, before the items I have not read: the group cover pays Rs 90,000; the waiting period ends on 1 April 2029.",
    "I have not read the co-pay for your group cover and the govt scheme, so you may pay more.",
    "I have not read the room rent limit for your group cover and the govt scheme, so you may pay more.",
    "I have not read any limit for this treatment on your group cover and the govt scheme, so you may pay more.",
    "I have not read the deductible for your group cover and the govt scheme, so you may pay more.",
    "Why, for you: The govt scheme cannot pay yet: the pre-existing disease waiting period is not over. Your group cover is cashless at this hospital.",
    "I have not checked exclusions for this treatment.",
    "The final claim decision is your insurer's.",
  ],
  "scheme with no wait printed": [
    "Claim this on the govt scheme.",
    "I have not read the co-pay for your group cover and the govt scheme, so you may pay more.",
    "I have not read the room rent limit for your group cover and the govt scheme, so you may pay more.",
    "I have not read any limit for this treatment on your group cover and the govt scheme, so you may pay more.",
    "I have not read the deductible for your group cover and the govt scheme, so you may pay more.",
    "Why, for you: The government scheme's rules put it first at this hospital.",
    "I have not checked exclusions for this treatment.",
    "The final claim decision is your insurer's.",
  ],
  "no government scheme, one policy left out": [
    "Claim this on your group cover.",
    "Money, before the items I have not read: the group cover pays Rs 90,000.",
    "I have not read the co-pay for your group cover, so you may pay more.",
    "I have not read the room rent limit for your group cover, so you may pay more.",
    "I have not read any limit for this treatment on your group cover, so you may pay more.",
    "I have not read the deductible for your group cover, so you may pay more.",
    "Why, for you: Your group cover is cashless at this hospital.",
    "Your personal policy may also pay if the patient has been on it since it began; I could not see the joining date.",
    "I have not checked exclusions for this treatment.",
    "The final claim decision is your insurer's.",
  ],
  "a scheme that need not pay first": [
    "Claim this on your group cover.",
    "Money, before the items I have not read: the group cover pays Rs 90,000.",
    "I have not read the co-pay for your group cover, so you may pay more.",
    "I have not read the room rent limit for your group cover, so you may pay more.",
    "I have not read any limit for this treatment on your group cover, so you may pay more.",
    "I have not read the deductible for your group cover, so you may pay more.",
    "Why, for you: Your group cover is cashless at this hospital.",
    "The govt scheme may also pay if the patient has been on it since it began; I could not see the joining date.",
    "I have not checked exclusions for this treatment.",
    "The final claim decision is your insurer's.",
  ],
  "a scheme that is not cashless here": [
    "Claim this on your group cover.",
    "Money, before the items I have not read: the group cover pays Rs 90,000.",
    "I have not read the co-pay for your group cover, so you may pay more.",
    "I have not read the room rent limit for your group cover, so you may pay more.",
    "I have not read any limit for this treatment on your group cover, so you may pay more.",
    "I have not read the deductible for your group cover, so you may pay more.",
    "Why, for you: Your group cover is cashless at this hospital.",
    "The govt scheme may also pay if the patient has been on it since it began; I could not see the joining date.",
    "I have not checked exclusions for this treatment.",
    "The final claim decision is your insurer's.",
  ],
  "a patient not confirmed on the scheme": [
    "Claim this on your group cover.",
    "Money, before the items I have not read: the group cover pays Rs 90,000.",
    "I have not read the co-pay for your group cover, so you may pay more.",
    "I have not read the room rent limit for your group cover, so you may pay more.",
    "I have not read any limit for this treatment on your group cover, so you may pay more.",
    "I have not read the deductible for your group cover, so you may pay more.",
    "Why, for you: Your group cover is cashless at this hospital.",
    "I could not confirm that the patient is on the govt scheme, or that its waiting period is over for this treatment, so check with the insurer before you count on it.",
    "I have not checked exclusions for this treatment.",
    "The final claim decision is your insurer's.",
  ],
  "bonus and co-pay with citable rows, nothing left out": [
    "Claim this on your group cover.",
    "Money, before the items I have not read: the group cover pays Rs 5,00,000; you pay Rs 2,00,000 yourself; bonus kept: Rs 2,50,000.",
    "I have not read the co-pay for your group cover, so you may pay more.",
    "I have not read the room rent limit for your personal policy and your group cover, so you may pay more.",
    "I have not read any limit for this treatment on your personal policy and your group cover, so you may pay more.",
    "I have not read the deductible for your personal policy and your group cover, so you may pay more.",
    "Why, for you: Your group cover is cashless at this hospital. Your group cover has less sum insured left than the bill. Not claiming on your personal policy keeps its no-claim bonus. This keeps the most money in your hand, as you prefer.",
    "Other option: claim on your group cover first, then the balance on your personal policy.",
    "I have not checked exclusions for this treatment.",
    "The final claim decision is your insurer's.",
  ],
  "several left-out policies, no co-pay or bonus": [
    "Claim this on your group cover.",
    "Money, before the items I have not read: the group cover pays Rs 90,000.",
    "I have not read the co-pay for your group cover, so you may pay more.",
    "I have not read the room rent limit for your group cover, so you may pay more.",
    "I have not read any limit for this treatment on your group cover, so you may pay more.",
    "I have not read the deductible for your group cover, so you may pay more.",
    "Why, for you: Your group cover is cashless at this hospital.",
    "Your personal policy (Policy B) may also pay if the patient has been on it since it began; I could not see the joining date.",
    "Your personal policy (Policy C) may also pay if the patient has been on it since it began; I could not see the joining date.",
    "I have not checked exclusions for this treatment.",
    "The final claim decision is your insurer's.",
  ],
};

for (const [name, input] of Object.entries(SAME)) {
  test(`same answer: ${name}`, () => {
    assert.deepEqual(run(input).text, BEFORE[name]);
  });
}

// ---------- the real chat path ----------

const FLAGS = ['CHAT_ENABLED', 'CHAT_MODEL_ENABLED', 'CHAT_ROUTER_ENABLED', 'CHAT_VERDICT_ENABLED', 'CHAT_CLAIM_ROUTE_ENABLED', 'DOCUMENT_READBACK_ENABLED', 'CHAT_LIMIT_DEPENDS_ENABLED', 'CHAT_CLAUSE_VERDICT_ENABLED', 'CHAT_MEMORY_FIRST_ENABLED', 'CHAT_PED_CONTEXT_ENABLED'];

async function chat({ covers, bill = 90000, cash = 0 }) {
  const clock = `${TODAY}T10:00:00.000Z`;
  const members = [{ id: 'm-asha', relationship: 'self', display_name: 'Asha' }];
  const rowsByHolding = Object.fromEntries(covers.map((c) => [c.id, [{ id: `r-${c.id}`, holdingId: c.id, ...memberRow(c), page: 2, listedConditions: null }]]));
  const factsByHolding = Object.fromEntries(covers.map((c) => [c.id, factList(c).map(([factKey, value, quote], index) => ({ factKey, value, quote, page: index + 1 }))]));
  const answers = { household: { priority: 'money', cashComfortInr: cash, groupExitWithinMonths: null }, covers: Object.fromEntries(covers.map((c) => [c.id, coverAnswer(c)])) };
  const port = createClaimRoutePort({ claimInputs: { chatAnswersFor: async () => structuredClone(answers) }, holdingMemberRepository: { async list({ holdingId }) { return { members: rowsByHolding[holdingId] }; } },
    getDeclarations: () => ({ async list() { return { declarations: DECLARED }; } }), clock: () => new Date(clock) });
  const sent = [];
  const offline = createOfflineChat({ mode: 'ok', taskAware: true, sent, exchanges: [], env: Object.fromEntries(FLAGS.map((flag) => [flag, 'true'])), clock, holdingIds: covers.map((c) => c.id), factsByHolding,
    household: { members, rowsByHolding, declarations: DECLARED }, claimRouteInputs: port, onEvent() {} });
  const { answer, error } = await offline.ask(question(bill));
  assert.equal(error, null);
  assert.equal(sent.length, 0);
  return answer;
}

test('service: the F1 amounts reach the user with their rows', async () => {
  const out = await chat({ cash: 100000, covers: [RETAIL, NEW_GROUP] });
  assert.match(out.answer, /co-pay share is Rs 9,000/);
  const quotes = out.card.sources.map((source) => source.quote);
  assert.ok(quotes.includes(COPAY_ROW) && quotes.includes(BONUS_ROW), JSON.stringify(quotes));
});

test('service: the F2 condition reaches the user', async () => {
  const out = await chat({ covers: [GROUP, GOVT] });
  assert.match(out.answer, /govt scheme goes first if its waiting period is over/i);
});
