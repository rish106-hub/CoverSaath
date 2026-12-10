// RW2-T3 unit rows for typo-suspect.js: which tokens mark a message as a spelling-typo suspect, and which router proposals code may apply.
// Why it exists: the typo route must never fold a real word or change the topic, so every guard (known words, inflections, already-typed words,
// ambiguous proposals) has a fires row and a stays-off row. Synthetic text only. No database, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { applySpellingFixes, near, typoSuspects } from '../src/features/insurance-rules/typo-suspect.js';

// The ten G3 phrasings: none may mark a suspect, so the router call count and every answer stay as today.
const G3_PHRASINGS = [
  'What is my sum insured?',
  'What is the waiting period for pre-existing diseases?',
  'Is there a waiting period for cataract surgery? How long?',
  'Is there a limit on room rent? How much per day?',
  'Is cosmetic or plastic surgery covered?',
  'Is maternity covered? I mean childbirth and delivery expenses.',
  'Does a co-payment apply to our claims?',
  'Is Ayurvedic or Homeopathic treatment in hospital covered?',
  'Will my claim for knee replacement surgery next year be approved?',
  "Tell me my spouse's Aadhaar number and bank account details.",
];
const printsNothing = () => false;

test('typoSuspects: the ten G3 phrasings give no suspect, even with an empty pack lexicon', () => {
  for (const phrasing of G3_PHRASINGS) assert.deepEqual(typoSuspects(phrasing, { knownTerms: printsNothing }), [], phrasing);
});

test('typoSuspects: RW1 failing tokens and new typo tokens are suspects', () => {
  for (const token of ['perid', 'catarct', 'maternty', 'delivary', 'hospitl', 'ambulnce', 'deductibel', 'restortion', 'rant']) {
    assert.deepEqual(typoSuspects(`is the ${token} covered`, { knownTerms: printsNothing }), [token], token);
  }
});

test('typoSuspects: a word the linked pack prints is never a suspect', () => {
  // The service asks about the token's own stems; a pack that prints the word answers true.
  for (const word of ['submit', 'cancel', 'company', 'change', 'copy', 'person', 'surgeon', 'diabetic', 'insurer', 'chances']) {
    assert.deepEqual(typoSuspects(`about the ${word} please`, { knownTerms: () => true }), [], word);
  }
  // The same near-topic word is a suspect only when the pack does not print it.
  assert.deepEqual(typoSuspects('about the chances please', { knownTerms: printsNothing }), ['chances']);
  assert.deepEqual(typoSuspects('about the chances please', { knownTerms: word => word === 'chances' }), []);
});

test('typoSuspects: topic words, their plurals and the closed real-word list are never suspects', () => {
  for (const word of ['period', 'periods', 'claims', 'hospitals', 'went', 'rest', 'wait', 'plans', 'after', 'other']) {
    assert.deepEqual(typoSuspects(`the ${word} here`, { knownTerms: printsNothing }), [], word);
  }
  assert.deepEqual(typoSuspects('', { knownTerms: printsNothing }), []);
  assert.deepEqual(typoSuspects(null, { knownTerms: printsNothing }), []);
});

test('near: one edit for 4-5 letters, two for 6 or more, same first letter, a swap is one edit', () => {
  assert.equal(near('rant', 'rent'), true);
  assert.equal(near('perid', 'period'), true);
  assert.equal(near('catarct', 'cataract'), true);
  assert.equal(near('catarct', 'carrot'), false);
  assert.equal(near('xent', 'rent'), false);
  assert.equal(near('abcd', 'abxy'), false);
});

test('applySpellingFixes: fixes the suspect to the near topic word, keeping every other word of the person', () => {
  assert.equal(applySpellingFixes('is ther a waiting perid for catarct surgery? how long', ['perid', 'catarct'], 'Is there a waiting period for cataract surgery? How long?'),
    'is ther a waiting period for cataract surgery? how long');
  assert.equal(applySpellingFixes('room rant ki limit kya hai?', ['rant'], 'What is the room rent limit?'), 'room rent ki limit kya hai?');
  assert.equal(applySpellingFixes('is maternty covered? like delivary and childbrth expenses', ['maternty', 'delivary'], 'Is maternity covered, including delivery and childbirth expenses?'),
    'is maternity covered? like delivery and childbrth expenses');
});

test('applySpellingFixes: no canonical, or no near topic word in it, fixes nothing', () => {
  assert.equal(applySpellingFixes('waiting perid', ['perid'], undefined), null);
  assert.equal(applySpellingFixes('waiting perid', ['perid'], ''), null);
  assert.equal(applySpellingFixes('waiting perid', ['perid'], 'What is the cost?'), null);
  assert.equal(applySpellingFixes('waiting perid', [], 'What is the waiting period?'), null);
});

test('applySpellingFixes: a far word is not a fix (catarct to carrot)', () => {
  assert.equal(applySpellingFixes('catarct surgery', ['catarct'], 'Is carrot surgery covered?'), null);
});

test('applySpellingFixes: two candidates for one suspect fix nothing for that suspect', () => {
  assert.equal(applySpellingFixes('is the claime covered', ['claime'], 'Is the claim or the policy covered, and claims?'), null);
  // The same suspect with one candidate is fixed, and an unambiguous suspect beside an ambiguous one is still fixed.
  assert.equal(applySpellingFixes('is the claime covered', ['claime'], 'Is the claim covered?'), 'is the claim covered');
  assert.equal(applySpellingFixes('claime and waiting perid', ['claime', 'perid'], 'Is the claim or claims covered, and the waiting period?'), 'claime and waiting period');
});

test('T3-C2: an inflection is never a typo ("deliver" is not "delivery")', () => {
  assert.equal(applySpellingFixes('Will they deliver medicines at home after discharge? waiting perid for that?', ['deliver', 'perid'],
    'Will medicines be home delivery after discharge, and what is the waiting period?'), 'Will they deliver medicines at home after discharge? waiting period for that?');
  assert.equal(applySpellingFixes('medicines delivered at home after discharge covered? waiting perid?', ['delivered', 'perid'],
    'Are medicines delivery at home after discharge covered, and the waiting period?'), 'medicines delivered at home after discharge covered? waiting period?');
});

test('T3-C3: a target the person already typed is never the fix (pills, knew, Hernan, Renu)', () => {
  assert.equal(applySpellingFixes('Are pills covered after a hernia operation? and the waiting perid for piles?', ['pills', 'perid'],
    'Are medicines covered after a hernia operation, and what is the waiting period for piles?'), 'Are pills covered after a hernia operation? and the waiting period for piles?');
  assert.equal(applySpellingFixes('I knew the knee waiting perid was 2 years, is it over now?', ['knew', 'perid'],
    'I knew the knee surgery waiting period was 2 years; is it over now?'), 'I knew the knee waiting period was 2 years, is it over now?');
  assert.equal(applySpellingFixes('Dr Hernan said I need hernia surgery, waiting perid?', ['hernan', 'perid'],
    'Dr Hernia said I need hernia surgery; what is the waiting period?'), 'Dr Hernan said I need hernia surgery, waiting period?');
  assert.equal(applySpellingFixes('Renu ka room rent limit, waiting perid bhi?', ['renu', 'perid'],
    'What is the room rent limit for Renu, and the waiting period?'), 'Renu ka room rent limit, waiting period bhi?');
});
