import assert from 'node:assert/strict';
import test from 'node:test';
import { quoteAround, displayQuote } from '../src/features/insurance-rules/quote-window.js';
import { insurerPassageAnswer, insurerQuoteFocus } from '../src/backend/services/chat-v1-service.js';
import { ANSWER_CARD_LIMITS } from '../src/contracts/answer-card.js';

const squash = text => text.replace(/\s+/g, ' ').trim();
const N046 = 'i. This option is inbuilt in Optima Lite plan where in Room rent expenses shall be covered upto 1% of base sum insured per day and ICU / ICCU expenses shall be covered 2% of base sum insured per day.';
const N137 = 'Def. 5. Cashless facility means a facility extended by the insurer to the insured where the payments, of the costs of treatment undergone by the insured in a Network Provider, are directly made to the network provider by the insurer to the extent pre-authorization is approved.';
const N163 = '2.9. Global Health Cover (Emergency Treatments Only) On availing this cover, the below mentioned benefits shall be extended for Emergency Medical Expenses incurred while travelling outside India for a trip of at most 90 days.';

function check(line, focus, phrase) {
  const result = quoteAround(line, focus);
  assert.ok(result.quote.length <= ANSWER_CARD_LIMITS.quote, 'cap');
  assert.ok(squash(line).includes(result.quote), 'exact substring');
  assert.match(result.quote, new RegExp(phrase, 'i'));
  const clean = squash(line);
  assert.equal(result.leading, !clean.startsWith(result.quote));
  assert.equal(result.trailing, !clean.endsWith(result.quote));
  return result;
}

test('short line is returned whole', () => {
  assert.deepEqual(quoteAround('Dialysis is covered.', ['dialysis']), { quote: 'Dialysis is covered.', leading: false, trailing: false });
});

test('no focus hit equals today output (line start, word boundary)', () => {
  const line = `${'alpha beta gamma delta '.repeat(20)}end.`;
  const result = quoteAround(line, ['zzz']);
  assert.equal(result.leading, false);
  assert.equal(result.trailing, true);
  assert.ok(squash(line).startsWith(result.quote));
  assert.ok(result.quote.length <= 160 && !result.quote.endsWith(' '));
});

test('focus term in a late clause is inside the window', () => {
  const line = `${'Filler words about unrelated benefits and limits; '.repeat(6)}the ambulance cover is up to INR 3,000 per claim; ${'more filler text here; '.repeat(4)}`;
  const result = check(line, ['ambulance'], 'ambulance');
  assert.equal(result.leading, true);
});

test('n046 ICU 2% sits in the quote', () => {
  const result = check(N046, ['icu', '2%'], '2%');
  assert.equal(result.leading, true);
});
test('n137 network provider pre-authorization', () => {
  check(N137, insurerQuoteFocus('Can I get cashless at a network hospital'), 'network');
});
test('n163 outside India', () => { check(N163, insurerQuoteFocus('Is treatment outside India covered?'), 'outside india'); });

test('a quote never starts or ends mid-word', () => {
  for (const [line, focus] of [[N046, ['icu']], [N137, ['network']], [N163, ['india']]]) {
    const clean = squash(line);
    const { quote } = quoteAround(line, focus);
    const at = clean.indexOf(quote);
    assert.ok(at === 0 || clean[at - 1] === ' ');
    assert.ok(at + quote.length === clean.length || clean[at + quote.length] === ' ');
  }
});

test('insurerPassageAnswer: leading marker outside the mark, trailing inside, quote matches the exact wording', () => {
  const text = insurerPassageAnswer([{ line: N046, excluded: false }], { focus: ['icu', '2%'] });
  assert.match(text, /\n…"[^"]*2%[^"]*"\n/);
  const shown = text.match(/…"([^"]+?)…?"/)[1];
  assert.ok(squash(N046).includes(shown.replace(/…$/, '')));
  assert.equal(displayQuote(quoteAround(N046, ['icu', '2%'])), text.split('\n')[1]);
});

test('insurerPassageAnswer without focus keeps today output', () => {
  const text = insurerPassageAnswer([{ line: N046, excluded: false }]);
  assert.match(text, /\n"i\. This option is inbuilt[^"]*…"\n/);
});

test('negation earlier in the sentence is never cut off the quote', () => {
  const line = 'The Company shall not be liable to make any payment for the following procedures, namely hernia, hydrocele, varicocele, piles, fistula, sinusitis, tonsillectomy, adenoidectomy, cataract surgery and joint replacement up to INR 40,000 per eye during the first two years of the policy.';
  const r = quoteAround(line, ['cataract']);
  assert.match(r.quote, /shall not be liable/);
  assert.ok(squash(line).includes(r.quote));
});
