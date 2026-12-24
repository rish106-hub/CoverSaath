import test from 'node:test';
import assert from 'node:assert/strict';
import { messageHoldsNegation } from '../src/features/insurance-rules/ask-negation.js';

// a8 base fix C4: any negation word anywhere in the message cancels a code Yes or No. Synthetic questions only.

test('English, Hinglish and contraction negations anywhere in the message are found', () => {
  for (const text of ['Kya maternity covered nahi hai?', 'Does neither policy cover maternity?', 'Is maternity not covered?', "Isn't maternity covered?",
    'Isn\u2019t maternity covered?', 'Wouldn\u2019t maternity be covered?', 'Shouldn\'t day care be covered?', 'Maternity cover nahi milega kya?', 'Maternity covered nhi hai kya?',
    'Is maternity covered or not?', 'Will it be covered without any waiting?', 'Is maternity covered na?', 'Is it covered other than the wait?', 'Maternity bina waiting milega?',
    'My father is not well. Is his surgery covered?', 'Is it covered nor paid?', 'Mat batao, is it covered?']) {
    assert.equal(messageHoldsNegation(text), true, text);
  }
});

test('questions with no negation word, and the exact "no claim bonus" phrase, are not negated', () => {
  for (const text of ['Is maternity covered?', 'Kya maternity covered hai?', 'Is my no claim bonus covered?', 'Is my no-claim bonus kept?',
    'Is treatment at Nanavati covered?', 'Is my nominee covered?', 'Is day care covered for my son?', '']) {
    assert.equal(messageHoldsNegation(text), false, text);
  }
  // The exempt phrase does not hide another negation word, and "without" / "no" in a fully-paid ask still count (fail safe).
  assert.equal(messageHoldsNegation('No claim bonus is not covered?'), true);
  assert.equal(messageHoldsNegation('Will it be paid without any deduction?'), true);
  assert.equal(messageHoldsNegation('Is there no deduction?'), true);
});

test('a negation in any one text counts: the person\'s words win over a routed rewrite that dropped it', () => {
  assert.equal(messageHoldsNegation('Kya maternity covered nahi hai?', 'Is maternity covered?', 'Is maternity covered?'), true);
  assert.equal(messageHoldsNegation('Is maternity covered?', 'Is maternity covered?'), false);
  assert.equal(messageHoldsNegation(null, undefined, 'Is maternity covered?'), false);
});
