import test from 'node:test';
import assert from 'node:assert/strict';
import { CONDITION_FAMILIES, conditionLinkedToQuestion, conditionNamedInQuestion, mentionNegated, messageNegated } from '../src/features/insurance-rules/condition-link.js';

// 694-T1 rows: a free-text declared condition links to related question words (cataract -> eye operation). Synthetic text only.

const MUST_LINK = [
  ['eye', 'cataract', 'mum eye operation covered?'],
  ['eye', 'Cataract left eye', 'maa ki aankh ka operation'],
  ['eye', 'motiyabind', 'lens implant claim'],
  ['cholesterol', 'high cholesterol', 'papa heart attack hospital'],
  ['cholesterol', 'cholesterol', 'dad stent angioplasty cost'],
  ['cholesterol', 'hyperlipidemia', 'chest pain admission'],
  ['spine', 'sciatica', 'kamar dard surgery'],
  ['joint', 'knee arthritis', 'ghutna replacement'],
  ['kidney_stone', 'kidney stone', 'pathri operation'],
  ['hernia', 'hernia', 'hernia surgery'],
  ['piles', 'piles', 'bawaseer operation'],
  ['gallbladder', 'gall bladder stone', 'gall bladder removal'],
  ['prostate', 'prostate enlargement', 'urine problem surgery'],
  ['uterus', 'fibroid', 'bachedani operation'],
  ['varicose', 'varicose veins', 'vein surgery'],
  ['ent', 'sinus', 'naak ki surgery'],
];

const MUST_NOT_LINK = [
  ['cataract', 'knee surgery covered?'],
  ['cholesterol', 'eye operation'],
  ['sciatica', 'heart attack'],
  ['hernia', 'cataract surgery'],
  ['cataract', 'my backpack got stolen'],
  ['cholesterol', 'hearty meal plan'],
  ['skin rash', 'eye operation'],
];

test('must-link rows link a declared label to a related question', () => {
  for (const [, label, message] of MUST_LINK) assert.equal(conditionLinkedToQuestion(label, message), true, `${label} | ${message}`);
});

test('must-not-link rows stay unlinked', () => {
  for (const [label, message] of MUST_NOT_LINK) assert.equal(conditionLinkedToQuestion(label, message), false, `${label} | ${message}`);
});

test('every family has at least one must-link row', () => {
  const used = new Set(MUST_LINK.map(([familyId]) => familyId));
  for (const [familyId] of CONDITION_FAMILIES) assert.ok(used.has(familyId), familyId);
  assert.ok(Object.isFrozen(CONDITION_FAMILIES));
});

test('empty or missing input never links', () => {
  assert.equal(conditionLinkedToQuestion(undefined, 'eye operation'), false);
  assert.equal(conditionLinkedToQuestion('cataract', null), false);
});

// Chat fix 2026-12-20: only a question that names the condition itself may back a code No through a link.
test('conditionNamedInQuestion: the condition itself named', () => {
  assert.equal(conditionNamedInQuestion('PIVD', 'Mom needs slip disc surgery, will insurance pay?'), true);
  assert.equal(conditionNamedInQuestion('Cataract', 'Is mom cataract surgery covered?'), true);
});

test('conditionNamedInQuestion: a related body part or symptom is not enough', () => {
  assert.equal(conditionNamedInQuestion('Slip disc', 'Mom neck lump operation, will insurance pay?'), false);
  assert.equal(conditionNamedInQuestion('Cataract', 'Is mom eye checkup covered?'), false);
  assert.equal(conditionNamedInQuestion(undefined, 'cataract surgery'), false);
});

test('PIVD and its medical names join the spine family link', () => {
  for (const label of ['PIVD', 'Prolapsed intervertebral disc', 'herniated disc']) assert.equal(conditionLinkedToQuestion(label, 'kamar dard surgery'), true, label);
});

// Review R4: a negated strict name never counts as the question naming the declared condition.
test('conditionNamedInQuestion: negated mention is not a name (review R4)', () => {
  assert.equal(conditionNamedInQuestion('Slip disc', 'It is not slip disc, just back pain, covered?'), false);
  assert.equal(conditionNamedInQuestion('Slip disc', 'slip disc nahi hai, back pain hai, cover hoga?'), false);
  assert.equal(conditionNamedInQuestion('Slip disc', 'Mom needs slip disc surgery, will insurance pay?'), true);
});

test('mentionNegated: negated mentions count, a positive or distant negation does not (review R4)', () => {
  assert.equal(mentionNegated('Slip disc', 'It is not slip disc, just back pain. Covered?'), true);
  assert.equal(mentionNegated('Slip disc', 'slip-disc nahi hai, back pain hai, covered?'), true);
  assert.equal(mentionNegated('Slip disc', 'Is slip disc surgery covered for mom?'), false);
  assert.equal(mentionNegated('Slip disc', 'Not sure what the plan wants me to ask, but is slip disc surgery covered?'), false);
  assert.equal(mentionNegated('Slip disc', 'Is back pain covered?'), false);
});

// Review round 2 (R4 fail safe): any negation word in the question cancels a strict name match, so no wrong No lead can come from a negated mention.
test('N1-N5: a negation anywhere in the question (English, Hinglish, curly apostrophe) means the condition is not named', () => {
  for (const message of [
    "dad doesn't have slip disc, surgery covered?",
    'Dad never had slip disc, is back surgery covered?',
    'back pain not related to his slip disc, covered?',
    'slip disc ki wajah se nahi hai dard',
    'dad doesn\u2019t have slip disc',
  ]) {
    assert.equal(conditionNamedInQuestion('Slip disc', message), false, message);
    assert.equal(messageNegated(message), true, message);
  }
});

test('K1-K3 keep: a plain question names the condition; "no claim bonus" is not a negation', () => {
  assert.equal(conditionNamedInQuestion('Slip disc', 'Mom needs slip disc surgery, will insurance pay?'), true);
  assert.equal(conditionNamedInQuestion('Slip disc', 'slip disc surgery covered under no claim bonus plan?'), true);
  assert.equal(conditionNamedInQuestion('Slip disc', 'slip disc surgery covered under no-claim bonus plan?'), true);
  assert.equal(messageNegated('Is diabetes treatment for mum covered next month?'), false);
});
