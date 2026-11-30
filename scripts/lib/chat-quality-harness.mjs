// Offline harness for the chat answer quality eval and its tests: the REAL chat v1 service (src/backend/services/chat-v1-service.js) over in-memory
// stand-ins for the database-backed ports, with the model gateway either off or a local stub agent. No database, no network, no provider call.
// Synthetic data only (tests/fixtures/chat-quality/optima-like-pack.mjs).

import { createChatV1Service } from '../../src/backend/services/chat-v1-service.js';
import { createInsurerWording } from '../../src/backend/services/insurer-wording-service.js';
import { packCacheKey, signatureFor } from '../../src/backend/services/reference-data-port.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../../src/features/ai-analysis/chat-runtime.js';
import { createModelRouter } from '../../src/integrations/index.js';
import { parseRenderedReference } from '../../src/features/ai-analysis/prompt-pack.js';
import { contentTerms } from '../../src/features/insurance-rules/clause-answer.js';
import { OWN_CLAUSES, OWN_FACTS, VERSION_ID, buildPack } from '../../tests/fixtures/chat-quality/optima-like-pack.mjs';

const HOUSEHOLD = 'hh-quality';
const ADULT = 'adult-quality';
const HOLDING = 'hold-quality';
const DOCUMENT = 'doc-own-quality';
const CASE = 'case-quality';

export const MODEL_ENV = Object.freeze({
  MEMORY_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic', ANTHROPIC_API_KEY: 'test-key-not-real',
  ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15', ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
});

/**
 * Stub agents. `mode`:
 *   off       no gateway (the deterministic answer stands)
 *   unknown   the model answers "unknown" and cites nothing
 *   failure   the provider fails with a 400 (not retried)
 *   cite      the model quotes the insurer passage it was given (else the first passage) and cites it
 *   cite_own  the model quotes its own-document passage and cites it
 */
export function stubAgent(mode, sent = []) {
  return settings => ({
    async generate({ prompt }) {
      sent.push(`${settings.instructions}\n${prompt}`);
      if (mode === 'failure') throw Object.assign(new Error('provider refused'), { statusCode: 400 });
      const facts = parseRenderedReference(prompt).payload.facts ?? [];
      if (mode === 'unknown' || facts.length === 0) return { output: { status: 'unknown', headline: 'The documents do not say.', answer: 'The documents do not say.', member: null, evidence: [], factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
      const ownFirst = mode === 'cite_own';
      const first = facts.find(fact => (ownFirst ? /^Policy passage/ : /^Insurer wording/).test(fact.label)) ?? facts.find(fact => /^(?:Insurer wording|Policy passage)/.test(fact.label)) ?? facts[0];
      return { output: { status: 'extracted_unverified', headline: 'It says what the wording prints.', member: null, evidence: [], answer: `It says: "${String(first.value).replace(/\s+/g, ' ').slice(0, 160)}"`, factsUsed: [first.fact_id] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
    },
  });
}

const factRows = ownFacts => ownFacts.map((fact, index) => ({ id: `fact-${index}`, factKey: fact.factKey, tier: 'own_pdf', scopeKey: '', status: 'extracted_unverified', value: fact.value, alternatives: [], captureMethod: 'document', resolvesFactIds: [] }));

export function createOfflineChat({ mode = 'off', env = {}, linked = true, ownClauses = OWN_CLAUSES, ownFacts = OWN_FACTS, pack = buildPack(), agent = null, sent = [], onEvent = null, providerConsent = null, providerCalls = null, versionId = VERSION_ID } = {}) {
  const fullEnv = { ...MODEL_ENV, ...env };
  const row = pack ? { body: pack, signature: signatureFor(pack) } : null;
  const referenceCache = { async get(key) { return row && key === packCacheKey('pages', versionId) ? row : null; } };
  const holdingRepository = {
    async getHolding() { return { id: HOLDING, documentId: DOCUMENT }; },
    async confirmedNames() { return new Map(); },
    async currentMemory() { return factRows(ownFacts); },
    async ownFactSources() { return new Map(); },
    async listConflicts() { return []; },
    async linkedDocuments() { return []; },
    async readableDocuments({ documentIds }) { return new Set(documentIds); },
  };
  const fssHandoffs = { async linkFor(holdingId) { return linked && holdingId === HOLDING ? { householdId: HOUSEHOLD, versionId } : null; } };
  const database = {
    async many(sql) { return /'uploaded'/.test(sql) ? [] : /case_id = \?/.test(sql) ? [{ id: DOCUMENT }] : [{ id: HOLDING }]; },
    async one() { return { case_id: CASE }; },
  };
  const clauses = {
    async searchClauses({ query, limit }) {
      const words = new Set(contentTerms(query).concat(String(query).toLowerCase().match(/[a-z]{4,}/g) ?? []));
      return ownClauses
        .map(clause => ({ clause, score: [...words].filter(word => clause.text.toLowerCase().includes(word)).length }))
        .filter(item => item.score > 0).sort((a, b) => b.score - a.score).slice(0, limit)
        .map(({ clause }) => ({ clauseId: clause.clauseId, documentId: DOCUMENT, page: clause.page, text: clause.text, kind: clause.kind, sectionPath: [], blockIndexes: [] }));
    },
  };
  let gateway = null;
  if (mode !== 'off') {
    gateway = createChatModelGateway({
      env: fullEnv, router: createModelRouter({ env: fullEnv }), providerCalls, budgetFor: createHouseholdDayBudget({ maxUsd: 1000 }),
      loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent: agent ?? stubAgent(mode, sent),
    });
  }
  const service = createChatV1Service({
    chatRepository: {
      async getThread() { return { id: 'thread-quality', householdId: HOUSEHOLD, holdingId: HOLDING }; },
      async mayReadHoldingFacts() { return true; },
      async recentTurns() { return []; },
      async appendExchange() { return { assistantTurnId: 'turn-quality' }; },
    },
    holdingRepository, chunks: { async search() { return []; } }, clauses, database,
    memory: { async ensureDocumentClauses() {}, async embedQuery() { return null; } },
    providerConsent: providerConsent ?? { async resolve() { return 'grant-quality'; }, async require() {} },
    gateway, insurerWording: createInsurerWording({ fssHandoffs, referenceCache, holdingRepository }),
    loadKnownIdentifiers: async () => [], env: fullEnv, onEvent,
  });
  return {
    sent,
    /** Runs one turn; resolves { answer, events, error }. */
    async ask(message, extra = {}) {
      const events = [];
      const run = await service.startTurn({ principal: { adultId: ADULT }, threadId: 'thread-quality', body: { message, ...extra } });
      await run.run((event, data) => events.push([event, data]));
      const answer = events.find(([event]) => event === 'answer')?.[1] ?? null;
      const error = events.find(([event]) => event === 'error')?.[1] ?? null;
      return { answer, events, error };
    },
  };
}
