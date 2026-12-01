import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { at, insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { HoldingMemberRepository } from '../src/backend/repositories/holding-member-repository.js';
import { ProviderCallRepository } from '../src/backend/repositories/index.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createModelRouter } from '../src/integrations/index.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';
import { CHAT_SSE_EVENTS, CHAT_STAGE_IDS } from '../src/contracts/chat.js';

// RM4.5 (T5): the `stage` SSE event (behind CHAT_STAGE_EVENTS_ENABLED exactly "true") and `elapsed_ms` on the answer event.
// Why it exists: the app shows progress while an answer builds, so a family member waiting on a model call sees which step is running.
// A stage frame holds only its id; the flag off leaves the stream exactly as before. The service is driven directly (the same emit the SSE route
// writes); the stream bytes are pinned by tests/fe-contract-fixtures.test.mjs. Synthetic data only (the family L1); the model is a local stub.
// Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const VERSION = 'ver_fam_1';
const TODAY = '2026-11-30';
const ENV = {
  HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', CHAT_ROUTER_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic',
  ANTHROPIC_API_KEY: 'test-key-not-real', ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15',
  ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
};
const TOPICS = [
  { quote: 'Post-hospitalisation expenses are covered for 60 days after discharge.', answer: 'Post-hospitalisation expenses are covered for 60 days.' },
  { quote: 'Cataract surgery is covered after a waiting period of 24 months of continuous coverage.', answer: 'Cataract surgery has a 24 month waiting period.' },
  { quote: 'Hearing aids are not covered under this policy.', answer: 'Hearing aids are not covered.' },
];
const packBody = { packVersion: 'e'.repeat(64), product: { productId: 'prod_fam' }, version: { versionId: VERSION }, documents: [{ documentId: 'doc_fam', sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }], chunks: TOPICS.map((row, index) => ({ id: `doc_fam:p1:c${index}`, documentId: 'doc_fam', pageNumber: 1, text: row.quote })) };

// The people the household stores: every spelling of them is a "stored name" for assertion A.
const PEOPLE = [
  { name: 'Ravi Verma', relation: 'self', aliases: [] },
  { name: 'Asha Verma', relation: 'spouse', aliases: ['Ashu'] },
  { name: 'Kabir Verma', relation: 'son', aliases: ['Kabu'] },
  { name: 'Sunita Verma', relation: 'mother', aliases: ['mum', 'mummy'] },
];
const STORED_NAMES = [...new Set(PEOPLE.flatMap(person => [person.name, person.name.toUpperCase(), ...person.name.split(' '), ...person.aliases]))];
const DECLARED = [{ label: 'Hypertension', words: ['hypertension'] }, { label: 'Diabetes Mellitus', words: ['diabetes', 'mellitus'] }];

// Every request body is kept whole (the full generate() argument), so a name in any field is found.
// `routes` ([needle, output]) answers the router task (its payload carries `intents`) when the question text holds the needle.
const agent = (bodies, routes = [], hangRouter = false) => () => ({
  async generate(request) {
    bodies.push(JSON.stringify(request));
    const payload = parseRenderedReference(request.prompt).payload;
    if (payload.intents) {
      // A router call that never settles by itself: it rejects only when the turn aborts (as in tests/chat-turn-deadline-t38e.test.mjs).
      if (hangRouter) return new Promise((_, reject) => request.abortSignal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
      const route = routes.find(([needle]) => JSON.stringify(payload.text).includes(needle));
      return { output: route?.[1] ?? { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] }, totalUsage: { inputTokens: 40, outputTokens: 20 } };
    }
    const facts = payload.facts ?? [];
    const hit = TOPICS.find(topic => facts.some(fact => JSON.stringify(fact.value).includes(topic.quote)));
    const usage = { inputTokens: 100, outputTokens: 20 };
    if (!hit) return { output: { ...V6_FIELDS, status: 'unknown', answer: 'No model answer.', factsUsed: [] }, totalUsage: usage };
    const cited = facts.filter(fact => JSON.stringify(fact.value).includes(hit.quote)).map(fact => fact.fact_id);
    return { output: { ...V6_FIELDS, status: 'extracted_unverified', answer: hit.answer, factsUsed: cited }, totalUsage: usage };
  },
});

async function scenario(t, { env: extraEnv = {}, routes = [], hangRouter = false, clock = () => new Date(`${TODAY}T10:00:00.000Z`), withSecondHolding = false } = {}) {
  const ENV_RUN = { ...ENV, ...extraEnv };
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  a.profileGrant = 'pi-a';
  a.coverageGrant = 'cr-a';
  await insert(handle.pool, 'consent_grants', { id: a.profileGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(handle.pool, 'consent_grants', { id: a.coverageGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-fam-anthropic', consent_grant_id: a.coverageGrant, resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient: 'anthropic' });
  const bodies = [];
  const gateway = createChatModelGateway({
    env: { ...ENV_RUN }, router: createModelRouter({ env: ENV_RUN }), providerCalls: new ProviderCallRepository(db), budgetFor: createHouseholdDayBudget({ maxUsd: 1000 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent: agent(bodies, routes, hangRouter),
  });
  const services = createBackendServices(db, { env: { ...ENV_RUN }, modelGateway: gateway, clock });
  const addMember = person => services.householdApp.createMember({ householdId: a.household, actorAdultId: a.adult, displayName: person.name, memberKind: 'dependent', relationship: person.relation, aliases: person.aliases });
  // The seeded owner row has a placeholder name; give it a real synthetic one.
  await handle.pool.query('UPDATE household_members SET display_name = $1, relationship = $2 WHERE id = $3', [services.columnCrypto.seal('household_members', 'display_name', a.member, 'Ravi Verma'), 'self', a.member]);
  const members = [{ ...PEOPLE[0], member: { id: a.member } }];
  for (const person of PEOPLE.slice(1)) members.push({ ...person, member: await addMember(person) });
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  await insert(handle.pool, 'policy_profiles', { id: 'profile-fam', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported',
    policy_name_enc: 'enc2.k1.AAAA.BBBB.CCCC', policy_name_state: 'reported', confirmation_source: 'user_statement', confirmed_at: at, confirmed_by_adult_id: a.adult });
  await handle.pool.query('UPDATE policy_holdings SET policy_profile_id = $1 WHERE id = $2', ['profile-fam', holding.id]);
  await services.fssHandoffs.link({ householdId: a.household, holdingId: holding.id, productId: 'prod_fam', versionId: VERSION, matchedBy: 'uin', confidence: 'high' });
  await services.referenceCache.put({ key: packCacheKey('pages', VERSION), body: packBody, signature: signatureFor(packBody) });
  // Members as read from the schedule (printed names are upper case) and confirmed by the owner.
  const store = new HoldingMemberRepository(db, { households: services.households, columnCrypto: services.columnCrypto });
  const listed = { 'Sunita Verma': ['Diabetes Mellitus'] };
  const read = await store.replaceRead({
    householdId: a.household, holdingId: holding.id, documentId: a.document, consentGrantId: a.consent,
    members: members.map((person, index) => ({
      rowKey: `row-${index}`, printedName: person.name.toUpperCase(), relationPrinted: person.relation,
      listedConditions: listed[person.name] ? { ids: ['diabetes_mellitus'], raw: listed[person.name] } : null, insuredSince: null, page: 2, blockIndex: index,
    })),
  });
  for (const [index, person] of members.entries()) {
    const row = read.rows.find(item => item.rowKey === `row-${index}`);
    await store.confirm({ householdId: a.household, adultId: a.adult, holdingId: holding.id, rowId: row.id, memberId: person.member.id, relationToOwner: person.relation, state: 'confirmed' });
  }
  // Setup answers: Asha declared by the owner and not listed; Sunita listed and declared to the insurer.
  await services.declarations.create({ householdId: a.household, adultId: a.adult, memberId: members[1].member.id, kind: 'pre_existing_disease', label: 'Hypertension', declaredToInsurer: false, holdingId: holding.id, consentGrantId: a.profileGrant });
  await services.declarations.create({ householdId: a.household, adultId: a.adult, memberId: members[3].member.id, kind: 'pre_existing_disease', label: 'Diabetes Mellitus', declaredToInsurer: true, holdingId: holding.id, consentGrantId: a.profileGrant });
  // Memory facts in the sealed shape the collate step writes. Plan section 7 decision: the test seeds the period start and the PED days.
  for (const [factKey, factClass, value] of [['waiting_ped', 'product_term', { days: 1095 }], ['start_date', 'personal_value', { iso: '2025-04-01' }]]) {
    const id = `fact-${factKey}`;
    // The document-backed place (page and quote) of an own-PDF fact is read through policy_facts and its primary fact_evidence, as the collate step writes it.
    // The policy_facts row only anchors the place; the chat value comes from the memory fact below.
    const policyFactId = `pfact-${factKey}`;
    const quote = factKey === 'waiting_ped' ? 'Pre-existing diseases waiting period: 1095 days.' : 'Policy period start date: 01 April 2025.';
    await insert(handle.pool, 'policy_facts', { id: policyFactId, household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', fact_type: 'room_rent_limit', value_type: 'money', value_enum: null, currency: 'INR', amount_band: '5l_10l', value_enc: 'enc2.k1.AAAA.BBBB.CCCC', raw_text_enc: 'enc2.k1.AAAA.BBBB.CCCC' });
    await insert(handle.pool, 'fact_evidence', { id: `fev-${factKey}`, fact_id: policyFactId, household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', quote_enc: services.columnCrypto.seal('fact_evidence', 'quote_enc', `fev-${factKey}`, quote) });
    await insert(handle.pool, 'household_memory_facts', {
      policy_fact_id: policyFactId, id, household_id: a.household, holding_id: holding.id, fact_key: factKey, fact_class: factClass, source_tier: 'own_pdf', status: 'extracted_unverified',
      value_enc: services.columnCrypto.seal('household_memory_facts', 'value_enc', id, JSON.stringify({ value, alternatives: [] })),
      consent_grant_id: a.coverageGrant, source_document_id: a.document, source_page_id: a.page,
    });
  }
  // A second holding of the same household (own document, own reading) and a holding of another household: the holding id on a source must belong to the first set.
  const other = await seedWorld(handle.pool, 'b');
  const otherHolding = await services.policyHoldings.create({ householdId: other.household, adultId: other.adult, documentId: other.document, kind: 'retail_health', policyId: other.policy });
  let second = null;
  if (withSecondHolding) {
    await insert(handle.pool, 'consent_grants', { id: 'consent-a2', household_id: a.household, subject_adult_id: a.adult, purpose: 'document_processing' });
    await insert(handle.pool, 'document_uploads', { id: 'document-a2', household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult, consent_grant_id: 'consent-a2' });
    await insert(handle.pool, 'ocr_jobs', { id: 'ocr-a2', document_upload_id: 'document-a2' });
    await insert(handle.pool, 'source_pages', { id: 'page-a2', document_upload_id: 'document-a2', ocr_job_id: 'ocr-a2' });
    second = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: 'document-a2', kind: 'top_up' });
    await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [second.id]);
    await services.memoryFacts.insertFact({
      householdId: a.household, holdingId: second.id, consentGrantId: a.coverageGrant, provenance: { sourceDocumentId: 'document-a2', sourcePageId: 'page-a2' },
      factKey: 'room_rent_limit', tier: 'own_pdf', status: 'extracted_unverified', value: { value: { amountMinor: 700_000 }, alternatives: [] },
    });
  }
  // One printed clause of the first holding's document (own wording), page 2.
  const clauseText = 'Cataract surgery is covered after a waiting period of 24 months of continuous coverage under this policy.';
  await insert(handle.pool, 'policy_clauses', { id: 'clause-fam-1', household_id: a.household, case_id: a.case, document_id: a.document, page: 2, text: services.columnCrypto.seal('policy_clauses', 'text', 'clause-fam-1', clauseText), digest: createHash('sha256').update(clauseText).digest('hex') });
  const principal = { adultId: a.adult };
  // One fresh thread per question, so no earlier turn can carry a name into a later prompt through history.
  const ask = async (message, onEvent = null, { allHoldings = false } = {}) => {
    const before = bodies.length;
    const thread = (await services.chatV1.createThread({ principal, body: { household_id: a.household, ...(allHoldings ? {} : { holding_id: holding.id }) } })).thread;
    const out = [];
    const run = await services.chatV1.startTurn({ principal, threadId: thread.id, body: { message } });
    await run.run(onEvent ? (event, data) => { out.push([event, data]); onEvent(event, data); } : (event, data) => out.push([event, data]));
    return { message, out, bodies: bodies.slice(before), reply: out.find(([event]) => event === 'answer')?.[1], error: out.find(([event]) => event === 'error')?.[1] };
  };
  // Two-turn helper: the same thread for several questions.
  const thread = async () => (await services.chatV1.createThread({ principal, body: { household_id: a.household, holding_id: holding.id } })).thread;
  const askIn = async (threadRow, message) => {
    const before = bodies.length;
    const out = [];
    const run = await services.chatV1.startTurn({ principal, threadId: threadRow.id, body: { message } });
    await run.run((event, data) => out.push([event, data]));
    return { message, bodies: bodies.slice(before), reply: out.find(([event]) => event === 'answer')?.[1], error: out.find(([event]) => event === 'error')?.[1] };
  };
  return { ask, askIn, thread, bodies, services, a, handle, members, holding, second, otherHolding, db, addMember, principal };
}
const frames = out => out.filter(([event]) => event !== 'heartbeat');
const stagesOf = out => frames(out).filter(([event]) => event === 'stage').map(([, data]) => data);
const indexOf = id => CHAT_STAGE_IDS.indexOf(id);
const MODEL_QUESTION = 'Is cataract surgery covered?';

function assertStageFrames(out, label) {
  const stages = stagesOf(out);
  for (const data of stages) {
    assert.deepEqual(Object.keys(data), ['id'], label);
    assert.ok(CHAT_STAGE_IDS.includes(data.id), `${label}: ${data.id}`);
    assert.ok(Object.values(data).every(value => typeof value !== 'string' || value.length <= 16), `${label}: a stage frame holds text`);
  }
  const ids = stages.map(data => data.id);
  assert.equal(new Set(ids).size, ids.length, `${label}: duplicate stage ${ids}`);
  for (let i = 1; i < ids.length; i += 1) assert.ok(indexOf(ids[i]) > indexOf(ids[i - 1]), `${label}: stage order ${ids}`);
  for (const [event] of frames(out)) assert.ok(CHAT_SSE_EVENTS.includes(event), `${label}: unknown frame ${event}`);
  return ids;
}
// meta, delta*, answer, done in order, with any stage frame allowed before meta (and none after it, since every stage runs before the answer is built).
function assertCoreOrder(out, label) {
  const names = frames(out).map(([event]) => event).filter(event => event !== 'stage');
  assert.deepEqual([...new Set(names)], ['meta', 'delta', 'answer', 'done'], label);
  assert.equal(names.at(-1), 'done');
  const lastStage = frames(out).map(([event]) => event).lastIndexOf('stage');
  assert.ok(lastStage < frames(out).findIndex(([event]) => event === 'answer'), `${label}: a stage after the answer`);
}

test('contract: CHAT_STAGE_IDS is the frozen pinned list and CHAT_SSE_EVENTS names stage', () => {
  assert.deepEqual([...CHAT_STAGE_IDS], ['declines', 'member', 'memory', 'bank', 'router', 'wording', 'model']);
  assert.equal(Object.isFrozen(CHAT_STAGE_IDS), true);
  assert.deepEqual([...CHAT_SSE_EVENTS], ['meta', 'delta', 'answer', 'error', 'done', 'stage']);
});

test('5a: flag off (unset, empty, false, 1, TRUE, yes) sends no stage frame and only the old event names', opts, async t => {
  for (const value of [undefined, '', 'false', '1', 'TRUE', 'yes']) {
    const { ask } = await scenario(t, { env: value === undefined ? {} : { CHAT_STAGE_EVENTS_ENABLED: value } });
    const turn = await ask(MODEL_QUESTION);
    assert.ok(turn.reply, `${value}: ${JSON.stringify(turn.error)}`);
    assert.equal(stagesOf(turn.out).length, 0, String(value));
    const names = frames(turn.out).map(([event]) => event);
    assert.ok(names.every(name => ['meta', 'delta', 'answer', 'error', 'done'].includes(name)), `${value}: ${names}`);
    assertCoreOrder(turn.out, String(value));
  }
});

test('5b/6: only exactly "true" turns stages on; every path sends ordered, text-free stage frames', opts, async t => {
  const paths = [
    ['declines', 'my phone number', {}, ['declines']],
    ['member', 'mummy ka diabetes kab se cover hai?', {}, ['declines', 'member']],
    ['memory', 'When is my policy renewal?', { CHAT_MEMORY_FIRST_ENABLED: 'true' }, ['declines', 'memory']],
    ['bank', 'room rent kitna milega?', { CHAT_QUESTION_BANK_ENABLED: 'true' }, ['declines', 'bank']],
    ['router', 'naya chashma ka paisa milega?', {}, ['declines', 'router']],
    ['wording', 'Are hearing aids covered?', {}, ['declines', 'wording']],
    ['model', MODEL_QUESTION, {}, ['declines', 'model']],
  ];
  assert.deepEqual(paths.map(([name]) => name).sort(), [...CHAT_STAGE_IDS].sort(), 'one path per stage id');
  for (const [name, question, extraEnv, mustInclude] of paths) {
    const { ask } = await scenario(t, { env: { CHAT_STAGE_EVENTS_ENABLED: 'true', ...extraEnv } });
    const turn = await ask(question);
    assert.ok(turn.reply, `${name}: ${JSON.stringify(turn.error)}`);
    const ids = assertStageFrames(turn.out, name);
    for (const id of mustInclude) assert.ok(ids.includes(id), `${name}: ${ids}`);
    assertCoreOrder(turn.out, name);
    if (name === 'declines') assert.deepEqual(ids, ['declines'], 'a decline turn shows declines only');
    if (name === 'model') assert.ok(ids.indexOf('declines') < ids.indexOf('model'));
  }
});

test('6: with CHAT_DIGEST_ENABLED=true the stages still precede the answer in order', opts, async t => {
  const { ask } = await scenario(t, { env: { CHAT_STAGE_EVENTS_ENABLED: 'true', CHAT_DIGEST_ENABLED: 'true' } });
  const turn = await ask(MODEL_QUESTION);
  assert.ok(turn.reply, JSON.stringify(turn.error));
  const ids = assertStageFrames(turn.out, 'digest');
  assert.ok(ids.includes('declines'));
  assertCoreOrder(turn.out, 'digest');
});

test('7: elapsed_ms is on the answer event only, an integer from the turn start on the injected clock, flag on and off', opts, async t => {
  for (const flag of [undefined, 'true']) {
    let now = Date.parse('2026-12-01T10:00:00.000Z');
    const { ask } = await scenario(t, { env: flag ? { CHAT_STAGE_EVENTS_ENABLED: flag } : {}, clock: () => new Date(now) });
    let advanced = false;
    const turn = await ask(MODEL_QUESTION, event => { if (event === 'delta' && !advanced) { advanced = true; now += 1234; } });
    assert.ok(turn.reply, JSON.stringify(turn.error));
    assert.ok(Number.isInteger(turn.reply.elapsed_ms) && turn.reply.elapsed_ms >= 0);
    assert.equal(turn.reply.elapsed_ms, 1234, String(flag));
    for (const [event, data] of frames(turn.out)) if (event !== 'answer') assert.equal(Object.hasOwn(data, 'elapsed_ms'), false, event);
    const untimed = await ask('my phone number');
    assert.equal(untimed.reply.elapsed_ms, 0, 'a fixed clock gives 0');
  }
});

test('7: a turn that times out sends one CHAT_TURN_TIMEOUT error and no answer, with or without the flag', opts, async t => {
  for (const flag of [undefined, 'true']) {
    const { ask } = await scenario(t, { env: { CHAT_TURN_DEADLINE_MS: '1000', CHAT_HEARTBEAT_MS: '50', ...(flag ? { CHAT_STAGE_EVENTS_ENABLED: flag } : {}) }, hangRouter: true });
    const turn = await ask('naya chashma ka paisa milega?');
    const errors = frames(turn.out).filter(([event]) => event === 'error');
    assert.equal(turn.reply, undefined);
    assert.deepEqual(errors.map(([, data]) => data), [{ code: 'CHAT_TURN_TIMEOUT' }]);
    assert.equal(frames(turn.out).some(([event]) => event === 'answer'), false);
  }
});
