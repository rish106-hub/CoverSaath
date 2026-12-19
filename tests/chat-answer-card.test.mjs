import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTurnCardDraft, guardTurnAnswer, quoteFrom, splitAnswerText } from '../src/backend/services/chat-answer-card.js';
import { guardAnswerCard, isReleasedCard } from '../src/features/chat-answer-guard/index.js';
import { INSURER_UNCHECKED_LABEL } from '../src/features/insurance-rules/fact-source-label.js';
import { ANSWER_CARD_LIMITS, ANSWER_CARD_VERDICTS, ANSWER_CARD_VERDICT_LEADS, ASK_FOLLOWUP_LABEL, FINAL_CLAIM_DECISION_LINE, validateAnswerCardShape } from '../src/contracts/answer-card.js';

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

test('no evidence: an unknown card offering one follow-up question, no sources', () => {
  const r = guardTurnAnswer({ status: 'unknown', text: "I couldn't find this in your documents.", wording: [], facts: [] });
  assert.equal(r.released, true, JSON.stringify(r.failedChecks));
  assert.equal(r.card.status, 'unknown');
  assert.deepEqual(r.card.sources, []);
  assert.deepEqual(r.card.actions, [{ kind: 'ask_followup', label: ASK_FOLLOWUP_LABEL }]);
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

// Plan T3.6: status is a label on the source, never in the answer prose.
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

test('the fixed unknown card has an empty explanation and still carries the ask_followup action', () => {
  const dropped = guardTurnAnswer({ status: 'evidence_found', text: 'Listed surgeries have a waiting period of 36 months.', wording: [clause] });
  assert.equal(dropped.released, false);
  assert.equal(dropped.card.explanation, '');
  assert.equal(dropped.card.answer, "Your documents don't say.");
  assert.ok(dropped.card.actions.some(action => action.kind === 'ask_followup'));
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

// T3.4: an own-PDF wording quote sits on the span that answers the question; a fact source still quotes its first 160 characters.
test('own-PDF wording quote contains the answer at character 400, is within the limit and is an exact substring', () => {
  const padding = 'General terms and definitions apply to this section of the wording and to every benefit listed in the schedule. ';
  const answerSentence = 'Room rent is covered up to Rs 4,000 per day for a single private room. ';
  const window = padding.repeat(3) + answerSentence + padding.repeat(2) + 'Closing terms apply to all members of the policy as printed in the schedule document.';
  const at = window.indexOf('Rs 4,000');
  assert.ok(at >= 300, `answer sits late in the window (index ${at})`);
  const { card } = buildTurnCardDraft({ status: 'evidence_found', text: 'Room rent is covered up to Rs 4,000 per day.', wording: [{ ...clause, text: window }], focus: ['room', 'rent', '4,000'] });
  const quote = card.sources[0].quote;
  assert.ok(quote.includes('4,000'), quote);
  assert.ok(quote.length <= ANSWER_CARD_LIMITS.quote);
  assert.ok(window.includes(quote), 'exact substring of the window');
});

test('own-PDF wording quote contains "30 days" when the question asks about it and the window is 600 characters', () => {
  const filler = 'Definitions and general conditions of the schedule are printed here for every insured member of the policy. ';
  const window = (filler.repeat(4) + 'Claims must be notified within 30 days of discharge from the hospital. ' + filler.repeat(3)).slice(0, 600);
  assert.equal(window.length, 600);
  assert.ok(window.indexOf('30 days') > 400, String(window.indexOf('30 days')));
  const { card } = buildTurnCardDraft({ status: 'evidence_found', text: 'Claims are notified within 30 days.', wording: [{ ...clause, text: window }], focus: ['notif', 'claim', '30'] });
  const quote = card.sources[0].quote;
  assert.ok(quote.includes('30 days'), quote);
  assert.ok(quote.length <= ANSWER_CARD_LIMITS.quote);
  assert.ok(window.includes(quote));
});

test('question terms absent from the window: the quote falls back to the window start and the card is still released', () => {
  const filler = 'Definitions and general conditions of the schedule are printed here for every insured member of the policy. ';
  const window = filler.repeat(5).trim();
  const r = guardTurnAnswer({ status: 'evidence_found', text: 'The wording is listed in the schedule.', wording: [{ ...clause, text: window }], focus: ['maternity', 'zzzz'] });
  assert.equal(r.released, true, JSON.stringify(r.failedChecks));
  assert.equal(r.card.sources[0].quote, quoteFrom(window));
});

test('a fact source still quotes its first characters, whatever the focus', () => {
  const longQuote = `Room rent: Rs 5,000 per day. ${'Further conditions apply to this benefit under the schedule. '.repeat(6)}Maternity cover is excluded.`;
  const { card } = buildTurnCardDraft({ status: 'evidence_found', text: 'Room rent is Rs 5,000 per day.', facts: [{ ...fact, quote: longQuote }], focus: ['maternity'] });
  assert.equal(card.sources[0].quote, quoteFrom(longQuote));
});

// The lead and the claim line come from the final card verdict, built by code.
const verdictTurn = (verdict, over = {}) => ({
  status: 'evidence_found', text: 'Your policy has a waiting period of 24 months.', wording: [clause],
  ruleResults: [{ ruleResultId: 'rule-1', verdict, values: [], inputs: [] }], ...over,
});

test('lead: the answer starts with the lead of the final card verdict, for every verdict but unknown', () => {
  for (const verdict of ANSWER_CARD_VERDICTS.filter(item => item !== 'unknown')) {
    const { card } = buildTurnCardDraft(verdictTurn(verdict, { verdictLead: true }));
    assert.equal(card.verdict, verdict);
    assert.equal(card.answer, `${ANSWER_CARD_VERDICT_LEADS[verdict]} Your policy has a waiting period of 24 months.`, verdict);
    assert.equal(card.headline, 'Your policy has a waiting period of 24 months.', 'the headline never holds the lead');
    assert.equal(Object.hasOwn(card, 'claimNote'), false);
  }
});

test('lead: no lead on an unknown card, whatever the caller asked for', () => {
  const { card } = buildTurnCardDraft({ status: 'evidence_found', text: 'Your policy has a waiting period of 24 months.', wording: [clause], verdictLead: true, claimNote: true });
  assert.equal(card.verdict, 'unknown');
  assert.equal(card.answer, 'Your policy has a waiting period of 24 months.');
  assert.equal(Object.hasOwn(card, 'claimNote'), false);
  const notFound = buildTurnCardDraft({ status: 'unknown', text: 'The documents do not say.', verdictLead: true, claimNote: true, ruleResults: [{ ruleResultId: 'rule-1', verdict: 'covered', values: [], inputs: [] }] });
  assert.equal(notFound.card.verdict, 'unknown');
  assert.equal(notFound.card.answer, 'The documents do not say.');
});

test('lead off and claimNote off: the card keeps its exact shape (no claimNote key, no lead)', () => {
  const plain = buildTurnCardDraft(verdictTurn('depends')).card;
  const withFalse = buildTurnCardDraft(verdictTurn('depends', { verdictLead: false, claimNote: false })).card;
  assert.deepEqual(withFalse, plain);
  assert.equal(plain.answer, 'Your policy has a waiting period of 24 months.');
  assert.equal(Object.hasOwn(plain, 'claimNote'), false);
});

test('claimNote: the fixed line is on the card and ends the answer, after the lead', () => {
  const { card } = buildTurnCardDraft(verdictTurn('depends', { verdictLead: true, claimNote: true }));
  assert.equal(card.claimNote, FINAL_CLAIM_DECISION_LINE);
  assert.equal(card.answer, `${ANSWER_CARD_VERDICT_LEADS.depends} Your policy has a waiting period of 24 months.\n\n${FINAL_CLAIM_DECISION_LINE}`);
  assert.equal(validateAnswerCardShape(card).valid, true);
  const noLead = buildTurnCardDraft(verdictTurn('depends', { claimNote: true })).card;
  assert.equal(noLead.answer, `Your policy has a waiting period of 24 months.\n\n${FINAL_CLAIM_DECISION_LINE}`);
});

test('lead and claim line pass the guard and reach the released card', () => {
  const r = guardTurnAnswer(verdictTurn('depends', { verdictLead: true, claimNote: true }));
  assert.equal(r.released, true, JSON.stringify(r.failedChecks));
  assert.ok(r.card.answer.startsWith('Depends - check with your insurer. '));
  assert.ok(r.card.answer.endsWith(FINAL_CLAIM_DECISION_LINE));
  assert.equal(r.card.claimNote, FINAL_CLAIM_DECISION_LINE);
  // A headline retry (the model headline is refused) keeps both options.
  const retried = guardTurnAnswer(verdictTurn('depends', { verdictLead: true, claimNote: true, headline: 'Your claim will be paid in full.' }));
  assert.equal(retried.released, true, JSON.stringify(retried.failedChecks));
  assert.ok(retried.card.answer.startsWith('Depends - check with your insurer. '));
  assert.equal(retried.card.claimNote, FINAL_CLAIM_DECISION_LINE);
});

// #736: the explanation cut never leaves a bare number (its unit cut off), which the guard would read as money and drop the card for.
const PED_LEAD = 'Mother (Sunita Verma): Diabetes Mellitus is listed on your policy schedule as a pre-existing condition. Its waiting period has not ended: cover for it starts on 31 Mar 2028.';
const PED_BLOCK = 'What we know about this illness on your policy:\nMother (Sunita Verma): Diabetes Mellitus - PED wait 1095 days, covered from 31 Mar 2028.';
const cardSourceBase = async () => {
  // Base copy of the module (before the repair) with its imports made absolute, so R2 and R3 compare against real base output.
  const { execFileSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join, resolve } = await import('node:path');
  const { pathToFileURL } = await import('node:url');
  const source = execFileSync('git', ['show', 'ad3f86f8:src/backend/services/chat-answer-card.js'], { encoding: 'utf8' });
  const dir = mkdtempSync(join(tmpdir(), 'card-base-'));
  const fixed = source.replace(/from '(\.\.?\/[^']+)'/g, (_, rel) => `from '${pathToFileURL(resolve('src/backend/services', rel)).href}'`);
  const file = join(dir, 'chat-answer-card-base.mjs');
  writeFileSync(file, fixed);
  return import(pathToFileURL(file).href);
};

test('R1: the PED lead shape is cut at a sentence end, with no bare trailing number, and the card is released', () => {
  const text = `${PED_LEAD}\n\n${PED_BLOCK}`;
  const { explanation } = splitAnswerText(text);
  assert.ok(explanation.length <= ANSWER_CARD_LIMITS.explanation);
  assert.match(explanation, /2028\.$/);
  assert.doesNotMatch(explanation, /\d$/);
  const r = guardTurnAnswer({ status: 'evidence_found', text, wording: [{ documentId: 'household-memory', page: null, ref: 'ped:1', tier: 'user_declaration', text }] });
  assert.equal(r.released, true, JSON.stringify(r.failedChecks));
});

test('R2/R3: a cut that does not end in a number, and a short text ending in a number, equal the base output', async () => {
  const base = await cardSourceBase();
  const words = 'Listed surgeries are covered only after the waiting period named in the policy schedule has ended for the insured person. '.repeat(5);
  for (const text of [`First sentence here. ${words}`, 'Wait is stated. The limit is 5000', 'Short. Plan year 2028']) {
    assert.equal(splitAnswerText(text).explanation, base.splitAnswerText(text).explanation, text);
    assert.equal(splitAnswerText(text).headline, base.splitAnswerText(text).headline, text);
  }
});

test('R1b: without a sentence end in the window the dangling number and its separator are dropped', () => {
  const text = `Headline sentence here. ${'word '.repeat(54)}PED wait 1095 days`;
  const { explanation } = splitAnswerText(text);
  assert.doesNotMatch(explanation, /\d$/);
  assert.ok(explanation.length <= ANSWER_CARD_LIMITS.explanation);
});

test('R4: a made-up number earlier in the kept text still fails number_grounded', () => {
  const text = `${PED_LEAD.replace('31 Mar 2028', '31 Mar 2031')}\n\n${PED_BLOCK}`;
  const wording = [{ documentId: 'household-memory', page: null, ref: 'ped:1', tier: 'user_declaration', text: `${PED_LEAD}\n${PED_BLOCK}` }];
  const r = guardTurnAnswer({ status: 'evidence_found', text, wording });
  assert.equal(r.released, false);
});

// #743 review round 1: the repair touches only cuts that end on a bare number; dates and money stay as cut.
// Builds a text whose explanation window (after the headline) ends exactly after `ending`, with `rest` following.
const cutEndingWith = (ending, rest) => {
  const headline = 'Headline sentence here.';
  // quoteFrom drops the last, partial word of the window, so the window is made to end inside the word "and" that follows `ending`.
  const room = ANSWER_CARD_LIMITS.explanation - ending.length - 4;
  // Words of 4 letters, the last one padded with letters so the filler is exactly `room` long and never ends on a space.
  const filler = 'word '.repeat(Math.ceil(room / 5)).slice(0, room).replace(/ $/, 'x');
  return `${headline} ${filler} ${ending} and${rest}`;
};

test('R5: a cut that ends right after a full date with its period is unchanged', () => {
  const text = cutEndingWith('Cover starts on 17 Jun 2029.', ' more text follows here.');
  assert.match(splitAnswerText(text).explanation, /17 Jun 2029\.$/);
});

test('R6: a cut that ends on a date with no period and no earlier sentence is unchanged', () => {
  const text = cutEndingWith('cover starts on 17 Jun 2029', ' more words follow.');
  assert.match(splitAnswerText(text).explanation, /17 Jun 2029$/);
});

test('R7: a cut ending on "Rs. 5000" with no better boundary is left as cut', () => {
  const text = cutEndingWith('Paid up to Rs. 5000', ' more words follow.');
  assert.match(splitAnswerText(text).explanation, /Rs\. 5000$/);
});

test('R8: an explanation that is only a bare number is not emptied', () => {
  const text = `Headline sentence here. ${'1095'}`;
  assert.equal(splitAnswerText(text).explanation, '1095');
});

test('R9: the PED wait cut still repairs to the last sentence end', () => {
  const text = `${PED_LEAD}\n\n${PED_BLOCK}`;
  assert.match(splitAnswerText(text).explanation, /2028\.$/);
});
