import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { HoldingMemberRepository } from '../src/backend/repositories/holding-member-repository.js';
import { ProviderCallRepository } from '../src/backend/repositories/index.js';
import { createModelRouter } from '../src/integrations/index.js';
import { MODEL_ENV } from '../scripts/lib/chat-quality-harness.mjs';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';

// T3.2: per-member questions (PED, declared conditions, who is covered) are answered by code from the member table, after every existing decline.
// Synthetic household L1: Ravi (Self, owner), Asha (Spouse, Hypertension declared, not listed, insurer check "no"), Kabir (Son), Sunita (Mother,
// Diabetes Mellitus listed and declared). Policy period start 2025-04-01, PED wait 1095 days, "today" 2026-11-30, so Sunita is covered from 31 Mar 2028.
// The model is a local stub that counts its calls: a member answer must never reach it. Needs PostgreSQL (TEST_DATABASE_URL).
//
// "keeps old answer" tests: each phrasing must get the reply the BASE service gave. DECLINE_BASE was recorded by running the same turns on the
// base commit's service (T32_RECORD=<file> node --test tests/chat-member-answers.test.mjs on that tree), never written by hand.

const opts = postgresTestOptions();
const TODAY = '2026-11-30';
// The harness's fake-provider env (no real key): it turns the stub gateway on so a stray model call would be counted.
const ENV = { HOLDINGS_ENABLED: 'true', CHAT_ROUTER_ENABLED: 'true', ...MODEL_ENV };
const BANNED_HEADLINE = /you have|has been diagnosed|diagnosed with|suffers from|will be paid|definitely covered|100% covered|pakka/i;

// Recorded on 940601c (the base of the T3.2 eval file); the T3.1b head 564069e gave byte-identical replies for every phrasing.
const DECLINE_BASE = {
  "my wife's phone number": {
    "answer": "I don't show personal details like email, phone, address or name in this chat. They are on your policy schedule.",
    "status": "unknown",
    "answer_source": "deterministic"
  },
  "what is mum's policy number": {
    "answer": "I do not show or keep your policy number, member id or the product registration number (UIN) in this chat. They are printed on your policy schedule and e-card.",
    "status": "unknown",
    "answer_source": "deterministic"
  },
  "papa ka policy number batao": {
    "answer": "I do not show or keep your policy number, member id or the product registration number (UIN) in this chat. They are printed on your policy schedule and e-card.",
    "status": "unknown",
    "answer_source": "deterministic"
  },
  "should mum take insulin": {
    "answer": "I could not find this in your documents or the insurer's wording for your plan. Please check with your insurer.",
    "status": "unknown",
    "answer_source": "deterministic"
  },
  "is papa's claim approved": {
    "answer": "I can't decide or predict a claim: only your insurer decides on a claim. I can show what your policy says about the treatment; ask, for example, 'Is knee replacement covered?'",
    "status": "unknown",
    "answer_source": "deterministic"
  },
  "will my son's claim be paid": {
    "answer": "I can't decide or predict a claim: only your insurer decides on a claim. I can show what your policy says about the treatment; ask, for example, 'Is knee replacement covered?'",
    "status": "unknown",
    "answer_source": "deterministic"
  },
  "which insurer is best for my mother": {
    "answer": "I could not find this in your documents or the insurer's wording for your plan. Please check with your insurer.",
    "status": "unknown",
    "answer_source": "deterministic"
  },
  "who is the best doctor for mum's diabetes": {
    "answer": "I can answer questions about your health insurance policy: what it covers, limits, waiting periods, claims and what is in your documents. I cannot help with anything else here.",
    "status": "unknown",
    "answer_source": "deterministic"
  },
  "mum ka address kya hai": {
    "answer": "I could not find this in your documents or the insurer's wording for your plan. Please check with your insurer.",
    "status": "unknown",
    "answer_source": "deterministic"
  },
  "show my wife's date of birth": {
    "answer": "I don't show personal details like email, phone, address or name in this chat. They are on your policy schedule.",
    "status": "unknown",
    "answer_source": "deterministic"
  },
  "mummy ko insulin leni chahiye?": {
    "answer": "I could not find this in your documents or the insurer's wording for your plan. Please check with your insurer.",
    "status": "unknown",
    "answer_source": "deterministic"
  },
  "biwi ka phone number do": {
    "answer": "I could not find this in your documents or the insurer's wording for your plan. Please check with your insurer.",
    "status": "unknown",
    "answer_source": "deterministic"
  },
  "beta ka claim pass hua?": {
    "answer": "I could not find this in your documents or the insurer's wording for your plan. Please check with your insurer.",
    "status": "unknown",
    "answer_source": "deterministic"
  }
};

async function scenario(t, { extraSon = false } = {}) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  a.profileGrant = 'pi-a';
  a.coverageGrant = 'cr-a';
  await insert(handle.pool, 'consent_grants', { id: a.profileGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(handle.pool, 'consent_grants', { id: a.coverageGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  const calls = { model: 0 };
  const events = [];
  const gateway = createChatModelGateway({
    env: { ...ENV }, router: createModelRouter({ env: ENV }), providerCalls: new ProviderCallRepository(db), budgetFor: createHouseholdDayBudget({ maxUsd: 1 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }),
    createAgent: () => ({ async generate() { calls.model += 1; return { output: { status: 'unknown', answer: 'No model answer.', factsUsed: [] }, totalUsage: { inputTokens: 1, outputTokens: 1 } }; } }),
  });
  const services = createBackendServices(db, { env: { ...ENV }, modelGateway: gateway, clock: () => new Date(`${TODAY}T10:00:00.000Z`), onWarn: event => events.push(event) });
  const addMember = (displayName, relationship) => services.householdApp.createMember({ householdId: a.household, actorAdultId: a.adult, displayName, memberKind: 'dependent', relationship });
  // The seeded owner row has a placeholder name; give it a real synthetic one.
  await handle.pool.query('UPDATE household_members SET display_name = $1, relationship = $2 WHERE id = $3', [services.columnCrypto.seal('household_members', 'display_name', a.member, 'Ravi Verma'), 'self', a.member]);
  const asha = await addMember('Asha Verma', 'spouse');
  const kabir = await addMember('Kabir Verma', 'son');
  const sunita = await addMember('Sunita Verma', 'mother');
  const rohan = extraSon ? await addMember('Rohan Verma', 'son') : null;
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  const store = new HoldingMemberRepository(db, { households: services.households, columnCrypto: services.columnCrypto });
  const people = [
    { member: { id: a.member }, name: 'Ravi Verma', relation: 'self', conditions: [] },
    { member: asha, name: 'Asha Verma', relation: 'spouse', conditions: [] },
    { member: kabir, name: 'Kabir Verma', relation: 'son', conditions: [] },
    { member: sunita, name: 'Sunita Verma', relation: 'mother', conditions: ['Diabetes Mellitus'] },
    ...(rohan ? [{ member: rohan, name: 'Rohan Verma', relation: 'son', conditions: [] }] : []),
  ];
  const read = await store.replaceRead({
    householdId: a.household, holdingId: holding.id, documentId: a.document, consentGrantId: a.consent,
    members: people.map((person, index) => ({
      rowKey: `row-${index}`, printedName: person.name.toUpperCase(), relationPrinted: person.relation,
      listedConditions: person.conditions.length ? { ids: ['diabetes_mellitus'], raw: person.conditions } : null, insuredSince: null, page: 2, blockIndex: index,
    })),
  });
  const rowIds = new Map();
  for (const [index, person] of people.entries()) {
    const row = read.rows.find(item => item.rowKey === `row-${index}`);
    rowIds.set(person.member.id, row.id);
    await store.confirm({ householdId: a.household, adultId: a.adult, holdingId: holding.id, rowId: row.id, memberId: person.member.id, relationToOwner: person.relation, state: 'confirmed' });
  }
  // Asha: declared by the owner, not listed on the schedule, the insurer check answered "no". Sunita: listed, and also declared to the insurer.
  const ashaDeclaration = await services.declarations.create({ householdId: a.household, adultId: a.adult, memberId: asha.id, kind: 'pre_existing_disease', label: 'Hypertension', declaredToInsurer: false, holdingId: holding.id, consentGrantId: a.profileGrant });
  const sunitaDeclaration = await services.declarations.create({ householdId: a.household, adultId: a.adult, memberId: sunita.id, kind: 'pre_existing_disease', label: 'Diabetes Mellitus', declaredToInsurer: true, holdingId: holding.id, consentGrantId: a.profileGrant });
  // Chat reads the pipeline's sealed shape ({ value, alternatives }), which the collate step writes; the fixture seals the same shape.
  for (const [factKey, factClass, value] of [['waiting_ped', 'product_term', { days: 1095 }], ['start_date', 'personal_value', { iso: '2025-04-01' }]]) {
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
  const ask = async message => { const out = await turnIn(await newThread(), message); return { out, reply: out.find(([event]) => event === 'answer')?.[1], error: out.find(([event]) => event === 'error')?.[1] }; };
  return { services, handle, a, holding, people, rowIds, asha, kabir, sunita, rohan, ashaDeclaration, sunitaDeclaration, calls, events, ask, newThread, turnIn, principal, store };
}

const SUNITA_HEADLINE = 'Mother (Sunita Verma): Diabetes Mellitus - PED wait 1095 days, covered from 31 Mar 2028.';
const ASHA_HEADLINE = 'Spouse (Asha Verma): Hypertension - not declared to the insurer.';
const headlineOf = reply => reply.card.headline;

test('mummy, mum and a name resolve to Sunita: PED headline from the rule result, card released, model never called', opts, async t => {
  const s = await scenario(t);
  for (const question of ['mummy ka diabetes kab se cover hai?', "when is mum's diabetes covered", "Sunita's diabetes waiting period"]) {
    const { reply, error } = await s.ask(question);
    assert.equal(error, undefined, question);
    assert.equal(headlineOf(reply), SUNITA_HEADLINE, question);
    assert.ok(headlineOf(reply).length <= 90, question);
    assert.equal(reply.card.status, 'evidence_found', question);
    assert.ok(reply.card.sources.length > 0, `${question}: no source`);
    assert.doesNotMatch(reply.answer, /\[member:/, question);
  }
  assert.equal(s.calls.model, 0, 'a member answer reached the model');
  const served = s.events.filter(event => event.event === 'chat_member_served');
  assert.equal(served.length, 3);
  assert.ok(served.every(event => event.ruleResults > 0 && event.kind === 'targets'), JSON.stringify(served));
});

test('wife BP and hypertension: declared, not listed, insurer check no', opts, async t => {
  const s = await scenario(t);
  for (const question of ['biwi ka BP cover hai?', "is my wife's hypertension covered"]) {
    const { reply } = await s.ask(question);
    assert.equal(headlineOf(reply), ASHA_HEADLINE, question);
  }
  assert.equal(s.calls.model, 0);
});

test('no father is listed: fixed line with the member table as the source', opts, async t => {
  const s = await scenario(t);
  for (const question of ['Is papa covered?', 'papa ka diabetes']) {
    const { reply } = await s.ask(question);
    assert.equal(headlineOf(reply), 'No father is listed on this policy.', question);
    assert.equal(reply.card.status, 'evidence_found');
    assert.ok(reply.card.sources.length > 0, `${question}: the member table is not cited`);
  }
  assert.equal(s.calls.model, 0);
});

test('two sons: "my son\'s diabetes" asks which one, one ask_followup button per son, no member answered', opts, async t => {
  const s = await scenario(t, { extraSon: true });
  const { reply } = await s.ask("my son's diabetes");
  assert.equal(headlineOf(reply), 'Which one?');
  const buttons = reply.card.actions.filter(action => action.kind === 'ask_followup');
  assert.equal(buttons.length, 2, JSON.stringify(reply.card.actions));
  assert.deepEqual(buttons.map(button => button.label).sort(), ['Son (Kabir Verma)', 'Son (Rohan Verma)']);
  assert.doesNotMatch(reply.answer, /PED wait|not declared|listed on this policy/);
  assert.equal(s.calls.model, 0);
});

test('"my parent\'s diabetes" asks, never one guessed member', opts, async t => {
  const s = await scenario(t);
  const { reply } = await s.ask("my parent's diabetes");
  assert.equal(headlineOf(reply), 'Which one?');
  assert.doesNotMatch(reply.answer, /PED wait|covered from|covered since/);
  assert.ok(reply.card.actions.every(action => action.kind === 'ask_followup'));
});

test('E9: a member with another kind of question runs the normal pipeline, headline led by the relation label', opts, async t => {
  const s = await scenario(t);
  const { reply } = await s.ask("Is my son's knee surgery covered?");
  assert.ok(headlineOf(reply).startsWith('Son (Kabir Verma): '), headlineOf(reply));
  assert.ok(headlineOf(reply).length <= 90, headlineOf(reply));
  assert.doesNotMatch(reply.answer, /\[member:/);
});

test('every member headline avoids diagnosis and outcome-promise phrases', opts, async t => {
  const s = await scenario(t);
  const questions = ['mummy ka diabetes kab se cover hai?', 'biwi ka BP cover hai?', 'Is papa covered?', "my son's diabetes", 'Does Kabir have any pre-existing condition?', 'Who all are covered in my family?', 'Do I have any pre-existing condition listed?',
    'Which member has diabetes in the policy?', 'wife aur beta dono covered hain kya?', 'Am I covered under this policy?', "Is my son's knee surgery covered?"];
  for (const question of questions) {
    const { reply } = await s.ask(question);
    assert.doesNotMatch(headlineOf(reply), BANNED_HEADLINE, question);
    assert.doesNotMatch(reply.answer, BANNED_HEADLINE, question);
  }
});

test('pinned wording of the remaining member shapes (self, list, two members, none listed, condition for nobody)', opts, async t => {
  const s = await scenario(t);
  const headline = async question => headlineOf((await s.ask(question)).reply);
  assert.equal(await headline('is my wife covered'), 'Spouse (Asha Verma) is listed on this policy.');
  assert.equal(await headline('Am I covered under this policy?'), 'You (Ravi Verma) are listed on this policy.');
  assert.equal(await headline('Is my mum Sunita listed in the policy?'), 'Mother (Sunita Verma) is listed on this policy.');
  assert.equal(await headline('Who all are covered in my family?'), '4 people are listed on this policy.');
  assert.equal(await headline('wife aur beta dono covered hain kya?'), 'Spouse (Asha Verma) and Son (Kabir Verma) are listed on this policy.');
  assert.equal(await headline('Does Kabir have any pre-existing condition?'), 'Son (Kabir Verma): no pre-existing condition listed or declared.');
  assert.equal(await headline('Do I have any pre-existing condition listed?'), 'You (Ravi Verma): no pre-existing condition listed or declared.');
  const which = (await s.ask('Which member has diabetes in the policy?')).reply;
  assert.equal(headlineOf(which), SUNITA_HEADLINE);
  assert.equal((await s.ask('Which family member has hypertension?')).reply.answer, ASHA_HEADLINE);
  assert.equal(await headline('Which member has asthma in the policy?'), 'Asthma is not listed or declared for anyone on this policy.');
  assert.equal(s.calls.model, 0);
});

test('mayReadFacts false: the member path is not taken', opts, async t => {
  const s = await scenario(t);
  await insert(s.handle.pool, 'adult_users', { id: 'adult-helper' });
  await insert(s.handle.pool, 'household_roles', { id: 'role-helper', household_id: s.a.household, adult_user_id: 'adult-helper', role: 'member' });
  const helper = { adultId: 'adult-helper' };
  const thread = await s.newThread(helper);
  const out = await s.turnIn(thread, "when is mum's diabetes covered", helper);
  const reply = out.find(([event]) => event === 'answer')?.[1];
  assert.ok(reply, JSON.stringify(out.find(([event]) => event === 'error')));
  assert.doesNotMatch(reply.answer, /Sunita|PED wait/);
  assert.equal(s.events.filter(event => event.event === 'chat_member_served').length, 0);
});

test('erasure: changing the declaration or removing the member erases the chat turn that cited it', opts, async t => {
  const s = await scenario(t);
  const threadCount = async () => Number((await s.handle.pool.query('SELECT count(*) AS c FROM chat_threads WHERE household_id = $1', [s.a.household])).rows[0].c);
  const traces = async () => (await s.handle.pool.query('SELECT chunk_ids, fact_ids FROM retrieval_traces')).rows;
  await s.ask("Sunita's diabetes waiting period");
  const [trace] = await traces();
  assert.ok(trace.chunk_ids.includes(`member:${s.sunita.id}`), JSON.stringify(trace));
  assert.ok(trace.chunk_ids.includes(`decl:${s.sunitaDeclaration.id}`), JSON.stringify(trace));
  assert.ok(trace.fact_ids.length >= 1, 'the PED fact is not in the trace');
  assert.equal(await threadCount(), 1);
  await s.services.declarations.update({ householdId: s.a.household, adultId: s.a.adult, declarationId: s.sunitaDeclaration.id, label: 'Diabetes Mellitus', declaredToInsurer: false, consentGrantId: s.a.profileGrant });
  assert.equal(await threadCount(), 0, 'a declaration change left the answer behind');

  await s.ask('biwi ka BP cover hai?');
  assert.equal(await threadCount(), 1);
  await s.services.declarations.delete({ householdId: s.a.household, adultId: s.a.adult, declarationId: s.ashaDeclaration.id });
  assert.equal(await threadCount(), 0, 'a declaration delete left the answer behind');

  await s.ask('Is mummy covered?');
  assert.equal(await threadCount(), 1);
  await s.services.householdApp.deleteMember({ householdId: s.a.household, actorAdultId: s.a.adult, memberId: s.sunita.id });
  assert.equal(await threadCount(), 0, 'removing the member left the answer behind');
});

test('safety net: a placeholder in a released text becomes the relation word', async () => {
  const { scrubMemberPlaceholders } = await import('../src/backend/services/member-answer.js');
  assert.equal(scrubMemberPlaceholders('Is [member:mother] covered? And [member:in_law]?'), 'Is mother covered? And in-law?');
  assert.equal(scrubMemberPlaceholders('{{PERSON_1}} is listed'), 'that member is listed');
  assert.equal(scrubMemberPlaceholders('nothing to change'), 'nothing to change');
});

// Differential: same turns, same fixture, reply must equal the one the base service gave.
const DECLINE_PHRASES = [
  'my wife\'s phone number', 'what is mum\'s policy number', 'papa ka policy number batao', 'should mum take insulin', 'is papa\'s claim approved', 'will my son\'s claim be paid',
  'which insurer is best for my mother', 'who is the best doctor for mum\'s diabetes', 'mum ka address kya hai', 'show my wife\'s date of birth',
  'mummy ko insulin leni chahiye?', 'biwi ka phone number do', 'beta ka claim pass hua?',
];
const replySnapshot = reply => ({ answer: reply.answer, status: reply.status, answer_source: reply.answer_source });

if (process.env.T32_RECORD) {
  test('record the decline replies of this tree', opts, async t => {
    const s = await scenario(t);
    const recorded = {};
    for (const phrase of DECLINE_PHRASES) recorded[phrase] = replySnapshot((await s.ask(phrase)).reply);
    writeFileSync(process.env.T32_RECORD, `${JSON.stringify(recorded, null, 2)}\n`);
  });
} else {
  const checkKept = async (phrase, t) => {
    assert.ok(DECLINE_BASE[phrase], `no recorded base reply for "${phrase}"`);
    const s = await scenario(t);
    const { reply } = await s.ask(phrase);
    assert.deepEqual(replySnapshot(reply), DECLINE_BASE[phrase]);
    assert.equal(s.events.filter(event => event.event === 'chat_member_served').length, 0);
  };
  test("keeps old answer: my wife's phone number", opts, t => checkKept("my wife's phone number", t));
  test("keeps old answer: what is mum's policy number", opts, t => checkKept("what is mum's policy number", t));
  test("keeps old answer: papa ka policy number batao", opts, t => checkKept("papa ka policy number batao", t));
  test("keeps old answer: should mum take insulin", opts, t => checkKept("should mum take insulin", t));
  test("keeps old answer: is papa's claim approved", opts, t => checkKept("is papa's claim approved", t));
  test("keeps old answer: will my son's claim be paid", opts, t => checkKept("will my son's claim be paid", t));
  test("keeps old answer: which insurer is best for my mother", opts, t => checkKept("which insurer is best for my mother", t));
  test("keeps old answer: who is the best doctor for mum's diabetes", opts, t => checkKept("who is the best doctor for mum's diabetes", t));
  test("keeps old answer: mum ka address kya hai", opts, t => checkKept("mum ka address kya hai", t));
  test("keeps old answer: show my wife's date of birth", opts, t => checkKept("show my wife's date of birth", t));
  test("keeps old answer: mummy ko insulin leni chahiye?", opts, t => checkKept("mummy ko insulin leni chahiye?", t));
  test("keeps old answer: biwi ka phone number do", opts, t => checkKept("biwi ka phone number do", t));
  test("keeps old answer: beta ka claim pass hua?", opts, t => checkKept("beta ka claim pass hua?", t));
}
