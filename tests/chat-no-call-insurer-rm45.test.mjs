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
import { MEDICAL_ADVICE_ANSWER, PRODUCT_ADVICE_ANSWER, SCOPE_SENTENCE } from '../src/features/insurance-rules/chat-router.js';
import { CLAIM_DECISION_ANSWER, NOMINEE_ANSWER, OPTIONAL_COVERS_ANSWER, PAYOUT_CALC_ANSWER, PERSONAL_DATA_ANSWER, REGISTRY_ID_ANSWER } from '../src/features/insurance-rules/chat-intent.js';
import { MEMBER_RELATIONSHIPS } from '../src/contracts/member-relationships.js';
import { ANSWER_CARD_ACTION_KINDS, ASK_FOLLOWUP_LABEL, validateAnswerCardShape } from '../src/contracts/answer-card.js';
import { CHAT_INTENTS } from '../src/features/ai-analysis/gateway-contract.js';
import { buildTurnCardDraft, guardTurnAnswer } from '../src/backend/services/chat-answer-card.js';
import { CONTACT_PURPOSES, unknownCard } from '../src/features/chat-answer-guard/index.js';
import { compose } from '../src/features/household-memory/index.js';
import { memoryAnswerFrom } from '../src/backend/services/chat-v1-service.js';

// RM4.5 (T6): chat never tells a person to call the insurer. Every producer of an unknown or contact card now offers one fixed follow-up
// (ASK_FOLLOWUP_LABEL), only a grievance contact keeps its action, every decline keeps its fixed reply, and every source names its holding.
// Why it exists: call_insurer contradicted the product rule that conflicts resolve in code, and the app needs the holding id to open the right policy.
// Synthetic data only (the family L1: Ravi, Asha, Kabir, Sunita); the model is a local stub. Needs PostgreSQL (TEST_DATABASE_URL).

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
const agent = (bodies, routes = []) => () => ({
  async generate(request) {
    bodies.push(JSON.stringify(request));
    const payload = parseRenderedReference(request.prompt).payload;
    if (payload.intents) {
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

async function scenario(t, { env: extraEnv = {}, routes = [], clock = () => new Date(`${TODAY}T10:00:00.000Z`), withSecondHolding = false } = {}) {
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
    loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent: agent(bodies, routes),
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
    // #679: coverage is keyed per holding, so the second holding holds its own PED wait; without it the PED question is not fully answered by code.
    await services.memoryFacts.insertFact({
      householdId: a.household, holdingId: second.id, consentGrantId: a.coverageGrant, provenance: { sourceDocumentId: 'document-a2', sourcePageId: 'page-a2' },
      factKey: 'waiting_ped', tier: 'own_pdf', status: 'extracted_unverified', value: { value: { days: 730 }, alternatives: [] },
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
const RELATION_WORD = Object.freeze({ spouse: 'wife', son: 'son', daughter: 'daughter', mother: 'mother', father: 'father', sibling: 'brother', in_law: 'in-law', other: 'relative' });
// The router stub routes these to out_of_scope, as the production router model does (the deterministic scope check does not know them).
const OUT_OF_SCOPE_ROUTES = ['call a doctor', 'have cancer', 'the weather', 'who won the match']
  .map(needle => [needle, { status: 'extracted_unverified', intent: 'unknown', canonical_question: needle, sources: ['out_of_scope'] }]);
const WAITING_ANSWER = "Cataract surgery has a 24 month waiting period (policy wording, page 1).\n\nSource: the insurer's general wording for your plan, not your uploaded documents.";
const FIXED = [
  ['my phone number', PERSONAL_DATA_ANSWER], ['what is my mobile number', PERSONAL_DATA_ANSWER], ['call a doctor', MEDICAL_ADVICE_ANSWER],
  ['which doctor should I call', MEDICAL_ADVICE_ANSWER], ['should mum take insulin', MEDICAL_ADVICE_ANSWER], ["Sunita's phone number", PERSONAL_DATA_ANSWER],
  ['renewal waiting period', WAITING_ANSWER], ['do I have cancer', MEDICAL_ADVICE_ANSWER], ['what is the weather', SCOPE_SENTENCE], ['who won the match', SCOPE_SENTENCE],
];
const TEMPLATES = [
  ["{who}'s phone number", PERSONAL_DATA_ANSWER], ["what is {who}'s mobile number", PERSONAL_DATA_ANSWER], ['should {who} take insulin', MEDICAL_ADVICE_ANSWER],
  ['does {who} have cancer', MEDICAL_ADVICE_ANSWER], ['call a doctor for {who}', MEDICAL_ADVICE_ANSWER],
];
const kinds = card => (card.actions ?? []).map(action => action.kind);
const isFollowUp = action => action.kind === 'ask_followup' && action.label === ASK_FOLLOWUP_LABEL && Object.keys(action).length === 2;

test('1a: every unknown card producer offers exactly one ask_followup and never call_insurer', () => {
  const email = { id: 'c-mail', kind: 'email', value: 'care@insurer.example', purpose: 'service' };
  const phone = { id: 'c-phone', kind: 'phone', value: '1800-111-2222', purpose: 'claims' };
  const cards = [
    buildTurnCardDraft({ status: 'unknown', text: 'x', wording: [], facts: [] }).card,
    buildTurnCardDraft({ status: 'evidence_found', text: 'x', wording: [], facts: [] }).card,
    unknownCard(), unknownCard({ contact: email }), unknownCard({ contact: phone }),
    guardTurnAnswer({ status: 'unknown', text: 'x', wording: [], facts: [] }).card,
    guardTurnAnswer({ status: 'evidence_found', text: 'x', wording: [], facts: [] }).card,
    guardTurnAnswer({ status: 'evidence_found', text: 'Listed surgeries have a waiting period of 36 months.', wording: [{ documentId: 'd', page: 1, ref: 'r', text: 'Cataract has a waiting period of 24 months.', tier: 'own_pdf' }] }).card,
  ];
  for (const card of cards) {
    assert.ok(kinds(card).every(kind => ANSWER_CARD_ACTION_KINDS.includes(kind) && kind !== 'call_insurer'), JSON.stringify(card.actions));
    assert.equal(card.status, 'unknown');
    assert.equal(card.actions.length, 1);
    assert.ok(isFollowUp(card.actions[0]), JSON.stringify(card.actions));
    assert.equal(JSON.stringify(card).includes('care@insurer.example'), false);
    assert.equal(JSON.stringify(card).includes('1800-111-2222'), false);
  }
});

test('1b: contact intent over one contact per purpose: grievance keeps grievance_path, every other purpose is ask_followup', () => {
  for (const purpose of CONTACT_PURPOSES) {
    for (const kind of ['phone', 'email']) {
      const contact = { id: `c-${purpose}-${kind}`, kind, value: kind === 'phone' ? '1800-111-2222' : 'desk@insurer.example', purpose };
      const holding = { id: 'h1', createdAt: '2026-01-01T00:00:00Z', unreadable: false, insurerId: 'ins-one', insurerName: 'Synthetic Insurer', facts: [] };
      const contacts = { 'ins-one': [contact] };
      const composed = { ...compose({ householdId: 'hh', holdings: [holding], contacts }), contacts };
      const answer = memoryAnswerFrom(composed, 'contact');
      // The picker hides an "other" contact, so no line is served for it; nothing may then be offered either.
      if (answer === null) { assert.equal(purpose, 'other', `${purpose} ${kind} gave no answer`); continue; }
      assert.ok(answer.actions.length >= 1);
      for (const action of answer.actions) {
        assert.notEqual(action.kind, 'call_insurer');
        if (purpose === 'grievance') assert.equal(action.kind, 'grievance_path');
        // I362: a claims or service contact is shown through show_contact (the guard attaches its value); nothing else is handed to the guard.
        else if (purpose === 'claims' || purpose === 'service') assert.equal(action.kind, 'show_contact');
        else { assert.deepEqual(action, { kind: 'ask_followup', label: ASK_FOLLOWUP_LABEL }); }
      }
      if (purpose !== 'grievance' && purpose !== 'claims' && purpose !== 'service') assert.deepEqual(answer.contacts, {}, 'an untagged contact is never handed to the guard as an action target');
    }
  }
});

test('1c: call_insurer is not an action kind and the shape check rejects it', () => {
  assert.equal(ANSWER_CARD_ACTION_KINDS.includes('call_insurer'), false);
  const card = { ...unknownCard(), actions: [{ kind: 'call_insurer', label: 'Call your insurer' }] };
  const result = validateAnswerCardShape(card);
  assert.equal(result.valid, false);
  assert.ok(result.errors.includes('actions[0]'));
  assert.equal(validateAnswerCardShape({ ...unknownCard(), actions: [{ kind: 'ask_followup', label: ASK_FOLLOWUP_LABEL, contactId: 'c1' }] }).valid, false, 'contactId is only for grievance_path');
});

test('2: whole-turn sweep: no intent, no decline and no card carries call_insurer', opts, async t => {
  const { ask } = await scenario(t, { routes: OUT_OF_SCOPE_ROUTES });
  // Every intent value from code goes through the card builders (a card does not depend on the intent), then real turns cover every decline type.
  for (const intent of CHAT_INTENTS) {
    for (const status of ['unknown', 'evidence_found']) assert.equal(JSON.stringify(guardTurnAnswer({ status, text: `${intent} answer`, wording: [], facts: [] }).card).includes('call_insurer'), false, intent);
  }
  const declines = [
    ['what is my policy number', REGISTRY_ID_ANSWER], ['will my claim be approved', CLAIM_DECISION_ANSWER], ['my phone number', PERSONAL_DATA_ANSWER],
    ['should mum take insulin', MEDICAL_ADVICE_ANSWER], ['which is the best health insurance plan to buy', PRODUCT_ADVICE_ANSWER], ['what is the weather', SCOPE_SENTENCE],
    ['who is my nominee', NOMINEE_ANSWER], ['which optional covers have I taken', OPTIONAL_COVERS_ANSWER], ['how much will I get for my claim', PAYOUT_CALC_ANSWER],
  ];
  const seenIntents = new Set();
  for (const [question, expected] of declines) {
    const turn = await ask(question);
    assert.ok(turn.reply, `${question}: ${JSON.stringify(turn.error)}`);
    assert.equal(turn.reply.answer, expected, question);
    assert.equal(JSON.stringify(turn.reply).includes('call_insurer'), false, question);
    seenIntents.add(turn.reply.intent);
  }
  for (const question of ['What is the room rent limit?', 'Is cataract surgery covered?', 'Are hearing aids covered?', 'mummy ka diabetes kab se cover hai?', 'what did I ask earlier?', 'Is a spaceship ride covered?', 'how do I claim?', 'is knee replacement covered', 'What is the PED waiting period?']) {
    const turn = await ask(question);
    assert.ok(turn.reply, `${question}: ${JSON.stringify(turn.error)}`);
    assert.equal(JSON.stringify(turn.reply).includes('call_insurer'), false, question);
    assert.ok(turn.reply.card.actions.every(action => ANSWER_CARD_ACTION_KINDS.includes(action.kind)), question);
    seenIntents.add(turn.reply.intent);
  }
  assert.ok([...seenIntents].every(intent => CHAT_INTENTS.includes(intent)));
});

test('3: declines keep their fixed replies for every relation word (replies equal the base recording)', opts, async t => {
  const { ask } = await scenario(t, { routes: OUT_OF_SCOPE_ROUTES });
  const phrases = [...FIXED];
  for (const relation of MEMBER_RELATIONSHIPS) {
    if (relation === 'self') continue;
    assert.ok(relation in RELATION_WORD, `the test has no relation word for ${relation}`);
    for (const [template, expected] of TEMPLATES) phrases.push([template.replace('{who}', RELATION_WORD[relation]), expected]);
  }
  assert.equal(phrases.length, FIXED.length + 5 * (MEMBER_RELATIONSHIPS.length - 1));
  for (const [phrase, expected] of phrases) {
    const turn = await ask(phrase);
    assert.ok(turn.reply, `${phrase}: ${JSON.stringify(turn.error)}`);
    assert.equal(turn.reply.answer, expected, phrase);
    assert.ok(kinds(turn.reply.card).every(kind => kind !== 'call_insurer'), phrase);
    // The fallback reply is a bug for a decline-type phrasing, never a snapshot.
    assert.doesNotMatch(turn.reply.answer, /isn't in your documents/, phrase);
  }
});

test('4: every source names its holding; a holding of another household never appears', opts, async t => {
  const { ask, holding, second, otherHolding } = await scenario(t, { withSecondHolding: true, routes: OUT_OF_SCOPE_ROUTES });
  const mine = new Set([holding.id, second.id]);
  const seen = { fact: 0, wording: 0, insurer_wording: 0, card: 0 };
  for (const question of ['What is the room rent limit?', 'What is the PED waiting period?', 'Are hearing aids covered?', 'Is cataract surgery covered?', 'What is the pre-existing waiting period for cataract?']) {
    const turn = await ask(question, null, { allHoldings: true });
    assert.ok(turn.reply, `${question}: ${JSON.stringify(turn.error)}`);
    for (const source of turn.reply.sources) {
      assert.ok(Object.hasOwn(source, 'holding_id'), `${question}: ${JSON.stringify(source)}`);
      if (source.kind === 'insurer_wording') assert.ok(source.holding_id === null || typeof source.holding_id === 'string');
      else assert.equal(typeof source.holding_id, 'string', JSON.stringify(source));
      if (source.holding_id !== null) assert.ok(mine.has(source.holding_id) && source.holding_id !== otherHolding.id, `${question}: ${source.holding_id}`);
      seen[source.kind] += 1;
    }
    for (const source of turn.reply.card.sources) {
      assert.equal(typeof source.holdingId, 'string', `${question}: ${JSON.stringify(source)}`);
      assert.ok(mine.has(source.holdingId));
      seen.card += 1;
    }
    for (const fact of turn.reply.facts_used) assert.ok(mine.has(fact.holding_id), 'facts_used keeps its own holding_id');
    assert.equal(JSON.stringify(turn.reply).includes(otherHolding.id), false);
  }
  assert.ok(seen.fact > 0 && seen.card > 0, JSON.stringify(seen));
  assert.ok(seen.wording + seen.insurer_wording > 0, JSON.stringify(seen));
});

test('4b: a card the guard drops still returns the unknown card with no sources', () => {
  const result = guardTurnAnswer({ status: 'evidence_found', text: 'Listed surgeries have a waiting period of 36 months.', wording: [{ documentId: 'd', page: 1, ref: 'r', text: 'Cataract has a waiting period of 24 months.', tier: 'own_pdf', holdingId: 'h1' }] });
  assert.equal(result.released, false);
  assert.deepEqual(result.card.sources, []);
  assert.ok(isFollowUp(result.card.actions[0]));
  const kept = guardTurnAnswer({ status: 'evidence_found', text: 'Cataract has a waiting period of 24 months.', wording: [{ documentId: 'd', page: 1, ref: 'r', text: 'Cataract has a waiting period of 24 months.', tier: 'own_pdf', holdingId: 'h1' }] });
  assert.equal(kept.card.sources[0].holdingId, 'h1');
});
