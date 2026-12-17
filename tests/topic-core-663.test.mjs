// #663: a Hinglish, Indic-script or filler-story ask about cosmetic surgery, maternity or AYUSH keeps the clear verdict of the plain core ask,
// and any ask with an unknown word (carve-out, negation, waiting period, number, second topic) keeps today's path. Synthetic text only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { clauseVerdict } from '../src/features/insurance-rules/clause-verdict.js';
import { coreTopicAsk, TOPIC_CORE_ASKS } from '../src/features/insurance-rules/topic-core.js';

const EXCL08 = '6.8. Cosmetic or plastic Surgery (Code-Excl08) Expenses for cosmetic or plastic surgery or any treatment to change appearance unless for reconstruction following an Accident, Burn(s) or Cancer or as part of medically necessary treatment to remove a direct and immediate health risk to the insured.';
const STD = 'The Company shall indemnify medical expenses incurred for inpatient care treatment Under Ayurveda, Yoga and Naturopathy, Unani, Siddha and Homeopathy system of medicines during each Policy Year up to the limit of sum insured as specified in the policy schedule in any AYUSH Hospital.';
const ITEM = 'a. Medical treatment expenses traceable to childbirth (including complicated deliveries and caesarean sections incurred during hospitalization) except ectopic pregnancy;';
const ITEM_B = 'b. Expenses towards miscarriage (unless due to an accident) and lawful medical termination of pregnancy during the policy period.';
const HEAD = 'i. Any type of contraception, sterilization ii. Gestational Surrogacy iv. Reversal of sterilization xii. Maternity (Code - Excl18):';

const FIXTURES = {
  cosmetic: { evidence: [{ page: 24, tier: 'ida_wording', text: EXCL08 }], context: [] },
  maternity: { evidence: [{ page: 23, tier: 'ida_wording', text: ITEM }], context: [{ text: HEAD }, { text: ITEM_B }] },
  ayurveda: { evidence: [{ page: 8, tier: 'ida_wording', text: STD }], context: [] },
};
const fixtureFor = core => (core === 'cosmetic' ? FIXTURES.cosmetic : core === 'maternity' ? FIXTURES.maternity : FIXTURES.ayurveda);
const verdictOf = (fixture, question, topicCore) => clauseVerdict({ question, ...fixture, topicCore });

// [question, core key]
const MUST_MAP = [
  ['cosmetic surgery ka kharcha policy uthati hai kya', 'cosmetic'],
  ['does my policy pay for plastic surgery', 'cosmetic'],
  ['my wife wants plastic surgery, is it covered', 'cosmetic'],
  ['कॉस्मेटिक सर्जरी का खर्चा पॉलिसी में कवर है क्या', 'cosmetic'],
  ['કોસ્મેટિક સર્જરી પોલિસી કવર છે શું', 'cosmetic'],
  ['காஸ்மெடிக் சர்ஜரி பாலிசி கவர் உள்ளதா', 'cosmetic'],
  ['కాస్మెటిక్ సర్జరీ పాలసీ కవర్ ఉందా', 'cosmetic'],
  ['কসমেটিক সার্জারি পলিসি কভার আছে কি', 'cosmetic'],
  ['maternity cover hai kya meri policy mein', 'maternity'],
  ['meri wife pregnant hai delivery cover hogi', 'maternity'],
  ['pregnancy ka kharcha policy uthati hai kya', 'maternity'],
  ['c-section covered hai kya', 'maternity'],
  ['मैटरनिटी कवर है क्या मेरी पॉलिसी में', 'maternity'],
  ['ગર્ભાવસ્થા કવર છે શું', 'maternity'],
  ['மகப்பேறு பாலிசி கவர் உள்ளதா', 'maternity'],
  ['ప్రసూతి పాలసీ కవర్ ఉందా', 'maternity'],
  ['প্রসব পলিসি কভার আছে কি', 'maternity'],
  ['ayurvedic ilaj ka kharcha milega kya', 'ayurveda'],
  ['आयुर्वेदिक इलाज का खर्चा कवर है क्या', 'ayurveda'],
  ['ఆయుర్వేద చికిత్స కవర్ ఉందా', 'ayurveda'],
  ['homeopathic treatment covered hai kya', 'homeopathy'],
  ['होम्योपैथी इलाज कवर है क्या', 'homeopathy'],
  ['ayush treatment cover hota hai kya', 'ayush'],
  ['unani ilaj cover hai kya', 'ayush'],
  ['આયુષ સારવાર કવર છે શું', 'ayush'],
  ['ஆயுஷ் சிகிச்சை பாலிசி கவர் உள்ளதா', 'ayush'],
  ['আয়ুষ চিকিৎসা কভার আছে কি', 'ayush'],
];

const MUST_STAY_NULL = [
  'plastic surgery after a burn',
  'cosmetic surgery after accident covered?',
  'maternity waiting period kitna hai',
  'is ectopic pregnancy covered',
  'newborn baby cover hai kya',
  'maternity limit kitni hai',
  'is cancer covered',
  'maternity and ayurvedic covered?',
  'delivery after 9 months',
  'my wife is pregnant, doctor said delivery next month, is it covered',
  'cosmetic surgery covered nahi hai kya',
  'reconstructive plastic surgery covered?',
  'maternity rider add-on cover hai kya',
  'how much does maternity pay',
  'कॉस्मेटिक सर्जरी दुर्घटना के बाद कवर है क्या',
  'প্লাস্টিক সার্জারি পোড়ার পর কভার আছে কি',
  'மகப்பேறு காத்திருப்பு காலம் உள்ளதா',
  'ప్రసూతి ఎంత కవర్ ఉందా',
  'ગર્ભાવસ્થા રાહ જોવાનો સમય છે શું',
  'ayurvedic treatment not covered kya',
  'surgery covered hai kya',
  'unani and homeopathic cover hai kya',
  '',
  null,
  undefined,
  'maternity '.repeat(40),
];

test('T1 every must-map ask gives its core ask', () => {
  assert.ok(MUST_MAP.length >= 24);
  for (const [question, core] of MUST_MAP) assert.equal(coreTopicAsk(question), TOPIC_CORE_ASKS[core], question);
});

test('T2 every must-stay-null ask gives null', () => {
  assert.ok(MUST_STAY_NULL.length >= 20);
  for (const question of MUST_STAY_NULL) assert.equal(coreTopicAsk(question), null, String(question).slice(0, 60));
});

test('T3 topicCore on gives the verdict of the plain core ask; off gives the base result', () => {
  for (const [question, core] of MUST_MAP) {
    const fixture = fixtureFor(core);
    const plain = verdictOf(fixture, TOPIC_CORE_ASKS[core], false);
    assert.deepEqual(verdictOf(fixture, question, true), plain, `on: ${question}`);
    assert.deepEqual(verdictOf(fixture, question, false), verdictOf(fixture, question, undefined), `off: ${question}`);
  }
  // The three fixtures must actually decide, so the equality above is not null === null.
  for (const core of ['cosmetic', 'maternity', 'ayurveda']) assert.ok(verdictOf(fixtureFor(core), TOPIC_CORE_ASKS[core], false)?.verdict, core);
});

test('T3 on-rows differ from the off result for rows the base cannot read', () => {
  const changed = MUST_MAP.filter(([question, core]) => verdictOf(fixtureFor(core), question, true)?.verdict && !verdictOf(fixtureFor(core), question, false)?.verdict);
  assert.ok(changed.length >= 10, `rows that gain a verdict: ${changed.length}`);
});

test('T3 must-stay-null asks give the same result with the option on and off, on every fixture', () => {
  for (const question of MUST_STAY_NULL) for (const fixture of Object.values(FIXTURES)) {
    assert.deepEqual(verdictOf(fixture, question, true), verdictOf(fixture, question, false), String(question).slice(0, 60));
  }
});
