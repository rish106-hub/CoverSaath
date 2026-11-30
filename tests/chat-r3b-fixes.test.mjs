// R3 fix round B (T3.R3b): the model headline is shown only when its numbers are grounded (N10), and a member-table answer is sourced as a
// declaration, not as printed text, with its rule result and conditions at the guard (S6). Synthetic data only; no server, no model call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTurnCardDraft, guardTurnAnswer } from '../src/backend/services/chat-answer-card.js';

const clause = { documentId: 'doc-1', page: 4, ref: 'clause:room', tier: 'own_pdf', text: 'Room rent is limited to 1% of the sum insured per day.' };
const base = { status: 'evidence_found', text: 'Room rent is limited to 1% of the sum insured per day. ICU has no cap.', wording: [clause] };

test('N10: a model headline whose numbers are in the answer is the card headline', () => {
  const released = guardTurnAnswer({ ...base, headline: 'Room rent: 1% of sum insured per day' });
  assert.equal(released.released, true, JSON.stringify(released.failedChecks));
  assert.equal(released.card.headline, 'Room rent: 1% of sum insured per day');
});

test('N10: a model headline with a number found nowhere is dropped, the first sentence stands, and the card is still released', () => {
  const draft = buildTurnCardDraft({ ...base, headline: 'Room rent: 2% of sum insured per day' });
  assert.equal(draft.card.headline, 'Room rent is limited to 1% of the sum insured per day.');
  assert.equal(guardTurnAnswer({ ...base, headline: 'Room rent: 2% of sum insured per day' }).released, true);
});

test('N10: a headline over the card limit, an empty headline and no headline all fall back to the first sentence', () => {
  for (const headline of ['H'.repeat(91), '   ', null, undefined]) assert.equal(buildTurnCardDraft({ ...base, headline }).card.headline, 'Room rent is limited to 1% of the sum insured per day.');
});

test('N10: a headline the guard refuses does not drop the card; the first sentence is used instead', () => {
  const released = guardTurnAnswer({ ...base, headline: 'Your claim will be paid in full' });
  assert.equal(released.released, true, JSON.stringify(released.failedChecks));
  assert.equal(released.card.headline, 'Room rent is limited to 1% of the sum insured per day.');
});

// S6: the lines code writes from the member table (pedWaitingFor-shaped result for a synthetic member).
const pedRule = {
  ruleResultId: 'ped_waiting:decl-1', verdict: 'depends', state: 'waiting', coveredFrom: '2028-03-31',
  values: [{ kind: 'duration_days', value: 1095 }, { kind: 'date', value: '2028-03-31' }],
  inputs: [{ factId: 'fact-ped', status: 'reviewed_reference' }],
};
const memberLine = { id: 'member-answer:1', text: 'Mother (Sunita): Diabetes Mellitus - PED wait 1095 days, covered from 31 Mar 2028.' };
const memberTurn = {
  status: 'evidence_found', text: memberLine.text,
  wording: [{ documentId: 'household-memory', page: null, ref: memberLine.id, text: memberLine.text, tier: 'user_declaration' }],
  ruleResults: [pedRule],
  conditions: [{ kind: 'waiting_period', text: 'PED wait 1095 days, covered from 31 Mar 2028', ruleResultId: pedRule.ruleResultId, ref: memberLine.id }],
};

test('S6: a computed PED date card has no own_pdf source, no "As printed" label, and its rule result and condition reach the guard', () => {
  const released = guardTurnAnswer(memberTurn);
  assert.equal(released.released, true, JSON.stringify(released.failedChecks));
  assert.ok(released.card.sources.length > 0);
  assert.ok(released.card.sources.every(source => source.tier === 'user_declaration'), JSON.stringify(released.card.sources));
  assert.ok(released.card.sources.every(source => !/as printed/i.test(source.label ?? '')));
  assert.equal(released.card.ruleResultId, 'ped_waiting:decl-1');
  assert.equal(released.card.conditions.length, 1);
  assert.deepEqual(released.card.conditions[0].sourceIds, [released.card.sources[0].id]);
});

test('S6: the same line labelled own_pdf carried "As printed"; without the rule result the card has no verdict to show', () => {
  const asPrinted = buildTurnCardDraft({ ...memberTurn, wording: [{ ...memberTurn.wording[0], tier: 'own_pdf' }] }).card;
  assert.match(asPrinted.sources[0].label, /printed/i);
  assert.equal(buildTurnCardDraft({ ...memberTurn, ruleResults: [] }).card.verdict, 'unknown');
  assert.equal(buildTurnCardDraft(memberTurn).card.verdict, 'depends');
});

test('S6: a condition that names no wording item on the card is left out instead of dropping the card', () => {
  const released = guardTurnAnswer({ ...memberTurn, conditions: [{ ...memberTurn.conditions[0], ref: 'member-answer:99' }] });
  assert.equal(released.released, true);
  assert.deepEqual(released.card.conditions, []);
});
