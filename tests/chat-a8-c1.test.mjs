import test from 'node:test';
import assert from 'node:assert/strict';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';

// a8 base fix C1 (PR-A), one-policy and flag-off turns through the real chat service (offline harness, stub model, no database, no provider call):
// C1: an unconfirmed own-schedule yes/no cover reading whose cell is not "<label>: <one closed value>" keeps no value: no Yes, No or yes/no line.
// Synthetic plan, names, members and wording only.

const ENV = { ...PROFILES['prod-2026-12-07'] };
const fact = (factKey, value, quote) => ({ factKey, value, page: 1, quote });
const BASE_FACTS = [fact('sum_insured', { amountMinor: 50000000 }, 'Sum Insured: Rs 5,00,000'), fact('policy_period', { startIso: '2026-04-01', endIso: '2027-03-31' }, 'Policy period: 01-04-2026 to 31-03-2027')];
const pack = {
  packVersion: 'e'.repeat(64), product: { productId: 'prod_bf_a', productName: 'Corvel Secure Plan', insurerName: 'HDFC ERGO' }, version: { versionId: 'ver_bf_a' },
  documents: [{ documentId: 'doc_bf_a', sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }],
  chunks: [{ id: 'doc_bf_a:p1:c0', documentId: 'doc_bf_a', pageNumber: 1, text: 'Ambulance charges are payable up to Rs 2,000 per hospitalisation.\nDomiciliary hospitalisation is covered.' }],
};

const ask = async (question, facts, { household = null, agent = null, mode = 'off' } = {}) => {
  const chat = createOfflineChat({
    holdingIds: ['hold-a'], linkedPacks: { 'hold-a': pack }, factsByHolding: { 'hold-a': [...BASE_FACTS, ...facts] }, confirmedNames: { 'hold-a': { insurerName: 'HDFC ERGO', productName: 'Corvel Secure Plan' } },
    clauseDocumentByHolding: { 'hold-a': 'doc_bf_a' }, ownFacts: [], ownClauses: [], env: ENV, ...(household ? { household } : {}), ...(agent ? { agent, taskAware: true } : { mode }),
  });
  const result = await chat.ask(question);
  return String(result.answer?.answer ?? '');
};
const FIRM = /^(?:Yes|No)\./;

test('C1: a Nil, NA, Not applicable or not-opted yes/no cell gives no Yes, No or value line', async () => {
  for (const [question, facts] of [
    ['Is maternity covered?', [fact('maternity_covered', { value: false }, 'Maternity cover: Nil waiting period')]],
    ['Is maternity covered?', [fact('maternity_covered', { value: true }, 'Maternity Benefit: Covered as an optional add-on, not opted')]],
    ['Is day care covered?', [fact('day_care_covered', { value: true }, 'Day Care Procedures: NA')]],
    ['Is day care covered?', [fact('day_care_covered', { value: false }, 'Day care treatment: Nil')]],
    ['What does my policy say about maternity?', [fact('maternity_covered', { value: false }, 'Maternity cover: Nil waiting period')]],
  ]) {
    const text = await ask(question, facts);
    assert.doesNotMatch(text, FIRM, `${question} ${facts[0].quote}`);
    assert.doesNotMatch(text, /covered: (?:yes|no)\b|lists [\w -]+ as (?:not )?covered/i, `${question} ${facts[0].quote}`);
  }
  // The pinned output: a verdict ask gets Depends and a not-confirmed line, never "could not find".
  const lone = await ask('Is maternity covered?', [fact('maternity_covered', { value: false }, 'Maternity cover: Nil waiting period')]);
  assert.match(lone, /^Depends/);
  assert.match(lone, /does not clearly say whether it covers maternity/);
  assert.doesNotMatch(lone, /could not find/);
  assert.match(await ask('What does my policy say about maternity?', [fact('maternity_covered', { value: false }, 'Maternity cover: Nil waiting period')]), /Maternity covered: not clear on the schedule/);
});

test('C1 must-still-read: clean cells keep the firm verdict and a Nil co-payment keeps its value', async () => {
  assert.match(await ask('Is maternity covered?', [fact('maternity_covered', { value: true }, 'Maternity Benefit: Covered')]), /^Yes\./);
  assert.match(await ask('Is maternity covered?', [fact('maternity_covered', { value: false }, 'Maternity: Not Covered')]), /^No\./);
  assert.match(await ask('Is day care covered?', [fact('day_care_covered', { value: false }, 'Day Care Procedures: No')]), /^No\./);
  assert.match(await ask('Is maternity covered?', [fact('maternity_covered', { value: true }, 'Maternity: Covered'), fact('copay_percent', { bp: 0 }, 'Co-payment: Nil')]), /^Yes\./);
  assert.match(await ask('Is day care covered?', [fact('day_care_covered', { value: true }, 'Day Care: Yes')]), /^Yes\./);
  assert.match(await ask('Is mental illness covered?', [fact('mental_health_covered', { value: false }, 'Mental illness: Not Covered')]), /^No\./);
  assert.match(await ask('Is maternity covered?', [fact('maternity_covered', { value: false }, 'Maternity: Excluded.')]), /^No\./);
  // C1 round 2: a tail, a "|" column or two values is unclear: no Yes or No.
  for (const quote of ['Day care: Covered | Maternity: NA', 'Day care: Covered up to Rs 20,000', 'Day care: Yes / No']) {
    assert.doesNotMatch(await ask('Is day care covered?', [fact('day_care_covered', { value: true }, quote)]), /^(?:Yes|No)\./, quote);
  }
});
