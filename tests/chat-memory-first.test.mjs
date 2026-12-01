import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { at, insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { ProviderCallRepository } from '../src/backend/repositories/index.js';
import { signatureFor } from '../src/backend/services/reference-data-port.js';
import { strictMemoryIntent } from '../src/features/household-memory/select.js';
import { createModelRouter } from '../src/integrations/index.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { PolicyDigestRepository } from '../src/backend/repositories/policy-digest-repository.js';
import { eraseMemoryForDocuments } from '../src/backend/repositories/memory-erasure.js';
import { packCacheKey } from '../src/backend/services/reference-data-port.js';
import { hex } from './support/postgres-fixtures.mjs';
import { memoryIntent, selectMemoryLines } from '../src/features/household-memory/index.js';
import { compose } from '../src/features/household-memory/index.js';
import { memoryAnswerFrom } from '../src/backend/services/chat-v1-service.js';
import { SHOW_CONTACT_LABELS } from '../src/contracts/answer-card.js';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';

// Memory-first chat (ADR 0041): behind CHAT_MEMORY_FIRST_ENABLED an owner's personal cover question ("whom do I call for a claim", "when is
// renewal", "who is covered") is answered by code from the Household Cover Memory, cited, with zero model calls. Flag off changes nothing.
// Synthetic data only; the model is a local stub that counts every call. Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const PHONE = '1800-111-2222';
const PHONE_DIGITS = '18001112222';
const EMAIL = 'claims.desk@example.invalid';
const ENV = {
  HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic',
  ANTHROPIC_API_KEY: 'test-key-not-real', ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15',
  ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
};
const REGISTRY = 'registry/snapshot-v1';

async function scenario(t, override = {}) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  a.profileGrant = 'pi-a';
  a.coverageGrant = 'cr-a';
  await insert(handle.pool, 'consent_grants', { id: a.profileGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(handle.pool, 'consent_grants', { id: a.coverageGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  a.secondGrant = 'consent-a2';
  a.secondDocument = 'document-a2';
  await insert(handle.pool, 'consent_grants', { id: a.secondGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'document_processing' });
  await insert(handle.pool, 'document_uploads', { id: a.secondDocument, household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult, consent_grant_id: a.secondGrant });
  await insert(handle.pool, 'ocr_jobs', { id: 'ocr-a2', document_upload_id: a.secondDocument });
  a.secondPage = 'page-a2';
  await insert(handle.pool, 'source_pages', { id: a.secondPage, document_upload_id: a.secondDocument, ocr_job_id: 'ocr-a2' });
  await insert(handle.pool, 'adult_users', { id: 'adult-a-member' });
  await insert(handle.pool, 'household_roles', { id: 'role-a-member', household_id: a.household, adult_user_id: 'adult-a-member', role: 'member' });

  const env = { ...ENV, ...override };
  const sent = [];
  const events = [];
  const calls = { router: 0 };
  await insert(handle.pool, 'consent_scopes', { id: 'scope-a-anthropic', consent_grant_id: a.coverageGrant, resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient: 'anthropic' });
  const gateway = createChatModelGateway({
    env, router: createModelRouter({ env }), providerCalls: new ProviderCallRepository(db), budgetFor: createHouseholdDayBudget({ maxUsd: 1 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }),
    createAgent: settings => ({ async generate({ prompt }) { sent.push(`${settings.instructions}\n${prompt}`); if (parseRenderedReference(prompt).payload.intents) calls.router += 1; return { output: { ...V6_FIELDS, status: 'unknown', answer: 'No model answer.', factsUsed: [] }, totalUsage: { inputTokens: 1, outputTokens: 1 } }; } }),
  });
  const services = createBackendServices(db, { env, modelGateway: gateway, onWarn: event => events.push(event) });
  a.holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  a.secondHolding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.secondDocument, kind: 'top_up' });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready'");
  for (const [holding, documentId, pageId, policyId, date] of [[a.holding, a.document, a.page, a.policy, '2027-03-31'], [a.secondHolding, a.secondDocument, a.secondPage, null, '2027-08-14']]) {
    await services.memoryFacts.insertFact({
      householdId: a.household, holdingId: holding.id, policyId, consentGrantId: a.coverageGrant,
      provenance: { sourceDocumentId: documentId, sourcePageId: pageId }, factKey: 'end_date', tier: 'own_pdf', status: 'extracted_unverified', value: { value: { iso: date }, alternatives: [] },
    });
  }
  await services.premiums.recordPayment({ householdId: a.household, adultId: a.adult, holdingId: a.holding.id, amountPaise: 1_234_500, paidOn: '2026-01-15', channel: 'upi', consentGrantId: a.profileGrant });
  await services.premiums.addDue({ householdId: a.household, adultId: a.adult, holdingId: a.holding.id, dueOn: '2027-04-01', amountPaise: 1_234_500, consentGrantId: a.profileGrant });
  await insert(handle.pool, 'policy_members', { policy_id: a.policy, household_member_id: a.member });
  // Policy A has a confirmed UIN that the cached registry maps to one insurer, whose cached contacts hold a phone and an e-mail.
  await insert(handle.pool, 'policy_profiles', { id: 'profile-a', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported',
    policy_name_enc: services.columnCrypto.seal('policy_profiles', 'policy_name_enc', 'profile-a', 'Synthetic Plan'), policy_name_state: 'reported', confirmation_source: 'user_statement', confirmed_at: at, confirmed_by_adult_id: a.adult });
  await handle.pool.query('UPDATE policy_holdings SET policy_profile_id = $1 WHERE id = $2', ['profile-a', a.holding.id]);
  const registry = { products: [{ uinRaw: 'ABCHLIP12345V012021', insurerId: 'ins-one' }] };
  await services.referenceCache.put({ key: REGISTRY, body: registry, signature: signatureFor(registry), ttlMs: 86_400_000 });
  const contactBody = { data: [{ id: 'k-phone', kind: 'phone', value: PHONE, purpose: 'claims' }, { id: 'k-mail', kind: 'email', value: EMAIL, purpose: 'grievance' }] };
  await services.referenceCache.put({ key: 'insurer-contacts:ins-one', body: contactBody, signature: signatureFor(contactBody), ttlMs: 86_400_000 });

  const turn = async (message, adultId = a.adult) => {
    const principal = { adultId };
    const thread = (await services.chatV1.createThread({ principal, body: { household_id: a.household } })).thread;
    const out = [];
    const run = await services.chatV1.startTurn({ principal, threadId: thread.id, body: { message } });
    await run.run((event, data) => out.push([event, data]));
    const answer = out.find(([event]) => event === 'answer')?.[1] ?? null;
    const trace = answer ? await services.chatRepository.trace({ householdId: a.household, turnId: answer.turn_id }) : null;
    return { out, answer, trace, error: out.find(([event]) => event === 'error')?.[1] ?? null };
  };
  return { ...fresh, a, env, sent, events, calls, services, turn };
}

// What flag off must keep: everything the client sees except the per-turn ids and time.
const visible = ({ answer }) => ({ ...answer, turn_id: null, created_at: null, elapsed_ms: null });
const metaOf = ({ out }) => out.filter(([event]) => event === 'meta').map(([event, data]) => [event, { ...data, thread_id: null }]);

test('memoryIntent: closed intents in order, a ranking question is not a lookup', () => {
  assert.equal(memoryIntent('Whom do I call for a claim?'), 'contact');
  assert.equal(memoryIntent('When is my policy renewal?'), 'renewal');
  assert.equal(memoryIntent('What is my premium?'), 'premium');
  assert.equal(memoryIntent('Who is covered under my policy?'), 'covered');
  assert.equal(memoryIntent('Who is my TPA?'), 'tpa');
  assert.equal(memoryIntent('How many network hospitals do I have?'), 'hospitals');
  assert.equal(memoryIntent('Which hospital is the best in Pune?'), null);
  assert.equal(memoryIntent('Best cashless hospitals near me'), null);
  assert.equal(memoryIntent('What is the waiting period for cataract?'), null);
});

test('selectMemoryLines: only cited lines, never a declaration, within the caps', () => {
  const composed = {
    sections: [
      { key: 'people', markdown: '## People\n\n- [Policy A] Self, 40s [owner statement] ^member:m1\n- plain line without an id\n- [Policy A] Declared condition: x [owner statement] ^decl:d1\n- [Policy A] Spouse [owner statement] ^member:not-cited\n' },
      { key: 'declarations_consistency', markdown: '## D\n\n- [Policy A] Declared condition: y [owner statement] ^decl:d2\n' },
    ],
    lines: [{ id: 'member:m1', policy: 'Policy A', factClass: 'personal_value' }, { id: 'decl:d1', policy: 'Policy A', factClass: 'declaration' }, { id: 'decl:d2', policy: 'Policy A', factClass: 'declaration' }],
  };
  assert.deepEqual(selectMemoryLines(composed, 'covered').map(line => line.id), ['member:m1']);
  assert.deepEqual(selectMemoryLines(composed, 'renewal'), []);
  assert.deepEqual(selectMemoryLines(composed, null), []);
  const many = { sections: [{ key: 'people', markdown: Array.from({ length: 30 }, (_, index) => `- [Policy A] Member ${index} [owner statement] ^member:m${index}`).join('\n') }], lines: Array.from({ length: 30 }, (_, index) => ({ id: `member:m${index}`, policy: 'Policy A', factClass: 'personal_value' })) };
  assert.equal(selectMemoryLines(many, 'covered').length, 12);
});

test('memoryAnswerFrom: a contact line never carries the value; the action references the contact id', () => {
  const holding = { id: 'h1', createdAt: '2026-01-01T00:00:00Z', unreadable: false, insurerId: 'ins-one', insurerName: 'Synthetic Insurer', facts: [] };
  const composed = { ...compose({ householdId: 'hh', holdings: [holding], contacts: { 'ins-one': [{ id: 'k-phone', kind: 'phone', value: PHONE, purpose: 'claims' }] } }), contacts: { 'ins-one': [{ id: 'k-phone', kind: 'phone', value: PHONE, purpose: 'claims' }] } };
  const answer = memoryAnswerFrom(composed, 'contact');
  assert.equal(answer.lines.length, 1);
  assert.equal(answer.lines[0].text, 'Policy A insurer helpline (claims)');
  // I362: a claims contact is shown through show_contact; the action holds the contact id only, the guard attaches the value.
  assert.deepEqual(answer.actions, [{ kind: 'show_contact', label: SHOW_CONTACT_LABELS.phone.claims, contactId: 'k-phone' }]);
  assert.deepEqual(answer.trace.chunkIds, ['contact:k-phone']);
  assert.equal(JSON.stringify(answer.lines).includes('1800'), false);
});

test('memoryIntent S4: helpline and member-list phrasings (EN + Hinglish) resolve; adversarial phrasings stay null', () => {
  const contact = ['What is the claims helpline number?', 'Claim kaise karun? Helpline number kya hai?', 'Claim ke liye insurer ko kahan call karna hai? Helpline kya hai?',
    'Kisko call karun claim ke liye?', 'Insurer ka number do', 'Claim ka number batao', 'Helpline number dijiye'];
  for (const question of contact) assert.equal(memoryIntent(question), 'contact', question);
  const covered = ['Who is covered under my policy?', 'Policy mein kaun kaun cover hai?', 'Kis kis ko cover mila hai?', 'Who all are insured?', 'Which family members are insured on this policy?'];
  for (const question of covered) assert.equal(memoryIntent(question), 'covered', question);
  const keepOld = ['What is my phone number?', 'Should I call a doctor?', "What is the nominee's phone number?", 'Ambulance ka number kya hai?', 'Doctor ko call karun?',
    'Renewal waiting period kya hai?', 'Is my mother covered for cataract?', 'Nominee name change process kya hai?', 'Are football injuries excluded?', 'Number do', 'Which family members are covered for cataract?'];
  // Round 1 rows: the loose intent may still match a trigger word, so the strict whole-question gate (the one the flag uses) must be null.
  const strictKeepOld = ['Who is covered for cataract?', 'Who is covered under maternity?', 'who all are covered for maternity', 'Which members have PED?', 'Kis kis ko cover hai diabetes mein?',
    'kaun kaun cover hai knee surgery mein', 'hospital helpline kya hai', 'Network hospital ka helpline number kya hai?', 'TPA helpline number kya hai?',
    'grievance against hospital kaise karun', 'Should I go to hospital? helpline kya hai', 'Claim file karne ka process kya hai aur insurer ka helpline number kya hai?'];
  for (const question of keepOld) assert.equal(memoryIntent(question), null, question);
  for (const question of [...keepOld, ...strictKeepOld]) assert.equal(strictMemoryIntent(question), null, question);
});

test('S4 flag on, memory-first off: helpline and who-is-covered (EN + Hinglish) are served from memory, 0 model calls, contact value only via show_contact', opts, async t => {
  const s = await scenario(t, { CHAT_CONTACT_MEMBERS_ENABLED: 'true' });
  assert.equal(s.env.CHAT_MEMORY_FIRST_ENABLED, undefined);
  for (const question of ['What is the claims helpline number?', 'Claim kaise karun? Helpline number kya hai?']) {
    const turn = await s.turn(question);
    assert.equal(turn.error, null);
    assert.equal(turn.answer.answer_source, 'deterministic');
    assert.equal(turn.answer.answer.includes(PHONE), false);
    assert.equal(turn.answer.card.actions.find(item => item.kind === 'show_contact').contact.value, PHONE);
    assert.ok(turn.trace.chunkIds.includes('contact:k-phone'));
  }
  for (const question of ['Who is covered under my policy?', 'Policy mein kaun kaun cover hai?']) {
    const turn = await s.turn(question);
    assert.equal(turn.answer.status, 'evidence_found');
    assert.ok(turn.trace.chunkIds.some(id => id.startsWith('member:')), JSON.stringify(turn.trace));
  }
  assert.equal(s.sent.length, 0, 'no model call on a memory turn');
  assert.deepEqual(s.events.filter(event => event?.event === 'chat_memory_served').map(event => event.intent), ['contact', 'contact', 'covered', 'covered']);
  // The narrow flag never opens renewal or premium lookups.
  const renewal = await s.turn('When is my policy renewal?');
  assert.equal(renewal.trace.chunkIds.some(id => id.startsWith('due:')), false);
});

test('S4 flag off: unset, "false" and "TRUE" serve helpline and member questions exactly as base (no memory event)', opts, async t => {
  const s = await scenario(t);
  const questions = ['What is the claims helpline number?', 'Policy mein kaun kaun cover hai?'];
  const unset = [];
  for (const question of questions) unset.push(await s.turn(question));
  for (const value of ['false', 'TRUE']) {
    s.env.CHAT_CONTACT_MEMBERS_ENABLED = value;
    for (const [index, question] of questions.entries()) assert.deepEqual(visible(await s.turn(question)), visible(unset[index]), `${value}: ${question}`);
  }
  assert.equal(s.events.some(event => event?.event === 'chat_memory_served'), false);
});

test('S4 flag on: adversarial phrasings keep their decline or old answer, no memory event', opts, async t => {
  const s = await scenario(t);
  const questions = ['What is my phone number?', 'Should I call a doctor?', "What is the nominee's phone number?", 'Ambulance ka number kya hai?', 'Doctor ko call karun?',
    'Renewal waiting period kya hai?', 'Is my mother covered for cataract?', 'Nominee name change process kya hai?', 'Are football injuries excluded?',
    'Who is covered for cataract?', 'who all are covered for maternity', 'Kis kis ko cover hai diabetes mein?', 'hospital helpline kya hai', 'TPA helpline number kya hai?',
    'Should I go to hospital? helpline kya hai', 'Claim file karne ka process kya hai aur insurer ka helpline number kya hai?'];
  const base = [];
  for (const question of questions) base.push(await s.turn(question));
  s.env.CHAT_CONTACT_MEMBERS_ENABLED = 'true';
  for (const [index, question] of questions.entries()) assert.deepEqual(visible(await s.turn(question)), visible(base[index]), question);
  assert.equal(s.events.some(event => event?.event === 'chat_memory_served'), false);
});

test('S4 flag on: a non-owner (member viewer) gets no contact action and no memory line for helpline or member questions', opts, async t => {
  const s = await scenario(t, { CHAT_CONTACT_MEMBERS_ENABLED: 'true' });
  for (const question of ['What is the claims helpline number?', 'Policy mein kaun kaun cover hai?']) {
    const member = await s.turn(question, 'adult-a-member');
    assert.equal(member.error, null, question);
    assert.ok(member.answer?.answer, `a real answer exists: ${question}`);
    const text = JSON.stringify(member.out);
    assert.equal(text.includes('show_contact'), false, question);
    assert.equal(text.includes(PHONE), false, question);
    assert.equal(text.includes('Policy A'), false, question);
    assert.equal(member.trace?.chunkIds?.some(id => /^(contact|pay|due|member|hosp):/.test(id)) ?? false, false);
  }
  assert.equal(s.events.some(event => event?.event === 'chat_memory_served'), false);
});

test('flag on: contact, renewal and covered questions make 0 model calls, cite ids, contact value only through the resolved action', opts, async t => {
  const s = await scenario(t);
  s.env.CHAT_MEMORY_FIRST_ENABLED = 'true';

  const contact = await s.turn('Whom do I call for a claim?');
  assert.equal(contact.error, null);
  assert.equal(contact.answer.answer_source, 'deterministic');
  assert.equal(contact.answer.status, 'evidence_found');
  assert.equal(contact.answer.answer.includes(PHONE), false);
  assert.equal(contact.answer.answer.includes(PHONE_DIGITS), false);
  assert.equal(contact.answer.answer.includes(EMAIL), false);
  assert.match(contact.answer.answer, /Policy A insurer helpline \(claims\)/);
  assert.equal(contact.answer.card.status, 'evidence_found');
  // RM4.5: a claims contact is never a "call the insurer" action; the card offers the fixed follow-up and holds no contact value at all.
  // I362: the grievance contact keeps its action; the claims phone is shown through show_contact and its value rides only in the guard-attached contact.
  assert.deepEqual(contact.answer.card.actions.map(item => item.kind).sort(), ['grievance_path', 'show_contact']);
  assert.equal(contact.answer.card.actions.find(item => item.kind === 'show_contact').contact.value, PHONE);
  assert.equal(JSON.stringify({ ...contact.answer.card, actions: [] }).includes(PHONE), false);
  assert.ok(contact.trace.chunkIds.includes('contact:k-phone'));
  assert.equal(contact.trace.mode, 'facts_only');

  const renewal = await s.turn('When is my policy renewal?');
  assert.equal(renewal.error, null);
  assert.equal(renewal.answer.status, 'evidence_found');
  assert.match(renewal.answer.answer, /Policy A/);
  assert.match(renewal.answer.answer, /Policy B/);
  assert.match(renewal.answer.answer, /2027-04-01/);
  assert.match(renewal.answer.answer, /2027-08-15/);
  assert.equal(renewal.trace.holdingIds.includes(s.a.holding.id), true);
  assert.equal(renewal.trace.holdingIds.includes(s.a.secondHolding.id), true);
  assert.ok(renewal.trace.chunkIds.some(id => id.startsWith('due:')), JSON.stringify(renewal.trace));

  const premium = await s.turn('What is my premium?');
  assert.equal(premium.answer.status, 'evidence_found');
  assert.ok(premium.trace.chunkIds.some(id => id.startsWith('pay:') || id.startsWith('due:')), JSON.stringify(premium.trace));

  const covered = await s.turn('Who is covered under my policy?');
  assert.equal(covered.answer.status, 'evidence_found');
  assert.ok(covered.trace.chunkIds.some(id => id.startsWith('member:')), JSON.stringify(covered.trace));

  assert.equal(s.sent.length, 0, 'no model call on a memory turn');
  assert.deepEqual(s.events.filter(event => event?.event === 'chat_memory_served').map(event => event.intent), ['contact', 'renewal', 'premium', 'covered']);
});

test('flag off: unset and "false" give the same output, no memory line, no memory trace id', opts, async t => {
  const s = await scenario(t);
  const questions = ['Whom do I call for a claim?', 'When is my policy renewal?', 'Who is covered under my policy?'];
  const unset = [];
  for (const question of questions) unset.push(await s.turn(question));
  s.env.CHAT_MEMORY_FIRST_ENABLED = 'false';
  const off = [];
  for (const question of questions) off.push(await s.turn(question));
  s.env.CHAT_MEMORY_FIRST_ENABLED = 'TRUE';
  const wrongCase = [];
  for (const question of questions) wrongCase.push(await s.turn(question));
  questions.forEach((_, index) => {
    assert.deepEqual(visible(off[index]), visible(unset[index]));
    assert.deepEqual(visible(wrongCase[index]), visible(unset[index]));
    assert.deepEqual(metaOf(off[index]), metaOf(unset[index]));
    assert.equal(off[index].trace.chunkIds.some(id => /^(contact|pay|due|member|hosp|decl):/.test(id)), false);
    assert.equal(JSON.stringify(unset[index].answer).includes(PHONE), false);
  });
  assert.equal(s.events.some(event => event?.event === 'chat_memory_served'), false);
});

test('flag on: a non-owner gets no memory line and no model call; a ranking question is not memory-answered', opts, async t => {
  const s = await scenario(t);
  s.env.CHAT_MEMORY_FIRST_ENABLED = 'true';
  const member = await s.turn('When is my policy renewal?', 'adult-a-member');
  const text = JSON.stringify(member.out);
  assert.equal(text.includes('Policy A'), false);
  assert.equal(text.includes('2027-04-01'), false);
  assert.equal(member.trace?.chunkIds?.some(id => /^(contact|pay|due|member|hosp):/.test(id)) ?? false, false);

  const best = await s.turn('Which hospital is the best in Pune?');
  assert.equal(best.trace.chunkIds.some(id => /^(contact|pay|due|member|hosp):/.test(id)), false);
  assert.equal(s.events.some(event => event?.event === 'chat_memory_served'), false);
  assert.equal(s.sent.length, 0);
});

test('flag on: a withdrawn reading grant skips memory (mayReadFacts false)', opts, async t => {
  const s = await scenario(t);
  s.env.CHAT_MEMORY_FIRST_ENABLED = 'true';
  await s.handle.pool.query('UPDATE consent_grants SET revoked_at = $1 WHERE id = $2', [new Date().toISOString(), s.a.consent]);
  await s.handle.pool.query('UPDATE consent_grants SET revoked_at = $1 WHERE id = $2', [new Date().toISOString(), s.a.secondGrant]);
  const renewal = await s.turn('When is my policy renewal?');
  assert.equal(JSON.stringify(renewal.out).includes('2027-04-01'), false);
  assert.equal(s.events.some(event => event?.event === 'chat_memory_served'), false);
});

// Runs one question flag on, then flag off, on the same data; returns what the client saw and the model calls each arm made.
async function bothArms(s, message, adultId = s.a.adult) {
  const arm = async flag => {
    if (flag) s.env.CHAT_MEMORY_FIRST_ENABLED = 'true'; else delete s.env.CHAT_MEMORY_FIRST_ENABLED;
    const sentBefore = s.sent.length;
    const routerBefore = s.calls.router;
    const result = await s.turn(message, adultId);
    return { ...result, sent: s.sent.slice(sentBefore), router: s.calls.router - routerBefore };
  };
  const on = await arm(true);
  const off = await arm(false);
  return { on, off };
}
const sameForClient = (on, off) => {
  assert.deepEqual(visible(on), visible(off));
  assert.deepEqual(metaOf(on), metaOf(off));
};
const noMemoryTrace = result => assert.equal(result.trace.chunkIds.some(id => /^(contact|pay|due|member|hosp|digest):/.test(id)), false);

test('flag on: a personal-data question keeps the personal-data decline, same as flag off', opts, async t => {
  const s = await scenario(t);
  const { on, off } = await bothArms(s, 'What is my phone number?');
  sameForClient(on, off);
  noMemoryTrace(on);
  assert.equal(s.events.some(event => event?.event === 'chat_memory_served'), false);
});

test('flag on: "call a doctor" and "call an ambulance" keep the scope decline, same as flag off', opts, async t => {
  const s = await scenario(t);
  for (const message of ['Should I call a doctor for my chest pain?', 'Should I call an ambulance?']) {
    const { on, off } = await bothArms(s, message);
    sameForClient(on, off);
    noMemoryTrace(on);
  }
  assert.equal(s.events.some(event => event?.event === 'chat_memory_served'), false);
});

test('flag on: a renewal waiting period or a premium grace period question is not a renewal or premium lookup', opts, async t => {
  const s = await scenario(t);
  assert.equal(memoryIntent('What is the renewal waiting period for PED?'), null);
  assert.equal(memoryIntent('What is the grace period to pay premium?'), null);
  for (const message of ['What is the renewal waiting period for PED?', 'What is the grace period to pay premium?']) {
    const { on, off } = await bothArms(s, message);
    sameForClient(on, off);
    noMemoryTrace(on);
  }
  assert.equal(s.events.some(event => event?.event === 'chat_memory_served'), false);
});

test('flag on, router on: the router runs exactly as flag off when memory had no answer (build throws)', opts, async t => {
  const s = await scenario(t, { CHAT_ROUTER_ENABLED: 'true' });
  // The memory build reads the premium dues; with the table gone it throws, the turn falls through, and the router must still run.
  await s.handle.pool.query('ALTER TABLE premium_dues RENAME TO premium_dues_gone');
  const { on, off } = await bothArms(s, 'Whom do I call?');
  assert.ok(off.router >= 1, 'the router runs on flag off for this question');
  assert.equal(on.router, off.router);
  assert.equal(s.events.some(event => event?.event === 'chat_memory_served'), false);
});

test('flag on: a 100-char contact id is hashed in the trace so the turn still stores', opts, async t => {
  const s = await scenario(t);
  const longId = `k-${'x'.repeat(98)}`;
  assert.equal(longId.length, 100);
  const body = { data: [{ id: longId, kind: 'phone', value: PHONE, purpose: 'claims' }] };
  await s.services.referenceCache.put({ key: 'insurer-contacts:ins-one', body, signature: signatureFor(body), ttlMs: 86_400_000 });
  s.env.CHAT_MEMORY_FIRST_ENABLED = 'true';
  const contact = await s.turn('Whom do I call for a claim?');
  assert.equal(contact.error, null);
  assert.equal(contact.answer.status, 'evidence_found');
  assert.ok(contact.trace.chunkIds.every(id => id.length <= 100), JSON.stringify(contact.trace.chunkIds));
  assert.ok(contact.trace.chunkIds.some(id => id.startsWith('contact:sha256:')), JSON.stringify(contact.trace.chunkIds));
});

// The digest seeding of tests/chat-digest.test.mjs: one insurer-terms version linked to the holding and a stored digest of cited lines.
const DIGEST_VERSION = 'ver_mf_1';
async function seedDigest(s, lines) {
  const packBody = { packVersion: 'f'.repeat(64), product: { productId: 'prod_mf' }, version: { versionId: DIGEST_VERSION }, documents: [{ documentId: 'doc_mf', sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }], chunks: [{ id: 'doc_mf:p1:c0', documentId: 'doc_mf', pageNumber: 1, text: 'Synthetic wording text printed in this wording.' }] };
  await s.services.fssHandoffs.link({ householdId: s.a.household, holdingId: s.a.holding.id, productId: 'prod_mf', versionId: DIGEST_VERSION, matchedBy: 'uin', confidence: 'high' });
  await s.services.referenceCache.put({ key: packCacheKey('pages', DIGEST_VERSION), body: packBody, signature: signatureFor(packBody) });
  await new PolicyDigestRepository(s.db).upsertDigest({
    householdId: s.a.household, holdingId: s.a.holding.id, status: 'ready', digestMd: '# Policy digest\n', lineIndex: lines, sourceFingerprint: hex('a'), fssVersionId: DIGEST_VERSION, packSignature: hex('b'),
    ownDocumentIds: [s.a.document], ownConsentGrantIds: [s.a.consent], modelConsentGrantId: s.a.coverageGrant, promptVersion: 'policy-digest-v1', modelId: 'model-x',
    sectionsBuilt: [...new Set(lines.map(line => line.section))], lineIds: lines.map(line => line.id), buildStats: { calls: 1 }, now: '2026-11-24T10:00:00.000Z',
  });
}
const digestLine = (s, over) => ({ id: 'dl_00000000000000e1', section: 'claims', sub: null, topic: 'tpa', source: 'insurer_wording', sourceRef: 'ip:doc_mf:1', documentId: 'doc_mf', versionId: DIGEST_VERSION, page: 1,
  quote: 'Claims are handled by the third party administrator named in the schedule.', statement: 'Claims are handled by the TPA Synthetic Care Services.', status: 'extracted_unverified', ...over });

test('flag on: each memory line carries the tier of its origin and the answer text has no source tag', opts, async t => {
  const s = await scenario(t);
  s.env.REFERENCE_DATA_ENABLED = 'true';
  await seedDigest(s, [digestLine(s)]);
  s.env.CHAT_MEMORY_FIRST_ENABLED = 'true';
  const tiers = result => result.answer.card.sources.map(source => source.tier);
  const tpa = await s.turn('Who is my TPA?');
  assert.equal(tpa.answer.status, 'evidence_found');
  assert.match(tpa.answer.answer, /Synthetic Care Services/);
  assert.ok(tiers(tpa).includes('ida_wording'), JSON.stringify(tpa.answer.card.sources));
  assert.equal(tiers(tpa).includes('own_pdf'), false);
  const covered = await s.turn('Who is covered under my policy?');
  assert.equal(covered.answer.status, 'evidence_found');
  assert.deepEqual([...new Set(tiers(covered))], ['user_declaration']);
  const contact = await s.turn('Whom do I call for a claim?');
  assert.equal(contact.answer.status, 'evidence_found');
  assert.deepEqual([...new Set(tiers(contact))], ['ida_wording']);
  // Erasure of a holding's document finds a memory-served thread through these holding ids (tests/household-memory-erasure.test.mjs).
  assert.ok(contact.trace.holdingIds.includes(s.a.holding.id), JSON.stringify(contact.trace));
  for (const result of [tpa, covered, contact, await s.turn('When is my policy renewal?')]) {
    for (const tag of ['[own_pdf', '[insurer_wording', '[owner statement', '[reference']) assert.equal(result.answer.answer.includes(tag), false, `${tag} in ${result.answer.answer}`);
  }
  assert.equal(s.sent.length, 0);
});

test('flag on: a coverage question outside the memory intents reaches the model exactly as flag off', opts, async t => {
  const s = await scenario(t);
  s.env.REFERENCE_DATA_ENABLED = 'true';
  s.env.CHAT_DIGEST_ENABLED = 'true';
  await seedDigest(s, [digestLine(s, { id: 'dl_00000000000000e2', section: 'sublimits', topic: 'procedure_sublimit', quote: 'Knee replacement is covered up to INR 150000 per policy year.', statement: 'Knee replacement is covered up to 150000 per policy year.' })]);
  const { on, off } = await bothArms(s, 'Does my policy cover knee replacement?');
  assert.ok(off.sent.length >= 1 && on.sent.length >= 1, `gateway calls on ${on.sent.length} off ${off.sent.length}`);
  assert.ok(on.sent.length <= 2 && off.sent.length <= 2);
  assert.deepEqual(on.sent, off.sent);
  sameForClient(on, off);
  assert.equal(s.events.some(event => event?.event === 'chat_memory_served'), false);
});

test('flag on: another household owner with no holdings gets flag-off output and never household A\'s label', opts, async t => {
  const s = await scenario(t);
  const b = await seedWorld(s.handle.pool, 'b');
  const turnAsB = async message => {
    const principal = { adultId: b.adult };
    const thread = (await s.services.chatV1.createThread({ principal, body: { household_id: b.household } })).thread;
    const out = [];
    const run = await s.services.chatV1.startTurn({ principal, threadId: thread.id, body: { message } });
    await run.run((event, data) => out.push([event, data]));
    const answer = out.find(([event]) => event === 'answer')?.[1] ?? null;
    return { out, answer };
  };
  const message = 'Whom do I call for a claim?';
  s.env.CHAT_MEMORY_FIRST_ENABLED = 'true';
  const on = await turnAsB(message);
  delete s.env.CHAT_MEMORY_FIRST_ENABLED;
  const off = await turnAsB(message);
  assert.deepEqual(visible(on), visible(off));
  assert.deepEqual(metaOf(on), metaOf(off));
  assert.equal(JSON.stringify(on.out).includes('Policy A'), false);
  assert.equal(JSON.stringify(on.out).includes(PHONE), false);
});

// ---- Compare intent (gap G6, decision D10, step E2): "Which of my policies has the lower co-pay?" ----
const COMPARE_QUESTION = 'Which of my policies has the lower co-pay?';
// Same insertFact shape as the end_date facts in scenario(); a percent value is { bp }, so 1000 reads as 10%.
async function seedCopay(s, [[holding, documentId, pageId, policyId, bp]]) {
  await s.services.memoryFacts.insertFact({
    householdId: s.a.household, holdingId: holding.id, policyId, consentGrantId: s.a.coverageGrant,
    provenance: { sourceDocumentId: documentId, sourcePageId: pageId }, factKey: 'copay_percent', tier: 'own_pdf', status: 'extracted_unverified', value: { value: { bp }, alternatives: [] },
  });
}
const copayRowA = (s, bp) => [[s.a.holding, s.a.document, s.a.page, s.a.policy, bp]];
const copayRowB = (s, bp) => [[s.a.secondHolding, s.a.secondDocument, s.a.secondPage, null, bp]];

test('compare, flag on, single holding: the compare question is served as flag off, no memory event, no memory trace', opts, async t => {
  const s = await scenario(t);
  await seedCopay(s, copayRowA(s, 1000));
  // The memory loader reads only parsed, conflicts and ready holdings, so Policy B drops out and one holding remains.
  await s.handle.pool.query("UPDATE policy_holdings SET status = 'uploaded' WHERE id = $1", [s.a.secondHolding.id]);
  const { on, off } = await bothArms(s, COMPARE_QUESTION);
  sameForClient(on, off);
  noMemoryTrace(on);
  assert.equal(JSON.stringify(on.out).includes('Policy B'), false);
  assert.equal(s.events.some(event => event?.event === 'chat_memory_served'), false);
});

test('compare, flag on, copay on one policy only: no partial answer, served as flag off', opts, async t => {
  const s = await scenario(t);
  await seedCopay(s, copayRowA(s, 1000));
  const { on, off } = await bothArms(s, COMPARE_QUESTION);
  sameForClient(on, off);
  noMemoryTrace(on);
  assert.equal(s.events.some(event => event?.event === 'chat_memory_served'), false);
});

test('compare, flag off: unset, "false" and wrong-case "TRUE" give byte-identical output for the compare question', opts, async t => {
  const s = await scenario(t);
  await seedCopay(s, copayRowA(s, 1000));
  await seedCopay(s, copayRowB(s, 2000));
  const unset = await s.turn(COMPARE_QUESTION);
  s.env.CHAT_MEMORY_FIRST_ENABLED = 'false';
  const off = await s.turn(COMPARE_QUESTION);
  s.env.CHAT_MEMORY_FIRST_ENABLED = 'TRUE';
  const wrongCase = await s.turn(COMPARE_QUESTION);
  assert.deepEqual(visible(off), visible(unset));
  assert.deepEqual(visible(wrongCase), visible(unset));
  assert.deepEqual(metaOf(off), metaOf(unset));
  assert.deepEqual(metaOf(wrongCase), metaOf(unset));
  noMemoryTrace(unset);
  noMemoryTrace(off);
  assert.equal(s.events.some(event => event?.event === 'chat_memory_served'), false);
});

test('compare, flag on, two holdings with copay facts: both cited copay lines, 0 model calls, memory event emitted', opts, async t => {
  const s = await scenario(t);
  await seedCopay(s, copayRowA(s, 1000));
  await seedCopay(s, copayRowB(s, 2000));
  s.env.CHAT_MEMORY_FIRST_ENABLED = 'true';
  const sentBefore = s.sent.length;
  const result = await s.turn(COMPARE_QUESTION);
  assert.equal(result.error, null);
  assert.equal(result.answer.answer_source, 'deterministic');
  assert.equal(result.answer.status, 'evidence_found');
  assert.match(result.answer.answer, /\[Policy A\] Copay percent: 10%/);
  assert.match(result.answer.answer, /\[Policy B\] Copay percent: 20%/);
  assert.ok(result.trace.factIds.length >= 2, JSON.stringify(result.trace));
  assert.equal(s.sent.length - sentBefore, 0, 'no model call on a compare memory turn');
  assert.equal(s.calls.router, 0);
  assert.deepEqual(s.events.filter(event => event?.event === 'chat_memory_served').map(event => event.intent), ['compare']);
  for (const tag of ['[own_pdf', '[insurer_wording', '[owner statement', '[reference']) assert.equal(result.answer.answer.includes(tag), false, `${tag} in ${result.answer.answer}`);
});
