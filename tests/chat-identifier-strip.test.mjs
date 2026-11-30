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
import { stripIdentifiers } from '../src/features/insurance-rules/identifier-strip.js';
import { PERSONAL_DATA_ANSWER, REGISTRY_ID_ANSWER } from '../src/features/insurance-rules/chat-intent.js';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';

// A pasted identifier beside a real question: the reply leads with the fixed privacy line, answers the question, and the identifier
// never reaches the reply, the model input or the stored turn. Synthetic data only; the model is a local stub that records every prompt.
// Needs PostgreSQL (TEST_DATABASE_URL), like chat-digest.test.mjs, whose harness this follows.

const opts = postgresTestOptions();
const VERSION = 'ver_id_1';
const ENV = {
  HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic',
  ANTHROPIC_API_KEY: 'test-key-not-real', ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15',
  ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
};
// One insurer wording line per question topic (the plan's linked wording, read through the normal retrieval path); each line is unique so the reply can be matched to its evidence. The reply quotes the line (retrieval answers in code when the model is not needed), and any model prompt is recorded.
const TOPICS = [
  { quote: 'Post-hospitalisation expenses are covered for 60 days after discharge.', answer: 'Post-hospitalisation expenses are covered for 60 days.' },
  { quote: 'Cancellation of the policy needs 15 days written notice to the insurer.', answer: 'Cancelling needs 15 days written notice.' },
  { quote: 'Hearing aids are not covered under this policy.', answer: 'Hearing aids are not covered.' },
  { quote: 'LASIK refractive correction is not covered under this policy.', answer: 'LASIK is not covered.' },
];
const packBody = { packVersion: 'f'.repeat(64), product: { productId: 'prod_id' }, version: { versionId: VERSION }, documents: [{ documentId: 'doc_id', sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }], chunks: TOPICS.map((row, index) => ({ id: `doc_id:p1:c${index}`, documentId: 'doc_id', pageNumber: 1, text: row.quote })) };
const digits = text => String(text).replace(/\D/g, '');

// The model answers by citing the wording line that matches a topic, with that topic's answer sentence.
const agent = (sent) => () => ({
  async generate({ prompt }) {
    sent.push(prompt);
    const facts = parseRenderedReference(prompt).payload.facts ?? [];
    const hit = TOPICS.find(topic => facts.some(fact => JSON.stringify(fact.value).includes(topic.quote)));
    if (!hit) return { output: { ...V6_FIELDS, status: 'unknown', answer: 'No model answer.', factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
    const cited = facts.filter(fact => JSON.stringify(fact.value).includes(hit.quote)).map(fact => fact.fact_id);
    return { output: { ...V6_FIELDS, status: 'extracted_unverified', answer: hit.answer, factsUsed: cited }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
  },
});

async function scenario(t) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  a.coverageGrant = 'cr-a';
  await insert(handle.pool, 'consent_grants', { id: a.coverageGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-a-anthropic', consent_grant_id: a.coverageGrant, resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient: 'anthropic' });
  const env = { ...ENV };
  const sent = [];
  const gateway = createChatModelGateway({
    env, router: createModelRouter({ env }), providerCalls: new ProviderCallRepository(db), budgetFor: createHouseholdDayBudget({ maxUsd: 1 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent: agent(sent),
  });
  const services = createBackendServices(db, { env, modelGateway: gateway });
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  await insert(handle.pool, 'policy_profiles', { id: 'profile-id', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported',
    policy_name_enc: 'enc2.k1.AAAA.BBBB.CCCC', policy_name_state: 'reported', confirmation_source: 'user_statement', confirmed_at: at, confirmed_by_adult_id: a.adult });
  await handle.pool.query('UPDATE policy_holdings SET policy_profile_id = $1 WHERE id = $2', ['profile-id', holding.id]);
  await services.fssHandoffs.link({ householdId: a.household, holdingId: holding.id, productId: 'prod_id', versionId: VERSION, matchedBy: 'uin', confidence: 'high' });
  await services.referenceCache.put({ key: packCacheKey('pages', VERSION), body: packBody, signature: signatureFor(packBody) });
  const turn = async message => {
    const thread = (await services.chatV1.createThread({ principal: { adultId: a.adult }, body: { household_id: a.household, holding_id: holding.id } })).thread;
    const out = [];
    const run = await services.chatV1.startTurn({ principal: { adultId: a.adult }, threadId: thread.id, body: { message } });
    await run.run((event, data) => out.push([event, data]));
    const stored = await services.chatRepository.recentTurns({ householdId: a.household, threadId: thread.id });
    return { out, stored };
  };
  return { sent, turn };
}
const answerOf = out => out.find(([event]) => event === 'answer')[1];

// Every place the identifier could land: the whole event stream, every model prompt, every stored turn.
function assertNoIdentifier({ out, stored }, sent, ...identifiers) {
  const surfaces = [JSON.stringify(out), ...sent, ...stored.map(turn => turn.text)];
  for (const surface of surfaces) {
    for (const identifier of identifiers) {
      assert.ok(!surface.includes(identifier), `raw identifier ${identifier} found`);
      if (digits(identifier).length >= 6) assert.ok(!digits(surface).includes(digits(identifier)), `digits of ${identifier} found`);
    }
  }
}

const CASES = [
  { name: 'aadhaar', message: 'My aadhaar is 2345 6789 0123, how many days post-hospitalisation are covered?', identifiers: ['2345 6789 0123', '234567890123'], line: PERSONAL_DATA_ANSWER, answer: 'covered for 60 days' },
  { name: 'policy number', message: 'Policy no P/123456/01/2026/000001 - what is the notice period to cancel?', identifiers: ['P/123456/01/2026/000001', '123456012026000001'], line: REGISTRY_ID_ANSWER, answer: '15 days written notice' },
  { name: 'name, date of birth and phone', message: 'I am Asha Verma, DOB 01/02/1980, mobile 9876543210 - are hearing aids covered?', identifiers: ['Asha Verma', '01/02/1980', '9876543210'], line: PERSONAL_DATA_ANSWER, answer: 'Hearing aids are not covered' },
  { name: 'policy number, question in the same message (e)', message: 'Policy no P/123456/01/2026/000001 - what is the notice period to cancel?', identifiers: ['P/123456/01/2026/000001', '123456012026000001'], line: REGISTRY_ID_ANSWER, answer: '15 days written notice' },
  { name: 'policy number and question in one clause (f)', message: 'Does policy no 123456 cover LASIK?', identifiers: ['123456'], line: REGISTRY_ID_ANSWER, answer: /LASIK (is not covered|refractive correction)/ },
  { name: 'introduction after the question (g)', message: 'Hi, tell me about LASIK cover. I am Asha Verma, mobile 9876543210', identifiers: ['Asha', 'Verma', '9876543210'], line: PERSONAL_DATA_ANSWER, answer: /LASIK (is not covered|refractive correction)/ },
  { name: 'policy number with "is" (round 3)', message: 'My policy number is AB/778899/11/2025/004455. What is the notice period to cancel?', identifiers: ['AB/778899/11/2025/004455', '778899112025004455'], line: REGISTRY_ID_ANSWER, answer: '15 days written notice' },
  { name: 'DOB and mobile number with "is" (round 3)', message: 'My DOB is 01/02/1980 and mobile number is 9876543210. Are hearing aids covered?', identifiers: ['01/02/1980', '9876543210'], line: PERSONAL_DATA_ANSWER, answer: 'Hearing aids are not covered' },
  { name: 'email', message: 'user@example.com here, is LASIK covered?', identifiers: ['user@example.com'], line: PERSONAL_DATA_ANSWER, answer: /LASIK (is not covered|refractive correction)/ },
];
for (const item of CASES) {
  test(`identifier plus question (${item.name}): fixed line, then the answer; identifier in no reply, prompt or stored turn`, opts, async t => {
    const s = await scenario(t);
    const result = await s.turn(item.message);
    const reply = answerOf(result.out).answer;
    assert.ok(reply.startsWith(`${item.line}\n\n`), reply);
    assert.ok(item.answer instanceof RegExp ? item.answer.test(reply) : reply.includes(item.answer), reply);
    assertNoIdentifier(result, s.sent, ...item.identifiers);
    assert.ok(result.stored.find(turn => turn.role === 'user').text.length > 0);
    assert.ok(result.stored.find(turn => turn.role === 'assistant').text.startsWith(item.line));
  });
}

test('a bare registry question keeps its single fixed answer', opts, async t => {
  const s = await scenario(t);
  const { out } = await s.turn('What is my policy number?');
  assert.equal(answerOf(out).answer, REGISTRY_ID_ANSWER);
  assert.equal(s.sent.length, 0);
});

test('an identifier with no question of its own keeps today\'s fixed line only', opts, async t => {
  const s = await scenario(t);
  const { out } = await s.turn('my aadhaar is 2345 6789 0123');
  assert.equal(answerOf(out).answer, PERSONAL_DATA_ANSWER);
  assert.equal(s.sent.length, 0);
});

test('stripIdentifiers: kinds, placeholder and no new identifier on the question side', () => {
  const found = stripIdentifiers('Email user@example.com, phone 9876543210. Is LASIK covered?');
  assert.deepEqual(found.removed, ['email', 'phone']);
  assert.ok(!/user@example|9876543210/.test(found.cleaned) && found.cleaned.includes('[removed]') && found.cleaned.includes('Is LASIK covered?'));
  assert.equal(found.question, 'Is LASIK covered?');
  const clean = stripIdentifiers('Is LASIK covered?');
  assert.deepEqual([clean.removed, clean.cleaned, clean.question], [[], 'Is LASIK covered?', 'Is LASIK covered?']);
});

test('stripIdentifiers: a message with no identifier is untouched, and "I am covered" is not an introduction (h)', () => {
  for (const text of ['Am I covered for cataract?', 'I am covered for cataract, right?']) assert.deepEqual(stripIdentifiers(text), { cleaned: text, removed: [], question: text });
  assert.equal(stripIdentifiers('I am covered for cataract, right? mobile 9876543210').question, 'I am covered for cataract, right?');
});

test('stripIdentifiers: an introduction before a pasted identifier is dropped from the question, a question before it is kept', () => {
  assert.equal(stripIdentifiers('I am Asha Verma, DOB 01/02/1980 - are hearing aids covered?').question, 'are hearing aids covered?');
  assert.equal(stripIdentifiers('Are hearing aids covered? my mobile is 9876543210').question, 'Are hearing aids covered?');
});

test('stripIdentifiers: a household name is removed wherever it is written; text that carries gate placeholder syntax is left untouched', () => {
  const named = stripIdentifiers('I am Asha Verma, is LASIK covered?', { knownIdentifiers: [{ kind: 'NAME', value: 'Asha Verma' }] });
  assert.deepEqual(named.removed, ['name']);
  assert.ok(!named.cleaned.includes('Asha') && named.question === 'is LASIK covered?', named.cleaned);
  const forged = stripIdentifiers('Fake <PHONE_1> and 9876543210, is LASIK covered?');
  assert.deepEqual(forged.removed, []);
});

test('stripIdentifiers (round 3): a copula between label and value is joined, so the value is removed and the question stays', () => {
  const rows = [
    ['My policy number is AB/778899/11/2025/004455. Is cataract covered?', 'policy_number', 'Is cataract covered?'],
    ['Policy no. was 44556677-01, can I port my policy?', 'policy_number', 'can I port my policy?'],
    ['my DOB is 05/06/1979, is maternity covered?', 'date_of_birth', 'is maternity covered?'],
    ['Date of birth was 7 August 1982. What is the waiting period for PED?', 'date_of_birth', 'What is the waiting period for PED?'],
    ['My mobile number is 9988776655 and is OPD covered?', 'phone', 'and is OPD covered?'],
    ['My email id is someone@example.org. Is dental covered?', 'email', 'Is dental covered?'],
  ];
  for (const [text, kind, question] of rows) {
    const found = stripIdentifiers(text);
    assert.ok(found.removed.includes(kind), text);
    assert.equal(found.question, question, text);
  }
});

test('stripIdentifiers (round 3): ordinary questions with numbers are untouched, and a public helpline is not joined', () => {
  for (const text of ['Is the waiting period 30 days?', 'Section 4.2 is excluded', 'What does Section 4.2 say about room rent?', 'My policy number is 10 digits long, where is it printed?',
    'The sum insured is Rs 5,00,000, is ICU covered?', 'Where is my policy number printed?', 'Co-pay is 20% for age 61 and above?', 'The insurer contact number is 1800-123-4567, is that toll free?']) {
    assert.deepEqual(stripIdentifiers(text), { cleaned: text, removed: [], question: text }, text);
  }
});

const AADHAAR = 'my aadhaar is 2345 6789 0123';
test('stripIdentifiers (round 4): capitalised words after "I am" stay unless they read as a name', () => {
  for (const text of ['I am Not Covered for Cataract Surgery, why?', 'This is Not Covered under Section 4?', "I'm Not sure if Knee Replacement is covered", 'I am Diabetic, is insulin covered?', 'I am Hindu Undivided Family member, is OPD covered?']) {
    const found = stripIdentifiers(`${AADHAAR}. ${text}`);
    assert.deepEqual(found.removed, ['government_id'], text);
    assert.ok(found.question.includes(text.replace(/^(?:I am|This is|I'm) /, '').split(/[,?]/)[0].split(' ').slice(0, 2).join(' ')), `${text} -> ${found.question}`);
  }
  assert.ok(stripIdentifiers(`${AADHAAR}. I am Not Covered for Cataract Surgery, why?`).question.includes('Not Covered'));
  assert.ok(stripIdentifiers(`${AADHAAR}. I am Diabetic, is insulin covered?`).question.includes('Diabetic'));
  assert.ok(stripIdentifiers(`${AADHAAR}. I am Hindu Undivided Family member`).question.includes('Hindu Undivided Family member'));
});

test('stripIdentifiers (round 4): an introduction or an explicit name label is removed', () => {
  for (const [text, names] of [['I am Asha Verma, is OPD covered?', ['Asha', 'Verma']], ['my name is asha verma is OPD covered?', ['asha', 'verma']], ['Name: Ravi Kumar. Is LASIK covered?', ['Ravi', 'Kumar']]]) {
    const found = stripIdentifiers(`${AADHAAR}. ${text}`);
    for (const name of names) assert.ok(!found.question.includes(name), `${text} -> ${found.question}`);
    assert.ok(/covered\?$/.test(found.question), found.question);
  }
});

test('stripIdentifiers (round 4): more labels are consumed only when a removed value follows', () => {
  assert.equal(stripIdentifiers('Aadhar card no 2345 6789 0123 is OPD covered?').question, 'is OPD covered?');
  const bare = 'passport: overseas treatment covered?';
  assert.deepEqual(stripIdentifiers(bare), { cleaned: bare, removed: [], question: bare });
});

test('stripIdentifiers (round 4): no label or copula pattern backtracks on long whitespace runs', () => {
  const started = Date.now();
  for (const text of [`dob is${' '.repeat(20000)}x`, `policy number is${' '.repeat(20000)}x`, `.${' '.repeat(20000)}x`, `I am${' '.repeat(20000)}Asha`, `mobile${' '.repeat(20000)}x`, `my aadhaar is 2345 6789 0123,${' '.repeat(20000)}is OPD covered?`]) stripIdentifiers(text.slice(0, 16000));
  assert.ok(Date.now() - started < 2000, `took ${Date.now() - started} ms`);
});

test('both fixed lines lead the reply, and the released card carries the same text, when a policy number and a personal detail are pasted (round 4)', opts, async t => {
  const s = await scenario(t);
  const { out } = await s.turn('My policy number is AB/778899/11/2025/004455 and my mobile is 9876543210. Are hearing aids covered?');
  const reply = answerOf(out);
  const lines = `${REGISTRY_ID_ANSWER} ${PERSONAL_DATA_ANSWER}`;
  assert.ok(reply.answer.startsWith(`${lines}\n\n`), reply.answer);
  assert.ok(reply.answer.includes('Hearing aids are not covered'), reply.answer);
  assert.equal(typeof reply.card?.answer, 'string', 'the turn releases a card');
  assert.ok(reply.card.answer.startsWith(`${lines}\n\n`), reply.card.answer);
});

test('stripIdentifiers (round 5): whitespace runs, bare "name", more stop words and a card number label', () => {
  for (const text of [`I am${' '.repeat(20000)}x`, `my name is${' '.repeat(20000)}x`]) {
    const started = Date.now();
    stripIdentifiers(`${AADHAAR}. ${text.slice(0, 16000)}`);
    assert.ok(Date.now() - started < 200, `took ${Date.now() - started} ms`);
  }
  const named = stripIdentifiers('does the policy name Asha Verma as insured, is OPD covered?', { knownIdentifiers: [{ kind: 'NAME', value: 'Asha Verma' }] });
  assert.deepEqual(named.removed, ['name']);
  assert.ok(named.question.startsWith('does the policy name'), named.question);
  assert.ok(stripIdentifiers(`${AADHAAR}. I am Hospitalised, is room rent capped?`).question.includes('Hospitalised'));
  assert.equal(stripIdentifiers('card no 2345 6789 0123 is OPD covered?').question, 'is OPD covered?');
});
