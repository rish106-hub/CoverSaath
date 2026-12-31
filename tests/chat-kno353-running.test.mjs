// KNO-353 must not change a household whose policies are all running and hold the asked value: the whole turn (answer, card, sources, stored turn, prompts and log
// events) is compared with fixtures/kno353-running.json, recorded on origin/main 37716ad4. Synthetic policies, offline ports, local stubs only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { ENV, POLICIES, ask, askPorts, fact, family, holdingId, home, lineIn, limitOf, run, said, sumOf } from './helpers/kno353.mjs';

const FIXTURE = new URL('./fixtures/kno353-running.json', import.meta.url);
const capturing = process.env.KNO353_CAPTURE_RUNNING === '1';
const env = { ...ENV, CHAT_PED_CONTEXT_ENABLED: 'true', CHAT_ADMISSION_FOCUS_ENABLED: 'true', CHAT_CLARIFY_ENABLED: 'true' };
const wording = id => `Maternity expenses are covered up to Rs ${POLICIES[id].maternity}.\nAmbulance is covered up to Rs ${POLICIES[id].ambulance}.\nThe sum insured is restored once in a policy year.\nCataract surgery has a waiting period of 24 months.\nDay care and home care treatment is covered under plan ${id}.`;
const full = (id, wait) => [run, sumOf(id), limitOf(id), fact('premium_total', { amountMinor: POLICIES[id].sumMinor / 50 }), fact('waiting_ped', { days: wait }), fact('room_rent_limit', { amountMinor: POLICIES[id].sumMinor / 100 })];
// WHY a missing room rent and ambulance limit on one side: that is no gap in scope of KNO-353, and the answer names who holds what.
const some = id => [run, sumOf(id), fact('premium_total', { amountMinor: POLICIES[id].sumMinor / 50 })];
const HOUSEHOLDS = {
  'long names': { held: { M: full('M', 999), N: full('N', 777) }, one: POLICIES.M.name, two: POLICIES.N.name },
  'one-word names': { held: { C: full('C', 999), Z: some('Z') }, one: 'Care', two: 'Life' },
  'three': { held: { C: full('C', 999), N: some('N'), H: full('H', 777) }, one: 'Home', two: POLICIES.N.name },
};
const questions = (one, two) => ['What is my sum insured?', `What is the sum insured of ${one}?`, `${two} ka premium kitna hai?`, 'Is ambulance covered?', `Is ambulance covered under ${one}?`, `Is ambulance covered under ${two}?`, 'Is maternity covered?',
  `Is maternity covered in ${two}?`, 'What is the room rent limit?', `What is the room rent limit in ${one} and ${two}?`, 'Is day care treatment covered?', 'Is home care covered?', 'Do I get cover for life?', 'What is the premium for my health care policies?',
  'What are my waiting periods?', 'Is diabetes covered?', `Is diabetes covered under ${one}?`, 'My mother has diabetes, will the claim be paid?', 'Is cataract covered?', 'What is not covered?', 'The hospital bill is Rs 18 lakh. Is the sum insured restored?',
  'What is my sum insured and is maternity covered?', 'Can I pay my premium in instalments?', `Compare ${one} and ${two} maternity cover`, 'When does my policy end?', 'Was maternity covered under my old policy?', 'Who is the nominee?', 'Is robotic surgery covered?'];
const PLANNING = ['I am planning knee surgery, how much will I pay?', one => `I am planning knee surgery under ${one}, how much will I pay?`];
const PROCEDURE = { planned_date: '2027-02-01', estimated_cost_inr: 700000 };
const rows = new Map();
const add = (key, turn) => { assert.ok(!rows.has(key), key); rows.set(key, turn); };
for (const [name, { held: listed, one, two }] of Object.entries(HOUSEHOLDS)) for (const order of ['listed', 'reversed']) {
  const held = order === 'listed' ? listed : Object.fromEntries(Object.entries(listed).reverse());
  const ids = Object.keys(held);
  for (const mode of ['off', 'cite']) for (const withMember of [false, true]) {
    const spec = () => home(held, { mode, wording, env, ...(withMember ? { household: family(ids) } : {}) });
    const label = `${name} | ${order} | ${mode}${withMember ? ' | member' : ''}`;
    for (const question of questions(one, two)) add(`${label} | ${question}`, () => ask(spec(), question));
    for (const planning of PLANNING) { const question = typeof planning === 'string' ? planning : planning(one); add(`${label} | ${question}`, () => ask(spec(), question, PROCEDURE)); }
  }
  // Every document in one case, with a booklet linked to no policy. The model cites the last line it was given, which is one policy's only.
  const siblings = [...ids.map(id => `doc_${holdingId(id)}`), 'doc_booklet'];
  const own = id => `Maternity expenses are covered up to Rs ${POLICIES[id].maternity}. Ambulance is covered up to Rs ${POLICIES[id].ambulance}.`;
  const cites = (input, task) => { const slot = task === 'chat_answer' ? lineIn(input, POLICIES[ids.at(-1)].maternity) : null; return slot ? said('It is covered up to the printed amount.', [slot]) : {}; };
  for (const [mode, extra] of [['off', { reply: () => ({}) }], ['cite', { reply: cites }], ['cite wording', { reply: cites, wording }]]) for (const texts of ['own', 'booklet']) for (const question of ['Is maternity covered?', `Is maternity covered in ${one}?`, `Is maternity covered in ${two}?`, 'Is ambulance covered?', 'What is my sum insured and is maternity covered?', 'What is not covered?']) {
    const clauseTexts = texts === 'own' ? Object.fromEntries(ids.map(id => [`doc_${holdingId(id)}`, own(id)])) : { doc_booklet: 'Maternity expenses are covered up to Rs 9,900 as this booklet prints.' };
    add(`${name} | ${order} | one case, ${texts}, ${mode} | ${question}`, () => askPorts({ held, question, siblings, clauseTexts, ...extra }));
  }
  for (const cases of [{}, { [siblings[0]]: 'c2' }]) add(`${name} | ${order} | ${cases[siblings[0]] ? 'two cases' : 'one case'}, one search fails`, async () => { try { return await askPorts({ held, question: 'Is maternity covered?', siblings, cases, clauseTexts: {}, failing: [siblings[0]], reply: () => ({}) }); } catch (error) { return { failed: error.message }; } });
}
// Two readings of a sum insured in each policy: the buttons.
const disputed = amounts => [...amounts.map(rupees => fact('sum_insured', { amountMinor: rupees * 100 }, { status: 'conflicting', alternatives: [{ amountMinor: rupees * 100 }] })), run];
const open = id => [{ id: `c-${id}`, factKey: 'sum_insured', candidateFactIds: [`fact-hold-${id}-0`, `fact-hold-${id}-1`] }];
for (const mode of ['off', 'cite']) add(`open conflicts | ${mode}`, () => ask(home({ M: disputed([111000, 222000]), N: disputed([333000, 444000]) }, { mode, env, conflictsByHolding: { 'hold-m': open('m'), 'hold-n': open('n') } }), 'What is my sum insured?'));

// The answer is kept as text so a difference can be read; everything else is kept as a hash. Run times are no part of the behaviour.
const timeless = value => JSON.stringify(value, (key, item) => (/latency|elapsed|duration/i.test(key) ? undefined : item)) ?? 'none';
const kept = (result) => {
  const { answer, events, exchanges, stored, logged, sent, inputs, failed } = result;
  const parts = { answer, events, stored: stored ?? exchanges, logged, prompts: inputs ?? sent };
  return { text: failed ?? answer?.answer ?? null, ...Object.fromEntries(Object.entries(parts).map(([part, value]) => [part, createHash('sha256').update(timeless(value)).digest('hex').slice(0, 16)])) };
};

if (capturing) {
  // Recorded only where the KNO-353 code does not exist, so a later change cannot become its own base.
  assert.ok(!existsSync(new URL('../src/features/insurance-rules/policy-seal.js', import.meta.url)), 'record from origin/main');
  const captured = {};
  for (const [key, turn] of rows) captured[key] = kept(await turn());
  writeFileSync(FIXTURE, `{\n${Object.entries(captured).map(([key, value]) => `${JSON.stringify(key)}: ${JSON.stringify(value)}`).join(',\n')}\n}\n`);
} else {
  const base = JSON.parse(readFileSync(FIXTURE, 'utf8'));
  test('every recorded row is still asked', () => assert.deepEqual([...rows.keys()], Object.keys(base)));
  for (const name of [...Object.keys(HOUSEHOLDS), 'open conflicts']) test(`all policies running, nothing missing, "${name}": the turn is the one of origin/main`, async () => {
    const changed = [];
    for (const [key, turn] of rows) if (key.startsWith(`${name} |`)) {
      const now = kept(await turn());
      const parts = Object.keys(base[key]).filter(part => now[part] !== base[key][part]);
      if (parts.length > 0) changed.push(`${key} | ${parts.join(', ')} | was: ${base[key].text} | now: ${now.text}`);
    }
    assert.deepEqual(changed.slice(0, 10), [], `${changed.length} rows changed`);
  });
}
