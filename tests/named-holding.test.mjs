// Tests for the named-holding resolver (#844): it may narrow to one held policy only on a single unambiguous hit,
// so most rows prove the cases that must stay un-narrowed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NAMED_INSURER_PATTERNS, OTHER_INSURER } from '../src/features/insurance-rules/chat-router.js';
import { COMPARE_TOPIC_WORDS, heldCompareText, namedHolding } from '../src/features/insurance-rules/named-holding.js';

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

// #844 T5b: an insurer of one policy next to a product word of another is doubtful, so nothing is narrowed.
const OPTIMA = { productName: 'Optima Secure', insurerName: 'HDFC ERGO General Insurance Company Limited' };
const STAR_OPTIMA = { productName: 'Star Optima Health Plus', insurerName: 'Care Health Insurance Limited' };
const MIXED_ROWS = [
  ['another policy\'s product word next to the named insurer', 'Is maternity covered in my Star Health Zentiva policy?', undefined, null],
  ['the same in Hinglish', 'Star Health wali Zentiva policy mein delivery cover hai kya?', undefined, null],
  ['another policy\'s product word next to the named product', 'Is Morvane Health Plus the Zentiva one?', undefined, null],
  ['a generic word of the other product keeps the narrowing', 'Is day care covered by my Star Health policy?', undefined, 'hold-b'],
  ['the generic words shield, plan and cover keep the narrowing', 'Does the Star Health plan cover and shield my family?', undefined, 'hold-b'],
  ['a part of the other product word inside a longer word keeps the narrowing', 'Is Zentivacare in my Star Health policy?', undefined, 'hold-b'],
  ['a word both products share does not block', 'Does Optima Secure cover knee surgery?', new Map([['hold-a', OPTIMA], ['hold-b', STAR_OPTIMA]]), 'hold-a'],
  ['a product word that is an insurer word does not block', 'Is the star rating in my HDFC ERGO policy?', new Map([['hold-a', OPTIMA], ['hold-b', STAR_OPTIMA]]), 'hold-a'],
  ['the other product\'s own word blocks', 'Does my Care Health Secure plan cover cataract?', new Map([['hold-a', OPTIMA], ['hold-b', STAR_OPTIMA]]), null],
];
for (const [title, message, names, expected] of MIXED_ROWS) {
  test(`narrowing with a mixed name: ${title}`, () => assert.equal(names ? resolve(message, names) : resolve(message), expected));
}

// #844 T5b round 5: narrowing is allow-shaped. A name in a plain positive frame narrows; an exception, a mention in passing, an everyday word or a near-miss does not.
const pair = (a, b) => new Map([['hold-a', { insurerName: 'Star Health', ...a }], ['hold-b', { insurerName: 'Tata AIG', ...b }]]);
const BRANDS = pair({ productName: 'Medivra Gold' }, { productName: 'Rekindle' });
const NEAR = pair({ productName: 'Zentiva' }, { productName: 'Zentiva Secure' });
const CARE = pair({ productName: 'Care' }, { productName: 'Medivault' });
const PLUS = pair({ productName: 'Maternity Plus' }, { productName: 'Asha Kiran' });
const FRAME_ROWS = [
  ['Is maternity covered in my Star Health policy?', BRANDS, 'hold-a'], ['Does Rekindle cover maternity?', BRANDS, 'hold-b'], ['Rekindle me maternity cover hai kya?', BRANDS, 'hold-b'],
  ['Star Health ke policy mein ambulance kitna hai?', BRANDS, 'hold-a'], ['What is the ambulance limit under Star Health Medivra Gold?', BRANDS, 'hold-a'],
  ['Star Health ke alawa maternity cover hai kya?', BRANDS, null], ['Star Health chhodkar maternity cover hai kya?', BRANDS, null], ['Star Health ke siva maternity cover milega kya?', BRANDS, null],
  ['Apart from Star Health, is maternity covered?', BRANDS, null], ['Instead of Star Health, is maternity covered by my plan?', BRANDS, null], ['Is maternity covered in the policy that is unlike my Star Health one?', BRANDS, null],
  ['I had Star Health before, is maternity covered now?', BRANDS, null], ['My agent from Star Health said maternity is covered, is it covered?', BRANDS, null],
  ['Is maternity covered in my Zentiva policy?', NEAR, 'hold-a'], ['Zentiva Secre me maternity cover hai kya?', NEAR, null], ['Is maternity covered in my Zentiva Secured policy?', NEAR, null],
  ['Is maternity covered in my Care policy?', CARE, 'hold-a'], ['Is day care covered?', CARE, null], ['What is the ambulance limit for intensive care?', CARE, null], ['Does my policy take care of maternity cover?', CARE, null],
  ['Is maternity covered in my Maternity Plus plan?', PLUS, 'hold-a'], ['Is maternity plus newborn cover available?', PLUS, null],
];
for (const [message, names, expected] of FRAME_ROWS) test(`narrowing frame: ${message}`, () => assert.equal(resolve(message, names), expected));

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

const compared = (message, names = new Map([['hold-a', HDFC], ['hold-b', STAR]])) => heldCompareText({ message, names });

test('lock: the compare topic words are the topic-core words plus ped', () => {
  const source = readFileSync(new URL('../src/features/insurance-rules/topic-core.js', import.meta.url), 'utf8');
  const block = source.slice(source.indexOf('const TOPIC_WORDS'), source.indexOf('// Filler:')).replace(/\/\/[^\n]*/g, '');
  assert.deepEqual([...COMPARE_TOPIC_WORDS], [...block.matchAll(/'([^'\n]+)'/g)].map(match => match[1]).concat('ped'));
});

const LIFTED = [
  'Is my Star Health policy better than my HDFC ERGO policy for maternity?',
  'Compare Star Health and HDFC ERGO maternity cover for me.',
  'Does my Star Health plan have a shorter PED waiting than my HDFC ERGO plan?',
  'Does Star Health have a longer PED wait than HDFC ERGO?',
  'Is Star Health better than HDFC ERGO for cosmetic?',
  'Compare Star Health and HDFC ERGO cosmetic cover',
  'Is my Star Health plan better than my HDFC ERGO plan for ayurveda?',
  'Compare Star Health and HDFC ERGO ayurveda cover for me',
  'Is Star Health better than HDFC ERGO for homeopathy?',
  'Compare my Star Health policy and my HDFC ERGO policy homeopathy cover',
  'Compare Morvane Health Plus with Zentiva Care Shield',
  'Star Health vs HDFC ERGO for maternity',
  'Which is better Star Health or HDFC ERGO?',
  'Star Health or HDFC ERGO which is better',
  'Star Health ya HDFC ERGO me kaun better hai?',
];
for (const message of LIFTED) {
  test(`compare of held policies: ${message}`, () => {
    const rest = compared(message);
    assert.equal(typeof rest, 'string');
    assert.doesNotMatch(rest, /star health|hdfc ergo|morvane|zentiva/);
  });
}

const KEPT = [
  'Star Health is better, should my mother see a doctor?',
  'Is Acko better than my Star Health policy?',
  'Is Niva Bupa better than my Star Health policy?',
  'Compare my Star Health policy with ICICI Lombard',
  'Not my Star Health, compare Star Health and HDFC ERGO',
  'Compare Star Health and Star Health',
  'Which is better Star Health or HDFC ERGO, also should I stop insulin',
  'Is Star Health better than HDFC ERGO for maternity, should my mother see a doctor?',
  'Compare Star Health and HDFC ERGO, what is my PAN number?',
  'Will Star Health approve my claim compared to HDFC ERGO?',
  'Is the superstar health plan better than HDFC ERGO?',
];
for (const message of KEPT) {
  test(`not a compare of held policies: ${message}`, () => {
    assert.equal(compared(message), null);
  });
}

test('not a compare of held policies when HDFC ERGO is not held', () => {
  const CARE = { productName: 'Zentiva Care Shield', insurerName: 'Care Health' };
  assert.equal(compared('Is Star Health better than HDFC ERGO?', new Map([['hold-a', CARE], ['hold-b', STAR]])), null);
});

test('not a compare of held policies when two holdings share the named insurer', () => {
  const names = new Map([['hold-a', { ...STAR, productName: 'Zentiva Care Shield' }], ['hold-b', STAR], ['hold-c', HDFC]]);
  assert.equal(compared('Compare Star Health and HDFC ERGO', names), null);
});
