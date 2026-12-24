import test from 'node:test';
import assert from 'node:assert/strict';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';

// a8 base fix, one-policy and flag-off turns through the real chat service (offline harness, stub model, no database, no provider call):
// C1: an unconfirmed own-schedule yes/no reading from a Nil / NA / Not applicable / optional / add-on / opted cell is not served at all.
// C4: any negation word in the message gives a Depends lead, never a Yes or No that reads backwards, also when a routed rewrite dropped it.
// C5: a relation word with no listed member cancels the self default (Depends); a member listed on the holding keeps the firm line.
// Synthetic plan, names, members and wording only.

const ENV = { ...PROFILES['prod-2026-12-07'] };
const fact = (factKey, value, quote) => ({ factKey, value, page: 1, quote });
const BASE_FACTS = [fact('sum_insured', { amountMinor: 50000000 }, 'Sum Insured: Rs 5,00,000'), fact('policy_period', { startIso: '2026-04-01', endIso: '2027-03-31' }, 'Policy period: 01-04-2026 to 31-03-2027')];
const pack = {
  packVersion: 'e'.repeat(64), product: { productId: 'prod_bf_a', productName: 'Corvel Secure Plan', insurerName: 'HDFC ERGO' }, version: { versionId: 'ver_bf_a' },
  documents: [{ documentId: 'doc_bf_a', sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }],
  chunks: [{ id: 'doc_bf_a:p1:c0', documentId: 'doc_bf_a', pageNumber: 1, text: 'Ambulance charges are payable up to Rs 2,000 per hospitalisation.\nDomiciliary hospitalisation is covered.' }],
};
const self = { id: 'm-self', relationship: 'self', display_name: 'Aarav Testcase' };
const spouse = { id: 'm-sp', relationship: 'spouse', display_name: 'Riya Testcase' };
const listed = (memberId, index) => ({ id: `hm-${index}`, holdingId: 'hold-a', memberId, state: 'confirmed', page: 2, insuredSince: null, listedConditions: null });
const SPOUSE_LISTED = { members: [self, spouse], rowsByHolding: { 'hold-a': [listed('m-self', 0), listed('m-sp', 1)] } };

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

test('C4: a negated ask gets a Depends lead, never a backwards Yes or No', async () => {
  const covered = [fact('maternity_covered', { value: true }, 'Maternity Benefit: Covered')];
  const notCovered = [fact('maternity_covered', { value: false }, 'Maternity: Not Covered')];
  for (const [question, facts] of [['Kya maternity covered nahi hai?', covered], ['Kya maternity covered nahi hai?', notCovered], ['Does neither policy cover maternity?', notCovered],
    ["Isn't maternity covered?", covered], ['Maternity covered nhi hai kya?', notCovered], ['Is maternity covered or not?', covered]]) {
    const text = await ask(question, facts);
    assert.doesNotMatch(text, FIRM, question);
  }
  assert.match(await ask('Kya maternity covered nahi hai?', covered), /^Depends/);
  assert.match(await ask('Kya maternity covered hai?', notCovered), /^No\./);
});

test('C4: a routed rewrite that drops the negation still gives Depends', async () => {
  const agent = settings => ({
    async generate() {
      if (/canonical_question/.test(String(settings.instructions))) return { output: { status: 'extracted_unverified', intent: 'coverage_question', canonical_question: 'Is maternity covered?', sources: ['memory_fact'] }, totalUsage: { inputTokens: 50, outputTokens: 10 } };
      return { output: { status: 'unknown', headline: 'The documents do not say.', answer: 'The documents do not say.', member: null, evidence: [], factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
    },
  });
  const text = await ask('maternity ka paisa nahi milega kya', [fact('maternity_covered', { value: true }, 'Maternity Benefit: Covered')], { agent });
  assert.doesNotMatch(text, FIRM);
});

test('C5: a relation word with no listed member gives Depends; a listed member keeps the firm line', async () => {
  const notCovered = [fact('maternity_covered', { value: false }, 'Maternity: Not Covered')];
  assert.match(await ask("Is my wife's maternity covered?", notCovered), /^Depends/);
  assert.match(await ask("Is my daughter-in-law's pregnancy covered?", notCovered, { household: SPOUSE_LISTED }), /^Depends/);
  assert.match(await ask('Is day care covered for my parents?', [fact('day_care_covered', { value: false }, 'Day Care Procedures: Not Covered')]), /^Depends/);
  assert.match(await ask("Is my wife's maternity covered?", notCovered, { household: SPOUSE_LISTED }), /^No\./);
  assert.match(await ask('Is maternity covered for my wife?', notCovered, { household: SPOUSE_LISTED }), /^No\./);
  assert.match(await ask('Is maternity covered?', notCovered, { household: SPOUSE_LISTED }), /^No\./);
  // Two relation words that both resolve to listed members keep the firm line (no member record is missing).
  const kids = { members: [self, { id: 'm-son', relationship: 'son', display_name: 'Kian Testcase' }, { id: 'm-dau', relationship: 'daughter', display_name: 'Myra Testcase' }],
    rowsByHolding: { 'hold-a': [listed('m-self', 0), listed('m-son', 1), listed('m-dau', 2)] } };
  assert.match(await ask('Is day care covered for my son and daughter?', [fact('day_care_covered', { value: false }, 'Day Care Procedures: Not Covered')], { household: kids }), /^No\./);
});
