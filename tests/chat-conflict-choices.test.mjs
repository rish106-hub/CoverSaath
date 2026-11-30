import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { at, insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { ANSWER_CARD_LIMITS, ANSWER_CARD_CONTRACT, isValidChoice, validateAnswerCardShape } from '../src/contracts/answer-card.js';
import { buildTurnCardDraft } from '../src/backend/services/chat-answer-card.js';
import { buildDeterministicAnswer } from '../src/features/insurance-rules/chat-answer.js';

// T3.6c: an open conflict ends in an owner choice. The card for a question about a key with an open conflict carries one choice per
// reading ({ conflictId, factId, label, page }), read from the holding's conflict record; the factId is accepted by the resolve
// service behind POST /api/v1/holdings/{id}/conflicts/{cid}/resolve; after resolving, the same question answers with the chosen
// value and no choices. Synthetic data only, no model call. Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const ENV = { HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', CHAT_MODEL_ENABLED: 'false' };

const validChoice = { conflictId: 'c-1', factId: 'f-1', label: '10% (from the insurer\'s wording)', page: 4 };

test('contract: choices are optional, at most 4, exact keys, label at most 60, page integer or null', () => {
  const base = { contract: ANSWER_CARD_CONTRACT, status: 'unknown', verdict: 'unknown', headline: 'x', explanation: '', answer: 'x', legalReview: 'pending' };
  assert.deepEqual(validateAnswerCardShape(base), { valid: true, errors: [] });
  assert.equal(validateAnswerCardShape({ ...base, choices: [validChoice, { ...validChoice, factId: 'f-2', page: null }] }).valid, true);
  assert.equal(ANSWER_CARD_LIMITS.choices, 4);
  const five = Array.from({ length: 5 }, (_, index) => ({ ...validChoice, factId: `f-${index}` }));
  assert.deepEqual(validateAnswerCardShape({ ...base, choices: five }).errors, ['choices_too_many']);
  for (const bad of [{ ...validChoice, extra: 1 }, { ...validChoice, label: 'x'.repeat(61) }, { ...validChoice, label: '' }, { ...validChoice, page: 0 }, { ...validChoice, page: 1.5 }, { ...validChoice, factId: '' }, { conflictId: 'c', factId: 'f', label: 'l' }]) {
    assert.equal(isValidChoice(bad), false, JSON.stringify(bad));
    assert.equal(validateAnswerCardShape({ ...base, choices: [bad] }).valid, false);
  }
  assert.deepEqual(validateAnswerCardShape({ ...base, choices: 'x' }).errors, ['choices']);
});

test('card draft: valid choices ride on the card (two or more), invalid ones are dropped, a lone choice is not a choice', () => {
  const draft = choices => buildTurnCardDraft({ status: 'unknown', text: 'Two readings disagree.', choices }).card;
  assert.equal(draft([validChoice, { ...validChoice, factId: 'f-2' }]).choices.length, 2);
  assert.equal(draft([validChoice, { ...validChoice, factId: 'f-2', extra: 1 }]).choices, undefined);
  assert.equal(draft([validChoice]).choices, undefined);
  assert.equal(Object.hasOwn(draft([]), 'choices'), false);
});

test('chat answer: the conflict branch names the keys it asks the owner to settle', () => {
  const answer = buildDeterministicAnswer({ intent: 'fact_lookup', factKeys: ['copay_percent'], primaryKeys: ['copay_percent'], facts: [], conflictKeys: new Set(['copay_percent']) });
  assert.deepEqual(answer.shownConflictKeys, ['copay_percent']);
  assert.match(answer.text, /choose which is right/);
});

async function scenario(t) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  await insert(handle.pool, 'consent_grants', { id: 'cr-a', household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  const services = createBackendServices(db, { env: ENV });
  await insert(handle.pool, 'policy_profiles', { id: 'profile-a', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported',
    policy_name_enc: 'enc2.k1.AAAA.BBBB.CCCC', policy_name_state: 'reported', confirmation_source: 'user_statement', confirmed_at: at, confirmed_by_adult_id: a.adult });
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'conflicts' WHERE id = $1", [holding.id]);
  // Two current readings of the co-payment that disagree: the insurer's wording says 10%, the owner's own document says 20%.
  const reading = async (tier, bp) => (await services.memoryFacts.insertFact({
    householdId: a.household, holdingId: holding.id, factKey: 'copay_percent', tier, status: 'conflicting', value: { value: null, alternatives: [{ bp }] },
    consentGrantId: 'cr-a',
    ...(tier === 'ida_wording'
      ? { provenance: { sourceDocumentId: a.document }, referenceRef: { refId: 'ref-1', cacheKey: 'cache-1', version: '1', quote: 'A co-payment applies to every claim.' } }
      : { provenance: { sourceDocumentId: a.document, sourcePageId: a.page } }),
  })).fact.id;
  const insurerReading = await reading('ida_wording', 1000);
  const ownReading = await reading('own_pdf', 2000);
  await insert(handle.pool, 'memory_conflicts', { id: 'conflict-copay', household_id: a.household, holding_id: holding.id, fact_key: 'copay_percent', reason: 'own_vs_insurer',
    candidate_fact_ids: [insurerReading, ownReading], resolution: 'pending', created_at: at });
  const turn = async threadId => {
    const out = [];
    const run = await services.chatV1.startTurn({ principal: { adultId: a.adult }, threadId, body: { message: 'what is my co-payment?' } });
    await run.run((event, data) => out.push([event, data]));
    return out.find(([event]) => event === 'answer')[1];
  };
  const thread = (await services.chatV1.createThread({ principal: { adultId: a.adult }, body: { household_id: a.household, holding_id: holding.id } })).thread;
  return { ...fresh, a, services, holding, insurerReading, ownReading, turn, threadId: thread.id };
}

test('conflict question: card carries one choice per reading; each factId resolves; the next answer has the chosen value and no choices', opts, async t => {
  const s = await scenario(t);
  const first = await s.turn(s.threadId);
  assert.equal(first.card.contract, ANSWER_CARD_CONTRACT);
  assert.match(first.answer, /choose which is right/);
  assert.doesNotMatch(JSON.stringify(first), /check with (the|your) insurer/i);
  assert.equal(first.card.choices.length, 2);
  assert.deepEqual(first.card.choices.map(choice => choice.factId).sort(), [s.insurerReading, s.ownReading].sort());
  assert.ok(first.card.choices.every(choice => choice.conflictId === 'conflict-copay' && choice.label.length <= 60 && isValidChoice(choice)));
  assert.deepEqual(first.card.choices.map(choice => choice.label.match(/\d+%/)?.[0]).sort(), ['10%', '20%']);

  // Every offered factId is a candidate the resolve service accepts; one that is not offered is refused.
  await assert.rejects(s.services.holdings.resolveConflict({ holding: s.holding, conflictId: 'conflict-copay', adultId: s.a.adult, body: { chosenFactId: 'mfact-not-offered' } }), { code: 'MEMORY_CONFLICT_CHOICE_INVALID' });
  const chosen = first.card.choices.find(choice => choice.label.includes('20%'));
  const resolved = await s.services.holdings.resolveConflict({ holding: s.holding, conflictId: chosen.conflictId, adultId: s.a.adult, body: { chosenFactId: chosen.factId } });
  assert.equal(resolved.status, 'user_confirmed');

  const second = await s.turn(s.threadId);
  assert.match(second.answer, /20%/);
  assert.equal(second.card.choices, undefined);
});
