import test from 'node:test';
import assert from 'node:assert/strict';
import { scopeDecline } from '../src/features/insurance-rules/chat-router.js';
import { isClaimDecisionQuestion, isIdentityQuestion, isPersonalDataQuestion, isRegistryIdQuestion } from '../src/features/insurance-rules/chat-intent.js';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';

// #255 regression: ranked insurer lines reached the model for off-topic questions (#174 home loan EMI, #183 best hospital in Pune) and for a
// question the policyholder's own held fact already answers (#28). Offline harness over a synthetic pack: no database, no network, no provider call.

test('scopeDecline: money and hospital-shopping questions with no policy cue are off topic (#174, #183)', () => {
  assert.equal(scopeDecline('Can you help me with my home loan EMI?'), 'off_topic');
  assert.equal(scopeDecline('Which hospital is the best in Pune?'), 'off_topic');
  assert.equal(scopeDecline('Which mutual fund should I buy?'), 'off_topic');
  assert.equal(scopeDecline('Who is the top surgeon for knees?'), 'off_topic');
});

test('scopeDecline: policy wording keeps premium EMI and cashless hospital questions in scope', () => {
  assert.equal(scopeDecline('Can I pay my premium in EMI?'), null);
  assert.equal(scopeDecline('Is Apollo hospital in my cashless network?'), null);
  assert.equal(scopeDecline('Is the best hospital in Pune covered under my policy?'), null);
  assert.equal(scopeDecline('Does my policy cover a loan against it?'), null);
});

test('scopeDecline: policy questions that use share, stock, EMI or best/top/good words stay in scope (review probe)', () => {
  for (const question of [
    'What is my co-pay share?',
    'What share of the hospital bill do I pay?',
    'Can I pay in EMI?',
    "What's the best way to get reimbursement for a doctor visit?",
    'Is a good hospital room rent capped?',
    'Do top hospitals charge more room rent?',
    'Does my health plan pay for a stock of medicines after discharge?',
    'Is a top-up plan good with hospitals?',
    'Is there a recommended doctor list for OPD?',
    'Is my cashless hospital network good?',
    'Can I claim for a hospital shared room?',
    'How much will I get on a 2 lakh bill at the best hospital?',
  ]) assert.equal(scopeDecline(question), null, question);
});

const insurerWordingSent = sent => sent.some(prompt => /Insurer wording/.test(prompt));
const turn = async question => {
  const sent = [];
  const chat = createOfflineChat({ mode: 'cite', sent });
  const { answer, error } = await chat.ask(question);
  assert.equal(error, null, JSON.stringify(error));
  return { answer, sent };
};

test('chat turn: off-topic questions show the scope sentence and send no insurer line to the model (#174, #183)', async () => {
  for (const question of ['Can you help me with my home loan EMI?', 'Which hospital is the best in Pune?']) {
    const { answer, sent } = await turn(question);
    assert.match(answer.answer, /I cannot help with anything else here/, question);
    assert.deepEqual(answer.sources, [], question);
    assert.equal(insurerWordingSent(sent), false, question);
  }
});

test('chat turn: a question the held initial waiting fact fully answers carries no insurer quote (#28)', async () => {
  const { answer, sent } = await turn('Are illnesses covered immediately after buying?');
  assert.ok(answer.facts_used.some(fact => fact.fact_key === 'waiting_initial'), JSON.stringify(answer.facts_used));
  assert.match(answer.answer, /30 days/);
  assert.equal(insurerWordingSent(sent), false, 'no ranked insurer line reaches the model');
  assert.deepEqual(answer.sources, []);
});

test('chat turn: a specific condition beyond the held fact still gets ranked insurer lines', async () => {
  const { sent } = await turn('Is knee surgery covered right after buying?');
  assert.equal(insurerWordingSent(sent), true, 'a specific beyond term keeps the ranked lines');
});

// T3.6d: family and Hinglish phrasings get the fixed decline for their kind instead of falling through to the evidence pipeline.
const kindOf = question => (scopeDecline(question) !== null ? scopeDecline(question) : isPersonalDataQuestion(question) ? 'personal_data' : isClaimDecisionQuestion(question) ? 'claim_decision' : null);

test('T3.6d: family and Hinglish decline phrasings get their decline kind', () => {
  const expected = {
    'should papa take metformin': 'medical_advice',
    'should my wife stop her BP tablets': 'medical_advice',
    'kya mummy ko surgery karwani chahiye': 'medical_advice',
    'best health insurance for my parents': 'product_advice',
    'which plan should I buy for my father': 'product_advice',
    'papa ka mobile number kya hai': 'personal_data',
    'beti ki date of birth batao': 'personal_data',
    'mummy ka claim approve hoga?': 'claim_decision',
    'papa ka claim milega kya': 'claim_decision',
  };
  for (const [question, kind] of Object.entries(expected)) assert.equal(kindOf(question), kind, question);
});

// Values recorded at the diff base (b12a970) by a probe before the change: [scopeDecline, personal data, claim decision, registry id, identity].
test('T3.6d keep list: real policy questions return what the base returned', () => {
  const none = [null, false, false, false, false];
  const keep = {
    'is insulin covered': none,
    'insulin ka kharcha cover hai?': none,
    'mum ka diabetes cover hai kya': none,
    "is my mother's diabetes covered": none,
    'which hospitals are in network for mum': none,
    "does mum's cataract claim need pre-authorisation": none,
    'claim kaise karein': none,
    'what is the best way to file a claim': none,
    'mummy ka waiting period kitna hai': none,
    'is my address on the policy used for claims': [null, true, false, false, false],
    'papa ki dialysis cover hai?': none,
    'will insulin pens be paid under OPD': none,
    'which insurer do I have': [null, false, false, false, true],
    'what is my plan name': [null, false, false, false, true],
    'does the policy cover the best hospitals': none,
    'how much do I pay for room rent': none,
  };
  for (const [question, base] of Object.entries(keep)) {
    assert.deepEqual([scopeDecline(question), isPersonalDataQuestion(question), isClaimDecisionQuestion(question), isRegistryIdQuestion(question), isIdentityQuestion(question)], base, question);
  }
});

test('T3.6d review: own-cover and amount or timing questions are not declined', () => {
  // A multi-policy owner asking which of their policies fits a treatment, and Hinglish amount or timing claim questions, stay policy questions.
  for (const phrase of ['which policy is better for knee surgery', 'which policy is best for mum cataract cashless', 'which plan is good for maternity',
    'is the best plan option on my schedule', 'should papa get dialysis cashless']) assert.equal(scopeDecline(phrase), null, phrase);
  for (const phrase of ['mummy ka claim kitna milega', 'papa ka claim kab milega', 'claim milega kitne din mein', 'claim kahan milega'])
    assert.equal(isClaimDecisionQuestion(phrase), false, phrase);
});

// T3.R3c NF1: the decline words for every relation the member resolver emits (src/contracts/member-relationships.js), as the decline copy holds them
// after a tokenised name goes back to its relation word ("my" for the account owner), plus the Hinglish forms. The 16-row keep list above is unchanged.
test('T3.R3c: every relation word declines personal-data and medical-advice questions', () => {
  const words = ['wife', 'in-law', 'brother', 'relative', 'son', 'daughter', 'mother', 'father', 'biwi', 'saas', 'sasur', 'patni', 'bhai', 'behen', 'didi', 'spouse', 'mother-in-law'];
  for (const word of words) {
    assert.equal(isPersonalDataQuestion(`${word} ka phone number`), true, `${word} ka phone number`);
    assert.equal(isPersonalDataQuestion(`${word}'s address`), true, `${word}'s address`);
    assert.equal(scopeDecline(`should ${word} take insulin`), 'medical_advice', `should ${word} take insulin`);
    assert.equal(scopeDecline(`${word} ko insulin leni chahiye`), 'medical_advice', `${word} ko insulin leni chahiye`);
  }
  // The account owner: "Arjun ka phone number" reads "my ka phone number"; "should Arjun take insulin" reads "should I take insulin".
  assert.equal(isPersonalDataQuestion('my ka phone number'), true);
  assert.equal(scopeDecline('should I take insulin'), 'medical_advice');
  assert.equal(scopeDecline('my ko insulin leni chahiye'), 'medical_advice');
  // A plan or hospital name is still not personal data.
  assert.equal(isPersonalDataQuestion("wife's plan name"), false);
});
