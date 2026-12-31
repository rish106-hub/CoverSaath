// KNO-353 acceptance rows for an ended policy (P4) and an unread sum insured or premium (P5). Synthetic policies, offline ports, local stubs only.
// "= BASE" rows compare with answers captured at 37716ad4, before the change. Row E28 is tests/chat-multi-policy-a8-citation.test.mjs.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';
import { WORDING_PENDING_TEXT, WORDING_UNAVAILABLE_TEXT } from '../src/features/insurance-rules/chat-answer.js';
import { endedPolicies, keepsEndedPolicies } from '../src/features/insurance-rules/ended-policies.js';
import { holdingsNamedApart, withoutPolicyNames } from '../src/features/insurance-rules/named-holding.js';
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
  // One-word plan names, and a name that sits inside another policy's name.
  Z: { name: 'Care', insurer: 'Care Health', sumMinor: 60_000_000, ambulance: '8,500', maternity: '88,000' },
  Y: { name: 'Shield', insurer: 'Jorvan Mutual', sumMinor: 80_000_000, ambulance: '9,500', maternity: '99,000' },
  X: { name: 'Morvane Health', insurer: 'Jorvan Mutual', sumMinor: 90_000_000, ambulance: '9,900', maternity: '98,000' },
};
const C = '2026-12-31T06:00:00Z';
const AMB = 'Is ambulance covered?';
const SUM = 'What is my sum insured?';
const MAT = 'Is maternity covered?';
const ENV = { ...PROFILES['prod-2026-12-07'], CHAT_MULTI_POLICY_ENABLED: 'true' };
const MODES = { off: { mode: 'off' }, cite: { mode: 'cite', taskAware: true }, unknown: { mode: 'unknown', taskAware: true }, failure: { mode: 'failure', taskAware: true }, schema: { mode: 'schema', taskAware: true } };

const fact = (factKey, value, extra = {}) => ({ factKey, value, page: 1, quote: factKey.replaceAll('_', ' '), ...extra });
const run = fact('policy_period', { startIso: '2026-06-01', endIso: '2027-05-31' });
const ended = day => fact('policy_period', { startIso: '2024-01-01', endIso: day });
const endDate = day => fact('end_date', { iso: day });
const money = amountMinor => fact('sum_insured', { amountMinor });
const sumOf = id => money(POLICIES[id].sumMinor);
const amb = id => `Ambulance charges are payable up to Rs ${POLICIES[id].ambulance} per hospitalisation.`;
const mat = id => `Maternity expenses are covered up to Rs ${POLICIES[id].maternity} under this policy.`;

const limitOf = id => fact('ambulance_limit', { amountMinor: Number(POLICIES[id].ambulance.replace(',', '')) * 100 });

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
const capturing = process.env.KNO353_CAPTURE_BASE === '1';
const BASE = capturing ? {} : JSON.parse(readFileSync(FIXTURE, 'utf8'));
// The row run on the code under test, beside the answer captured before the change.
async function pair(key) {
  const { spec, question } = baseRows.get(key);
  const now = await ask(spec, question);
  same3(now, key);
  return { key, now, was: BASE[key] };
}
// The captured answer with the policy's name in front of the answer and the headline, and nothing else changed.
const assertNamed = ({ key, now, was }, tag) => {
  const headline = `${tag}: ${was.card.headline}`;
  const shown = now.answer.card.headline;
  assert.ok(shown === headline || (shown.endsWith('...') && headline.startsWith(shown.slice(0, -3))), `${key}: ${shown}`);
  assert.deepEqual(keptOf(now), { ...was, answer: `${tag}: ${was.answer}`, card: { ...was.card, headline: shown, answer: `${tag}: ${was.card.answer}` } }, key);
};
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
  assert.equal(now.text, `Morvane Health Plus: ${twin.text}\n\n${LEFT('Karvi Shield Plus', '5 March 2025', 'Morvane Health Plus')}`);
  without(now, ['1,500']);
  traced(now, ['K', 'M']);
});

test('E2 nothing of an ended policy is sent to the model', async () => {
  const { twin, now } = await withTwin({ K: [ended('2025-03-05'), sumOf('K')], M: [run, sumOf('M')] }, ['M'], MAT, { wording: mat, mode: 'cite' });
  assert.ok(now.calls > 0);
  assert.deepEqual(now.sent, twin.sent);
  for (const part of ['Karvi Shield Plus', 'Quorel', '11,000', '5,00,000', '50000000']) assert.ok(!now.sent.join('\n').includes(part), part);
  assert.equal(now.text, `Morvane Health Plus: ${twin.text}\n\n${LEFT('Karvi Shield Plus', '5 March 2025', 'Morvane Health Plus')}`);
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
  assert.equal(now.text, `Policy B: ${twin.text}\n\n${LEFT('Policy A', '5 March 2025', 'Policy B')}`);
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
  assert.equal(now.text, `Selvane Family Cover: ${twin.text}\n\n${LEFT('Karvi Shield Plus', '30 December 2026', 'Selvane Family Cover')}`);
});

test('E7 a Hinglish question', async () => {
  const { twin, now } = await withTwin({ M: [ended('2025-03-05')], L: [run] }, ['L'], 'Kya ambulance cover hai?');
  holds(twin, '5,500');
  assert.equal(now.text, `Lumora Secure: ${twin.text}\n\n${LEFT('Morvane Health Plus', '5 March 2025', 'Lumora Secure')}`);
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

test('E9 b cite when every policy ended each value is on its own named line, with no answer model', async () => {
  const now = await ask(home({ L: [ended('2025-03-05')], N: [ended('2025-03-05')], S: [ended('2025-03-05')] }, { wording: mat, mode: 'cite' }), MAT);
  same3(now);
  for (const id of ['L', 'N', 'S']) { onlyOn(now, id, POLICIES[id].maternity); holds(now, ENDED(POLICIES[id].name, '5 March 2025')); }
  without(now, [NOT_USED]);
  traced(now, ['L', 'N', 'S']);
  assert.equal(answerPrompts(now).length, 0, 'an answer model ran');
});

const E10 = ['When does my policy end?', 'Was ambulance covered under my expired policy?', 'What was the ambulance cover last year?']
  .map(question => base(`E10 ${question}`, home({ S: [ended('2025-03-05'), limitOf('S')], R: [run, limitOf('R')] }), question));
test('E10 a history question keeps the ended policy and says it ended', async () => {
  for (const key of E10) {
    const row = await pair(key);
    if (key.includes('ambulance')) assert.match(row.was.answer, /4,500|7,500/, key);
    tail(row, [ENDED('Selvane Family Cover', '5 March 2025')]);
    assert.ok(!row.now.shown.includes(NOT_USED), key);
  }
});

const E11_HELD = { K: [ended('2025-03-05'), limitOf('K')], D: [run, limitOf('D')] };
const E11 = ['Mere pichle policy mein ambulance cover tha kya?'].map(question => base(`E11 ${question}`, home(E11_HELD), question));
test('E11 a year question names both policies with their amounts', async () => {
  const now = await ask(home(E11_HELD), 'Was ambulance covered in 2025?');
  same3(now);
  onlyOn(now, 'K', '1,500');
  onlyOn(now, 'D', '6,500');
  holds(now, ENDED('Karvi Shield Plus', '5 March 2025'));
  without(now, [NOT_USED, 'I could not find']);
});

test('E11 history by a Hinglish word or a year, whole words only', async () => {
  for (const key of E11) {
    const row = await pair(key);
    assert.match(row.was.answer, /1,500|6,500/, key);
    tail(row, [ENDED('Karvi Shield Plus', '5 March 2025')]);
    assert.ok(!row.now.shown.includes(NOT_USED), key);
  }
  const { twin, now } = await withTwin(E11_HELD, ['D'], 'Is ambulance covered if we are told to shift hospitals?');
  holds(twin, '6,500');
  assert.equal(now.text, `Dhruvika Arogya: ${twin.text}\n\n${LEFT('Karvi Shield Plus', '5 March 2025', 'Dhruvika Arogya')}`);
});

const E12_HELD = { M: [ended('2025-03-05'), limitOf('M')], R: [run, limitOf('R')], L: [ended('2024-11-18'), limitOf('L')] };
const E12 = {
  a: base('E12 a', home(E12_HELD), 'Is ambulance covered under Morvane Health Plus?'),
  b: base('E12 b', home(E12_HELD), 'Is ambulance covered under Ravuna Protect?'),
};
test('E12 a question naming one policy', async () => {
  const a = await pair(E12.a);
  assert.ok(a.was.answer.includes('2,500') && !/7,500|5,500/.test(a.was.answer), a.was.answer);
  tail({ ...a, was: { ...a.was, answer: `Morvane Health Plus: ${a.was.answer}` } }, [ENDED('Morvane Health Plus', '5 March 2025')]);
  assert.ok(!a.now.shown.includes('Lumora'), a.now.text);
  traced(a.now, ['M']);
  const b = await pair(E12.b);
  assert.ok(b.was.answer.includes('7,500') && !/2,500|5,500/.test(b.was.answer), b.was.answer);
  assertNamed(b, 'Ravuna Protect'); noLine(b.now);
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
test('E17 no line on a clarifying question or the provider-unavailable text', async () => {
  const held = { K: [ended('2025-03-05')], L: [run] };
  const question = 'Does my policy cover robotic surgery?';
  const asked = await ask(home(held, { mode: 'cite', agent: clarifyAgent, env: { ...ENV, CHAT_CLARIFY_ENABLED: 'true' } }), question);
  same3(asked);
  assert.ok(asked.answer.card.clarifications, asked.text);
  noLine(asked);
  traced(asked, ['K', 'L']);
  const down = await ask(home(held, { mode: 'cite', agent: downAgent, linkedPacks: { 'hold-k': packOf('K', amb), 'hold-l': buildPack() } }), question);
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
const ONLY_SUM = 'I have answered only the sum insured here. I did not find a line that answers the rest of your question.';
const E24 = ['off', 'cite'].flatMap(mode => [
  base(`E24 a ${mode}`, home({ M: [run], S: [run] }, { wording: ROOM, mode }), 'What is my room rent limit?'),
  ...(mode === 'off' ? [base('E24 b off', home({ M: [run, sumOf('M')], S: [run] }, { mode }), 'What is my sum insured and is ambulance covered?')] : []),
  base(`E24 c ${mode}`, home({ M: [run], S: [run] }, { mode }), SUM),
]);
test('E24 other keys, a second ask and a value nobody holds keep their path', async () => {
  for (const key of E24.filter(item => item !== 'E24 b off')) assertBase(await pair(key));
  // Not equal to origin/main: its model answer showed an ambulance amount and named no policy.
  const cite = await ask(home({ M: [run, sumOf('M')], S: [run] }, { mode: 'cite' }), 'What is my sum insured and is ambulance covered?');
  same3(cite);
  assert.equal(cite.text, `Morvane Health Plus: Sum insured: INR 10,00,000 (from your policy schedule).\nSelvane Family Cover: I have not read the sum insured for this policy yet.\n${ONLY_SUM}`);
});
test('E24 b off the rest of a two-part question is said to be unanswered', async () => {
  const { now, was } = await pair('E24 b off');
  assert.equal(now.text, `${was.answer}\n${ONLY_SUM}`);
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
test('E26 two running policies with both values are unchanged, but a model answer from one of them names it', async () => {
  for (const key of E26) { const row = await pair(key); if (key === `E26 cite ${AMB}`) assertNamed(row, 'Nirmaya Delta Care'); else assertBase(row); noLine(row.now, key); }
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

// X rows: the paths no E row reaches.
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

test('X35 which questions keep ended policies: words and lists, each way', () => {
  const keeps = message => keepsEndedPolicies({ message, primaryKeys: ['ambulance_limit'] });
  // An end, expire, lapse, discontinued or khatam form counts only near a policy noun.
  for (const word of ['ended', 'expired', 'lapsed', 'end', 'ends', 'ending', 'expire', 'expires', 'expiry', 'expiring', 'khatam', 'discontinued']) {
    assert.equal(keeps(`Will my policy ${word.toUpperCase()}?`), true, word);
    assert.equal(keeps(`Will my policy x${word}x?`), false, word);
    assert.equal(keeps(`Is it ${word} now?`), false, `no policy noun: ${word}`);
  }
  for (const word of ['last  year', 'last policy']) {
    assert.equal(keeps(`Is it ${word.toUpperCase()} now?`), true, word);
    assert.equal(keeps(`Is it x${word}x now?`), false, word);
  }
  assert.equal(keeps('my policy will soon expire'), true, 'third word after the noun');
  assert.equal(keeps('my policy has a waiting period that expires'), false, 'far from the noun');
  for (const word of ['old', 'former', 'past', 'previous', 'earlier', 'pichla', 'pichle', 'pichli', 'purana', 'purane', 'purani', 'puraana', 'puraane', 'puraani', 'older', 'expired']) {
    for (const noun of ['policy', 'policies', 'plan', 'plans', 'cover', 'coverage', 'insurance', 'insurer', 'year', 'years', 'saal']) assert.equal(keeps(`my ${word} ${noun}`), true, `${word} ${noun}`);
    assert.equal(keeps(`my ${word} family floater policy`), true, word);
    assert.equal(keeps(`my ${word} one two three policy`), false, word);
    assert.equal(keeps(`my ${word} surgery covered?`), false, word);
    if (word !== 'expired') assert.equal(keeps(`policy for ${word} surgery`), false, word);
  }
  for (const message of ['What did my old policy pay for ambulance?', 'purani policy mein ambulance tha?', 'Mera policy kab khatam hoga?', 'When does my policy end?', 'Was ambulance covered earlier?', 'What was my old plan\'s limit?',
    'Which plans do we have?', 'How many policies do I have', 'show me all my policies', 'list our plans']) assert.equal(keeps(message), true, message);
  for (const message of ['Is my 65 year old mother covered for cataract?', 'Is my 65-year-old mother\'s cover enough?', '65 years old plan holder', '70 yr old policy holder', '70 yrs old policy holder', '6 month old cover', '18 months old insurance',
    'Will my mother\'s cataract be covered, she is 65 years old, under this plan?', 'Is my past illness covered?', 'Is my previous surgery covered?', 'Was the earlier surgery covered?', 'Is it covered if told to stay?', 'weekend cover',
    'pasta', 'Rs 2000', 'Rs. 2000', 'INR 2000', '\u20b9 2000', '2000 rupees', '2000 lakh', '2000/-', '2000 crore', '2000 crores', '2000 lakhs', '2000 rupee', '2000 rs', '2000 Rs.', '2000 inr', '2000.50 rupees', 'code 20255', '2100', 'which policy covers it?']) assert.equal(keeps(message), false, message);
  for (const key of ['renewal_date', 'end_date', 'policy_period', 'start_date', 'issue_date']) assert.equal(keepsEndedPolicies({ message: 'x', primaryKeys: [key] }), true, key);
});

// The compare rule knows real insurer names only, so these two synthetic plans are filed under two listed insurers.
const underInsurer = (id, insurerName) => { const pack = packOf(id, mat); return { ...pack, product: { ...pack.product, insurerName } }; };
const x39Home = mode => home({ K: [ended('2025-03-05')], M: [run] }, { mode, linkedPacks: { 'hold-k': underInsurer('K', 'HDFC ERGO'), 'hold-m': underInsurer('M', 'Star Health') } });
const X39_ASK = 'Compare Star Health and HDFC ERGO maternity cover for me.';
for (const mode of ['off', 'cite']) test(`X39 ${mode} a compare over an ended and a running policy gives one named line for each`, async () => {
  const now = await ask(x39Home(mode), X39_ASK);
  same3(now);
  onlyOn(now, 'K', '11,000');
  onlyOn(now, 'M', '22,000');
  holds(now, ENDED('Karvi Shield Plus', '5 March 2025'));
  without(now, [NOT_USED]);
  traced(now, ['K', 'M']);
  assert.equal(answerPrompts(now).length, 0, 'an answer model ran');
});
// The names and compare words say which policy, so they must not hide the wording line that answers.
for (const question of ['Compare my old and new policy maternity cover', 'Is maternity covered in Star Health and HDFC ERGO?', 'Star Health and HDFC ERGO maternity cover']) {
  for (const mode of ['off', 'cite']) test(`X60 ${mode} "${question}" gives one named line for each`, async () => {
    const now = await ask(x39Home(mode), question);
    same3(now);
    onlyOn(now, 'K', '11,000');
    onlyOn(now, 'M', '22,000');
    holds(now, ENDED('Karvi Shield Plus', '5 March 2025'));
  });
}
test('X61 only held names and compare words leave the search text', () => {
  const names = new Map([['e', { productName: 'Care', insurerName: 'Care Health' }], ['r', { productName: 'Morvane Health Plus', insurerName: STAR }]]);
  const left = text => withoutPolicyNames({ text, holdingIds: ['e', 'r'], names });
  assert.equal(left('Compare day care in my Care policy and Star Health'), 'day care in policy and');
  assert.equal(left('Compare new born baby cover in Morvane Health Plus'), 'new born baby cover in');
  assert.equal(left('Star Health vs Morvane Health Plus'), 'Star Health vs Morvane Health Plus');
  assert.equal(left('Is maternity covered in HDFC ERGO?'), 'Is maternity covered in HDFC ERGO?');
  assert.equal(left('Compare maternity in Star Health and HDFC ERGO'), 'maternity in and hdfc ergo');
});

test('X36 an unreadable end day never marks a policy as ended', () => {
  const endOf = (values, conflicts = []) => endedPolicies({ holdingIds: ['h'], conflicts, todayIso: '2026-12-31', facts: Object.entries(values).map(([factKey, value]) => ({ holdingId: 'h', factKey, value })) }).get('h');
  assert.equal(endOf({ end_date: { iso: '2026-12-30' } }), '2026-12-30');
  assert.equal(endOf({ end_date: { iso: '2025-03-05' }, policy_period: { startIso: '2024-03-06' } }), '2025-03-05');
  for (const [a, b] of [['2025-03-05', '2025-03-04'], ['2025-03-04', '2025-03-05']]) assert.equal(endOf({ end_date: { iso: a }, policy_period: { endIso: b } }), '2025-03-05');
  for (const later of ['2026-12-31', '2027-03-04']) assert.equal(endOf({ end_date: { iso: '2025-03-05' }, policy_period: { endIso: later } }), undefined, later);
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

// The service over in-memory ports, for what the shared harness cannot set: a digest, stored traces, a case's documents, and a scripted model reply.
const lineIn = (input, part) => input.payload.facts.find(slot => String(slot.value).includes(part))?.fact_id;
const said = (answer, factsUsed) => ({ status: 'extracted_unverified', headline: answer, answer, member: null, evidence: [], factsUsed });
async function askPorts({ held, question, env = {}, digest = null, history = [], traces = {}, reply = () => ({}), wording = null, insurers = {}, siblings = [], clauseTexts = {}, linked = {}, unnamed = false, stray = [], vector = null }) {
  let embeds = 0;
  const read = [];
  const inputs = [];
  const logged = [];
  const ids = Object.keys(held).map(holdingId);
  const policyOf = id => id.slice(-1).toUpperCase();
  const digestLine = id => ({ id: `dl_${id}`, section: 'waiting', sub: 'specific', topic: digest.topic, source: 'own_pdf', documentId: `doc_${id}`, holdingId: id, page: 2, quote: digest.quote, statement: digest.quote, sourceRef: `op:${id}:0` });
  const service = createChatV1Service({
    chatRepository: {
      async getThread() { return { id: 't1', householdId: 'h1', holdingId: null }; }, async mayReadHoldingFacts() { return true; }, async appendExchange() { return { assistantTurnId: 'turn1' }; },
      async recentTurns() { return history; },
      async trace({ turnId }) { if (traces[turnId] === 'unreadable') throw new Error('trace'); return traces[turnId] ? { holdingIds: traces[turnId], chunkIds: [] } : null; },
    },
    holdingRepository: {
      async getHolding({ holdingId: id }) { return { id, documentId: `doc_${id}` }; }, async ownFactSources({ rows }) { return new Map(rows.map(row => [row.id, { documentId: `doc_${row.id.split('-').slice(0, 2).join('-')}`, page: 1, quote: Number.isFinite(row.value?.amountMinor) ? `Amount: Rs ${(row.value.amountMinor / 100).toLocaleString('en-IN')}` : 'As printed' }])); }, async listConflicts() { return []; },
      async linkedDocuments({ holdingId: id }) { return (linked[policyOf(id)] ?? []).map(documentId => ({ documentId })); }, async holdingDocument() { return { documentKind: 'policy_schedule' }; },
      async readableDocuments({ documentIds }) { return new Set(documentIds); },
      async currentMemory({ holdingId: id }) { return held[policyOf(id)].map((item, index) => ({ id: `${id}-${index}`, factKey: item.factKey, tier: 'own_pdf', scopeKey: '', status: item.status ?? 'extracted_unverified', value: item.value, alternatives: item.alternatives ?? [], captureMethod: 'document', resolvesFactIds: [] })); },
    },
    chunks: { async search() { return vector ?? []; } },
    clauses: { async searchClauses({ documentIds, limit }) { return Object.keys(clauseTexts).filter(id => documentIds.includes(id)).slice(0, limit).map(id => ({ clauseId: `clause-${id}`, documentId: id, page: 1, text: clauseTexts[id], kind: 'clause', sectionPath: [], blockIndexes: [] })); } },
    database: { async many(sql) { return /'uploaded'/.test(sql) ? [] : /case_id = \?/.test(sql) ? siblings.map(id => ({ id })) : /SELECT id, case_id/.test(sql) ? [] : ids.map(id => ({ id })); }, async one() { return { case_id: 'c1' }; } },
    memory: { async embedQuery() { embeds += 1; return vector ? [0.1, 0.2] : null; } }, providerConsent: { async resolve() { return 'grant-1'; }, async require() {} },
    insurerWording: {
      async planNamesFor({ holdingIds }) { return new Map(holdingIds.map(id => [id, unnamed ? { productName: null, insurerName: null } : { productName: POLICIES[policyOf(id)].name, insurerName: insurers[policyOf(id)] ?? POLICIES[policyOf(id)].insurer }])); },
      async readyFor() { return true; }, async pendingFor() { return false; },
      async linesFor({ holdingIds }) { return wording === null ? [] : [...holdingIds, ...stray].map(id => ({ chunkId: `c-${id}`, versionId: `v-${id}`, holdingId: id, page: 1, line: wording(policyOf(id)), score: 9, excluded: false })); },
    },
    policyDigests: { async readFor({ holdingIds }) { read.push(holdingIds); return digest ? { lines: [...holdingIds, ...stray].map(digestLine) } : null; } },
    gateway: { enabled: true, async callRouted({ task, input }) {
      inputs.push({ task, input });
      return { output: reply(input, task), metadata: { calls: 1, provider: 'anthropic', model: 'm', inputTokens: 10, outputTokens: 10, costUsd: 0.001 }, authorization: { grantId: 'grant-1' } };
    } },
    loadKnownIdentifiers: async () => markHouseholdIdentifiers([], { unreadHoldings: 0 }), env: { ...ENV, ...(digest ? { CHAT_DIGEST_ENABLED: 'true' } : {}), ...env }, clock: () => new Date(C), onEvent: event => logged.push(event),
  });
  const events = [];
  const turn = await service.startTurn({ principal: { adultId: 'a1' }, threadId: 't1', body: { message: question } });
  await turn.run((name, data) => events.push([name, data]));
  const answer = events.find(([name]) => name === 'answer')?.[1];
  assert.ok(answer, JSON.stringify(events));
  return { answer, text: answer.answer, shown: JSON.stringify(answer), meta: events.find(([name]) => name === 'meta')[1], read, calls: inputs.length, inputs, sent: JSON.stringify(inputs), logged, embeds };
}
test('X34 the digest step reads only running policies, and never runs for a missing sum insured', async () => {
  const cataract = { question: 'What is the cataract waiting period?', topic: 'specific_waiting', quote: 'Cataract waiting period is 24 months.' };
  const quoteIt = quote => input => said(quote, [lineIn(input, quote)]);
  const now = await askPorts({ held: { K: [ended('2025-03-05')], M: [run] }, question: cataract.question, digest: cataract, reply: quoteIt(cataract.quote) });
  assert.deepEqual(now.read, [['hold-m']]);
  assert.equal(now.meta.retrieval_mode, 'digest');
  assert.ok(now.text.endsWith(`\n\n${LEFT('Karvi Shield Plus', '5 March 2025', 'Morvane Health Plus')}`), now.text);
  const restored = { topic: 'sum_insured', quote: 'The sum insured is restored once in a policy year.' };
  const missing = await askPorts({ held: { K: [run, sumOf('K')], M: [run] }, question: SUM, digest: restored, reply: quoteIt(restored.quote) });
  assert.equal(missing.calls, 0);
  assert.deepEqual(missing.read, []);
  assert.match(missing.text, /Morvane Health Plus: I have not read/);
});

// Leaving out per policy (review round 1, A). Real insurer names, because the name matchers know only those.
const filed = (insurers, wording) => Object.fromEntries(Object.entries(insurers).map(([id, insurerName]) => { const pack = packOf(id, wording); return [holdingId(id), { ...pack, product: { ...pack.product, insurerName } }]; }));
const STAR = 'Star Health';
const HDFC = 'HDFC ERGO';
const COMPARE_MAT = 'Compare Star Health and HDFC ERGO maternity cover for me.';
test('X40 a compare of two running policies leaves an unnamed ended one out', async () => {
  for (const mode of ['off', 'cite']) for (const third of [POLICIES.K.insurer, HDFC]) {
    const now = await ask(home({ K: [ended('2025-03-05')], M: [run], N: [run] }, { mode, wording: mat, linkedPacks: filed({ K: third, M: STAR, N: HDFC }, mat) }), COMPARE_MAT);
    same3(now, mode);
    without(now, ['11,000', HAS_ENDED]);
    assert.ok(!now.sent.join('\n').includes('11,000') && !now.sent.join('\n').includes(POLICIES.K.name), mode);
    holds(now, LEFT(POLICIES.K.name, '5 March 2025', 'Morvane Health Plus and Nirmaya Delta Care'), `${mode} ${third}`);
    assert.ok(!now.text.includes('I cannot help with anything else here'), now.text);
  }
});

test('X41 an ended policy the question names beside others is kept and labelled', async () => {
  const held = { S: [ended('2025-03-05'), limitOf('S')], N: [run, limitOf('N')], M: [run, limitOf('M')] };
  for (const mode of ['off', 'cite']) for (const question of ['Star Health or HDFC ERGO, which has higher ambulance limit?', 'Is ambulance covered in Star Health, not HDFC ERGO?']) {
    const now = await ask(home(held, { mode, linkedPacks: filed({ S: STAR, N: HDFC, M: 'Niva Bupa' }, amb) }), question);
    same3(now, question);
    assert.ok(now.text.includes('4,500'), `${mode} ${question}: ${now.text}`);
    assert.equal(now.text.split('\n').at(-1), ENDED(POLICIES.S.name, '5 March 2025'));
    without(now, [NOT_USED]);
  }
});

test('X42 an insurer that also fits a running policy does not name the ended one', async () => {
  for (const mode of ['off', 'cite']) {
    const now = await ask(home({ K: [ended('2025-03-05')], N: [run], M: [run] }, { mode, linkedPacks: filed({ K: HDFC, N: HDFC, M: STAR }, amb) }), 'Is ambulance covered in HDFC ERGO?');
    same3(now, mode);
    without(now, ['1,500']);
    assert.ok(!now.sent.join('\n').includes('1,500'));
    holds(now, LEFT(POLICIES.K.name, '5 March 2025', 'Nirmaya Delta Care and Morvane Health Plus'), mode);
  }
});

test('X43 kept and left-out policies in one answer, in tag order', async () => {
  const held = { K: [ended('2025-03-05'), limitOf('K')], S: [ended('2024-11-18'), limitOf('S')], M: [run, limitOf('M')] };
  const now = await ask(home(held, { linkedPacks: filed({ K: HDFC, S: STAR, M: 'Niva Bupa' }, amb) }), 'Is ambulance covered in Star Health, not Niva Bupa?');
  same3(now);
  assert.deepEqual(now.text.split('\n').slice(-2), [LEFT(POLICIES.K.name, '5 March 2025', 'Selvane Family Cover and Morvane Health Plus'), ENDED(POLICIES.S.name, '18 November 2024')]);
  without(now, ['1,500']);
  traced(now, ['K', 'S', 'M']);
  const none = await ask(home({ K: held.K, S: held.S, D: [ended('2025-03-05'), limitOf('D')] }, { linkedPacks: filed({ K: HDFC, S: STAR, D: 'Niva Bupa' }, amb) }), 'Is ambulance covered in Star Health, not Niva Bupa?');
  without(none, ['1,500']);
  holds(none, LEFT(POLICIES.K.name, '5 March 2025', 'Selvane Family Cover and Dhruvika Arogya'));
});

// A missing sum insured or premium when the model runs (B). An amount may stand only on a line that starts with its policy.
const premium = amountMinor => fact('premium_total', { amountMinor });
const GAP_HELD = { R: [run, sumOf('R')], M: [run] };
const ROOM_AND_SUM = () => 'Room rent is limited to Rs 6,000 per day.\nThe sum insured is restored once in a policy year after it is used up.';
const amountsNamed = result => { for (const line of result.text.split('\n').filter(line => /\d,\d|\blakh|\bcrore/i.test(line))) assert.match(line, /^(?:Ravuna Protect|Morvane Health Plus|Dhruvika Arogya|Nirmaya Delta Care): /, result.text); };
test('X44 every way of asking for a missing sum insured names each policy', async () => {
  for (const question of ['What is my current sum insured?', 'How much is my health insurance sum insured?', 'What is my sum insured for hospitalisation?', 'mera sum insured batao', 'What is my sum insured and room rent limit?']) {
    const now = await ask(home(GAP_HELD, { mode: 'cite', wording: ROOM_AND_SUM }), question);
    same3(now, question);
    amountsNamed(now);
    assert.ok(linesNaming(now, 'R').some(line => line.includes('4,00,000')), `${question}: ${now.text}`);
    assert.ok(linesNaming(now, 'M').some(line => NOT_READ.test(line)), `${question}: ${now.text}`);
    without(now, ['restored', '6,000']);
    if (/current|How much/.test(question)) assert.equal(now.calls, 0, question);
  }
  // The router may read a Hinglish question first; no answer model runs.
  const hinglish = await askPorts({ held: GAP_HELD, question: 'mera sum insured batao', wording: ROOM_AND_SUM });
  assert.deepEqual(hinglish.inputs.filter(item => item.task !== 'intent_classify'), []);
});

test('X59 the other part of a question is said to be unanswered, unless code answers it', async () => {
  const question = 'What is my sum insured and room rent limit?';
  const last = result => result.text.split('\n').at(-1);
  const missing = await ask(home(GAP_HELD, { mode: 'cite', wording: ROOM_AND_SUM }), question);
  same3(missing);
  assert.equal(last(missing), ONLY_SUM);
  const room = await ask(home({ R: [run, sumOf('R'), fact('room_rent_limit', { amountMinor: 600_000 })], M: [run] }, { mode: 'cite', wording: ROOM_AND_SUM }), question);
  same3(room);
  assert.ok(linesNaming(room, 'R').some(line => line.includes('6,000')), room.text);
  without(room, ['I have answered only']);
  const withEnded = await ask(home({ K: [ended('2025-03-05')], ...GAP_HELD }, { mode: 'cite', wording: ROOM_AND_SUM }), question);
  same3(withEnded);
  assert.ok(withEnded.text.includes(`${ONLY_SUM}\n\n${POLICIES.K.name} is not used`), withEnded.text);
  const both = await ask(home({ R: [run, sumOf('R'), premium(1_230_000)], M: [run] }, { mode: 'cite', wording: ROOM_AND_SUM }), 'What is my sum insured, premium and room rent limit?');
  assert.equal(last(both), ONLY_SUM.replace('the sum insured', 'the sum insured and premium'));
  const digestQuote = 'Room rent is limited to Rs 6,000 per day.';
  const digest = await askPorts({ held: GAP_HELD, question, digest: { topic: 'room_rent', quote: digestQuote }, reply: input => said(digestQuote, [lineIn(input, digestQuote)]) });
  assert.equal(last(digest), ONLY_SUM);
  without(await ask(home(GAP_HELD, { mode: 'cite', wording: ROOM_AND_SUM }), SUM), ['I have answered only']);
});

const X45 = ['What if I do not pay my premium?', 'How do I pay my premium?', 'When do I pay my premium?', 'What does sum insured mean?'].map(question => base(`X45 ${question}`,
  home(question.includes('premium') ? { D: [run, premium(1_230_000)], N: [run] } : GAP_HELD, { mode: 'cite', wording: () => 'If the premium is not paid by the due date the policy lapses after the grace period.\nSum insured means the maximum amount the insurer pays in a policy year.\nPremium is paid online or at a branch on the due date.' }), question));
test('X45 a question that only mentions the premium or sum insured gains a line per policy and keeps its wording quote', async () => {
  for (const key of X45) {
    const { now, was } = await pair(key);
    const [holder, other, amount] = key.includes('premium') ? ['D', 'N', '12,300'] : ['R', 'M', '4,00,000'];
    onlyOn(now, holder, amount);
    // A wording quote both policies share also ends in "<other>:", so only one of its lines has to say "not read".
    assert.ok(linesNaming(now, other).some(line => NOT_READ.test(line)), `${key}: ${now.text}`);
    const quotes = was.answer.match(/"[^"]+"/g);
    assert.ok(quotes?.length > 0, `control: ${was.answer}`);
    for (const quote of quotes) assert.ok(now.text.includes(quote) && now.text.indexOf(amount) < now.text.indexOf(quote), `${key}: ${quote} is not under the policy lines: ${now.text}`);
    assert.equal(answerPrompts(now).length, 0, `${key}: an answer model ran`);
  }
});

test('X46 a value no policy holds is said to be not read', async () => {
  for (const mode of ['off', 'cite']) {
    const now = await ask(home(GAP_HELD, { mode, wording: REVISED }), 'What is my sum insured and premium?');
    same3(now, mode);
    amountsNamed(now);
    assert.ok(now.text.split('\n').some(line => /I have not read the premium/.test(line)), `${mode}: ${now.text}`);
    without(now, ['may be revised']);
  }
});

test('X47 a missing sum insured is answered by code, whatever a model would have said', async () => {
  const question = 'What is my sum insured for hospitalisation?';
  const plainLine = () => 'The sum insured is restored once in a policy year after it is used up.';
  const cases = {
    words: [plainLine, input => said('The cover is five lakh for each stay.', [lineIn(input, 'restored')])],
    quote: [() => 'The sum insured falls by Rs 900 after each claim.', input => said('The wording says how it falls after a claim.', [lineIn(input, 'falls')])],
    digits: [() => 'The sum insured of 4,00,000 is restored once in a policy year.', input => said('It is restored once in a policy year.', [lineIn(input, 'restored')])],
    fact: [null, input => said('Your schedule prints it.', [lineIn(input, '4,00,000')])],
    kept: [plainLine, input => said('It comes back one time each year.', [lineIn(input, 'restored')])],
  };
  for (const [name, [wording, reply]] of Object.entries(cases)) {
    const now = await askPorts({ held: GAP_HELD, question, wording, reply });
    assert.equal(answering(now).length, 0, `${name}: an answer model ran`);
    for (const line of now.text.split('\n').filter(line => /\d,\d|\blakh|\bcrore/i.test(line))) assert.match(line, /Ravuna Protect|Morvane Health Plus/, `${name}: ${now.text}`);
    assert.ok(linesNaming(now, 'R').some(line => line.includes('4,00,000')), `${name}: ${now.text}`);
    assert.ok(linesNaming(now, 'M').some(line => NOT_READ.test(line)), `${name}: ${now.text}`);
    for (const part of ['five lakh', 'how it falls after', 'Your schedule prints it', 'comes back one time']) assert.ok(!now.shown.includes(part), `${name}: ${now.shown}`);
  }
  const other = await askPorts({ held: { R: [run, sumOf('R'), limitOf('R')], M: [run] }, question: 'What is my sum insured and is ambulance covered?', reply: input => said('Your schedule prints it.', [lineIn(input, '7,500')]) });
  assert.equal(answering(other).length, 0, `another amount: ${other.text}`);
  assert.ok(!other.shown.includes('Your schedule prints it'), other.text);
});

test('X48 the digest and bundle steps do not run for a missing sum insured', async () => {
  const quote = 'The sum insured for hospitalisation is Rs 4,00,000.';
  const digest = await askPorts({ held: GAP_HELD, question: 'What is my sum insured for hospitalisation?', digest: { topic: 'sum_insured', quote }, reply: input => said(quote, [lineIn(input, quote)]) });
  assert.equal(answering(digest).length, 0, 'digest: an answer model ran');
  assert.notEqual(digest.meta.retrieval_mode, 'digest');
  amountsNamed(digest);
  assert.match(digest.text, NOT_READ);
  const bundle = await askPorts({ held: GAP_HELD, question: 'Sum insured?', env: { CHAT_ANSWER_BUNDLE_ENABLED: 'true' }, reply: (input, task) => (task === 'chat_answer_bundle' ? { status: 'extracted_unverified', lines: input.payload.items.map(item => ({ item: item.item_id, connective: null })) } : said('x', [])) });
  assert.equal(answering(bundle).length, 0, 'bundle: an answer model ran');
  amountsNamed(bundle);
  assert.match(bundle.text, NOT_READ);
});

// Chat history (C): an earlier answer about a left-out policy never reaches the model, and the model may not name that policy.
const EARLIER = [
  { id: 'u1', role: 'user', text: 'Tell me about maternity.' }, { id: 'a1', role: 'assistant', answerSource: 'model', text: 'Karvi Shield Plus from Quorel General pays maternity up to Rs 11,000.' },
  { id: 'u2', role: 'user', text: 'And ambulance?' }, { id: 'a2', role: 'assistant', answerSource: 'model', text: 'Morvane pays ambulance as printed.' },
  { id: 'u3', role: 'user', text: 'And dental?' }, { id: 'a3', role: 'assistant', answerSource: 'model', text: 'Untraced reply.' },
  { id: 'u4', role: 'user', text: 'And room rent?' }, { id: 'a4', role: 'assistant', answerSource: 'model', text: 'Unreadable reply.' },
];
const TWO_TURNS = { held: { K: [ended('2025-03-05')], M: [run] }, history: EARLIER, traces: { a1: ['hold-k', 'hold-m'], a2: ['hold-m'], a4: 'unreadable' } };
test('X49 earlier answers about a left-out policy are stubbed for every model call', async () => {
  const unknown = { status: 'unknown', headline: 'x', answer: 'x', member: null, evidence: [], factsUsed: [] };
  const clean = (result, tasks) => {
    const answering = result.inputs.filter(item => item.task !== 'intent_classify');
    assert.deepEqual([...new Set(answering.map(item => item.task))].sort(), tasks);
    for (const part of ['Karvi', 'Quorel', '11,000', 'Untraced reply', 'Unreadable reply']) assert.ok(!result.sent.includes(part), `${part} was sent`);
    for (const { input } of answering) for (const part of ['Tell me about maternity.', 'And dental?', 'Morvane pays ambulance as printed.']) assert.ok(JSON.stringify(input).includes(part), `${part} was not sent`);
  };
  clean(await askPorts({ ...TWO_TURNS, question: 'Is robotic surgery covered?', wording: mat, env: { CHAT_CLARIFY_ENABLED: 'true' }, reply: (_input, task) => (task === 'chat_clarify' ? CLARIFY : unknown) }), ['chat_answer', 'chat_clarify']);
  const quote = 'Cataract waiting period is 24 months.';
  clean(await askPorts({ ...TWO_TURNS, question: 'What is the cataract waiting period?', digest: { topic: 'specific_waiting', quote }, reply: input => said(quote, [lineIn(input, quote)]) }), ['chat_answer']);
});

test('X60 earlier answers about an ended policy stay out of a question naming a running one', async () => {
  const question = 'Is maternity covered under Morvane Health Plus?';
  const now = await askPorts({ ...TWO_TURNS, question, wording: mat, reply: input => said('It is covered up to Rs 22,000.', [lineIn(input, '22,000')]) });
  assert.equal(now.answer.answer_source, 'model', now.text);
  for (const part of ['Karvi', 'Quorel', '11,000', 'Untraced reply', 'Unreadable reply']) assert.ok(!now.sent.includes(part), `${part} was sent`);
  assert.ok(now.sent.includes('Tell me about maternity.') && now.sent.includes('Morvane pays ambulance as printed.'));
  const naming = await askPorts({ ...TWO_TURNS, question, wording: mat, reply: input => said('Karvi Shield Plus covers it.', [lineIn(input, '22,000')]) });
  assert.equal(naming.answer.model_status, 'left_out_policy_named', naming.text);
  const none = await askPorts({ ...TWO_TURNS, held: { K: [run], M: [run] }, question, wording: mat, reply: input => said('It is covered up to Rs 22,000.', [lineIn(input, '22,000')]) });
  assert.ok(none.sent.includes('Quorel General pays maternity up to Rs 11,000.'), 'control: with no ended policy the history is unchanged');
});

test('X50 a model answer naming a left-out policy is not served', async () => {
  const quote = 'Cataract waiting period is 24 months.';
  for (const answer of ['Karvi Shield Plus covers it.', 'Quorel General covers it.']) {
    const now = await askPorts({ ...TWO_TURNS, question: 'Is maternity covered?', wording: mat, reply: input => said(answer, [lineIn(input, '22,000')]) });
    assert.equal(now.answer.model_status, 'left_out_policy_named', now.text);
    assert.ok(!now.text.split('\n\n').slice(0, -1).join('\n').includes(answer), now.text);
    const digest = await askPorts({ ...TWO_TURNS, question: 'What is the cataract waiting period?', digest: { topic: 'specific_waiting', quote }, reply: input => said(answer, [lineIn(input, quote)]) });
    assert.notEqual(digest.meta.retrieval_mode, 'digest', digest.text);
    assert.ok(!digest.text.includes(answer), digest.text);
  }
  const letters = await askPorts({ ...TWO_TURNS, unnamed: true, question: 'Is maternity covered?', wording: mat, reply: input => said('Policy A covers it.', [lineIn(input, '22,000')]) });
  assert.equal(letters.answer.model_status, 'left_out_policy_named', letters.text);
  const prose = await askPorts({ ...TWO_TURNS, unnamed: true, question: 'Is maternity covered?', wording: mat, reply: input => said('On a policy, a maternity limit applies.', [lineIn(input, '22,000')]) });
  assert.equal(prose.answer.answer_source, 'model', `"policy, a" is not the tag Policy A: ${prose.answer.model_status}`);
  const own = await askPorts({ ...TWO_TURNS, question: 'Is maternity covered?', wording: mat, reply: input => said('Morvane Health Plus covers it.', [lineIn(input, '22,000')]) });
  assert.equal(own.answer.answer_source, 'model', 'control: a running policy may be named');
});

// Documents (D): in a case that also holds an ended policy's document, only documents linked to a policy in scope are searched.
test('X56 a line of a left-out policy that a port still returns is never served from the model', async () => {
  const quote = 'Cataract waiting period is 24 months.';
  const digest = await askPorts({ held: TWO_TURNS.held, stray: ['hold-k'], question: 'What is the cataract waiting period?', digest: { topic: 'specific_waiting', quote }, reply: input => said(quote, input.payload.facts.filter(slot => String(slot.value).includes(quote)).map(slot => slot.fact_id)) });
  assert.notEqual(digest.meta.retrieval_mode, 'digest', digest.text);
  const main = await askPorts({ held: TWO_TURNS.held, stray: ['hold-k'], question: 'Is maternity covered?', wording: mat, reply: input => said('It is covered up to Rs 11,000.', [lineIn(input, '11,000')]) });
  assert.equal(main.calls, 1);
  assert.equal(main.answer.status, 'unknown');
  assert.ok(!main.shown.includes('11,000'), main.shown);
});

test('X51 an unlinked booklet or an ended policy document in the same case is not quoted', async () => {
  const booklet = { doc_booklet: 'Under Morvane Health Plus ambulance is covered up to Rs 9,900.' };
  const siblings = ['doc_booklet', 'doc_hold-k', 'doc_hold-m'];
  const unknown = () => ({ status: 'unknown', headline: 'x', answer: 'x', member: null, evidence: [], factsUsed: [] });
  for (const question of [AMB, 'Is ambulance covered under Morvane Health Plus?']) {
    for (const clauseTexts of [booklet, { 'doc_hold-k': 'Under Morvane Health Plus ambulance is covered up to Rs 1,500.' }]) {
      const now = await askPorts({ held: { K: [ended('2025-03-05')], M: [run] }, question, siblings, clauseTexts, reply: unknown });
      assert.ok(!/9,900|1,500|doc_booklet|doc_hold-k/.test(`${now.shown}${now.sent}`), `${question}: ${now.shown}`);
    }
    const none = await askPorts({ held: { K: [run], M: [run] }, question, siblings, clauseTexts: booklet, reply: unknown });
    assert.ok(none.shown.includes('9,900'), `control: ${none.shown}`);
    const shared = await askPorts({ held: { K: [ended('2025-03-05')], M: [run] }, linked: { K: ['doc_booklet'], M: ['doc_booklet'] }, question, siblings, clauseTexts: booklet, reply: unknown });
    assert.ok(shared.shown.includes('9,900'), `shared: ${shared.shown}`);
  }
});

test('X52 the bonus row of the running policy is found beside an ended policy in the same case', async () => {
  // In rank order: only three hits come back, so the other documents of the case would push the running policy's row out.
  const clauseTexts = { 'doc_hold-k': 'Cumulative Bonus: Covered', doc_b: 'Cumulative bonus is described here.', doc_c: 'Cumulative bonus is described there.', 'doc_hold-m': 'Cumulative Bonus: Not Covered' };
  const now = await askPorts({ held: { K: [ended('2025-03-05')], M: [run] }, question: 'Is cumulative bonus covered?', siblings: ['doc_b', 'doc_c', 'doc_hold-k', 'doc_hold-m'], clauseTexts, reply: () => said('x', []) });
  assert.match(now.text, /^Morvane Health Plus: No\b/, now.text);
});

test('X53 the person\'s own words count when the router drops them', async () => {
  const seen = [];
  const agent = settings => ({ async generate() {
    seen.push(settings.id);
    if (settings.id === 'knowvia-intent_classify') return { output: { status: 'extracted_unverified', intent: 'coverage_question', canonical_question: 'Is ambulance covered?', sources: ['own_clauses'] }, totalUsage: { inputTokens: 1, outputTokens: 1 } };
    return { output: { status: 'unknown', headline: 'x', answer: 'x', member: null, evidence: [], factsUsed: [] }, totalUsage: { inputTokens: 1, outputTokens: 1 } };
  } });
  const now = await ask(home({ K: [ended('2025-03-05'), limitOf('K')], D: [run, limitOf('D')] }, { mode: 'cite', agent }), 'Meri purani policy mein gaadi ka kharcha milta tha?');
  assert.ok(seen.includes('knowvia-intent_classify'), 'control: the router ran');
  holds(now, '6,500', 'control: the routed question was answered');
  holds(now, ENDED('Karvi Shield Plus', '5 March 2025'));
  without(now, [NOT_USED]);
});

test('X57 a policy is named by the person\'s words or by the routed question', async () => {
  const held = { K: [ended('2025-03-05'), limitOf('K')], M: [run, limitOf('M')], N: [run, limitOf('N')] };
  const names = 'Is ambulance covered in Star Health, not HDFC ERGO?';
  for (const [question, canonical] of [['Star Health wali gaadi ka kharcha milta hai kya?', 'Is ambulance covered?'], ['Gaadi ka kharcha milta hai kya?', names]]) {
    const now = await askPorts({ held, insurers: { K: STAR, M: HDFC }, question, reply: (_input, task) => (task === 'intent_classify' ? { status: 'extracted_unverified', intent: 'coverage_question', canonical_question: canonical, sources: ['own_clauses'] } : { status: 'unknown', headline: 'x', answer: 'x', member: null, evidence: [], factsUsed: [] }) });
    assert.ok(now.inputs.some(item => item.task === 'intent_classify'), 'control: the router ran');
    assert.ok(now.text.includes('1,500'), `${question}: ${now.text}`);
    holds(now, ENDED('Karvi Shield Plus', '5 March 2025'), question);
  }
});

test('X58 a name that is part of a running policy\'s name does not name the ended one', async () => {
  const named = (text, ended, running) => holdingsNamedApart({ text, candidates: ['e'], others: ['r'], names: new Map([['e', ended], ['r', running]]) });
  assert.deepEqual(named('Is it covered in Arogya Plus?', { productName: 'Arogya', insurerName: 'A One' }, { productName: 'Arogya Plus', insurerName: 'B Two' }), []);
  assert.deepEqual(named('Is it covered in Star Health Shield?', { productName: 'Old Cover', insurerName: STAR }, { productName: 'Star Health Shield', insurerName: 'B Two' }), []);
  assert.deepEqual(named('Is it covered in Star Health?', { productName: 'Old Cover', insurerName: STAR }, { productName: 'Star Health Shield', insurerName: 'B Two' }), ['e']);
  assert.deepEqual(named('Is it covered in Old Cover?', { productName: 'Old Cover', insurerName: STAR }, { productName: 'New Cover', insurerName: STAR }), ['e']);
});

test('X54 no line on the text that the insurer wording is pending or out of reach', async () => {
  const held = { K: [ended('2025-03-05')], M: [run] };
  const away = await ask(home(held, { linkedPacks: {} }), AMB);
  assert.ok(away.text.includes(WORDING_UNAVAILABLE_TEXT), away.text);
  noLine(away);
  const household = { members: [{ id: 'm-son', relationship: 'son', display_name: 'Kabir' }] };
  const son = await ask(home(held, { linkedPacks: {}, household }), 'Is ambulance covered for my son?');
  assert.match(son.text, /^Son \(Kabir\): I can't reach/);
  noLine(son);
  const pending = await ask(home(held, { linkedPacks: {}, fssHandoff: { enabled: () => true, async expedite() { return 'pending'; } }, env: { ...ENV, CHAT_WORDING_WAIT_MS: '0' } }), AMB);
  assert.ok(pending.text.includes(WORDING_PENDING_TEXT), pending.text);
  noLine(pending);
});

test('X55 a value the ended policy could not serve does not stop the bundle answer', async () => {
  const room = amountMinor => fact('room_rent_limit', { amountMinor });
  const now = await askPorts({ held: { K: [ended('2025-03-05'), fact('room_rent_limit', { amountMinor: 1 }, { status: 'conflicting', alternatives: [{ amountMinor: 1 }] })], M: [run, room(600_000)], N: [run, room(700_000)] },
    question: 'What is my room rent limit?', env: { CHAT_ANSWER_BUNDLE_ENABLED: 'true' }, reply: () => ({ status: 'unknown', lines: [] }) });
  const outcome = now.logged.find(event => event.event === 'chat_bundle_answer')?.outcome;
  assert.ok(outcome && outcome !== 'conflict', `${outcome}`);
});

// Redesign rows (T1): when an ended and a running policy answer together, or one policy lacks a value another holds, code writes one named line per policy.
const answering = result => result.inputs.filter(item => item.task !== 'intent_classify');
// The harness keeps prompts, not tasks; only the router's prompt names canonical_question.
const answerPrompts = result => result.sent.filter(prompt => !prompt.includes('canonical_question'));
const amountIn = (text, amount) => new RegExp(`(?<![\\d,])${amount}(?!\\d|,\\d)`).test(text);
const noAmount = (result, amount) => assert.ok(!amountIn(result.shown, amount), `${amount} is shown: ${result.text}`);
// One line of the answer holds the amount, and that line names its policy.
function onlyOn(result, id, amount) {
  const lines = result.text.split('\n').filter(line => amountIn(line, amount));
  assert.equal(lines.length, 1, `${amount} is on ${lines.length} lines: ${result.text}`);
  assert.ok(lines[0].includes(POLICIES[id].name), `the ${amount} line does not name ${POLICIES[id].name}: ${result.text}`);
}
const K_LEFT = LEFT(POLICIES.K.name, '5 March 2025', 'Morvane Health Plus');
const K_ENDED = ENDED(POLICIES.K.name, '5 March 2025');
const KM = { K: [ended('2025-03-05')], M: [run] };
const unsure = () => ({ status: 'unknown', headline: 'x', answer: 'x', member: null, evidence: [], factsUsed: [] });

for (const question of ['Is maternity covered with a 2000 per day room?', 'Is maternity covered at the end of the waiting period?', 'Is maternity covered if my waiting period expires in March?', 'Mere 2000 ke room me maternity covered hai?']) {
  // Model quoting only: with the model off, the running policy alone is also told "I could not find" for these questions.
  test(`R1 "${question}" leaves the ended policy out`, async () => {
    const { twin, now } = await withTwin(KM, ['M'], question, { mode: 'cite', wording: mat });
    assert.ok(amountIn(twin.text, '22,000'), `control: ${twin.text}`);
    noAmount(now, '11,000');
    assert.ok(amountIn(now.text, '22,000'), now.text);
    holds(now, K_LEFT);
  });
}

const R2_REPLIES = {
  'cites K': input => said('It is covered up to Rs 11,000.', [lineIn(input, '11,000')]),
  'cites M': input => said('It is covered up to Rs 22,000.', [lineIn(input, '22,000')]),
  'cites nothing': () => said('It is covered up to Rs 11,000.', []),
  'names K, cites M': input => said('Karvi Shield Plus covers it up to Rs 22,000.', [lineIn(input, '22,000')]),
};
for (const question of ['Was maternity covered in 2025?', 'Was maternity covered under my old policy?', 'Was maternity covered under my expired policy?']) {
  for (const [name, reply] of Object.entries(R2_REPLIES)) test(`R2 "${question}" model ${name}: both amounts named, no answer model`, async () => {
    const now = await askPorts({ held: KM, question, wording: mat, reply: (input, task) => (task === 'intent_classify' ? {} : reply(input)) });
    onlyOn(now, 'K', '11,000');
    onlyOn(now, 'M', '22,000');
    holds(now, K_ENDED);
    assert.equal(answering(now).length, 0, 'an answer model ran');
  });
}

for (const mode of ['off', 'cite']) test(`R3 ${mode} only the ended policy holds the limit: it is named and the other is not read`, async () => {
  const now = await ask(home({ K: [ended('2025-03-05'), limitOf('K')], M: [run] }, { mode, wording: ROOM }), 'Is ambulance covered under my old policy?');
  same3(now);
  onlyOn(now, 'K', '1,500');
  assert.ok(linesNaming(now, 'M').some(line => NOT_READ.test(line)), now.text);
  holds(now, K_ENDED);
});

const R4_ASK = 'Is maternity covered, my policy ended?';
const R4_SIBLINGS = ['doc_booklet', 'doc_hold-k', 'doc_hold-m'];
const BOOKLET = 'Maternity expenses are covered up to Rs 9,900 as this booklet prints.';
test('R4 own clauses of both policies are shown, each named', async () => {
  const now = await askPorts({ held: KM, question: R4_ASK, siblings: ['doc_hold-k', 'doc_hold-m'], clauseTexts: { 'doc_hold-k': mat('K'), 'doc_hold-m': mat('M') }, reply: unsure });
  onlyOn(now, 'K', '11,000');
  onlyOn(now, 'M', '22,000');
  holds(now, K_ENDED);
});
test('R4 an unlinked booklet alone: its amount is not shown', async () => {
  const now = await askPorts({ held: KM, question: R4_ASK, siblings: R4_SIBLINGS, clauseTexts: { doc_booklet: BOOKLET }, reply: unsure });
  noAmount(now, '9,900');
});

test('R5 a history question through the digest is answered by code', async () => {
  const quote = 'Cataract waiting period is 24 months.';
  const through = held => askPorts({ held, question: 'What was the cataract waiting period under my old policy?', digest: { topic: 'specific_waiting', quote }, reply: (input, task) => (task === 'intent_classify' ? {} : said(quote, [lineIn(input, quote)])) });
  assert.equal((await through({ K: [run], M: [run] })).meta.retrieval_mode, 'digest', 'control: running policies are answered from the digest');
  const now = await through(KM);
  assert.equal(answering(now).length, 0, `an answer model ran: ${answering(now).map(item => item.task)}`);
  assert.notEqual(now.meta.retrieval_mode, 'digest', now.text);
  holds(now, K_ENDED);
});
test('R5 a history question through the bundle is answered by code', async () => {
  const room = amountMinor => fact('room_rent_limit', { amountMinor });
  const through = (kState, question) => askPorts({ held: { K: [kState, room(400_000)], M: [run, room(600_000)] }, question, env: { CHAT_ANSWER_BUNDLE_ENABLED: 'true' },
    reply: (input, task) => (task === 'chat_answer_bundle' ? { status: 'extracted_unverified', lines: input.payload.items.map(item => ({ item: item.item_id, connective: null })) } : {}) });
  // No history wording reaches the bundle on 20f2bc9, so the control asks the plain question.
  assert.ok(answering(await through(run, 'What is my room rent limit?')).some(item => item.task === 'chat_answer_bundle'), 'control: the bundle step is on');
  const now = await through(ended('2025-03-05'), 'What was the room rent limit under my old policy?');
  assert.equal(answering(now).length, 0, `an answer model ran: ${answering(now).map(item => item.task)}`);
  onlyOn(now, 'K', '4,000');
  onlyOn(now, 'M', '6,000');
  holds(now, K_ENDED);
});

const passage = id => ({ id: 'chunk-v', scope: 'own_pdf', sourceRef: 'clause:v', holdingId: holdingId(id), sourceDocumentId: `doc_hold-${id.toLowerCase()}`, page: 1, text: 'Maternity was noted on this page.', score: 0.9 });
test('R6 a vector passage does not hide the wording that answers, and nothing is embedded', async () => {
  const control = await askPorts({ held: { K: [run], M: [run] }, question: MAT, wording: mat, vector: [passage('M')], reply: unsure });
  assert.ok(control.embeds > 0, 'control: a running household embeds the question');
  const now = await askPorts({ held: KM, question: 'Was maternity covered under my old policy?', wording: mat, vector: [passage('M')], reply: unsure });
  assert.equal(now.embeds, 0, 'the question was embedded');
  onlyOn(now, 'K', '11,000');
  onlyOn(now, 'M', '22,000');
});

const NO_SUM_K = { K: [run], M: [run, sumOf('M')] };
for (const question of ['Kitna sum insured hai mera?', 'What is my sum insured for hospitalisation?']) {
  for (const spelling of ['10L', '10 L', '1 Cr', '10 laakh', '500 thousand', '25,00,000', '1000000', '1M', 'ten lakh', 'das lakh', 'half a million', '\u0967\u0966 \u0932\u093e\u0916']) {
    test(`R7 "${question}" model says ${spelling}: the reply never appears`, async () => {
      const sentence = `Your sum insured is ${spelling}.`;
      const now = await askPorts({ held: NO_SUM_K, question, wording: () => 'The sum insured is restored once in a policy year after it is used up.', reply: (input, task) => (task === 'intent_classify' ? {} : said(sentence, [lineIn(input, 'restored')])) });
      assert.ok(!now.shown.includes(sentence), `the reply is shown: ${now.text}`);
      notRead(now, 'K');
      onlyOn(now, 'M', '10,00,000');
    });
  }
}

for (const mode of ['off', 'cite', 'unknown', 'failure', 'schema']) test(`R8 ${mode} sum insured and premium: each is held or not read, with no call`, async () => {
  const now = await ask(home(NO_SUM_K, { mode }), 'What is my sum insured and premium?');
  same3(now);
  notRead(now, 'K');
  onlyOn(now, 'M', '10,00,000');
  assert.ok(now.text.split('\n').some(line => /not read .*premium/.test(line)), now.text);
  assert.equal(now.calls, 0);
});

const INSTALMENTS = () => 'Premium may be paid in instalments. A charge of Rs 50 applies for each part.';
const INSTALMENT_HELD = { K: [run], M: [run, premium(1_230_000)] };
const INSTALMENT_ASK = 'Can I pay my premium in instalments?';
function instalmentsShown(result) {
  const quoted = result.text.split('\n').filter(line => line.includes('paid in instalments'));
  assert.ok(quoted.length > 0, `the instalment line is not quoted: ${result.text}`);
  for (const id of ['K', 'M']) assert.ok(quoted.some(line => line.includes(POLICIES[id].name)), `the quote does not name ${POLICIES[id].name}: ${result.text}`);
  assert.ok(linesNaming(result, 'K').some(line => NOT_READ.test(line)), result.text);
}
test('R9 off the instalment line is quoted and the policy with no premium is not read', async () => {
  const now = await ask(home(INSTALMENT_HELD, { wording: INSTALMENTS }), INSTALMENT_ASK);
  same3(now);
  instalmentsShown(now);
});
test('R9 cite the instalment line is quoted and no answer model runs', async () => {
  const now = await askPorts({ held: INSTALMENT_HELD, question: INSTALMENT_ASK, wording: INSTALMENTS, reply: (input, task) => (task === 'intent_classify' ? {} : said('Yes, in parts.', [lineIn(input, 'instalments')])) });
  instalmentsShown(now);
  assert.equal(answering(now).length, 0, 'an answer model ran');
});

const CARE_HELD = { Z: [ended('2025-03-05')], M: [run] };
const dayCare = id => `Day care treatment, intensive care and home care are payable up to Rs ${POLICIES[id].maternity} under this policy.`;
for (const question of ['Is day care treatment covered?', 'Is intensive care covered?', 'Is home care covered?', 'Is the care at home covered?']) test(`R10 "${question}" uses the running policy only`, async () => {
  const now = await ask(home(CARE_HELD, { wording: dayCare }), question);
  same3(now);
  holds(now, LEFT('Care', '5 March 2025', 'Morvane Health Plus'));
  noAmount(now, '88,000');
});
for (const question of ['Is day care covered under my Care policy?', 'Is day care covered under my care plan?', 'Is day care covered in Care Health?']) test(`R10 "${question}" keeps the ended plan`, async () => {
  const now = await ask(home(CARE_HELD, { wording: dayCare }), question);
  same3(now);
  holds(now, ENDED('Care', '5 March 2025'));
  without(now, [NOT_USED]);
});

for (const [id, sentence, served] of [['Z', 'Cataract surgery is covered as a day care treatment.', true], ['Z', 'Care given in a day centre is described in the wording.', true], ['Y', 'Your health shield covers ambulance.', true], ['Z', 'Your Care policy covers ambulance.', false]]) {
  test(`R11 "${sentence}" is ${served ? 'served' : 'dropped'} beside the ended ${POLICIES[id].name}`, async () => {
    const now = await askPorts({ held: { [id]: [ended('2025-03-05')], M: [run] }, question: AMB, wording: amb, reply: (input, task) => (task === 'intent_classify' ? {} : said(sentence, [lineIn(input, '2,500')])) });
    if (served) {
      assert.equal(now.answer.answer_source, 'model', `${now.answer.model_status}: ${now.text}`);
      // The reply puts the page reference before the closing full stop.
      assert.ok(now.text.includes(sentence.slice(0, -1)), now.text);
    } else {
      assert.equal(now.answer.model_status, 'left_out_policy_named', now.text);
      assert.ok(!now.shown.includes(sentence), now.text);
    }
  });
}

const UNLINKED_LINE = 'A document you uploaded with these policies has a line about this. I did not use it, because it is not linked to any policy and I cannot tell which one it belongs to.';
const r12 = (siblings, clauseTexts) => askPorts({ held: KM, question: MAT, siblings, clauseTexts, reply: unsure });
test('R12 a booklet that prints maternity is not quoted and the answer says so', async () => {
  const now = await r12(R4_SIBLINGS, { doc_booklet: BOOKLET });
  noAmount(now, '9,900');
  holds(now, UNLINKED_LINE);
});
test('R12 no booklet: no such line', async () => {
  without(await r12(['doc_hold-k', 'doc_hold-m'], {}), ['A document you uploaded']);
});
test('R12 the running policy\'s own clause is found: no such line', async () => {
  const now = await r12(R4_SIBLINGS, { doc_booklet: BOOKLET, 'doc_hold-m': mat('M') });
  noAmount(now, '9,900');
  assert.ok(amountIn(now.text, '22,000'), `control: the own clause is shown: ${now.text}`);
  without(now, ['A document you uploaded']);
});

// The pre-existing-disease rows: a family where the mother's diabetes is declared, and each policy that holds a wait holds a different one.
const PED_ENV = { ...ENV, CHAT_PED_CONTEXT_ENABLED: 'true' };
const wait = days => fact('waiting_ped', { days });
const sickFamily = ids => ({
  members: [{ id: 'm-self', relationship: 'self', display_name: 'Ravi Verma' }, { id: 'm-mother', relationship: 'mother', display_name: 'Sunita Verma' }],
  rowsByHolding: Object.fromEntries(ids.map(id => [holdingId(id), ['self', 'mother'].map((relation, index) => ({ id: `row-${id}-${relation}`, holdingId: holdingId(id), memberId: `m-${relation}`, state: 'confirmed', page: 1 + index, insuredSince: null, listedConditions: null }))])),
  declarations: [{ id: 'decl-mother', memberId: 'm-mother', kind: 'pre_existing_disease', label: 'Diabetes Mellitus', declaredToInsurer: true }],
  memoryFacts: { async listCurrent() { return { facts: [] }; } },
});
const sick = held => home(held, { household: sickFamily(Object.keys(held)), env: PED_ENV });
// The wait of an ended policy stands on its own line, and no date of future cover is worked out.
function endedWait(result) {
  assert.doesNotMatch(result.shown, /covered from/i, result.text);
  onlyOn(result, 'K', '1111');
}
for (const question of ['Was diabetes covered in my old policy?', 'Is my mother\'s diabetes covered in my old policy?']) test(`R13 "${question}" gives the ended policy's wait on its line`, async () => {
  const now = await ask(sick({ K: [ended('2025-03-05'), wait(1111)], M: [run] }), question);
  same3(now);
  endedWait(now);
  assert.ok(linesNaming(now, 'M').some(line => NOT_READ.test(line)), now.text);
  holds(now, K_ENDED);
});
test('R13 "Is diabetes covered?" keeps today\'s block, from the running policy\'s wait only', async () => {
  const now = await ask(sick({ K: [ended('2025-03-05'), wait(1111)], M: [run, wait(999)] }), 'Is diabetes covered?');
  same3(now);
  assert.match(now.text, /PED wait 999 days, covered from/, now.text);
  noAmount(now, '1111');
  holds(now, K_LEFT);
});

test('R14 values come first, then each policy\'s own clause by name, and the card holds the same clauses', async () => {
  const clauseTexts = { 'doc_hold-r': 'The sum insured for hospitalisation is restored once in a policy year.', 'doc_hold-m': 'The sum insured for hospitalisation may be raised only at renewal.' };
  const now = await askPorts({ held: GAP_HELD, question: 'What is my sum insured for hospitalisation?', siblings: ['doc_hold-m', 'doc_hold-r'], clauseTexts, reply: unsure });
  onlyOn(now, 'R', '4,00,000');
  assert.ok(linesNaming(now, 'M').some(line => NOT_READ.test(line)), now.text);
  const lines = now.text.split('\n');
  const at = part => lines.findIndex(line => line.includes(part));
  for (const [id, part] of [['R', 'restored once in a policy year'], ['M', 'raised only at renewal']]) {
    assert.ok(at(part) > at('4,00,000'), `"${part}" is not under the values: ${now.text}`);
    assert.ok(lines[at(part)].includes(POLICIES[id].name), `"${part}" does not name ${POLICIES[id].name}: ${now.text}`);
  }
  for (const [id, part] of [['R', 'restored once in a policy year'], ['M', 'raised only at renewal']]) {
    assert.ok(now.answer.card.sources.some(source => source.holdingId === holdingId(id) && source.quote.includes(part)), `"${part}" is not on the card: ${JSON.stringify(now.answer.card.sources)}`);
  }
});
test('R14 an own clause for one policy only: the other policy speaks from its wording', async () => {
  const clauseTexts = { 'doc_hold-r': 'The sum insured for hospitalisation is printed only in my own schedule note.' };
  const wording = id => `The sum insured for hospitalisation is restored once in a policy year under ${POLICIES[id].name} rules.`;
  const now = await askPorts({ held: GAP_HELD, question: 'What is my sum insured for hospitalisation?', siblings: ['doc_hold-m', 'doc_hold-r'], clauseTexts, wording, reply: unsure });
  onlyOn(now, 'R', '4,00,000');
  assert.ok(linesNaming(now, 'R').some(line => line.includes('own schedule note')), now.text);
  assert.ok(linesNaming(now, 'M').some(line => line.includes(`under ${POLICIES.M.name} rules`)), now.text);
  without(now, [`under ${POLICIES.R.name} rules`]);
});

const r15 = extra => askPorts({ held: KM, question: R4_ASK, siblings: ['doc_hold-k', 'doc_hold-m'], clauseTexts: { 'doc_hold-m': mat('M') }, reply: unsure, ...extra });
test('R15 an own clause for one policy, with wording: both policies are quoted', async () => {
  const now = await r15({ wording: mat });
  onlyOn(now, 'K', '11,000');
  onlyOn(now, 'M', '22,000');
});
test('R15 an own clause for one policy, no wording: the other has no line read', async () => {
  const now = await r15({});
  onlyOn(now, 'M', '22,000');
  holds(now, `${POLICIES.K.name}: I have not read a line on this in the documents for this policy yet.`);
});

test('R16 nothing found on a mixed turn: no clarifying question call, and the ended line is there', async () => {
  const ask16 = held => askPorts({ held, question: 'Was robotic surgery covered under my old policy?', env: { CHAT_CLARIFY_ENABLED: 'true' }, reply: (_input, task) => (task === 'chat_clarify' ? CLARIFY : task === 'intent_classify' ? {} : unsure()) });
  const control = await ask16({ K: [run], M: [run] });
  assert.ok(control.inputs.some(item => item.task === 'chat_clarify'), 'control: the clarify call is made for running policies');
  const now = await ask16(KM);
  assert.ok(!now.inputs.some(item => item.task === 'chat_clarify'), 'a clarify call was made');
  holds(now, K_ENDED);
});

test('R17 two ended policies: the held wait is on its own line with no "covered from"', async () => {
  const now = await ask(sick({ K: [ended('2025-03-05'), wait(1111)], S: [ended('2024-11-18')] }), 'Is diabetes covered?');
  same3(now);
  endedWait(now);
  holds(now, K_ENDED);
  holds(now, ENDED(POLICIES.S.name, '18 November 2024'));
});
test('R18 a question naming the ended policy gives its wait with no "covered from"', async () => {
  const now = await ask(sick({ K: [ended('2025-03-05'), wait(1111)], M: [run, wait(999)] }), 'Was diabetes covered under Karvi Shield Plus?');
  same3(now);
  endedWait(now);
  holds(now, K_ENDED);
});
const R19 = base('R19', sick({ K: [ended('2025-03-05'), wait(1111)] }), 'Was diabetes covered under Karvi Shield Plus?');
test('R19 a household with one policy, ended, is unchanged', async () => {
  const row = await pair(R19);
  assert.match(row.was.answer, /covered from/i, `control: ${row.was.answer}`);
  assertBase(row); noLine(row.now);
});

// The specific-disease wait: its lead works out a future end date, which an ended policy cannot have.
const specificWait = fact('waiting_specific', { days: 1400 });
const CATARACT = () => 'Cataract surgery has a specified waiting period.';
const insuredSince = (id, iso) => [{ id: `row-${id}`, holdingId: holdingId(id), memberId: 'm-self', state: 'confirmed', page: 1, insuredSince: iso, listedConditions: null }];
const cataractHome = (held, mode) => home(held, { mode, env: PED_ENV, wording: CATARACT, household: { ...sickFamily([]), declarations: [], rowsByHolding: Object.fromEntries(Object.keys(held).map(id => [holdingId(id), insuredSince(id, id === 'M' ? '2026-06-01' : '2024-01-01')])) } });
const CATARACT_K = 'Is cataract covered under Karvi Shield Plus?';
const WAIT_DATE = /(?:ends on|starts on|covered from) \d/i;
const CATARACT_KM = { K: [ended('2025-03-05'), specificWait], M: [run, specificWait] };
const R20 = Object.fromEntries(['off', 'cite'].map(mode => [mode, base(`R20 ${mode}`, cataractHome({ K: CATARACT_KM.K }, mode), CATARACT_K)]));
for (const mode of ['off', 'cite']) {
  test(`R20 ${mode} the wait of a named ended policy gives no future date`, async () => {
    const now = await ask(cataractHome(CATARACT_KM, mode), CATARACT_K);
    same3(now);
    assert.doesNotMatch(now.shown.replaceAll(K_ENDED, ''), WAIT_DATE, now.text);
    holds(now, K_ENDED);
  });
  test(`R20 ${mode} one policy, ended, is unchanged`, async () => {
    const row = await pair(R20[mode]);
    assert.match(row.was.answer, /ends on 1 Nov 2027/, `control: ${row.was.answer}`);
    assertBase(row); noLine(row.now);
  });
  test(`R20 ${mode} the running policy still gives its date`, async () => {
    const now = await ask(cataractHome(CATARACT_KM, mode), 'Is cataract covered under Morvane Health Plus?');
    same3(now);
    assert.match(now.text, /ends on 1 Apr 2030/, now.text);
  });
}

const F6 = [['false', { ...ENV, CHAT_MULTI_POLICY_ENABLED: 'false' }], ['unset', ENV_UNSET]].flatMap(([flag, env]) => ['off', 'cite']
  .map(mode => base(`F6 flag ${flag} ${mode}`, home(NO_SUM_K, { mode, env }), SUM)));
for (const key of F6) test(`${key}: a missing value with the switch off is unchanged`, async () => {
  const row = await pair(key);
  assertBase(row); noLine(row.now, key);
});

// F9: one row for each condition of the branch that stays, so removing it fails a test.
test('F9 tag edge: a word that only starts with a left-out letter does not name that policy', async () => {
  const now = await askPorts({ ...TWO_TURNS, unnamed: true, question: MAT, wording: mat, reply: input => said('The Policy Amount for maternity is printed in the wording.', [lineIn(input, '22,000')]) });
  assert.equal(now.answer.answer_source, 'model', `${now.answer.model_status}: ${now.text}`);
});
test('F9 tag inside a tag: a left-out name inside a running name is not the left-out policy', async () => {
  const now = await askPorts({ held: { X: [ended('2025-03-05')], M: [run] }, question: MAT, wording: mat, reply: input => said('Morvane Health Plus covers it.', [lineIn(input, '22,000')]) });
  assert.equal(now.answer.answer_source, 'model', `${now.answer.model_status}: ${now.text}`);
  holds(now, LEFT('Morvane Health', '5 March 2025', 'Morvane Health Plus'));
});
const disputed = (factKey, amounts) => amounts.map(amountMinor => fact(factKey, { amountMinor }, { status: 'conflicting', alternatives: [{ amountMinor }] }));
const disputeOf = factKey => ({ conflictsByHolding: { 'hold-m': [{ id: 'c1', factKey, candidateFactIds: ['fact-hold-m-0', 'fact-hold-m-1'] }] } });
test('F9 unread: a disputed premium is not also said to be not read', async () => {
  const held = { K: [run, sumOf('K')], M: [...disputed('premium_total', [1_100_000, 1_300_000]), run] };
  const now = await ask(home(held, disputeOf('premium_total')), 'What is my sum insured and premium?');
  same3(now);
  assert.ok(linesNaming(now, 'M').some(line => /premium/i.test(line)), `control: the dispute is shown: ${now.text}`);
  without(now, ['I have not read the premium for these policies']);
});
test('F9 lined: an other part shown as disputed is not said to be unanswered', async () => {
  const held = { K: [run, sumOf('K')], M: [...disputed('room_rent_limit', [600_000, 700_000]), run] };
  const now = await ask(home(held, { mode: 'cite', ...disputeOf('room_rent_limit') }), 'What is my sum insured and room rent limit?');
  same3(now);
  assert.ok(linesNaming(now, 'M').some(line => /room rent/i.test(line)), `control: the dispute is shown: ${now.text}`);
  without(now, ['I have answered only']);
});

// Pattern rows: which words keep an ended policy, and which name a one-word plan.
const KEEP_WORDS = ['When does my plan end this year?', 'Was maternity covered under my expired policy?', 'my policy has expired', 'When does my policy end?', 'Mera policy kab khatam hoga?', 'expiry of my policy', 'What was the cover last year?',
  'purani policy mein ambulance tha?', 'Was ambulance covered earlier?', 'Which plans do we have?', 'Will my cover end if I claim?'];
const DROP_WORDS = ['Is maternity covered with a 2000 per day room?', 'Is maternity covered at the end of the waiting period?', 'Is maternity covered if my waiting period expires in March?', 'Mere 2000 ke room me maternity covered hai?',
  'Does my policy cover end-stage renal disease?', 'Does my insurance cover end of life care?', 'Does my policy cover end stage kidney failure?', 'Is it covered after my waiting period has expired?', 'Is my 65 year old mother covered?', 'Is my past illness covered?', 'weekend cover', 'Does the waiting period end this year?'];
for (const [messages, expected] of [[KEEP_WORDS, true], [DROP_WORDS, false]]) {
  for (const message of messages) test(`P keep=${expected} "${message}"`, () => assert.equal(keepsEndedPolicies({ message, primaryKeys: ['ambulance_limit'] }), expected));
}
// A year counts by the ended policy's own period, which the export does not take yet: these go through a whole turn.
const YEAR_ROWS = [
  ...['Was it covered in 2025?', 'cover in 2024, was it paid?', 'covered on 05.03.2025?'].map(question => [question, true, ended('2025-03-05')]),
  ...['What was covered in 1999?', 'cover in 2023?', 'cover in 2026?', 'Is ambulance covered up to Rs 2025?', 'Is ambulance covered up to 2025 rupees?', 'Is ambulance covered under code 20255?'].map(question => [question, false, ended('2025-03-05')]),
  ['cover in 2024?', true, endDate('2025-03-05')], ['cover in 2023?', false, endDate('2025-03-05')],
];
for (const [question, kept, end] of YEAR_ROWS) test(`P year keep=${kept} "${question}" ${end.factKey}`, async () => {
  const now = await ask(home({ K: [end, limitOf('K')], M: [run, limitOf('M')] }), question);
  same3(now);
  holds(now, kept ? K_ENDED : K_LEFT);
  without(now, [kept ? NOT_USED : HAS_ENDED]);
});

const CARE_NAMES = new Map([['e', { productName: 'Care', insurerName: 'Care Health' }], ['r', { productName: 'Morvane Health Plus', insurerName: 'Vantrel Assurance' }]]);
const NAMING = ['Is day care covered under my Care policy?', 'my care plan', 'Care policy cover', 'Your Care policy covers it.', 'Is it in Care Health?', 'meri care policy', 'Is it covered under Care?'];
const NOT_NAMING = ['Is day care treatment covered?', 'Is intensive care covered?', 'home care', 'the care at home', 'my health care policy', 'critical care plan', 'day care plan', 'Care given in a day centre'];
for (const [texts, expected] of [[NAMING, ['e']], [NOT_NAMING, []]]) {
  for (const text of texts) test(`P names=${expected.length > 0} "${text}"`, () => assert.deepEqual(holdingsNamedApart({ text, candidates: ['e'], others: ['r'], names: CARE_NAMES }), expected));
}

// KNO353_CAPTURE_BASE=1 rewrites the fixture. It refuses unless the product code is exactly that of the base commit, so a later change cannot become its own base.
if (capturing) {
  execFileSync('git', ['diff', '--exit-code', '--quiet', BASE_COMMIT, '--', 'src'], { cwd: new URL('..', import.meta.url) });
  const captured = {};
  for (const [key, { spec, question }] of baseRows) captured[key] = keptOf(await ask(spec, question));
  writeFileSync(FIXTURE, `${JSON.stringify(captured, null, 1)}\n`);
}
