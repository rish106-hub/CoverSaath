import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { at, insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { ProviderCallRepository } from '../src/backend/repositories/index.js';
import { HoldingMemberRepository } from '../src/backend/repositories/holding-member-repository.js';
import { createModelRouter } from '../src/integrations/index.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';

// Chat for a household member who may not read holding facts: no line of the owner's own policy document, and no turn in a thread
// another adult created. Synthetic data only; the model and embeddings are local stubs. Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const UIN = 'ABCHLIP12345V012021';
const ENV = {
  HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic,voyage',
  ANTHROPIC_API_KEY: 'test-key-not-real', ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15',
  ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
  VOYAGE_API_KEY: 'test-voyage-key-not-real', VOYAGE_INPUT_USD_PER_MILLION: '0.06',
};

const vectorOf = text => {
  const digest = createHash('sha256').update(text).digest();
  return Array.from({ length: 1024 }, (_, i) => ((digest[i % 32] - 127.5) / 127.5) + (i % 7) * 0.001);
};
const embedClient = (calls, hook) => ({ model: 'voyage-3.5', async embed({ texts }) { calls.push(...texts); await hook?.(); return { vectors: texts.map(vectorOf), totalTokens: texts.length * 10, model: 'voyage-3.5' }; } });
const answerStub = (sent, answer = 'Hello {{PERSON_1}}. Your room rent limit is INR 5,000 per day, from the insurer wording.', hook = null) => settings => ({
  async generate({ prompt }) {
    await hook?.();
    sent.push(`${settings.instructions}\n${prompt}`);
    const facts = parseRenderedReference(prompt).payload.facts ?? [];
    const room = facts.find(fact => /room rent/i.test(JSON.stringify(fact.label))) ?? facts.find(fact => /passage/i.test(JSON.stringify(fact.label)) && /ambulance/i.test(JSON.stringify(fact.value)));
    return { output: room ? { ...V6_FIELDS, status: 'extracted_unverified', answer, factsUsed: [room.fact_id] } : { ...V6_FIELDS, status: 'unknown', answer: 'No model answer.', factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
  },
});

const SCOPE = recipient => ({ resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient });
// FOR LEGAL REVIEW: the grant that opens the chat and embedding providers (purpose coverage_reconstruction, one scope per recipient).
async function grantProviders(pool, id, recipients = ['anthropic', 'voyage']) {
  for (const recipient of recipients) await insert(pool, 'consent_scopes', { id: `scope-${id}-${recipient}`, consent_grant_id: id, ...SCOPE(recipient) });
}

async function scenario(t, { env: override = {}, budget = 1, facts = true, clauses = true, recipients = ['anthropic', 'voyage'], onGenerate = null, onEmbed = null, answer = undefined, agent = null, printed = true } = {}) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  const b = await seedWorld(handle.pool, 'b');
  for (const w of [a, b]) {
    const key = w.household.split('-')[1];
    w.profileGrant = `pi-${key}`; w.coverageGrant = `cr-${key}`;
    await insert(handle.pool, 'consent_grants', { id: w.profileGrant, household_id: w.household, subject_adult_id: w.adult, purpose: 'profile_intake' });
    await insert(handle.pool, 'consent_grants', { id: w.coverageGrant, household_id: w.household, subject_adult_id: w.adult, purpose: 'coverage_reconstruction' });
  }
  await grantProviders(handle.pool, a.coverageGrant, recipients);
  const env = { ...ENV, ...override };
  const sent = [];
  const embedded = [];
  const providerCalls = new ProviderCallRepository(db);
  const gateway = createChatModelGateway({
    env, router: createModelRouter({ env }), providerCalls, budgetFor: createHouseholdDayBudget({ maxUsd: budget }),
    loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent: agent?.(sent) ?? answerStub(sent, answer, () => onGenerate?.(handle, a)), embedClientFor: () => embedClient(embedded, () => onEmbed?.(handle, a)),
  });
  const services = createBackendServices(db, { env, modelGateway: gateway });
  const crypto = services.columnCrypto;
  // The household's people: a name that must never reach a prompt.
  await handle.pool.query('UPDATE household_members SET display_name = $1 WHERE id = $2', [crypto.seal('household_members', 'display_name', a.member, 'Asha Verma'), a.member]);
  await insert(handle.pool, 'policy_profiles', { id: 'profile-a', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: UIN, uin_state: 'reported',
    policy_name_enc: 'enc2.k1.AAAA.BBBB.CCCC', policy_name_state: 'reported', confirmation_source: 'user_statement', confirmed_at: at, confirmed_by_adult_id: a.adult });
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  // A read household: the holding has one printed member, so the privacy gate does not refuse its own-PDF text (A-F1 #655).
  if (printed) {
    await new HoldingMemberRepository(db, { households: services.households, columnCrypto: services.columnCrypto }).replaceRead({ householdId: a.household, holdingId: holding.id, documentId: a.document, consentGrantId: a.consent,
      members: [{ rowKey: 'row-0', printedName: 'OWNER PLACEHOLDER', relationPrinted: 'self', listedConditions: null, insuredSince: null, page: 1, blockIndex: 0 }] });
  }
  const ids = {};
  if (facts) {
    const ida = async (factKey, value) => { ids[factKey] = (await services.memoryFacts.insertFact({
      householdId: a.household, holdingId: holding.id, factKey, tier: 'ida_wording', status: 'reviewed_reference', value: { value, alternatives: [] }, consentGrantId: a.coverageGrant,
      provenance: { sourceDocumentId: a.document }, referenceRef: { refId: 'ref-1', cacheKey: 'cache-1', version: '1', quote: 'as published' },
    })).fact.id; };
    await ida('room_rent_limit', { amountMinor: 500_000 });
    await ida('waiting_initial', { days: 30 });
    await ida('copay_percent', { bp: 1000 });
    ids.start_date = (await services.memoryFacts.insertFact({
      householdId: a.household, adultId: a.adult, holdingId: holding.id, factKey: 'start_date', tier: 'user_declaration', status: 'user_confirmed',
      value: { value: { iso: '2026-01-01' }, alternatives: [] }, consentGrantId: a.profileGrant, captureMethod: 'typed',
    })).fact.id;
  }
  if (clauses) {
    const clause = (id, text, page) => insert(handle.pool, 'policy_clauses', { id, household_id: a.household, case_id: a.case, document_id: a.document, page, text: crypto.seal('policy_clauses', 'text', id, text), digest: createHash('sha256').update(text).digest('hex') });
    await clause('clause-a-1', 'Asha Verma is insured. The room rent for a private room is limited to INR 5,000 per day under this plan.', 1);
    await clause('clause-a-2', 'Ambulance charges are paid up to INR 2,000 per trip.', 2);
  }
  const turn = async ({ adultId = a.adult, threadId, body }) => {
    const out = [];
    const run = await services.chatV1.startTurn({ principal: { adultId }, threadId, body });
    await run.run((event, data) => out.push([event, data]));
    return out.filter(([event]) => event !== 'heartbeat'); // heartbeat timing has its own tests (chat-turn-deadline.test.mjs)
  };
  const rawTurn = async ({ threadId, body, onEvent }) => {
    const out = [];
    const run = await services.chatV1.startTurn({ principal: { adultId: a.adult }, threadId, body });
    await run.run((event, data) => { out.push([event, data]); onEvent?.(event); });
    return out;
  };
  const thread = async (extra = {}) => (await services.chatV1.createThread({ principal: { adultId: a.adult }, body: { household_id: a.household, holding_id: holding.id, ...extra } })).thread;
  const count = async (table, household = a.household) => Number((await db.one(`SELECT count(*) AS c FROM ${table} WHERE household_id = ?`, [household])).c);
  return { ...fresh, services, a, b, env, sent, embedded, holding, ids, turn, rawTurn, thread, count, providerCalls };
}
const answerOf = out => out.find(([event]) => event === 'answer')[1];

// ---- A member who may not read holding facts is never shown, and no provider is sent, the owner's own document text. Synthetic only. ----
const OWN = 'AYUSH treatment under Ayurveda or Homeopathy is covered up to INR 41,357 per policy year at a government hospital.';
const SIBLING = 'AYUSH day care under Siddha or Unani is covered up to INR 52,468 per policy year for the insured person.';
const EXCL = 'Exclusions: cosmetic surgery is not covered and is permanently excluded ZEPHYRMARK.';
const MARK = /41,357|52,468|ZEPHYRMARK/;

async function world(t, env) {
  const s = await scenario(t, { env });
  const add = async (id, documentId, text, page, extra = {}) => insert(s.handle.pool, 'policy_clauses', { id, household_id: s.a.household, case_id: s.a.case, document_id: documentId, page, text: s.services.columnCrypto.seal('policy_clauses', 'text', id, text), digest: createHash('sha256').update(text).digest('hex'), ...extra });
  await add('clause-own-ayush', s.a.document, OWN, 3);
  await add('clause-own-excl', s.a.document, EXCL, 4, { kind: 'exclusion' });
  await insert(s.handle.pool, 'document_uploads', { id: 'document-sib', household_id: s.a.household, case_id: s.a.case, uploaded_by_adult_id: s.a.adult, consent_grant_id: s.a.consent });
  await add('clause-sib', 'document-sib', SIBLING, 9);
  await insert(s.handle.pool, 'adult_users', { id: 'adult-a2' });
  await insert(s.handle.pool, 'household_roles', { id: 'role-a2', household_id: s.a.household, adult_user_id: 'adult-a2', role: 'member' });
  await insert(s.handle.pool, 'household_members', { id: 'member-a2', household_id: s.a.household, adult_user_id: 'adult-a2' });
  await insert(s.handle.pool, 'consent_grants', { id: 'cr-a2', household_id: s.a.household, subject_adult_id: 'adult-a2', purpose: 'coverage_reconstruction' }); await grantProviders(s.handle.pool, 'cr-a2');
  assert.equal(await s.services.chatRepository.mayReadHoldingFacts({ householdId: s.a.household, adultId: 'adult-a2' }), false);
  return s;
}

const QUESTIONS = ['is AYUSH treatment covered?', 'what does the policy say about AYUSH day care?', 'what is not covered?'];
const KEYLESS = { ANTHROPIC_API_KEY: '', VOYAGE_API_KEY: '', GEMINI_API_KEY: '' };
const ask = async (s, adultId, message, holding) => {
  const thread = (await s.services.chatV1.createThread({ principal: { adultId }, body: { household_id: s.a.household, ...(holding ? { holding_id: s.holding.id } : {}) } })).thread;
  const before = s.sent.length;
  const events = await s.turn({ adultId, threadId: thread.id, body: { message } });
  assert.ok(events.some(([event]) => event === 'answer'), JSON.stringify(events));
  return { shown: JSON.stringify(events), answer: events.find(([event]) => event === 'answer')[1], sent: s.sent.slice(before).join('\n') };
};

test('control: the owner gets their own AYUSH, sibling and exclusion lines', opts, async t => {
  const s = await world(t, KEYLESS);
  for (const message of QUESTIONS) assert.match((await ask(s, s.a.adult, message, true)).shown, MARK, message);
});

for (const [mode, env] of [['no provider keys', KEYLESS], ['stub model', {}]]) {
  for (const holding of [false, true]) {
    test(`non-owner member, ${mode}, ${holding ? 'holding' : 'own'} thread: no owner document text, source or prompt`, opts, async t => {
      const s = await world(t, env);
      for (const message of QUESTIONS) {
        const { shown, answer, sent } = await ask(s, 'adult-a2', message, holding);
        assert.doesNotMatch(shown, MARK, `shown: ${message}`);
        assert.doesNotMatch(sent, MARK, `sent to model: ${message}`);
        assert.deepEqual(answer.sources, [], `sources: ${message}`);
      }
    });
  }
}

test('a member cannot post into a thread the owner created, and reads none of its history', opts, async t => {
  const s = await world(t, KEYLESS);
  const thread = (await s.services.chatV1.createThread({ principal: { adultId: s.a.adult }, body: { household_id: s.a.household, holding_id: s.holding.id } })).thread;
  await s.turn({ threadId: thread.id, body: { message: QUESTIONS[0] } });
  const before = (await s.count('chat_turns'));
  await assert.rejects(s.turn({ adultId: 'adult-a2', threadId: thread.id, body: { message: 'what did I ask before?' } }), error => error.code === 'CHAT_THREAD_NOT_FOUND');
  assert.equal(await s.count('chat_turns'), before, 'nothing is stored for the refused turn');
  assert.ok((await s.turn({ threadId: thread.id, body: { message: 'what did I ask before?' } })).some(([event]) => event === 'answer'), 'the creator still can');
});

test('only the creator posts into a thread: a second owner and the first owner are refused too', opts, async t => {
  const s = await world(t, KEYLESS);
  await insert(s.handle.pool, 'adult_users', { id: 'adult-a3' });
  await insert(s.handle.pool, 'household_roles', { id: 'role-a3', household_id: s.a.household, adult_user_id: 'adult-a3', role: 'owner' });
  const open = async adultId => (await s.services.chatV1.createThread({ principal: { adultId }, body: { household_id: s.a.household } })).thread;
  for (const [threadId, adultId] of [[(await open(s.a.adult)).id, 'adult-a3'], [(await open('adult-a2')).id, s.a.adult]]) {
    await assert.rejects(s.turn({ adultId, threadId, body: { message: QUESTIONS[0] } }), error => error.code === 'CHAT_THREAD_NOT_FOUND');
  }
  assert.equal(await s.count('chat_turns'), 0);
});
