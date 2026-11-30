import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatV1Service, INSURER_AND_OWN_SOURCE_LINE, INSURER_SOURCE_LINE } from '../src/backend/services/chat-v1-service.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { createModelRouter } from '../src/integrations/index.js';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { MODEL_ENV } from '../scripts/lib/chat-quality-harness.mjs';
import { VERSION_ID, buildPack } from './fixtures/chat-quality/optima-like-pack.mjs';
import { NOMINEE_ANSWER, PERSONAL_DATA_ANSWER } from '../src/features/insurance-rules/chat-intent.js';
import { MEDICAL_ADVICE_ANSWER, SCOPE_SENTENCE } from '../src/features/insurance-rules/chat-router.js';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';

// T7: a procedure_planning turn searches the insurer's wording like any other turn, for answer text and model input. The planner (relevant facts and
// plan) keeps reading stored facts only. The real chat v1 service runs over in-memory ports with a synthetic pack and a local stub model.
// No database, no network, no provider call. The harness in scripts/lib builds a non-procedure-only owner, so this file wires its own ports to
// vary the facts and the reader.

const OWNER_HOUSEHOLD = 'hh-owner-a';
const OTHER_HOUSEHOLD = 'hh-other-b';
const HOLDING = 'hold-procedure-a';
const DOCUMENT = 'doc-procedure-a';
const KNEE_LINE = 'Joint replacement surgery, including knee replacement, is covered';
// The cashless wording only matches the ranked model lines; this one also clears the code floor, so code can quote it with no model.
const FLOOR_QUESTION = 'I am planning a knee replacement surgery, is it covered?';
const PROCEDURE_QUESTION = 'I am planning a knee replacement surgery, how do I get it covered cashless?';

// One confirmed fact reaches the planner; one unchecked insurer-tier fact must never reach it.
const CONFIRMED_FACTS = [
  { id: 'fact-si', factKey: 'sum_insured', tier: 'user_declaration', scopeKey: '', status: 'user_confirmed', value: { amountMinor: 100_000_000 }, alternatives: [], captureMethod: 'user', resolvesFactIds: [] },
  { id: 'fact-ins', factKey: 'room_rent_limit', tier: 'ida_wording', scopeKey: '', status: 'extracted_unverified', value: { amountMinor: 500_000 }, alternatives: [], captureMethod: 'document', resolvesFactIds: [] },
];

const OTHER_VERSION = 'ver_quality_b';
const OTHER_HOLDING = 'hold-procedure-b';
const OTHER_LINE = 'Knee replacement under the plan of the other household is covered after 12 months of cover.';
const otherPack = () => ({
  packVersion: 'e'.repeat(64), product: { productId: 'prod_other' }, version: { versionId: OTHER_VERSION },
  documents: [{ documentId: 'doc_other', sha256: 'c'.repeat(64), pages: [{ pageNumber: 3, pageSha256: 'b'.repeat(64) }] }],
  chunks: [{ id: 'doc_other:p3:c0', documentId: 'doc_other', pageNumber: 3, text: OTHER_LINE }],
});

// mode: off (no gateway), failure (provider error), unknown (model finds nothing), cite (quotes the insurer line), cite_plan (restates the plan check number, cites only the insurer line).
function createProcedureChat({ asHousehold = OWNER_HOUSEHOLD, holdingId = HOLDING, mayReadFacts = true, pack = buildPack(), mode = 'cite', links = { [HOLDING]: { householdId: OWNER_HOUSEHOLD, versionId: VERSION_ID } }, extraPacks = {}, facts = CONFIRMED_FACTS } = {}) {
  const sent = [];
  const env = { ...MODEL_ENV };
  const rows = new Map(Object.entries(extraPacks).map(([version, body]) => [packCacheKey('pages', version), { body, signature: signatureFor(body) }]));
  if (pack) rows.set(packCacheKey('pages', VERSION_ID), { body: pack, signature: signatureFor(pack) });
  const referenceCache = { async get(key) { return rows.get(key) ?? null; } };
  const holdingRepository = {
    async getHolding() { return { id: holdingId, documentId: DOCUMENT }; },
    async confirmedNames() { return new Map(); },
    async currentMemory() { return facts; },
    async ownFactSources() { return new Map(); },
    async listConflicts() { return []; },
    async linkedDocuments() { return []; },
    async readableDocuments({ documentIds }) { return new Set(documentIds); },
  };
  // A link is returned only for the holding it was made for.
  const fssHandoffs = { async linkFor(id) { return links[id] ?? null; } };
  const expedited = [];
  const fssHandoff = { async expedite(args) { expedited.push(args); return 'off'; } };
  const insurerWordingCalls = [];
  const insurerWording = createInsurerWording({ fssHandoffs, referenceCache, holdingRepository });
  const recordingWording = { ...insurerWording, async linesFor(args) { insurerWordingCalls.push(args); return insurerWording.linesFor(args); } };
  const reply = (answer, factsUsed, status = 'extracted_unverified') => ({ output: { ...V6_FIELDS, status, answer, factsUsed }, totalUsage: { inputTokens: 100, outputTokens: 20 } });
  const gateway = mode === 'off' ? null : createChatModelGateway({
    env, router: createModelRouter({ env }), providerCalls: null, budgetFor: createHouseholdDayBudget({ maxUsd: 1000 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }),
    createAgent: settings => ({
      async generate({ prompt }) {
        sent.push(`${settings.instructions}\n${prompt}`);
        if (mode === 'failure') throw Object.assign(new Error('provider refused'), { statusCode: 400 });
        const facts = parseRenderedReference(prompt).payload.facts ?? [];
        const wording = facts.find(fact => /^Insurer wording/.test(fact.label));
        if (mode === 'unknown' || !wording) return reply('The documents do not say.', [], 'unknown');
        const quote = `"${String(wording.value).replace(/\s+/g, ' ').slice(0, 160)}"`;
        return reply(mode === 'cite_plan' ? `The sum insured on record is INR 10,00,000. It says: ${quote}` : `It says: ${quote}`, [wording.fact_id]);
      },
    }),
  });
  const service = createChatV1Service({
    chatRepository: {
      async getThread() { return { id: 'thread-procedure', householdId: asHousehold, holdingId }; },
      async mayReadHoldingFacts() { return mayReadFacts; },
      async recentTurns() { return []; },
      async appendExchange() { return { assistantTurnId: 'turn-procedure' }; },
    },
    holdingRepository, chunks: { async search() { return []; } },
    clauses: { async searchClauses() { return []; } },
    database: {
      async many(sql) { return /'uploaded'/.test(sql) ? [] : /case_id = \?/.test(sql) ? [{ id: DOCUMENT }] : [{ id: holdingId }]; },
      async one() { return { case_id: 'case-procedure' }; },
    },
    memory: { async ensureDocumentClauses() {}, async embedQuery() { return null; } },
    providerConsent: { async resolve() { return 'grant-procedure'; }, async require() {} },
    gateway, insurerWording: recordingWording, fssHandoff, loadKnownIdentifiers: async () => [], env,
  });
  return {
    sent, insurerWordingCalls, expedited,
    async ask(message) {
      const events = [];
      const run = await service.startTurn({ principal: { adultId: 'adult-procedure' }, threadId: 'thread-procedure', body: { message } });
      await run.run((event, data) => events.push([event, data]));
      return { answer: events.find(([event]) => event === 'answer')?.[1] ?? null, error: events.find(([event]) => event === 'error')?.[1] ?? null };
    },
  };
}

const PLAN_TEXT = 'The sum insured on record is INR 10,00,000.';
const INSURER_BLOCK = "From the insurer's wording for your plan:";

test('cites: a procedure_planning question gets the insurer wording line in the answer and in the model input', async () => {
  const chat = createProcedureChat();
  const { answer, error } = await chat.ask(PROCEDURE_QUESTION);
  assert.equal(error, null, JSON.stringify(error));
  assert.ok(answer);
  assert.equal(chat.sent.length, 1, 'one model call');
  assert.ok(chat.sent[0].includes(KNEE_LINE), 'the wording line is in the model input');
  assert.ok(answer.answer.includes('Joint replacement surgery, including knee replacement'), answer.answer);
  assert.equal(answer.sources.some(source => source.kind === 'insurer_wording'), true, 'the insurer wording is a cited source');
});

test('planner inputs are the same with and without the wording line: facts only, no insurer-tier fact', async () => {
  const withWording = createProcedureChat();
  const withoutWording = createProcedureChat({ pack: null });
  const withAnswer = (await withWording.ask(PROCEDURE_QUESTION)).answer;
  const withoutAnswer = (await withoutWording.ask(PROCEDURE_QUESTION)).answer;
  assert.ok(withWording.sent[0].includes(KNEE_LINE), 'the wording line reached the model in the run with wording');
  assert.equal(withAnswer.sources.some(source => source.kind === 'insurer_wording'), true);
  assert.equal(withoutAnswer.sources.some(source => source.kind === 'insurer_wording'), false);
  // `computed` is a pure function of planProcedure's input (the facts and the procedure block), so equal `computed` means equal planner input.
  // The planner result (computed checks, missing inputs, cited fact ids) is the same: the wording changes the answer text, never the plan.
  assert.deepEqual(withAnswer.computed, withoutAnswer.computed);
  assert.deepEqual(withAnswer.computed.checks.map(check => check.id), ['sum_insured'], 'the confirmed fact is the only planner input');
  assert.equal(withAnswer.computed.checks.some(check => check.id === 'room_rent'), false, 'the unchecked insurer-tier fact is not a planner input');
  assert.equal(JSON.stringify(withAnswer.computed).includes('knee replacement'), false, 'no wording text inside the plan');
  // The model gets the same planner output next to the wording: the confirmed sum insured check, nothing computed from the insurer-tier fact.
  assert.ok(withWording.sent[0].includes('The sum insured on record is INR 10,00,000.'));
  assert.equal(withWording.sent[0].includes('room rent limit on record'), false);
});

test('non-owner: household B asking on household A holding gets none of A wording', async () => {
  const chat = createProcedureChat({ asHousehold: OTHER_HOUSEHOLD, mayReadFacts: false });
  const { answer } = await chat.ask(PROCEDURE_QUESTION);
  assert.equal(chat.insurerWordingCalls.length, 0, 'no wording search for a reader who may not read the facts');
  assert.equal(chat.sent.some(prompt => prompt.includes(KNEE_LINE) || prompt.includes('knee replacement, is covered')), false, 'no line of A reaches the model');
  if (answer) {
    assert.equal(JSON.stringify(answer).includes('Joint replacement'), false, 'no text of A wording in the answer or its sources');
    assert.equal(answer.sources.some(source => source.kind === 'insurer_wording'), false);
  }
});

test('non-owner: household B on its own holding sees only its own wording, never A line, A version or A sources', async () => {
  const chat = createProcedureChat({
    asHousehold: OTHER_HOUSEHOLD, holdingId: OTHER_HOLDING, mayReadFacts: true,
    // Both packs are readable in the cache; only the link decides which one B gets.
    links: { [OTHER_HOLDING]: { householdId: OTHER_HOUSEHOLD, versionId: OTHER_VERSION } },
    pack: buildPack(), extraPacks: { [OTHER_VERSION]: otherPack() },
  });
  const { answer, error } = await chat.ask(PROCEDURE_QUESTION);
  assert.equal(error, null, JSON.stringify(error));
  assert.ok(answer);
  assert.ok(chat.sent[0].includes(OTHER_LINE), 'B own wording line reaches the model');
  const everything = `${JSON.stringify(answer)}\n${chat.sent.join('\n')}`;
  for (const aText of [KNEE_LINE, 'Joint replacement surgery', VERSION_ID, 'doc_ver_quality_a', 'Excl08']) assert.equal(everything.includes(aText), false, `A material reached B: ${aText}`);
  assert.ok(answer.sources.some(source => source.kind === 'insurer_wording' && source.quote.includes('other household')), 'B cites its own line');
  assert.equal(answer.sources.some(source => source.kind === 'insurer_wording' && !source.quote.includes('other household')), false, 'no source from A');
});

test('procedure turn with plan checks keeps the planner answer and adds the insurer quote: gateway off, model failed, model unknown', async () => {
  for (const mode of ['off', 'failure', 'unknown']) {
    const chat = createProcedureChat({ mode });
    const { answer, error } = await chat.ask(FLOOR_QUESTION);
    assert.equal(error, null, mode);
    assert.ok(answer.answer.includes(PLAN_TEXT), `${mode}: the plan check text stays\n${answer.answer}`);
    assert.ok(answer.answer.includes(INSURER_BLOCK), `${mode}: the insurer quote block follows\n${answer.answer}`);
    assert.ok(answer.answer.includes('Joint replacement surgery, including knee replacement'), mode);
    assert.equal(answer.answer.includes('I could not find'), false, `${mode}: no not-found decline`);
    assert.equal(answer.sources.some(source => source.kind === 'insurer_wording'), true, mode);
    assert.equal(answer.answer.endsWith(INSURER_AND_OWN_SOURCE_LINE), true, `${mode}: framed as own facts plus insurer wording`);
    assert.equal(answer.answer.includes(INSURER_SOURCE_LINE), false, mode);
  }
});

test('procedure turn: a model answer that restates a plan check number and cites only the insurer line ends with the own-and-insurer source line', async () => {
  const chat = createProcedureChat({ mode: 'cite_plan' });
  const { answer } = await chat.ask(PROCEDURE_QUESTION);
  assert.equal(answer.answer_source, 'model', answer.answer);
  assert.equal(answer.answer.endsWith(INSURER_AND_OWN_SOURCE_LINE), true, answer.answer);
  assert.equal(answer.answer.includes(INSURER_SOURCE_LINE), false);
});

test('procedure turn: no wording wait, the handoff is never expedited', async () => {
  const chat = createProcedureChat({ pack: null });
  await chat.ask(PROCEDURE_QUESTION);
  assert.equal(chat.expedited.length, 0);
});

test('procedure turn with no confirmed facts and model unknown keeps the planner text, never the could-not-find decline', async () => {
  const withModel = createProcedureChat({ mode: 'unknown', facts: [] });
  const modelOff = createProcedureChat({ mode: 'off', facts: [] });
  const modelAnswer = (await withModel.ask(FLOOR_QUESTION)).answer;
  const offAnswer = (await modelOff.ask(FLOOR_QUESTION)).answer;
  assert.equal(withModel.sent.length, 1, 'the model was asked and said unknown');
  assert.equal(modelAnswer.computed.checks.length, 0, 'no plan checks');
  assert.equal(/could not find/i.test(modelAnswer.answer), false, modelAnswer.answer);
  assert.equal(modelAnswer.answer, offAnswer.answer, 'same text as with the model gateway off');
  assert.equal(modelAnswer.sources.some(source => source.kind === 'insurer_wording'), true, 'the insurer wording is a cited source');
});

test('non-owner: household B on household A holding with mayReadFacts=true gets none of A wording', async () => {
  const chat = createProcedureChat({ asHousehold: OTHER_HOUSEHOLD, holdingId: HOLDING, mayReadFacts: true });
  const { answer } = await chat.ask(PROCEDURE_QUESTION);
  assert.equal(JSON.stringify(answer).includes(KNEE_LINE), false, 'no line of A in the answer');
  assert.equal(Boolean(answer?.sources?.some(source => source.kind === 'insurer_wording')), false, 'no insurer wording source');
  assert.equal(chat.sent.some(prompt => prompt.includes(KNEE_LINE)), false, 'no line of A reaches the model');
});

const PERSONAL = 'I am planning a surgery, what is my phone number on the policy?';
const OUT_OF_SCOPE = 'I am planning a surgery, which is the best hospital in Mumbai?';
const MEDICAL = 'I am planning a knee surgery, should I postpone the surgery?';
const SCHEDULE = 'I am planning a surgery, who is my nominee?';

test('declines keep their exact old answer on a planning turn and run no wording search: personal data, out-of-scope, medical, schedule', async () => {
  const cases = [[PERSONAL, PERSONAL_DATA_ANSWER], [OUT_OF_SCOPE, SCOPE_SENTENCE], [MEDICAL, MEDICAL_ADVICE_ANSWER], [SCHEDULE, NOMINEE_ANSWER]];
  for (const [message, expected] of cases) {
    const chat = createProcedureChat();
    const { answer, error } = await chat.ask(message);
    assert.equal(error, null, message);
    assert.equal(answer.answer, expected, message);
    assert.equal(chat.insurerWordingCalls.length, 0, `no wording search: ${message}`);
  }
});
