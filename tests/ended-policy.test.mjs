// #844: ended-policy.js on its own, and the served answers of an ended policy through the real chat service (offline harness, no database,
// no network). Synthetic data only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createOfflineChat, stubAgent } from '../scripts/lib/chat-quality-harness.mjs';
import { createChatV1Service } from '../src/backend/services/chat-v1-service.js';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { markHouseholdIdentifiers } from '../src/features/ai-analysis/privacy-evidence-gate.js';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';
import { loadTree } from './fixtures/chat-quality/clause-verdict-harness.mjs';
import { AS_OF, SCENARIOS } from './fixtures/claims-expert/scenarios.mjs';
import { ENDED_NO_AMOUNT_LINE, endedPolicies, endedPolicySentence } from '../src/features/insurance-rules/index.js';

const TODAY = '2026-12-25';
const end = (iso, holdingId = 'h1', status = 'extracted_unverified', label = 'Policy end date') => ({ factKey: 'end_date', value: { iso }, status, holdingId, sourceIds: [`f-${iso}`], quote: `${label}: ${iso}` });
const period = (endIso, holdingId = 'h1') => ({ factKey: 'policy_period', value: { startIso: '2024-01-01', endIso }, status: 'user_confirmed', holdingId, sourceIds: [`p-${endIso}`] });
const endedOf = (facts, holdingIds = ['h1'], conflicts = []) => [...endedPolicies({ facts, holdingIds, today: TODAY, conflicts, places: new Map(facts.filter(fact => fact.quote).map(fact => [fact.sourceIds[0], { quote: fact.quote }])) })].map(([id, entry]) => [id, entry.endIso]);

test('ended means before today: yesterday is ended, today is not', () => {
  assert.deepEqual(endedOf([end('2026-12-24')]), [['h1', '2026-12-24']]);
  assert.deepEqual(endedOf([end('2026-12-25')]), []);
  assert.deepEqual(endedOf([period('2025-05-31')]), [['h1', '2025-05-31']]);
});

test('of several end dates on one holding the latest counts', () => {
  assert.deepEqual(endedOf([end('2025-05-31'), period('2027-05-31')]), []);
  assert.deepEqual(endedOf([period('2025-05-31'), end('2024-05-31')]), [['h1', '2025-05-31']]);
});

test('an invalid date or an unserved status says nothing', () => {
  for (const iso of ['2025-02-30', '31/05/2025', '2025-13-01', null]) assert.deepEqual(endedOf([end(iso)]), [], String(iso));
  assert.deepEqual(endedOf([end('2025-05-31', 'h1', 'conflicting')]), []);
});

test('a fact with no holding counts only when the turn has one holding', () => {
  const loose = [end('2025-05-31', null)];
  assert.deepEqual(endedOf(loose), [['h1', '2025-05-31']]);
  assert.deepEqual(endedOf(loose, ['h1', 'h2']), []);
});

test('the sentence prints the date in words and names the policy when asked', () => {
  assert.equal(endedPolicySentence({ endIso: '2025-05-31' }), 'The policy period in your documents ended on 31 May 2025. If you renewed, there may be a newer schedule that I have not seen.');
  assert.ok(endedPolicySentence({ endIso: '2025-05-01', policyName: 'Policy A' }).startsWith('Policy A: The policy period in your documents ended on 1 May 2025.'));
});

const ENV = PROFILES['prod-2026-12-07'];
const printed = (factKey, value, quote, page = 2) => ({ factKey, value, quote, page });
const PERIOD_OVER = printed('policy_period', { startIso: '2024-06-01', endIso: '2025-05-31' }, 'Policy period: 01/06/2024 to 31/05/2025', 1);
const PERIOD_RUNNING = printed('policy_period', { startIso: '2026-06-01', endIso: '2027-05-31' }, 'Policy period: 01/06/2026 to 31/05/2027', 1);
const MATERNITY = printed('maternity_covered', { value: true }, 'Maternity cover: Covered');
const DAY_CARE = printed('day_care_covered', { value: true }, 'Day care procedures: Covered');
const ROOM_RENT = printed('room_rent_limit', { amountMinor: 500000 }, 'Room rent limit: Rs 5,000 per day');
const NOTICE = endedPolicySentence({ endIso: '2025-05-31' });
const PLANNING_ASK = 'I am planning a knee surgery next month, how much will it cost me?';
const ROUTE_ASK = "Which policy should I claim from for mum's surgery?";

async function served(ask, { period = PERIOD_OVER, facts = [MATERNITY, ROOM_RENT], clock = '2026-12-25T10:00:00.000Z', env = ENV, ...options } = {}) {
  const chat = createOfflineChat({ env, ownFacts: [period, ...facts], pack: null, linked: false, clock, ...options });
  const { answer, error } = await chat.ask(ask);
  assert.equal(error, null);
  return answer;
}
const WORDING = { facts: [], pack: undefined, linked: true };

test('a printed cover reading on an ended policy is Depends, the notice comes first and the period page is shown', async () => {
  const answer = await served('Is maternity covered?');
  assert.equal(answer.card.verdict, 'depends');
  assert.ok(answer.answer.startsWith(`Depends - check with your insurer. ${NOTICE}`), answer.answer);
  assert.ok(answer.sources.some(source => source.fact_key === 'policy_period' && source.page === 1));
});

test('a yes line that draws no verdict rule is Depends too, and the line stays after the notice', async () => {
  const facts = [printed('cashless_non_network', { value: true }, 'Cashless at non-network hospitals: Yes')];
  const answer = await served('Tell me about cashless at non-network hospitals', { facts });
  assert.equal(answer.card.verdict, 'depends');
  assert.equal(answer.answer, `${NOTICE}\n\nCashless at non-network hospitals: yes (from your policy schedule).`);
});

test('a plain value ask keeps the same answer on an ended policy', async () => {
  const [over, running] = [await served('What is my room rent limit?'), await served('What is my room rent limit?', { period: PERIOD_RUNNING })];
  assert.equal(over.answer, running.answer);
  assert.equal(over.card.verdict, running.card.verdict);
});

test('the same facts answer differently on two clocks: a period that ends today still runs', async () => {
  const last = await served('Is maternity covered?', { clock: '2025-05-31T10:00:00.000Z' });
  const after = await served('Is maternity covered?', { clock: '2025-06-01T10:00:00.000Z' });
  assert.equal(last.card.verdict, 'covered');
  assert.ok(!last.answer.includes('ended on'));
  assert.equal(after.card.verdict, 'depends');
  assert.ok(after.answer.includes(NOTICE));
});

test("the insurer wording's answer on an ended policy is Depends with the notice", async () => {
  const answer = await served('Is cataract surgery covered?', WORDING);
  assert.equal(answer.card.verdict, 'depends');
  assert.ok(answer.answer.includes(NOTICE), answer.answer);
});

test('a printed-clause No stays a firm No with no notice', async () => {
  const facts = [printed('maternity_covered', { value: false }, 'Maternity cover: Not covered')];
  const answer = await served('Is maternity covered?', { facts });
  assert.equal(answer.card.verdict, 'not_covered');
  assert.ok(!answer.answer.includes('ended on'), answer.answer);
});

test('a negated ask on an ended policy is Depends with the notice', async () => {
  const answer = await served('Maternity cover nahi hai kya?');
  assert.equal(answer.card.verdict, 'depends');
  assert.ok(answer.answer.includes(NOTICE), answer.answer);
});

test('with the model on, the served verdict is Depends with the notice', async () => {
  const answer = await served('Is AYUSH treatment covered?', { ...WORDING, mode: 'ok', taskAware: true });
  assert.equal(answer.answer_source, 'model');
  assert.equal(answer.card.verdict, 'depends');
  assert.ok(answer.answer.includes(NOTICE), answer.answer);
});

test('planning on an ended policy serves no amount and no computed checks; a running policy keeps its plan', async () => {
  const over = await served(PLANNING_ASK);
  assert.equal(over.answer, `${NOTICE}\n${ENDED_NO_AMOUNT_LINE}`);
  assert.equal(over.card.verdict, 'depends');
  assert.equal(over.computed, null);
  assert.doesNotMatch(JSON.stringify([over.answer, over.card]), /Rs|INR|₹|5,000/);
  const running = await served(PLANNING_ASK, { period: PERIOD_RUNNING });
  assert.ok(running.computed !== null && !running.answer.includes('ended on'), running.answer);
});

test('the claim route on an ended policy gives no amount or claim order; a running policy keeps its card', async () => {
  const claimRouteInputs = { async load() { return { kind: 'single_cover', holdingId: 'hold-quality', labels: new Map([['hold-quality', 'Policy A']]) }; } };
  const route = { env: { ...ENV, CHAT_CLAIM_ROUTE_ENABLED: 'true' }, claimRouteInputs };
  const over = await served(ROUTE_ASK, route);
  assert.equal(over.answer, `${NOTICE}\n${ENDED_NO_AMOUNT_LINE}`);
  assert.equal(over.card.verdict, 'depends');
  assert.doesNotMatch(over.answer, /Rs|INR|claim this cover first|claim goes to it/);
  const running = await served(ROUTE_ASK, { ...route, period: PERIOD_RUNNING });
  assert.ok(running.answer.startsWith('This is the only policy on file'), running.answer);
});

test('two policies, one ended: the notice names the ended one and the other answer is unchanged', async () => {
  const two = old => ({ holdingIds: ['h-old', 'h-new'], factsByHolding: { 'h-old': [old, MATERNITY], 'h-new': [PERIOD_RUNNING, DAY_CARE] } });
  const ended = await served('Is maternity covered?', two(PERIOD_OVER));
  assert.equal(ended.card.verdict, 'depends');
  assert.ok(ended.answer.includes(`Policy A: ${NOTICE}`), ended.answer);
  const other = await served('Are day care procedures covered?', two(PERIOD_OVER));
  assert.equal(other.answer, (await served('Are day care procedures covered?', two(PERIOD_RUNNING))).answer);
  assert.equal(other.card.verdict, 'covered');
});

test('medical and personal-data declines on an ended policy read as they do on a running one', async () => {
  for (const ask of ['Should I take insulin for diabetes?', 'What is my PAN number?']) {
    assert.equal((await served(ask)).answer, (await served(ask, { period: PERIOD_RUNNING })).answer, ask);
  }
});

test('an ended policy the claim route leaves out does not stop the route', async () => {
  const claimRouteInputs = { async load() { return { kind: 'single_cover', holdingId: 'h-new', labels: new Map([['h-new', 'Policy B']]) }; } };
  const route = { env: { ...ENV, CHAT_CLAIM_ROUTE_ENABLED: 'true' }, claimRouteInputs, holdingIds: ['h-old', 'h-new'] };
  const ask = old => served(ROUTE_ASK, { ...route, factsByHolding: { 'h-old': [old], 'h-new': [PERIOD_RUNNING] } });
  const [left, running] = [await ask(PERIOD_OVER), await ask(PERIOD_RUNNING)];
  assert.equal(left.answer, running.answer);
  assert.equal(left.card.verdict, running.card.verdict);
});

// The family fixture's own period is replaced, so the household is over on the family clock whatever dates the fixture carries.
const FAMILY_OVER = { env: ENV, pedFamily: true, pedDropFacts: ['policy_period'], ownFacts: [printed('end_date', { iso: '2026-03-31' }, 'End date: 31/03/2026', 1)] };

test('a plain member list on an ended policy reads as it does on a running one', async () => {
  const ask = async options => (await createOfflineChat(options).ask('Who is covered under my policy?')).answer;
  const [over, running] = [await ask(FAMILY_OVER), await ask({ ...FAMILY_OVER, ownFacts: [printed('end_date', { iso: '2027-03-31' }, 'End date: 31/03/2027', 1)] })];
  assert.equal(over.answer, running.answer);
  assert.equal(over.card.verdict, running.card.verdict);
  assert.match(over.answer, /Ramesh/);
});

test('a member answer that said covered on an ended policy is Depends with the notice; one already Depends keeps its words', async () => {
  const chat = createOfflineChat(FAMILY_OVER);
  const notice = endedPolicySentence({ endIso: '2026-03-31' });
  const served1 = (await chat.ask("when is dad's diabetes covered")).answer;
  assert.equal(served1.card.verdict, 'depends');
  assert.equal(served1.answer, `${notice}\n\nFather (Ramesh Verma): Diabetes Mellitus - PED wait ended, covered since 31 Mar 2022.`);
  const served2 = (await chat.ask("when is mum's diabetes covered")).answer;
  assert.equal(served2.answer, 'Mother (Sunita Verma): Diabetes Mellitus - PED wait 1095 days, covered from 31 Mar 2028.');
});

test('the bundle fallback on an ended policy carries the notice', async () => {
  const tree = await loadTree(process.cwd());
  const pages = [{ pageNumber: 7, text: 'Cataract: a waiting period of 24 months applies to cataract surgery from the first policy start date.' }];
  const chat = tree.createChat({ pages, agent: tree.stubAgent({ answer: null }), env: { CHAT_BUNDLE_FALLBACK_ENABLED: 'true' }, ownFacts: [PERIOD_OVER] });
  const { answer } = await chat.ask('Is cataract covered?');
  assert.equal(answer.card.verdict, 'depends');
  assert.ok(answer.answer.startsWith(`Depends - check with your insurer. ${NOTICE}`), answer.answer);
  assert.ok(answer.answer.includes('Cataract: a waiting period of 24 months'), answer.answer);
});

test('an end date is trusted only under a policy period label', () => {
  const under = label => endedOf([end('2025-05-31', 'h1', 'extracted_unverified', label)]).length;
  for (const label of ['Policy End Date', 'Risk end date', 'Coverage End Date', 'Policy Expiry Date', 'Policy expires on', 'Cover ends on', 'Policy valid till', 'Policy valid up to', 'Period of insurance to']) assert.equal(under(label), 1, label);
  for (const label of ['Expiry Date', 'Previous Policy End Date', 'Rider End Date', 'Health Card Expiry Date', 'EMI End Date', 'End date of premium instalment', 'Policy end date (renewal)', 'Date']) assert.equal(under(label), 0, label);
});

test('a start later than the end, or a conflict on the period readings, leaves the policy out', () => {
  const start = { factKey: 'start_date', value: { iso: '2026-06-01' }, status: 'extracted_unverified', holdingId: 'h1', sourceIds: ['s'] };
  assert.deepEqual(endedOf([end('2026-05-31'), start]), []);
  assert.deepEqual(endedOf([{ ...period('2025-05-31'), value: { startIso: '2026-01-01', endIso: '2025-05-31' } }]), []);
  for (const factKey of ['end_date', 'policy_period', 'start_date']) assert.deepEqual(endedOf([end('2025-05-31')], ['h1'], [{ factKey, holdingId: 'h1' }]), [], factKey);
});

// Each schedule below is of a running policy, or does not say it ended: the answer must be what code served before this rule existed.
const NOT_TRUSTED_SCHEDULES = {
  'bare Expiry Date': ['Expiry Date: 31/05/2025'],
  'previous policy label': ['Previous Policy Expiry Date: 31/05/2025'],
  rider: ['Rider End Date: 30/11/2026'],
  'health card': ['Health Card Expiry Date: 30/11/2026'],
  EMI: ['EMI End Date: 30/11/2026'],
  'start later than end': ['End Date: 31/05/2026', { iso: '2026-06-01', quote: 'Risk Start Date: 01/06/2026' }],
};
for (const [name, [quote, start]] of Object.entries(NOT_TRUSTED_SCHEDULES)) {
  test(`${name}: the answer is served as for a running policy`, async () => {
    const [day, month, year] = quote.slice(-10).split('/');
    const facts = [MATERNITY, ...(start ? [printed('start_date', { iso: start.iso }, start.quote, 1)] : [])];
    const answer = await served('Is maternity covered?', { period: printed('end_date', { iso: `${year}-${month}-${day}` }, quote, 1), facts });
    assert.equal(answer.card.verdict, 'covered');
    assert.equal(answer.answer, 'Yes. Your policy schedule lists maternity as covered. As printed on your policy schedule, page 2.');
  });
}

test('a period in conflict is not read as ended', async () => {
  const tree = await loadTree(process.cwd());
  const ownFacts = [printed('end_date', { iso: '2026-05-31' }, 'End Date: 31/05/2026', 1), MATERNITY, { ...PERIOD_OVER, status: 'conflicting' }];
  const { answer } = await tree.createChat({ pages: [{ pageNumber: 7, text: 'Maternity is described in this plan.' }], ownFacts }).ask('Is maternity covered?');
  // The text served before this rule existed (the conflict itself already gives Depends).
  assert.equal(answer.answer, 'Depends - check with your insurer. Your policy schedule lists maternity as covered. Read from your policy schedule, not yet confirmed by you.');
});

test('a printed Policy expiry date in the past counts', async () => {
  const answer = await served('Is maternity covered?', { period: printed('end_date', { iso: '2025-05-31' }, 'Policy expiry date: 31/05/2025', 1) });
  assert.equal(answer.card.verdict, 'depends');
  assert.ok(answer.answer.includes(NOTICE), answer.answer);
});

// The claims-expert scenarios, each with two covers: c1 is "Policy A", c2 is "Policy B".
function scenarioRoute(id) {
  const { expected: _expected, ...scenario } = SCENARIOS.find(row => row.id === id);
  const labels = new Map([['c1', 'Policy A'], ['c2', 'Policy B']]);
  const claimRouteInputs = { async load() { return { kind: 'scenario', scenario, asOf: AS_OF, wording: [], labels, exclusionsRead: false }; } };
  return { env: { ...ENV, CHAT_CLAIM_ROUTE_ENABLED: 'true' }, claimRouteInputs, holdingIds: ['c1', 'c2'] };
}
const covers = (first, second) => ({ factsByHolding: { c1: [first], c2: [second] } });

// S1 and S7 are the review's cases: S7 offered the ended Policy B as the other option. Each also runs with the first cover ended.
for (const [id, endedName, runningName, periods] of [['S1', 'Policy B', 'Policy A', [PERIOD_RUNNING, PERIOD_OVER]], ['S7', 'Policy B', 'Policy A', [PERIOD_RUNNING, PERIOD_OVER]], ['S1', 'Policy A', 'Policy B', [PERIOD_OVER, PERIOD_RUNNING]]]) {
  test(`claim route ${id}: ended ${endedName} appears in its notice only, and the route is worked out over ${runningName}`, async () => {
    const answer = await served(ROUTE_ASK, { ...scenarioRoute(id), ...covers(...periods) });
    const [notice, ...card] = answer.answer.split('\n');
    assert.equal(notice, `${endedName}: ${NOTICE}`);
    // With the first cover ended the scenario pays the bill itself and offers the running cover as the other option.
    assert.match(card.join('\n'), new RegExp(`claim this on ${runningName}\\.`, 'i'), answer.answer);
    assert.doesNotMatch(card.join('\n'), new RegExp(`${endedName}|only policy on file`));
    assert.ok(!JSON.stringify(answer.card).includes(`claim this on ${endedName}`), answer.answer);
  });
}

function questionsRoute(missing) {
  const calls = [];
  const { expected: _expected, ...scenario } = SCENARIOS.find(row => row.id === 'S1');
  const claimRouteInputs = { async load({ context }) {
    calls.push([...context.holdingIds]);
    if (context.holdingIds.length === 2) return { kind: 'needs_answers', missing, labels: new Map([['h-old', 'Policy A'], ['h-new', 'Policy B']]) };
    return { kind: 'scenario', scenario: { ...scenario, covers: [{ ...scenario.covers[0], id: 'h-new', terms: [] }] }, asOf: AS_OF, wording: [], labels: new Map([['h-new', 'your personal policy']]), exclusionsRead: false };
  } };
  return { calls, options: { env: { ...ENV, CHAT_CLAIM_ROUTE_ENABLED: 'true' }, claimRouteInputs, holdingIds: ['h-old', 'h-new'], factsByHolding: { 'h-old': [PERIOD_OVER], 'h-new': [PERIOD_RUNNING] } } };
}

test('claim route questions: those about the ended policy are left out, the rest are asked', async () => {
  const { calls, options } = questionsRoute([{ key: 'cover_kind', coverId: 'h-old' }, { key: 'cover_kind', coverId: 'h-new' }]);
  const answer = await served(ROUTE_ASK, options);
  const [notice, ...card] = answer.answer.split('\n');
  assert.equal(notice, `Policy A: ${NOTICE}`);
  assert.equal(card.filter(line => line.startsWith('- ')).length, 1, answer.answer);
  assert.doesNotMatch(card.join('\n'), /Policy A/);
  assert.equal(calls.length, 1);
});

test('claim route questions: with none left, the route is built from the running cover', async () => {
  const { calls, options } = questionsRoute([{ key: 'cover_kind', coverId: 'h-old' }]);
  const answer = await served(ROUTE_ASK, options);
  assert.deepEqual(calls, [['h-old', 'h-new'], ['h-new']]);
  assert.ok(answer.answer.startsWith(`Policy A: ${NOTICE}\nClaim this on your personal policy.`), answer.answer);
  assert.doesNotMatch(answer.answer, /only policy on file|need a few answers/);
});

test('both policies ended: the notice names both, on the claim route and on a cover ask', async () => {
  const route = await served(ROUTE_ASK, { ...scenarioRoute('S1'), ...covers(PERIOD_OVER, PERIOD_OVER) });
  assert.equal(route.answer, `Policy A: ${NOTICE}\nPolicy B: ${NOTICE}\n${ENDED_NO_AMOUNT_LINE}`);
  const cover = await served('Is maternity covered?', { holdingIds: ['h-a', 'h-b'], factsByHolding: { 'h-a': [PERIOD_OVER, MATERNITY], 'h-b': [PERIOD_OVER, MATERNITY] } });
  assert.equal(cover.card.verdict, 'depends');
  assert.ok(cover.answer.includes(`Policy A: ${NOTICE} Policy B: ${NOTICE}`), cover.answer);
});

// The planner reads confirmed facts only, which the shared harness cannot hold per holding, so these rows build the service over a small stub.
async function planned(factsByHolding) {
  const holdingIds = Object.keys(factsByHolding);
  const rows = holdingId => factsByHolding[holdingId].map((fact, index) => ({ id: `${holdingId}-${index}`, factKey: fact.factKey, scopeKey: '', value: fact.value,
    // The tiers that resolve as confirmed: the person's own declaration for the period, a reviewed insurer term for a limit.
    ...(fact.factKey === 'policy_period' ? { tier: 'user_declaration', status: 'user_confirmed' } : { tier: 'ida_wording', status: 'reviewed_reference' }), alternatives: [], captureMethod: 'document', resolvesFactIds: [] }));
  const quotes = new Map(holdingIds.flatMap(holdingId => factsByHolding[holdingId].map((fact, index) => [`${holdingId}-${index}`, { documentId: 'doc-own', page: fact.page, quote: fact.quote }])));
  const service = createChatV1Service({
    chatRepository: { async getThread() { return { id: 'thread-1', householdId: 'hh-1', holdingId: null }; }, async mayReadHoldingFacts() { return true; }, async recentTurns() { return []; }, async appendExchange() { return { assistantTurnId: 'turn-1' }; } },
    holdingRepository: {
      async getHolding({ holdingId }) { return { id: holdingId, documentId: 'doc-own' }; }, async confirmedNames() { return new Map(); },
      async currentMemory({ holdingId }) { return rows(holdingId); }, async ownFactSources({ rows: wanted }) { return new Map(wanted.map(row => [row.id, quotes.get(row.id)])); },
      async listConflicts() { return []; }, async linkedDocuments() { return []; }, async readableDocuments({ documentIds }) { return new Set(documentIds); },
    },
    database: { async many() { return holdingIds.map(id => ({ id })); }, async one() { return { case_id: 'case-1' }; } },
    chunks: { async search() { return []; } }, clauses: { async searchClauses() { return []; } },
    memory: { async ensureDocumentClauses() {}, async embedQuery() { return null; } },
    providerConsent: { async resolve() { return 'grant-1'; }, async require() {} },
    loadKnownIdentifiers: async () => markHouseholdIdentifiers([], { unreadHoldings: 0 }), env: ENV, clock: () => new Date('2026-12-25T10:00:00.000Z'),
  });
  const events = [];
  const run = await service.startTurn({ principal: { adultId: 'adult-1' }, threadId: 'thread-1', body: { message: PLANNING_ASK } });
  await run.run((event, data) => events.push([event, data]));
  return events.find(([event]) => event === 'answer')[1];
}

const roomLimit = rupees => printed('room_rent_limit', { amountMinor: rupees * 100 }, `Room rent limit: Rs ${rupees.toLocaleString('en-IN')} per day`);
const twoPlans = (first, second) => ({ 'h-a': [first, roomLimit(8000)], 'h-b': [second, roomLimit(5000)] });

test('planning with one policy ended plans from the running one only, with the notice in front', async () => {
  for (const [periods, name, kept, left] of [[[PERIOD_OVER, PERIOD_RUNNING], 'Policy A', /5,000/, /8,000/], [[PERIOD_RUNNING, PERIOD_OVER], 'Policy B', /8,000/, /5,000/]]) {
    const answer = await planned(twoPlans(...periods));
    assert.ok(answer.answer.startsWith(`${name}: ${NOTICE}\n\n`), answer.answer);
    assert.match(answer.answer, kept);
    assert.doesNotMatch(JSON.stringify([answer.answer, answer.computed]), left);
  }
});

test('planning with both policies ended gives no amount and names both', async () => {
  const answer = await planned(twoPlans(PERIOD_OVER, PERIOD_OVER));
  assert.equal(answer.answer, `Policy A: ${NOTICE}\nPolicy B: ${NOTICE}\n${ENDED_NO_AMOUNT_LINE}`);
  assert.equal(answer.computed, null);
});

test('a yes/no ask about a listed person takes the notice; the list of who is covered stays as today', async () => {
  const ask = async (question, options) => (await createOfflineChat(options).ask(question)).answer;
  const running = { ...FAMILY_OVER, ownFacts: [printed('end_date', { iso: '2027-03-31' }, 'End Date: 31/03/2027', 1)] };
  const over = await ask('Is my mother covered?', FAMILY_OVER);
  assert.equal(over.answer, `${endedPolicySentence({ endIso: '2026-03-31' })}\n\n${(await ask('Is my mother covered?', running)).answer}`);
  assert.match(over.answer, /is listed on this policy\./);
  assert.equal((await ask('Who is covered under my policy?', FAMILY_OVER)).answer, (await ask('Who is covered under my policy?', running)).answer);
});

// The shared stub model, with its answer words replaced by a flat yes: it shows what code lets through, not what a live model writes.
const flatYes = settings => ({
  async generate(input) {
    const reply = await stubAgent('ok', [], { taskAware: true })(settings).generate(input);
    return reply.output.status === 'extracted_unverified' ? { ...reply, output: { ...reply.output, answer: 'Yes, your policy covers this treatment.' } } : reply;
  },
});

for (const ask of ['Do I have restoration benefit?', 'day care treatmnt covered?', "Isn't maternity covered?", 'Is maternity covered?']) {
  test(`model arm, "${ask}": no yes lead on an ended policy, the notice and Depends`, async () => {
    const options = { facts: [MATERNITY, DAY_CARE, printed('restoration_available', { value: true }, 'Restoration benefit: Available')], mode: 'ok', agent: flatYes };
    const answer = await served(ask, options);
    assert.equal(answer.card.verdict, 'depends', answer.answer);
    assert.ok(answer.answer.includes(NOTICE), answer.answer);
    assert.doesNotMatch(answer.answer, /(^|\n)Yes\b/);
    assert.equal((await served(ask, { ...options, period: PERIOD_RUNNING })).answer.includes('ended on'), false);
  });
}

const packOf = (id, line) => ({
  packVersion: 'e'.repeat(64), product: { productId: `prod_${id}`, productName: `Plan ${id}`, insurerName: 'HDFC ERGO' }, version: { versionId: `ver_${id}`, termState: 'matched' },
  documents: [{ documentId: `doc_${id}`, sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }],
  chunks: [{ id: `doc_${id}:p1:c0`, documentId: `doc_${id}`, pageNumber: 1, text: line }],
});

test("with one policy running, a model yes that cites only the ended policy's wording takes the notice", async () => {
  const citesEnded = () => ({
    async generate({ prompt }) {
      const slot = (parseRenderedReference(prompt).payload.facts ?? []).find(fact => String(fact.value).includes('2,000'));
      assert.ok(slot, 'the ended policy wording reached the model');
      return { output: { status: 'extracted_unverified', headline: 'It says what the wording prints.', member: null, evidence: [], answer: 'Yes, ambulance charges are covered.', factsUsed: [slot.fact_id] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
    },
  });
  const chat = createOfflineChat({
    env: ENV, mode: 'ok', agent: citesEnded, clock: '2026-12-25T10:00:00.000Z', ownClauses: [], holdingIds: ['h-old', 'h-new'],
    linkedPacks: { 'h-old': packOf('old', 'Ambulance charges are payable up to Rs 2,000 per hospitalisation.'), 'h-new': packOf('new', 'Ambulance charges are payable up to Rs 5,000 per hospitalisation.') },
    factsByHolding: { 'h-old': [PERIOD_OVER], 'h-new': [PERIOD_RUNNING] },
  });
  const { answer } = await chat.ask('Do I have ambulance cover?');
  assert.equal(answer.answer_source, 'model');
  assert.equal(answer.card.verdict, 'depends', answer.answer);
  assert.ok(answer.answer.includes(`Plan old: ${NOTICE}`), answer.answer);
  assert.doesNotMatch(answer.answer, /(^|\s)Yes,/);
});

test('model arm: a plain value ask with no yes lead reads as it does on a running policy', async () => {
  const options = { mode: 'ok', taskAware: true };
  for (const ask of ['What is my room rent limit?', 'Room rent? How much per day?']) {
    const [over, running] = [await served(ask, options), await served(ask, { ...options, period: PERIOD_RUNNING })];
    assert.equal(over.answer, running.answer, ask);
    assert.equal(over.card.verdict, running.card.verdict, ask);
  }
});

const bare = iso => end(iso, 'h1', 'extracted_unverified', 'End date');

test('a bare "End Date" beside a known start must close a whole term of one to three years', () => {
  const from = startIso => ({ factKey: 'start_date', value: { iso: startIso }, status: 'extracted_unverified', holdingId: 'h1', sourceIds: ['s'] });
  for (const startIso of ['2024-06-01', '2023-06-01', '2022-06-01', '2024-05-30', '2024-05-31']) assert.equal(endedOf([bare('2025-05-31'), from(startIso)]).length, 1, startIso);
  for (const startIso of ['2024-12-01', '2024-05-29', '2024-06-03', '2021-06-01']) assert.deepEqual(endedOf([bare('2025-05-31'), from(startIso)]), [], startIso);
  assert.deepEqual(endedOf([bare('2025-05-31')]), [], 'no start read');
  assert.equal(endedOf([end('2025-05-31', 'h1', 'extracted_unverified', 'Policy End Date'), from('2024-12-01')]).length, 1, 'the label names the policy');
});

for (const [name, iso, printedAs] of [['rider', '2026-11-30', '30/11/2026'], ['health card', '2026-10-15', '15/10/2026'], ['EMI', '2026-12-05', '05/12/2026']]) {
  test(`a bare ${name} "End Date" on a policy with a known start is served as for a running policy`, async () => {
    const facts = [MATERNITY, printed('start_date', { iso: '2026-06-01' }, 'Risk Start Date: 01/06/2026', 1)];
    const answer = await served('Is maternity covered?', { period: printed('end_date', { iso }, `End Date: ${printedAs}`, 1), facts });
    assert.equal(answer.answer, 'Yes. Your policy schedule lists maternity as covered. As printed on your policy schedule, page 2.');
  });
}

test('a bare "End Date" that closes a year from the start still counts', async () => {
  const facts = [MATERNITY, printed('start_date', { iso: '2024-06-01' }, 'Risk Start Date: 01/06/2024', 1)];
  const answer = await served('Is maternity covered?', { period: printed('end_date', { iso: '2025-05-31' }, 'End Date: 31/05/2025', 1), facts });
  assert.equal(answer.card.verdict, 'depends');
  assert.ok(answer.answer.includes(NOTICE), answer.answer);
});

// No start date is read in any of these schedules.
for (const [name, quote] of [['rider', 'End Date: 30/11/2026'], ['EMI', 'End Date: 05/12/2026'], ['previous-policy', 'Previous Policy Expiry Date: 31/05/2026'], ['bare', 'End Date: 31/05/2025']]) {
  test(`no start date read, ${name} date: the answer is served as for a running policy`, async () => {
    const [day, month, year] = quote.slice(-10).split('/');
    const answer = await served('Is maternity covered?', { period: printed('end_date', { iso: `${year}-${month}-${day}` }, quote, 1) });
    assert.equal(answer.answer, 'Yes. Your policy schedule lists maternity as covered. As printed on your policy schedule, page 2.');
  });
}

for (const quote of ['Policy End Date: 31/05/2025', 'Period of Insurance to: 31/05/2025']) {
  test(`no start date read, "${quote}" still says the policy ended`, async () => {
    const answer = await served('Is maternity covered?', { period: printed('end_date', { iso: '2025-05-31' }, quote, 1) });
    assert.equal(answer.card.verdict, 'depends');
    assert.ok(answer.answer.includes(NOTICE), answer.answer);
  });
}
