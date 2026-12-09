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
import { ANSWER_CARD_VERDICTS, ANSWER_CARD_LIMIT_CLASSES } from '../src/contracts/answer-card.js';
import { createChatV1Service } from '../src/backend/services/chat-v1-service.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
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
    const rows = await db.many('SELECT role, verdict, fallback_kind, fallback_detail, limit_class FROM chat_turns WHERE thread_id = ? ORDER BY turn_index', [thread.id]);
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

// #578 (migration 090): the card's limit class is stored beside the verdict so a room-rent "No limit" turn is counted as a limit answer.
// Service rows run the real chat v1 service over a synthetic wording pack with a recording repository, so what the service passes to
// appendExchange is read directly (the shared clause-verdict harness stubs appendExchange away).
const LIMIT_ASK = 'Is there a limit on room rent? How much per day?';
const LIMIT_NONE_LINE = 'Room rent: Actuals up to Sum Insured';
const LIMIT_CAP_LINE = 'Room Rent, Boarding and Nursing Expenses as provided by the Hospital are payable up to 2% of the sum insured per day.';
const FILLER_PAGE = { pageNumber: 1, text: 'Section A. Definitions.\nHospital means an institution with at least ten inpatient beds.\nSection B. General conditions apply to every claim.' };
async function recordedLimitTurn({ question = LIMIT_ASK, pages, answer, pick }) {
  const HOUSEHOLD = 'hh-578'; const HOLDING = 'hold-578'; const DOCUMENT = 'doc-578'; const VERSION_ID = 'ver_578';
  const pack = {
    packVersion: 'f'.repeat(64), product: { productId: 'prod_578' }, version: { versionId: VERSION_ID },
    documents: [{ documentId: `doc_${VERSION_ID}`, sha256: 'd'.repeat(64), pages: pages.map(page => ({ pageNumber: page.pageNumber, pageSha256: 'a'.repeat(64) })) }],
    chunks: pages.map((page, index) => ({ id: `doc_${VERSION_ID}:p${page.pageNumber}:c${index}`, documentId: `doc_${VERSION_ID}`, pageNumber: page.pageNumber, text: page.text })),
  };
  const referenceCache = { async get(key) { return key === packCacheKey('pages', VERSION_ID) ? { body: pack, signature: signatureFor(pack) } : null; } };
  const holdingRepository = {
    async getHolding({ holdingId } = {}) { return { id: holdingId ?? HOLDING, documentId: DOCUMENT }; }, async confirmedNames() { return new Map(); },
    async currentMemory() { return []; }, async ownFactSources() { return new Map(); }, async listConflicts() { return []; },
    async linkedDocuments() { return []; }, async readableDocuments({ documentIds }) { return new Set(documentIds); },
  };
  const env = { ...ENV, REVIEWED_TERMS_ENABLED: 'true', CHAT_CLAUSE_VERDICT_ENABLED: 'true', CHAT_LIMIT_DEPENDS_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', CHAT_VERDICT_ENABLED: 'true', CHAT_ROUTER_ENABLED: 'true', CHAT_QUESTION_BANK_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic' };
  const agent = settings => ({ async generate({ prompt }) {
    if (/canonical_question/.test(String(settings.instructions))) return { output: { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] }, totalUsage: { inputTokens: 50, outputTokens: 10 } };
    const hits = (parseRenderedReference(prompt).payload.facts ?? []).filter(fact => pick.test(String(fact.value)));
    if (hits.length === 0) return { output: { status: 'unknown', headline: 'x', answer: 'The documents do not say.', member: null, evidence: [], factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
    return { output: { status: 'extracted_unverified', headline: 'Answer from the documents.', member: null, evidence: [], answer, factsUsed: hits.map(hit => hit.fact_id) }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
  } });
  const gateway = createChatModelGateway({ env, router: createModelRouter({ env }), providerCalls: null, budgetFor: createHouseholdDayBudget({ maxUsd: 1000 }), loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent: agent });
  const appended = [];
  const service = createChatV1Service({
    chatRepository: {
      async getThread() { return { id: 'thread-578', householdId: HOUSEHOLD, holdingId: HOLDING }; }, async mayReadHoldingFacts() { return true; },
      async recentTurns() { return []; }, async trace() { return { chunkIds: [] }; },
      async appendExchange(input) { appended.push(input.assistant); return { assistantTurnId: 'turn-578' }; },
    },
    holdingRepository, chunks: { async search() { return []; } }, clauses: { async searchClauses() { return []; } },
    database: { async many(sql) { return /'uploaded'/.test(sql) ? [] : /case_id = \?/.test(sql) ? [{ id: DOCUMENT }] : [{ id: HOLDING }]; }, async one() { return { case_id: 'case-578' }; } },
    memory: { async ensureDocumentClauses() {}, async embedQuery() { return null; } }, providerConsent: { async resolve() { return 'grant-578'; }, async require() {} },
    gateway, insurerWording: createInsurerWording({ fssHandoffs: { async linkFor(holdingId) { return holdingId === HOLDING ? { householdId: HOUSEHOLD, versionId: VERSION_ID } : null; } }, referenceCache, holdingRepository }),
    loadKnownIdentifiers: async () => [], env, onEvent: () => {}, clock: () => new Date('2026-12-03T10:00:00.000Z'),
  });
  const events = [];
  const run = await service.startTurn({ principal: { adultId: 'adult-578' }, threadId: 'thread-578', body: { message: question } });
  await run.run((event, data) => events.push([event, data]));
  assert.equal(appended.length, 1, 'one assistant turn stored');
  return { stored: appended[0], card: events.find(([event]) => event === 'answer')?.[1]?.card ?? null };
}

test('L1 a room-rent "no limit" turn stores limitClass none with verdict not_covered', async () => {
  const { stored, card } = await recordedLimitTurn({ pages: [FILLER_PAGE, { pageNumber: 46, text: LIMIT_NONE_LINE }], answer: 'Room rent is paid at actuals.', pick: /Room rent/ });
  assert.equal(card?.limit, 'none', JSON.stringify(card));
  assert.deepEqual([stored.verdict, stored.limitClass], ['not_covered', 'none']);
});

test('L2 a room-rent cap turn stores limitClass applies with verdict covered', async () => {
  const { stored, card } = await recordedLimitTurn({ pages: [FILLER_PAGE, { pageNumber: 4, text: LIMIT_CAP_LINE }], answer: 'Room rent is capped at 2% of the sum insured per day.', pick: /Room Rent/ });
  assert.equal(card?.limit, 'applies', JSON.stringify(card));
  assert.deepEqual([stored.verdict, stored.limitClass], ['covered', 'applies']);
});

test('L3 a turn whose card has no limit class passes limitClass null', async () => {
  const { stored } = await recordedLimitTurn({ question: 'Is cataract surgery covered?', pages: [FILLER_PAGE], answer: 'x', pick: /never-matches/ });
  assert.equal(stored.limitClass, null);
});

test('L3b the stored column is NULL for a non-limit turn and for a user turn', opts, async t => {
  const { ask, db } = await scenario(t);
  const { stored, user } = await ask('what is the room rent limit?');
  assert.equal(stored.limit_class, null);
  assert.equal(user.limit_class, null);
  assert.ok(db);
});

test('L1b the repository stores a valid limit class on the assistant turn', opts, async t => {
  const { services, db, a } = await scenario(t);
  const thread = (await services.chatV1.createThread({ principal: { adultId: a.adult }, body: { household_id: a.household } })).thread;
  const base = { householdId: a.household, threadId: thread.id, user: { text: 'q' }, trace: { mode: 'facts_only' } };
  for (const [limitClass, verdict] of [['none', 'not_covered'], ['applies', 'covered']]) {
    const out = await services.chatRepository.appendExchange({ ...base, assistant: { text: 'a', answerSource: 'deterministic', verdict, fallbackKind: 'none', fallbackDetail: null, limitClass } });
    assert.equal((await db.one('SELECT limit_class FROM chat_turns WHERE id = ?', [out.assistantTurnId])).limit_class, limitClass);
  }
  assert.deepEqual([...ANSWER_CARD_LIMIT_CLASSES], ['applies', 'none']);
});

test('L4 the repository rejects a limit class outside the closed set; L5 rejects a limit class on a verdict that is not covered or not_covered', opts, async t => {
  const { services, a } = await scenario(t);
  const thread = (await services.chatV1.createThread({ principal: { adultId: a.adult }, body: { household_id: a.household } })).thread;
  const base = { householdId: a.household, threadId: thread.id, user: { text: 'q' }, trace: { mode: 'facts_only' } };
  const outcome = { answerSource: 'deterministic', fallbackKind: 'none', fallbackDetail: null };
  await assert.rejects(services.chatRepository.appendExchange({ ...base, assistant: { text: 'a', ...outcome, verdict: 'covered', limitClass: 'maybe' } }), { code: 'INVALID_REQUEST' });
  await assert.rejects(services.chatRepository.appendExchange({ ...base, assistant: { text: 'a', ...outcome, verdict: 'unknown', limitClass: 'none' } }), { code: 'INVALID_REQUEST' });
  // every verdict in the closed set other than covered / not_covered refuses a limit class (read from the contract, not one sample)
  for (const verdict of ANSWER_CARD_VERDICTS.filter(item => !['covered', 'not_covered'].includes(item))) {
    await assert.rejects(services.chatRepository.appendExchange({ ...base, assistant: { text: 'a', ...outcome, verdict, limitClass: 'applies' } }), { code: 'INVALID_REQUEST' }, verdict);
  }
});

test('L6 the database CHECK rejects a raw insert of limit_class none with verdict unknown', opts, async t => {
  const { handle } = await scenario(t);
  const world = await seedWorld(handle.pool, 'b');
  await insert(handle.pool, 'chat_threads', { id: 't-b', household_id: world.household, created_by_adult_id: world.adult });
  await assert.rejects(insert(handle.pool, 'chat_turns', { id: 'u-limit-unknown', household_id: world.household, thread_id: 't-b', turn_index: 1, role: 'assistant', verdict: 'unknown', fallback_kind: 'none', limit_class: 'none' }), /chat_turns_limit_class_verdict_check/);
});
