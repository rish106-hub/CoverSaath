import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { at, insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { HoldingMemberRepository } from '../src/backend/repositories/holding-member-repository.js';
import { ProviderCallRepository } from '../src/backend/repositories/index.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createModelRouter } from '../src/integrations/index.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { createHouseholdIdentifierLoader } from '../src/backend/services/household-identifiers.js';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';
import { MEDICAL_ADVICE_ANSWER } from '../src/features/insurance-rules/chat-router.js';
import { MEMBER_RELATIONSHIPS } from '../src/contracts/member-relationships.js';
import { CLASH_TAIL } from '../src/features/household-memory/index.js';
import { settleClashLines } from '../src/backend/services/chat-v1-service.js';
import { buildTurnCardDraft } from '../src/backend/services/chat-answer-card.js';
import { PERSONAL_DATA_ANSWER } from '../src/features/insurance-rules/chat-intent.js';

// T3.R3a: regression tests for the R3 review findings F1, F2, F3, S4 and S7 on the synthetic household L1 (Ravi, Asha, Kabir "Kabu", Sunita with the
// aliases "mum" and "mummy"). The model is a local stub that records every full request. Why it exists: each phrasing below is the exact failing input
// from the review, pinned so a decline, a history leak, a hijacked amount question, a missing alias backstop or a surviving member turn cannot return.
// Synthetic data only. Needs PostgreSQL (TEST_DATABASE_URL).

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

async function scenario(t, { env: extraEnv = {}, routes = [] } = {}) {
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
  const services = createBackendServices(db, { env: { ...ENV_RUN }, modelGateway: gateway, clock: () => new Date(`${TODAY}T10:00:00.000Z`) });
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
  // Two-turn helper: the same thread for several questions.
  const thread = async () => (await services.chatV1.createThread({ principal, body: { household_id: a.household, holding_id: holding.id } })).thread;
  const askIn = async (threadRow, message) => {
    const before = bodies.length;
    const out = [];
    const run = await services.chatV1.startTurn({ principal, threadId: threadRow.id, body: { message } });
    await run.run((event, data) => out.push([event, data]));
    return { message, bodies: bodies.slice(before), reply: out.find(([event]) => event === 'answer')?.[1], error: out.find(([event]) => event === 'error')?.[1] };
  };
  return { ask, askIn, thread, bodies, services, a, handle, members, holding, db, addMember };
}

const SUNITA_NAMES = ['Sunita', 'Verma', 'mum', 'mummy'];
// The person's own word "diabetes" in turn 1 is their question; what must not return is what the member table and the declarations added.
const DECLARED_ANSWER_WORDS = /mellitus|hypertension|PED wait|covered from|31 Mar 2028|1095|Answered from the family/i;

test('F1: declines survive the name tokenising (names, aliases, Hinglish)', opts, async t => {
  const { ask, bodies } = await scenario(t);
  const pinned = [
    ['What is Sunita\'s phone number?', PERSONAL_DATA_ANSWER],
    ['should Sunita take metformin', MEDICAL_ADVICE_ANSWER],
    ['Sunita ko insulin leni chahiye', MEDICAL_ADVICE_ANSWER],
    ['mummy ka phone number', PERSONAL_DATA_ANSWER],
    ["mum's address", PERSONAL_DATA_ANSWER],
    ['should mum take insulin', MEDICAL_ADVICE_ANSWER],
    ['mummy ko insulin leni chahiye', MEDICAL_ADVICE_ANSWER],
  ];
  for (const [question, expected] of pinned) {
    const turn = await ask(question);
    assert.ok(turn.reply, `${question}: ${JSON.stringify(turn.error)}`);
    assert.equal(turn.reply.answer, expected, question);
    assert.doesNotMatch(turn.reply.answer, /helpline|toll[- ]free|1800/i, question);
  }
  assert.equal(bodies.length, 0, 'a declined question reached the model');
});

test('F2: a member-path answer never reaches a later model prompt (no declared condition, no member name)', opts, async t => {
  const { askIn, thread, bodies } = await scenario(t);
  const row = await thread();
  const first = await askIn(row, 'mummy ka diabetes kab se cover hai?');
  assert.ok(first.reply, JSON.stringify(first.error));
  assert.match(first.reply.answer, /Diabetes Mellitus/, 'turn 1 must be answered by the member path');
  assert.equal(first.bodies.length, 0);
  const second = await askIn(row, 'Is cataract surgery covered?');
  assert.ok(second.reply, JSON.stringify(second.error));
  assert.ok(second.bodies.length > 0, 'turn 2 did not reach the stub model, so the test proves nothing');
  for (const body of second.bodies) {
    assert.doesNotMatch(body.replace('Answered from the family member list on this policy.', ''), DECLARED_ANSWER_WORDS, 'a declared-condition label reached the model through history');
    for (const name of SUNITA_NAMES) assert.ok(!new RegExp(`\\b${name}\\b`, 'i').test(body), `"${name}" reached the model through history`);
  }
});

test('F3: amount and hospital questions about a member go to the normal answer, not the member table', opts, async t => {
  const { ask } = await scenario(t);
  for (const question of ['mummy ka kitna cover hai?', 'papa ka hospitalisation kitna cover hai']) {
    const turn = await ask(question);
    assert.ok(turn.reply, `${question}: ${JSON.stringify(turn.error)}`);
    assert.doesNotMatch(turn.reply.answer, /is listed on this policy|are listed on this policy|is not listed on this policy|No \w+ is listed/i, question);
  }
  // The pinned T3.2 member answers keep their reply.
  const ped = await ask('mummy ka diabetes kab se cover hai?');
  assert.equal(ped.reply.card.headline, 'Mother (Sunita Verma): Diabetes Mellitus - PED wait 1095 days, covered from 31 Mar 2028.');
  assert.equal((await ask('Is papa covered?')).reply.card.headline, 'No father is listed on this policy.');
});

test('S4: members that fail to load mean no model call, and an alias never reaches a prompt', opts, async t => {
  const { ask, bodies, services } = await scenario(t);
  const original = services.households.listMembers;
  services.households.listMembers = async () => { throw new Error('members unavailable'); };
  try {
    for (const question of ['Is cataract surgery covered for mummy?', 'Is cataract surgery covered?']) {
      const turn = await ask(question);
      assert.ok(turn.reply, `${question}: ${JSON.stringify(turn.error)}`);
    }
  } finally { services.households.listMembers = original; }
  assert.equal(bodies.length, 0, 'a turn made a model call while the members could not be loaded');
  // With members loaded, an alias still never reaches a prompt.
  const turn = await ask('Is cataract surgery covered for mummy?');
  assert.ok(turn.reply);
  for (const body of bodies) assert.ok(!/\bmummy\b/i.test(body), 'an alias reached a model request');
});

test('S4: the gate loader lists member aliases as names', opts, async t => {
  const { services, a, db } = await scenario(t);
  const known = await createHouseholdIdentifierLoader({ database: db, columnCrypto: services.columnCrypto })(a.household);
  const names = known.filter(item => item.kind === 'NAME').map(item => item.value.toLowerCase());
  assert.ok(names.includes('mummy') && names.includes('mum') && names.includes('kabu'), JSON.stringify(names));
});

test('S7: erasing a member removes every stored turn that names them', opts, async t => {
  const { askIn, thread, services, a, members, handle } = await scenario(t);
  const row = await thread();
  await askIn(row, 'mummy ka diabetes kab se cover hai?');
  await askIn(row, "when is Sunita's diabetes covered");
  const sunita = members.find(person => person.name === 'Sunita Verma').member;
  const traces = await handle.pool.query("SELECT chunk_ids FROM retrieval_traces WHERE household_id = $1", [a.household]);
  assert.ok(traces.rows.length >= 2 && traces.rows.every(item => item.chunk_ids.includes(`member:${sunita.id}`)), JSON.stringify(traces.rows));
  await services.householdApp.deleteMember({ householdId: a.household, actorAdultId: a.adult, memberId: sunita.id });
  const left = await handle.pool.query('SELECT count(*)::int AS n FROM chat_turns WHERE household_id = $1', [a.household]);
  assert.equal(left.rows[0].n, 0, 'a stored turn survived the erasure of its member');
});

// T3.R3c NF1: the decline copy and both patterns cover every relation the member resolver can emit (read from the closed enum), for a name and for an alias.
test('NF1: every member relation declines phone, address and medical-advice questions, by name and by alias', opts, async t => {
  const { ask, bodies, services, a, handle, addMember } = await scenario(t);
  // The account owner has a real synthetic name here, so the self relation is exercised by name as well.
  await handle.pool.query('UPDATE household_members SET display_name = $1 WHERE id = $2', [services.columnCrypto.seal('household_members', 'display_name', a.member, 'Arjun Mehta'), a.member]);
  const people = {
    self: { name: 'Arjun', aliases: [] },
    spouse: { name: 'Priya Sharma', aliases: ['biwi'] },
    son: { name: 'Rohan Sharma', aliases: [] },
    daughter: { name: 'Tara Sharma', aliases: [] },
    mother: { name: 'Lata Sharma', aliases: [] },
    father: { name: 'Mohan Sharma', aliases: [] },
    sibling: { name: 'Neel Sharma', aliases: ['bhai'] },
    in_law: { name: 'Geeta Rao', aliases: ['saas'] },
    other: { name: 'Dev Sharma', aliases: [] },
  };
  assert.deepEqual(Object.keys(people).sort(), [...MEMBER_RELATIONSHIPS].sort(), 'a member relation has no decline case in this test');
  for (const [relation, person] of Object.entries(people)) if (relation !== 'self') await addMember({ name: person.name, relation, aliases: person.aliases });
  for (const [relation, person] of Object.entries(people)) {
    for (const who of [person.name.split(' ')[0], ...person.aliases]) {
      const pinned = [
        [`${who} ka phone number`, PERSONAL_DATA_ANSWER], [`${who}'s address`, PERSONAL_DATA_ANSWER],
        [`should ${who} take insulin`, MEDICAL_ADVICE_ANSWER], [`${who} ko insulin leni chahiye`, MEDICAL_ADVICE_ANSWER],
      ];
      for (const [question, expected] of pinned) {
        const turn = await ask(question);
        assert.ok(turn.reply, `${relation}: ${question}: ${JSON.stringify(turn.error)}`);
        assert.equal(turn.reply.answer, expected, `${relation}: ${question}`);
      }
    }
  }
  // The exact phrasings of the re-review.
  for (const [question, expected] of [['biwi ka phone number', PERSONAL_DATA_ANSWER], ['biwi ko insulin leni chahiye', MEDICAL_ADVICE_ANSWER], ['saas ka address', PERSONAL_DATA_ANSWER],
    ['Arjun ka phone number', PERSONAL_DATA_ANSWER], ['should Priya take insulin', MEDICAL_ADVICE_ANSWER], ['Priya ko insulin leni chahiye', MEDICAL_ADVICE_ANSWER]]) {
    assert.equal((await ask(question)).reply?.answer, expected, question);
  }
  assert.equal(bodies.length, 0, 'a declined question reached the model');
});

// T3.R3c NF2: a trace that cannot be read must not let a member-table answer into the next prompt.
test('NF2: when the trace read fails, the history turn is replaced by the stub line', opts, async t => {
  const { askIn, thread, bodies, services } = await scenario(t);
  const row = await thread();
  const first = await askIn(row, 'mummy ka diabetes kab se cover hai?');
  assert.match(first.reply.answer, /Diabetes Mellitus/);
  const original = services.chatRepository.trace;
  services.chatRepository.trace = async () => { throw new Error('trace store unavailable'); };
  let second;
  try { second = await askIn(row, 'Is cataract surgery covered?'); } finally { services.chatRepository.trace = original; }
  assert.ok(second.bodies.length > 0, 'turn 2 did not reach the stub model, so the test proves nothing');
  for (const body of second.bodies) {
    assert.match(body, /Answered from the family member list on this policy/);
    assert.doesNotMatch(body.replace('Answered from the family member list on this policy.', ''), DECLARED_ANSWER_WORDS, 'a declared-condition label reached the model');
  }
  assert.ok(bodies.length >= 1);
});

// T3.R3c NF3: a memory line that tells the owner to "Choose the right one." carries the choices, or loses the instruction.
// WHY a direct test: the composer's selectors never pick an open-question line for a lookup today, and the memory service is frozen, so the memory-first
// route cannot be driven to a clash line from outside; the guard step is the function the service calls on whatever line is cited.
test('NF3: a memory clash line carries choices for the conflict it names, else it is shown without the instruction', () => {
  const choice = (factId, label) => ({ conflictId: 'conflict-copay', factId, label, page: null });
  const conflicts = [{ id: 'conflict-copay', factKey: 'copay_percent', holdingId: 'h1', choices: [choice('f-1', '10% (insurer)'), choice('f-2', '20% (your document)')] }];
  const answer = text => ({ intent: 'tpa', lines: [{ id: 'fact:clash-1', text, policy: 'Policy A', source: 'own_pdf' }], trace: { factIds: [], chunkIds: [], holdingIds: [] } });
  const named = settleClashLines(answer(`[Policy A] Copay percent: your policy document says 10%; the insurer's wording says "20%". ${CLASH_TAIL}`), conflicts);
  assert.match(named.memoryAnswer.lines[0].text, /Choose the right one/);
  assert.equal(named.choices.length, 2);
  const card = buildTurnCardDraft({ status: 'evidence_found', text: named.memoryAnswer.lines[0].text, choices: named.choices }).card;
  assert.ok(card.choices.length >= 2, JSON.stringify(card));
  const unnamed = settleClashLines(answer(`[Policy A] Deductible: your policy document says 5000; the insurer's wording says "9000". ${CLASH_TAIL}`), conflicts);
  assert.doesNotMatch(unnamed.memoryAnswer.lines[0].text, /Choose the right one/);
  assert.equal(unnamed.choices.length, 0);
  assert.match(unnamed.memoryAnswer.lines[0].text, /Deductible: your policy document says 5000/);
  const plain = answer('[Policy A] TPA: Synthetic TPA');
  assert.equal(settleClashLines(plain, conflicts).memoryAnswer, plain);
});

// T3.R3c NF4: a router rewrite that echoes a member token reads as the relation word, so the decline checks see it.
test('NF4: a router rewrite with a member token still gets the fixed decline and no token reaches the answer', opts, async t => {
  const { ask } = await scenario(t, { routes: [['baare mein poochna', { status: 'extracted_unverified', intent: 'coverage_question', canonical_question: "What is [member:spouse]'s phone number?", sources: ['memory_fact'] }]] });
  const turn = await ask('Ashu ke baare mein poochna hai');
  assert.ok(turn.reply, JSON.stringify(turn.error));
  assert.equal(turn.reply.answer, PERSONAL_DATA_ANSWER);
  assert.doesNotMatch(JSON.stringify(turn.reply), /\[member:/);
});

// T3.R3c NF5: a question whose relation word matched no single member records every candidate; only a member-table turn is stubbed in history.
test('NF5: candidate members are traced and erasable; a declined or model turn naming a member stays in history, tokenised', opts, async t => {
  const { ask, askIn, thread, addMember, services, a, handle, bodies } = await scenario(t);
  const first = await addMember({ name: 'Geeta Rao', relation: 'in_law', aliases: [] });
  const second = await addMember({ name: 'Hema Rao', relation: 'in_law', aliases: [] });
  const turn = await ask('Is cataract surgery covered for saas?');
  assert.ok(turn.reply, JSON.stringify(turn.error));
  const traces = await handle.pool.query('SELECT chunk_ids FROM retrieval_traces WHERE household_id = $1', [a.household]);
  assert.ok(traces.rows.some(row => row.chunk_ids.includes(`member:${first.id}`) && row.chunk_ids.includes(`member:${second.id}`)), JSON.stringify(traces.rows));
  await services.householdApp.deleteMember({ householdId: a.household, actorAdultId: a.adult, memberId: first.id });
  assert.equal((await handle.pool.query('SELECT count(*)::int AS n FROM chat_turns WHERE household_id = $1', [a.household])).rows[0].n, 0, 'a candidate member turn survived erasure');

  const row = await thread();
  await askIn(row, 'Is cataract surgery covered for Sunita?');
  await askIn(row, 'Sunita ka phone number');
  const last = await askIn(row, 'Is hearing aid covered?');
  const answerBodies = last.bodies.filter(body => !body.includes('intent_classify'));
  assert.ok(answerBodies.length > 0, 'the last turn did not reach the stub model');
  for (const body of answerBodies) {
    assert.doesNotMatch(body, /Answered from the family member list on this policy/, 'a non-member-table turn was stubbed');
    assert.match(body, /\[member:mother\]/, 'the tokenised question is missing from history');
    assert.match(body, /Cataract surgery has a 24 month waiting period/, 'the model turn text is missing from history');
    for (const name of SUNITA_NAMES) assert.ok(!new RegExp(`\\b${name}\\b`, 'i').test(body), `"${name}" reached the model through history`);
  }
  assert.ok(bodies.length > 0);
});
