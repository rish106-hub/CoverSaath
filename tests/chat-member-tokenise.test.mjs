import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { at, insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { ProviderCallRepository } from '../src/backend/repositories/index.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createModelRouter } from '../src/integrations/index.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { PERSONAL_DATA_ANSWER, REGISTRY_ID_ANSWER } from '../src/features/insurance-rules/chat-intent.js';

// T3.1b: a family member is resolved in code before the identifier strip, and the model only ever sees "[member:<relation>]".
// Synthetic household: Asha (spouse), Kabir (son, alias "Kabu"), Sunita (mother). The model is a local stub that records the FULL request it
// is given (system prompt, question, history, evidence); a missing body fails the test, so a passing probe proves the stub was reached.
// Needs PostgreSQL (TEST_DATABASE_URL), like chat-identifier-strip.test.mjs, whose harness this follows.

const opts = postgresTestOptions();
const VERSION = 'ver_tok_1';
const ENV = {
  HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', CHAT_ROUTER_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic',
  ANTHROPIC_API_KEY: 'test-key-not-real', ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15',
  ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
};
const TOPICS = [
  { quote: 'Post-hospitalisation expenses are covered for 60 days after discharge.', answer: 'Post-hospitalisation expenses are covered for 60 days.' },
  { quote: 'Hearing aids are not covered under this policy.', answer: 'Hearing aids are not covered.' },
];
const packBody = { packVersion: 'e'.repeat(64), product: { productId: 'prod_tok' }, version: { versionId: VERSION }, documents: [{ documentId: 'doc_tok', sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }], chunks: TOPICS.map((row, index) => ({ id: `doc_tok:p1:c${index}`, documentId: 'doc_tok', pageNumber: 1, text: row.quote })) };

// Every request body is kept whole (the full generate() argument), so a name in any field is found.
const agent = bodies => () => ({
  async generate(request) {
    bodies.push(JSON.stringify(request));
    const facts = parseRenderedReference(request.prompt).payload.facts ?? [];
    const hit = TOPICS.find(topic => facts.some(fact => JSON.stringify(fact.value).includes(topic.quote)));
    if (!hit) return { output: { status: 'unknown', answer: 'No model answer.', factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
    const cited = facts.filter(fact => JSON.stringify(fact.value).includes(hit.quote)).map(fact => fact.fact_id);
    return { output: { status: 'extracted_unverified', answer: hit.answer, factsUsed: cited }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
  },
});

async function scenario(t) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  const b = await seedWorld(handle.pool, 'b');
  for (const world of [a, b]) {
    world.coverageGrant = `cr-${world.household}`;
    await insert(handle.pool, 'consent_grants', { id: world.coverageGrant, household_id: world.household, subject_adult_id: world.adult, purpose: 'coverage_reconstruction' });
    await insert(handle.pool, 'consent_scopes', { id: `scope-${world.household}`, consent_grant_id: world.coverageGrant, resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient: 'anthropic' });
  }
  const bodies = [];
  const gateway = createChatModelGateway({
    env: { ...ENV }, router: createModelRouter({ env: ENV }), providerCalls: new ProviderCallRepository(db), budgetFor: createHouseholdDayBudget({ maxUsd: 1 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent: agent(bodies),
  });
  const services = createBackendServices(db, { env: { ...ENV }, modelGateway: gateway });
  const addMember = (world, displayName, relationship, aliases = []) => services.householdApp.createMember({ householdId: world.household, actorAdultId: world.adult, displayName, memberKind: 'dependent', relationship, aliases });
  // The seeded owner row has a placeholder display name (the word "member"), which the gate would redact wherever it appears; give it a real synthetic name.
  await handle.pool.query('UPDATE household_members SET display_name = $1, relationship = $2 WHERE id = $3', [services.columnCrypto.seal('household_members', 'display_name', a.member, 'Ravi Verma'), 'self', a.member]);
  await addMember(a, 'Asha Verma', 'spouse');
  await addMember(a, 'Kabir Verma', 'son', ['Kabu']);
  await addMember(a, 'Sunita Verma', 'mother');
  await addMember(b, 'Meera Rao', 'mother');
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  await insert(handle.pool, 'policy_profiles', { id: 'profile-tok', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported',
    policy_name_enc: 'enc2.k1.AAAA.BBBB.CCCC', policy_name_state: 'reported', confirmation_source: 'user_statement', confirmed_at: at, confirmed_by_adult_id: a.adult });
  await handle.pool.query('UPDATE policy_holdings SET policy_profile_id = $1 WHERE id = $2', ['profile-tok', holding.id]);
  await services.fssHandoffs.link({ householdId: a.household, holdingId: holding.id, productId: 'prod_tok', versionId: VERSION, matchedBy: 'uin', confidence: 'high' });
  await services.referenceCache.put({ key: packCacheKey('pages', VERSION), body: packBody, signature: signatureFor(packBody) });
  const principal = { adultId: a.adult };
  const newThread = async () => (await services.chatV1.createThread({ principal, body: { household_id: a.household, holding_id: holding.id } })).thread;
  const turnIn = async (thread, message) => {
    const out = [];
    const run = await services.chatV1.startTurn({ principal, threadId: thread.id, body: { message } });
    await run.run((event, data) => out.push([event, data]));
    const stored = await services.chatRepository.recentTurns({ householdId: a.household, threadId: thread.id });
    return { out, stored };
  };
  const turn = async message => turnIn(await newThread(), message);
  return { bodies, turn, turnIn, newThread };
}
const answerOf = out => out.find(([event]) => event === 'answer')[1];

test('differential probe: no member name or alias is in any captured request body, across turns and history', opts, async t => {
  const s = await scenario(t);
  for (const message of ["is Sunita's diabetes covered", 'Asha ka BP cover hai?', 'mummy ka diabetes kab se cover hai?', 'Kabir ki knee surgery covered hai?', 'Kabu ka dental covered hai?']) await s.turn(message);
  const thread = await s.newThread();
  await s.turnIn(thread, 'Asha ka BP cover hai?');
  await s.turnIn(thread, 'Kabir ki knee surgery covered hai?');
  await s.turnIn(thread, 'and the post-hospitalisation days?');
  assert.ok(s.bodies.length > 0, 'the stub provider was never reached, so the probe proves nothing');
  for (const body of s.bodies) {
    assert.doesNotMatch(body, /Sunita/i);
    assert.doesNotMatch(body, /Asha/i);
    assert.doesNotMatch(body, /Kabir/i);
    assert.doesNotMatch(body, /Kabu/i);
    assert.doesNotMatch(body, /Verma/i);
    assert.doesNotMatch(body, /Ravi/i);
  }
  assert.ok(s.bodies.some(body => body.includes('[member:')), 'no body carried a placeholder');
});

test('placeholder round trip: the model body holds [member:mother]; the stored turn keeps the person\'s words; the card shows no token', opts, async t => {
  const s = await scenario(t);
  const result = await s.turn("is Sunita's diabetes covered");
  assert.ok(s.bodies.length > 0, 'the stub provider was never reached');
  assert.ok(s.bodies.some(body => body.includes('[member:mother]')), 'the Sunita turn did not reach the model as [member:mother]');
  const user = result.stored.find(turn => turn.role === 'user').text;
  assert.ok(user.includes('Sunita'), user);
  assert.ok(!user.includes('[member:'), user);
  const reply = answerOf(result.out);
  assert.ok(!JSON.stringify(reply).includes('[member:'), 'a placeholder reached the released answer');
  assert.ok(!result.stored.find(turn => turn.role === 'assistant').text.includes('[member:'));
});

test('no privacy line for a member name; an unknown name keeps today\'s strip behaviour', opts, async t => {
  const s = await scenario(t);
  const named = answerOf((await s.turn("is Sunita's diabetes covered")).out).answer;
  assert.ok(!named.startsWith(PERSONAL_DATA_ANSWER), named);
  assert.ok(!named.includes(PERSONAL_DATA_ANSWER), named);
  const unknown = await s.turn("is Priya's diabetes covered");
  assert.ok(!JSON.stringify(unknown.out).includes('[member:'), 'an unknown name was tokenised');
  assert.ok(!answerOf(unknown.out).answer.includes('[member:'));
});

test('other identifiers are still stripped: phone, policy number and Aadhaar-like number lead with the fixed line and never reach the model', opts, async t => {
  const s = await scenario(t);
  const phone = await s.turn("Asha's phone 9876543210, is hearing aid covered?");
  assert.ok(answerOf(phone.out).answer.startsWith(`${PERSONAL_DATA_ANSWER}\n\n`), answerOf(phone.out).answer);
  const policy = await s.turn('Policy no P/123456/01/2026/000001 - is Asha covered for hearing aids?');
  assert.ok(answerOf(policy.out).answer.startsWith(`${REGISTRY_ID_ANSWER}\n\n`), answerOf(policy.out).answer);
  const aadhaar = await s.turn('My aadhaar is 2345 6789 0123, is Kabir covered for hearing aids?');
  assert.ok(answerOf(aadhaar.out).answer.startsWith(`${PERSONAL_DATA_ANSWER}\n\n`), answerOf(aadhaar.out).answer);
  for (const body of s.bodies) {
    assert.ok(!body.includes('9876543210'));
    assert.ok(!body.replace(/\D/g, '').includes('9876543210'));
    assert.ok(!body.replace(/\D/g, '').includes('123456012026000001'));
    assert.ok(!body.replace(/\D/g, '').includes('234567890123'));
    assert.doesNotMatch(body, /Asha/i);
    assert.doesNotMatch(body, /Kabir/i);
  }
  const stored = phone.stored.find(turn => turn.role === 'user').text;
  assert.ok(!stored.includes('9876543210'), stored);
  assert.ok(stored.includes('Asha'), stored);
});

// Same as before this change: with no question left after the strip there is no privacy line (only a "my phone" style question gets the fixed answer),
// and the number must still never reach a model (the router may see the gate-redacted text, as before).
test('a member name beside a bare number and no question: the number and the name reach no model body and no answer', opts, async t => {
  const s = await scenario(t);
  const result = await s.turn("Asha's phone 9876543210");
  for (const body of s.bodies) {
    assert.ok(!body.replace(/\D/g, '').includes('9876543210'));
    assert.doesNotMatch(body, /Asha/i);
  }
  assert.ok(!JSON.stringify(result.out).includes('9876543210'));
  assert.ok(!JSON.stringify(result.out).includes('[member:'));
});

test('owner only: another household\'s member name is never loaded or replaced', opts, async t => {
  const s = await scenario(t);
  const result = await s.turn('is Meera Rao covered for hearing aids?');
  assert.ok(!JSON.stringify(result.out).includes('[member:'), 'a member of another household was tokenised');
  assert.ok(result.stored.find(turn => turn.role === 'user').text.includes('Meera'));
  for (const body of s.bodies) assert.ok(!body.includes('[member:'), body);
});
