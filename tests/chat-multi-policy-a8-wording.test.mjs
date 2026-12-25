// A8 T2 (#844): in a two-policy answer every insurer-wording quote says which policy it came from. Code renders it, so these rows pin
// the exact text: one policy stays as before, and no policy's line, conflict or coded exclusion is ever read as the other's.
import assert from 'node:assert/strict';
import test from 'node:test';
import { BOTH_SIDES_SENTENCE, INSURER_MULTI_HEADER, INSURER_NOT_READ_LINE, INSURER_SOURCE_LINE, OTHER_LINES_SENTENCE, insurerPassageAnswer } from '../src/backend/services/chat-v1-service.js';

const TAGS = new Map([['hold-a', 'Zentiva Care Shield'], ['hold-b', 'Morvane Health Plus']]);
const benefit = 'Ambulance charges are payable up to Rs 2,000 per hospitalisation.';
const other = 'Ambulance charges are payable up to Rs 5,000 per hospitalisation.';
const exclusion = 'Ambulance charges are not payable for non-emergency transfers.';
const coded = 'Code-Excl18: Maternity expenses are excluded.';
const line = (holdingId, text, extra = {}) => ({ holdingId, line: text, excluded: false, ...extra });
const excludedLine = (holdingId, text) => line(holdingId, text, { excluded: true });
const more = name => `${name}: ${OTHER_LINES_SENTENCE}`;
const tagged = (...body) => `${INSURER_MULTI_HEADER}\n${body.join('\n')}\n\n${INSURER_SOURCE_LINE}`;
const single = body => `From the insurer's wording for your plan:\n${body}\n\n${INSURER_SOURCE_LINE}`;

test('(a) with no tags the answer is unchanged: plain, conflict and polarity', () => {
  assert.equal(insurerPassageAnswer([line('hold-a', benefit)]), single(`"${benefit}"`));
  assert.equal(insurerPassageAnswer([excludedLine('hold-a', exclusion), line('hold-b', benefit)], { tags: new Map() }),
    single(`"${benefit}"\n"${exclusion}"\n${BOTH_SIDES_SENTENCE}`));
  const polar = insurerPassageAnswer([excludedLine('hold-a', coded)], { question: 'Is maternity covered?' });
  assert.match(polar, /^No[\s\S]*\n\nFrom the insurer's wording for your plan:\n"Code-Excl18: Maternity expenses are excluded\."\n\nSource:/);
  // One policy named by a household that holds more: its name leads, and no line says No.
  const named = insurerPassageAnswer([excludedLine('hold-a', coded)], { question: 'Is maternity covered?', tags: new Map([['hold-a', 'Zentiva Care Shield']]) });
  assert.ok(named.endsWith(tagged(`Zentiva Care Shield: "${coded}"`, more('Zentiva Care Shield'))) && !/(?:^|: )No\b/m.test(named), named);
});

test('(b) two policies, one line each: every quote is led by its policy, in tag order', () => {
  assert.equal(insurerPassageAnswer([line('hold-b', other), line('hold-a', benefit)], { tags: TAGS }),
    tagged(`Zentiva Care Shield: "${benefit}"`, more('Zentiva Care Shield'), `Morvane Health Plus: "${other}"`, more('Morvane Health Plus')));
});

test('(c) a line both policies hold is printed under each name, never under a joined name', () => {
  const expected = tagged(`Zentiva Care Shield: "${benefit}"`, more('Zentiva Care Shield'), `Morvane Health Plus: "${benefit}"`, more('Morvane Health Plus'));
  assert.equal(insurerPassageAnswer([line('hold-b', benefit, { alsoHoldingIds: ['hold-a'] })], { tags: TAGS }), expected);
  const byHolding = new Map([['hold-a', [line('hold-a', benefit)]], ['hold-b', [line('hold-b', benefit)]]]);
  assert.equal(insurerPassageAnswer([], { tags: TAGS, byHolding }), expected);
});

test('(d) a benefit on one policy and an exclusion on the other is not a conflict', () => {
  const answer = insurerPassageAnswer([line('hold-a', benefit), excludedLine('hold-b', exclusion)], { tags: TAGS });
  assert.equal(answer, tagged(`Zentiva Care Shield: "${benefit}"`, more('Zentiva Care Shield'), `Morvane Health Plus: "${exclusion}"`, more('Morvane Health Plus')));
});

test('(e) a benefit and an exclusion on one policy give that policy the conflict line, benefit first', () => {
  const byHolding = new Map([['hold-a', [excludedLine('hold-a', exclusion), line('hold-a', benefit)]], ['hold-b', [line('hold-b', other)]]]);
  assert.equal(insurerPassageAnswer([], { tags: TAGS, byHolding }), tagged(
    `Zentiva Care Shield: "${benefit}"`, `Zentiva Care Shield: "${exclusion}"`, `Zentiva Care Shield: ${BOTH_SIDES_SENTENCE}`, more('Zentiva Care Shield'),
    `Morvane Health Plus: "${other}"`, more('Morvane Health Plus')));
});

test('(f) a coded exclusion on one policy puts its reason under that policy only and never a No; a given reason stays the one top line', () => {
  const lines = [excludedLine('hold-a', coded), line('hold-b', other)];
  const answer = insurerPassageAnswer(lines, { question: 'Is maternity covered?', tags: TAGS });
  const [top, ...rest] = answer.split('\n\n');
  assert.match(top, /^Zentiva Care Shield: (?!No\b)[^\n]+$/);
  assert.equal(rest.join('\n\n'), tagged(`Zentiva Care Shield: "${coded}"`, more('Zentiva Care Shield'), `Morvane Health Plus: "${other}"`, more('Morvane Health Plus')));
  assert.equal(insurerPassageAnswer(lines, { question: 'Is maternity covered?', tags: TAGS, reason: 'Depends on the clause.' }),
    `Depends on the clause.\n\n${tagged(`Zentiva Care Shield: "${coded}"`, more('Zentiva Care Shield'), `Morvane Health Plus: "${other}"`, more('Morvane Health Plus'))}`);
});

test('(g) a policy with no line says so, also when its own search came back empty', () => {
  const expected = tagged(`Zentiva Care Shield: "${benefit}"`, more('Zentiva Care Shield'), INSURER_NOT_READ_LINE('Morvane Health Plus'));
  assert.equal(insurerPassageAnswer([line('hold-a', benefit)], { tags: TAGS }), expected);
  const byHolding = new Map([['hold-a', [line('hold-a', benefit)]], ['hold-b', []]]);
  assert.equal(insurerPassageAnswer([line('hold-b', other)], { tags: TAGS, byHolding }), expected);
});
