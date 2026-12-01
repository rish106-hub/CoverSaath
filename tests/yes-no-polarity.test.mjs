import test from 'node:test';
import assert from 'node:assert/strict';
import { NO_EXCEPTIONS_REASON, NO_REASON, polarityLine } from '../src/features/insurance-rules/yes-no-polarity.js';
import { insurerPassageAnswer } from '../src/backend/services/chat-v1-service.js';

const STERILITY = { line: 'Code – Excl17: Expenses related to sterility and infertility including assisted reproduction are not payable.', page: 12, excluded: true };
const STERILITY_UNLESS = { line: 'Code - Excl17: Expenses related to sterility are not payable unless necessitated by an accident.', page: 12, excluded: true };
const OBESITY = { line: 'Code – Excl06: Obesity treatment expenses are excluded.', page: 9, excluded: true };
const CONDITIONS = { line: 'The Insured Person does not fulfil all the below conditions for bariatric surgery.', page: 9, excluded: false };

test('coded exclusion with matching term gives No', () => {
  const r = polarityLine({ question: 'Is sterility treatment covered?', lines: [STERILITY] });
  assert.equal(r.polarity, 'no');
  assert.match(r.text, /^No — /);
  assert.match(r.text, /page 12/);
});
test('coded exclusion with unless gives No, with exceptions', () => {
  const r = polarityLine({ question: 'Does my plan cover sterility?', lines: [STERILITY_UNLESS] });
  assert.match(r.text, /^No, with exceptions — /);
});
test('dg23-shaped lines never give yes', () => {
  const r = polarityLine({ question: 'Is obesity surgery covered?', lines: [OBESITY, CONDITIONS] });
  assert.notEqual(r.polarity, 'yes');
});
test('necessitated-by is a carve-out: No, with exceptions (Opus review #4)', () => {
  const r = polarityLine({ question: 'Is sterility covered?', lines: [{ line: 'Code – Excl17: Sterility expenses, necessitated due to any cause, are not payable.', page: 3 }] });
  assert.match(r.text, /^No, with exceptions — /);
});
test('coded exclusion plus a benefit line with the same term gives null', () => {
  const r = polarityLine({ question: 'Is sterility covered?', lines: [STERILITY, { line: 'Sterility counselling is covered under the Wellness benefit.', page: 4, excluded: false }] });
  assert.equal(r.polarity, null);
  assert.equal(r.text, '');
});
test('uncoded not-covered line gives null', () => {
  assert.equal(polarityLine({ question: 'Is sterility covered?', lines: [{ line: 'Sterility treatment is not covered.', page: 2, excluded: true }] }).polarity, null);
});
test('benefit list item gives null', () => {
  assert.equal(polarityLine({ question: 'Is sterility covered?', lines: [{ line: "i. The organ donor's pre-hospitalization expenses for sterility.", page: 5, excluded: false }] }).polarity, null);
});
test('non yes/no question gives null', () => {
  assert.equal(polarityLine({ question: 'What is the sterility exclusion?', lines: [STERILITY] }).polarity, null);
});
test('term mismatch gives null', () => {
  assert.equal(polarityLine({ question: 'Is sterility covered?', lines: [OBESITY] }).polarity, null);
});
test('insurerPassageAnswer: polarity first, never Yes, never documents-dont-say; non yes/no unchanged', () => {
  const text = insurerPassageAnswer([STERILITY], { question: 'Is sterility covered?' });
  assert.match(text, /^No — /);
  assert.doesNotMatch(text, /\bYes\b|don't say/);
  assert.match(text, /From the insurer's wording/);
  const plain = insurerPassageAnswer([STERILITY], { question: 'What is the sterility exclusion?' });
  assert.match(plain, /^From the insurer's wording/);
  assert.equal(insurerPassageAnswer([STERILITY]), plain);
});

// Opus review table: a wrong "No" is worse than no polarity line.
const L = (code, body, page = 7) => ({ line: `Code – ${code}: ${body}`, page, excluded: true });
const EX06 = L('Excl06', 'Obesity and bariatric surgery expenses are excluded unless the Insured Person fulfils the clinical conditions.');
const EX08 = L('Excl08', 'Cosmetic or plastic surgery expenses are excluded except for reconstruction after an accident or cancer.');
const EX09 = L('Excl09', 'Injury from adventure sports is excluded when practised as a professional.');
const EX12 = L('Excl12', 'Treatment for alcoholism and drug abuse is excluded.');
const EX15 = L('Excl15', 'Refractive error correction including lasik is excluded.');
const EX18 = L('Excl18', 'Maternity expenses are excluded except life-threatening complications.');
const EX15EYE = L('Excl15', 'Eye refractive surgery is excluded.');
const row = (question, line, expected) => test(`table: ${question} | ${line.line.slice(7, 13)} -> ${expected}`, () => {
  const r = polarityLine({ question, lines: [line] });
  if (expected === null) assert.equal(r.polarity, null);
  else { assert.equal(r.polarity, 'no'); assert.match(r.text, expected === 'exc' ? /^No, with exceptions — / : /^No — /); }
});
row('Is dental treatment covered?', EX12, null);
row('Are treatment expenses for obesity covered?', EX12, null);
row('Is alcoholism excluded?', EX12, null);
row('Is cosmetic surgery excluded?', EX08, null);
row('Will you exclude obesity surgery?', EX06, null);
row('Is lasik covered?', EX15, 'plain');
row('Is bariatric surgery covered?', EX06, 'exc');
row('Is plastic surgery after an accident covered?', L('Excl08', 'Cosmetic surgery is excluded except reconstruction following an accident, where plastic surgery is payable.'), null);
row('Are adventure sports injuries covered?', EX09, 'exc');
row('Is maternity covered?', EX18, 'exc');
row('Is hospitalisation covered?', EX18, null);
row('Is the waiting period for maternity covered?', EX18, null);
row('Does the policy pay for surgery expenses?', EX08, null);
row('Do I need pre-authorisation for cosmetic surgery?', EX08, null);
row('Are expenses for eye surgery covered?', EX15EYE, null);
row('Is cataract covered?', EX12, null);
test('exceptions text points to the insurer wording', () => {
  assert.match(polarityLine({ question: 'Is maternity covered?', lines: [EX18] }).text, /with exceptions in the insurer's wording \(page 7\)\./);
});

// ADR 0045 D3: the same coded exclusion in a reason form for a card that leads with the code-owned "Depends - check with your insurer.".
test('reason form: the old text is byte-identical and the new reason field names the exclusion without a Yes or No', () => {
  const plain = polarityLine({ question: 'Is sterility treatment covered?', lines: [STERILITY] });
  assert.equal(plain.text, 'No — the insurer\'s wording lists this as an exclusion (page 12).');
  assert.equal(plain.reason, "The insurer's wording lists this as an exclusion (page 12).");
  const carve = polarityLine({ question: 'Does my plan cover sterility?', lines: [STERILITY_UNLESS] });
  assert.equal(carve.text, "No, with exceptions — the insurer's wording lists this as an exclusion, with exceptions in the insurer's wording (page 12).");
  assert.equal(carve.reason, "The insurer's wording lists this as an exclusion, with exceptions in the insurer's wording (page 12).");
  for (const result of [plain, carve]) assert.doesNotMatch(result.reason, /^(?:No|Yes)\b|check with your insurer/);
});

test('reason form: no page prints no page, and a question with no polarity has an empty reason', () => {
  assert.equal(NO_REASON(null), "The insurer's wording lists this as an exclusion.");
  assert.equal(NO_EXCEPTIONS_REASON(0), "The insurer's wording lists this as an exclusion, with exceptions in the insurer's wording.");
  const none = polarityLine({ question: 'What is the sterility exclusion?', lines: [STERILITY] });
  assert.deepEqual(none, { polarity: null, text: '', reason: '', page: null });
  assert.deepEqual(polarityLine({ question: 'Is sterility covered?', lines: [] }), { polarity: null, text: '', reason: '', page: null });
});

test('insurerPassageAnswer with a verdict lead uses the reason form; without it the text is byte-identical', () => {
  const lead = insurerPassageAnswer([STERILITY], { question: 'Is sterility covered?', verdictLead: true });
  assert.match(lead, /^The insurer's wording lists this as an exclusion \(page 12\)\.\n\nFrom the insurer's wording/);
  assert.doesNotMatch(lead, /^No\b|\bYes\b/);
  const plain = insurerPassageAnswer([STERILITY], { question: 'Is sterility covered?' });
  assert.match(plain, /^No — /);
  assert.equal(insurerPassageAnswer([STERILITY], { question: 'Is sterility covered?', verdictLead: false }), plain);
});
