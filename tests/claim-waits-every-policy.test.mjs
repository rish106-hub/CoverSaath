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
const policy = ({ kind = 'retail_health', start = OLD, since = start, waits = [], listed = null, state = 'confirmed', continuous = null, sum = 500000, more = [], startQuote = true, people = null, answers = {} } = {}) => ({ people, answers, kind, start, since, waits, listed, state, continuous, sum, more, startQuote });
const pair = (shared, group = {}) => [policy(shared), policy({ ...shared, kind: 'group_health', ...group })];

async function ask(policies, question, { stored: failStored = false, household = {} } = {}) {
  const idOf = (index) => `hold-${index}`;
  const factsOf = (p) => [
    fact('sum_insured', { amountMinor: p.sum * 100 }, `Sum insured: Rs ${p.sum.toLocaleString('en-IN')}`),
    p.startQuote ? fact('start_date', { iso: p.start }, `Start date: ${p.start}`) : { factKey: 'start_date', value: { iso: p.start } },
    ...[fact('copay_percent', { bp: 0 }, 'Co-payment: 0%'), fact('deductible', { amountMinor: 0 }, 'Deductible: Rs 0')].filter((item) => !p.more.some((other) => other.factKey === item.factKey)), ...p.more,
    ...(p.continuous ? [fact('continuous_coverage_since', { iso: p.continuous }, `Continuous coverage since: ${p.continuous}`)] : []),
    ...(p.waits.some((item) => item.factKey === 'waiting_ped') ? [] : [wait('waiting_ped', 1, 'day', 'Pre-existing disease waiting period')]),
    ...p.waits.filter((item) => item.scopeKey === ''),
  ];
  const rowsOf = (p, index) => p.people?.(idOf(index)) ?? MEMBERS.map(({ id }) => ({
    id: `${idOf(index)}-${id}`, holdingId: idOf(index), memberId: id, state: p.state, page: 2, ageBand: '31-45', conditionsAnsweredAt: AT,
    insuredSince: p.since !== null && typeof p.since === 'object' ? p.since[id] ?? null : p.since, listedConditions: p.listed,
  }));
  const stored = policies.map((p, index) => ({
    id: idOf(index), kind: p.kind, kindSource: 'owner', claimPrimary: null, memberRows: rowsOf(p, index),
    facts: factsOf(p).map(({ factKey, value }) => ({ factKey, value, status: 'extracted_unverified', sourceTier: 'own_pdf', quote: null })),
    answers: { claim_used_this_year: { value: false, createdAt: AT }, ncb_on_claim: { value: 'kept', createdAt: AT }, ...p.answers },
    cashlessList: [{ ref: 'name:city care', cashless: true }], directoryCashless: null,
  }));
  const rowsByHolding = Object.fromEntries(policies.map((p, index) => [idOf(index), rowsOf(p, index)]));
  // Rows the shared resolver keeps apart from the other facts, as claim-inputs-service.js returns them.
  const scopedWaits = policies.flatMap((p, index) => p.waits.filter((item) => item.scopeKey !== '')
    .map((item) => ({ ...item, holdingId: idOf(index), sourceIds: [`${idOf(index)}-${item.scopeKey}`], documentId: `doc-${index}`, status: 'extracted_unverified', sourceTier: 'own_pdf' })));
  const port = createClaimRoutePort({
    claimInputs: { async chatAnswersFor({ asOf }) {
      if (failStored) throw new Error('stored answers not loaded');
      return { ...chatAnswersOf({ asOf, holdings: stored, household: { answers: { claim_priority: 'money', claim_cash_comfort: 'inr_50000', ...household } } }), hospitalName: 'city care', scopedWaits };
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
  // Was: a firm "claim this on your group cover" (a missing date is not a disagreement). Now, lead ruling 2026-12-26: with no joining date on any policy
  // the policy is named together with that condition.
  ['old policy, no member date printed', pair({ start: OLD, since: null, waits: [MATERNITY, CATARACT] }), DELIVERY_ASK, (text) => { notFirm(text); assert.match(text, /^Start with your group cover if the patient has been on it since it began/m); assert.match(text, /I could not see the joining date/); }],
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
    // Was: "I left out your personal policy: ..." Now, lead ruling 2026-12-26: each unproven policy gets a "may also pay" line.
    assert.match(text, /Your personal policy may also pay if its waiting period is over; I could not confirm that\./);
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

// Lead ruling 2026-12-26: a shortfall beside a policy that is not shown to pay is never a firm "you pay". It is stated with that policy's condition.
const BIG_ASK = 'Which policy should I claim on for my wife delivery, the bill is Rs 4,50,000?';
const ZERO_MATERNITY = wait('waiting_maternity', 0, 'day', 'Maternity waiting period');
const GROUP_3L = { kind: 'group_health', sum: 300000, waits: [ZERO_MATERNITY] };
const NO_FIRM_SHARE = /you pay Rs [1-9]|co-pay share is|paying yourself costs/;
const shortfall = (...parts) => (text) => {
  assert.match(text, /^Claim on your group cover first\.$/m);
  assert.doesNotMatch(text, NO_FIRM_SHARE);
  for (const part of parts) assert.ok(text.includes(part), `${part}\n---\n${text}`);
};
const SHORTFALL = [
  ['no joining date on the other policy', [policy({ start: OLD, since: null, waits: [MATERNITY] }), policy(GROUP_3L)], BIG_ASK, shortfall('the group cover pays Rs 3,00,000.',
    'Your personal policy may pay the remaining Rs 1,50,000 if the patient has been on it since it began on 1 April 2015; I could not see the joining date, so check that before you pay it yourself.')],
  ['no joining date, start date has no printed row: no date shown', [policy({ start: OLD, since: null, waits: [MATERNITY], startQuote: false }), policy(GROUP_3L)], BIG_ASK, (text) => {
    shortfall('may pay the remaining Rs 1,50,000 if the patient has been on it since it began; I could not see')(text);
    assert.doesNotMatch(text, /2015/);
  }],
  ['the dates disagree on the other policy', [policy({ start: OLD, since: LAST_YEAR, waits: [MATERNITY] }), policy(GROUP_3L)], BIG_ASK,
    shortfall('Your personal policy may pay the remaining Rs 1,50,000 if its waiting period is over; I could not confirm that, so check it before you pay that part yourself.')],
  ['the other policy has less cover left than the remainder', [policy({ start: OLD, since: null, waits: [MATERNITY], sum: 100000 }), policy(GROUP_3L)], BIG_ASK, shortfall('may pay up to Rs 1,00,000 of the remaining Rs 1,50,000 if')],
  ['the other policy has a co-pay that leaves less than the remainder', [policy({ start: OLD, since: null, waits: [MATERNITY], more: [fact('copay_percent', { bp: 8000 }, 'Co-payment: 80%')] }), policy(GROUP_3L)], BIG_ASK, shortfall('may pay part of the remaining Rs 1,50,000 if')],
  ['the shortfall is a co-pay on the group cover', [policy({ start: OLD, since: null, waits: [MATERNITY] }), policy({ ...GROUP_3L, sum: 500000, more: [fact('copay_percent', { bp: 1000 }, 'Co-payment: 10%')] })], DELIVERY_ASK, shortfall('may pay the remaining Rs 9,000 if')],
  ['two other policies, each named with its own condition', [policy({ start: OLD, since: null, waits: [MATERNITY] }), policy(GROUP_3L), policy({ start: OLD, since: LAST_YEAR, waits: [MATERNITY] })], BIG_ASK, (text) => {
    shortfall()(text);
    assert.equal(text.split('\n').filter((line) => line.includes('may pay the remaining Rs 1,50,000 if')).length, 2, text);
  }],
  // The other way round: with nothing unproven the amount stays firm.
  ['no other policy can pay: the firm amount stays', [policy({ start: THIS_YEAR, since: THIS_YEAR, waits: [MATERNITY] }), policy(GROUP_3L)], BIG_ASK, (text) => { claimOn('group cover')(text); assert.match(text, /you pay Rs 1,50,000 yourself/); }],
  ['both policies pay: the balance stays firm', [policy({ waits: [MATERNITY] }), policy(GROUP_3L)], BIG_ASK, (text) => { assert.match(text, /^Claim on your group cover first, then the balance on your personal policy\.$/m); assert.match(text, /you pay Rs 0 yourself/); }],
  ['no shortfall: the plain line and headline stay', [policy({ start: OLD, since: null, waits: [MATERNITY] }), policy(GROUP_3L)], DELIVERY_ASK, (text) => {
    claimOn('group cover')(text);
    assert.match(text, /the group cover pays Rs 90,000/); // S7: the amount shows when the sum insured row is printed.
    assert.match(text, /Your personal policy may also pay if the patient has been on it since it began; I could not see the joining date\./);
  }],
];
// S8: "no waiting period" is said of the group cover only from its own printed row.
const NO_GROUP_WAIT = /Your group cover has no waiting period for this treatment\./;
const GROUP_NO_WAIT = [
  ['printed zero, the other wait is open', [policy({ start: LAST_YEAR, since: null, waits: [MATERNITY] }), policy({ kind: 'group_health', waits: [ZERO_MATERNITY] })], DELIVERY_ASK, (text) => { claimOn('group cover')(text); assert.match(text, NO_GROUP_WAIT); }],
  ['zero with no printed row', [policy({ start: LAST_YEAR, since: null, waits: [MATERNITY] }), policy({ kind: 'group_health', waits: [{ factKey: 'waiting_maternity', scopeKey: '', value: { days: 0 } }] })], DELIVERY_ASK, (text) => { claimOn('group cover')(text); assert.doesNotMatch(text, NO_GROUP_WAIT); }],
  ['the group cover has a wait that is over', [policy({ start: LAST_YEAR, since: null, waits: [MATERNITY] }), policy({ kind: 'group_health', waits: [MATERNITY] })], DELIVERY_ASK, (text) => { claimOn('group cover')(text); assert.doesNotMatch(text, NO_GROUP_WAIT); }],
  ['printed zero for maternity, another group wait is over', [policy({ start: LAST_YEAR, since: null, waits: [MATERNITY] }), policy({ kind: 'group_health', waits: [ZERO_MATERNITY, INITIAL] })], DELIVERY_ASK, (text) => { claimOn('group cover')(text); assert.doesNotMatch(text, NO_GROUP_WAIT); }],
];

// The rest of the first review's findings, one row each.
const TOP_UP = { kind: 'top_up', sum: 1000000, more: [fact('deductible', { amountMinor: 30000000 }, 'Deductible: Rs 3,00,000')] };
const REVIEWED = [
  ['a small bill, every wait open: not firm', pair({ start: THIS_YEAR, waits: [CATARACT] }), 'Which policy should I claim on for my wife cataract surgery, the bill is Rs 40,000?', openWait(/specific illnesses/)],
  ['bonus on the policy that is not shown to pay is not called kept', [policy({ start: OLD, since: null, waits: [MATERNITY], more: [fact('ncb_current', { bp: 2000 }, 'No claim bonus: 20%'), fact('ncb_on_claim', { value: 'lost' }, 'The bonus is lost after a claim')] }), policy({ kind: 'group_health', waits: [ZERO_MATERNITY] })], DELIVERY_ASK, (text) => { claimOn('group cover')(text); assert.doesNotMatch(text, /bonus kept|keeps its no-claim bonus|keeps the most money/); }],
  ['the patient joined one policy late, the other pays', [policy({ start: OLD, since: { 'm-self': OLD, 'm-wife': LAST_YEAR, 'm-mum': OLD }, waits: [CATARACT] }), policy({ kind: 'group_health', waits: [CATARACT] })], CATARACT_ASK, (text) => { claimOn('group cover')(text); assert.match(text, /Your personal policy may also pay if its waiting period is over; I could not confirm that\./); }],
  ['three policies, two not shown to pay: one line each', [policy({ start: OLD, since: LAST_YEAR, waits: [CATARACT] }), policy({ kind: 'group_health', waits: [CATARACT] }), policy({ start: OLD, since: LAST_YEAR, waits: [CATARACT] })], CATARACT_ASK, (text) => { claimOn('group cover')(text); assert.equal(text.match(/may also pay if/g)?.length, 2, text); }],
  ['a top-up below its deductible is not offered', [policy({ waits: [CATARACT] }), policy({ ...TOP_UP, start: OLD, since: LAST_YEAR, waits: [CATARACT] })], CATARACT_ASK, (text) => { claimOn('personal policy')(text); assert.doesNotMatch(text, /top-up may/); }],
  ['a top-up above its deductible is offered with its condition', [policy({ waits: [MATERNITY], sum: 300000 }), policy({ ...TOP_UP, start: OLD, since: LAST_YEAR, waits: [MATERNITY] })], BIG_ASK, (text) => { assert.match(text, /^Claim on your personal policy first\.$/m); assert.doesNotMatch(text, NO_FIRM_SHARE); assert.match(text, /Your top-up may pay the remaining Rs 1,50,000 if its waiting period is over/); }],
  ['a printed waiver is no wait', pair({ start: THIS_YEAR, waits: [fact('waiting_maternity', { days: 0 }, 'Maternity waiting period: waived')] }), DELIVERY_ASK, claimOn('group cover')],
  ['dates disagree: no end date is shown', pair({ start: THIS_YEAR, since: OLD, waits: [CATARACT] }), CATARACT_ASK, (text) => { openWait(/specific illnesses/)(text); assert.doesNotMatch(text, /this wait ends on/); assert.match(text, /lead to different answers/); }],
  ['condition listed on one policy only: the other policy is not proven either', [policy({ start: THIS_YEAR, waits: [PED], listed: HYPERTENSION }), policy({ start: THIS_YEAR, kind: 'group_health', waits: [PED] })], 'Which policy should I claim on for my wife bypass surgery, the bill is Rs 90,000?', (text) => { assert.doesNotMatch(text, /^Claim/m); }],
];

// Lead ruling 2026-12-26: a wait that clearly applies and runs by every printed date shows that the policy does not pay today. No "may also pay", and the
// family's share is firm. A wait whose match to the treatment, or whose dates, are unclear keeps the policy unproven.
const RAN_OUT = { kind: 'group_health', sum: 300000, waits: [CATARACT] };
const BIG_CATARACT = 'Which policy should I claim on for my wife cataract surgery, the bill is Rs 4,50,000?';
const BIG_HERNIA = 'Which policy should I claim on for my wife hernia surgery, the bill is Rs 4,50,000?';
const stillRunning = (end) => (text) => {
  claimOn('group cover')(text);
  assert.doesNotMatch(text, /personal policy may/);
  assert.match(text, /you pay Rs 1,50,000 yourself/);
  assert.match(text, /Your personal policy cannot pay yet: the waiting period for this treatment is not over\./);
  assert.doesNotMatch(text, NO_GROUP_WAIT);
  if (end) assert.ok(text.includes(`the waiting period ends on ${end}`), text); else assert.doesNotMatch(text, /waiting period ends on/);
};
const unproven = (text) => { assert.match(text, /^Claim on your group cover first\.$/m); assert.match(text, /Your personal policy may pay the remaining Rs 1,50,000 if/); assert.doesNotMatch(text, NO_FIRM_SHARE); };
const RUNNING = [
  ['cataract wait, one printed date', [policy({ start: THIS_YEAR, waits: [CATARACT] }), policy(RAN_OUT)], BIG_CATARACT, stillRunning('1 April 2028')],
  ['cataract wait, two printed dates: no end date', [policy({ start: THIS_YEAR, since: LAST_YEAR, waits: [CATARACT] }), policy(RAN_OUT)], BIG_CATARACT, stillRunning(null)],
  // 30 days are not one calendar month, and the engine counts in months, so no end date is shown.
  ['initial wait', [policy({ start: '2026-12-10', waits: [INITIAL] }), policy(RAN_OUT)], BIG_CATARACT, stillRunning(null)],
  ['the group cover prints that it has none', [policy({ start: '2026-12-10', waits: [INITIAL] }), policy({ ...RAN_OUT, waits: [wait('waiting_initial', 0, 'day', 'Initial waiting period')] })], BIG_CATARACT, (text) => { claimOn('group cover')(text); assert.match(text, NO_GROUP_WAIT); assert.doesNotMatch(text, /personal policy may/); }],
  ['the other wait listed is maternity and is not cited', [policy({ start: THIS_YEAR, waits: [MATERNITY, CATARACT] }), policy(RAN_OUT)], BIG_CATARACT, stillRunning('1 April 2028')],
  ['row does not name the treatment: unproven', [policy({ start: THIS_YEAR, waits: [GENERIC] }), policy(RAN_OUT)], BIG_CATARACT, unproven],
  ['hernia under a generic row: unproven', [policy({ start: THIS_YEAR, waits: [GENERIC] }), policy(RAN_OUT)], BIG_HERNIA, unproven],
  ['the row excepts the treatment: unproven', [policy({ start: THIS_YEAR, waits: [fact('waiting_specific', CATARACT.value, 'Specified disease waiting period: 2 years except cataract')] }), policy(RAN_OUT)], BIG_CATARACT, unproven],
  ['over by one of two printed dates: unproven', [policy({ start: THIS_YEAR, since: OLD, waits: [CATARACT] }), policy(RAN_OUT)], BIG_CATARACT, unproven],
  ['new start, no date for the patient: unproven', [policy({ start: THIS_YEAR, since: null, waits: [CATARACT] }), policy(RAN_OUT)], BIG_CATARACT, unproven],
  ['the policy start is older than its continuous-cover date: unproven', [policy({ start: OLD, since: null, continuous: THIS_YEAR, waits: [CATARACT] }), policy(RAN_OUT)], BIG_CATARACT, unproven],
  ['an injury may lift the initial wait: unproven', [policy({ start: '2026-12-10', waits: [INITIAL] }), policy({ kind: 'group_health', sum: 300000 })], 'Which policy should I claim on for my wife fracture surgery, the bill is Rs 4,50,000?', unproven],
  ['none pays, one runs and one is unclear: only the unclear one is asked about', [policy({ start: THIS_YEAR, waits: [CATARACT] }), policy({ ...RAN_OUT, since: LAST_YEAR })], CATARACT_ASK, (text) => { openWait(/specific illnesses.*your group cover/)(text); assert.doesNotMatch(text, /personal policy/); }],
];

// Lead ruling 2026-12-26: the line comes back only from that policy's own printed member list.
const NOT_ON_GROUP = /Your group cover does not cover this family member\./;
const printedSelf = (more = {}) => (holdingId) => [{ id: `${holdingId}-self`, holdingId, memberId: 'm-self', state: 'confirmed', source: 'document', page: 2, insuredSince: OLD, listedConditions: null, ...more }];
const NOT_LISTED = [
  ['printed list without the patient', [policy({ start: THIS_YEAR, waits: [CATARACT] }), policy({ kind: 'group_health', people: printedSelf() })], CATARACT_ASK, (text) => { openWait(/specific illnesses/)(text); assert.match(text, NOT_ON_GROUP); }],
  ['no member list', [policy({ start: THIS_YEAR, waits: [CATARACT] }), policy({ kind: 'group_health', people: () => [] })], CATARACT_ASK, (text) => assert.doesNotMatch(text, NOT_ON_GROUP)],
  ['list added by the owner, not printed', [policy({ start: THIS_YEAR, waits: [CATARACT] }), policy({ kind: 'group_health', people: printedSelf({ source: 'owner_added', page: null }) })], CATARACT_ASK, (text) => assert.doesNotMatch(text, NOT_ON_GROUP)],
  ['a printed person not matched yet may be the patient', [policy({ start: THIS_YEAR, waits: [CATARACT] }), policy({ kind: 'group_health', people: (id) => [...printedSelf()(id), { ...printedSelf()(id)[0], id: `${id}-x`, memberId: null, state: 'read' }] })], CATARACT_ASK, (text) => assert.doesNotMatch(text, NOT_ON_GROUP)],
];

// Lead ruling 2026-12-26: with two or more policies only the employer cover ends with the job.
const LEAVING = { household: { claim_group_exit: 'months_6' } };
test('leaving the job: only the group cover is said to end', async () => {
  for (const policies of [pair({ waits: [CATARACT] }), [policy({ start: OLD, since: null, waits: [CATARACT] }), policy({ kind: 'group_health' })]]) {
    const text = await ask(policies, CATARACT_ASK, LEAVING);
    assert.match(text, /Your group cover ends when you leave your job/);
    assert.doesNotMatch(text, /Any of your covers/);
  }
});

// F12: when the stored waits cannot be loaded, the stored answers are gone too, so the kind of each policy is asked before any wait is checked.
test('two policies, stored waits not loaded: asks, never firm', async () => {
  const text = await ask(pair({ waits: [CATARACT] }), CATARACT_ASK, { stored: true });
  notFirm(text);
  assert.match(text, /Is Policy A from your employer, your own policy, a top-up or a government scheme\?/);
});

for (const [group, rows] of Object.entries({ 'still running': RUNNING, 'member list': NOT_LISTED, shortfall: SHORTFALL, 'group cover without a wait': GROUP_NO_WAIT, reviewed: REVIEWED, 'must change': MUST_CHANGE, renewed: RENEWED, 'renewed, date printed': RENEWED_DATED, 'must stay': MUST_STAY, 'one policy stays': ONE_POLICY, 'one policy changes': ONE_POLICY_CHANGES })) {
  for (const [name, policies, question, check] of rows) test(`${group}: ${name}`, async () => check(await ask(policies, question)));
}

test('with two or more policies the open-wait answer never says there is only one', async () => {
  for (const [, policies, question] of [...MUST_CHANGE, ...RENEWED]) assert.doesNotMatch(await ask(policies, question), /only policy on file/);
});
