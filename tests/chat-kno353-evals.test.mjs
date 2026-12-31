// KNO-353: the acceptance rows E1 to E30 for a household whose policies include one that has ended (P4) or one whose sum insured or premium was not read (P5).
// Rows marked "= BASE" compare with tests/fixtures/kno353-base.json, captured from the code before the change (commit 37716ad4), so they prove what must not
// change. Row E28 is the unchanged tests/chat-multi-policy-a8-citation.test.mjs. Synthetic policies, offline ports and local stubs only.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';
import { endedPolicies, keepsEndedPolicies } from '../src/features/insurance-rules/ended-policies.js';
import { createChatV1Service } from '../src/backend/services/chat-v1-service.js';
import { markHouseholdIdentifiers } from '../src/features/ai-analysis/privacy-evidence-gate.js';
import { buildPack } from './fixtures/chat-quality/optima-like-pack.mjs';
import { AS_OF, SCENARIOS } from './fixtures/claims-expert/scenarios.mjs';

const POLICIES = {
  K: { name: 'Karvi Shield Plus', insurer: 'Quorel General', sumMinor: 50_000_000, ambulance: '1,500', maternity: '11,000' },
  M: { name: 'Morvane Health Plus', insurer: 'Vantrel Assurance', sumMinor: 100_000_000, ambulance: '2,500', maternity: '22,000' },
  N: { name: 'Nirmaya Delta Care', insurer: 'Ombrex Insurance', sumMinor: 70_000_000, ambulance: '3,500', maternity: '33,000' },
  S: { name: 'Selvane Family Cover', insurer: 'Tarnis Health', sumMinor: 30_000_000, ambulance: '4,500', maternity: '44,000' },
  L: { name: 'Lumora Secure', insurer: 'Pellivar General', sumMinor: 150_000_000, ambulance: '5,500', maternity: '55,000' },
  D: { name: 'Dhruvika Arogya', insurer: 'Yostrel Insurance', sumMinor: 200_000_000, ambulance: '6,500', maternity: '66,000' },
  R: { name: 'Ravuna Protect', insurer: 'Cindrel Assurance', sumMinor: 40_000_000, ambulance: '7,500', maternity: '77,000' },
};
const C = '2026-12-31T06:00:00Z';
const AMB = 'Is ambulance covered?';
const SUM = 'What is my sum insured?';
const MAT = 'Is maternity covered?';
const ENV = { ...PROFILES['prod-2026-12-07'], CHAT_MULTI_POLICY_ENABLED: 'true' };
const MODES = { off: { mode: 'off' }, cite: { mode: 'cite', taskAware: true } };

const fact = (factKey, value, extra = {}) => ({ factKey, value, page: 1, quote: factKey.replaceAll('_', ' '), ...extra });
const run = fact('policy_period', { startIso: '2026-06-01', endIso: '2027-05-31' });
const ended = day => fact('policy_period', { startIso: '2024-01-01', endIso: day });
const endDate = day => fact('end_date', { iso: day });
const money = amountMinor => fact('sum_insured', { amountMinor });
const sumOf = id => money(POLICIES[id].sumMinor);
const amb = id => `Ambulance charges are payable up to Rs ${POLICIES[id].ambulance} per hospitalisation.`;
const mat = id => `Maternity expenses are covered up to Rs ${POLICIES[id].maternity} under this policy.`;

const holdingId = id => `hold-${id.toLowerCase()}`;
const packOf = (id, wording) => ({
  packVersion: 'e'.repeat(64), product: { productId: `prod_${id.toLowerCase()}`, productName: POLICIES[id].name, insurerName: POLICIES[id].insurer },
  version: { versionId: `ver_${id.toLowerCase()}`, termState: 'matched' },
  documents: [{ documentId: `doc_${id.toLowerCase()}`, sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }],
  chunks: [{ id: `doc_${id.toLowerCase()}:p1:c0`, documentId: `doc_${id.toLowerCase()}`, pageNumber: 1, text: wording(id) }],
});
// One household: `held` is { [policy id]: fact[] } in holding order. `only` cuts it to some policies (the twin of a row).
const home = (held, { wording = amb, mode = 'off', only = null, ...options } = {}) => {
  const ids = Object.keys(held);
  const by = (list, value) => Object.fromEntries(list.map(id => [holdingId(id), value(id)]));
  const named = ids.filter(id => POLICIES[id]);
  return {
    holdingIds: (only ?? ids).map(holdingId), linkedPacks: by(named, id => packOf(id, wording)), factsByHolding: by(ids, id => held[id]),
    confirmedNames: by(named, id => ({ insurerName: POLICIES[id].insurer, productName: POLICIES[id].name })), clauseDocumentByHolding: by(ids, id => `doc_${id.toLowerCase()}`),
    ownFacts: [], ownClauses: [], clock: C, env: ENV, ...MODES[mode], ...options,
  };
};
async function ask(spec, question) {
  const exchanges = [];
  const logged = [];
  const chat = createOfflineChat({ ...spec, exchanges, onEvent: event => logged.push(event) });
  const { answer, events, error } = await chat.ask(question);
  return { answer, events, error, exchanges, logged, sent: chat.sent, calls: chat.sent.length, text: answer?.answer ?? '', shown: JSON.stringify([answer?.answer, answer?.card]) };
}

// The BASE rows: each is registered here once, so the capture and the assertion run the same inputs.
const FIXTURE = new URL('./fixtures/kno353-base.json', import.meta.url);
const BASE_COMMIT = '37716ad4';
const baseRows = new Map();
const base = (key, spec, question) => { assert.ok(!baseRows.has(key), key); baseRows.set(key, { spec, question }); return key; };
const plain = value => JSON.parse(JSON.stringify(value));
const keptOf = result => plain({ answer: result.answer.answer, card: result.answer.card, answer_source: result.answer.answer_source, calls: result.calls });
// A row whose own inputs do not meet its stated precondition on the base commit, or that the spec contradicts. It stays asserted in full and carries `todo`;
// the X test of the same number proves the same rule on inputs that do meet it.
const INVALID = {
  E10: 'BASE shows no ambulance amount for either ambulance question, and "When does my policy end?" is not a history question under spec rule 3',
  E11: 'BASE is a not-found text without an ambulance amount for both history questions',
  E12: 'BASE is a not-found text without an ambulance amount for both questions',
  E17: 'variant b never calls the answer model on these inputs, so the provider-unavailable text cannot appear',
};
const invalid = row => ({ todo: `KNO-353 ${row}: ${INVALID[row]}` });
const capturing = process.env.KNO353_CAPTURE_BASE === '1';
const BASE = capturing ? {} : JSON.parse(readFileSync(FIXTURE, 'utf8'));
// The row run on the code under test, beside the answer captured before the change.
async function pair(key) {
  const { spec, question } = baseRows.get(key);
  const now = await ask(spec, question);
  same3(now, key);
  return { key, now, was: BASE[key] };
}
const assertBase = ({ key, now, was }) => assert.deepEqual(keptOf(now), was, key);

const LEFT = (tag, date, running) => `${tag} is not used in this answer: the document I read says it ended on ${date}. If you renewed it, add the new policy document. This answer is about ${running}.`;
const ENDED = (tag, date) => `${tag} has ended: the document I read says it ended on ${date}.`;
const NOT_USED = 'is not used in this answer';
const HAS_ENDED = 'has ended: the document I read';
const noLine = (result, label = '') => { for (const part of [NOT_USED, HAS_ENDED]) assert.ok(!result.shown.includes(part), `${label}: ${result.text}`); };
const without = (result, parts) => { for (const part of parts) assert.ok(!result.shown.includes(part), `"${part}" is shown: ${result.text}`); };
const holds = (result, part, label = '') => assert.ok(result.text.includes(part), `${label} "${part}" is missing: ${result.text}`);
const traced = (result, ids) => { for (const id of ids) assert.ok(result.exchanges[0].trace.holdingIds.includes(holdingId(id)), `${id} is not in the stored trace`); };
function same3(result, label = '') {
  assert.equal(result.error, null, label);
  assert.ok(result.text.trim(), `${label}: empty answer`);
  assert.equal(result.answer.card.answer, result.text, label);
  assert.equal(result.events.filter(([event]) => event === 'delta').map(([, data]) => data.text).join(''), result.text, label);
  assert.equal(result.exchanges[0].assistant.text, result.text, label);
}
const tail = ({ key, now, was }, lines) => {
  assert.ok(now.text.startsWith(`${was.answer}\n\n`), `${key}: ${now.text}`);
  assert.deepEqual(now.text.slice(was.answer.length + 2).split('\n').sort(), [...lines].sort(), key);
};
const linesNaming = (result, id) => {
  const lines = result.text.split('\n').filter(line => line.includes(`${POLICIES[id].name}:`));
  assert.ok(lines.length > 0, `no ${POLICIES[id].name} line: ${result.text}`);
  return lines;
};
const NOT_READ = /I have not read .* for this policy yet/;
const notRead = (result, id) => { for (const line of linesNaming(result, id)) { assert.match(line, NOT_READ); assert.doesNotMatch(line, /\d/); } };
// The row's answer beside the same household holding only its running policies.
async function withTwin(held, running, question, options = {}) {
  const twin = await ask(home(held, { ...options, only: running }), question);
  const now = await ask(home(held, options), question);
  same3(now, question);
  return { twin, now };
}

test('E1 an ended policy is left out of the answer and named after it', async () => {
  const { twin, now } = await withTwin({ K: [ended('2025-03-05')], M: [run] }, ['M'], AMB);
  holds(twin, '2,500');
  assert.equal(now.text, `${twin.text}\n\n${LEFT('Karvi Shield Plus', '5 March 2025', 'Morvane Health Plus')}`);
  without(now, ['1,500']);
  traced(now, ['K', 'M']);
});

test('E2 nothing of an ended policy is sent to the model', async () => {
  const { twin, now } = await withTwin({ K: [ended('2025-03-05'), sumOf('K')], M: [run, sumOf('M')] }, ['M'], MAT, { wording: mat, mode: 'cite' });
  assert.ok(now.calls > 0);
  assert.deepEqual(now.sent, twin.sent);
  for (const part of ['Karvi Shield Plus', 'Quorel', '11,000', '5,00,000', '50000000']) assert.ok(!now.sent.join('\n').includes(part), part);
  assert.equal(now.text, `${twin.text}\n\n${LEFT('Karvi Shield Plus', '5 March 2025', 'Morvane Health Plus')}`);
  traced(now, ['K']);
});

test('E3 one ended policy of three, known by its end date only', async () => {
  const { twin, now } = await withTwin({ L: [run], D: [endDate('2024-11-18')], R: [run] }, ['L', 'R'], AMB);
  assert.ok(/5,500|7,500/.test(twin.text), twin.text);
  assert.equal(now.text, `${twin.text}\n\n${LEFT('Dhruvika Arogya', '18 November 2024', 'Lumora Secure and Ravuna Protect')}`);
  without(now, ['6,500']);
  traced(now, ['D']);
});

test('E4 an unnamed ended policy keeps its letter', async () => {
  const { twin, now } = await withTwin({ U1: [ended('2025-03-05'), money(80_000_000)], U2: [run, money(90_000_000)] }, ['U2'], SUM);
  holds(twin, '9,00,000');
  assert.equal(now.text, `${twin.text}\n\n${LEFT('Policy A', '5 March 2025', 'Policy B')}`);
  without(now, ['8,00,000']);
});

test('E5 letters never shift when the first of three unnamed policies ended', async () => {
  const now = await ask(home({ U1: [ended('2025-03-05'), money(80_000_000)], U2: [run, money(90_000_000)], U3: [run, money(60_000_000)] }), SUM);
  same3(now);
  const lines = now.text.split('\n');
  assert.equal(lines.at(-1), LEFT('Policy A', '5 March 2025', 'Policy B and Policy C'));
  without(now, ['8,00,000']);
  assert.ok(lines.some(line => line.startsWith('Policy B:') && line.includes('9,00,000')), now.text);
  assert.ok(lines.some(line => line.startsWith('Policy C:') && line.includes('6,00,000')), now.text);
  assert.ok(lines.slice(0, -1).every(line => !line.includes('Policy A')), now.text);
});

const E6 = [
  base('E6 a', home({ K: [ended('2026-12-31')], S: [run] }, { clock: '2026-12-31T06:00:00Z' }), AMB),
  base('E6 b', home({ K: [ended('2026-12-31')], S: [run] }, { clock: '2026-12-31T20:00:00Z' }), AMB),
];
test('E6 a policy ending today is running, one that ended yesterday is not', async () => {
  for (const key of E6) { const row = await pair(key); assertBase(row); noLine(row.now, key); }
  const { twin, now } = await withTwin({ K: [endDate('2026-12-30'), ended('2026-12-30')], S: [run] }, ['S'], AMB, { clock: '2026-12-31T00:00:00Z' });
  assert.equal(now.text, `${twin.text}\n\n${LEFT('Karvi Shield Plus', '30 December 2026', 'Selvane Family Cover')}`);
});

test('E7 a Hinglish question', async () => {
  const { twin, now } = await withTwin({ M: [ended('2025-03-05')], L: [run] }, ['L'], 'Kya ambulance cover hai?');
  holds(twin, '5,500');
  assert.equal(now.text, `${twin.text}\n\n${LEFT('Morvane Health Plus', '5 March 2025', 'Lumora Secure')}`);
  without(now, ['2,500']);
});

test('E8 a sum insured is never borrowed from an ended policy', async () => {
  for (const [variant, running] of [['a', [run]], ['b', [run, sumOf('R')]]]) {
    const { twin, now } = await withTwin({ R: running, K: [ended('2025-03-05'), sumOf('K')], N: [run] }, ['R', 'N'], SUM);
    assert.equal(now.text, `${twin.text}\n\n${LEFT('Karvi Shield Plus', '5 March 2025', 'Ravuna Protect and Nirmaya Delta Care')}`, variant);
    without(now, ['5,00,000']);
    if (variant === 'b') { assert.ok(linesNaming(now, 'R').some(line => line.includes('4,00,000')), now.text); notRead(now, 'N'); }
  }
});

const E9 = [
  [base('E9 a', home({ D: [ended('2024-11-18')], M: [ended('2025-03-05')] }), AMB), { D: '18 November 2024', M: '5 March 2025' }],
  [base('E9 b', home({ L: [ended('2025-03-05')], N: [ended('2025-03-05')], S: [ended('2025-03-05')] }, { wording: mat, mode: 'cite' }), MAT), { L: '5 March 2025', N: '5 March 2025', S: '5 March 2025' }],
];
test('E9 when every policy ended none is left out', async () => {
  for (const [key, dates] of E9) {
    const row = await pair(key);
    tail(row, Object.entries(dates).map(([id, date]) => ENDED(POLICIES[id].name, date)));
    assert.ok(!row.now.shown.includes(NOT_USED), key);
    assert.equal(row.now.calls, row.was.calls, key);
    traced(row.now, Object.keys(dates));
  }
});

const E10 = ['When does my policy end?', 'Was ambulance covered under my expired policy?', 'What was the ambulance cover last year?']
  .map(question => base(`E10 ${question}`, home({ S: [ended('2025-03-05')], R: [run] }), question));
test('E10 a history question keeps the ended policy and says it ended', invalid('E10'), async () => {
  for (const key of E10) {
    const row = await pair(key);
    if (key.includes('ambulance')) assert.match(row.was.answer, /4,500|7,500/, key);
    tail(row, [ENDED('Selvane Family Cover', '5 March 2025')]);
    assert.ok(!row.now.shown.includes(NOT_USED), key);
  }
});

const E11_HELD = { K: [ended('2025-03-05')], D: [run] };
const E11 = ['Mere pichle policy mein ambulance cover tha kya?', 'Was ambulance covered in 2025?'].map(question => base(`E11 ${question}`, home(E11_HELD), question));
test('E11 history by a Hinglish word or a year, whole words only', invalid('E11'), async () => {
  for (const key of E11) {
    const row = await pair(key);
    assert.match(row.was.answer, /1,500|6,500/, key);
    tail(row, [ENDED('Karvi Shield Plus', '5 March 2025')]);
    assert.ok(!row.now.shown.includes(NOT_USED), key);
  }
  const { twin, now } = await withTwin(E11_HELD, ['D'], 'Is ambulance covered if we are told to shift hospitals?');
  holds(twin, '6,500');
  assert.equal(now.text, `${twin.text}\n\n${LEFT('Karvi Shield Plus', '5 March 2025', 'Dhruvika Arogya')}`);
});

const E12_HELD = { M: [ended('2025-03-05')], R: [run], L: [ended('2024-11-18')] };
const E12 = {
  a: base('E12 a', home(E12_HELD), 'Is ambulance covered under Morvane Health Plus?'),
  b: base('E12 b', home(E12_HELD), 'Is ambulance covered under Ravuna Protect?'),
};
test('E12 a question naming one policy', invalid('E12'), async () => {
  const a = await pair(E12.a);
  assert.ok(a.was.answer.includes('2,500') && !/7,500|5,500/.test(a.was.answer), a.was.answer);
  tail(a, [ENDED('Morvane Health Plus', '5 March 2025')]);
  assert.ok(!a.now.shown.includes('Lumora'), a.now.text);
  traced(a.now, ['M']);
  const b = await pair(E12.b);
  assert.ok(b.was.answer.includes('7,500') && !/2,500|5,500/.test(b.was.answer), b.was.answer);
  assertBase(b); noLine(b.now);
});

const E13_HELD = { R: [ended('2025-03-05')], L: [run] };
const E13 = {
  which: base('E13 insurer', home(E13_HELD), 'Which insurer and plan do I have?'),
  list: base('E13 list', home(E13_HELD), 'Which policies do I have?'),
};
test('E13 an identity question is unchanged and a list question keeps every policy', async () => {
  const which = await pair(E13.which);
  assertBase(which); noLine(which.now);
  for (const id of ['R', 'L']) holds(which.now, POLICIES[id].name);
  const list = await pair(E13.list);
  assert.ok(!list.now.shown.includes(NOT_USED), list.now.text);
  tail(list, [ENDED('Ravuna Protect', '5 March 2025')]);
});

const E14 = ['off', 'cite'].flatMap(mode => ['Which medicine should I take for my fever?', 'Will my claim be approved?']
  .map(question => base(`E14 ${mode} ${question}`, home({ D: [ended('2025-03-05')], K: [run] }, { mode }), question)));
test('E14 declines are unchanged', async () => {
  for (const key of E14) { const row = await pair(key); assertBase(row); noLine(row.now, key); }
});

const { expected: _expected, ...scenario } = SCENARIOS[0];
const routePort = { async load() {
  return { kind: 'scenario', scenario, asOf: AS_OF, exclusionsRead: true, labels: new Map(scenario.covers.map(cover => [cover.id, `your ${cover.kind.replace('_', '-')} cover`])),
    wording: scenario.covers.flatMap(cover => cover.terms.map(term => ({ ref: term.ref, documentId: 'doc-own-quality', page: 1, text: term.text, tier: 'own_pdf', holdingId: 'hold-quality' }))) };
} };
const E15 = [['a', [run]], ['b', [ended('2025-03-05')]]].map(([variant, facts]) => base(`E15 ${variant}`,
  home({ S: facts, M: [run] }, { mode: 'cite', claimRouteInputs: routePort, env: { ...ENV, CHAT_CLAIM_ROUTE_ENABLED: 'true' } }), 'Should I claim on my office cover or my personal policy?'));
test('E15 the claim-route card is unchanged', async () => {
  for (const key of E15) {
    const row = await pair(key);
    assert.equal(row.now.answer.card.ruleResultId, 'claim_route', key);
    assertBase(row); noLine(row.now, key);
  }
});

const listed = id => ['self', 'spouse'].map((relation, index) => ({ id: `row-${id}-${relation}`, holdingId: holdingId(id), memberId: `m-${relation}`, state: 'confirmed', page: 1 + index, insuredSince: null, listedConditions: null }));
const FAMILY = {
  members: [{ id: 'm-self', relationship: 'self', display_name: 'Ravi Verma' }, { id: 'm-spouse', relationship: 'spouse', display_name: 'Asha Verma' }],
  rowsByHolding: { 'hold-n': listed('N'), 'hold-r': listed('R') }, memoryFacts: { async listCurrent() { return { facts: [] }; } },
};
const E16 = base('E16', home({ N: [ended('2025-03-05')], R: [run] }, { household: FAMILY }), 'Who is covered under my policy?');
test('E16 a member answer is unchanged', async () => {
  const row = await pair(E16);
  assert.ok(row.now.logged.some(event => event.event === 'chat_member_served'), 'the member table did not answer');
  assertBase(row); noLine(row.now);
  traced(row.now, ['N', 'R']);
});

const CLARIFY = { status: 'extracted_unverified', intro: 'To check how your policy treats this, a couple of quick details will help.', questions: [
  { id: 'q1', header: 'Care setting', prompt: 'What kind of treatment is planned?', multi_select: false, options: [
    { label: 'Hospital stay (inpatient)', description: 'Overnight admission or day-care surgery' }, { label: 'OPD or physiotherapy', description: 'Clinic visits without hospital admission' }] },
  { id: 'q2', header: 'Cause', prompt: 'Did this start from a recent injury or an ongoing condition?', multi_select: true, options: [
    { label: 'Recent accident or injury', description: 'Sudden injury with no prior history' }, { label: 'Ongoing condition', description: 'Symptoms or diagnosis before the policy started' }] }] };
const clarifyAgent = settings => ({ async generate() {
  const usage = { inputTokens: 40, outputTokens: 10 };
  if (settings.id === 'knowvia-intent_classify') return { output: { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] }, totalUsage: usage };
  if (settings.id === 'knowvia-chat_clarify') return { output: CLARIFY, totalUsage: usage };
  return { output: { status: 'unknown', headline: 'The documents do not say.', answer: 'The documents do not say.', member: null, evidence: [], factsUsed: [] }, totalUsage: usage };
} });
const downAgent = () => ({ async generate() { throw Object.assign(new Error('provider down'), { statusCode: 503 }); } });
const PROVIDER_DOWN = "I can't answer this right now because the answer service is not responding. Please try again in a few minutes.";
test('E17 no line on a clarifying question or the provider-unavailable text', invalid('E17'), async () => {
  const held = { K: [ended('2025-03-05')], L: [run] };
  const question = 'Does my policy cover robotic surgery?';
  const asked = await ask(home(held, { mode: 'cite', agent: clarifyAgent, env: { ...ENV, CHAT_CLARIFY_ENABLED: 'true' } }), question);
  same3(asked);
  assert.ok(asked.answer.card.clarifications, asked.text);
  noLine(asked);
  const down = await ask(home(held, { mode: 'cite', agent: downAgent }), question);
  same3(down);
  assert.equal(down.text, PROVIDER_DOWN);
  noLine(down);
});

const E18 = Object.entries({ a: [], b: [endDate('2025-02-30')], c: [endDate('2025-03-05'), run], d: [endDate('2027-05-31'), ended('2025-03-05')] })
  .map(([variant, facts]) => base(`E18 ${variant}`, home({ L: facts, M: [run] }), AMB));
test('E18 an unknown end day counts as running', async () => {
  for (const key of E18) { const row = await pair(key); assertBase(row); noLine(row.now, key); }
});

const E19_HELD = { S: [ended('2025-03-05'), endDate('2025-03-05')], D: [run] };
const E19 = [['a', 'end_date', 1], ['b', 'policy_period', 0]].map(([variant, factKey, index]) => base(`E19 ${variant}`,
  home(E19_HELD, { conflicts: [{ id: 'c1', factKey, candidateFactIds: [`fact-hold-s-${index}`] }] }), AMB));
test('E19 an open conflict on the end day counts as running', async () => {
  for (const key of E19) { const row = await pair(key); assertBase(row); noLine(row.now, key); }
  holds(await ask(home(E19_HELD), AMB), NOT_USED, 'control');
});

test('E20 a missing sum insured is said to be not read', async () => {
  const now = await ask(home({ N: [run, sumOf('N')], M: [run] }), SUM);
  same3(now); noLine(now);
  assert.ok(linesNaming(now, 'N').some(line => line.includes('7,00,000')), now.text);
  notRead(now, 'M');
  assert.equal(now.calls, 0);
});

const RESTORED = () => 'The sum insured is restored once in a policy year after it is used up.';
const E21 = base('E21', home({ R: [run, sumOf('R')], M: [run] }, { wording: RESTORED, mode: 'cite' }), SUM);
test('E21 wording about the sum insured does not replace the answer', async () => {
  const { now, was } = await pair(E21);
  assert.ok(was.calls > 0 || was.answer.includes('restored'), `control: ${was.answer}`);
  assert.ok(linesNaming(now, 'R').some(line => line.includes('4,00,000')), now.text);
  notRead(now, 'M');
  without(now, ['restored']);
  assert.equal(now.calls, 0);
});

const REVISED = () => 'Premium may be revised with notice to the policyholder.';
const E22 = base('E22', home({ D: [run, fact('premium_total', { amountMinor: 1_230_000 })], L: [run, fact('premium_total', { amountMinor: 1_845_000 })], N: [run] }, { wording: REVISED, mode: 'cite' }), 'What is my premium?');
test('E22 a missing premium among three policies', async () => {
  const { now, was } = await pair(E22);
  assert.ok(was.calls > 0 || was.answer.includes('may be revised'), `control: ${was.answer}`);
  assert.ok(linesNaming(now, 'D').some(line => line.includes('12,300')), now.text);
  assert.ok(linesNaming(now, 'L').some(line => line.includes('18,450')), now.text);
  notRead(now, 'N');
  without(now, ['30,750', 'may be revised']);
  assert.equal(now.calls, 0);
});

const clashing = amountMinor => fact('sum_insured', { amountMinor }, { status: 'conflicting', alternatives: [{ amountMinor }] });
const E23_CONFLICT = { id: 'c1', factKey: 'sum_insured', candidateFactIds: ['fact-hold-r-0', 'fact-hold-r-1'] };
test('E23 an open conflict never takes the other policy amount', async () => {
  const held = { K: [run, sumOf('K')], R: [clashing(80_000_000), clashing(90_000_000), run] };
  for (const mode of ['off', 'cite']) for (const conflicts of [{ conflicts: [E23_CONFLICT] }, { conflictsByHolding: { 'hold-r': [E23_CONFLICT] } }]) {
    const now = await ask(home(held, { mode, ...conflicts }), SUM);
    same3(now, mode);
    for (const line of now.text.split('\n').filter(line => line.includes('5,00,000'))) { assert.ok(line.includes('Karvi Shield Plus'), line); assert.ok(!line.includes('Ravuna Protect'), line); }
    assert.ok(linesNaming(now, 'R').every(line => !NOT_READ.test(line)), now.text);
    without(now, ['13,00,000', '14,00,000']);
    assert.equal(now.calls, 0, mode);
  }
});

const ROOM = () => 'Room rent is limited to Rs 6,000 per day.';
const E24 = ['off', 'cite'].flatMap(mode => [
  base(`E24 a ${mode}`, home({ M: [run], S: [run] }, { wording: ROOM, mode }), 'What is my room rent limit?'),
  base(`E24 b ${mode}`, home({ M: [run, sumOf('M')], S: [run] }, { mode }), 'What is my sum insured and is ambulance covered?'),
  base(`E24 c ${mode}`, home({ M: [run], S: [run] }, { mode }), SUM),
]);
test('E24 other keys, a second ask and a value nobody holds keep their path', async () => {
  for (const key of E24) assertBase(await pair(key));
});

const { CHAT_MULTI_POLICY_ENABLED: _flag, ...ENV_UNSET } = ENV;
const E25 = ['off', 'cite'].flatMap(mode => [AMB, SUM].flatMap(question => [
  base(`E25 a ${mode} ${question}`, home({ L: [ended('2025-03-05')], K: [run] }, { mode, env: ENV_UNSET }), question),
  base(`E25 b ${mode} ${question}`, home({ L: [ended('2025-03-05')], K: [run] }, { mode, env: { ...ENV, CHAT_MULTI_POLICY_ENABLED: 'false' } }), question),
  base(`E25 c ${mode} ${question}`, home({ R: [ended('2025-03-05'), sumOf('R')] }, { mode }), question),
]));
test('E25 the switch off, or one policy, is unchanged', async () => {
  for (const key of E25) { const row = await pair(key); assertBase(row); noLine(row.now, key); }
});

const E26 = ['off', 'cite'].flatMap(mode => [AMB, SUM, 'When does my policy end?'].map(question => base(`E26 ${mode} ${question}`, home({ N: [run, sumOf('N')], D: [run, sumOf('D')] }, { mode }), question)));
test('E26 two running policies with both values are unchanged', async () => {
  for (const key of E26) { const row = await pair(key); assertBase(row); noLine(row.now, key); }
});

const E27 = ['off', 'cite'].flatMap(mode => [AMB, SUM].flatMap(question => [['a', { pinnedHoldingId: 'hold-m' }], ['b', { mayReadFacts: false }]]
  .map(([variant, options]) => base(`E27 ${variant} ${mode} ${question}`, home({ M: [run], K: [ended('2025-03-05'), sumOf('K')] }, { mode, ...options }), question))));
test('E27 a pinned thread and a member without access are unchanged', async () => {
  for (const key of E27) {
    const row = await pair(key);
    assertBase(row); noLine(row.now, key);
    if (key.startsWith('E27 b')) for (const part of ['1,500', '2,500', '5,00,000']) assert.ok(!`${row.now.shown}${row.now.sent.join('\n')}`.includes(part), key);
  }
});

test('E29 a money figure is not a year', async () => {
  const held = { K: [ended('2025-03-05')], D: [run] };
  const now = await ask(home(held), 'Is ambulance covered up to Rs 2000?');
  same3(now);
  holds(now, NOT_USED);
  without(now, ['1,500']);
  assert.ok(!(await ask(home(held), 'Was ambulance covered in 2025?')).shown.includes(NOT_USED), 'control');
});

const E30_HELD = { S: [ended('2025-03-05')], D: [run, endDate('2027-05-31')] };
const E30 = base('E30 swapped', home(E30_HELD, { conflictsByHolding: { 'hold-s': [{ id: 'c1', factKey: 'policy_period', candidateFactIds: ['fact-hold-s-0'] }] } }), AMB);
test('E30 a conflict counts only for its own policy', async () => {
  const now = await ask(home(E30_HELD, { conflictsByHolding: { 'hold-d': [{ id: 'c1', factKey: 'end_date', candidateFactIds: ['fact-hold-d-1'] }] } }), AMB);
  same3(now);
  holds(now, LEFT('Selvane Family Cover', '5 March 2025', 'Dhruvika Arogya'));
  const row = await pair(E30);
  assertBase(row); noLine(row.now);
});

// X rows: the rules above on inputs that meet the preconditions, and the paths no E row reaches.
const limitOf = id => fact('ambulance_limit', { amountMinor: Number(POLICIES[id].ambulance.replace(',', '')) * 100 });
const X10 = ['Was ambulance covered under my expired policy?', 'What was the ambulance cover last year?'].map(question => base(`X10 ${question}`, home({ S: [ended('2025-03-05'), limitOf('S')], R: [run, limitOf('R')] }), question));
const X11 = ['Mere pichle policy mein ambulance cover tha kya?', 'Was ambulance covered in 2025?'].map(question => base(`X11 ${question}`, home({ K: [ended('2025-03-05'), limitOf('K')], D: [run, limitOf('D')] }), question));
test('X10 X11 history questions keep the ended policy and say it ended', async () => {
  for (const [keys, id, amounts] of [[X10, 'S', /4,500|7,500/], [X11, 'K', /1,500|6,500/]]) for (const key of keys) {
    const row = await pair(key);
    assert.match(row.was.answer, amounts, key);
    tail(row, [ENDED(POLICIES[id].name, '5 March 2025')]);
    assert.ok(!row.now.shown.includes(NOT_USED), key);
  }
  const { twin, now } = await withTwin({ K: [ended('2025-03-05'), limitOf('K')], D: [run, limitOf('D')] }, ['D'], 'Is ambulance covered if we are told to shift hospitals?');
  holds(twin, '6,500');
  assert.equal(now.text, `${twin.text}\n\n${LEFT('Karvi Shield Plus', '5 March 2025', 'Dhruvika Arogya')}`);
});

const X12_HELD = { M: [ended('2025-03-05'), limitOf('M')], R: [run, limitOf('R')], L: [ended('2024-11-18'), limitOf('L')] };
const X12 = { a: base('X12 a', home(X12_HELD), 'Is ambulance covered under Morvane Health Plus?'), b: base('X12 b', home(X12_HELD), 'Is ambulance covered under Ravuna Protect?') };
test('X12 a question naming one policy', async () => {
  const a = await pair(X12.a);
  assert.ok(a.was.answer.includes('2,500') && !/7,500|5,500/.test(a.was.answer), a.was.answer);
  tail(a, [ENDED('Morvane Health Plus', '5 March 2025')]);
  assert.ok(!a.now.shown.includes('Lumora'), a.now.text);
  traced(a.now, ['M']);
  const b = await pair(X12.b);
  assert.ok(b.was.answer.includes('7,500') && !/2,500|5,500/.test(b.was.answer), b.was.answer);
  assertBase(b); noLine(b.now);
});

test('X17 no line on a clarifying question or the provider-unavailable text', async () => {
  const asked = await ask(home({ K: [ended('2025-03-05')], L: [run] }, { mode: 'cite', agent: clarifyAgent, env: { ...ENV, CHAT_CLARIFY_ENABLED: 'true' } }), 'Does my policy cover robotic surgery?');
  same3(asked);
  assert.ok(asked.answer.card.clarifications, asked.text);
  noLine(asked);
  traced(asked, ['K', 'L']);
  const pack = buildPack();
  const down = await ask(home({ K: [ended('2025-03-05')], L: [run] }, { mode: 'cite', agent: downAgent, linkedPacks: { 'hold-k': packOf('K', amb), 'hold-l': pack } }), 'Does my policy cover robotic surgery?');
  same3(down);
  assert.equal(down.text, PROVIDER_DOWN);
  noLine(down);
});

test('X31 the model is given the same letters the answer uses', async () => {
  const now = await ask(home({ U1: [ended('2025-03-05'), money(80_000_000)], U2: [run, money(90_000_000)], U3: [run, money(60_000_000)] }, { mode: 'cite' }), 'What is my sum insured and is ambulance covered?');
  same3(now);
  const sent = now.sent.join('\n');
  for (const tag of ['[plan: Policy B]', '[plan: Policy C]']) assert.ok(sent.includes(tag), `${tag} was not sent`);
  assert.ok(!sent.includes('[plan: Policy A]') && !sent.includes('8,00,000'), 'the ended policy was sent');
  holds(now, LEFT('Policy A', '5 March 2025', 'Policy B and Policy C'));
});

const NOMINATION = () => '1.16. Nomination: The Policyholder is required at the inception of the policy to make a nomination for the payment of claims.';
const X32 = base('X32', home({ K: [ended('2025-03-05')], M: [run] }, { wording: NOMINATION }), 'Who is my nominee?');
test('X32 the nominee pointer is unchanged when one of two policies ended', async () => {
  const single = await ask(home({ M: [run] }, { wording: NOMINATION }), 'Who is my nominee?');
  const row = await pair(X32);
  assert.notEqual(single.text, row.was.answer, 'control: a one-policy household gets the clause');
  assertBase(row); noLine(row.now);
});

test('X38 the stored trace of a decline still names the ended policy, so deleting it removes the turn', async () => {
  const now = await ask(home({ D: [ended('2025-03-05')], K: [run] }), 'Will my claim be approved?');
  same3(now); noLine(now);
  traced(now, ['D', 'K']);
});

test('X33 clauses of an ended policy filed in the same case are not quoted', async () => {
  // The harness lists doc-own-quality as every case's other document, so the ended policy owns that one here.
  const options = { linkedPacks: {}, clauseDocumentByHolding: { 'hold-k': 'doc-own-quality', 'hold-m': 'doc_m' }, ownClauses: [{ clauseId: 'clause-1', page: 1, kind: 'clause', text: 'Ambulance charges are payable up to Rs 1,500 per hospitalisation.' }] };
  const both = await ask(home({ K: [run], M: [run] }, options), AMB);
  assert.ok(JSON.stringify(both.answer.sources).includes('doc-own-quality'), 'control: the document is quoted while the policy runs');
  const now = await ask(home({ K: [ended('2025-03-05')], M: [run] }, options), AMB);
  same3(now);
  assert.ok(now.answer.sources.length > 0 && !JSON.stringify(now.answer.sources).includes('doc-own-quality'), JSON.stringify(now.answer.sources));
});

test('X35 which questions keep ended policies: words, lists and years, each way', () => {
  const keeps = message => keepsEndedPolicies({ message, primaryKeys: ['ambulance_limit'] });
  for (const message of ['Did my policy LAPSED cover this?', 'my last  year cover', 'purani policy', 'Which plans do we have?', 'How many policies do I have', 'show me all my policies', 'list our plans', 'cover in 1999?', 'cover in 2025, was it paid?', 'hours 2025', 'covered on 05.03.2025?']) assert.equal(keeps(message), true, message);
  for (const message of ['Is it covered if told to stay?', 'Will it expire?', 'pasta', 'Rs 2000', 'Rs. 2000', 'INR 2000', '\u20b9 2000', '2000 rupees', '2000 lakh', '2000/-', '2000 crore', '2000.50 rupees', 'code 20255', '2100', 'which policy covers it?']) assert.equal(keeps(message), false, message);
  for (const key of ['renewal_date', 'end_date', 'policy_period', 'start_date', 'issue_date']) assert.equal(keepsEndedPolicies({ message: 'x', primaryKeys: [key] }), true, key);
});

test('X36 an unreadable end day never marks a policy as ended', () => {
  const endOf = (values, conflicts = []) => endedPolicies({ holdingIds: ['h'], conflicts, todayIso: '2026-12-31', facts: Object.entries(values).map(([factKey, value]) => ({ holdingId: 'h', factKey, value })) }).get('h');
  assert.equal(endOf({ end_date: { iso: '2026-12-30' } }), '2026-12-30');
  assert.equal(endOf({ end_date: { iso: '2025-03-05' }, policy_period: { startIso: '2024-03-06' } }), '2025-03-05');
  for (const values of [{}, { end_date: null }, { end_date: { iso: '' } }, { end_date: { iso: '05/03/2025' } }, { end_date: { iso: '2025-02-30' } }, { end_date: { iso: '2025-13-01' } }, { end_date: { iso: '2025-02-30' }, policy_period: { endIso: '2025-03-05' } }, { end_date: { iso: '2026-12-31' } }]) assert.equal(endOf(values), undefined, JSON.stringify(values));
  assert.equal(endOf({ end_date: { iso: '2025-03-05' } }, [{ holdingId: 'h', factKey: 'sum_insured' }]), '2025-03-05');
});

test('X37 a member answer still reads and traces every policy, the ended one included', async () => {
  const conflictsByHolding = { 'hold-n': [{ id: 'c1', factKey: 'sum_insured', candidateFactIds: [] }] };
  const now = await ask(home({ N: [ended('2025-03-05')], R: [run] }, { household: FAMILY, conflictsByHolding }), 'Who is covered under my policy?');
  same3(now); noLine(now);
  traced(now, ['N', 'R']);
  assert.deepEqual(now.exchanges[0].trace.conflictIds, ['c1']);
});

// The digest path (CHAT_DIGEST_ENABLED) calls the model before any search. One insurer line per policy.
async function askDigest({ held, question, topic, quote }) {
  const read = [];
  let calls = 0;
  const ids = Object.keys(held).map(holdingId);
  const factsOf = Object.fromEntries(Object.entries(held).map(([id, facts]) => [holdingId(id), facts]));
  const service = createChatV1Service({
    chatRepository: { async getThread() { return { id: 't1', householdId: 'h1', holdingId: null }; }, async mayReadHoldingFacts() { return true; }, async recentTurns() { return []; }, async appendExchange() { return { assistantTurnId: 'turn1' }; } },
    holdingRepository: {
      async getHolding({ holdingId: id }) { return { id, documentId: `doc_${id}` }; }, async ownFactSources() { return new Map(); }, async listConflicts() { return []; }, async linkedDocuments() { return []; },
      async readableDocuments({ documentIds }) { return new Set(documentIds); },
      async currentMemory({ holdingId: id }) { return factsOf[id].map((item, index) => ({ id: `${id}-${index}`, factKey: item.factKey, tier: 'own_pdf', scopeKey: '', status: 'extracted_unverified', value: item.value, alternatives: [], captureMethod: 'document', resolvesFactIds: [] })); },
    },
    chunks: { async search() { return []; } }, clauses: { async searchClauses() { return []; } },
    database: { async many(sql) { return /'uploaded'/.test(sql) ? [] : ids.map(id => ({ id })); }, async one() { return { case_id: 'c1' }; } },
    memory: { async embedQuery() { return null; } }, providerConsent: { async resolve() { return 'grant-1'; }, async require() {} },
    insurerWording: {
      async planNamesFor({ holdingIds }) { return new Map(holdingIds.map(id => [id, { productName: POLICIES[id.slice(-1).toUpperCase()].name, insurerName: null }])); },
      async readyFor() { return true; }, async linesFor() { return []; }, async pendingFor() { return false; },
    },
    policyDigests: { async readFor({ holdingIds }) { read.push(holdingIds); return { lines: holdingIds.map(id => ({ id: `dl_${id}`, section: 'waiting', sub: 'specific', topic, source: 'own_pdf', documentId: `doc_${id}`, holdingId: id, page: 2, quote, statement: quote, sourceRef: `op:${id}:0` })) }; } },
    gateway: { enabled: true, async callRouted({ input }) {
      calls += 1;
      return { output: { status: 'extracted_unverified', headline: 'Answer from the documents.', answer: quote, member: null, evidence: [], factsUsed: [input.payload.facts.find(slot => String(slot.value).includes(quote)).fact_id] },
        metadata: { calls: 1, provider: 'anthropic', model: 'm', inputTokens: 10, outputTokens: 10, costUsd: 0.001 }, authorization: { grantId: 'grant-1' } };
    } },
    loadKnownIdentifiers: async () => markHouseholdIdentifiers([], { unreadHoldings: 0 }), env: { ...ENV, CHAT_DIGEST_ENABLED: 'true' }, clock: () => new Date(C),
  });
  const events = [];
  const turn = await service.startTurn({ principal: { adultId: 'a1' }, threadId: 't1', body: { message: question } });
  await turn.run((name, data) => events.push([name, data]));
  return { text: events.find(([name]) => name === 'answer')[1].answer, meta: events.find(([name]) => name === 'meta')[1], read, calls };
}
test('X34 the digest step reads only running policies, and never runs for a missing sum insured', async () => {
  const cataract = { question: 'What is the cataract waiting period?', topic: 'specific_waiting', quote: 'Cataract waiting period is 24 months.' };
  const now = await askDigest({ held: { K: [ended('2025-03-05')], M: [run] }, ...cataract });
  assert.deepEqual(now.read, [['hold-m']]);
  assert.equal(now.meta.retrieval_mode, 'digest');
  assert.ok(now.text.endsWith(`\n\n${LEFT('Karvi Shield Plus', '5 March 2025', 'Morvane Health Plus')}`), now.text);
  const missing = await askDigest({ held: { K: [run, sumOf('K')], M: [run] }, question: SUM, topic: 'sum_insured', quote: 'The sum insured is restored once in a policy year.' });
  assert.equal(missing.calls, 0);
  assert.deepEqual(missing.read, []);
  assert.match(missing.text, /Morvane Health Plus: I have not read/);
});

// KNO353_CAPTURE_BASE=1 rewrites the fixture. It refuses unless the product code is exactly that of the base commit, so a later change cannot become its own base.
if (capturing) {
  execFileSync('git', ['diff', '--exit-code', '--quiet', BASE_COMMIT, '--', 'src'], { cwd: new URL('..', import.meta.url) });
  const captured = {};
  for (const [key, { spec, question }] of baseRows) captured[key] = keptOf(await ask(spec, question));
  writeFileSync(FIXTURE, `${JSON.stringify(captured, null, 1)}\n`);
}
