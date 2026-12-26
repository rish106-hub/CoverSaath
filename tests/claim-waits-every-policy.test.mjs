// #844: with two or more policies, a claim answer runs the same checks on the patient and on every read waiting period as with one policy.
// Rows are asked through the real chat service with a stubbed model. All people, policies and amounts are invented.
// A date the member was insured since can only make an answer less firm. It never proves that a wait is over.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createClaimRoutePort } from '../src/backend/services/claim-route-port.js';
import { chatAnswersOf } from '../src/features/insurance-rules/claim-inputs.js';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';

const CLOCK = '2026-12-26T10:00:00.000Z';
const AT = '2026-12-20T10:00:00.000Z';
const MEMBERS = [['m-self', 'self', 'Ravi Verma'], ['m-wife', 'spouse', 'Asha Verma'], ['m-mum', 'mother', 'Sunita Verma']]
  .map(([id, relationship, display_name]) => ({ id, relationship, display_name }));
const OLD = '2015-04-01';
const THIS_YEAR = '2026-04-01';
const LAST_YEAR = '2025-04-01';

const fact = (factKey, value, quote, scopeKey = '') => ({ factKey, scopeKey, value, page: 1, quote });
const wait = (factKey, amount, unit, label, scopeKey = '') => fact(factKey, { days: amount * { day: 1, month: 30, year: 365 }[unit], original: [{ amount, unit }] }, `${label}: ${amount} ${unit}s`, scopeKey);
const INITIAL = wait('waiting_initial', 30, 'day', 'Initial waiting period');
const CATARACT = wait('waiting_specific', 2, 'year', 'Cataract waiting period', 'cataract');
const GENERIC = wait('waiting_specific', 2, 'year', 'Specified disease waiting period');
const PED = wait('waiting_ped', 3, 'year', 'Pre-existing disease waiting period');
const MATERNITY = wait('waiting_maternity', 3, 'year', 'Maternity waiting period');

/** One policy. `since` is the date printed for each member; an object gives a date per member id. */
const policy = ({ kind = 'retail_health', start = OLD, since = start, waits = [], listed = null, state = 'confirmed', continuous = null, conflict = [] } = {}) => ({ kind, start, since, waits, listed, state, continuous, conflict });
const pair = (shared, group = {}) => [policy(shared), policy({ ...shared, kind: 'group_health', ...group })];

async function ask(policies, question) {
  const idOf = (index) => `hold-${index}`;
  const factsOf = (p) => [
    fact('sum_insured', { amountMinor: 50000000 }, 'Sum insured: Rs 5,00,000'), fact('start_date', { iso: p.start }, `Start date: ${p.start}`),
    fact('copay_percent', { bp: 0 }, 'Co-payment: 0%'), fact('deductible', { amountMinor: 0 }, 'Deductible: Rs 0'),
    ...(p.continuous ? [fact('continuous_coverage_since', { iso: p.continuous }, `Continuous coverage since: ${p.continuous}`)] : []),
    ...(p.waits.some((item) => item.factKey === 'waiting_ped') ? [] : [wait('waiting_ped', 1, 'day', 'Pre-existing disease waiting period')]),
    ...p.waits.filter((item) => item.scopeKey === ''),
  ];
  const rowsOf = (p, index) => MEMBERS.map(({ id }) => ({
    id: `${idOf(index)}-${id}`, holdingId: idOf(index), memberId: id, state: p.state, page: 2, ageBand: '31-45', conditionsAnsweredAt: AT,
    insuredSince: p.since !== null && typeof p.since === 'object' ? p.since[id] ?? null : p.since, listedConditions: p.listed,
  }));
  const stored = policies.map((p, index) => ({
    id: idOf(index), kind: p.kind, kindSource: 'owner', claimPrimary: null, memberRows: rowsOf(p, index),
    facts: factsOf(p).map(({ factKey, value }) => ({ factKey, value, status: 'extracted_unverified', sourceTier: 'own_pdf', quote: null })),
    answers: { claim_used_this_year: { value: false, createdAt: AT }, ncb_on_claim: { value: 'kept', createdAt: AT } },
    cashlessList: [{ ref: 'name:city care', cashless: true }], directoryCashless: null,
  }));
  const rowsByHolding = Object.fromEntries(policies.map((p, index) => [idOf(index), rowsOf(p, index)]));
  // Rows the shared resolver keeps apart from the other facts, as claim-inputs-service.js returns them.
  const scopedWaits = policies.flatMap((p, index) => p.waits.filter((item) => item.scopeKey !== '')
    .map((item) => ({ ...item, holdingId: idOf(index), sourceIds: [`${idOf(index)}-${item.scopeKey}`], documentId: `doc-${index}`, status: 'extracted_unverified', sourceTier: 'own_pdf' })));
  const port = createClaimRoutePort({
    claimInputs: { async chatAnswersFor({ asOf }) {
      return { ...chatAnswersOf({ asOf, holdings: stored, household: { answers: { claim_priority: 'money', claim_cash_comfort: 'inr_50000' } } }), hospitalName: 'city care', scopedWaits };
    } },
    holdingMemberRepository: { async list({ holdingId }) { return { truncated: false, members: rowsByHolding[holdingId] ?? [] }; } },
    getDeclarations: () => ({ async list() { return { truncated: false, declarations: [] }; } }), clock: () => new Date(CLOCK),
  });
  const events = [];
  const chat = createOfflineChat({
    mode: 'failure', taskAware: true, clock: CLOCK, onEvent: (event) => events.push(event), env: { ...PROFILES['prod-2026-12-07'], CHAT_CLAIM_ROUTE_ENABLED: 'true' },
    factsByHolding: Object.fromEntries(policies.map((p, index) => [idOf(index), factsOf(p)])), household: { members: MEMBERS, rowsByHolding }, holdingIds: policies.map((_, index) => idOf(index)), claimRouteInputs: port,
  });
  const { answer, error } = await chat.ask(question);
  assert.equal(error ?? null, null);
  assert.ok(events.some((event) => event.event === 'chat_claim_route' && event.outcome !== 'load_failed'), `not a claim-route answer: ${answer?.answer}`);
  return answer.answer;
}

const CATARACT_ASK = 'Which policy should I claim on for my wife cataract surgery, the bill is Rs 90,000?';
const HERNIA_ASK = 'Which policy should I claim on for my wife hernia surgery, the bill is Rs 90,000?';
const DELIVERY_ASK = 'Which policy should I claim on for my wife delivery, the bill is Rs 90,000?';
const HYPERTENSION = { ids: ['hypertension'], raw: ['Hypertension'] };

const FIRM = /^(?:Claim this|Claim on|Pay this bill)|None of your covers pays|bill is yours to pay|the claim goes to it/m;
const notFirm = (text) => { assert.doesNotMatch(text, FIRM); };
const openWait = (topic) => (text) => {
  notFirm(text);
  assert.match(text, /depends on the/);
  assert.match(text, topic);
};
const claimOn = (cover) => (text) => assert.match(text, new RegExp(`^Claim this on your ${cover}`, 'm'));
const asksWho = (text) => { notFirm(text); assert.match(text, /Who is the treatment for\?/); };
const denied = (text) => assert.match(text, /None of your covers pays|bill is yours to pay/);

// Two policies: today a firm answer, which the one-policy path would not give.
const MUST_CHANGE = [
  ['initial wait running', pair({ start: '2026-12-10', waits: [INITIAL] }), CATARACT_ASK, openWait(/initial waiting period/)],
  ['specific wait running, row names the treatment', pair({ start: THIS_YEAR, waits: [CATARACT] }), CATARACT_ASK, openWait(/specific illnesses/)],
  ['specific wait running, match to the treatment unclear', pair({ start: THIS_YEAR, waits: [GENERIC] }), HERNIA_ASK, openWait(/specific illnesses/)],
  ['pre-existing wait running, condition printed on the schedule', pair({ start: LAST_YEAR, waits: [PED], listed: HYPERTENSION }), CATARACT_ASK, openWait(/pre-existing/)],
  ['maternity: the member joined after the policy started', pair({ start: OLD, since: LAST_YEAR, waits: [MATERNITY] }), DELIVERY_ASK, openWait(/maternity/)],
  ['maternity: insured before the printed start, wait over by that date only', pair({ start: THIS_YEAR, since: OLD, waits: [MATERNITY] }), DELIVERY_ASK, openWait(/maternity/)],
  ['only the wife joined late: her date counts, not the longest one', pair({ start: OLD, since: { 'm-self': OLD, 'm-wife': LAST_YEAR, 'm-mum': OLD }, waits: [CATARACT] }), CATARACT_ASK, openWait(/specific illnesses/)],
  ['three policies, all with a running specific wait', [...pair({ start: THIS_YEAR, waits: [CATARACT] }), policy({ start: THIS_YEAR, waits: [CATARACT] })], CATARACT_ASK, openWait(/specific illnesses/)],
];

// Lead ruling 2026-12-26: a renewal prints a new start date, so a start this year or last year proves no running wait when no earlier date was read.
const RENEWED = [
  ['renewed this year', pair({ start: THIS_YEAR, since: null, waits: [MATERNITY] }), DELIVERY_ASK, openWait(/maternity/)],
  ['renewed last year', pair({ start: LAST_YEAR, since: null, waits: [MATERNITY] }), DELIVERY_ASK, openWait(/maternity/)],
];
// Lead, 2026-12-26: with the patient's own date printed, a renewal alone softens nothing. The guard runs with both dates.
const RENEWED_DATED = [
  ['old printed date, wait over by both dates: firm', pair({ start: THIS_YEAR, since: OLD, waits: [INITIAL] }), CATARACT_ASK, claimOn('group cover')],
  ['printed date, wait running by both dates: firm', pair({ start: THIS_YEAR, since: '2025-06-01', waits: [MATERNITY] }), DELIVERY_ASK, (text) => denied(text)],
  ['no printed date, same short wait: not firm', pair({ start: '2026-12-10', since: null, waits: [INITIAL] }), CATARACT_ASK, openWait(/initial waiting period/)],
  ['old printed date, the dates give different answers: not firm', pair({ start: THIS_YEAR, since: OLD, waits: [CATARACT] }), CATARACT_ASK, openWait(/specific illnesses/)],
];

// Right today and must stay right.
const MUST_STAY = [
  ['every wait over', pair({ waits: [INITIAL, CATARACT, PED, MATERNITY] }), CATARACT_ASK, claimOn('group cover')],
  ['three policies, every wait over', [...pair({ waits: [CATARACT] }), policy({ waits: [CATARACT] })], CATARACT_ASK, claimOn('group cover')],
  ['maternity wait over by both dates', pair({ waits: [MATERNITY] }), DELIVERY_ASK, claimOn('group cover')],
  // A missing date is not a disagreement (lead's pass bar), so the policy's own date decides.
  ['old policy, no member date printed', pair({ start: OLD, since: null, waits: [MATERNITY, CATARACT] }), DELIVERY_ASK, claimOn('group cover')],
  ['maternity wait running by both dates', pair({ start: THIS_YEAR, since: '2025-06-01', waits: [MATERNITY] }), DELIVERY_ASK, (text) => { denied(text); assert.doesNotMatch(text, /2029/); }],
  ['maternity wait running from a printed continuous-cover date', pair({ start: THIS_YEAR, since: null, continuous: '2025-01-01', waits: [MATERNITY] }), DELIVERY_ASK, denied],
  ['only the mother joined late, the patient did not', pair({ since: { 'm-self': OLD, 'm-wife': OLD, 'm-mum': LAST_YEAR }, waits: [CATARACT] }), CATARACT_ASK, claimOn('group cover')],
  ['maternity wait does not touch a cataract', pair({ start: THIS_YEAR, since: THIS_YEAR, waits: [MATERNITY] }), CATARACT_ASK, claimOn('group cover')],
  ['pre-existing wait running, no condition declared or printed', pair({ start: THIS_YEAR, since: THIS_YEAR, waits: [PED] }), CATARACT_ASK, claimOn('group cover')],
  // The question matcher lets few relatives through; these two do reach the claim answer and must keep asking who the patient is.
  ['a relative who is not in the household', pair({ start: THIS_YEAR, waits: [CATARACT] }), 'Office or personal policy, which should I claim from for my brother cataract surgery? Bill Rs 90,000', asksWho],
  ['two people named', pair({ start: THIS_YEAR, waits: [CATARACT] }), 'Office or personal policy, which should I claim from for my wife or my mother cataract surgery? Bill Rs 90,000', asksWho],
  ['the group cover has no wait, the renewed personal policy has no member date', pair({ start: LAST_YEAR, since: null, waits: [MATERNITY] }, { waits: [wait('waiting_maternity', 0, 'day', 'Maternity waiting period')] }), DELIVERY_ASK, (text) => {
    claimOn('group cover')(text);
    assert.match(text, /I left out your personal policy: I could not confirm that its waiting periods are over\./);
    assert.doesNotMatch(text, /keeps the most money/);
  }],
  ['the wait runs only on the policy that is not chosen', pair({ start: OLD, since: LAST_YEAR, waits: [CATARACT] }, { since: OLD }), CATARACT_ASK, (text) => {
    claimOn('group cover')(text);
    // The other policy may be named only together with its open wait.
    for (const line of text.split('\n').filter((item) => /^Other option: claim this on your personal policy/.test(item))) assert.match(line, /wait/);
  }],
];

// One policy keeps its present guard.
const ONE_POLICY = [
  ['one policy, wait over', [policy({ waits: [CATARACT] })], CATARACT_ASK, claimOn('personal policy')],
  ['one policy, wait running', [policy({ start: THIS_YEAR, waits: [CATARACT] })], CATARACT_ASK, (text) => { openWait(/specific illnesses/)(text); assert.match(text, /This is the only policy on file/); }],
];
const ONE_POLICY_CHANGES = [
  ['one policy, maternity: insured before the printed start', [policy({ start: THIS_YEAR, since: OLD, waits: [MATERNITY] })], DELIVERY_ASK, openWait(/maternity/)],
];

for (const [group, rows] of Object.entries({ 'must change': MUST_CHANGE, renewed: RENEWED, 'renewed, date printed': RENEWED_DATED, 'must stay': MUST_STAY, 'one policy stays': ONE_POLICY, 'one policy changes': ONE_POLICY_CHANGES })) {
  for (const [name, policies, question, check] of rows) test(`${group}: ${name}`, async () => check(await ask(policies, question)));
}

test('with two or more policies the open-wait answer never says there is only one', async () => {
  for (const [, policies, question] of [...MUST_CHANGE, ...RENEWED]) assert.doesNotMatch(await ask(policies, question), /only policy on file/);
});
