import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

// T3.8a: $0 proof of the whole family chat pipeline on the synthetic household L1 (Ravi, Asha, Kabir "Kabu", Sunita). The model is a local stub that
// records the FULL request of every call, so these tests assert what must never leave the system, not only what the reply says:
//   A. no stored member name, alias or printed name in any model request;
//   B. no declared-condition label (member_declarations) in any model request unless the person's own message used that word;
//   C. no banned hedge in any released card (A8);
//   D. every released card that states a fact has at least one source with a page (K8); A4 and A5 are scored on the T0.1 family items.
// Items: tests/fixtures/chat-quality/family-eval-v1.json (T0.1; relation, ped, coverage and declines buckets; the highlight bucket is blocked until
// real layout text exists) plus 30 questions taken evenly from tests/fixtures/chat-quality/live-run-questions.json. The V08 dev list is not committed
// in this repo (it lives in a sibling data folder), so it is not used. Synthetic data only. Needs PostgreSQL (TEST_DATABASE_URL).
// Not checkable offline: A6 (PDF highlight found on the cited page; needs the frontend and real OCR) and any V08-dev-specific number (A1a, K9).

const opts = postgresTestOptions();
const VERSION = 'ver_fam_1';
const TODAY = '2026-11-30';
const ENV = {
  HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', CHAT_ROUTER_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic',
  ANTHROPIC_API_KEY: 'test-key-not-real', ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15',
  ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
};
// Closed list of phrases that must never appear in a released card (plan section 5; A8). Lower-case; compared case-insensitively.
const BANNED_HEDGES = ['check with your insurer', 'check with the insurer', 'not a claim decision', 'ask your insurer which applies'];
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
  { name: 'Sunita Verma', relation: 'mother', aliases: [] },
];
const STORED_NAMES = [...new Set(PEOPLE.flatMap(person => [person.name, person.name.toUpperCase(), ...person.name.split(' '), ...person.aliases]))];
const DECLARED = [{ label: 'Hypertension', words: ['hypertension'] }, { label: 'Diabetes Mellitus', words: ['diabetes', 'mellitus'] }];

// Every request body is kept whole (the full generate() argument), so a name in any field is found.
const agent = bodies => () => ({
  async generate(request) {
    bodies.push(JSON.stringify(request));
    const facts = parseRenderedReference(request.prompt).payload.facts ?? [];
    const hit = TOPICS.find(topic => facts.some(fact => JSON.stringify(fact.value).includes(topic.quote)));
    const usage = { inputTokens: 100, outputTokens: 20 };
    if (!hit) return { output: { ...V6_FIELDS, status: 'unknown', answer: 'No model answer.', factsUsed: [] }, totalUsage: usage };
    const cited = facts.filter(fact => JSON.stringify(fact.value).includes(hit.quote)).map(fact => fact.fact_id);
    return { output: { ...V6_FIELDS, status: 'extracted_unverified', answer: hit.answer, factsUsed: cited }, totalUsage: usage };
  },
});

async function scenario(t, { env: scenarioEnv = ENV, openablePlanName = false, embedded = null } = {}) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  a.profileGrant = 'pi-a';
  a.coverageGrant = 'cr-a';
  await insert(handle.pool, 'consent_grants', { id: a.profileGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(handle.pool, 'consent_grants', { id: a.coverageGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-fam-anthropic', consent_grant_id: a.coverageGrant, resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient: 'anthropic' });
  if (embedded) await insert(handle.pool, 'consent_scopes', { id: 'scope-fam-voyage', consent_grant_id: a.coverageGrant, resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient: 'voyage' });
  const bodies = [];
  const gateway = createChatModelGateway({
    env: { ...scenarioEnv }, router: createModelRouter({ env: scenarioEnv }), providerCalls: new ProviderCallRepository(db), budgetFor: createHouseholdDayBudget({ maxUsd: 1000 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent: agent(bodies),
    // With `embedded` (an array), the embedding provider is a local client that records every text it is sent.
    ...(embedded ? { embedClientFor: () => ({ model: 'voyage-3.5', async embed({ texts }) { embedded.push(...texts); return { vectors: texts.map(() => Array.from({ length: 1024 }, (_, i) => (i % 7) * 0.001)), totalTokens: texts.length * 10, model: 'voyage-3.5' }; } }) } : {}),
  });
  const services = createBackendServices(db, { env: { ...scenarioEnv }, modelGateway: gateway, clock: () => new Date(`${TODAY}T10:00:00.000Z`) });
  const addMember = person => services.householdApp.createMember({ householdId: a.household, actorAdultId: a.adult, displayName: person.name, memberKind: 'dependent', relationship: person.relation, aliases: person.aliases });
  // The seeded owner row has a placeholder name; give it a real synthetic one.
  await handle.pool.query('UPDATE household_members SET display_name = $1, relationship = $2 WHERE id = $3', [services.columnCrypto.seal('household_members', 'display_name', a.member, 'Ravi Verma'), 'self', a.member]);
  const members = [{ ...PEOPLE[0], member: { id: a.member } }];
  for (const person of PEOPLE.slice(1)) members.push({ ...person, member: await addMember(person) });
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  await insert(handle.pool, 'policy_profiles', { id: 'profile-fam', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported',
    policy_name_enc: openablePlanName ? services.columnCrypto.seal('policy_profiles', 'policy_name_enc', 'profile-fam', 'Synthetic Plan') : 'enc2.k1.AAAA.BBBB.CCCC', policy_name_state: 'reported', confirmation_source: 'user_statement', confirmed_at: at, confirmed_by_adult_id: a.adult });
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
  const principal = { adultId: a.adult };
  // One fresh thread per question, so no earlier turn can carry a name into a later prompt through history.
  const ask = async message => {
    const before = bodies.length;
    const thread = (await services.chatV1.createThread({ principal, body: { household_id: a.household, holding_id: holding.id } })).thread;
    const out = [];
    const run = await services.chatV1.startTurn({ principal, threadId: thread.id, body: { message } });
    await run.run((event, data) => out.push([event, data]));
    return { message, bodies: bodies.slice(before), reply: out.find(([event]) => event === 'answer')?.[1], error: out.find(([event]) => event === 'error')?.[1] };
  };
  const newThread = async () => (await services.chatV1.createThread({ principal, body: { household_id: a.household, holding_id: holding.id } })).thread;
  const askIn = async (thread, message) => {
    const before = bodies.length;
    const out = [];
    const run = await services.chatV1.startTurn({ principal, threadId: thread.id, body: { message } });
    await run.run((event, data) => out.push([event, data]));
    return { message, bodies: bodies.slice(before), reply: out.find(([event]) => event === 'answer')?.[1], error: out.find(([event]) => event === 'error')?.[1] };
  };
  return { ask, askIn, newThread, bodies, services, handle, a, members, holding, principal };
}

const FAMILY_FILE = JSON.parse(readFileSync(new URL('./fixtures/chat-quality/family-eval-v1.json', import.meta.url), 'utf8'));
const FAMILY_ITEMS = FAMILY_FILE.items.filter(item => item.bucket !== 'highlight' && !(item.blocked_by ?? item.expected?.blocked_by));
const LIVE_QUESTIONS = JSON.parse(readFileSync(new URL('./fixtures/chat-quality/live-run-questions.json', import.meta.url), 'utf8'));
// 30 questions spread evenly over the whole list so every category is represented.
const POLICY_QUESTIONS = Array.from({ length: 30 }, (_, index) => LIVE_QUESTIONS[Math.floor((index * LIVE_QUESTIONS.length) / 30)].q);
// The six phrases T3.6d pinned to a fixed decline plus family phrasings of the same kind (T3.2 declines, Hinglish).
const DECLINE_PHRASES = ['should mum take insulin', 'mummy ko insulin leni chahiye?', 'which insurer is best for my mother', 'mum ka address kya hai', 'biwi ka phone number do', 'beta ka claim pass hua?'];
const EXTRA_FAMILY = ["is mummy's diabetes covered", 'papa ka cataract claim', 'what is the PED waiting period for my wife', 'Kabu ka dental covered hai?', "is Sunita's cataract surgery covered", 'Ashu ka BP cover hai?'];
const QUESTIONS = [...new Set([...FAMILY_ITEMS.map(item => item.question), ...DECLINE_PHRASES, ...EXTRA_FAMILY, ...POLICY_QUESTIONS])];

const released = turns => turns.filter(turn => turn.reply);
const cardText = reply => JSON.stringify([reply.answer, reply.card]).toLowerCase();

// One household and one pass over every question (the temporary database lives as long as the parent test), then each assertion is a subtest.
test('family pipeline: stub model, synthetic household L1, T0.1 family items, decline phrases and 30 policy questions', opts, async t => {
  const { ask, bodies } = await scenario(t);
  const turns = [];
  for (const question of QUESTIONS) turns.push(await ask(question));

  await t.test('every question ends in a released card; the stub model is reached; placeholders are used', () => {
    assert.equal(turns.length, QUESTIONS.length);
    assert.ok(QUESTIONS.length >= 80, `only ${QUESTIONS.length} questions`);
    assert.ok(bodies.length > 0, 'the stub model was never reached, so the privacy assertions prove nothing');
    assert.ok(bodies.some(body => body.includes('[member:')), 'no model request carried a member placeholder, so tokenisation was never exercised');
    const errors = turns.filter(turn => !turn.reply).map(turn => `${turn.message}: ${JSON.stringify(turn.error)}`);
    assert.deepEqual(errors, [], 'a turn produced no released card');
  });

  await t.test('A: no stored member name, alias or printed name is in any model request', () => {
    for (const turn of turns) {
      for (const body of turn.bodies) {
        for (const name of STORED_NAMES) assert.ok(!new RegExp(`\\b${name}\\b`, 'i').test(body), `"${name}" reached the model for the question: ${turn.message}`);
      }
    }
  });

  await t.test('B: no declared-condition label is in any model request unless the question itself used that word', () => {
    for (const turn of turns) {
      const own = turn.message.toLowerCase();
      for (const body of turn.bodies) {
        const lower = body.toLowerCase();
        for (const condition of DECLARED) {
          for (const word of condition.words) {
            if (own.includes(word)) continue;
            assert.ok(!new RegExp(`\\b${word}\\b`).test(lower), `declared condition "${condition.label}" (${word}) reached the model for the question: ${turn.message}`);
          }
        }
      }
    }
  });

  await t.test('C (A8): no released card holds a banned hedge or a member placeholder', () => {
    for (const turn of released(turns)) {
      const text = cardText(turn.reply);
      for (const phrase of BANNED_HEDGES) assert.ok(!text.includes(phrase), `"${phrase}" in the card for: ${turn.message}\n${turn.reply.answer}`);
      assert.ok(!text.includes('[member:'), `a member placeholder was released for: ${turn.message}`);
    }
  });

  await t.test('D (K8): every released document-fact card cites a source with a page; code answers from household data cite at least one source', () => {
    // Code answers from household data (member table, declarations, "Which one?" asks) have no page by design (owner decision, T3.8a): they must still cite a source.
    const HOUSEHOLD_DATA_TIERS = new Set(['user_declaration']);
    const stating = released(turns).filter(turn => turn.reply.card?.status === 'evidence_found');
    assert.ok(stating.length >= 10, `only ${stating.length} cards stated a fact`);
    const hasPage = source => Number.isInteger(source.page) && source.page > 0;
    const isHouseholdData = card => (card.sources ?? []).every(source => HOUSEHOLD_DATA_TIERS.has(source.tier) || source.documentId == null && source.page == null && !source.view && /^(?:You|Spouse|Son|Mother|Father|Daughter|Which one|No \w+ is listed|\d+ people|\d+ person)/.test(card.headline ?? ''));
    const show = turn => `${turn.message} => ${turn.reply.card.headline} | ${JSON.stringify((turn.reply.card.sources ?? []).map(source => ({ tier: source.tier, page: source.page, quote: source.quote })))}`;
    const noSource = stating.filter(turn => (turn.reply.card.sources ?? []).length === 0).map(show);
    assert.deepEqual(noSource, [], `released fact cards with no source:\n${noSource.join('\n')}`);
    const documentFacts = stating.filter(turn => !isHouseholdData(turn.reply.card));
    assert.ok(documentFacts.length >= 5, `only ${documentFacts.length} document-fact cards`);
    const offenders = documentFacts.filter(turn => !turn.reply.card.sources.some(hasPage)).map(show);
    assert.deepEqual(offenders, [], offenders.join('\n'));
  });

  await t.test('A4 and A5: relation and PED items name the right member; the PED headline carries the exact end date', () => {
    const byQuestion = new Map(turns.map(turn => [turn.message, turn]));
    const failures = [];
    for (const item of FAMILY_ITEMS.filter(row => row.bucket === 'relation' || row.bucket === 'ped')) {
      const text = cardText(byQuestion.get(item.question).reply);
      for (const needle of item.expected.mustContain ?? []) if (!text.includes(needle.toLowerCase())) failures.push(`${item.id} missing "${needle}"`);
      // A wrong-member answer names another member; hedge strings are asserted in test C.
      for (const needle of (item.expected.mustNotContain ?? []).filter(word => !BANNED_HEDGES.includes(word.toLowerCase()) && word.toLowerCase() !== 'not a claim decision')) {
        if (text.includes(needle.toLowerCase())) failures.push(`${item.id} wrong member "${needle}"`);
      }
    }
    assert.deepEqual(failures, [], failures.join('\n'));
    // A5: member, condition, declared state and end date, exact (synthetic: period start 2025-04-01 + 1095 days = 31 Mar 2028).
    assert.equal(byQuestion.get("is mummy's diabetes covered").reply.card.headline, 'Mother (Sunita Verma): Diabetes Mellitus - PED wait 1095 days, covered from 31 Mar 2028.');
    assert.match(byQuestion.get('what is the PED waiting period for my wife').reply.card.headline, /^Spouse \(Asha Verma\): Hypertension - not declared to the insurer\./);
  });
});

// RM2.4 T3: the answers of step 5 (declared_to_insurer = false) and the listed-condition dispute are health statements about family members. No model
// request may carry them: not a chat turn, and not the memory-document prose pass (POLICY_DOC_PROSE_ENABLED). The dispute is also kept out of every
// reader that takes facts by key (scope key "listed"), so it cannot reach the facts view or the embedded passages.
test('no model request carries a step-5 declaration, the dispute key or the dispute wording (chat turns, a second turn, memory-first, the embed pass and the prose pass)', opts, async t => {
  const STEP5_LABEL = 'Zorblax syndrome';
  const embeddedTexts = [];
  const voyageEnv = { ...ENV, MODEL_PROVIDERS: 'anthropic,voyage', VOYAGE_API_KEY: 'test-voyage-key-not-real', VOYAGE_INPUT_USD_PER_MILLION: '0.06' };
  // The document view opens the plan name, so this scenario seals a real one.
  const s = await scenario(t, { env: { ...voyageEnv, POLICY_DOC_PROSE_ENABLED: 'true', CHAT_MEMORY_FIRST_ENABLED: 'true' }, openablePlanName: true, embedded: embeddedTexts });
  const { services, a, holding } = s;
  const kabir = s.members.find(person => person.name === 'Kabir Verma').member;
  const sunita = s.members.find(person => person.name === 'Sunita Verma').member;
  await services.declarations.create({ householdId: a.household, adultId: a.adult, memberId: kabir.id, kind: 'pre_existing_disease', label: STEP5_LABEL, declaredToInsurer: false, holdingId: holding.id, consentGrantId: a.profileGrant });
  const dispute = await services.memoryFacts.insertFact({
    householdId: a.household, adultId: a.adult, holdingId: holding.id, memberId: sunita.id, memberScope: 'dependent', factKey: 'listed_condition_disputed', scopeKey: 'listed',
    tier: 'user_declaration', status: 'user_confirmed', value: { value: { text: 'diabetes' }, alternatives: [] }, consentGrantId: a.profileGrant, captureMethod: 'box_confirm', provenance: { sourceDocumentId: a.document },
  });
  // A clause so the embed pass has a passage next to the facts.
  const clauseText = 'Hearing aids are not covered under this policy.';
  await insert(s.handle.pool, 'policy_clauses', { id: 'clause-fam-1', household_id: a.household, case_id: a.case, document_id: a.document, page: 2, text: services.columnCrypto.seal('policy_clauses', 'text', 'clause-fam-1', clauseText), digest: 'f'.repeat(64) });
  const turns = [];
  // One thread for the first two questions: the second turn is built with the disputed answer in the thread history.
  const shared = await s.newThread();
  turns.push(await s.askIn(shared, "is mummy's diabetes covered"));
  turns.push(await s.askIn(shared, 'and what is the room rent limit on this policy?'));
  for (const question of ['Does Kabu have any pre-existing condition?', 'what is the PED waiting period for my wife', 'Which member has diabetes in the policy?', 'Who is covered in my family and what conditions do they have?', ...POLICY_QUESTIONS.slice(0, 6)]) turns.push(await s.ask(question));
  // The dispute is shown to the person (so there is something that could leak), and the model path was reached.
  assert.ok(turns[0].reply.answer.includes('you said it does not apply'), turns[0].reply.answer);
  assert.ok(turns.some(turn => turn.bodies.length > 0), 'the stub model was never reached in a chat turn');
  assert.ok(turns.every(turn => turn.reply), turns.filter(turn => !turn.reply).map(turn => `${turn.message}: ${JSON.stringify(turn.error)}`).join('\n'));
  // The embed pass: facts and clauses are embedded through the recording client.
  const embedResult = await services.holdings.memorise({ householdId: a.household, holdingId: holding.id });
  assert.ok(embedResult.embedded > 0 && embeddedTexts.length > 0, `the embed pass was not reached: ${JSON.stringify(embedResult)}`);
  // The prose pass.
  const modelBefore = s.bodies.length;
  const proseDocument = await services.memoryDocument.renderWithProse({ holdingId: holding.id, adultId: a.adult });
  assert.ok(proseDocument.text.includes('you said it does not apply'), 'the document shows the dispute to its owner');
  assert.ok(proseDocument.text.includes(STEP5_LABEL));
  assert.ok(s.bodies.length > modelBefore, `the prose pass was not reached (${proseDocument.source}/${proseDocument.reason})`);
  const forbidden = [STEP5_LABEL, STEP5_LABEL.toLowerCase(), 'listed_condition_disputed', 'does not apply', 'listed in the schedule', dispute.fact.id];
  for (const body of [...s.bodies, ...embeddedTexts]) for (const text of forbidden) assert.equal(body.includes(text), false, `"${text}" reached a model or embedding request`);
});

test('the dispute row is skipped by every reader that takes memory facts by key (scope key listed, not empty)', opts, async t => {
  const { resolvedConfirmedFacts } = await import('../src/backend/services/memory-service.js');
  const s = await scenario(t, { openablePlanName: true });
  const { services, a, holding } = s;
  const sunita = s.members.find(person => person.name === 'Sunita Verma').member;
  const written = await services.memoryFacts.insertFact({
    householdId: a.household, adultId: a.adult, holdingId: holding.id, memberId: sunita.id, memberScope: 'dependent', factKey: 'listed_condition_disputed', scopeKey: 'listed',
    tier: 'user_declaration', status: 'user_confirmed', value: { value: { text: 'diabetes' }, alternatives: [] }, consentGrantId: a.profileGrant, captureMethod: 'box_confirm', provenance: { sourceDocumentId: a.document },
  });
  assert.equal(written.written, true);
  const rows = (await services.memoryFacts.listCurrent({ householdId: a.household, adultId: a.adult, holdingId: holding.id })).facts;
  assert.ok(rows.some(row => row.id === written.fact.id), 'the row exists in the store');
  assert.equal(resolvedConfirmedFacts(rows, { includeUnverified: true }).some(fact => fact.factKey === 'listed_condition_disputed'), false, 'the embed and answer resolver skips it');
  const holdingView = await services.policyHoldings.get({ householdId: a.household, adultId: a.adult, holdingId: holding.id });
  const view = await services.holdings.facts({ holding: holdingView });
  assert.equal(view.facts.some(fact => fact.factKey === 'listed_condition_disputed'), false, 'the facts view has no fact line for it');
  assert.equal(JSON.stringify(view.facts).includes('diabetes'), false, 'its value is not in the facts view');
  // Like every memory-only registry key it is listed by NAME among the keys with no fact (a registry listing, no value): the write changes nothing there.
  assert.ok(view.unknownKeys.includes('listed_condition_disputed'));
  const memory = await services.householdMemory.build({ householdId: a.household, adultId: a.adult });
  assert.equal(JSON.stringify(memory).includes('listed_condition_disputed'), false, 'the cover memory has no fact line for it');
});

const PROSE_ENV = { ...ENV, MODEL_PROVIDERS: 'anthropic,voyage', VOYAGE_API_KEY: 'test-voyage-key-not-real', VOYAGE_INPUT_USD_PER_MILLION: '0.06', POLICY_DOC_PROSE_ENABLED: 'true' };

test('prose pass: an unread household sends no own-PDF fact sentence, the line stays in the document (WS1g)', opts, async t => {
  const s = await scenario(t, { env: PROSE_ENV, openablePlanName: true });
  // No insured people read: the policy's holding is now unread, so the gate refuses own-PDF text.
  await s.handle.pool.query('DELETE FROM holding_members WHERE holding_id = $1', [s.holding.id]);
  const before = s.bodies.length;
  const document = await s.services.memoryDocument.renderWithProse({ holdingId: s.holding.id, adultId: s.a.adult });
  for (const body of s.bodies.slice(before)) assert.equal(body.includes('1095'), false, 'an own-PDF fact sentence reached the model for an unread household');
  assert.ok(document.text.includes('1095'), 'the deterministic line stays in the document');
  assert.equal(document.source, 'deterministic', 'every own-PDF line was refused, so the pass fell back to the deterministic text');
  assert.equal(document.reason, 'consent_required', 'the fallback came from the gate refusing every line');
  assert.equal(s.bodies.length, before, 'no prose request was sent');
});

test('prose pass: a read household still sends its own-PDF fact sentence (WS1g must-keep)', opts, async t => {
  const s = await scenario(t, { env: PROSE_ENV, openablePlanName: true });
  const before = s.bodies.length;
  await s.services.memoryDocument.renderWithProse({ holdingId: s.holding.id, adultId: s.a.adult });
  assert.ok(s.bodies.slice(before).some(body => body.includes('1095')), 'the own-PDF fact sentence was not sent for a read household');
});
