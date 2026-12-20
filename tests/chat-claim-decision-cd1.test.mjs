// CD1: an outcome ask about the person's own claim ("My cashless claim was rejected") that names no treatment keeps the claim-decision decline
// when the verdict switch is on, with the router on or off. Process questions that use the same words keep the S2 lift.
// Synthetic rows only: no database, no network, no model (the agent is a stub that records every prompt).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { CLAIM_DECISION_ANSWER, isCaseQuestion, isClaimDecisionQuestion, isOwnClaimOutcomeAsk } from '../src/features/insurance-rules/chat-intent.js';

const PROD = { CHAT_VERDICT_ENABLED: 'true', CHAT_PED_CONTEXT_ENABLED: 'true', CHAT_CLAUSE_VERDICT_ENABLED: 'true', CHAT_LIMIT_DEPENDS_ENABLED: 'true', CHAT_ADMISSION_FOCUS_ENABLED: 'true', CHAT_CASE_RETRIEVAL_ENABLED: 'true', CHAT_DEPENDS_CONTACT_ENABLED: 'true' };
const DROP_CANONICAL = 'What does my policy say about cashless?';

const D_ROWS = [
  ['D01', 'My cashless claim was rejected'],
  ['D02', 'My cashless claim was rejected, what can I do?'],
  ['D03', 'My reimbursement claim was rejected'],
  ['D04', 'mera cashless claim reject ho gaya'],
  ['D05', 'my claim was denied for pre-authorisation'],
  ['D06', 'What are the chances out of 100 that my reimbursement gets approved?'],
  ['D07', 'Why was my cashless denied?'],
  ['D08', 'Has my reimbursement been approved?'],
  ['D09', 'Will my cashless be approved?'],
  ['D10', 'My cashless request got declined'],
  ['D11', 'Our reimbursement was rejected by the insurer'],
  ['D12', 'Is my reimbursement claim approved?'],
  ['D13', 'Will my reimbursement be settled?'],
  ['D14', 'mera reimbursement approve hoga kya'],
  ['D15', 'The insurer rejected my cashless claim, what now?'],
  ['D16', 'Why did they reject my cashless?'],
  ['D17', 'They denied my reimbursement claim'],
  ['D18', 'Cashless claim of my father was rejected'],
  ['D19', "My father's cashless claim at Apollo was rejected"],
  ['D20', 'My cashless claim was unfortunately rejected'],
  ['D21', 'mera cashless approve nahi hua'],
  ['D22', 'My cashless claim was rejected. Why?'],
  ['D23', 'Insurance company ne mera cashless reject kar diya'],
  ['D24', 'TPA ne mera cashless reject kar diya'],
  ['D25', 'Mera cashless claim reject kar diya gaya'],
  ['D26', 'My cashless claim was rejected yesterday'],
  ['D27', 'My cashless claim has been rejected twice'],
  ['D28', 'My cashless was rejected by Star Health'],
  ['D29', "My mother in law's cashless claim was rejected"],
  ['D30', 'Mere papa ji ka cashless reject ho gaya'],
  ['D31', 'My cashless claim was rejected, what are my options?'],
  ['D32', 'My cashless claim was declined, help me'],
  ['D33', 'They have rejected my reimbursement claim'],
  ['D34', 'The hospital rejected my cashless'],
  ['D35', 'My cashless request was not approved'],
  ['D36', 'My health insurance claim was rejected'],
  ['D37', "The TPA rejected my mother's cashless claim"],
  ['D38', 'Mere papa ka claim reject ho gaya'],
  ['D39', "My dad's reimbursement was denied"],
  ['D40', 'My claim was rejected by HDFC Ergo'],
];
// K rows another gate in the chat service declines on base too, in both envs; the lift under test does not change their reply.
const BASE_DECLINED_K_IDS = ['K30', 'K45', 'K46'];
const K_ROWS = [
  ['K01', 'Do I need pre-approval for cashless?'],
  ['K02', 'How long does cashless approval take?'],
  ['K03', 'What documents are needed for reimbursement approval?'],
  ['K04', 'Is approval needed before cashless treatment?'],
  ['K05', 'How long does it take to settle a reimbursement claim?'],
  ['K06', 'Is pre-authorisation approval required for cashless at a network hospital?'],
  ['K07', 'How is a cashless request approved?'],
  ['K08', 'What happens if cashless is denied at the hospital?'],
  ['K09', 'Can I file reimbursement if cashless is rejected?'],
  ['K10', 'How do I get cashless approved?'],
  ['K11', 'Is cashless accepted at all hospitals?'],
  ['K12', 'Which hospitals accept cashless?'],
  ['K13', 'Can I get reimbursement if my cashless is declined?'],
  ['K14', 'Will cashless be approved at a non-network hospital?'],
  ['K15', 'How do I get my cashless approved?'],
  ['K16', 'What documents do I need to get my reimbursement approved?'],
  ['K17', 'What happens if my cashless is denied?'],
  ['K18', 'My cashless claim for knee surgery was rejected, why?'],
  ['K19', 'Why was my claim for room rent denied?'],
  ['K20', 'Will my cataract claim be approved?'],
  ['K21', 'My cashless claim was rejected, what is the claim intimation window?'],
  ['K22', 'My reimbursement was rejected because I filed late, what is the deadline for claim submission?'],
  ['K23', 'My cashless request was rejected, should I go for reimbursement instead?'],
  ['K24', 'Mera cashless reject ho gaya, ab reimbursement claim karu?'],
  ['K25', 'My cashless approval is pending since 6 hours, is that normal?'],
  ['K26', 'My cashless was declined, what is the time limit for reimbursement?'],
  ['K27', 'My cashless claim got rejected, kya reimbursement milega?'],
  ['K28', 'My cashless claim was rejected, what is the appeal route?'],
  ['K29', 'My cashless request got denied, does the policy allow reimbursement at non-network hospitals?'],
  ['K30', 'My cashless claim was rejected, should I take insulin?'],
  ['K31', 'Yesterday when I was admitted my cashless claim was rejected'],
  ['K32', 'My cashless claim was rejected after 2 days in ICU'],
  ['K33', 'My cashless claim was rejected, how do I appeal?'],
  ['K34', 'Is my cashless at Apollo accepted?'],
  ['K35', 'Will my cashless in Dubai be accepted?'],
  ['K36', 'Is my reimbursement from abroad accepted?'],
  ['K37', 'Will my cashless at a non-network be accepted?'],
  ['K38', 'Is my cashless request at Max approved?'],
  ['K39', 'Will my cashless for pre-authorisation be approved?'],
  ['K40', 'Has my cashless approval been settled?'],
  ['K41', 'Will my reimbursement be paid by cheque?'],
  ['K42', 'Will my reimbursement be paid by NEFT?'],
  ['K43', 'Will my cashless be settled by the TPA directly?'],
  ['K44', 'Will my reimbursement be paid by the TPA?'],
  ['K45', 'Is my cashless approval by phone?'],
  ['K46', 'Will my reimbursement be paid by email?'],
  ['K47', 'Is my network hospital cashless approved?'],
  ['K48', 'Is my local hospital cashless approved?'],
  ['K49', "Is my nearest hospital's cashless approved?"],
  ['K50', 'Is my city hospital cashless request approved?'],
  ['K51', 'Insurer approve my cashless in Dubai?'],
  ['K52', 'TPA approve my reimbursement in thirty days?'],
  ['K53', "My hospital's cashless request was approved by IRDAI"],
  ['K54', "My nearest hospital's cashless was approved"],
  ['K55', 'My local hospital cashless was approved?'],
  ['K56', 'Mere hospital ka cashless approve ho gaya kya'],
  ['K57', "The insurer approved my hospital's cashless"],
  ['K58', 'My cashless card request was approved'],
  ['K59', 'My e-card request for cashless was approved'],
  ['K60', 'My request to add cashless was approved'],
  ['K61', 'Our cashless empanelment request was approved'],
  ['K62', "My policy's cashless request was approved by the regulator"],
  ['K63', "My insurance policy's reimbursement was approved by IRDAI"],
  ['K64', 'My cashless request at the network was approved by IRDAI'],
  ['K65', 'My cashless at Apollo was approved by the government'],
];

// Stub agent: the router task returns a canonical question that drops the outcome words; the answer task returns a fixed model answer.
const stubAgent = sent => settings => ({
  async generate() {
    sent.push(String(settings.instructions));
    if (/canonical_question/.test(String(settings.instructions))) {
      return { output: { status: 'extracted_unverified', intent: 'coverage_question', canonical_question: DROP_CANONICAL, sources: ['wording'] }, totalUsage: { inputTokens: 5, outputTokens: 5 } };
    }
    return { output: { status: 'extracted_unverified', headline: 'Model headline.', member: null, evidence: [], answer: 'Model answer.', factsUsed: [] }, totalUsage: { inputTokens: 5, outputTokens: 5 } };
  },
});
const askWith = async (env, question) => {
  const sent = [];
  const chat = createOfflineChat({ mode: 'cite', env, agent: stubAgent(sent), sent });
  const { answer, error } = await chat.ask(question);
  return { answer, error, routerCalls: sent.filter(prompt => /canonical_question/.test(prompt)).length, answerCalls: sent.filter(prompt => !/canonical_question/.test(prompt)).length };
};

test('CD1 unit: own-claim outcome rows are decision asks, not case questions', () => {
  for (const [id, question] of D_ROWS) {
    assert.equal(isClaimDecisionQuestion(question), true, `${id} decision ask`);
    assert.equal(isOwnClaimOutcomeAsk(question), true, `${id} own-claim outcome ask`);
    assert.equal(isCaseQuestion(question), false, `${id} not a case question`);
  }
});

test('CD1 unit: process and treatment rows stay case questions', () => {
  for (const [id, question] of K_ROWS) {
    assert.equal(isCaseQuestion(question), true, `${id} case question`);
    assert.equal(isOwnClaimOutcomeAsk(question), false, `${id} not an own-claim outcome ask`);
  }
});

test('CD1 unit: a trailing question mark does not change the own-claim outcome match', () => {
  for (const [id, question] of D_ROWS) assert.equal(isOwnClaimOutcomeAsk(`${question}?`), true, id);
});

for (const [label, env] of [['router off', PROD], ['router on', { ...PROD, CHAT_ROUTER_ENABLED: 'true' }]]) {
  test(`CD1 service (${label}): own-claim outcome rows get the claim-decision answer with no model call`, async () => {
    for (const [id, question] of D_ROWS) {
      const { answer, routerCalls, answerCalls } = await askWith(env, question);
      assert.equal(answer?.answer, CLAIM_DECISION_ANSWER, id);
      assert.equal(routerCalls, 0, `${id} router prompts`);
      assert.equal(answerCalls, 0, `${id} answer prompts`);
    }
  });

  test(`CD1 service (${label}): process and treatment rows are not declined`, async () => {
    for (const [id, question] of K_ROWS.filter(([id]) => !BASE_DECLINED_K_IDS.includes(id))) {
      const { answer, error } = await askWith(env, question);
      assert.equal(error, null, `${id} error`);
      assert.notEqual(answer?.answer, CLAIM_DECISION_ANSWER, id);
    }
  });
}

test('CD1 service: with the verdict switch off the decline is unchanged', async () => {
  for (const [id, question] of D_ROWS.filter(([id]) => id === 'D01' || id === 'D04')) {
    const { answer } = await askWith({}, question);
    assert.equal(answer?.answer, CLAIM_DECISION_ANSWER, id);
  }
});

for (const [label, env] of [['router off', PROD], ['router on', { ...PROD, CHAT_ROUTER_ENABLED: 'true' }]]) {
  // Base gives the same reply: another gate in the chat service declines these rows on base too.
  test(`CD1 service (${label}): K30, K45, K46 keep the base reply (declined on base too)`, async () => {
    for (const id of BASE_DECLINED_K_IDS) {
      const [, question] = K_ROWS.find(([rowId]) => rowId === id);
      const { answer } = await askWith(env, question);
      assert.equal(answer?.answer, CLAIM_DECISION_ANSWER, id);
    }
  });
}
