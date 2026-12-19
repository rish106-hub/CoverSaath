// GEM20-DIAG offline harness. A trimmed copy of scripts/lib/chat-quality-harness.mjs that adds: a custom wording pack (golden evidence quotes as
// synthetic page text), stored history turns, and a stub agent that answers the router task and the chat_answer task with fixed outputs.
// Offline: no network, no database, no provider call. Synthetic data only. WT env var = tree to import from.
import { pathToFileURL } from 'node:url';

// EXCL9: factory form, so base and proto trees load side by side in one process (same harness, same rows). loadTree(WT) returns { createChat }.
export async function loadTree(WT) {
const imp = rel => import(pathToFileURL(`${WT}/${rel}`).href);
const { createChatV1Service } = await imp('src/backend/services/chat-v1-service.js');
const { createInsurerWording } = await imp('src/backend/services/insurer-wording-service.js');
const { packCacheKey, signatureFor } = await imp('src/backend/services/reference-data-port.js');
const { createChatModelGateway, createHouseholdDayBudget } = await imp('src/features/ai-analysis/chat-runtime.js');
const { createModelRouter } = await imp('src/integrations/index.js');
const { parseRenderedReference } = await imp('src/features/ai-analysis/prompt-pack.js');
const { contentTerms } = await imp('src/features/insurance-rules/clause-answer.js');
const HOUSEHOLD = 'hh-gdiag'; const ADULT = 'adult-gdiag'; const HOLDING = 'hold-gdiag'; const DOCUMENT = 'doc-own-gdiag'; const CASE = 'case-gdiag';
const VERSION_ID = 'ver_gdiag';
const BASE_ENV = Object.freeze({
  MEMORY_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic', ANTHROPIC_API_KEY: 'test-key-not-real',
  ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15', ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
  CHAT_VERDICT_ENABLED: 'true', CHAT_ROUTER_ENABLED: 'true', CHAT_QUESTION_BANK_ENABLED: 'true',
});

const buildPack = pages => ({
  packVersion: 'f'.repeat(64), product: { productId: 'prod_gdiag' }, version: { versionId: VERSION_ID },
  documents: [{ documentId: `doc_${VERSION_ID}`, sha256: 'd'.repeat(64), pages: pages.map(p => ({ pageNumber: p.pageNumber, pageSha256: 'a'.repeat(64) })) }],
  chunks: pages.map((p, i) => ({ id: `doc_${VERSION_ID}:p${p.pageNumber}:c${i}`, documentId: `doc_${VERSION_ID}`, pageNumber: p.pageNumber, text: p.text })),
});

/**
 * Stub agent. `route`: the router output for intent_classify calls (or null = status unknown). `answer(facts)`: returns { answer, pick } where pick
 * selects the passage the model cites (a regex on its value), or null = the model says unknown.
 */
function stubAgent({ route = null, answer = null, log = [] }) {
  return settings => ({
    async generate({ prompt }) {
      if (/canonical_question/.test(String(settings.instructions))) {
        log.push({ task: 'router' });
        return { output: route ?? { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] }, totalUsage: { inputTokens: 50, outputTokens: 10 } };
      }
      const facts = parseRenderedReference(prompt).payload.facts ?? [];
      log.push({ task: 'answer', facts: facts.map(f => ({ id: f.fact_id, label: f.label, value: String(f.value) })) });
      const plan = answer ? answer(facts) : null;
      const hit = plan ? facts.find(f => plan.pick.test(String(f.value))) : null;
      if (!plan || !hit) return { output: { status: 'unknown', headline: 'The documents do not say.', answer: 'The documents do not say.', member: null, evidence: [], factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
      return { output: { status: 'extracted_unverified', headline: 'Answer from the documents.', member: null, evidence: [], answer: plan.answer, factsUsed: [hit.fact_id] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
    },
  });
}

const factRows = ownFacts => ownFacts.map((fact, index) => ({ id: `fact-${index}`, factKey: fact.factKey, tier: fact.tier ?? 'own_pdf', scopeKey: '', status: fact.status ?? 'extracted_unverified', value: fact.value, alternatives: [], captureMethod: 'document', resolvesFactIds: [], ...(fact.reference ? { reference: fact.reference } : {}) }));

function createChat({ pages, env = {}, ownFacts = [], ownClauses = [], history = [], agent = null, events = [], holdingIds = null, holdingDocument = null }) {
  const fullEnv = { ...BASE_ENV, ...env };
  const pack = buildPack(pages);
  const row = { body: pack, signature: signatureFor(pack) };
  const referenceCache = { async get(key) { return key === packCacheKey('pages', VERSION_ID) ? row : null; } };
  const holdingRepository = {
    async getHolding({ holdingId } = {}) { return { id: holdingId ?? HOLDING, documentId: DOCUMENT }; },
    async confirmedNames() { return new Map(); },
    async currentMemory() { return factRows(ownFacts); },
    async ownFactSources() { return new Map(); },
    // REV404 F5: a conflicting own fact comes with its pending conflict record, the way the holding repository returns it.
    async listConflicts() { return factRows(ownFacts).filter(row => row.status === 'conflicting').map(row => ({ id: `conflict-${row.id}`, factKey: row.factKey, candidateFactIds: [row.id] })); },
    async linkedDocuments() { return []; },
    // Review round 2: the schedule-row No needs the row's document to be a policy schedule; an opt-in `holdingDocument` replaces this default (a wording booklet, a throw).
    holdingDocument: holdingDocument ?? (async ({ documentId }) => ({ id: documentId, documentKind: 'policy_schedule' })),
    async readableDocuments({ documentIds }) { return new Set(documentIds); },
  };
  const fssHandoffs = { async linkFor(holdingId) { return holdingId === HOLDING ? { householdId: HOUSEHOLD, versionId: VERSION_ID } : null; } };
  const database = {
    // REV404 F5: own clause pages resolve the way production does (policy_clauses id -> page), so an own passage the model cites carries its page.
    async many(sql) { if (/FROM policy_clauses/.test(sql)) return ownClauses.map(clause => ({ id: clause.clauseId, page: clause.page })); return /'uploaded'/.test(sql) ? [] : /case_id = \?/.test(sql) ? [{ id: DOCUMENT }] : (holdingIds ?? [HOLDING]).map(id => ({ id })); },
    async one() { return { case_id: CASE }; },
  };
  const clauses = {
    async searchClauses({ query, limit }) {
      const words = new Set(contentTerms(query).concat(String(query).toLowerCase().match(/[a-z]{4,}/g) ?? []));
      return ownClauses.map(clause => ({ clause, score: [...words].filter(w => clause.text.toLowerCase().includes(w)).length }))
        .filter(x => x.score > 0).sort((a, b) => b.score - a.score).slice(0, limit)
        .map(({ clause }) => ({ clauseId: clause.clauseId, documentId: DOCUMENT, page: clause.page, text: clause.text, kind: clause.kind, sectionPath: [], blockIndexes: [] }));
    },
  };
  const gateway = agent ? createChatModelGateway({
    env: fullEnv, router: createModelRouter({ env: fullEnv }), providerCalls: null, budgetFor: createHouseholdDayBudget({ maxUsd: 1000 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent: agent,
  }) : null;
  const turns = history.map((text, i) => ({ id: `t-${i}`, role: i % 2 === 0 ? 'user' : 'assistant', text, answerSource: 'model' }));
  const service = createChatV1Service({
    chatRepository: {
      // REV404 F5: opt-in `holdingIds` makes the thread household-wide over those holdings (multi-holding gate rows).
      async getThread() { return { id: 'thread-gdiag', householdId: HOUSEHOLD, holdingId: holdingIds ? null : HOLDING }; },
      async mayReadHoldingFacts() { return true; },
      async recentTurns() { return turns; },
      async trace() { return { chunkIds: [] }; },
      async appendExchange() { return { assistantTurnId: 'turn-gdiag' }; },
    },
    holdingRepository, chunks: { async search() { return []; } }, clauses, database,
    memory: { async ensureDocumentClauses() {}, async embedQuery() { return null; } },
    providerConsent: { async resolve() { return 'grant-gdiag'; }, async require() {} },
    gateway, insurerWording: createInsurerWording({ fssHandoffs, referenceCache, holdingRepository }),
    loadKnownIdentifiers: async () => [], env: fullEnv, onEvent: e => events.push(e),
    clock: () => new Date('2026-12-03T10:00:00.000Z'),
  });
  return {
    async ask(message, extra = {}) {
      const ev = [];
      // REV404 F5: `extra` rides on the turn body (a `procedure` object for the planner gate rows).
      const run = await service.startTurn({ principal: { adultId: ADULT }, threadId: 'thread-gdiag', body: { message, ...extra } });
      await run.run((event, data) => ev.push([event, data]));
      return { answer: ev.find(([e]) => e === 'answer')?.[1] ?? null, error: ev.find(([e]) => e === 'error')?.[1] ?? null, stages: ev.filter(([e]) => e === 'stage').map(([, d]) => d.id) };
    },
  };
}

return { createChat, stubAgent };
}

export const show = (id, r) => {
  const a = r.answer ?? {};
  const card = a.card ?? {};
  console.log(JSON.stringify({ id, status: a.status, answer_source: a.answer_source ?? a.answerSource, verdict: card.verdict, ruleResultId: card.ruleResultId, pages: (card.sources ?? []).map(s => s.page), stages: r.stages, error: r.error?.code ?? null }));
  console.log(`  reply: ${String(a.answer ?? '').replace(/\n/g, ' | ')}`);
};
