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
];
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
    for (const [id, question] of K_ROWS) {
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
