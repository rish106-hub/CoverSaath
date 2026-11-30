import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTurnCardDraft, guardTurnAnswer, quoteFrom, splitAnswerText } from '../src/backend/services/chat-answer-card.js';
import { isReleasedCard } from '../src/features/chat-answer-guard/index.js';
import { INSURER_UNCHECKED_LABEL } from '../src/features/insurance-rules/fact-source-label.js';
import { ANSWER_CARD_LIMITS, validateAnswerCardShape } from '../src/contracts/answer-card.js';

// Chat turn -> answer-card/v1, released only through the guard. Synthetic wording only.
const clause = { documentId: 'doc-1', page: 4, ref: 'clause:abc', tier: 'own_pdf', text: 'Listed surgeries are covered after a waiting period of 24 months from the policy start date.' };
const fact = { factId: 'fact-1', factKey: 'room_rent_limit', status: 'reviewed_reference', tier: 'own_pdf', page: 2, quote: 'Room rent: Rs 5,000 per day', valueText: 'Rs 5,000 per day' };

test('a grounded wording answer is released with its source and the turn text', () => {
  const r = guardTurnAnswer({ status: 'evidence_found', text: 'Listed surgeries have a waiting period of 24 months. It runs from the policy start date.', wording: [clause] });
  assert.equal(r.released, true, JSON.stringify(r.failedChecks));
  assert.ok(isReleasedCard(r.card));
  assert.equal(validateAnswerCardShape(r.card).valid, true);
  assert.equal(r.card.headline, 'Listed surgeries have a waiting period of 24 months.');
  assert.equal(r.card.sources[0].page, 4);
  assert.equal(r.card.verdict, 'unknown');
  assert.equal(r.card.speech, null);
});

test('a fact answer is grounded in the fact quote and value', () => {
  const r = guardTurnAnswer({ status: 'evidence_found', text: 'Your room rent limit is Rs 5,000 per day.', facts: [fact] });
  assert.equal(r.released, true, JSON.stringify(r.failedChecks));
  assert.deepEqual(r.card.sources[0].factIds, ['fact-1']);
});

test('fail closed: an ungrounded number, a promise, advice or a phone number drops to the fixed card', () => {
  for (const text of [
    'Listed surgeries have a waiting period of 36 months.',
    'Your claim will be paid in full. The wait is 24 months.',
    'You should buy a top-up plan. The wait is 24 months.',
    'Call 1800-000-0001 for help. The wait is 24 months.',
  ]) {
    const r = guardTurnAnswer({ status: 'evidence_found', text, wording: [clause] });
    assert.equal(r.released, false, text);
    assert.ok(isReleasedCard(r.card), 'the replacement is itself a released card');
    assert.equal(r.card.status, 'unknown');
    assert.doesNotMatch(r.card.answer, /36|paid|buy|1800/);
  }
});

test('no evidence: an unknown card pointing to the policy card, no sources', () => {
  const r = guardTurnAnswer({ status: 'unknown', text: "I couldn't find this in your documents.", wording: [], facts: [] });
  assert.equal(r.released, true, JSON.stringify(r.failedChecks));
  assert.equal(r.card.status, 'unknown');
  assert.deepEqual(r.card.sources, []);
  assert.equal(r.card.actions[0].kind, 'call_insurer');
});

test('limits: long text and long evidence fit the card, quotes stay exact substrings', () => {
  const long = `${'Word '.repeat(60)}end.`;
  const { headline, explanation } = splitAnswerText(long);
  assert.ok(headline.length <= ANSWER_CARD_LIMITS.headline && explanation.length <= ANSWER_CARD_LIMITS.explanation);
  const q = quoteFrom(`${'clause text '.repeat(40)}`);
  assert.ok(q.length <= ANSWER_CARD_LIMITS.quote && q.length > 0);
  const many = Array.from({ length: 12 }, (_, i) => ({ ...clause, ref: `clause:${i}` }));
  const { card } = buildTurnCardDraft({ status: 'evidence_found', text: 'The wait is 24 months.', wording: many });
  assert.equal(card.sources.length, ANSWER_CARD_LIMITS.sources);
});

// Plan T3.6 (ADR 0036 D7 addendum): status is a label on the source, never in the answer prose.
test('chips: an unchecked insurer source carries the canonical label on the source and nothing is added to the prose', () => {
  const insurerClause = { ...clause, tier: 'ida_wording' };
  const text = 'Listed surgeries have a waiting period of 24 months. It runs from the policy start date.';
  const r = guardTurnAnswer({ status: 'evidence_found', text, wording: [insurerClause] });
  assert.equal(r.released, true, JSON.stringify(r.failedChecks));
  assert.equal(r.card.sources[0].label, INSURER_UNCHECKED_LABEL);
  assert.equal(r.card.answer, text);
  assert.ok(!r.card.explanation.includes('not checked') && !r.card.answer.includes('not checked'));
  const insurerFact = { ...fact, tier: 'ida_wording', status: 'extracted_unverified' };
  const factCard = guardTurnAnswer({ status: 'evidence_found', text: 'The room rent limit is Rs 5,000 per day.', facts: [insurerFact] });
  assert.equal(factCard.released, true, JSON.stringify(factCard.failedChecks));
  assert.equal(factCard.card.sources[0].label, INSURER_UNCHECKED_LABEL);
});

test('chips: an own-document wording source is "As printed", an unconfirmed own fact has its chip, a fact flagged for the insurer is "Not confirmed"', () => {
  const printed = guardTurnAnswer({ status: 'evidence_found', text: 'Listed surgeries have a waiting period of 24 months.', wording: [clause] });
  assert.equal(printed.card.sources[0].label, 'As printed');
  const own = guardTurnAnswer({ status: 'evidence_found', text: 'The room rent limit is Rs 5,000 per day.', facts: [{ ...fact, status: 'extracted_unverified' }] });
  assert.equal(own.card.sources[0].label, 'Read from your policy schedule, not yet confirmed by you');
  const flagged = guardTurnAnswer({ status: 'evidence_found', text: 'The room rent limit is Rs 5,000 per day.', facts: [{ ...fact, status: 'extracted_unverified', notConfirmed: true }] });
  assert.equal(flagged.card.sources[0].label, 'Not confirmed');
  const confirmed = guardTurnAnswer({ status: 'evidence_found', text: 'The room rent limit is Rs 5,000 per day.', facts: [fact] });
  assert.equal(confirmed.card.sources[0].label, undefined, 'a reviewed fact needs no chip');
});

test('the fixed unknown card has an empty explanation and still carries the call_insurer action', () => {
  const dropped = guardTurnAnswer({ status: 'evidence_found', text: 'Listed surgeries have a waiting period of 36 months.', wording: [clause] });
  assert.equal(dropped.released, false);
  assert.equal(dropped.card.explanation, '');
  assert.equal(dropped.card.answer, "Your documents don't say.");
  assert.ok(dropped.card.actions.some(action => action.kind === 'call_insurer'));
  assert.equal(validateAnswerCardShape(dropped.card).valid, true);
});
