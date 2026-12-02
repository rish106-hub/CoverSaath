import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { at, insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { ProviderCallRepository } from '../src/backend/repositories/index.js';
import { createModelRouter } from '../src/integrations/index.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { turnOutcome } from '../src/backend/services/chat-turn-outcome.js';
import { CHAT_ANSWER_FALLBACKS, CHAT_DECLINE_KINDS } from '../src/contracts/chat.js';
import { CHAT_SCHEMA_FIELDS } from '../src/features/ai-analysis/gateway-contract.js';
import { ANSWER_CARD_VERDICTS } from '../src/contracts/answer-card.js';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';

// S5a: the closed outcome (verdict, fallback kind and detail) stored on every assistant turn (migration 080). Pure rule, drift against the
// SQL CHECK lists, and the stored rows read back after real turns through the chat service on the synthetic family. Needs PostgreSQL for the
// stored-row cases (TEST_DATABASE_URL); the pure and drift cases do not.

const opts = postgresTestOptions();
const MIGRATION = readFileSync(new URL('../src/backend/database/postgres/migrations/080_chat_turn_outcome.sql', import.meta.url), 'utf8');
const listAfter = pattern => [...MIGRATION.match(pattern)[1].matchAll(/'([a-z_]+)'/g)].map(match => match[1]);

// ---- pure ----
test('turnOutcome: every decline kind read from the contract is a decline with that detail', () => {
  for (const kind of CHAT_DECLINE_KINDS) assert.deepEqual({ ...turnOutcome({ declineKind: kind }) }, { kind: 'decline', detail: kind });
});

test('turnOutcome: every schema field read from the contract is invalid_schema with that detail; an unknown field has a null detail', () => {
  for (const field of CHAT_SCHEMA_FIELDS) {
    assert.deepEqual({ ...turnOutcome({ model: { failed: 'provider_failure', errorCode: 'invalid_schema', schemaField: field } }) }, { kind: 'invalid_schema', detail: field });
    assert.deepEqual({ ...turnOutcome({ model: { failed: 'invalid_schema', schemaField: field } }) }, { kind: 'invalid_schema', detail: field });
  }
  assert.deepEqual({ ...turnOutcome({ model: { failed: 'provider_failure', errorCode: 'invalid_schema', schemaField: 'not_a_check' } }) }, { kind: 'invalid_schema', detail: null });
  assert.deepEqual({ ...turnOutcome({ model: { failed: 'provider_failure', errorCode: 'invalid_schema' } }) }, { kind: 'invalid_schema', detail: null });
});

test('turnOutcome: one row for each other kind', () => {
  const kind = input => turnOutcome(input).kind;
  assert.equal(kind({ guardReleased: false }), 'guard_dropped');
  assert.equal(kind({ modelStatus: 'model_unknown', model: { calls: 1 } }), 'model_unknown');
  assert.equal(kind({ modelStatus: 'no_citation' }), 'model_uncited');
  assert.equal(kind({ model: { failed: 'off_topic_citation' } }), 'model_uncited');
  assert.equal(kind({ model: { failed: 'provider_failure' } }), 'model_error');
  assert.equal(kind({ model: { failed: 'budget_refused' } }), 'model_error');
  assert.equal(kind({ status: 'unknown' }), 'not_found');
  assert.equal(kind({ status: 'evidence_found' }), 'none');
  assert.equal(kind({}), 'none');
  assert.equal(kind({ modelStatus: 'model_unknown', model: { calls: 0 } }), 'none', 'a model_unknown that never called the model is not counted as one');
  for (const result of CHAT_ANSWER_FALLBACKS) assert.ok(typeof result === 'string');
});

test('turnOutcome: precedence, a decline beats a model failure and a guard drop beats model_unknown', () => {
  assert.equal(turnOutcome({ declineKind: 'claim_decision', model: { failed: 'provider_failure' }, guardReleased: false, status: 'unknown' }).kind, 'decline');
  assert.equal(turnOutcome({ guardReleased: false, modelStatus: 'model_unknown', model: { calls: 2 } }).kind, 'guard_dropped');
  assert.equal(turnOutcome({ modelStatus: 'model_unknown', model: { calls: 1, failed: 'invalid_schema' } }).kind, 'model_unknown');
});

test('turnOutcome: an out-of-set result throws a TypeError', () => {
  assert.throws(() => turnOutcome({ declineKind: 'made_up' }), TypeError);
});

test('drift: the IN-lists of migration 080 equal the contract lists exactly', () => {
  assert.deepEqual(listAfter(/verdict IS NULL OR verdict IN \(([^)]*)\)/), [...ANSWER_CARD_VERDICTS]);
  assert.deepEqual(listAfter(/fallback_kind IS NULL OR fallback_kind IN \(([^)]*)\)/), [...CHAT_ANSWER_FALLBACKS]);
  assert.deepEqual(listAfter(/fallback_kind = 'decline' AND fallback_detail IS NOT NULL AND fallback_detail IN \(([^)]*)\)/), [...CHAT_DECLINE_KINDS]);
  assert.deepEqual(listAfter(/fallback_kind = 'invalid_schema' AND \(fallback_detail IS NULL OR fallback_detail IN \(([^)]*)\)/), [...CHAT_SCHEMA_FIELDS]);
});

// ---- stored rows through the real chat service ----
const ENV = {
  HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', CHAT_MODEL_ENABLED: 'false', MODEL_PROVIDERS: 'anthropic,voyage',
  ANTHROPIC_API_KEY: 'test-key-not-real', ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15',
  ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
  VOYAGE_API_KEY: 'test-voyage-key-not-real', VOYAGE_INPUT_USD_PER_MILLION: '0.06',
};
const unknownAgent = () => () => ({ async generate() { return { output: { ...V6_FIELDS, status: 'unknown', answer: 'No model answer.', factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } }; } });

async function scenario(t, { env: override = {}, facts = true, agent = null, failWith = null } = {}) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  a.profileGrant = 'pi-a'; a.coverageGrant = 'cr-a';
  await insert(handle.pool, 'consent_grants', { id: a.profileGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(handle.pool, 'consent_grants', { id: a.coverageGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-a-anthropic', consent_grant_id: a.coverageGrant, resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient: 'anthropic' });
  const env = { ...ENV, ...override };
  const real = createChatModelGateway({
    env, router: createModelRouter({ env }), providerCalls: new ProviderCallRepository(db), budgetFor: createHouseholdDayBudget({ maxUsd: 1 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent: agent ?? unknownAgent(), embedClientFor: () => ({ model: 'voyage-3.5', async embed() { throw new Error('no embedding'); } }),
  });
  // A gateway that throws the given coded error from the routed call (the typed failure the real chain would raise).
  const gateway = failWith ? { ...real, callRouted: async () => { throw Object.assign(new Error('provider failed'), failWith); } } : real;
  const services = createBackendServices(db, { env, modelGateway: gateway });
  await insert(handle.pool, 'policy_profiles', { id: 'profile-a', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported',
    policy_name_enc: 'enc2.k1.AAAA.BBBB.CCCC', policy_name_state: 'reported', confirmation_source: 'user_statement', confirmed_at: at, confirmed_by_adult_id: a.adult });
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  if (facts) {
    await services.memoryFacts.insertFact({
      householdId: a.household, holdingId: holding.id, factKey: 'room_rent_limit', tier: 'ida_wording', status: 'reviewed_reference', value: { value: { amountMinor: 500_000 }, alternatives: [] }, consentGrantId: a.coverageGrant,
      provenance: { sourceDocumentId: a.document }, referenceRef: { refId: 'ref-1', cacheKey: 'cache-1', version: '1', quote: 'as published' },
    });
  }
  const ask = async message => {
    const thread = (await services.chatV1.createThread({ principal: { adultId: a.adult }, body: { household_id: a.household, holding_id: holding.id } })).thread;
    const out = [];
    const run = await services.chatV1.startTurn({ principal: { adultId: a.adult }, threadId: thread.id, body: { message } });
    await run.run((event, data) => out.push([event, data]));
    const frames = out.filter(([event]) => event !== 'heartbeat');
    const rows = await db.many('SELECT role, verdict, fallback_kind, fallback_detail FROM chat_turns WHERE thread_id = ? ORDER BY turn_index', [thread.id]);
    return { frames, answer: frames.find(([event]) => event === 'answer')?.[1], user: rows[0], stored: rows[1] };
  };
  return { ...fresh, services, a, holding, ask };
}

test('claim decision question stores decline / claim_decision', opts, async t => {
  const { ask } = await scenario(t);
  const { stored } = await ask('Will my claim be approved?');
  assert.equal(stored.role, 'assistant');
  assert.deepEqual([stored.fallback_kind, stored.fallback_detail], ['decline', 'claim_decision']);
});

test('phone number question stores decline / personal_data', opts, async t => {
  const { ask } = await scenario(t);
  const { stored } = await ask('What is my phone number?');
  assert.deepEqual([stored.fallback_kind, stored.fallback_detail], ['decline', 'personal_data']);
});

test('stored fact question stores none, with the verdict equal to the emitted card verdict, and adds no wire key', opts, async t => {
  const { ask } = await scenario(t);
  const { answer, stored, frames } = await ask('what is the room rent limit?');
  assert.equal(answer.status, 'evidence_found');
  assert.deepEqual([stored.fallback_kind, stored.fallback_detail], ['none', null]);
  assert.equal(stored.verdict, answer.card.verdict);
  // Wire identity: the outcome is never on the stream (meta or answer), it lives on the stored turn only.
  for (const [event, data] of frames) {
    for (const key of ['fallback_kind', 'fallback_detail', 'fallback', 'verdict', 'nps_due']) assert.ok(!(key in data), `${event} carries no ${key}`);
  }
});

test('gateway status unknown stores model_unknown', opts, async t => {
  const { ask } = await scenario(t, { env: { CHAT_MODEL_ENABLED: 'true' } });
  const { answer, stored } = await ask('what is the room rent limit?');
  assert.equal(answer.model_status, 'model_unknown');
  assert.deepEqual([stored.fallback_kind, stored.fallback_detail], ['model_unknown', null]);
});

test('gateway invalid_schema failure stores invalid_schema / answer_sentences', opts, async t => {
  const { ask } = await scenario(t, { env: { CHAT_MODEL_ENABLED: 'true' }, failWith: { code: 'provider_failure', errorCode: 'invalid_schema', schemaField: 'answer_sentences' } });
  const { stored } = await ask('what is the room rent limit?');
  assert.deepEqual([stored.fallback_kind, stored.fallback_detail], ['invalid_schema', 'answer_sentences']);
});

test('gateway timeout failure stores model_error', opts, async t => {
  const { ask } = await scenario(t, { env: { CHAT_MODEL_ENABLED: 'true' }, failWith: { code: 'provider_failure', errorClass: 'timeout' } });
  const { stored } = await ask('what is the room rent limit?');
  assert.deepEqual([stored.fallback_kind, stored.fallback_detail], ['model_error', null]);
});

test('nothing relevant stores not_found', opts, async t => {
  const { ask } = await scenario(t, { facts: false });
  const { answer, stored } = await ask('what is the room rent limit?');
  assert.equal(answer.status, 'unknown');
  assert.deepEqual([stored.fallback_kind, stored.fallback_detail], ['not_found', null]);
});

test('user turn stores NULL for all three outcome columns', opts, async t => {
  const { ask } = await scenario(t);
  const { user } = await ask('what is the room rent limit?');
  assert.equal(user.role, 'user');
  assert.deepEqual([user.verdict, user.fallback_kind, user.fallback_detail], [null, null, null]);
});

test('appendExchange without the new fields stores NULL, and an invalid outcome is refused before the insert', opts, async t => {
  const { services, db, a } = await scenario(t);
  const thread = (await services.chatV1.createThread({ principal: { adultId: a.adult }, body: { household_id: a.household } })).thread;
  const repo = services.chatRepository ?? null;
  assert.ok(repo, 'the chat repository is exposed on the services');
  const base = { householdId: a.household, threadId: thread.id, user: { text: 'q' }, trace: { mode: 'facts_only' } };
  const legacy = await repo.appendExchange({ ...base, assistant: { text: 'a', answerSource: 'deterministic' } });
  const row = await db.one('SELECT verdict, fallback_kind, fallback_detail FROM chat_turns WHERE id = ?', [legacy.assistantTurnId]);
  assert.deepEqual([row.verdict, row.fallback_kind, row.fallback_detail], [null, null, null]);
  for (const assistant of [
    { verdict: 'maybe', fallbackKind: 'none', fallbackDetail: null }, { verdict: 'covered', fallbackKind: 'decline', fallbackDetail: null },
    { verdict: 'covered', fallbackKind: 'none', fallbackDetail: 'keys' }, { verdict: 'covered', fallbackKind: 'made_up', fallbackDetail: null },
  ]) await assert.rejects(repo.appendExchange({ ...base, assistant: { text: 'a', answerSource: 'deterministic', ...assistant } }), { code: 'INVALID_REQUEST' });
});
