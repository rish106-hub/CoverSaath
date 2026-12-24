// A8 T4 (#844): behind CHAT_MULTI_POLICY_ENABLED a compare of the household's own two insurers is answered, not declined as "other insurer".
// Synthetic policies and offline ports. These rows pin the chat service's decline chain; the shapes themselves are in named-holding.test.mjs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';
import { SCOPE_SENTENCE } from '../src/features/insurance-rules/chat-router.js';

const HOLDINGS = {
  'hold-a': { productName: 'Zentiva Care Shield', insurerName: 'HDFC ERGO', wording: ['Maternity expenses are excluded under this policy.'] },
  'hold-b': { productName: 'Morvane Health Plus', insurerName: 'Star Health', wording: ['Maternity expenses are covered up to Rs 50,000 after a waiting period of 9 months.'] },
};
const suffix = id => id.slice(-1);
const packOf = id => ({
  packVersion: 'e'.repeat(64), product: { productId: `prod_${suffix(id)}`, productName: HOLDINGS[id].productName, insurerName: HOLDINGS[id].insurerName },
  version: { versionId: `ver_${suffix(id)}`, termState: 'matched' },
  documents: [{ documentId: `doc_${suffix(id)}`, sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }],
  chunks: [{ id: `doc_${suffix(id)}:p1:c0`, documentId: `doc_${suffix(id)}`, pageNumber: 1, text: HOLDINGS[id].wording.join('\n') }],
});
const household = (holdingIds, env) => ({
  holdingIds,
  linkedPacks: Object.fromEntries(holdingIds.map(id => [id, packOf(id)])),
  factsByHolding: Object.fromEntries(holdingIds.map(id => [id, []])),
  confirmedNames: Object.fromEntries(holdingIds.map(id => [id, { insurerName: HOLDINGS[id].insurerName, productName: HOLDINGS[id].productName }])),
  clauseDocumentByHolding: Object.fromEntries(holdingIds.map(id => [id, `doc_${suffix(id)}`])),
  ownFacts: [], ownClauses: [], env: { ...PROFILES['prod-2026-12-07'], ...env },
});
const BOTH = ['hold-a', 'hold-b'];
const ON = { CHAT_MULTI_POLICY_ENABLED: 'true' };
const MODELS = { off: { mode: 'off' }, down: { mode: 'failure', taskAware: true }, cite: { mode: 'cite', taskAware: true } };
const ask = async (holdingIds, env, model, question) => (await createOfflineChat({ ...household(holdingIds, env), ...MODELS[model] }).ask(question)).answer.answer;

const LIFTED = [
  'Is my Star Health policy better than my HDFC ERGO policy for maternity?',
  'Compare Star Health and HDFC ERGO maternity cover for me.',
  'Does my Star Health plan have a shorter PED waiting than my HDFC ERGO plan?',
];
const KEPT = [
  'Is Niva Bupa better than my Star Health policy?',
  'Compare my Star Health policy with ICICI Lombard',
  'Which is better Star Health or HDFC ERGO, also should I stop insulin',
  'Should I stop insulin? Compare Star Health and HDFC ERGO.',
  'What is my PAN number? Compare Star Health and HDFC ERGO.',
];

for (const model of Object.keys(MODELS)) {
  test(`flag on, model ${model}: a compare of held insurers is answered; with the flag off it is declined`, async () => {
    for (const question of LIFTED) {
      assert.equal(await ask(BOTH, {}, model, question), SCOPE_SENTENCE, question);
      assert.notEqual(await ask(BOTH, ON, model, question), SCOPE_SENTENCE, question);
    }
  });

  test(`flag on, model ${model}: every other compare reads exactly as with the flag off`, async () => {
    for (const question of [...KEPT, 'Star Health is better, should my mother see a doctor?', 'Compare Star Health and HDFC ERGO, what is my PAN number?', 'Will Star Health approve my claim compared to HDFC ERGO?']) {
      assert.equal(await ask(BOTH, ON, model, question), await ask(BOTH, {}, model, question), question);
    }
    for (const question of KEPT.slice(0, 2)) assert.equal(await ask(BOTH, ON, model, question), SCOPE_SENTENCE, question);
  });
}

test('one held policy: the compare stays declined', async () => {
  for (const question of LIFTED) assert.equal(await ask(['hold-b'], ON, 'off', question), SCOPE_SENTENCE, question);
});
