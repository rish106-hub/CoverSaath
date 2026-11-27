import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatV1Service } from '../src/backend/services/chat-v1-service.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { createModelRouter } from '../src/integrations/index.js';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { MODEL_ENV } from '../scripts/lib/chat-quality-harness.mjs';
import { VERSION_ID, buildPack } from './fixtures/chat-quality/optima-like-pack.mjs';

// T7: a procedure_planning turn searches the insurer's wording like any other turn, for answer text and model input. The planner (relevant facts and
// plan) keeps reading stored facts only. The real chat v1 service runs over in-memory ports with a synthetic pack and a local stub model.
// No database, no network, no provider call. The harness in scripts/lib builds a non-procedure-only owner, so this file wires its own ports to
// vary the facts and the reader.

const OWNER_HOUSEHOLD = 'hh-owner-a';
const OTHER_HOUSEHOLD = 'hh-other-b';
const HOLDING = 'hold-procedure-a';
const DOCUMENT = 'doc-procedure-a';
const KNEE_LINE = 'Joint replacement surgery, including knee replacement, is covered';
const PROCEDURE_QUESTION = 'I am planning a knee replacement surgery, how do I get it covered cashless?';

// One confirmed fact reaches the planner; one unchecked insurer-tier fact must never reach it.
const CONFIRMED_FACTS = [
  { id: 'fact-si', factKey: 'sum_insured', tier: 'user_declaration', scopeKey: '', status: 'user_confirmed', value: { amountMinor: 100_000_000 }, alternatives: [], captureMethod: 'user', resolvesFactIds: [] },
  { id: 'fact-ins', factKey: 'room_rent_limit', tier: 'ida_wording', scopeKey: '', status: 'extracted_unverified', value: { amountMinor: 500_000 }, alternatives: [], captureMethod: 'document', resolvesFactIds: [] },
];

function createProcedureChat({ asHousehold = OWNER_HOUSEHOLD, mayReadFacts = true, pack = buildPack() } = {}) {
  const sent = [];
  const env = { ...MODEL_ENV };
  const row = pack ? { body: pack, signature: signatureFor(pack) } : null;
  const referenceCache = { async get(key) { return row && key === packCacheKey('pages', VERSION_ID) ? row : null; } };
  const holdingRepository = {
    async getHolding() { return { id: HOLDING, documentId: DOCUMENT }; },
    async confirmedNames() { return new Map(); },
    async currentMemory() { return CONFIRMED_FACTS; },
    async ownFactSources() { return new Map(); },
    async listConflicts() { return []; },
    async linkedDocuments() { return []; },
    async readableDocuments({ documentIds }) { return new Set(documentIds); },
  };
  // The link belongs to household A only: a lookup for any other household finds nothing.
  const fssHandoffs = { async linkFor(holdingId, householdId) { return holdingId === HOLDING && (householdId === undefined || householdId === OWNER_HOUSEHOLD) ? { householdId: OWNER_HOUSEHOLD, versionId: VERSION_ID } : null; } };
  const insurerWordingCalls = [];
  const insurerWording = createInsurerWording({ fssHandoffs, referenceCache, holdingRepository });
  const recordingWording = { ...insurerWording, async linesFor(args) { insurerWordingCalls.push(args); return insurerWording.linesFor(args); } };
  const gateway = createChatModelGateway({
    env, router: createModelRouter({ env }), providerCalls: null, budgetFor: createHouseholdDayBudget({ maxUsd: 1000 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }),
    createAgent: settings => ({
      async generate({ prompt }) {
        sent.push(`${settings.instructions}\n${prompt}`);
        const facts = parseRenderedReference(prompt).payload.facts ?? [];
        const wording = facts.find(fact => /^Insurer wording/.test(fact.label));
        if (!wording) return { output: { status: 'unknown', answer: 'The documents do not say.', factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
        return { output: { status: 'extracted_unverified', answer: `It says: "${String(wording.value).replace(/\s+/g, ' ').slice(0, 160)}"`, factsUsed: [wording.fact_id] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
      },
    }),
  });
  const service = createChatV1Service({
    chatRepository: {
      async getThread() { return { id: 'thread-procedure', householdId: asHousehold, holdingId: HOLDING }; },
      async mayReadHoldingFacts() { return mayReadFacts; },
      async recentTurns() { return []; },
      async appendExchange() { return { assistantTurnId: 'turn-procedure' }; },
    },
    holdingRepository, chunks: { async search() { return []; } },
    clauses: { async searchClauses() { return []; } },
    database: {
      async many(sql) { return /'uploaded'/.test(sql) ? [] : /case_id = \?/.test(sql) ? [{ id: DOCUMENT }] : [{ id: HOLDING }]; },
      async one() { return { case_id: 'case-procedure' }; },
    },
    memory: { async ensureDocumentClauses() {}, async embedQuery() { return null; } },
    providerConsent: { async resolve() { return 'grant-procedure'; }, async require() {} },
    gateway, insurerWording: recordingWording, loadKnownIdentifiers: async () => [], env,
  });
  return {
    sent, insurerWordingCalls,
    async ask(message) {
      const events = [];
      const run = await service.startTurn({ principal: { adultId: 'adult-procedure' }, threadId: 'thread-procedure', body: { message } });
      await run.run((event, data) => events.push([event, data]));
      return { answer: events.find(([event]) => event === 'answer')?.[1] ?? null, error: events.find(([event]) => event === 'error')?.[1] ?? null };
    },
  };
}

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

test('declines keep their old answer on a planning turn: no wording search for personal data, out-of-scope, medical and schedule questions', async () => {
  const phrasings = [
    'I am planning a surgery, what is my phone number on the policy?', // personal data
    'I am planning a surgery, which is the best hospital in Mumbai?', // out of scope
    'I am planning a knee surgery, should I postpone the surgery?', // medical
    'I am planning a surgery, who is my nominee?', // schedule-dependent
  ];
  for (const message of phrasings) {
    const chat = createProcedureChat();
    const { answer, error } = await chat.ask(message);
    assert.equal(error, null, message);
    assert.ok(answer, message);
    assert.equal(chat.insurerWordingCalls.length, 0, `no wording search: ${message}`);
    assert.equal(answer.answer.includes('Joint replacement'), false, message);
  }
});
