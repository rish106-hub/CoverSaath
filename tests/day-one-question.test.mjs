import test from 'node:test';
import assert from 'node:assert/strict';
import { getPolicyFactKey } from '../src/contracts/policy-facts.js';
import { waitMayAnswerNo } from '../src/features/insurance-rules/day-one-question.js';
import { factAnswerPhrase } from '../src/features/insurance-rules/fact-answer-phrases.js';

const WAITS = { waiting_initial: 30, waiting_specific: 730, waiting_ped: 1095, waiting_maternity: 730 };
const phrase = (key, question) => factAnswerPhrase({ factKey: key, entry: getPolicyFactKey(key), value: { days: WAITS[key] } }, { question });
const keeps = (key, subjects) => { for (const subject of subjects) assert.equal(waitMayAnswerNo(key, `Is ${subject} covered from day one?`), true, `${key}: ${subject}`); };
const refuses = (key, subjects) => { for (const subject of subjects) assert.equal(waitMayAnswerNo(key, `Is ${subject} covered from day one?`), false, `${key}: ${subject}`); };

const GENERIC = ['illness', 'any disease', 'sickness', 'being sick', 'an ailment', 'treatment if I fall ill', 'treatment if my son falls ill', 'treatment if I fell ill', 'treatment if I had fallen ill', 'bimari', 'bimariyan', 'bimariyon', 'beemari', 'bimaar', 'rog'];
const SPECIFIC = ['hip replacement', 'hernia', 'piles', 'a kidney stone', 'gallbladder surgery', 'prostate surgery', 'a fibroid', 'cataract surgery', 'a slipped disc', 'hysterectomy', 'a tonsil operation', 'an adenoid operation', 'sinus surgery', 'varicose surgery',
  'arthritis', 'osteoarthritis', 'gout'];
const ILLNESS = ['blood pressure', 'a heart attack', 'cancer', 'dengue', 'cholesterol', 'epilepsy', 'an ulcer', 'a tumour', 'a tumor'];
const INITIAL_ONLY = ['fever', 'pneumonia', 'jaundice', 'migraine', 'chikungunya', 'acidity', 'bukhar', 'piliya'];

test('a wait keeps the No for each subject it covers', () => {
  keeps('waiting_initial', [...GENERIC, ...SPECIFIC, ...ILLNESS, ...INITIAL_ONLY]);
  keeps('waiting_specific', [...GENERIC, ...SPECIFIC]);
  keeps('waiting_ped', [...GENERIC, ...SPECIFIC, ...ILLNESS, 'a pre-existing condition', 'a preexisting condition', 'PED', 'a condition I had before buying the policy', 'it if I had it before', 'it if I had this before', 'it if I had that before', 'a condition from before I bought this policy', 'a condition from before taking my policy']);
  keeps('waiting_maternity', ['maternity', 'delivery', 'pregnancy', 'a c-section', 'a csection', 'a caesarean', 'a cesarean']);
});

test('a subject of another wait gets no No', () => {
  refuses('waiting_initial', ['a pre-existing condition']);
  refuses('waiting_specific', [...ILLNESS, ...INITIAL_ONLY, 'maternity']);
  refuses('waiting_ped', INITIAL_ONLY);
  refuses('waiting_maternity', ['illness', 'hernia']);
  assert.equal(waitMayAnswerNo('sum_insured', 'Is illness covered from day one?'), false);
});

test('any word that is not the subject or a frame word gets no No: accidents, unknown harm, a listed word in another sense', () => {
  refuses('waiting_initial', ['an accident', 'an injury', 'an accidnt', 'illness or an accident', 'illness or an injury', 'a bee sting', 'back pain', 'a knee I twisted', 'fever after a fall', 'hernia from lifting a gas cylinder', 'being rammed by a lorry on the bypass road',
    'a head wound from a food delivery rider', 'a wound from piles of bricks', 'a skin disease', 'a fracture', 'cosmetic surgery', 'a chot, bimari', 'दुर्घटना, illness', 'treatment other than illness', 'more than illness']);
  refuses('waiting_specific', ['a knee I twisted', 'hip replacement after a tumble', 'a knee, hernia']);
  refuses('waiting_ped', ['a foot I twisted before buying the policy', 'a pre-existing injury']);
  refuses('waiting_maternity', ['a pregnant woman kicked by a cow', 'delivery after a crash']);
});

test('a word that widens the question or places the person gets no No', () => {
  refuses('waiting_initial', ['illness or any other hospitalisation', 'any other illness', 'treatment more or less than illness', 'treatment than illness', 'treatment over illness', 'treatment above illness', 'illness and surgery', 'illness or surgery', 'illness, also surgery',
    'every treatment, illness', 'treatment, illness included', 'surgery in a cancer hospital', 'a sick person']);
  for (const question of ['Does treatment include illness from day one?', 'Is treatment that includes illness paid from day one?', 'I was on the bypass, am I covered from day one?', 'I was at the bypass, am I covered from day one?',
    'I was by the bypass, am I covered from day one?']) assert.equal(waitMayAnswerNo('waiting_initial', question), false, question);
  for (const question of ['Is my husband, a delivery person, covered from day one?', 'I was on a delivery, am I covered from day one?', 'Is treatment in a maternity hospital covered from day one?']) {
    assert.equal(waitMayAnswerNo('waiting_maternity', question), false, question);
  }
});

test('no subject at all gets no No under any wait', () => {
  for (const key of Object.keys(WAITS)) refuses(key, ['it', 'treatment', 'my mother', 'hospitalisation', 'surgery', 'the insured person']);
});

test('a negation gets no No, and "no waiting" is not one', () => {
  for (const question of ['Is illness not covered from day one?', "Can't illness be covered from day one?", 'Kya bimari day one se cover nahi hai?']) assert.equal(waitMayAnswerNo('waiting_initial', question), false, question);
  assert.equal(waitMayAnswerNo('waiting_initial', 'Is illness covered with no waiting?'), true);
});

test('two words with a removed word between them never join into a subject', () => {
  refuses('waiting_initial', ['a kidney illness stone', 'a kidney father stone']);
  assert.equal(waitMayAnswerNo('waiting_initial', 'Is a kidney day one stone covered?'), false);
});

test('each frame word, relation and day-one form keeps the No', () => {
  for (const question of ['Is illness treatment covered from day one?', 'Is hospitalisation for illness covered from day one?', 'Is hospitalization for illness covered from day one?',
    'Will I be covered if admitted for illness from day one?', 'Is admission for illness covered from day one?', 'Is hernia surgery covered from day one?', 'Is a hernia operation covered from day one?', 'Is the bill for illness paid from day one?',
    'Are illness bills paid from day one?', 'Are illness expenses covered from day one?', 'Is a heart condition covered from day one?', 'Are cancer conditions covered from day one?', 'Is illness covered with no waiting period?', 'Is diabetes I already have covered from day one?',
    'Is illness of the insured covered from day one?', 'Kya bimari ka ilaj day one se cover hai?', 'Kya bimari ke liye day one se cover hai?', 'Kya bimari day one se milega?', 'Kya bimari me claim day one se milegi?',
    'Kya bimari ka cover shuru day one se hai?', "Is my mother-in-law's illness covered from day one?", 'Kya maa ki bimari day one se cover hai?', 'Is my wife covered for illness from the start?', 'Is illness covered from the beginning?', 'Is illness covered from the first day?',
    'Is illness covered immediately?', 'Is illness covered right away?', 'IS ILLNESS COVERED FROM DAY 1?', 'Is ill\u00adness covered from day one?', 'Is \uff49llness covered from day one?']) assert.equal(waitMayAnswerNo('waiting_initial', question), true, question);
});

test('the value line follows the same rule and still states the wait', () => {
  for (const key of Object.keys(WAITS)) assert.equal(phrase(key, 'Is an accident covered from day one?'), phrase(key, ''));
  for (const question of ['Is illness covered from day one?', 'Is illness covered from the start?']) assert.match(phrase('waiting_initial', question), /^No: 30 days/);
});
