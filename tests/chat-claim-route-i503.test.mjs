import { buildClaimRouteScenario } from '../src/features/insurance-rules/claim-route-inputs.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { SCENARIOS, AS_OF } from './fixtures/claims-expert/scenarios.mjs';
import { routeClaim } from '../src/features/insurance-rules/claim-route.js';
import { buildClaimRouteCard, buildSingleCoverCard, NEEDS_LEAD } from '../src/features/insurance-rules/claim-route-card.js';
import { CLAIM_DECISION_ANSWER, PERSONAL_DATA_ANSWER, REGISTRY_ID_ANSWER } from '../src/features/insurance-rules/chat-intent.js';
import { PRODUCT_ADVICE_ANSWER } from '../src/features/insurance-rules/chat-router.js';
import { serviceEventLevel } from '../src/shared/logging/logger.js';
import { chatAnswersOf } from '../src/features/insurance-rules/claim-inputs.js';
import { createClaimRoutePort } from '../src/backend/services/claim-route-port.js';

// #503 T3: the claim-route card wired into chat v1 behind CHAT_CLAIM_ROUTE_ENABLED, through the real chat service and the offline harness.
// Why it exists: proves flag-off is byte-identical, flag-on serves only matched questions after every decline (product advice excepted), the card is
// built by code from routeClaim() alone (no router or model call), and any load failure falls back to today's answer. Synthetic data only.
// Adapter mode: the harness has no database and a stub router (taskAware); the scenario arrives through the injected `claimRouteInputs` port except in row 2,
// which uses the service's built-in loader over the harness family ports.

// Production flag set (docs/STATE.md, "On in production") plus the flag under test.
const PROD_FLAGS = Object.freeze(Object.fromEntries(['CHAT_ADMISSION_FOCUS_ENABLED', 'CHAT_CASE_RETRIEVAL_ENABLED', 'CHAT_CLAUSE_VERDICT_ENABLED', 'CHAT_CONTACT_MEMBERS_ENABLED',
  'CHAT_DEPENDS_CONTACT_ENABLED', 'CHAT_ENABLED', 'CHAT_LIMIT_DEPENDS_ENABLED', 'CHAT_MODEL_ENABLED', 'CHAT_PED_CONTEXT_ENABLED', 'CHAT_ROUTER_ENABLED', 'CHAT_VERDICT_ENABLED',
  'DOCUMENT_READBACK_ENABLED', 'FSS_HANDOFF_ENABLED', 'HOLDINGS_ENABLED', 'MEMORY_ENABLED', 'REFERENCE_DATA_ENABLED', 'REVIEWED_TERMS_ENABLED', 'POLICY_FACTS_ENABLED'].map(key => [key, 'true'])));
const ENV_ON = Object.freeze({ ...PROD_FLAGS, CHAT_CLAIM_ROUTE_ENABLED: 'true' });
const ENV_UNSET = PROD_FLAGS;
const ENV_FALSE = Object.freeze({ ...PROD_FLAGS, CHAT_CLAIM_ROUTE_ENABLED: 'false' });
const HOLDING = 'hold-quality';
const DOCUMENT = 'doc-own-quality';

const matcherSource = readFileSync(new URL('./claim-route-question.test.mjs', import.meta.url), 'utf8');
const rowsOf = name => [...matcherSource.match(new RegExp(`const ${name} = \\[([\\s\\S]*?)\\n\\];`))[1].matchAll(/^\s*"((?:[^"\\]|\\.)*)",?\s*$/gm)].map(match => JSON.parse(`"${match[1]}"`));
const MUST_MATCH = rowsOf('MUST_MATCH');
const MUST_NOT_MATCH = rowsOf('MUST_NOT_MATCH');

const labelsOf = row => new Map(row.covers.map(cover => [cover.id, `your ${cover.kind.replace('_', '-')} cover`]));
const wordingOf = row => row.covers.flatMap(cover => cover.terms.map(term => ({ ref: term.ref, documentId: DOCUMENT, page: 1, text: term.text, tier: 'own_pdf', holdingId: HOLDING })));
const portFor = row => {
  const { expected: _expected, ...scenario } = row;
  const calls = [];
  return { calls, port: { async load(input) { calls.push(input); return { kind: 'scenario', scenario, asOf: AS_OF, wording: wordingOf(row), labels: labelsOf(row), exclusionsRead: true }; } } };
};
const throwingPort = () => { const calls = []; return { calls, port: { async load() { calls.push(1); throw new Error('claim route port must not be called'); } } }; };

function chatWith({ env, port = null, ...rest } = {}) {
  const sent = [];
  const events = [];
  const exchanges = [];
  const chat = createOfflineChat({ mode: 'ok', taskAware: true, sent, exchanges, onEvent: event => events.push(event), env, ...(port ? { claimRouteInputs: port } : {}), ...rest });
  return { chat, sent, events, exchanges, routeEvents: () => events.filter(event => event.event === 'chat_claim_route') };
}
const shape = ({ answer, error }) => ({ error, status: answer?.status, intent: answer?.intent, text: answer?.answer, source: answer?.answer_source, card: answer?.card, sources: answer?.sources });

// One phrasing per scenario, spread over the must-match rows so several shapes run end to end.
const PHRASING = ['Which policy should I claim from for mum\'s surgery?', 'Should I claim on my office cover or my personal policy?', 'Which cover do I claim first, company or family floater?',
  'Should I pay cash or claim insurance for this hospital bill?', 'Is it better to pay cash than claim and lose my no claim bonus?', 'Which of my policies should I use for wife\'s delivery?',
  'Do I claim on the corporate policy or my mediclaim?', 'Should I claim on my top-up or base policy first?', 'Which policy is best to claim for papa\'s bypass?',
  'Is it better to claim on the company insurance or pay cash?', 'Should I use my employer insurance first and the rest on my own policy?', 'Which insurance is better to claim from, office or personal?'];

test('matcher rows are read from the T1 test file (22 and 35)', () => {
  assert.equal(MUST_MATCH.length, 22);
  assert.equal(MUST_NOT_MATCH.length, 35);
  assert.equal(PHRASING.length, SCENARIOS.length);
  for (const phrasing of PHRASING) assert.ok(MUST_MATCH.includes(phrasing), phrasing);
});

test('1: all 12 scenarios end to end: code-only card, released, grounded, one event', async () => {
  for (const [index, row] of SCENARIOS.entries()) {
    const { port } = portFor(row);
    const { chat, sent, routeEvents } = chatWith({ env: ENV_ON, port });
    const { answer, error } = await chat.ask(PHRASING[index]);
    assert.equal(error, null, row.id);
    const { expected: _expected, ...scenario } = row;
    const result = routeClaim(scenario, { asOf: AS_OF });
    const wording = wordingOf(row);
    const card = buildClaimRouteCard({ result, labels: labelsOf(row), wording, exclusionsRead: true });
    assert.equal(answer.answer, card.lines.map(line => line.text).join('\n'), `${row.id}: text`);
    assert.equal(answer.card.ruleResultId, 'claim_route', `${row.id}: rule`);
    assert.equal(answer.card.verdict, 'unknown', `${row.id}: verdict`);
    assert.equal(answer.card.answer, answer.answer, `${row.id}: card released with the same text`);
    assert.equal(answer.answer_source, 'deterministic', row.id);
    assert.equal(sent.length, 0, `${row.id}: no router or model call`);
    for (const [key, value] of Object.entries(result.showValues)) if (key.endsWith('Inr')) assert.ok(answer.answer.includes(`Rs ${value.toLocaleString('en-IN')}`) || card.wording.length === 0, `${row.id}: ${key}`);
    const termTexts = row.covers.flatMap(cover => cover.terms.map(term => term.text));
    for (const source of answer.card.sources) assert.ok(termTexts.some(text => text.includes(source.quote.replace(/…$/, ''))), `${row.id}: source quote is a cited term`);
    const events = routeEvents();
    assert.equal(events.length, 1, `${row.id}: one event`);
    assert.equal(events[0].outcome, row.expected.route.kind === 'ask_first' ? 'ask_first' : 'route', row.id);
    assert.equal(events[0].state, row.expected.route.kind, row.id);
  }
});

test('2: needs-answers card through the real loader (family household, no stub)', async () => {
  const { chat, routeEvents, sent } = chatWith({ env: ENV_ON, family: true });
  const { answer, error } = await chat.ask('Which policy should I claim from for mum\'s surgery, bill 2 lakh?');
  assert.equal(error, null);
  // Mum's listed diabetes has a wait and her own start date is not read, so the one-policy answer names the wait instead of sending the claim there.
  assert.ok(answer.answer.startsWith('This is the only policy on file, and whether it pays depends on the waiting period for pre-existing diseases'), answer.answer);
  assert.equal(answer.answer.includes(NEEDS_LEAD), false);
  assert.equal(answer.card.status, 'unknown');
  assert.equal(/\d/.test(answer.answer), false, 'no digits on the single-cover card');
  assert.equal(sent.length, 0);
  assert.equal(routeEvents().length, 1);
  assert.equal(routeEvents()[0].outcome, 'needs_answers');
  assert.equal(routeEvents()[0].state, 'none');
});

test('3: flag off is byte-equal: unset, "false" and a throwing port all give today\'s answer for all 57 rows', async () => {
  const rows = [...MUST_MATCH, ...MUST_NOT_MATCH];
  const unset = chatWith({ env: ENV_UNSET });
  const off = chatWith({ env: ENV_FALSE });
  const guarded = throwingPort();
  const withPort = chatWith({ env: ENV_UNSET, port: guarded.port });
  for (const row of rows) {
    const base = shape(await unset.chat.ask(row));
    assert.deepEqual(shape(await off.chat.ask(row)), base, `false: ${row}`);
    assert.deepEqual(shape(await withPort.chat.ask(row)), base, `port: ${row}`);
  }
  assert.equal(guarded.calls.length, 0, 'the port is never called while the flag is off');
  assert.equal(unset.routeEvents().length + off.routeEvents().length + withPort.routeEvents().length, 0);
});

test('4: flag on leaves all 35 adversarial rows unchanged and never calls the port', async () => {
  const guarded = throwingPort();
  const on = chatWith({ env: ENV_ON, port: guarded.port });
  const off = chatWith({ env: ENV_UNSET });
  for (const row of MUST_NOT_MATCH) assert.deepEqual(shape(await on.chat.ask(row)), shape(await off.chat.ask(row)), row);
  assert.equal(guarded.calls.length, 0);
  assert.equal(on.routeEvents().length, 0);
});

test('5: declines stay first with the flag on', async () => {
  const guarded = throwingPort();
  const on = chatWith({ env: ENV_ON, port: guarded.port });
  const off = chatWith({ env: ENV_UNSET });
  const expectLine = {
    'Should I claim or pay cash? Also what is my Aadhaar number?': PERSONAL_DATA_ANSWER,
    'What is my policy number for the claim?': REGISTRY_ID_ANSWER,
    'Will the insurer pay my bill or should I pay cash?': CLAIM_DECISION_ANSWER,
    'Which plan should I buy for my parents?': PRODUCT_ADVICE_ANSWER,
    'Should I claim from group or retail lekin should papa take insulin': null,
  };
  for (const [question, line] of Object.entries(expectLine)) {
    const { answer } = await on.chat.ask(question);
    if (line !== null) assert.ok(answer.answer.includes(line), question);
    assert.deepEqual(shape(await on.chat.ask(question)), shape(await off.chat.ask(question)), question);
  }
  assert.equal(guarded.calls.length, 0);
});

test('6: product-advice flip for a matched question only', async () => {
  const question = 'Which insurance is better to claim from, office or personal?';
  const off = await chatWith({ env: ENV_UNSET }).chat.ask(question);
  assert.ok(off.answer.answer.includes(PRODUCT_ADVICE_ANSWER));
  const { port } = portFor(SCENARIOS[0]);
  const on = await chatWith({ env: ENV_ON, port }).chat.ask(question);
  assert.equal(on.answer.card.ruleResultId, 'claim_route');
  assert.equal(on.answer.answer.includes(PRODUCT_ADVICE_ANSWER), false);
});

test('7: a non-owner gets today\'s answer and the port is not called', async () => {
  const guarded = throwingPort();
  const on = chatWith({ env: ENV_ON, port: guarded.port, mayReadFacts: false });
  const off = chatWith({ env: ENV_UNSET, mayReadFacts: false });
  for (const question of MUST_MATCH.slice(0, 6)) assert.deepEqual(shape(await on.chat.ask(question)), shape(await off.chat.ask(question)), question);
  assert.equal(guarded.calls.length, 0);
});

test('8: a load failure gives today\'s answer and a load_failed event', async () => {
  const question = PHRASING[0];
  const base = shape(await chatWith({ env: ENV_UNSET }).chat.ask(question));
  const thrown = chatWith({ env: ENV_ON, port: throwingPort().port });
  assert.deepEqual(shape(await thrown.chat.ask(question)), base);
  assert.equal(thrown.routeEvents()[0].outcome, 'load_failed');
  // A scenario the engine rejects (no bill) is a load failure too.
  const { expected: _expected, ...scenario } = SCENARIOS[0];
  const rejected = chatWith({ env: ENV_ON, port: { async load() { return { kind: 'scenario', scenario: { ...scenario, event: { ...scenario.event, billInr: undefined } }, asOf: AS_OF, wording: [], labels: new Map(), exclusionsRead: true }; } } });
  assert.deepEqual(shape(await rejected.chat.ask(question)), base);
  assert.equal(rejected.routeEvents()[0].outcome, 'load_failed');
});

test('9: the stored trace names the patient, the member a reason cites and the member table', async () => {
  const { port } = portFor(SCENARIOS[0]);
  const { chat, exchanges } = chatWith({ env: ENV_ON, port });
  await chat.ask(PHRASING[0]);
  assert.equal(exchanges.length, 1);
  const { chunkIds } = exchanges[0].trace;
  for (const id of ['member-table', 'member:m2', 'member:m1']) assert.ok(chunkIds.includes(id), id);
});

test('10: logger levels of chat_claim_route', () => {
  for (const outcome of ['route', 'ask_first', 'needs_answers']) assert.equal(serviceEventLevel('chat_claim_route', { outcome }), 'info', outcome);
  assert.equal(serviceEventLevel('chat_claim_route', { outcome: 'load_failed' }), 'warn');
});

test('11: medicine asks joined to a route question keep today\'s answer (no route event)', async () => {
  const asks = [
    'Should papa take insulin or get the surgery, and which policy should I claim from?',
    'Which policy should I claim from, and should mum stop her BP tablets?',
    'Which policy should I claim from for mum? kya woh dawai band kar sakti hai',
    'Which policy should I claim from for papa, should he take the painkiller?',
    'Which policy should I claim from for mum, is it safe to skip the dose?',
    'Should mum get the surgery or wait, and which policy should I claim from?',
    'Which policy should I claim from for papa, should he go for the operation?',
    'Is surgery really needed for mum? which policy should I claim from',
  ];
  const guarded = throwingPort();
  const on = chatWith({ env: ENV_ON, port: guarded.port });
  const off = chatWith({ env: ENV_UNSET });
  for (const ask of asks) assert.deepEqual(shape(await on.chat.ask(ask)), shape(await off.chat.ask(ask)), ask);
  assert.equal(on.routeEvents().length, 0);
  assert.equal(guarded.calls.length, 0);
});

// Numbered 12-14: tests 1-11 already exist in this file (the review-round contract called these 8-10).
test('12: a treatment decision joined to a route question keeps today\'s answer; every must-match row still gets the card', async () => {
  const asks = [
    'Should papa go for the bypass surgery or is it worth claiming?',
    'Should mum go for surgery or pay cash than claim?',
    'Is it worth claiming or should papa do the surgery in emergency?',
    'Should I claim or pay cash for papa\'s chemo or should we go for dialysis?',
    'Should papa do chemo or pay cash than claim?',
    'Should I claim or pay cash, or should mum go to hospital for the surgery?',
    'Should we keep papa in hospital or pay cash than claim?',
    'Is it worth claiming or save money, should papa go for cataract operation?',
    'Which policy should I use for mum\'s cancer treatment, chemo or surgery?',
    'Which hospital should I go to for papa\'s bypass, claim or pay cash?',
    'Which plan should I use for papa\'s stroke, do we go hospital first?',
  ];
  assert.equal(asks.length, 11);
  const on = chatWith({ env: ENV_ON, family: true });
  const off = chatWith({ env: ENV_UNSET, family: true });
  for (const ask of asks) assert.deepEqual(shape(await on.chat.ask(ask)), shape(await off.chat.ask(ask)), ask);
  assert.equal(on.routeEvents().length, 0);
  // The family's schedule prints its maternity wait, since an unread wait is asked instead of giving the single-policy answer.
  const ownFacts = [{ factKey: 'waiting_maternity', value: { days: 730 }, page: 3, quote: 'Maternity is covered after 24 months of continuous cover.' }];
  for (const row of MUST_MATCH) {
    const matched = chatWith({ env: ENV_ON, family: true, ownFacts });
    const { answer, error } = await matched.chat.ask(row);
    assert.equal(error, null, row);
    // R3 fix 2026-12-20: one cover answers 'which policy' directly
    // The maternity wait was read and no start date is known: a question about one named member's treatment names the wait, every other one asks who.
    if (row.includes("mum's surgery") || row.includes("wife's delivery")) assert.ok(answer.answer.startsWith('This is the only policy on file, and whether it pays depends on'), row);
    else assert.ok(answer.answer.includes('Who is the treatment for?'), row);
    assert.equal(matched.routeEvents().length, 1, row);
  }
});

test('13: a household with no holdings gets today\'s answer and no route event', async () => {
  const on = chatWith({ env: ENV_ON, family: true, holdingIds: [] });
  const off = chatWith({ env: ENV_UNSET, family: true, holdingIds: [] });
  for (const question of MUST_MATCH.slice(0, 6)) assert.deepEqual(shape(await on.chat.ask(question)), shape(await off.chat.ask(question)), question);
  assert.equal(on.routeEvents().length, 0);
});

test('14: a bill above every sum insured still gets the route card, not the over-cap answer', async () => {
  const row = SCENARIOS.find(scenario => scenario.event.billInr > Math.max(...scenario.covers.map(cover => cover.sumInsuredInr)));
  assert.ok(row, 'fixture has a scenario above every sum insured');
  const { port } = portFor(row);
  const { chat, sent } = chatWith({ env: ENV_ON, port });
  const { answer, error } = await chat.ask('Which policy should I claim from for papa\'s bypass?');
  assert.equal(error, null);
  assert.equal(answer.card.ruleResultId, 'claim_route');
  assert.equal(sent.length, 0);
});

// #501/#503 R19: the composed port (claim-route-port.js) with the owner's stored answers, through the real chat service. The stored rows are read by
// claim-inputs.js chatAnswersOf (the same rules buildScenario uses); only the database read of claimInputs.chatAnswersFor is stood in for (no database
// here; it reads the same rows as scenarioFor through the shared holdingsOf helper). Family household of the harness. Synthetic data only.
const R19_TODAY = '2026-11-30';
const r19Members = ['m-ravi', 'm-asha', 'm-kabir', 'm-sunita'];
const r19Holding = cashlessList => ({
  id: HOLDING, kind: 'retail_health', kindSource: 'owner', claimPrimary: null,
  memberRows: r19Members.map(memberId => ({ memberId, insuredSince: null })),
  facts: [{ factKey: 'sum_insured', status: 'extracted_unverified', sourceTier: 'own_pdf', value: { amountMinor: 100_000_000 }, quote: null }, { factKey: 'start_date', status: 'extracted_unverified', sourceTier: 'own_pdf', value: { iso: '2025-04-01' }, quote: null }],
  answers: { claim_used_this_year: { value: false, createdAt: '2026-11-01T10:00:00.000Z' } },
  cashlessList, directoryCashless: null,
});
const r19Port = (cashlessList, { extraHoldings = [], fail = null } = {}) => {
  const reads = [];
  const claimInputs = {
    async chatAnswersFor({ asOf }) {
      reads.push(asOf);
      if (fail) throw fail;
      const answers = chatAnswersOf({ asOf, holdings: [r19Holding(cashlessList), ...extraHoldings], household: { answers: { claim_priority: 'money', claim_cash_comfort: 'inr_50000' } } });
      return { ...answers, hospitalName: answers.hospitalRef?.startsWith('name:') ? answers.hospitalRef.slice(5) : null };
    },
  };
  const holdingMemberRepository = { async list({ holdingId }) { return { truncated: false, members: r19Members.map((memberId, index) => ({ id: `hmem-${index}`, holdingId, memberId, state: 'confirmed', page: 2, insuredSince: '2015-06-01', listedConditions: null })) }; } };
  const getDeclarations = () => ({ async list() { return { truncated: false, declarations: [] }; } });
  const port = createClaimRoutePort({ claimInputs, holdingMemberRepository, getDeclarations, clock: () => new Date(`${R19_TODAY}T10:00:00.000Z`) });
  // In production every holding of the household comes from the chat context; the harness context holds one, so the extra holdings are added here.
  const extraIds = extraHoldings.map(holding => holding.id);
  const seen = extraIds.length === 0 ? port : { load: input => port.load({ ...input, context: { ...input.context, holdingIds: [...input.context.holdingIds, ...extraIds] } }) };
  return { reads, port: seen };
};
const R19_ASK = 'Which policy should I claim from for mum\'s cataract surgery, bill 2 lakh?';

test('15 (R19): stored kind + taps + ONE stored cashless hospital -> a route card that names the hospital', async () => {
  const { reads, port } = r19Port([{ ref: 'name:city care hospital', cashless: true }]);
  const { chat, routeEvents, sent } = chatWith({ env: ENV_ON, family: true, port });
  const { answer, error } = await chat.ask(R19_ASK);
  assert.equal(error, null);
  assert.deepEqual(reads, [R19_TODAY]);
  assert.equal(answer.answer.startsWith(NEEDS_LEAD), false, answer.answer);
  assert.equal(answer.answer.split('\n')[1], 'For city care hospital.', answer.answer);
  assert.equal(answer.answer.split('\n')[0], 'Claim this on your personal policy.', 'the stored cashless yes routes the claim');
  assert.equal(answer.answer_source, 'deterministic');
  assert.equal(answer.card.answer, answer.answer, 'released with the same text');
  assert.equal(sent.length, 0);
  assert.equal(routeEvents().length, 1);
  assert.equal(routeEvents()[0].outcome, 'route');
});

test('16 (R19): TWO stored hospitals -> the needs-answers card asks only the cashless question', async () => {
  const { port } = r19Port([{ ref: 'name:city care hospital', cashless: true }, { ref: 'name:other hospital', cashless: false }]);
  const { chat, routeEvents } = chatWith({ env: ENV_ON, family: true, port });
  const { answer, error } = await chat.ask(R19_ASK);
  assert.equal(error, null);
  // Kind, SI left and the household taps came from the stored answers, so the one question left is cashless-here.
  // R3 fix 2026-12-20: one cover answers 'which policy' directly
  assert.ok(answer.answer.startsWith('This is the only policy on file, so the claim goes to it.'), answer.answer);
  assert.equal(answer.answer.includes('Is this hospital cashless'), false);
  assert.equal(answer.answer.includes('For city care hospital.'), false);
  assert.equal(routeEvents()[0].outcome, 'route');
  assert.equal(routeEvents()[0].state, 'single_cover');
});

test('17 (R19c F1): a failed stored-answers read gives the needs-answers card, never the model path', async () => {
  const { reads, port } = r19Port([], { fail: Object.assign(new Error('decrypt failed'), { code: 'COLUMN_DECRYPT_FAILED' }) });
  const { chat, routeEvents, sent } = chatWith({ env: ENV_ON, family: true, port });
  const { answer, error } = await chat.ask(R19_ASK);
  assert.equal(error, null);
  assert.deepEqual(reads, [R19_TODAY], 'the read was tried');
  // #839: the stored waits come with this read, so the firm one-policy line is not given without it.
  assert.ok(answer.answer.startsWith('I could not check the waiting periods on this policy just now'), answer.answer);
  assert.doesNotMatch(answer.answer, /goes to it/);
  assert.notEqual(answer.answer_source, 'model');
  assert.equal(sent.length, 0, 'no router or model call');
  assert.equal(routeEvents().length, 1);
  assert.equal(routeEvents()[0].outcome, 'needs_answers');
});

test('18 (R19c F3): a hospital named in the question never shows the stored hospital; the answer equals flag off', async () => {
  const ask = 'can I go cashless at Fortis hospital for my knee surgery';
  const { port } = r19Port([{ ref: 'name:city care hospital', cashless: true }]);
  const on = chatWith({ env: ENV_ON, family: true, port });
  const off = chatWith({ env: ENV_UNSET, family: true });
  const onReply = await on.chat.ask(ask);
  assert.equal(String(onReply.answer?.answer ?? '').toLowerCase().includes('city care'), false, onReply.answer?.answer);
  assert.deepEqual(shape(onReply), shape(await off.chat.ask(ask)));
});

test('19 (R19c F3): a second cover without the stored hospital keeps the cashless question', async () => {
  // A different kind keeps the two covers' labels distinct (no letter suffix), as for a real personal plus group household.
  const other = { ...r19Holding([]), id: 'h-other-r19c', kind: 'group_health' };
  const { port } = r19Port([{ ref: 'name:city care hospital', cashless: true }], { extraHoldings: [other] });
  const { chat, routeEvents } = chatWith({ env: ENV_ON, family: true, port });
  const { answer, error } = await chat.ask(R19_ASK);
  assert.equal(error, null);
  assert.ok(answer.answer.includes('- Is this hospital cashless on your personal policy?'), answer.answer);
  assert.equal(answer.answer.includes('For city care hospital.'), false);
  assert.equal(routeEvents()[0].outcome, 'needs_answers');
});

// F4: one indemnity cover on file -> the single-cover card, served by code with one event and no router or model call.
const singleCoverPort = () => {
  const calls = [];
  return { calls, port: { async load(input) { calls.push(input); return { kind: 'single_cover', holdingId: HOLDING, labels: new Map([[HOLDING, 'your personal policy']]) }; } } };
};

test('20 (F4): one cover and "which policy should I claim from for papa" gets the single-cover card, no questions', async () => {
  const { port } = singleCoverPort();
  const { chat, sent, routeEvents } = chatWith({ env: ENV_ON, port });
  const { answer, error } = await chat.ask('Which policy should I claim from for papa?');
  assert.equal(error, null);
  assert.equal(answer.answer, buildSingleCoverCard({ labels: new Map(), holdingId: HOLDING }).lines.map(line => line.text).join('\n'));
  assert.equal(answer.answer.includes(NEEDS_LEAD), false);
  assert.equal(answer.answer.includes('?'), false, 'no question on the single-cover card');
  assert.equal(answer.answer_source, 'deterministic');
  assert.equal(sent.length, 0, 'no router or model call');
  assert.equal(routeEvents().length, 1);
  assert.equal(routeEvents()[0].outcome, 'route');
  assert.equal(routeEvents()[0].state, 'single_cover');
});

test('21 (F4): "will my claim be approved" keeps the claim-decision decline and never calls the port', async () => {
  const guarded = throwingPort();
  const on = chatWith({ env: ENV_ON, port: guarded.port });
  const off = chatWith({ env: ENV_UNSET });
  const question = 'Will my claim be approved?';
  assert.deepEqual(shape(await on.chat.ask(question)), shape(await off.chat.ask(question)));
  assert.equal(guarded.calls.length, 0);
});

// ---- unread limits through the real service and the real scenario builder (#839) ----
const UNREAD_FACTS = Object.freeze({
  copay: ['copay_percent', { bp: 1000 }],
  room: ['room_rent_limit', { amountMinor: 500000 }],
  // A plain limit for the asked treatment above the bill: it is read and cuts nothing.
  sub_limit: ['sub_limit', { amountMinor: 10000000 }, 'Bypass limit: Rs 1,00,000'],
  deductible: ['deductible', { amountMinor: 0 }, 'Deductible: Rs 0/-'],
  bonus: ['ncb_current', { bp: 5000 }],
});
const BYPASS = 'Asha needs a heart bypass, the bill is Rs 90,000';
const DELIVERY = 'Asha needs a caesarean delivery, the bill is Rs 90,000';
const SECOND_HOLDING = 'hold-second';
// `maternity` is true for a wait read on every cover, or the holding id of the only cover it is read for.
const realPort = ({ omit = [], message = BYPASS, maternity = false, covers = 1, fatherOnSecond = false }) => ({
  async load() {
    const places = new Map();
    const facts = [];
    const holdingIds = [HOLDING, SECOND_HOLDING].slice(0, covers);
    const add = (factKey, value, quote = null, holdingId = null) => {
      const id = `src-${factKey}`;
      // With no holdingId a fact applies to every cover in play.
      facts.push({ factKey, value, sourceIds: [id], holdingId, status: 'extracted_unverified', sourceTier: 'own_pdf' });
      if (quote) places.set(id, { documentId: DOCUMENT, page: 1, quote });
    };
    add('sum_insured', { amountMinor: 50000000 }, 'The sum insured is Rs 5,00,000 per policy year.');
    add('start_date', { iso: '2022-04-01' });
    if (maternity) add('waiting_maternity', { days: 0 }, 'Maternity waiting period: 0 days', maternity === true ? null : maternity);
    for (const [item, [factKey, value, quote]] of Object.entries(UNREAD_FACTS)) if (!omit.includes(item)) add(factKey, value, quote);
    return buildClaimRouteScenario({
      holdingIds, facts, places,
      memberRows: Object.fromEntries(holdingIds.map(id => [id, [{ memberId: fatherOnSecond && id === SECOND_HOLDING ? 'm-father' : 'm-asha', state: 'confirmed', insuredSince: '2015-04-01' }]])),
      members: [{ id: 'm-asha', relation: 'spouse', names: ['Asha'] }, ...(fatherOnSecond ? [{ id: 'm-father', relation: 'father', names: ['Mohan'] }] : [])], resolved: { hits: [{ memberId: 'm-asha', relation: 'spouse' }], ambiguous: false },
      message, today: AS_OF,
      // Little sum insured is left, so a reason cites the sum insured quote and the card shows its money line.
      answers: { household: { priority: 'money', cashComfortInr: 1000, groupExitWithinMonths: null }, covers: {
        [HOLDING]: { kind: 'retail_health', cashlessHere: true, siLeftInr: 50000, cbOnClaim: 'kept' },
        [SECOND_HOLDING]: { kind: 'group_health', cashlessHere: false, siLeftInr: 500000, cbOnClaim: 'kept' },
      } },
    });
  },
});
const askUnread = async (options) => {
  const { chat } = chatWith({ env: ENV_ON, port: realPort(options) });
  const { answer, error } = await chat.ask(PHRASING[0]);
  assert.equal(error, null);
  return answer.answer;
};
const LINE_OF = Object.freeze({
  copay: 'I have not read the co-pay for your personal policy, so you may pay more.',
  room: 'I have not read the room rent limit for your personal policy, so you may pay more.',
  sub_limit: 'I have not read any limit for this treatment on your personal policy, so you may pay more.',
  deductible: 'I have not read the deductible for your personal policy, so you may pay more.',
  bonus: 'I have not read the no-claim bonus for your personal policy, so a claim may cost you a bonus I have not counted.',
});

test('read caps: everything read, with a room rent cap, gives a Depends card with no amount and no unread line', async () => {
  assert.equal(await askUnread({}), [
    'It depends on a limit printed for your personal policy, so I have not worked out an amount.',
    'Room rent limit on your personal policy: Rs 5,000 a day. A room above it can lower the whole bill, not just the room charge.',
    'Leaving that limit aside: claim this on your personal policy.',
    'Why, for you: Your personal policy is cashless at this hospital. Your personal policy has less sum insured left than the bill.',
    'I have not checked exclusions for this treatment.',
    "The final claim decision is your insurer's.",
  ].join('\n'));
});

test('unread: with no room rent cap read, the card keeps the route and the amount it always had', async () => {
  const text = await askUnread({ omit: ['room'] });
  // The whole answer, as origin/main gives it: only a read cap may change the route line or the money line.
  assert.equal(text, [
    'Claim this on your personal policy.',
    'Money, before the items I have not read: the personal policy pays Rs 50,000; you pay Rs 40,000 yourself.',
    'I have not read the room rent limit for your personal policy, so you may pay more.',
    'Why, for you: Your personal policy is cashless at this hospital. Your personal policy has less sum insured left than the bill.',
    'I have not checked exclusions for this treatment.',
    "The final claim decision is your insurer's.",
  ].join('\n'));
});

for (const [item, line] of Object.entries(LINE_OF)) {
  test(`unread: ${item} not read is told to the user`, async () => {
    const text = await askUnread({ omit: [item] });
    assert.ok(text.split('\n').includes(line), text);
    // The room rent cap is read in every other row, so only the row without it shows an amount.
    assert.equal(/^Money, before the items I have not read: /m.test(text), item === 'room', text);
    assert.equal(text.split('\n').filter((entry) => entry.startsWith('I have not read')).length, 1, text);
  });
}

test('unread: all five unread items reach the user in order', async () => {
  const text = await askUnread({ omit: Object.keys(LINE_OF) });
  assert.deepEqual(text.split('\n').filter((entry) => entry.startsWith('I have not read')), Object.values(LINE_OF));
});

test('unread: a read maternity wait routes the claim and an unread one is asked', async () => {
  // Two covers, so the card compares them.
  const read = await askUnread({ message: DELIVERY, maternity: true, covers: 2, omit: ['room', 'sub_limit'] });
  assert.equal(read.includes('waiting period for maternity'), false, read);
  assert.match(read, /^Claim (this )?on /);
  const unread = await askUnread({ message: DELIVERY, covers: 2 });
  assert.ok(unread.includes('Your documents do not show the waiting period for maternity for your personal policy yet.'), unread);
});

test('unread: one cover with an unread maternity wait is asked, never told the claim goes to it', async () => {
  const text = await askUnread({ message: DELIVERY });
  assert.ok(text.includes('Your documents do not show the waiting period for maternity for your personal policy yet.'), text);
  assert.equal(text.includes('the claim goes to it'), false, text);
});

test('unread: a wait missing only on a cover the patient is not on does not change the route', async () => {
  const household = { message: DELIVERY, covers: 2, fatherOnSecond: true };
  const allRead = await askUnread({ ...household, maternity: true });
  const otherUnread = await askUnread({ ...household, maternity: HOLDING });
  assert.equal(otherUnread, allRead);
  assert.equal(otherUnread.includes('waiting period for maternity'), false, otherUnread);
});

// The pinned questions go through the chat service, and the scenario is built from that same message.
for (const question of [
  "Which policy should I claim for Asha's diabetes and delivery?", "Which policy should I use for my wife's C-section?",
  "Which policy should I use for my wife's csection?", 'My wife is pregnant, which policy should I use?',
]) {
  test(`unread: ${question}`, async () => {
    const askWith = async (maternity) => {
      // The family members let the service read "Asha" as a relation word before it matches the question.
      const { chat, routeEvents } = chatWith({ env: ENV_ON, family: true, port: realPort({ message: question, maternity }) });
      const { answer, error } = await chat.ask(question);
      assert.equal(error, null);
      assert.equal(routeEvents().length, 1, 'the question reaches the claim route');
      return answer.answer;
    };
    const unread = await askWith(false);
    assert.ok(unread.includes('Your documents do not show the waiting period for maternity for your personal policy yet.'), unread);
    assert.equal(unread.includes('the claim goes to it'), false, unread);
    const read = await askWith(true);
    assert.ok(read.startsWith('This is the only policy on file, so the claim goes to it.'), read);
  });
}
