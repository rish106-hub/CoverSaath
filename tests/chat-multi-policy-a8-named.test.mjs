// A8 T3 (#844): behind CHAT_MULTI_POLICY_ENABLED a question naming one of two held policies is answered from that policy only.
// Synthetic policies and offline ports. The "twin" is the same question from a household that holds only the named policy.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';
import { nameFirmLines, narrowContext } from '../src/backend/services/chat-v1-service.js';

const HOLDINGS = {
  'hold-a': { productName: 'Zentiva Care Shield', insurerName: 'HDFC ERGO', facts: [
    { factKey: 'copay_percent', value: { bp: 2000 }, page: 1, quote: 'Co-payment: 20%' }, { factKey: 'room_rent_text', value: { text: 'Single private room' }, page: 1, quote: 'Room rent: Single private room' }],
    wording: ['Maternity expenses are excluded under this policy.', 'Ambulance charges are payable up to Rs 2,000 per hospitalisation.', 'Bariatric surgery is excluded.'] },
  'hold-b': { productName: 'Morvane Health Plus', insurerName: 'Star Health', facts: [
    { factKey: 'room_rent_text', value: { text: 'No capping on room rent' }, page: 1, quote: 'Room rent: No capping on room rent' }],
    wording: ['Maternity expenses are covered up to Rs 50,000 after a waiting period of 9 months.', 'Ambulance charges are payable up to Rs 5,000 per hospitalisation.', 'Bariatric surgery is covered for a body mass index of 40 or above.'] },
};
const suffix = id => id.slice(-1);
const packOf = id => ({
  packVersion: 'e'.repeat(64), product: { productId: `prod_${suffix(id)}`, productName: HOLDINGS[id].productName, insurerName: HOLDINGS[id].insurerName },
  version: { versionId: `ver_${suffix(id)}`, termState: 'matched' },
  documents: [{ documentId: `doc_${suffix(id)}`, sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }],
  chunks: [{ id: `doc_${suffix(id)}:p1:c0`, documentId: `doc_${suffix(id)}`, pageNumber: 1, text: HOLDINGS[id].wording.join('\n') }],
});
const household = (holdingIds, env = {}) => ({
  holdingIds,
  linkedPacks: Object.fromEntries(holdingIds.map(id => [id, packOf(id)])),
  factsByHolding: Object.fromEntries(holdingIds.map(id => [id, HOLDINGS[id].facts])),
  confirmedNames: Object.fromEntries(holdingIds.map(id => [id, { insurerName: HOLDINGS[id].insurerName, productName: HOLDINGS[id].productName }])),
  clauseDocumentByHolding: Object.fromEntries(holdingIds.map(id => [id, `doc_${suffix(id)}`])),
  ownFacts: [], ownClauses: [], env: { ...PROFILES['prod-2026-12-07'], ...env },
});
const BOTH = ['hold-a', 'hold-b'];
const ON = { CHAT_MULTI_POLICY_ENABLED: 'true' };

const NAMED = [
  ['Is maternity covered in my Morvane Health Plus policy?', 'hold-b'],
  ['Is maternity covered under my HDFC ERGO policy?', 'hold-a'],
  ['What is the ambulance limit in my HDFC ERGO plan?', 'hold-a'],
  ['Does my Star Health policy cover bariatric surgery?', 'hold-b'],
  ['Star Health policy me co-pay hai kya?', 'hold-b'],
];
const MODELS = { off: { mode: 'off' }, down: { mode: 'failure', taskAware: true }, cite: { mode: 'cite', taskAware: true } };
const ask = async (holdingIds, env, model, question) => (await createOfflineChat({ ...household(holdingIds, env), ...MODELS[model] }).ask(question)).answer;

// The quotes-only form: the named policy's own printed lines under its own name. The not-found text of a one-policy household stays as it is there.
const OTHER_FIGURES = { 'hold-a': ['5,000', '50,000', 'No capping'], 'hold-b': ['2,000', '20%', 'Single private room'] };
for (const model of Object.keys(MODELS)) {
  test(`flag on, model ${model}: a named-policy question is answered from that policy only, under its own name, with no Yes or No line`, async () => {
    for (const [question, holdingId] of NAMED) {
      const both = await ask(BOTH, ON, model, question);
      const { productName } = HOLDINGS[holdingId];
      const lines = both.answer.split('\n').filter(line => line.startsWith(`${productName}: `));
      const opens = ['Maternity', 'Ambulance', 'Bariatric'].find(word => question.toLowerCase().includes(word.toLowerCase()));
      const quote = opens ? HOLDINGS[holdingId].wording.find(line => line.startsWith(opens)) : null;
      assert.notEqual(quote, undefined, question);
      assert.deepEqual(lines, quote === null ? [`${productName}: I have not read a line on this in the insurer's wording for this policy yet.`]
        : [`${productName}: "${quote}" (policy wording, page 1)`, `${productName}: Other lines in the wording may change this.`], question);
      assert.doesNotMatch(both.answer, /(?:^|: )(?:Yes|No)\b/m);
      // Only the named policy's facts and lines are used.
      const other = holdingId === 'hold-a' ? 'hold-b' : 'hold-a';
      assert.ok(!both.answer.includes(HOLDINGS[other].productName), both.answer);
      for (const figure of OTHER_FIGURES[holdingId]) assert.ok(!both.answer.includes(figure), `${question}: ${both.answer}`);
      for (const source of [...(both.sources ?? []), ...(both.facts_used ?? [])]) assert.ok([holdingId, null, undefined].includes(source.holding_id), `${question}: ${source.holding_id}`);
    }
  });
}

test('flag on: the schedule line of one named policy carries its name and is no firm answer; a one-policy household keeps its firm text', async () => {
  const question = 'Is maternity covered under my HDFC ERGO policy?';
  const facts = HOLDINGS['hold-a'].facts;
  HOLDINGS['hold-a'].facts = [...facts, { factKey: 'maternity_covered', value: { value: false }, page: 1, quote: 'Maternity cover: Not covered' }];
  try {
    for (const model of Object.keys(MODELS)) {
      const both = await ask(BOTH, ON, model, question);
      assert.ok(both.answer.includes('Zentiva Care Shield: Maternity covered: no (from your policy schedule, page 1).'), both.answer);
      assert.doesNotMatch(both.answer, /(?:^|: )(?:Yes|No)\b/m);
      assert.equal(both.card.answer, both.answer);
      assert.match((await ask(['hold-a'], ON, model, question)).answer, /^No\. /);
    }
  } finally { HOLDINGS['hold-a'].facts = facts; }
  assert.equal(nameFirmLines('- No: 30 days.\nNo limit is printed.\nNorth.', 'X'), '- X: No: 30 days.\nNo limit is printed.\nNorth.');
});

test('flag off or set to anything but "true": the other policy is still read', async () => {
  const [question] = NAMED[4];
  const off = await ask(BOTH, {}, 'off', question);
  assert.equal((await ask(BOTH, { CHAT_MULTI_POLICY_ENABLED: '1' }, 'off', question)).answer, off.answer);
  assert.notEqual(off.answer, (await ask(BOTH, ON, 'off', question)).answer);
});

test('flag on: a question naming both policies or no policy keeps both', async () => {
  const names = [HOLDINGS['hold-a'].productName, HOLDINGS['hold-b'].productName];
  const quotesOf = answer => answer.match(/"[^"\n]*"/g) ?? [];
  // The case is stated per question: with the flag off only the plain question prints the wording; with the flag on every one must.
  for (const [question, flagOffQuotes] of [
    ['Compare ambulance cover across my policies.', false],
    ['What is the ambulance limit?', true],
    ['Not my Star Health policy, what is the ambulance limit?', false],
  ]) {
    const on = (await ask(BOTH, ON, 'off', question)).answer;
    const off = (await ask(BOTH, {}, 'off', question)).answer;
    assert.equal(quotesOf(off).length > 0, flagOffQuotes, `${question}: ${off}`);
    // With the flag on each quote is tagged with its policy, so the text differs while the quoted wording must not.
    if (flagOffQuotes) assert.deepEqual(new Set(quotesOf(on)), new Set(quotesOf(off)), question);
    // Exactly each policy's own ambulance line, once, under its own name, then the fixed closing sentence, and no figure of the other policy on it.
    for (const [name, own, other] of [[names[0], HOLDINGS['hold-a'].wording[1], '5,000'], [names[1], HOLDINGS['hold-b'].wording[1], '2,000']]) {
      const lines = on.split('\n').filter(line => line.startsWith(`${name}: `));
      assert.equal(lines.length, 2, `${question}: ${on}`);
      assert.equal(lines[1], `${name}: Other lines in the wording may change this.`);
      assert.deepEqual(quotesOf(lines[0]), [`"${own}"`], `${question}: ${on}`);
      assert.ok(!lines[0].includes(other), lines[0]);
    }
    assert.equal(quotesOf(on).length, 2, `${question}: ${on}`);
    for (const line of on.split('\n').filter(text => text.includes('"'))) assert.ok(names.some(name => line.split('"')[0].includes(name)), `${question}: ${line}`);
    for (const name of names) assert.ok(on.includes(name), `${question}: ${name}`);
  }
});

test('narrowing keeps only the named policy and household-wide items', () => {
  const item = holdingId => ({ holdingId });
  const context = { holdingIds: BOTH, facts: [item('hold-a'), item('hold-b'), item(null)], conflicts: [item('hold-a'), item('hold-b')], documents: [item('hold-b'), {}], places: new Map(), awaiting: true, mayReadFacts: true };
  const narrowed = narrowContext(context, 'hold-b', []);
  assert.deepEqual(narrowed.holdingIds, ['hold-b']);
  assert.deepEqual(narrowed.facts, [item('hold-b'), item(null)]);
  assert.deepEqual(narrowed.conflicts, [item('hold-b')]);
  assert.deepEqual(narrowed.documents, [item('hold-b'), {}]);
  assert.equal(narrowed.places, context.places);
});

test('awaiting confirmation follows the named policy, not the other one', () => {
  const context = { holdingIds: BOTH, facts: [], conflicts: [], documents: [], awaiting: true, mayReadFacts: true };
  assert.equal(narrowContext(context, 'hold-b', [{ id: 'hold-a' }]).awaiting, false);
  assert.equal(narrowContext(context, 'hold-b', [{ id: 'hold-b' }]).awaiting, true);
});
