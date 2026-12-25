// a8 PR-B through the real offline chat (no network, no database, model off).
// C4: a negated ask anywhere in the message gets a Depends lead, never a backwards Yes or No; a question INVERT already takes out of the verdict
// shape keeps no lead. C5: a person who is not one member listed on the policy loses the self default: no Yes, and a No only from a policy-wide
// printed exclusion. B2/R3 (clause-verdict-excl9.test.mjs:154-169 and :298-318): an exception word in a story stays undecided; an age or relation
// sentence keeps the printed No. Synthetic plan, names, members and wording only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';

const ENV = { ...PROFILES['prod-2026-12-07'] };
const fact = (factKey, value, quote) => ({ factKey, value, page: 1, quote });
const BASE_FACTS = [fact('sum_insured', { amountMinor: 50000000 }, 'Sum Insured: Rs 5,00,000'), fact('policy_period', { startIso: '2026-04-01', endIso: '2027-03-31' }, 'Policy period: 01-04-2026 to 31-03-2027')];
const EXCL08 = 'Cosmetic or plastic Surgery: Code \u2013 Excl08: Expenses for cosmetic or plastic surgery or any treatment to change appearance unless for reconstruction following an Accident, Burn(s) or Cancer or as part of Medically Necessary Treatment to remove a direct and immediate health risk to the insured.';
const EXCL09 = 'Hazardous or Adventure Sports: Code \u2013 Excl09: Expenses related to any treatment necessitated due to participation as a professional in Hazardous or Adventure sports, including but not limited to, para-jumping, rock climbing, mountaineering, rafting, motor racing, horse racing or scuba diving, hand gliding, sky diving, deep-sea diving.';
const EXCL17 = 'Sterility and Infertility: Code \u2013 Excl17: Expenses related to sterility and infertility, including any type of contraception, sterilization and assisted reproduction services such as IVF.';
const pack = lines => ({
  packVersion: 'e'.repeat(64), product: { productId: 'prod_pb_a', productName: 'Corvel Secure Plan', insurerName: 'HDFC ERGO' }, version: { versionId: 'ver_pb_a' },
  documents: [{ documentId: 'doc_pb_a', sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }],
  chunks: [{ id: 'doc_pb_a:p1:c0', documentId: 'doc_pb_a', pageNumber: 1, text: lines.join('\n') }],
});
const PLAIN = ['Ambulance charges are payable up to Rs 2,000 per hospitalisation.', 'Domiciliary hospitalisation is covered.'];
const WORDING = [...PLAIN, EXCL08, EXCL09, EXCL17];
const member = (id, relationship, display_name) => ({ id, relationship, display_name });
const row = (memberId, index) => ({ id: `hm-${index}`, holdingId: 'hold-a', memberId, state: 'confirmed', page: 2, insuredSince: null, listedConditions: null });
const SELF = member('m-self', 'self', 'Aarav Testcase');
const SELF_ONLY = { members: [SELF], rowsByHolding: { 'hold-a': [row('m-self', 0)] } };
const SPOUSE_LISTED = { members: [SELF, member('m-sp', 'spouse', 'Riya Testcase')], rowsByHolding: { 'hold-a': [row('m-self', 0), row('m-sp', 1)] } };
const KIDS = [SELF, member('m-son', 'son', 'Kian Testcase'), member('m-dau', 'daughter', 'Myra Testcase')];
const KIDS_LISTED = { members: KIDS, rowsByHolding: { 'hold-a': [row('m-self', 0), row('m-son', 1), row('m-dau', 2)] } };
const KIDS_ONE_UNLISTED = { members: KIDS, rowsByHolding: { 'hold-a': [row('m-self', 0), row('m-son', 1)] } };

const ask = async (question, { facts = [], wording = PLAIN, household = null, agent = null } = {}) => {
  const chat = createOfflineChat({
    holdingIds: ['hold-a'], linkedPacks: { 'hold-a': pack(wording) }, factsByHolding: { 'hold-a': [...BASE_FACTS, ...facts] }, confirmedNames: { 'hold-a': { insurerName: 'HDFC ERGO', productName: 'Corvel Secure Plan' } },
    clauseDocumentByHolding: { 'hold-a': 'doc_pb_a' }, ownFacts: [], ownClauses: [], env: ENV, ...(agent ? { agent, taskAware: true } : { mode: 'off' }), ...(household ? { household } : {}),
  });
  return String((await chat.ask(question)).answer?.answer ?? '');
};
const FIRM = /^(?:Yes|No)\./;
const COVERED = [fact('maternity_covered', { value: true }, 'Maternity Benefit: Covered')];
const NOT_COVERED = [fact('maternity_covered', { value: false }, 'Maternity: Not Covered')];
const DAY_CARE_NO = [fact('day_care_covered', { value: false }, 'Day Care Treatment: Not Covered')];

test('C4: a negation in the first sentence, the middle, the end or in Hinglish gives Depends, never a backwards Yes or No', async () => {
  for (const [question, facts] of [['Not asking about delivery. Is maternity covered?', COVERED], ['Is maternity, not just delivery, covered?', NOT_COVERED],
    ['Kya maternity covered nahi hai?', COVERED], ['Kya maternity covered nahi hai?', NOT_COVERED], ['Maternity covered nhi hai kya?', NOT_COVERED], ['Day care covered nahi hai kya?', [fact('day_care_covered', { value: true }, 'Day Care Treatment: Covered')]],
    ['Does neither policy cover maternity?', NOT_COVERED], ['Is maternity covered or not?', COVERED]]) {
    assert.match(await ask(question, { facts }), /^Depends/, question);
  }
  // The ask is not the last sentence here, so there is no verdict lead on either tree; never a firm one.
  assert.doesNotMatch(await ask('Is maternity covered? Not sure about delivery.', { facts: NOT_COVERED }), FIRM);
  // A printed-clause verdict is cancelled the same way (a policy-wide No included).
  for (const question of ['Is IVF covered or not?', 'Is amateur rock climbing covered, or not?']) assert.match(await ask(question, { wording: WORDING }), /^Depends/, question);
  // "Not sure if" is a negation in the closed list: cautious Depends (no code list exempts it).
  assert.doesNotMatch(await ask('Not sure if cosmetic surgery is covered, is it?', { wording: WORDING }), FIRM);
});

test('C4 keep: no negation keeps the firm lead; INVERT asks keep no lead, as on base', async () => {
  assert.match(await ask('Kya maternity covered hai?', { facts: NOT_COVERED }), /^No\./);
  assert.match(await ask('Is maternity covered?', { facts: COVERED }), /^Yes\./);
  assert.match(await ask('Is cosmetic surgery covered?', { wording: WORDING }), /^No\./);
  assert.match(await ask('Is amateur rock climbing covered?', { wording: WORDING }), /^Yes\./);
  for (const question of ['Is maternity not covered?', 'Maternity cover nahi milega kya?']) assert.doesNotMatch(await ask(question, { facts: COVERED }), /^(?:Yes|No|Depends)\b/, question);
  for (const question of ['Is cosmetic surgery not covered?', 'Kya cosmetic surgery cover nahi hai?']) assert.doesNotMatch(await ask(question, { wording: WORDING }), /^(?:Yes|No|Depends)\b/, question);
});

test('C5 policy-wide: a printed wording exclusion keeps its No for an unlisted wife or father', async () => {
  assert.match(await ask('My father is 60 years old. Is cosmetic surgery covered?', { wording: WORDING }), /^No\./);
  assert.match(await ask('My father is 60 years old. Is IVF covered?', { wording: WORDING }), /^No\./);
  assert.match(await ask('My wife is 30 years old. Is IVF covered?', { wording: WORDING, household: SELF_ONLY }), /^No\./);
});

test('C5 member-dependent: a schedule fact No, or any Yes, for a person not listed gives Depends', async () => {
  assert.match(await ask("Is my wife's maternity covered?", { facts: NOT_COVERED }), /^Depends/);
  assert.match(await ask("Is my wife's maternity covered?", { facts: NOT_COVERED, household: SELF_ONLY }), /^Depends/);
  assert.match(await ask('Kya papa ka day care covered hai?', { facts: DAY_CARE_NO }), /^Depends/);
  assert.match(await ask('Is day care covered for my parents?', { facts: DAY_CARE_NO }), /^Depends/);
  assert.match(await ask('Is day care covered for my spouse?', { facts: DAY_CARE_NO, household: SELF_ONLY }), /^Depends/);
  assert.match(await ask('Is day care covered for my friend?', { facts: DAY_CARE_NO, household: SELF_ONLY }), /^Depends/);
  assert.match(await ask('Is day care covered for my son and daughter?', { facts: DAY_CARE_NO, household: KIDS_ONE_UNLISTED }), /^Depends/);
  assert.match(await ask('My mother is 58 years old. Is amateur rock climbing covered?', { wording: WORDING }), /^Depends/);
  assert.match(await ask('My wife is 30 years old. Is scuba diving as a hobby covered?', { wording: WORDING, household: SELF_ONLY }), /^Depends/);
});

test('C5 keep: listed members and the asker keep the firm line; a pure address word is not a person', async () => {
  assert.match(await ask("Is my wife's maternity covered?", { facts: NOT_COVERED, household: SPOUSE_LISTED }), /^No\./);
  assert.match(await ask('Is maternity covered for Riya Testcase?', { facts: NOT_COVERED, household: SPOUSE_LISTED }), /^No\./);
  assert.match(await ask('Is day care covered for my son and daughter?', { facts: DAY_CARE_NO, household: KIDS_LISTED }), /^No\./);
  assert.match(await ask('Is day care covered for me?', { facts: DAY_CARE_NO, household: SELF_ONLY }), /^No\./);
  assert.match(await ask('beta, is day care covered?', { facts: DAY_CARE_NO, household: SELF_ONLY }), /^No\./);
});

test('B2/R3 pin: a relation word with an exception word stays undecided; the relation alone keeps the printed No', async () => {
  assert.doesNotMatch(await ask('My wife had a nose job after an accident last week. Is cosmetic surgery covered?', { wording: WORDING, household: SELF_ONLY }), FIRM);
  assert.doesNotMatch(await ask('My son accidentally broke his nose. Is cosmetic surgery covered?', { wording: WORDING }), FIRM);
  assert.match(await ask('My father is 60 years old. Is cosmetic surgery covered?', { wording: WORDING }), /^No\./);
});

test('C4: a routed rewrite that drops the negation (Devanagari, Hinglish) still gives no firm lead', async () => {
  const agent = settings => ({
    async generate() {
      if (/canonical_question/.test(String(settings.instructions))) return { output: { status: 'extracted_unverified', intent: 'coverage_question', canonical_question: 'Is maternity covered?', sources: ['memory_fact'] }, totalUsage: { inputTokens: 50, outputTokens: 10 } };
      return { output: { status: 'unknown', headline: 'The documents do not say.', answer: 'The documents do not say.', member: null, evidence: [], factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
    },
  });
  for (const question of ['\u0915\u094d\u092f\u093e \u092e\u0948\u091f\u0930\u0928\u093f\u091f\u0940 \u0915\u0935\u0930 \u0928\u0939\u0940\u0902 \u0939\u0948?', 'maternity ka paisa nahi milega kya', 'maternity bagair waiting milega kya']) {
    assert.doesNotMatch(await ask(question, { facts: COVERED, agent }), FIRM, question);
  }
});

test('C5: an address word asked about ("for didi", "for beti") is a person', async () => {
  for (const question of ['Is day care covered for didi?', 'Is day care covered for beti?']) assert.match(await ask(question, { facts: DAY_CARE_NO, household: SELF_ONLY }), /^Depends/, question);
});
