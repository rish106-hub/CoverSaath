// I740 claim-after-wait rows: when the specified-wait lead answers a planned-claim question ("planned knee surgery next month, cashless or reimbursement?"),
// code appends the claim part (own claim facts, else the insurer's cashless wording, else a fixed not-found line) after the unchanged wait lead.
// Why it exists: the live check on 2026-12-20 showed the wait lead answering alone, so the cashless/reimbursement half of the question went unanswered.
// Runs the REAL chat v1 service over in-memory ports with a stub model (harness copied from tests/chat-held-wait-p1.test.mjs). Synthetic text only. No database, no network.
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createChatV1Service } from '../src/backend/services/chat-v1-service.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { createModelRouter } from '../src/integrations/index.js';
import { loadTree } from './fixtures/chat-quality/clause-verdict-harness.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const { stubAgent } = await loadTree(ROOT);

const HOUSEHOLD = 'hh-held-wait';
const HOLDING = 'hold-held-wait';
const DOCUMENT = 'doc-own-held-wait';
const VERSION = 'ver_held_wait';
const NOT_FOUND = "I could not find a waiting period in your documents or the insurer's wording for your plan.";
const LEAD = "Your plan's wording lists cataract under a waiting period:";
const QUESTION = 'Is there a waiting period for cataract surgery? How long?';
const BASE_ENV = {
  MEMORY_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic', ANTHROPIC_API_KEY: 'test-key-not-real',
  ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15', ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
  CHAT_VERDICT_ENABLED: 'true', CHAT_ROUTER_ENABLED: 'true', CHAT_QUESTION_BANK_ENABLED: 'true', REVIEWED_TERMS_ENABLED: 'true',
};

const reviewedWait = (page = 5, extra = {}) => ({
  id: 'rpt_0123456789abcdef01234567', fss_version_id: VERSION, fact_key: 'waiting_specific', value_json: JSON.stringify({ days: 730, original: [{ amount: 24, unit: 'month' }] }),
  headline: true, conditions: [], exceptions: [], page_number: page, quote: 'Specific waiting period of 24 months applies to the listed conditions.', quote2: null, superseded_at: null, ...extra,
});
const page = (pageNumber, text) => ({ pageNumber, text });
// Pages for R1: the fact page (5), the list page right after it (6) and a floor-clearing line elsewhere (9) so the insurer search finds a line, the
// model (stub: unknown) is overruled by the not-found decline on base, and F1 gets its chance. Without a floor line base serves the held fact itself.
const FLOOR_LINE = 'Cataract surgery has a waiting period before any claim for it is admitted.';
const JOINT_FLOOR_LINE = 'Knee or hip joint replacement surgery has a waiting period before any claim for it is admitted.';
const R1_PAGES = [
  page(5, 'Specific waiting period: the conditions listed in the table below are excluded for 24 months from the policy start date.'),
  page(6, 'b. Cataract, glaucoma and retinal detachment'),
  page(9, FLOOR_LINE),
];
const withPage = (pages, number, text) => pages.map(p => (p.pageNumber === number ? page(number, text) : p));

// Review R5/R9: holdingMembers = rows the member store returns for the holding (null = the read throws); householdMembers = people the question can name;
// holdingIds = rows of the holdings query (two entries = a two-policy household); log = the stub agent's call log (answer calls = model calls).
function chatWith({ pages, reviewed = [reviewedWait()], ownFacts = [], env = {}, answer = null, holdingMembers = [], householdMembers = [], holdingIds = [HOLDING], threadHoldingId = HOLDING, log = [], clauseRows = [], clauseRowsFor = null, linkedIds = [], holdingDocument = null, declarations = null }) {
  const fullEnv = { ...BASE_ENV, ...env };
  const pack = {
    packVersion: 'f'.repeat(64), product: { productId: 'prod_held_wait' }, version: { versionId: VERSION },
    documents: [{ documentId: `doc_${VERSION}`, sha256: 'd'.repeat(64), pages: pages.map(p => ({ pageNumber: p.pageNumber, pageSha256: 'a'.repeat(64) })) }],
    chunks: pages.map((p, i) => ({ id: `doc_${VERSION}:p${p.pageNumber}:c${i}`, documentId: `doc_${VERSION}`, pageNumber: p.pageNumber, text: p.text })),
  };
  const row = { body: pack, signature: signatureFor(pack) };
  const referenceCache = { async get(key) { return key === packCacheKey('pages', VERSION) ? row : null; } };
  const memoryRows = ownFacts.map((fact, index) => ({ id: `fact-${index}`, scopeKey: '', alternatives: [], captureMethod: fact.captureMethod ?? 'document', resolvesFactIds: [], tier: fact.tier ?? 'own_pdf', status: fact.status ?? 'extracted_unverified', ...fact }));
  const holdingRepository = {
    async getHolding() { return { id: HOLDING, documentId: DOCUMENT }; },
    async confirmedNames() { return new Map(); },
    async currentMemory() { return memoryRows; },
    // An own-PDF fact carries its page, so a missing page can never be the reason a row does not fire.
    async ownFactSources() { return new Map(memoryRows.map(item => [item.id, { documentId: DOCUMENT, page: 5, quote: 'Specific waiting period of 24 months applies to the listed conditions.' }])); },
    async listConflicts() { return []; },
    async linkedDocuments() { return linkedIds.map(documentId => ({ documentId })); },
    // Review round 2: the schedule-row No needs a policy_schedule document.
    holdingDocument: holdingDocument ?? (async ({ documentId }) => ({ id: documentId, documentKind: 'policy_schedule' })),
    async readableDocuments({ documentIds }) { return new Set(documentIds); },
  };
  const fssLinks = { async linkFor(holdingId) { return holdingId === HOLDING ? { householdId: HOUSEHOLD, versionId: VERSION } : null; } };
  const reviewedTerms = { async listCurrent(args) { return reviewed.filter(item => item.fss_version_id === args.versionId && item.superseded_at == null); } };
  const gateway = createChatModelGateway({
    env: fullEnv, router: createModelRouter({ env: fullEnv }), providerCalls: null, budgetFor: createHouseholdDayBudget({ maxUsd: 1000 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent: stubAgent({ answer, log }),
  });
  const service = createChatV1Service({
    chatRepository: {
      async getThread() { return { id: 'thread-held-wait', householdId: HOUSEHOLD, holdingId: threadHoldingId }; },
      async mayReadHoldingFacts() { return true; },
      async recentTurns() { return []; },
      async trace() { return { chunkIds: [] }; },
      async appendExchange() { return { assistantTurnId: 'turn-held-wait' }; },
      households: { async listMembers() { return householdMembers; } },
    },
    holdingMemberRepository: { async list() { if (holdingMembers === null) throw new Error('member store down'); return { members: holdingMembers }; } },
    // Round 3 (C08): the PED context needs the declarations and dispute-fact ports; wired only when a test passes declarations, so every older row is unchanged.
    ...(declarations === null ? {} : { getDeclarations: () => ({ async list() { return { declarations }; } }), memoryFacts: { async listCurrent() { return { facts: [] }; } } }),
    holdingRepository, chunks: { async search() { return []; } }, clauses: { async searchClauses({ query } = {}) { return (clauseRowsFor ? clauseRowsFor(query) : clauseRows).map((row, index) => ({ clauseId: `clause-${index}`, documentId: row.documentId, page: row.page ?? 2, text: row.text, kind: 'schedule', sectionPath: [], blockIndexes: [] })); } },
    database: {
      async many(sql) { return /FROM policy_clauses/.test(sql) ? [] : /'uploaded'/.test(sql) ? [] : /case_id = \?/.test(sql) ? [{ id: DOCUMENT }] : holdingIds.map(id => ({ id })); },
      async one() { return { case_id: 'case-held-wait' }; },
    },
    memory: { async ensureDocumentClauses() {}, async embedQuery() { return null; } },
    providerConsent: { async resolve() { return 'grant-held-wait'; }, async require() {} },
    gateway, insurerWording: createInsurerWording({ fssHandoffs: fssLinks, referenceCache, holdingRepository }),
    reviewedTerms, fssLinks, loadKnownIdentifiers: async () => [], env: fullEnv, clock: () => new Date('2026-12-05T09:00:00.000Z'),
  });
  return {
    async ask(message = QUESTION) {
      const events = [];
      const run = await service.startTurn({ principal: { adultId: 'adult-held-wait' }, threadId: 'thread-held-wait', body: { message } });
      await run.run((event, data) => events.push([event, data]));
      const answer = events.find(([event]) => event === 'answer')?.[1] ?? null;
      assert.equal(events.find(([event]) => event === 'error'), undefined);
      return answer;
    },
  };
}

const pagesOf = reply => (reply.sources ?? []).map(source => source.page);
const SPEC_PAGES = withPage(withPage(R1_PAGES, 6, 'c. Joint replacement due to degenerative condition'), 9, JOINT_FLOOR_LINE);
const CASHLESS_LINE = 'Cashless facility is available only at network hospitals subject to pre-authorisation by the TPA; at other hospitals the claim is settled by reimbursement.';
const PAGES_CASHLESS = [...SPEC_PAGES, page(12, CASHLESS_LINE)];
const startFact = iso => ({ factKey: 'start_date', value: { iso } });
// a8 base fix C1: every own fact here shares one prose quote (ownFactSources), so the cashless yes/no fact has no "<label>: <value>" cell and is shown as
// "not clear on the schedule" (cautious, not wrong: the quote never said it).
const CLAIM = [{ factKey: 'network_type', value: { value: 'wide' } }, { factKey: 'cashless_non_network', value: { value: false } }, { factKey: 'pre_authorisation_required', value: { value: true } }];
const confirmedRow = (memberId, insuredSince) => ({ memberId, state: 'confirmed', insuredSince });
const Q = 'Planned knee surgery next month, cashless or reimbursement?';
const SPEC_LEAD_TEXT = "Depends - check with your insurer. Not yet: joint replacement is on your plan's list of named procedures with a waiting period of 24 months. Counted from your policy start date, cover for it starts on 1 Dec 2028, unless the treatment is needed because of an accident.";
const CLAIM_HEADING = '\n\nHow the claim works for your plan:\n';
const SETUPS = {
  W1: { pages: SPEC_PAGES, ownFacts: [startFact('2026-12-01'), ...CLAIM] },
  W2: { pages: PAGES_CASHLESS, ownFacts: [startFact('2026-12-01')] },
  W3: { pages: SPEC_PAGES, ownFacts: [startFact('2026-12-01')] },
};
// Every row asks with the stub model answering "unknown" and counts model calls, so "0 model calls" is checked, not assumed.
const ask = async (options, message) => {
  const log = [];
  const reply = await chatWith({ holdingMembers: [confirmedRow('m-papa', '2026-12-01')], answer: () => ({ answer: 'x', pick: /nothing/i }), ...options, log }).ask(message);
  return { reply, calls: log.length };
};
// K rows pin the reply the same row gives on origin/main 4394a193 (read by running this file's rows on a clean snapshot of it).
const assertBase = async (options, message, base) => {
  const { reply, calls } = await ask(options, message);
  assert.equal(reply.answer, base.answer);
  assert.equal(reply.status, base.status);
  assert.equal((reply.facts_used ?? []).length, base.facts);
  assert.equal(calls, base.calls);
};

test('W1 own claim facts: the wait lead, then the code claim lines, facts_used 4, no model call', async () => {
  const { reply, calls } = await ask(SETUPS.W1, Q);
  assert.equal(reply.answer, `${SPEC_LEAD_TEXT}${CLAIM_HEADING}Hospital network: wide (from your policy schedule).\nCashless at non-network hospitals: not clear on the schedule (from your policy schedule).\nApproval before a planned admission: yes (from your policy schedule).`);
  assert.equal(reply.status, 'evidence_found');
  assert.equal((reply.facts_used ?? []).length, 4);
  assert.equal(calls, 0);
});

test('W2 wording only: the wait lead, then the insurer cashless quote, sources include page 12 and page 6', async () => {
  const { reply, calls } = await ask(SETUPS.W2, Q);
  assert.ok(reply.answer.startsWith(SPEC_LEAD_TEXT));
  assert.ok(reply.answer.includes(`${CLAIM_HEADING}From the insurer's wording for your plan:\n`));
  assert.ok(reply.answer.includes(CASHLESS_LINE));
  assert.ok(pagesOf(reply).includes(12) && pagesOf(reply).includes(6));
  assert.equal(reply.answer.split('\n').pop(), "Source: your uploaded documents and the insurer's general wording for your plan.");
  assert.equal((reply.facts_used ?? []).length, 1);
  assert.equal(calls, 0);
});

test('W3 neither: the wait lead, then the fixed not-found line', async () => {
  const { reply, calls } = await ask(SETUPS.W3, Q);
  assert.equal(reply.answer, `${SPEC_LEAD_TEXT}${CLAIM_HEADING}I could not find how cashless or reimbursement claims work in your documents or the insurer's wording for your plan.`);
  assert.equal((reply.facts_used ?? []).length, 1);
  assert.equal(calls, 0);
});

test('W4 intimation ask: a claim body follows the wait lead if it fires, else the base reply stays', async () => {
  const { reply } = await ask(SETUPS.W1, 'Mum is booked for knee replacement next month, how do we intimate the insurer?');
  // The wait lead does not fire for this phrasing, so the reply is the base reply, pinned literally.
  assert.equal(reply.answer, "I could not find the time to inform the insurer or cashless treatment in your documents or the insurer's wording for your plan.");
});

test("K1 W1 setup: plain covered ask is byte-equal to base", async () => { await assertBase(SETUPS.W1, "Knee replacement next month, covered?", { answer: "Depends - check with your insurer. Not yet: joint replacement is on your plan's list of named procedures with a waiting period of 24 months. Counted from your policy start date, cover for it starts on 1 Dec 2028, unless the treatment is needed because of an accident.", status: "evidence_found", facts: 1, calls: 0 }); });
test("K1 W2 setup: plain covered ask is byte-equal to base", async () => { await assertBase(SETUPS.W2, "Knee replacement next month, covered?", { answer: "Depends - check with your insurer. Not yet: joint replacement is on your plan's list of named procedures with a waiting period of 24 months. Counted from your policy start date, cover for it starts on 1 Dec 2028, unless the treatment is needed because of an accident.", status: "evidence_found", facts: 1, calls: 0 }); });
test("K1 W3 setup: plain covered ask is byte-equal to base", async () => { await assertBase(SETUPS.W3, "Knee replacement next month, covered?", { answer: "Depends - check with your insurer. Not yet: joint replacement is on your plan's list of named procedures with a waiting period of 24 months. Counted from your policy start date, cover for it starts on 1 Dec 2028, unless the treatment is needed because of an accident.", status: "evidence_found", facts: 1, calls: 0 }); });
test("K2 yes/no opener is byte-equal to base", async () => { await assertBase(SETUPS.W1, "Will my planned knee replacement be cashless?", { answer: "Hospital network: wide (from your policy schedule).\nCashless at non-network hospitals: not clear on the schedule (from your policy schedule).\nApproval before a planned admission: yes (from your policy schedule).\nWaiting period for the named disease or procedure: 730 days (from the insurer's published terms).", status: "evidence_found", facts: 4, calls: 1 }); });
test("K3 extra question word is byte-equal to base", async () => { await assertBase(SETUPS.W1, "Planned knee surgery next month, cashless or reimbursement? What documents do I need?", { answer: "Depends - check with your insurer. Not yet: joint replacement is on your plan's list of named procedures with a waiting period of 24 months. Counted from your policy start date, cover for it starts on 1 Dec 2028, unless the treatment is needed because of an accident.", status: "evidence_found", facts: 1, calls: 0 }); });
test("K4 medical ask is byte-equal to base", async () => { await assertBase(SETUPS.W1, "Should papa take painkillers before his planned knee surgery, is it cashless?", { answer: "Hospital network: wide (from your policy schedule).\nCashless at non-network hospitals: not clear on the schedule (from your policy schedule).\nApproval before a planned admission: yes (from your policy schedule).\nWaiting period for the named disease or procedure: 730 days (from the insurer's published terms).", status: "evidence_found", facts: 4, calls: 1 }); });
test("K5 two-policy household is byte-equal to base", async () => { await assertBase({ ...SETUPS.W1, holdingIds: [HOLDING, 'hold-second'], threadHoldingId: null }, Q, { answer: "I could not find cashless treatment in your documents or the insurer's wording for your plan.", status: "unknown", facts: 0, calls: 1 }); });
test("K6 no-lead window is byte-equal to base", async () => { await assertBase({ ...SETUPS.W1, ownFacts: [startFact('2025-01-10'), ...CLAIM], holdingMembers: [confirmedRow('m-papa', '2025-01-10')] }, Q, { answer: "Hospital network: wide (from your policy schedule).\nCashless at non-network hospitals: not clear on the schedule (from your policy schedule).\nApproval before a planned admission: yes (from your policy schedule).\nWaiting period for the named disease or procedure: 730 days (from the insurer's published terms).", status: "evidence_found", facts: 4, calls: 0 }); });

const SPEC_LEAD_START = SPEC_LEAD_TEXT;
const NOT_FOUND_CLAIM = `${SPEC_LEAD_START}${CLAIM_HEADING}I could not find how cashless or reimbursement claims work in your documents or the insurer's wording for your plan.`;
const withClaimPage = (number, text, extra = []) => ({ pages: [...SPEC_PAGES, page(number, text), ...extra], ownFacts: [startFact('2026-12-01')] });

test('R1 a denied-cashless line is not a claim route: not-found claim line, never "documents do not say"', async () => {
  const { reply } = await ask(withClaimPage(12, 'If cashless is denied at a network hospital after pre-authorisation, the expenses will be reimbursed as per the policy terms on submission of the claim.'), Q);
  assert.equal(reply.answer, NOT_FOUND_CLAIM);
  assert.equal(reply.status, 'evidence_found');
});

test('R2 two valid lines: exactly one is quoted and every quoted page is in sources', async () => {
  const second = 'Cashless treatment needs a network hospital; at a non-network hospital you pay first and file a reimbursement claim.';
  const { reply } = await ask(withClaimPage(12, CASHLESS_LINE, [page(13, second)]), Q);
  const tail = reply.answer.slice(reply.answer.indexOf(CLAIM_HEADING));
  const quoted = [CASHLESS_LINE, second].filter(line => tail.includes(line));
  assert.equal(quoted.length, 1);
  assert.equal((tail.match(/^"/gm) ?? []).length, 1);
  const quotedPage = quoted[0] === CASHLESS_LINE ? 12 : 13;
  assert.ok(pagesOf(reply).includes(quotedPage));
});

const OTHER_SCOPE_LINES = {
  M1: 'Reimbursement of ambulance charges for a network hospital claim needs pre-authorisation; cashless is not offered for ambulance.',
  M3: 'Cashless treatment at a network hospital and reimbursement claims for OPD consultations are payable up to Rs 5,000 per year.',
  M2: 'Cashless claims at network hospitals and reimbursement apply to Lite plan members only.',
};
for (const [id, line] of Object.entries(OTHER_SCOPE_LINES)) {
  test(`R3 ${id} other-benefit or other-plan line alone: not-found claim line`, async () => {
    const { reply } = await ask(withClaimPage(12, line), Q);
    assert.equal(reply.answer, NOT_FOUND_CLAIM);
  });
}

test('R5a own network_type only plus the cashless wording: the wording quote path', async () => {
  const { reply } = await ask({ pages: PAGES_CASHLESS, ownFacts: [startFact('2026-12-01'), CLAIM[0]] }, Q);
  assert.ok(reply.answer.startsWith(SPEC_LEAD_START));
  assert.ok(reply.answer.includes(`${CLAIM_HEADING}From the insurer's wording for your plan:\n`));
  assert.ok(reply.answer.includes(CASHLESS_LINE));
});

test('R5b own pre_authorisation_required only, no cashless line: the not-found claim line', async () => {
  const { reply } = await ask({ pages: SPEC_PAGES, ownFacts: [startFact('2026-12-01'), CLAIM[2]] }, Q);
  assert.equal(reply.answer, NOT_FOUND_CLAIM);
});

test('R6 every W and R setup starts with the unchanged wait lead', async () => {
  for (const options of [SETUPS.W1, SETUPS.W2, SETUPS.W3, withClaimPage(12, OTHER_SCOPE_LINES.M2)]) assert.ok((await ask(options, Q)).reply.answer.startsWith(SPEC_LEAD_START));
});
