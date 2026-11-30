import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTurnCardDraft, guardTurnAnswer, quoteFrom, splitAnswerText } from '../src/backend/services/chat-answer-card.js';
import { guardAnswerCard, isReleasedCard } from '../src/features/chat-answer-guard/index.js';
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

// T3.3: rule results, conditions and source view on the card. pedWaitingFor-shaped result for a synthetic member.
const pedRule = {
  ruleResultId: 'ped_waiting:decl-1', verdict: 'depends', state: 'waiting', coveredFrom: '2028-03-31',
  values: [{ kind: 'duration_days', value: 1095 }, { kind: 'date', value: '2028-03-31' }],
  inputs: [{ factId: 'fact-ped', status: 'reviewed_reference' }],
};
const pedWording = { documentId: 'doc-9', page: 6, ref: 'clause:ped', tier: 'own_pdf', text: 'Pre-existing diseases are covered only after the waiting period stated in the schedule.', view: { documentId: 'doc-9', page: 6 }, label: 'Your policy, page 6' };
const pedText = 'Mother (Sunita Verma): Diabetes Mellitus - PED wait 1095 days, covered from 31 Mar 2028.';

test('a rule-backed PED card is released; the same card without ruleResults is dropped (C3)', () => {
  const draft = buildTurnCardDraft({ status: 'evidence_found', text: pedText, wording: [pedWording], ruleResults: [pedRule] });
  assert.equal(draft.card.ruleResultId, 'ped_waiting:decl-1');
  const released = guardTurnAnswer({ status: 'evidence_found', text: pedText, wording: [pedWording], ruleResults: [pedRule] });
  assert.equal(released.released, true, JSON.stringify(released.failedChecks));
  assert.equal(released.card.headline, pedText);
  assert.equal(released.card.verdict, 'depends');

  const dropped = guardTurnAnswer({ status: 'evidence_found', text: pedText, wording: [pedWording] });
  assert.equal(dropped.released, false);
  assert.ok(dropped.failedChecks.includes('number_grounded'), JSON.stringify(dropped.failedChecks));
  // The very same draft object, handed to the guard minus its rule results, is dropped too.
  const sameCard = guardAnswerCard({ card: draft.card, evidence: draft.evidence, ruleResults: {}, mode: 'text' });
  assert.equal(sameCard.released, false);
  assert.ok(sameCard.failedChecks.includes('number_grounded'));
});

test('verdict stays unknown without a decided rule result and follows the rule only when it backs the card', () => {
  const base = { status: 'evidence_found', text: 'Listed surgeries have a waiting period of 24 months.', wording: [clause] };
  assert.equal(buildTurnCardDraft(base).card.verdict, 'unknown');
  assert.equal(buildTurnCardDraft({ ...base, verdict: 'covered' }).card.verdict, 'unknown');
  const unknownRule = { ruleResultId: 'ped_waiting:none', verdict: 'unknown', state: 'unknown', coveredFrom: null, values: [], inputs: [] };
  assert.equal(buildTurnCardDraft({ ...base, ruleResults: [unknownRule] }).card.verdict, 'unknown');
  const backed = buildTurnCardDraft({ ...base, ruleResults: [pedRule] }).card;
  assert.equal(backed.verdict, 'depends');
  assert.equal(backed.ruleResultId, 'ped_waiting:decl-1');
  // A caller-named verdict that the rule does not carry never reaches the card.
  assert.equal(buildTurnCardDraft({ ...base, ruleResults: [pedRule], verdict: 'covered' }).card.verdict, 'unknown');
  // A not-found card never carries a rule verdict.
  assert.equal(buildTurnCardDraft({ ...base, status: 'unknown', ruleResults: [pedRule] }).card.verdict, 'unknown');
});

test('source view and label: null and a pointer pass the shape check; bad values are rejected', () => {
  const card = buildTurnCardDraft({ status: 'evidence_found', text: pedText, wording: [pedWording, { ...clause, view: null }], ruleResults: [pedRule] }).card;
  assert.deepEqual(card.sources[0].view, { documentId: 'doc-9', page: 6 });
  assert.equal(card.sources[0].label, 'Your policy, page 6');
  assert.equal(card.sources[1].view, null);
  assert.equal(validateAnswerCardShape(card).valid, true);
  const withSource = patch => ({ ...card, sources: [{ ...card.sources[0], ...patch }] });
  assert.equal(validateAnswerCardShape(withSource({ view: null })).valid, true);
  for (const patch of [{ label: 'x'.repeat(61) }, { view: { documentId: 'd', page: 1.5 } }, { view: { documentId: 'd', page: 2, extra: 'x' } }, { view: { documentId: 'd' } }]) {
    assert.equal(validateAnswerCardShape(withSource(patch)).valid, false, JSON.stringify(patch));
  }
  // A malformed view from a caller is nulled, never carried.
  const bad = buildTurnCardDraft({ status: 'evidence_found', text: 'Listed surgeries have a waiting period of 24 months.', wording: [{ ...clause, view: { documentId: 'd', page: 'x' } }] }).card;
  assert.equal(bad.sources[0].view, null);
});

test('conditions are passed through to the card and checked by the guard', () => {
  const sourceId = buildTurnCardDraft({ status: 'evidence_found', text: 'x.', wording: [clause] }).card.sources[0].id;
  const conditions = [{ kind: 'waiting_period', text: 'Waiting period of 24 months.', sourceIds: [sourceId] }];
  const r = guardTurnAnswer({ status: 'evidence_found', text: 'Listed surgeries have a waiting period of 24 months.', wording: [clause], conditions });
  assert.equal(r.released, true, JSON.stringify(r.failedChecks));
  assert.deepEqual(r.card.conditions, conditions);
  const ungrounded = guardTurnAnswer({ status: 'evidence_found', text: 'Listed surgeries have a waiting period of 24 months.', wording: [clause], conditions: [{ kind: 'waiting_period', text: 'Waiting period of 36 months.', sourceIds: [sourceId] }] });
  assert.equal(ungrounded.released, false);
});
