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
import { ANSWER_CARD_ACTION_KINDS, ANSWER_CARD_LIMITS, ASK_FOLLOWUP_LABEL, SHOW_CONTACT_LABELS, validateAnswerCardShape } from '../src/contracts/answer-card.js';
import { CHAT_INTENTS } from '../src/features/ai-analysis/gateway-contract.js';
import { buildTurnCardDraft, guardTurnAnswer } from '../src/backend/services/chat-answer-card.js';
import { guardAnswerCard, unknownCard } from '../src/features/chat-answer-guard/index.js';
import { compose } from '../src/features/household-memory/index.js';
import { containsContactValue } from '../src/features/chat-answer-guard/insurer-contact.js';
import { execSync } from 'node:child_process';
import { holdingsOfWordingDocuments, memoryAnswerFrom } from '../src/backend/services/chat-v1-service.js';

// I362: a contact answer shows the insurer's claims or service contact through a guarded show_contact action. The guard alone attaches the value from
// the trusted contact; answer text never carries one; every decline keeps its fixed reply. Also pins the RM4.5 nits (no fallbackContactId, one
// document_uploads query per wording-sources call). Synthetic data only; the model is a local stub. Needs PostgreSQL (TEST_DATABASE_URL).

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

// Counts every SQL text sent through the service database, so a test can assert how many queries one turn issues.
const sqlLog = [];
const wrapDb = db => new Proxy(db, { get(target, key) { const value = target[key]; return typeof value === 'function' ? (...args) => { if (typeof args[0] === 'string') sqlLog.push(args[0]); return value.apply(target, args); } : value; } });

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
  const services = createBackendServices(wrapDb(db), { env: { ...ENV_RUN }, modelGateway: gateway, clock });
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
// Recorded on base (before the single-query change): the same source -> holding mapping must hold after it.
const EXPECTED_HOLDING_IDS = [['insurer_wording', 'holding'], ['insurer_wording', 'holding'], ['fact', 'holding']];

// The queries wordingSources uses to find a document's case: base ran one per document (`WHERE id = ? AND household_id = ?`, no lifecycle filter); now one ANY(...) query.
const CASE_QUERY = /SELECT (?:id, )?case_id FROM document_uploads WHERE (?:id = \? AND household_id = \?$|household_id = \? AND id = ANY)/;

const trustedContacts = [
  { id: 'c-claims-phone', kind: 'phone', value: '1800-000-0001', purpose: 'claims', documents: 3 },
  { id: 'c-service-email', kind: 'email', value: 'care@example.test', purpose: 'service', documents: 2 },
  { id: 'c-grievance-phone', kind: 'phone', value: '1800-000-0002', purpose: 'grievance', documents: 1 },
  { id: 'c-other-phone', kind: 'phone', value: '1800-000-0003', purpose: 'other', documents: 1 },
  { id: 'c-mobile-claims', kind: 'phone', value: '98765 43210', purpose: 'claims', documents: 1 },
];
const composedFor = contacts => {
  const holding = { id: 'h1', createdAt: '2026-01-01T00:00:00Z', unreadable: false, insurerId: 'ins-one', insurerName: 'Synthetic Insurer', facts: [] };
  const byInsurer = { 'ins-one': contacts };
  return { ...compose({ householdId: 'hh', holdings: [holding], contacts: byInsurer }), contacts: byInsurer };
};

test('1: contract: show_contact accepts a contact id, no other kind but grievance_path does, a draft contact is rejected, labels are fixed', () => {
  assert.deepEqual(ANSWER_CARD_ACTION_KINDS.slice(-1), ['show_contact']);
  const shape = actions => validateAnswerCardShape({ ...unknownCard(), actions });
  assert.equal(shape([{ kind: 'show_contact', label: 'Claims helpline', contactId: 'c1' }]).valid, true);
  for (const kind of ANSWER_CARD_ACTION_KINDS) {
    const withId = shape([{ kind, label: 'x', contactId: 'c1' }]).valid;
    assert.equal(withId, kind === 'grievance_path' || kind === 'show_contact', kind);
    assert.equal(shape([{ kind, label: 'x', contact: { kind: 'phone', value: '1800-000-0001' } }]).valid, false, `${kind} with a draft contact`);
  }
  assert.equal(shape([{ kind: 'show_contact', label: 'x', contactId: 7 }]).valid, false);
  const labels = Object.values(SHOW_CONTACT_LABELS).flatMap(group => Object.values(group));
  assert.equal(labels.length, 4);
  for (const label of labels) assert.ok(typeof label === 'string' && label.length > 0 && label.length <= ANSWER_CARD_LIMITS.label && !/\bcall\b/i.test(label), label);
});

test('2: memoryAnswerFrom: claims and service contacts become show_contact, grievance keeps its action, other and non-toll-free are never shown', () => {
  const answer = memoryAnswerFrom(composedFor(trustedContacts), 'contact', 'whom do I call for a claim');
  assert.ok(answer);
  const byId = Object.fromEntries(answer.actions.filter(action => action.contactId).map(action => [action.contactId, action]));
  assert.deepEqual(byId['c-claims-phone'], { kind: 'show_contact', label: SHOW_CONTACT_LABELS.phone.claims, contactId: 'c-claims-phone' });
  assert.equal(byId['c-grievance-phone']?.kind, 'grievance_path');
  assert.equal(byId['c-other-phone'], undefined);
  assert.equal(byId['c-mobile-claims'], undefined);
  assert.ok(answer.actions.length <= ANSWER_CARD_LIMITS.actions);
  assert.deepEqual(Object.keys(answer.contacts).sort(), Object.keys(byId).sort());
  for (const line of answer.lines) assert.equal(containsContactValue(line.text), false, line.text);
});

test('2b: a service e-mail is shown with its e-mail label; a hidden contact serves nothing', () => {
  const emailOnly = memoryAnswerFrom(composedFor([trustedContacts[1]]), 'contact');
  assert.deepEqual(emailOnly.actions, [{ kind: 'show_contact', label: SHOW_CONTACT_LABELS.email.service, contactId: 'c-service-email' }]);
  // The picker already hides a non-toll-free or untagged contact, so no line and no action is served for it.
  assert.equal(memoryAnswerFrom(composedFor([trustedContacts[4]]), 'contact'), null);
  assert.equal(memoryAnswerFrom(composedFor([trustedContacts[3]]), 'contact'), null);
});

test('3: guard: show_contact carries the trusted value after release; an untrusted id or a draft contact is dropped', () => {
  const answer = memoryAnswerFrom(composedFor(trustedContacts), 'contact', 'whom do I call for a claim');
  const turn = { status: 'evidence_found', text: answer.lines.map(line => line.text).join('\n'), wording: [], facts: [{ factId: 'contact-fact', tier: 'ida_wording', status: 'reviewed_reference', quote: 'Contact details printed in the insurer document.', page: 1, holdingId: 'h1' }], actions: answer.actions };
  const result = guardTurnAnswer(turn, { contacts: answer.contacts });
  assert.equal(result.released, true, JSON.stringify(result.failedChecks));
  for (const action of result.card.actions.filter(item => item.kind === 'show_contact')) {
    const trusted = answer.contacts[action.contactId];
    assert.deepEqual(action.contact, { kind: trusted.kind, value: trusted.value });
  }
  assert.ok(result.card.actions.some(action => action.kind === 'show_contact'));
  const drop = (actions, contacts) => guardTurnAnswer({ ...turn, actions }, { contacts });
  const missing = drop([{ kind: 'show_contact', label: 'Claims helpline', contactId: 'c-not-there' }], answer.contacts);
  assert.equal(missing.released, false);
  assert.ok(missing.failedChecks.some(id => /contact/i.test(id)), JSON.stringify(missing.failedChecks));
  const invalid = drop([{ kind: 'show_contact', label: 'Claims helpline', contactId: 'c-mobile-claims' }], { 'c-mobile-claims': trustedContacts[4] });
  assert.equal(invalid.released, false);
  assert.ok(invalid.failedChecks.some(id => /contact/i.test(id)), JSON.stringify(invalid.failedChecks));
  const drafted = drop([{ kind: 'show_contact', label: 'Claims helpline', contactId: 'c-claims-phone', contact: { kind: 'phone', value: '1800-999-9999' } }], answer.contacts);
  assert.equal(drafted.released, false);
});

test('4: declines keep their fixed reply and never carry show_contact', opts, async t => {
  const { ask } = await scenario(t, { routes: OUT_OF_SCOPE_ROUTES });
  const declines = [
    ['my phone number', PERSONAL_DATA_ANSWER], ["Sunita's phone number", PERSONAL_DATA_ANSWER], ['call a doctor', MEDICAL_ADVICE_ANSWER],
    ['call an ambulance', "I could not find an ambulance limit in your documents or the insurer's wording for your plan."],
    ['nominee phone number', PERSONAL_DATA_ANSWER],
  ];
  for (const [question, expected] of declines) {
    const turn = await ask(question);
    assert.ok(turn.reply, `${question}: ${JSON.stringify(turn.error)}`);
    assert.equal(turn.reply.answer, expected, question);
    assert.equal(JSON.stringify(turn.reply).includes('show_contact'), false, question);
  }
});

test('5: nits: no fallbackContactId or call_insurer in src; one document_uploads query per wording-sources call; holding ids unchanged', opts, async t => {
  const grep = word => { try { return execSync(`grep -rn ${word} src`, { encoding: 'utf8' }); } catch { return ''; } };
  assert.equal(grep('fallbackContactId'), '');
  assert.equal(grep('call_insurer'), '');
  assert.equal(guardAnswerCard.toString().includes('fallbackContactId'), false);
  const { ask, holding, second } = await scenario(t, { withSecondHolding: true, routes: OUT_OF_SCOPE_ROUTES });
  const seen = [];
  for (const question of ['Is cataract surgery covered?', 'What is the pre-existing waiting period for cataract?', 'What is the room rent limit?', 'What is the PED waiting period?']) {
    const before = sqlLog.length;
    const turn = await ask(question, null, { allHoldings: true });
    assert.ok(turn.reply, question);
    const caseQueries = sqlLog.slice(before).filter(sql => CASE_QUERY.test(sql)).length; assert.ok(caseQueries <= 1, `${question}: ${caseQueries}`);
    for (const source of turn.reply.sources) seen.push([source.kind, source.holding_id === holding.id ? 'holding' : source.holding_id === second.id ? 'second' : source.holding_id]);
  }
  assert.deepEqual(seen, EXPECTED_HOLDING_IDS);
});

// Base behaviour (one lookup per document), kept here as the oracle the batched lookup must equal.
async function baseHoldingOfDocument({ one, householdId, documentId, documents, holdingIds }) {
  let found = documents.find(item => item.documentId === documentId)?.holdingId ?? null;
  if (found === null) {
    const own = await one(documentId, householdId);
    if (own?.case_id) for (const item of documents) {
      const linked = await one(item.documentId, householdId);
      if (linked?.case_id === own.case_id) { found = item.holdingId; break; }
    }
  }
  if (found === null && holdingIds.length === 1) found = holdingIds[0];
  return found;
}

test('6: holdingsOfWordingDocuments equals the per-document base result with exactly one case query', async () => {
  const caseOf = { dA: 'cA', dB: 'cB', dX: 'cA', dY: 'cB', dZ: 'cZ' };
  const queries = [];
  const database = { many: async (sql, params) => { queries.push(sql); return params[1].filter(id => caseOf[id]).map(id => ({ id, case_id: caseOf[id] })); } };
  const one = async documentId => (caseOf[documentId] ? { case_id: caseOf[documentId] } : null);
  const linkedDocuments = [{ documentId: 'dA', holdingId: 'hA' }, { documentId: 'dB', holdingId: 'hB' }];
  const scenarios = [
    ['a: case-sibling document takes its sibling holding', ['dX'], linkedDocuments, ['hA', 'hB'], { dX: 'hA' }],
    ['b: one holding in scope, no link', ['dZ'], linkedDocuments, ['hOnly'], { dZ: 'hOnly' }],
    ['c: two holdings in scope, no link: null, never guessed', ['dZ'], linkedDocuments, ['hA', 'hB'], { dZ: null }],
    ['d: two different unlinked cited documents each take their own sibling holding', ['dX', 'dY'], linkedDocuments, ['hA', 'hB'], { dX: 'hA', dY: 'hB' }],
    ['e: linked cited document keeps its holding and needs no lookup', ['dA'], linkedDocuments, ['hA', 'hB'], { dA: 'hA' }],
  ];
  for (const [name, cited, documents, holdingIds, expected] of scenarios) {
    queries.length = 0;
    const result = await holdingsOfWordingDocuments({ database, householdId: 'hh', citedDocumentIds: cited, documents, holdingIds });
    assert.deepEqual(Object.fromEntries(result), expected, name);
    for (const documentId of cited) assert.equal(result.get(documentId), await baseHoldingOfDocument({ one, householdId: 'hh', documentId, documents, holdingIds }), `${name}: equals base`);
    assert.equal(queries.length, name.startsWith('e:') ? 0 : 1, `${name}: case queries`);
    assert.ok(queries.every(sql => CASE_QUERY.test(sql)));
  }
});
