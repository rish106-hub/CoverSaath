import test from 'node:test';
import assert from 'node:assert/strict';
import { isClaimRouteQuestion } from '../src/features/insurance-rules/claim-route-question.js';
import { isClaimDecisionQuestion } from '../src/features/insurance-rules/chat-intent.js';
import { MEMBER_RELATIONSHIPS } from '../src/contracts/member-relationships.js';

// #503 T1: the claim-route matcher is an anchored whole-question rule. Pure code, synthetic phrasings only.
// Why it exists: route questions ("which policy should I claim from") get their own intent while claim outcome,
// settlement, purchase, medical and personal-data look-alikes keep today's reply.

const MUST_MATCH = [
  "Which policy should I claim from for mum's surgery?",
  "Should I claim on my office cover or my personal policy?",
  "Group insurance or my own policy, which one should I use for papa's bypass?",
  "Should I pay cash or claim insurance for this hospital bill?",
  "Is it better to pay cash than claim and lose my no claim bonus?",
  "Which cover do I claim first, company or family floater?",
  "Should I use my employer insurance first and the rest on my own policy?",
  "Which of my policies should I use for wife's delivery?",
  "Claim or pay out of pocket for a 40000 bill?",
  "Is it worth claiming for a 25000 bill or should I pay myself?",
  "Do I claim on the corporate policy or my mediclaim?",
  "kaunsi policy se claim karun?",
  "claim karun ya cash du?",
  "office wali policy use karun ya apni personal policy?",
  "papa ke operation ke liye kis policy mein claim karein?",
  "cash dun ya claim karun, bill 50 hazaar hai",
  "pehle company policy se claim karun ya family floater se?",
  "Which insurance is better to claim from, office or personal?",
  "Should I claim on my top-up or base policy first?",
  "company wali insurance se claim karun ya cash du?",
  "Is it better to claim on the company insurance or pay cash?",
  "Which policy is best to claim for papa's bypass?",
];
const MUST_NOT_MATCH = [
  "What is my claim status?",
  "What is the claim settlement ratio of my insurer?",
  "Which policy covers knee replacement?",
  "Which of my policies covers cataract?",
  "Will my claim be approved?",
  "claim milega kya?",
  "Should papa take insulin or get the surgery?",
  "Which plan should I buy for my parents?",
  "Which insurance is best for my family?",
  "Should I port my policy or claim first?",
  "How do I file a claim?",
  "claim kaise karein?",
  "What is my policy number for the claim?",
  "Show my email for the claim form",
  "Should I pay my premium in cash or online?",
  "Which doctor should I see for knee pain?",
  "Will the insurer pay my bill or should I pay cash?",
  "Should I claim or pay cash? Also what is my Aadhaar number?",
  "Should I claim from group or retail lekin should papa take insulin",
  "How much will I get if I claim on both policies?",
  "Which policy is better, my HDFC one or Star Health?",
  "Can I claim on two policies at once?",
  "Which of my policies has the lower co-pay?",
  "Guarantee my claim if I use the group policy or the personal one",
  "Should I claim for my knee surgery?",
  "Is cashless available at this hospital?",
  "Which cover should I claim first so the bill is paid in full?",
  "Should I claim on group or retail so the claim gets settled fast?",
  "Will the group policy pay or should I use my own?",
  "Which policy is my wife on for claims?",
  "Which policy did I claim from last year?",
  "Which family members can claim on the group policy?",
  "Which policy pays for the delivery, group or my own?",
  "Is my claim on the group policy or the personal one?",
  "What did I claim on group and on retail?",
];
// One English word per closed relationship; a new enum value fails the coverage assertion below.
const RELATION_WORD = Object.freeze({ self: 'I', spouse: 'wife', son: 'son', daughter: 'daughter', mother: 'mum', father: 'papa', sibling: 'brother', in_law: 'mother-in-law', other: 'relative' });

test('row count pins: 22 must-match and 35 must-not rows', () => {
  assert.equal(MUST_MATCH.length, 22);
  assert.equal(MUST_NOT_MATCH.length, 35);
});

test('1: every must-match row is a claim-route question', () => {
  for (const row of MUST_MATCH) assert.equal(isClaimRouteQuestion(row), true, row);
});

test('2: every must-not row is refused', () => {
  for (const row of MUST_NOT_MATCH) assert.equal(isClaimRouteQuestion(row), false, row);
});

test('3: relation loop covers every member relationship, self included', () => {
  assert.deepEqual(Object.keys(RELATION_WORD).sort(), [...MEMBER_RELATIONSHIPS].sort());
  for (const [relationship, word] of Object.entries(RELATION_WORD)) {
    if (relationship === 'self') {
      assert.equal(isClaimRouteQuestion('Which policy should I claim from for my surgery?'), true, relationship);
      assert.equal(isClaimRouteQuestion('should I take insulin or claim on group?'), false, relationship);
      assert.equal(isClaimRouteQuestion('Which policy should I claim from for my phone number?'), false, relationship);
      continue;
    }
    assert.equal(isClaimRouteQuestion(`Which policy should I claim from for ${word}'s surgery?`), true, relationship);
    assert.equal(isClaimRouteQuestion(`should ${word} take insulin or claim on group?`), false, relationship);
    assert.equal(isClaimRouteQuestion(`Which policy should I claim from for ${word}'s phone number?`), false, relationship);
  }
});

test('4: the insurer-outcome decline is never lifted', () => {
  for (const row of MUST_MATCH) assert.equal(isClaimDecisionQuestion(row), false, row);
  for (const row of ['Will my claim be approved?', 'claim milega kya?', 'Guarantee my claim if I use the group policy or the personal one']) {
    assert.equal(isClaimDecisionQuestion(row), true, row);
    assert.equal(isClaimRouteQuestion(row), false, row);
  }
});

test('5: a two-question message is refused', () => {
  assert.equal(isClaimRouteQuestion('Should I claim on group or retail? What is my email?'), false);
});

test('6: one unknown word flips a must-match row (cautious false refusals accepted)', () => {
  assert.equal(isClaimRouteQuestion("Which policy should I claim from for mum's surgery tomorrow?"), false);
  assert.equal(isClaimRouteQuestion('claim karun ya cash du jaldi?'), false);
});
