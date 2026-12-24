// Tests for the named-holding resolver (#844): it may narrow to one held policy only on a single unambiguous hit,
// so most rows prove the cases that must stay un-narrowed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { NAMED_INSURER_PATTERNS, OTHER_INSURER } from '../src/features/insurance-rules/chat-router.js';
import { namedHolding } from '../src/features/insurance-rules/named-holding.js';

const HDFC = { productName: 'Zentiva Care Shield', insurerName: 'HDFC ERGO General Insurance Company Limited' };
const STAR = { productName: 'Morvane Health Plus', insurerName: 'Star Health and Allied Insurance Company Limited' };
const resolve = (message, names = new Map([['hold-a', HDFC], ['hold-b', STAR]])) =>
  namedHolding({ message, holdingIds: [...names.keys()], names });

test('lock: the named insurer list starts with the router other-insurer alternatives', () => {
  assert.equal(OTHER_INSURER.source, `\\b(?:${NAMED_INSURER_PATTERNS.slice(0, 19).join('|')})\\b`);
});

const ROWS = [
  ['narrows by product name', 'Does Morvane Health Plus cover knee surgery?', 'hold-b'],
  ['narrows by insurer name', 'What is the room rent limit in my HDFC ERGO cover?', 'hold-a'],
  ['narrows a Hinglish insurer question', 'Star Health policy me co-pay hai kya?', 'hold-b'],
  ['stays open when both insurers are named', 'HDFC ERGO and Star Health room rent?', null],
  ['stays open on a compare cue', 'Is Star Health better for knee surgery?', null],
  ['stays open on "both"', 'Does Star Health or both of them pay for cataract?', null],
  ['stays open on "dono"', 'Star Health aur dono me cataract cover hai?', null],
  ['stays open when an insurer that is not held is named', 'Star Health ya Niva Bupa me cataract cover hai?', null],
  ['stays open on a product name inside a longer word', 'Does Morvane Health Plush cover cataract?', null],
  ['stays open on a longer word starting like the product', 'Is cataract in Morvane Healthy?', null],
  ['stays open on an insurer name inside a longer word', 'Does the superstar health policy cover cataract?', null],
  ['stays open on a negated insurer', 'This is not my Star Health policy, is cataract covered?', null],
  ['stays open on a Hinglish negation', 'HDFC ERGO wala nahi, cataract cover hai?', null],
  ['stays open on a contracted negation', "This isn't my Star Health one, what is the co-pay?", null],
  ['stays open on Hinglish nai', 'Star Health wala nai, co-pay kitna hai?', null],
];

for (const [title, message, expected] of ROWS) {
  test(title, () => {
    assert.equal(resolve(message), expected);
  });
}

test('stays open when two holdings share the named insurer', () => {
  const names = new Map([['hold-a', { ...STAR, productName: 'Zentiva Care Shield' }], ['hold-b', STAR]]);
  assert.equal(resolve('Star Health policy me co-pay hai kya?', names), null);
});

test('stays open when the pack has no insurer name', () => {
  const names = new Map([['hold-a', HDFC], ['hold-b', { productName: STAR.productName }]]);
  assert.equal(resolve('Star Health policy me co-pay hai kya?', names), null);
});

test('stays open when only one policy is held', () => {
  assert.equal(resolve('Star Health policy me co-pay hai kya?', new Map([['hold-b', STAR]])), null);
});
