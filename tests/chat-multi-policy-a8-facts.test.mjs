// #844 T5b: which schedule facts a policy's block may print in a household with two or more policies (F8), what a narrower ask does to them (F9) and that every held policy always
// has its own block (F10). Rows run both ways: a cell that must be printed and one that must not. Synthetic policies, wording and facts only; offline harness, no network.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';

const TELL = 'Other lines in the wording may change this.';
const MENTIONS = 'The wording mentions this, but I cannot read a clear answer from it.';
const NOT_READ = 'I have not read';
const DISAGREE = 'These two do not agree. Check with your insurer.';
const NARROW = what => `Your policy schedule does not print a separate line for ${what}.`;
const INSURERS = ['Star Health', 'Niva Bupa', 'Tata AIG', 'SBI General', 'Bajaj Allianz', 'ICICI Lombard', 'HDFC ERGO', 'Care Health', 'ManipalCigna', 'Aditya Birla', 'Royal Sundaram', 'Reliance General'];
const PLANS = ['Brenlow', 'Castrel', 'Dorvane', 'Elmira', 'Fenwick', 'Garrow', 'Hollis', 'Ingram', 'Jarrow', 'Kestrel', 'Lorton', 'Marlowe'];
const bool = (factKey, value, quote, page = 1) => ({ factKey, value: { value }, page, quote });
const mat = (value, quote, page) => bool('maternity_covered', value, quote ?? `Maternity cover: ${value ? 'Covered' : 'Not covered'}`, page);
const amb = (rupees, quote, page = 1) => ({ factKey: 'ambulance_limit', value: { amountMinor: rupees * 100 }, page, quote: quote ?? `Ambulance: Rs ${rupees.toLocaleString('en-IN')}` });
const wait = (days, quote, page = 1) => ({ factKey: 'waiting_maternity', value: { days }, page, quote: quote ?? `Maternity waiting period: ${days} days` });
const ped = days => ({ factKey: 'waiting_ped', value: { days }, page: 1, quote: `Pre-existing disease waiting period: ${days} days` });
const COVERS = 'Maternity expenses are covered up to Rs 70,000 per delivery.';
const AMBULANCE = 'Ambulance charges are payable up to Rs 7,000 per hospitalisation.';
const NO = /covered: no/i; const YES = /covered: yes/i;
// hold: [wording, facts, own clauses]; want: [policy index or null, text or pattern, must hold]
const ROWS = [
  // F8: the policy's own printed cell for the asked benefit
  { id: 'cell-no', ask: 'Is maternity covered?', hold: [[[COVERS], [mat(false)]], [[COVERS], [mat(true)]]], want: [[0, NO, true], [0, 'page 1', true], [0, YES, false], [1, YES, true], [0, 'Rs 70,000', false], [null, DISAGREE, false]] },
  { id: 'cell-nil', ask: 'Is maternity covered?', hold: [[[COVERS], [mat(false, 'Maternity cover: Nil')]], [[COVERS], [mat(true, 'Maternity benefit: Included')]]], want: [[0, NO, false], [0, 'Rs 70,000', true], [1, YES, true]] },
  { id: 'cell-na', ask: 'Do my policies cover maternity?', hold: [[[COVERS], [mat(false, 'Maternity cover: NA')]], [[], [mat(true, 'Maternity cover: Covered if opted')]]], want: [[0, NO, false], [0, 'Rs 70,000', true], [1, YES, false], [1, NOT_READ, true]] },
  { id: 'cell-unplaced', ask: 'Is maternity covered?', hold: [[[COVERS], [{ factKey: 'maternity_covered', value: { value: false } }]], [[COVERS], [mat(false, 'Maternity expenses: Excluded')]]], want: [[0, NO, false], [0, 'Rs 70,000', true], [1, NO, true]] },
  { id: 'cell-other-column', ask: 'Is maternity covered?', hold: [[[COVERS], [mat(true, 'Maternity cover | Covered | Not covered')]], [[COVERS], [mat(false, 'Maternity Opted: No')]]], want: [[0, YES, false], [0, 'Rs 70,000', true], [1, NO, false], [1, 'Rs 70,000', true]] },
  { id: 'cell-value-elsewhere', ask: 'What is the ambulance limit in my policies?', hold: [[[AMBULANCE], [amb(2000, 'Room rent Rs 2,000 | Ambulance: Nil')]], [[AMBULANCE], [amb(3000)]]], want: [[0, /2,000/, false], [0, 'Rs 7,000', true], [1, /3,000/, true], [1, 'Rs 7,000', false]] },
  { id: 'cell-wrong-sign', ask: 'Is day care treatment covered in my policies?', hold: [[['Day care treatment is covered for all listed procedures.'], [bool('day_care_covered', true, 'Day care treatment: Not covered')]], [[], [bool('day_care_covered', true, 'Day care procedures: Covered')]]], want: [[0, YES, false], [0, 'all listed procedures', true], [1, YES, true]] },
  // F8: the policy's own document says the opposite, or the same
  { id: 'own-opposite', ask: 'Is maternity covered?', hold: [[[COVERS], [mat(true)], ['Maternity expenses are not covered under this policy.']], [[COVERS], [mat(true)]]], want: [[0, YES, true], [0, 'Maternity expenses are not covered under this policy', true], [0, DISAGREE, true], [0, 'page 3', true], [1, DISAGREE, false]] },
  { id: 'own-opposite-no', ask: 'Which of my policies covers maternity?', hold: [[[], [mat(false)], ['Maternity expenses are covered up to Rs 40,000 for each delivery.']], [[COVERS], []]], want: [[0, NO, true], [0, 'Rs 40,000', true], [0, DISAGREE, true], [1, 'Rs 70,000', true], [1, DISAGREE, false]] },
  { id: 'own-other-amount', ask: 'What is the ambulance limit in my policies?', hold: [[[], [amb(2000)], ['Ambulance charges are payable up to Rs 1,000 in a policy year.']], [[AMBULANCE], []]], want: [[0, /2,000/, true], [0, 'Rs 1,000', true], [0, DISAGREE, true], [1, DISAGREE, false]] },
  { id: 'own-same', ask: 'What is the ambulance limit in my policies?', hold: [[[], [amb(2000)], ['Ambulance charges are payable up to Rs 2,000 in a policy year.']], [[AMBULANCE], []]], want: [[0, /2,000/, true], [0, DISAGREE, false]] },
  { id: 'own-we-do-not-pay', ask: 'Which of my policies covers maternity?', hold: [[[], [mat(true)], ['We do not pay for maternity expenses.']], [[COVERS], []]], want: [[0, YES, true], [0, 'We do not pay for maternity expenses', true], [0, DISAGREE, true], [1, DISAGREE, false]] },
  { id: 'own-we-do-not-pay-no', ask: 'Which of my policies covers maternity?', hold: [[[], [mat(false)], ['We do not pay for maternity expenses.']], [[COVERS], []]], want: [[0, NO, true], [null, DISAGREE, false]] },
  { id: 'own-not-excluded', ask: 'Is maternity covered?', hold: [[[], [mat(false)], ['Maternity expenses are not excluded.']], [[], [mat(true)]]], want: [[0, NO, true], [0, DISAGREE, true], [1, DISAGREE, false]] },
  { id: 'case-other-word', ask: "Will the insurer approve my wife's delivery claim under the plan that covers it?", hold: [[['Maternity expenses are excluded under this policy.'], []], [[COVERS], []]], want: [[0, 'Maternity expenses are excluded', true], [1, 'Rs 70,000', true], [null, "This isn't in your documents", false]] },
  { id: 'case-off-topic', ask: 'Will the insurer approve my dengue claim under the plan that covers it?', hold: [[[AMBULANCE], []], [[AMBULANCE], []]], want: [[0, NOT_READ, true], [1, NOT_READ, true], [null, 'Rs 7,000', false]] },
  { id: 'narrow-treatment-word', ask: 'Is a cardiac ambulance covered?', hold: [[[], [amb(2000)]], [[], [amb(3000)]]], want: [[0, NARROW('cardiac ambulance'), true], [1, NARROW('cardiac ambulance'), true]] },
  { id: 'own-same-no', ask: 'Is maternity covered?', hold: [[[], [mat(false)], ['Maternity expenses are not covered under this policy.']], [[], [mat(true)]]], want: [[0, NO, true], [null, DISAGREE, false]] },
  // F9: a narrower ask
  { id: 'narrow-csection', ask: 'Is c-section covered in my policies?', hold: [[[COVERS], [mat(true)]], [['Caesarean delivery is covered up to Rs 25,000 for each event.'], [mat(false)]]], want: [[0, YES, true], [0, NARROW('c-section'), true], [0, 'Rs 70,000', false], [1, NO, true], [1, NARROW('c-section'), true], [1, 'Rs 25,000', true]] },
  { id: 'narrow-normal', ask: 'What is the normal delivery limit in my policies?', hold: [[[], [mat(true)]], [[COVERS], []]], want: [[0, YES, true], [0, NARROW('normal delivery'), true], [1, 'Rs 70,000', false], [1, MENTIONS, true]] },
  { id: 'narrow-air', ask: 'Is air ambulance covered?', hold: [[[], [amb(2000)]], [['Air ambulance is payable up to Rs 1,00,000 in a policy year.'], [amb(3000)]]], want: [[0, /2,000/, true], [0, NARROW('air ambulance'), true], [1, /3,000/, true], [1, NARROW('air ambulance'), true], [1, 'Rs 1,00,000', true]] },
  { id: 'narrow-own-cell', ask: 'Is air ambulance covered?', hold: [[[], [amb(90000, 'Air ambulance: Rs 90,000')]], [[AMBULANCE], []]], want: [[0, /90,000/, true], [0, 'does not print a separate line', false], [1, 'Rs 7,000', false]] },
  { id: 'umbrella-plain', ask: 'Is maternity covered in both policies?', hold: [[[], [mat(true)]], [[], [mat(false)]]], want: [[null, 'does not print a separate line', false], [0, YES, true], [1, NO, true]] },
  { id: 'umbrella-narrow-cell', ask: 'What is the ambulance limit in my policies?', hold: [[[AMBULANCE], [amb(90000, 'Air ambulance: Rs 90,000')]], [[AMBULANCE], [amb(3000)]]], want: [[0, /90,000/, false], [0, 'Rs 7,000', true], [1, /3,000/, true]] },
  // F1 beside F8: another benefit's fact never stands for the asked treatment
  { id: 'knee-ped', ask: 'What is the waiting period for knee replacement in my policies?', hold: [[['Knee replacement is covered after a waiting period of 24 months.'], [ped(1095)]], [['Knee replacement is covered after a waiting period of 36 months.'], []]], want: [[0, '24 months', true], [0, /1095/, false], [1, '36 months', true]] },
  // F10: every held policy has its own block
  { id: 'three-mixed', ask: 'Is maternity covered?', hold: [[[COVERS], []], [[], [mat(false)]], [[], []]], want: [[0, 'Rs 70,000', true], [1, NO, true], [2, NOT_READ, true]] },
  { id: 'three-facts', ask: 'What is the ambulance limit in my policies?', hold: [[[], [amb(2000)]], [[], [amb(3000)]], [[AMBULANCE], []]], want: [[0, /2,000/, true], [1, /3,000/, true], [2, 'Rs 7,000', true]] },
  { id: 'three-unlisted', ask: 'Is bariatric surgery covered in my policies?', hold: [[['Bariatric surgery is covered for a body mass index of 40 or above.'], []], [[AMBULANCE], []], [[COVERS], []]], want: [[0, 'body mass index of 40', true], [1, NOT_READ, true], [2, NOT_READ, true]] },
  { id: 'two-nothing', ask: 'Is bariatric surgery covered in my policies?', hold: [[[AMBULANCE], []], [[COVERS], []]], want: [[0, NOT_READ, true], [1, NOT_READ, true]] },
  { id: 'two-wait', ask: 'What is the maternity waiting period in my policies?', hold: [[[], [wait(270)]], [['Maternity expenses are covered after a waiting period of 24 months.'], []]], want: [[0, /270 days/, true], [1, '24 months', true]] },
];
const MODELS = [{ mode: 'off' }, { mode: 'failure', taskAware: true }, { mode: 'ok', taskAware: true }, { mode: 'cite', taskAware: true }];
export const caseOf = (row, at) => {
  const name = index => ({ insurerName: INSURERS[(at * 2 + index + Math.floor(at / 6)) % 12], productName: PLANS[(at * 2 + index + Math.floor(at / 6)) % 12] });
  const ids = row.hold.map((_, index) => `hold-${'abc'[index]}`);
  const by = make => Object.fromEntries(ids.map((id, index) => [id, make(index)]));
  const pack = index => ({ packVersion: 'e'.repeat(64), product: { productId: `prod_${index}`, ...name(index) }, version: { versionId: `ver_${index}`, termState: 'matched' },
    documents: [{ documentId: `doc_${index}`, sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }],
    chunks: [{ id: `doc_${index}:p1:c0`, documentId: `doc_${index}`, pageNumber: 1, text: row.hold[index][0].join('\n') }] });
  return { names: ids.map((_, index) => name(index)), config: { holdingIds: ids, linkedPacks: Object.fromEntries(ids.map((id, index) => [id, index]).filter(([, index]) => row.hold[index][0].length > 0).map(([id, index]) => [id, pack(index)])),
    factsByHolding: by(index => row.hold[index][1]), confirmedNames: by(name), clauseDocumentByHolding: Object.fromEntries(ids.map((id, index) => [id, index]).filter(([, index]) => (row.hold[index][2] ?? []).length > 0).map(([id, index]) => [id, `doc_${index}`])), ownFacts: [],
    ownClauses: row.hold.flatMap((hold, index) => (hold[2] ?? []).map((text, order) => ({ clauseId: `own-${index}-${order}`, page: 3, text, kind: 'benefit', documentId: `doc_${index}` }))),
    clock: '2026-12-25T10:00:00.000Z', env: { ...PROFILES['prod-2026-12-07'], CHAT_MULTI_POLICY_ENABLED: 'true' } } };
};
test('the rows spread over at least eight insurers, none above a fifth', () => {
  const count = {}; let all = 0;
  ROWS.forEach((row, at) => caseOf(row, at).names.forEach(({ insurerName }) => { count[insurerName] = (count[insurerName] ?? 0) + 1; all += 1; }));
  assert.ok(Object.keys(count).length >= 8 && Math.max(...Object.values(count)) / all <= 0.2, JSON.stringify(count));
});
ROWS.forEach((row, at) => test(`facts ${row.id}: ${row.ask}`, async () => {
  const { names, config } = caseOf(row, at);
  const texts = [];
  for (const model of MODELS) { const { answer, error } = await createOfflineChat({ ...config, ...model }).ask(row.ask); assert.ok(answer, JSON.stringify(error)); texts.push(answer.answer); }
  assert.equal(new Set(texts).size, 1, texts.join('\n---\n'));
  const [text] = texts;
  const blocks = names.map(({ productName }, index) => text.split('\n').map(line => line.replace(/^Depends - check with your insurer\. /, '')).filter(line => [productName, `Policy ${'ABC'[index]}`].some(tag => line.startsWith(`${tag}: `))));
  blocks.forEach((lines, index) => {
    assert.ok(lines.length > 0, `policy ${index} has no block\n${text}`);
    if (lines.some(line => /\(policy wording, page \d+\)$/.test(line))) assert.ok(lines.at(-1).endsWith(TELL), text);
  });
  assert.doesNotMatch(text, /(?:^|: )(?:Yes|No)\b[.,]/m, text);
  for (const [policy, what, wanted] of row.want) {
    const shown = policy === null ? text : blocks[policy].join('\n');
    assert.equal(typeof what === 'string' ? shown.includes(what) : what.test(shown), wanted, `${wanted ? 'must hold' : 'must not hold'} ${policy ?? 'anywhere'}: ${what}\n${text}`);
  }
}));
