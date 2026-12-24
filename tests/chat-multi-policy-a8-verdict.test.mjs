// A8 T5b (#844): behind CHAT_MULTI_POLICY_ENABLED a yes/no question on a boolean topic over two held policies is decided per policy by code.
// Each policy line names its plan and carries its own lead; a firm Yes or No needs that policy's own printed fact (page and quote); the turn
// verdict is shared only when every policy has a result and all agree, else Depends. Synthetic policies, names, wording and offline ports only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';
import { composePerHoldingVerdict } from '../src/backend/services/chat-v1-service.js';

const NAME_A = 'Zentiva Care Shield';
const NAME_B = 'Morvane Health Plus';
const TODAY = '2026-12-24';
const MAT_A_NO = { factKey: 'maternity_covered', value: { value: false }, page: 1, quote: 'Maternity cover: Not covered' };
const MAT_B_YES = { factKey: 'maternity_covered', value: { value: true }, page: 1, quote: 'Maternity cover: Covered' };
const MAT_B_NO = { factKey: 'maternity_covered', value: { value: false }, page: 1, quote: 'Maternity cover: Not covered' };
const WAIT_B = { factKey: 'waiting_maternity', value: { days: 270 }, page: 1, quote: 'Maternity waiting period: 270 days' };
const PERIOD_A = { factKey: 'policy_period', value: { startIso: '2026-04-01', endIso: '2027-03-31' }, page: 1, quote: 'Policy period: 01-04-2026 to 31-03-2027' };
const PERIOD_B = { factKey: 'policy_period', value: { startIso: '2026-07-01', endIso: '2027-06-30' }, page: 1, quote: 'Policy period: 01-07-2026 to 30-06-2027' };
const ROOM_A = { factKey: 'room_rent_text', value: { text: 'Single private room' }, page: 1, quote: 'Room rent: Single private room' };
const WORDING = {
  'hold-a': ['Maternity expenses are excluded under this policy.', 'Ambulance charges are payable up to Rs 2,000 per hospitalisation.'],
  'hold-b': ['Maternity expenses are covered up to Rs 50,000 after a waiting period of 9 months.', 'Ambulance charges are payable up to Rs 5,000 per hospitalisation.'],
};
const DEFAULT_FACTS = { 'hold-a': [MAT_A_NO, PERIOD_A, ROOM_A], 'hold-b': [MAT_B_YES, WAIT_B, PERIOD_B] };
const DEFAULT_NAMES = { 'hold-a': { productName: NAME_A, insurerName: 'HDFC ERGO' }, 'hold-b': { productName: NAME_B, insurerName: 'Star Health' } };
const suffix = id => id.slice(-1);
const packOf = (id, names) => ({
  packVersion: 'e'.repeat(64), product: { productId: `prod_${suffix(id)}`, productName: names[id].productName, insurerName: names[id].insurerName },
  version: { versionId: `ver_${suffix(id)}`, termState: 'matched' },
  documents: [{ documentId: `doc_${suffix(id)}`, sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }],
  chunks: [{ id: `doc_${suffix(id)}:p1:c0`, documentId: `doc_${suffix(id)}`, pageNumber: 1, text: WORDING[id].join('\n') }],
});
const household = ({ holdingIds, env = {}, facts = DEFAULT_FACTS, names = DEFAULT_NAMES, clock = TODAY }) => ({
  holdingIds,
  linkedPacks: Object.fromEntries(holdingIds.map(id => [id, packOf(id, names)])),
  factsByHolding: Object.fromEntries(holdingIds.map(id => [id, facts[id]])),
  confirmedNames: Object.fromEntries(holdingIds.map(id => [id, names[id]])),
  clauseDocumentByHolding: Object.fromEntries(holdingIds.map(id => [id, `doc_${suffix(id)}`])),
  ownFacts: [], ownClauses: [], env: { ...PROFILES['prod-2026-12-07'], ...env }, clock: `${clock}T09:00:00.000Z`,
});
const BOTH = ['hold-a', 'hold-b'];
const ON = { CHAT_MULTI_POLICY_ENABLED: 'true' };
const MODELS = { off: { mode: 'off' }, down: { mode: 'failure', taskAware: true }, cite: { mode: 'cite', taskAware: true } };
const ask = async (options, model, question) => (await createOfflineChat({ ...household(options), ...MODELS[model] }).ask(question)).answer;
const lineOf = (text, tag) => text.split('\n').find(line => line.startsWith(`${tag}: `)) ?? '';
const LEAD = { covered: 'Yes.', not_covered: 'No.', depends: 'Depends - check with your insurer.' };
const UNTAGGED_LEAD = /^(?:Yes\.|No\.|Depends - check with your insurer\.)/;

const VERDICT_ASKS = ['Is maternity covered?', 'Kya maternity covered hai?', 'My wife is pregnant. Is the delivery covered?', 'Is maternity covered under both my policies?'];

for (const model of Object.keys(MODELS)) {
  test(`V1 flag on, model ${model}: each policy gets its own code lead, equal to its one-policy twin, and no untagged lead`, async () => {
    for (const question of VERDICT_ASKS) {
      const both = await ask({ holdingIds: BOTH, env: ON }, model, question);
      const twinA = await ask({ holdingIds: ['hold-a'], env: ON }, model, question);
      const twinB = await ask({ holdingIds: ['hold-b'], env: ON }, model, question);
      assert.equal(twinA.card.verdict, 'not_covered', question);
      assert.equal(twinB.card.verdict, 'depends', question);
      assert.ok(lineOf(both.answer, NAME_A).startsWith(`${NAME_A}: ${LEAD[twinA.card.verdict]} `), `${question}\n${both.answer}`);
      assert.ok(lineOf(both.answer, NAME_B).startsWith(`${NAME_B}: ${LEAD[twinB.card.verdict]} `), `${question}\n${both.answer}`);
      assert.ok(lineOf(both.answer, NAME_B).includes('28 Mar 2027'), both.answer);
      assert.ok(!lineOf(both.answer, NAME_A).includes('270') && !lineOf(both.answer, NAME_A).includes('2027'), both.answer);
      assert.ok(!UNTAGGED_LEAD.test(both.answer), both.answer);
      assert.equal(both.card.verdict, 'depends', question);
      assert.deepEqual([...new Set(both.facts_used.map(fact => fact.holding_id))].sort(), BOTH);
    }
  });
}

test('V2 flag off: the two-policy verdict turn keeps today\'s shape (no tagged code lead)', async () => {
  const both = await ask({ holdingIds: BOTH }, 'off', 'Is maternity covered?');
  assert.ok(!both.answer.includes(`${NAME_A}: No.`), both.answer);
  assert.ok(!both.answer.includes(`${NAME_B}: Depends - check with your insurer.`), both.answer);
});

test('V3 the hold-b wait has ended: hold-b reads Yes, hold-a No, the turn stays Depends (no best-policy pick)', async () => {
  const both = await ask({ holdingIds: BOTH, env: ON, clock: '2027-04-15' }, 'off', 'Is maternity covered?');
  assert.ok(lineOf(both.answer, NAME_A).startsWith(`${NAME_A}: No. `), both.answer);
  assert.ok(lineOf(both.answer, NAME_B).startsWith(`${NAME_B}: Yes. `), both.answer);
  assert.equal(both.card.verdict, 'depends');
});

test('V4 both policies print "not covered": the shared No is the card verdict and each line still names its policy', async () => {
  const facts = { 'hold-a': [MAT_A_NO, PERIOD_A], 'hold-b': [MAT_B_NO, PERIOD_B] };
  const both = await ask({ holdingIds: BOTH, env: ON, facts }, 'off', 'Is maternity covered?');
  assert.equal(both.card.verdict, 'not_covered', both.answer);
  assert.ok(lineOf(both.answer, NAME_A).startsWith(`${NAME_A}: No. `), both.answer);
  assert.ok(lineOf(both.answer, NAME_B).startsWith(`${NAME_B}: No. `), both.answer);
  assert.ok(!UNTAGGED_LEAD.test(both.answer), both.answer);
});

test('V5 a policy with no maternity fact is named as not read; the other keeps its No; the turn is Depends', async () => {
  const facts = { 'hold-a': [MAT_A_NO, PERIOD_A], 'hold-b': [PERIOD_B] };
  const both = await ask({ holdingIds: BOTH, env: ON, facts }, 'off', 'Is maternity covered?');
  assert.ok(lineOf(both.answer, NAME_A).startsWith(`${NAME_A}: No. `), both.answer);
  assert.ok(lineOf(both.answer, NAME_B).includes('not read'), both.answer);
  assert.equal(both.card.verdict, 'depends');
});

test('V6 the same plan name on both holdings: each line carries its neutral letter, so the two never merge', async () => {
  const names = { 'hold-a': { productName: NAME_A, insurerName: 'HDFC ERGO' }, 'hold-b': { productName: NAME_A, insurerName: 'HDFC ERGO' } };
  const both = await ask({ holdingIds: BOTH, env: ON, names }, 'off', 'Is maternity covered?');
  assert.ok(both.answer.includes(`${NAME_A} (Policy A): No. `), both.answer);
  assert.ok(both.answer.includes(`${NAME_A} (Policy B): Depends - check with your insurer. `), both.answer);
});

test('V7 a negated ask and a two-in-one ask get no per-policy code lead', async () => {
  for (const question of ['Is maternity not covered in my plans?', 'Is maternity covered and what is my room rent?']) {
    const both = await ask({ holdingIds: BOTH, env: ON }, 'off', question);
    assert.ok(!both.answer.includes(`${NAME_A}: No. `) && !both.answer.includes(`${NAME_B}: Depends - check`), `${question}\n${both.answer}`);
  }
});

// Pure composer rows.
const TAGS = new Map([['hold-a', NAME_A], ['hold-b', NAME_B]]);
const MATERNITY = [{ keys: ['waiting_maternity', 'maternity_covered'] }];
let seq = 0;
const row = (holdingId, base, extra = {}) => ({ factKey: base.factKey, value: base.value, status: 'extracted_unverified', sourceTier: 'own_pdf', holdingId, sourceIds: [`f${seq += 1}`], ...extra, _place: base.page ? { page: base.page, quote: base.quote } : null });
const compose = (facts, extra = {}) => composePerHoldingVerdict({ holdingTags: TAGS, question: 'Is maternity covered?', topicGroups: MATERNITY, facts, places: new Map(facts.filter(fact => fact._place).map(fact => [fact.sourceIds[0], fact._place])), today: TODAY, ...extra });

test('V8 a maternity fact with no holding never backs a firm per-policy No', () => {
  const result = compose([row(null, MAT_A_NO)]);
  assert.equal(result.ruleResult.verdict, 'depends');
  assert.ok(result.text.split('\n').every(line => line.includes('Depends - check with your insurer.')), result.text);
  assert.deepEqual(result.firmInputs, []);
});

test('V9 a policy period with no holding never builds a policy\'s wait end date', () => {
  const result = compose([row('hold-a', MAT_A_NO), row('hold-b', MAT_B_YES), row('hold-b', WAIT_B), row(null, PERIOD_A)]);
  assert.ok(!lineOf(result.text, NAME_B).includes('2027'), result.text);
});

test('V10 an open conflict on one policy leaves the other policy\'s No; the conflicted one is not settled', () => {
  const facts = [row('hold-a', MAT_A_NO), row('hold-a', PERIOD_A), row('hold-b', MAT_B_YES), row('hold-b', PERIOD_B)];
  const result = compose(facts, { conflicts: [{ holdingId: 'hold-b', factKey: 'maternity_covered' }] });
  assert.ok(lineOf(result.text, NAME_A).startsWith(`${NAME_A}: No. `), result.text);
  assert.ok(lineOf(result.text, NAME_B).includes('could not settle'), result.text);
  assert.equal(result.ruleResult.verdict, 'depends');
});

test('V11 two different maternity readings inside one policy: that policy is not settled, the other keeps its line', () => {
  const facts = [row('hold-a', MAT_A_NO), row('hold-b', MAT_B_YES), row('hold-b', MAT_B_NO)];
  const result = compose(facts);
  assert.ok(lineOf(result.text, NAME_A).startsWith(`${NAME_A}: No. `), result.text);
  assert.ok(lineOf(result.text, NAME_B).includes('could not settle'), result.text);
  assert.equal(result.ruleResult.verdict, 'depends');
});

test('V12 a member-scoped ask: only the policy that lists the member may be firm', () => {
  const facts = [row('hold-a', MAT_A_NO), row('hold-b', MAT_B_NO)];
  const result = compose(facts, { memberHoldingIds: new Set(['hold-a']) });
  assert.ok(lineOf(result.text, NAME_A).startsWith(`${NAME_A}: No. `), result.text);
  assert.ok(lineOf(result.text, NAME_B).startsWith(`${NAME_B}: Depends - check with your insurer. `), result.text);
  assert.equal(result.ruleResult.verdict, 'depends');
});

test('V13 a confirmed reading with no printed page is never a firm per-policy line', () => {
  const facts = [row('hold-a', { ...MAT_A_NO, page: undefined }, { status: 'user_confirmed' }), row('hold-b', MAT_B_NO)];
  const result = compose(facts);
  assert.ok(lineOf(result.text, NAME_A).startsWith(`${NAME_A}: Depends - check with your insurer. `), result.text);
  assert.ok(lineOf(result.text, NAME_B).startsWith(`${NAME_B}: No. `), result.text);
  assert.equal(result.ruleResult.verdict, 'depends');
  assert.deepEqual(result.firmInputs.map(input => input.holdingId), ['hold-b']);
});

test('V14 non-boolean topics, two topics, one holding or no result anywhere: the composer steps aside (null)', () => {
  const facts = [row('hold-a', MAT_A_NO), row('hold-b', MAT_B_NO)];
  assert.equal(compose(facts, { topicGroups: [{ keys: ['waiting_specific'] }] }), null);
  assert.equal(compose(facts, { topicGroups: [...MATERNITY, { keys: ['room_rent_text'] }] }), null);
  assert.equal(compose(facts, { holdingTags: new Map([['hold-a', NAME_A]]) }), null);
  assert.equal(compose([]), null);
});

test('V15 the per-holding rule result is a fact_verdict rule that carries every policy\'s inputs and values', () => {
  const result = compose([row('hold-a', MAT_A_NO), row('hold-b', MAT_B_YES), row('hold-b', WAIT_B), row('hold-b', PERIOD_B)]);
  assert.ok(result.ruleResult.ruleResultId.startsWith('fact_verdict:per_holding:'));
  assert.equal(result.ruleResult.inputs.length, 3); // hold-a: maternity; hold-b: maternity and its wait (a wait not yet ended reads no start date input)
  assert.ok(result.ruleResult.values.some(value => value.kind === 'date' && value.iso === '2027-03-28'));
  assert.ok(result.dependsText.split('\n').every(line => line.includes('Depends - check with your insurer.')));
});
