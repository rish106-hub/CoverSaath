// Offline harness for the chat answer quality eval and its tests: the REAL chat v1 service (src/backend/services/chat-v1-service.js) over in-memory
// stand-ins for the database-backed ports, with the model gateway either off or a local stub agent. No database, no network, no provider call.
// Synthetic data only (tests/fixtures/chat-quality/optima-like-pack.mjs).

import { createChatV1Service } from '../../src/backend/services/chat-v1-service.js';
import { markHouseholdIdentifiers } from '../../src/features/ai-analysis/privacy-evidence-gate.js';
import { createInsurerWording } from '../../src/backend/services/insurer-wording-service.js';
import { packCacheKey, signatureFor } from '../../src/backend/services/reference-data-port.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../../src/features/ai-analysis/chat-runtime.js';
import { createModelRouter } from '../../src/integrations/index.js';
import { parseRenderedReference } from '../../src/features/ai-analysis/prompt-pack.js';
import { contentTerms } from '../../src/features/insurance-rules/clause-answer.js';
import { DISPUTE_FACT_KEY, DISPUTE_SCOPE_KEY, encodeDisputes } from '../../src/features/holding-setup/index.js';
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
 *   ok        alias of cite (the default of scripts/eval-chat-paths.mjs)
 *   unknown   the model answers "unknown" and cites nothing
 *   failure   the provider fails with a 400 (not retried)
 *   cite      the model quotes the insurer passage it was given (else the first passage) and cites it
 *   cite_own  the model quotes its own-document passage and cites it
 *   schema    the model answers with a chat_answer that breaks the output schema (three sentences, over 280 characters): the gateway reports invalid_schema
 * `taskAware` (opt-in, default off keeps every old caller byte-identical): an intent_classify call (the router) gets a valid "unknown" router shape instead of a
 * chat_answer shape, so the router runs cleanly and the keyword path decides, as it does when the real router has no confident answer.
 */
export function stubAgent(mode, sent = [], { taskAware = false } = {}) {
  return settings => ({
    async generate({ prompt }) {
      sent.push(`${settings.instructions}\n${prompt}`);
      if (mode === 'failure') throw Object.assign(new Error('provider refused'), { statusCode: 400 });
      // The router task is told apart by its output contract, which only the intent_classify prompt names (prompt-pack.js).
      if (taskAware && /canonical_question/.test(String(settings.instructions))) return { output: { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] }, totalUsage: { inputTokens: 50, outputTokens: 10 } };
      if (mode === 'schema') {
        const longAnswer = 'The policy covers this treatment under its terms. The room rent limit applies to the stay as printed in the schedule. Any waiting period must also have ended before the claim. ' + 'Please check the schedule for the exact amounts and conditions that apply to your plan.';
        return { output: { status: 'extracted_unverified', headline: 'It depends on the policy.', member: null, evidence: [], answer: longAnswer, factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 60 } };
      }
      const facts = parseRenderedReference(prompt).payload.facts ?? [];
      if (mode === 'unknown' || facts.length === 0) return { output: { status: 'unknown', headline: 'The documents do not say.', answer: 'The documents do not say.', member: null, evidence: [], factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
      const ownFirst = mode === 'cite_own';
      const first = facts.find(fact => (ownFirst ? /^Policy passage/ : /^Insurer wording/).test(fact.label)) ?? facts.find(fact => /^(?:Insurer wording|Policy passage)/.test(fact.label)) ?? facts[0];
      return { output: { status: 'extracted_unverified', headline: 'It says what the wording prints.', member: null, evidence: [], answer: `It says: "${String(first.value).replace(/\s+/g, ' ').slice(0, 160)}"`, factsUsed: [first.fact_id] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
    },
  });
}

// The synthetic family of the T0.1 eval (Ravi Self/owner, Asha Spouse, Kabir Son, Sunita Mother), as in-memory stand-ins for the member ports, shaped like
// the real repositories' output (household members, holding_members rows, declarations). Used only when createOfflineChat gets { family: true }: the
// family eval has no database, so the real repositories cannot run here (tests/chat-member-answers.test.mjs seeds the same family through them).
// Asha: Hypertension declared, not listed, insurer check "no". Sunita: Diabetes Mellitus listed and declared. Period start 2025-04-01, PED wait 1095 days.
const FAMILY_TODAY = '2026-11-30T10:00:00.000Z';
const FAMILY_MEMBERS = Object.freeze([
  { id: 'm-ravi', relationship: 'self', display_name: 'Ravi Verma', aliases: [], adult_user_id: ADULT, conditions: [] },
  { id: 'm-asha', relationship: 'spouse', display_name: 'Asha Verma', aliases: [], adult_user_id: null, conditions: [] },
  { id: 'm-kabir', relationship: 'son', display_name: 'Kabir Verma', aliases: [], adult_user_id: null, conditions: [] },
  { id: 'm-sunita', relationship: 'mother', display_name: 'Sunita Verma', aliases: [], adult_user_id: null, conditions: ['Diabetes Mellitus'] },
]);
const FAMILY_FACTS = Object.freeze([
  ...OWN_FACTS.filter(fact => !['policy_period', 'start_date'].includes(fact.factKey)),
  { factKey: 'policy_period', value: { startIso: '2025-04-01', endIso: '2026-03-31' } },
  { factKey: 'start_date', value: { iso: '2025-04-01' } },
]);
// S7 opt-in (`pedFamily`): Ramesh (father, insured since 2019-04-01, Diabetes Mellitus printed) joins after Sunita, Sunita's row carries the producer's
// listed-conditions shape (ids and raw), every row has answered its conditions (except Kabir's with `pedSetupOpen`), and the memory-facts port serves
// the dispute facts in `pedDisputes` ("<memberId>:<conditionId>"). Without it every family run is unchanged.
const PED_FATHER = Object.freeze({ id: 'm-ramesh', relationship: 'father', display_name: 'Ramesh Verma', aliases: [], adult_user_id: null, conditions: ['Diabetes Mellitus'] });
const PED_ANSWERED_AT = '2026-11-01T00:00:00.000Z';
// `rowState` is the holding_members state the family rows carry: 'confirmed' (the owner confirmed the listing) or 'read' (only read from the schedule).
const familyPorts = (rowState = 'confirmed', { pedFamily = false, pedDisputes = [], pedSetupOpen = false } = {}) => {
  const people = pedFamily ? [...FAMILY_MEMBERS, PED_FATHER] : FAMILY_MEMBERS;
  const rowOf = (member, index, holdingId) => ({
    id: `hmem-${index}`, holdingId, memberId: member.id, state: rowState, page: 2,
    insuredSince: pedFamily && member.id === 'm-ramesh' ? '2019-04-01' : null,
    listedConditions: member.conditions.length ? { ids: pedFamily ? ['diabetes'] : [], raw: [...member.conditions] } : null,
    ...(pedFamily ? { conditionsAnsweredAt: pedSetupOpen && member.id === 'm-kabir' ? null : PED_ANSWERED_AT } : {}),
  });
  const disputeFacts = pedDisputes.map((entry) => {
    const [memberId, conditionId] = String(entry).split(':');
    return { id: `fact-dispute-${memberId}`, factKey: DISPUTE_FACT_KEY, scopeKey: DISPUTE_SCOPE_KEY, tier: 'user_declaration', status: 'user_confirmed', memberId, holdingId: HOLDING, value: encodeDisputes([conditionId]) };
  });
  return {
    households: { async listMembers() { return people.map(({ conditions: _conditions, ...row }) => row); } },
    holdingMemberRepository: { async list({ holdingId }) { return { truncated: false, members: people.map((member, index) => rowOf(member, index, holdingId)) }; } },
    getDeclarations: () => ({
      async list() {
        return { truncated: false, declarations: [
          { id: 'decl-asha', memberId: 'm-asha', kind: 'pre_existing_disease', label: 'Hypertension', declaredToInsurer: false },
          { id: 'decl-sunita', memberId: 'm-sunita', kind: 'pre_existing_disease', label: 'Diabetes Mellitus', declaredToInsurer: true },
        ] };
      },
    }),
    ...(pedFamily ? { memoryFacts: { async listCurrent() { return { facts: disputeFacts }; } } } : {}),
  };
};

// Opt-in `household` ({ members, rowsByHolding, declarations }): a household of the caller's own shape (the claims-expert e2e builds one per answer-key row),
// served through the same three member ports as the family. Default null leaves createOfflineChat on the family path or on no member ports, as before.
const householdPorts = ({ members, rowsByHolding = {}, declarations = [], memoryFacts = null }) => ({
  memoryFacts,
  households: { async listMembers() { return members.map(member => ({ id: member.id, relationship: member.relationship, display_name: member.display_name, aliases: [], adult_user_id: member.relationship === 'self' ? ADULT : null })); } },
  holdingMemberRepository: { async list({ holdingId }) { return { truncated: false, members: rowsByHolding[holdingId] ?? [] }; } },
  getDeclarations: () => ({ async list() { return { truncated: false, declarations }; } }),
});

// Stand-in for the household memory composer's output (src/features/household-memory/compose.js shape): one policy with one claims contact (a valid
// toll-free helpline, synthetic) and a people section, each line cited by an anchor id so selectMemoryLines may serve it. Used only when the caller asks
// for householdMemory: true, and only read when CHAT_MEMORY_FIRST_ENABLED is "true".
export const STUB_CLAIMS_CONTACT = Object.freeze({ id: 'contact-claims-quality', kind: 'phone', value: '1800-220-233', purpose: 'claims' });
export function stubHouseholdMemory() {
  const composed = {
    sections: [
      { key: 'people', markdown: '## People\n\n- [Policy A] Self, 40s [owner statement] ^member:m-ravi\n- [Policy A] Spouse, 30s [owner statement] ^member:m-asha\n' },
      { key: 'contacts', markdown: `## Contacts\n\n- [Policy A] Synthetic Insurer claims and service helpline: ${STUB_CLAIMS_CONTACT.value} ^contact:${STUB_CLAIMS_CONTACT.id}\n` },
    ],
    lines: [
      { id: 'member:m-ravi', policy: 'Policy A', factClass: 'personal_value', source: 'owner statement' },
      { id: 'member:m-asha', policy: 'Policy A', factClass: 'personal_value', source: 'owner statement' },
      { id: `contact:${STUB_CLAIMS_CONTACT.id}`, policy: 'Policy A', factClass: 'contact', source: 'reference' },
    ],
    contacts: { 'ins-quality': [{ ...STUB_CLAIMS_CONTACT }] },
  };
  return { async build() { return structuredClone(composed); } };
}

const factRows = (ownFacts, idPrefix = 'fact-') => ownFacts.map((fact, index) => ({ id: `${idPrefix}${index}`, factKey: fact.factKey, tier: 'own_pdf', scopeKey: fact.scopeKey ?? '', status: 'extracted_unverified', value: fact.value, alternatives: [], captureMethod: 'document', resolvesFactIds: [] }));

export function createOfflineChat({ mode = 'off', env = {}, linked = true, ownClauses = OWN_CLAUSES, ownFacts = OWN_FACTS, pack = buildPack(), agent = null, sent = [], onEvent = null, providerConsent = null, providerCalls = null, versionId = VERSION_ID, family = false, familyRowState = 'confirmed', householdMemory = null, taskAware = false, clock = null, mayReadFacts = true, holdingIds = null, pedFamily = false, pedDisputes = [], pedDropFacts = [], pedSetupOpen = false, insurerContactLookup = null, linkedPacks = null, confirmedNames = null, history = null, clauseDocumentByHolding = null, claimRouteInputs = null, recordInputs = null, cardInputs = null, exchanges = null, knownIdentifiers = [], unreadHoldings = 0, storedChunks = null, holdingDocument = null, factsByHolding = null, household = null, fssHandoff = null, threadHolding = null, onFile = null } = {}) {
  // A pre-marked list would be re-marked here with unreadHoldings 0 and silently lose its own count: pass the plain entries and the count instead.
  if (Object.getOwnPropertySymbols(knownIdentifiers).length > 0) throw new TypeError('knownIdentifiers must be a plain list; pass unreadHoldings separately.');
  const fullEnv = { ...MODEL_ENV, ...env };
  const familyOn = family === true || pedFamily === true ? familyPorts(familyRowState, { pedFamily, pedDisputes, pedSetupOpen }) : null;
  // Opt-in page-bearing facts (a verdict fixture) ride along in family mode; the default facts carry no page, so a plain family run is unchanged.
  if (familyOn) ownFacts = [...FAMILY_FACTS, ...ownFacts.filter(fact => fact.page !== undefined)];
  // S7 opt-in: drop whole fact keys to prove the "not found" wording ('start_date' also drops the policy period, the other source of the start day).
  if (pedDropFacts.length > 0) ownFacts = ownFacts.filter(fact => !pedDropFacts.includes(fact.factKey) && !(pedDropFacts.includes('start_date') && fact.factKey === 'policy_period'));
  if (household && familyOn) throw new Error('household and family options are exclusive');
  const householdOn = household ? householdPorts(household) : null;
  const row = pack ? { body: pack, signature: signatureFor(pack) } : null;
  // Opt-in `linkedPacks` ({ [holdingId]: packBody }): each listed holding links to its own pack version; `linked`, `pack` and `versionId` are then ignored.
  const packRows = linkedPacks ? new Map(Object.values(linkedPacks).map(body => [packCacheKey('pages', body.version.versionId), { body, signature: signatureFor(body) }])) : null;
  const referenceCache = { async get(key) { return packRows ? packRows.get(key) ?? null : row && key === packCacheKey('pages', versionId) ? row : null; } };
  const holdingRepository = {
    // Opt-in `clauseDocumentByHolding` ({ [holdingId]: documentId }): each holding owns its document, so a clause slot rests on exactly one holding. Default null: one shared document.
    async getHolding({ holdingId } = {}) { return { id: holdingId ?? HOLDING, documentId: clauseDocumentByHolding?.[holdingId] ?? DOCUMENT }; },
    // Opt-in `confirmedNames` ({ [holdingId]: { insurerName, productName } }) plays the sealed policy_profiles names.
    async confirmedNames({ holdings = [] } = {}) { return confirmedNames ? new Map(holdings.filter(holding => confirmedNames[holding.id]).map(holding => [holding.id, confirmedNames[holding.id]])) : new Map(); },
    // Opt-in `factsByHolding` ({ [holdingId]: fact[] }): each holding serves its own readings, ids `fact-<holdingId>-<index>`. Default null: one shared list.
    async currentMemory({ holdingId } = {}) { return factsByHolding ? factRows(factsByHolding[holdingId] ?? [], `fact-${holdingId}-`) : factRows(ownFacts); },
    // Opt-in: an ownFacts entry may carry `page` and `quote` (the printed place of the reading). Entries without them add nothing, so every existing caller keeps an empty map.
    async ownFactSources({ rows } = {}) {
      if (factsByHolding) {
        const wanted = new Set((rows ?? []).map(item => item.id));
        return new Map(Object.entries(factsByHolding).flatMap(([holdingId, list]) => list.flatMap((fact, index) => (fact.page === undefined || !wanted.has(`fact-${holdingId}-${index}`) ? [] : [[`fact-${holdingId}-${index}`, { documentId: DOCUMENT, page: fact.page, quote: fact.quote }]]))));
      }
      return new Map(ownFacts.flatMap((fact, index) => (fact.page === undefined ? [] : [[`fact-${index}`, { documentId: DOCUMENT, page: fact.page, quote: fact.quote }]]))); },
    async listConflicts() { return []; },
    async linkedDocuments() { return []; },
    // Review round 2: the schedule-row No needs the row's document to be a policy schedule; an opt-in `holdingDocument` replaces this default (a wording booklet, a throw).
    holdingDocument: holdingDocument ?? (async ({ documentId }) => ({ id: documentId, documentKind: 'policy_schedule' })),
    async readableDocuments({ documentIds }) { return new Set(documentIds); },
    // #844: every policy on file, read or not. Default: exactly the holdings the thread can list. Opt-in `onFile` ({ holdings, documents, unread }) adds a
    // policy still being read or a policy document with no holding; 'throw' plays a failed count; a function is called for each count.
    async policiesOnFile() {
      if (onFile === 'throw') throw new Error('count failed');
      return { unread: 0, ...((typeof onFile === 'function' ? onFile() : onFile) ?? { holdings: (holdingIds ?? [HOLDING]).length, documents: 0 }) };
    },
  };
  const fssHandoffs = { async linkFor(holdingId) {
    if (linkedPacks) return linkedPacks[holdingId] ? { householdId: HOUSEHOLD, versionId: linkedPacks[holdingId].version.versionId } : null;
    return linked && holdingId === HOLDING ? { householdId: HOUSEHOLD, versionId } : null;
  } };
  const database = {
    async many(sql) { return /'uploaded'/.test(sql) ? [] : /case_id = \?/.test(sql) ? [{ id: DOCUMENT }] : (holdingIds ?? [HOLDING]).map(id => ({ id })); },
    async one() { return { case_id: CASE }; },
  };
  const clauses = {
    async searchClauses({ query, limit, documentIds = null }) {
      const words = new Set(contentTerms(query).concat(String(query).toLowerCase().match(/[a-z]{4,}/g) ?? []));
      return ownClauses
        .map(clause => ({ clause, score: [...words].filter(word => clause.text.toLowerCase().includes(word)).length }))
        .filter(item => item.score > 0).sort((a, b) => b.score - a.score).slice(0, limit)
        .flatMap(({ clause }) => (clauseDocumentByHolding ? Object.values(clauseDocumentByHolding).filter(id => !documentIds || documentIds.includes(id)) : [DOCUMENT])
          .map(documentId => ({ clauseId: clause.clauseId, documentId, page: clause.page, text: clause.text, kind: clause.kind, sectionPath: [], blockIndexes: [] })));
    },
  };
  let gateway = null;
  if (mode !== 'off') {
    gateway = createChatModelGateway({
      env: fullEnv, router: createModelRouter({ env: fullEnv }), providerCalls, budgetFor: createHouseholdDayBudget({ maxUsd: 1000 }),
      loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent: agent ?? stubAgent(mode, sent, { taskAware }),
    });
  }
  const service = createChatV1Service({
    chatRepository: {
      // Opt-in `holdingIds` makes the thread household-wide over those holdings (each serves the same synthetic readings); with `threadHolding` too, the
      // thread is tied to that one while the household still holds them all.
      async getThread() { return { id: 'thread-quality', householdId: HOUSEHOLD, holdingId: threadHolding ?? (holdingIds ? null : HOLDING) }; },
      ...(familyOn ? { households: familyOn.households } : householdOn ? { households: householdOn.households } : {}),
      // Opt-in `mayReadFacts: false` plays a non-owner member (holding facts are owner-only).
      async mayReadHoldingFacts() { return mayReadFacts; },
      // Opt-in `history`: earlier turns ({ role, text, answerSource }) the model-history path reads back.
      async recentTurns() { return history ? history.map((turn, index) => ({ ...turn, id: `turn-h-${index}`, index })) : []; },
      ...(history ? { async trace() { return { chunkIds: [] }; } } : {}),
      // Opt-in `exchanges` (an array): each stored exchange is pushed into it, so a test can read the stored trace. Default null keeps the stub discarding it.
      async appendExchange(exchange) { if (Array.isArray(exchanges)) exchanges.push(exchange); return { assistantTurnId: 'turn-quality' }; },
    },
    // Opt-in `storedChunks`: stored memory passages (shape of MemoryChunkRepository#search rows) the vector path returns; default none, as before.
    holdingRepository, chunks: { async search() { return storedChunks ?? []; } }, clauses, database,
    memory: { async ensureDocumentClauses() {}, async embedQuery() { return storedChunks ? [0.1, 0.2] : null; } },
    providerConsent: providerConsent ?? { async resolve() { return 'grant-quality'; }, async require() {} },
    // Opt-in (AP-D3): the FSS handoff port a test injects (expedite states); absent, the service has none, as before.
    ...(fssHandoff ? { fssHandoff } : {}),
    gateway, insurerWording: createInsurerWording({ fssHandoffs, referenceCache, holdingRepository }),
    // Opt-in (r29 T2c): the household's known identifiers (member names) the gate loads; default none, as before.
    // The harness household is fully read; fail-closed rows live in tests/privacy-gate-household-printed-names.test.mjs.
    loadKnownIdentifiers: async () => markHouseholdIdentifiers([...knownIdentifiers], { unreadHoldings }), env: fullEnv, onEvent,
    // Opt-in (#503): the claim-route inputs port a test injects; absent, the service uses its built-in loader.
    ...(claimRouteInputs ? { claimRouteInputs } : {}),
    // Opt-in (TPR S3 W7): the shadow record-inputs port a test injects; absent, the service uses its default loader.
    ...(recordInputs ? { recordInputs } : {}),
    // Opt-in (CARD-D1): the comparison-card shadow inputs port a test injects; absent, the shadow reports no_inputs.
    ...(cardInputs ? { cardInputs } : {}),
    ...(householdMemory ? { householdMemory: householdMemory === true ? stubHouseholdMemory() : householdMemory } : {}),
    // Opt-in (dep-contact): the insurer contact lookup of a Depends answer ({ forHolding }); absent, the service has none, as before.
    ...(insurerContactLookup ? { insurerContactLookup } : {}),
    // The family clock still wins when `family` is true; a plain `clock` (a Date or an ISO string) only fixes "today" for date arithmetic.
    ...(clock !== null && !familyOn ? { clock: () => new Date(clock) } : {}),
    ...(familyOn ? { holdingMemberRepository: familyOn.holdingMemberRepository, getDeclarations: familyOn.getDeclarations, ...(familyOn.memoryFacts ? { memoryFacts: familyOn.memoryFacts } : {}), clock: () => new Date(FAMILY_TODAY) } : {}),
    ...(householdOn ? { holdingMemberRepository: householdOn.holdingMemberRepository, getDeclarations: householdOn.getDeclarations, ...(householdOn.memoryFacts ? { memoryFacts: householdOn.memoryFacts } : {}) } : {}),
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
