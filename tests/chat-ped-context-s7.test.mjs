import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { at, insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { HoldingMemberRepository } from '../src/backend/repositories/holding-member-repository.js';
import { ProviderCallRepository } from '../src/backend/repositories/index.js';
import { eraseMemoryForMember } from '../src/backend/repositories/memory-erasure.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createModelRouter } from '../src/integrations/index.js';
import { MODEL_ENV, stubAgent } from '../scripts/lib/chat-quality-harness.mjs';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { PED_BLOCK_HEADING } from '../src/backend/services/ped-context.js';

// S7 B1: the PED context block through the real repositories (members, declarations, facts, chat threads and traces).
// Synthetic household L1 plus Ramesh (Father, insured since 2019-04-01, Diabetes Mellitus printed): Ravi (Self, owner), Asha (Spouse, Hypertension declared,
// not listed, insurer check "no"), Kabir (Son), Sunita (Mother, Diabetes Mellitus listed and declared). Cover start 2025-04-01, PED 1095 days, initial 30 days,
// today 2026-11-30. The members, declarations and facts are written through the same repositories the setup service writes through (member store
// replaceRead and confirm, declarations.create); the setup machine itself is not driven here, so what is proven is the chat side of its output.
// Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const TODAY = '2026-11-30';
const VERSION = 'ver_ped_1';
const QUOTE = 'Cataract surgery is covered after a waiting period of 24 months of continuous coverage.';
const PACK = { packVersion: 'e'.repeat(64), product: { productId: 'prod_ped' }, version: { versionId: VERSION }, documents: [{ documentId: 'doc_ped', sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }], chunks: [{ id: 'doc_ped:p1:c0', documentId: 'doc_ped', pageNumber: 1, text: QUOTE }] };
const ENV = { HOLDINGS_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', CHAT_ROUTER_ENABLED: 'true', CHAT_VERDICT_ENABLED: 'true', CHAT_CASE_RETRIEVAL_ENABLED: 'true', CHAT_PED_CONTEXT_ENABLED: 'true', ...MODEL_ENV };
const SUNITA_BLOCK = `${PED_BLOCK_HEADING}\nMother (Sunita Verma): Diabetes Mellitus - PED wait 1095 days, covered from 31 Mar 2028.`;
const RAMESH_BLOCK = `${PED_BLOCK_HEADING}\nFather (Ramesh Verma): Diabetes Mellitus - PED wait ended, covered since 31 Mar 2022.`;

async function scenario(t, { env = {}, listCurrent = null } = {}) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  a.profileGrant = 'pi-a';
  a.coverageGrant = 'cr-a';
  await insert(handle.pool, 'consent_grants', { id: a.profileGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(handle.pool, 'consent_grants', { id: a.coverageGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  // The model scope lets a normal answer reach the stub model; the PED block itself is built after that call and never sent.
  await insert(handle.pool, 'consent_scopes', { id: 'scope-ped-anthropic', consent_grant_id: a.coverageGrant, resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient: 'anthropic' });
  const sent = [];
  const events = [];
  const fullEnv = { ...ENV, ...env };
  const gateway = createChatModelGateway({
    env: fullEnv, router: createModelRouter({ env: fullEnv }), providerCalls: new ProviderCallRepository(db), budgetFor: createHouseholdDayBudget({ maxUsd: 1 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent: stubAgent('cite', sent, { taskAware: true }),
  });
  const services = createBackendServices(db, { env: fullEnv, modelGateway: gateway, clock: () => new Date(`${TODAY}T10:00:00.000Z`), onWarn: event => events.push(event) });
  if (listCurrent) {
    // The chat service holds the port object itself, so the throwing stand-in replaces the method on the real one.
    services.memoryFacts.listCurrent = listCurrent;
  }
  const addMember = (displayName, relationship) => services.householdApp.createMember({ householdId: a.household, actorAdultId: a.adult, displayName, memberKind: 'dependent', relationship });
  await handle.pool.query('UPDATE household_members SET display_name = $1, relationship = $2 WHERE id = $3', [services.columnCrypto.seal('household_members', 'display_name', a.member, 'Ravi Verma'), 'self', a.member]);
  const asha = await addMember('Asha Verma', 'spouse');
  const kabir = await addMember('Kabir Verma', 'son');
  const sunita = await addMember('Sunita Verma', 'mother');
  const ramesh = await addMember('Ramesh Verma', 'father');
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  // A linked plan with its insurer pack: the normal answer to a wording question then comes from the stub model (the model-source turn of the history test).
  await insert(handle.pool, 'policy_profiles', { id: 'profile-ped', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported',
    policy_name_enc: 'enc2.k1.AAAA.BBBB.CCCC', policy_name_state: 'reported', confirmation_source: 'user_statement', confirmed_at: at, confirmed_by_adult_id: a.adult });
  await handle.pool.query('UPDATE policy_holdings SET policy_profile_id = $1 WHERE id = $2', ['profile-ped', holding.id]);
  await services.fssHandoffs.link({ householdId: a.household, holdingId: holding.id, productId: 'prod_ped', versionId: VERSION, matchedBy: 'uin', confidence: 'high' });
  await services.referenceCache.put({ key: packCacheKey('pages', VERSION), body: PACK, signature: signatureFor(PACK) });
  const store = new HoldingMemberRepository(db, { households: services.households, columnCrypto: services.columnCrypto });
  const people = [
    { member: { id: a.member }, name: 'Ravi Verma', relation: 'self', conditions: [], insuredSince: null },
    { member: asha, name: 'Asha Verma', relation: 'spouse', conditions: [], insuredSince: null },
    { member: kabir, name: 'Kabir Verma', relation: 'son', conditions: [], insuredSince: null },
    { member: sunita, name: 'Sunita Verma', relation: 'mother', conditions: ['Diabetes Mellitus'], insuredSince: null },
    { member: ramesh, name: 'Ramesh Verma', relation: 'father', conditions: ['Diabetes Mellitus'], insuredSince: '2019-04-01' },
  ];
  const read = await store.replaceRead({
    householdId: a.household, holdingId: holding.id, documentId: a.document, consentGrantId: a.consent,
    members: people.map((person, index) => ({
      rowKey: `row-${index}`, printedName: person.name.toUpperCase(), relationPrinted: person.relation,
      listedConditions: person.conditions.length ? { ids: ['diabetes'], raw: person.conditions } : null, insuredSince: person.insuredSince, page: 2, blockIndex: index,
    })),
  });
  for (const [index, person] of people.entries()) {
    const row = read.rows.find(item => item.rowKey === `row-${index}`);
    await store.confirm({ householdId: a.household, adultId: a.adult, holdingId: holding.id, rowId: row.id, memberId: person.member.id, relationToOwner: person.relation, state: 'confirmed' });
  }
  const ashaDeclaration = await services.declarations.create({ householdId: a.household, adultId: a.adult, memberId: asha.id, kind: 'pre_existing_disease', label: 'Hypertension', declaredToInsurer: false, holdingId: holding.id, consentGrantId: a.profileGrant });
  const sunitaDeclaration = await services.declarations.create({ householdId: a.household, adultId: a.adult, memberId: sunita.id, kind: 'pre_existing_disease', label: 'Diabetes Mellitus', declaredToInsurer: true, holdingId: holding.id, consentGrantId: a.profileGrant });
  for (const [factKey, factClass, value] of [['waiting_ped', 'product_term', { days: 1095 }], ['waiting_initial', 'product_term', { days: 30 }], ['start_date', 'personal_value', { iso: '2025-04-01' }]]) {
    const id = `fact-${factKey}`;
    await insert(handle.pool, 'household_memory_facts', {
      id, household_id: a.household, holding_id: holding.id, fact_key: factKey, fact_class: factClass, source_tier: 'own_pdf', status: 'extracted_unverified',
      value_enc: services.columnCrypto.seal('household_memory_facts', 'value_enc', id, JSON.stringify({ value, alternatives: [] })),
      consent_grant_id: a.coverageGrant, source_document_id: a.document, source_page_id: a.page,
    });
  }
  const principal = { adultId: a.adult };
  const newThread = async (who = principal) => (await services.chatV1.createThread({ principal: who, body: { household_id: a.household, holding_id: holding.id } })).thread;
  const turnIn = async (thread, message, who = principal) => {
    const out = [];
    const run = await services.chatV1.startTurn({ principal: who, threadId: thread.id, body: { message } });
    await run.run((event, data) => out.push([event, data]));
    return out;
  };
  const ask = async (message, who = principal) => { const out = await turnIn(await newThread(who), message, who); return { out, reply: out.find(([event]) => event === 'answer')?.[1], error: out.find(([event]) => event === 'error')?.[1] }; };
  return { services, db, handle, a, holding, asha, kabir, sunita, ramesh, ashaDeclaration, sunitaDeclaration, sent, events, ask, newThread, turnIn, principal };
}

const blockOf = reply => reply.answer.slice(reply.answer.indexOf(PED_BLOCK_HEADING));

test('persona questions give each parent their own block through the real repositories', opts, async t => {
  const s = await scenario(t);
  const mummy = await s.ask('Mummy ko diabetes hai, foot ulcer ka admission covered hai?');
  assert.equal(mummy.error, undefined);
  assert.ok(mummy.reply.answer.includes(`\n\n${SUNITA_BLOCK}`), mummy.reply.answer);
  assert.equal(blockOf(mummy.reply).split('\n').length, 2, 'no extra line for a waiting condition');
  const papa = await s.ask('Papa ko diabetes hai, foot ulcer ka admission covered hai?');
  assert.ok(papa.reply.answer.includes(`\n\n${RAMESH_BLOCK}`), papa.reply.answer);
  const both = await s.ask('diabetes ka admission covered hai?');
  // Members of one household share a creation instant in this fixture, so their order is by id: assert both lines under one heading, not an order.
  const bothLines = blockOf(both.reply).split('\n');
  assert.equal(bothLines[0], PED_BLOCK_HEADING);
  assert.deepEqual(bothLines.slice(1).sort(), SUNITA_BLOCK.split('\n').slice(1).concat(RAMESH_BLOCK.split('\n').slice(1)).sort());
  assert.equal(both.reply.card.verdict, 'depends');
  assert.ok(s.events.every(event => event.event !== 'chat_ped_context' || JSON.stringify(Object.keys(event).sort()) === JSON.stringify(['count', 'event', 'outcome', 'state']) || event.outcome === 'load_failed'), JSON.stringify(s.events));
});

test('the trace of the no-member turn holds ped-context and both members; erasing Sunita deletes that thread', opts, async t => {
  const s = await scenario(t);
  const threadCount = async () => Number((await s.handle.pool.query('SELECT count(*) AS c FROM chat_threads WHERE household_id = $1', [s.a.household])).rows[0].c);
  await s.ask('diabetes ka admission covered hai?');
  const [trace] = (await s.handle.pool.query('SELECT chunk_ids FROM retrieval_traces')).rows;
  for (const id of ['ped-context', `member:${s.sunita.id}`, `member:${s.ramesh.id}`]) assert.ok(trace.chunk_ids.includes(id), `${id} missing from ${JSON.stringify(trace)}`);
  assert.equal(await threadCount(), 1);
  await eraseMemoryForMember(s.db, { householdId: s.a.household, memberId: s.sunita.id });
  assert.equal(await threadCount(), 0, 'erasing Sunita left the PED turn behind');
});

test('a later turn in the same thread sends the member-turn stub, never the PED block, to the model', opts, async t => {
  const s = await scenario(t);
  const thread = await s.newThread();
  const first = (await s.turnIn(thread, 'Mummy ko diabetes hai, foot ulcer ka admission covered hai?')).find(([event]) => event === 'answer')[1];
  assert.ok(first.answer.includes(PED_BLOCK_HEADING));
  s.sent.length = 0;
  await s.turnIn(thread, 'Is cataract surgery covered?');
  const prompts = s.sent.join('\n');
  assert.ok(prompts.length > 0, 'the second turn made no model call, so the history stub is not exercised');
  assert.ok(!prompts.includes(PED_BLOCK_HEADING), 'the PED block went back to the model');
  assert.ok(!prompts.includes('Sunita'), 'a member name went to the model');
});

test('a non-owner adult gets no PED block', opts, async t => {
  const s = await scenario(t);
  await insert(s.handle.pool, 'adult_users', { id: 'adult-helper' });
  await insert(s.handle.pool, 'household_roles', { id: 'role-helper', household_id: s.a.household, adult_user_id: 'adult-helper', role: 'member' });
  const { reply, error } = await s.ask('Mummy ko diabetes hai, foot ulcer ka admission covered hai?', { adultId: 'adult-helper' });
  assert.equal(error, undefined);
  assert.ok(reply);
  assert.ok(!reply.answer.includes(PED_BLOCK_HEADING));
});

test('flag off: the same question carries no block', opts, async t => {
  const s = await scenario(t, { env: { CHAT_PED_CONTEXT_ENABLED: 'false' } });
  const { reply } = await s.ask('Mummy ko diabetes hai, foot ulcer ka admission covered hai?');
  assert.ok(!reply.answer.includes(PED_BLOCK_HEADING));
});

test('a failing memory-facts read answers as flag off and emits one chat_ped_context load_failed event', opts, async t => {
  const s = await scenario(t, { listCurrent: async () => { throw new Error('facts read failed'); } });
  const { reply, error } = await s.ask('Mummy ko diabetes hai, foot ulcer ka admission covered hai?');
  assert.equal(error, undefined);
  assert.ok(reply);
  assert.ok(!reply.answer.includes(PED_BLOCK_HEADING));
  const failed = s.events.filter(event => event.event === 'chat_ped_context');
  assert.equal(failed.length, 1, JSON.stringify(s.events));
  assert.equal(failed[0].outcome, 'load_failed');
});
