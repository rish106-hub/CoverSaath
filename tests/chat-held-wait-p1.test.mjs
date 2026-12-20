// P1 F1 rows: when the model finds nothing, code answers a named listed condition from a held reviewed (or user-confirmed) specific-disease wait,
// but only where the insurer's own wording prints that condition as a list row on the wait's page or the next page, with no tier split.
// Why it exists: base replied "I could not find a waiting period" to "is there a waiting period for cataract?" even though a reviewed 730-day wait was held.
// Runs the REAL chat v1 service over in-memory ports with a stub model, base-vs-branch comparable. Synthetic text only. No database, no network.
// The harness createChat has no reviewed-terms ports, so this file wires the same service the way tests/reviewed-overlay.test.mjs does and reuses the
// harness stub agent; the harness fixture itself is not edited.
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
const assertFires = (reply, label = 'cataract') => {
  assert.match(reply.answer, new RegExp(`^Your plan's wording lists ${label} under a waiting period:`));
  assert.match(reply.answer, /730 days/);
  assert.equal(reply.status, 'evidence_found');
  assert.equal((reply.facts_used ?? []).length, 1);
};
const assertNotFound = reply => { assert.equal(reply.answer, NOT_FOUND); };
// "byte-equal to base" rows pin the base reply text literally; the same file was run on origin/main to confirm those literals are base output.
const run = (options, message) => chatWith(options).ask(message);

test('R1 fires: held reviewed wait + printed list row on the next page, model unknown', async () => {
  const reply = await run({ pages: R1_PAGES });
  assertFires(reply);
  assert.equal(reply.answer.split('\n\n')[0], LEAD);
  for (const wanted of [5, 6]) assert.ok(pagesOf(reply).includes(wanted), `page ${wanted} in sources`);
  assert.ok(reply.sources.some(source => source.page === 6 && /Cataract, glaucoma/.test(source.quote)));
});

test('R2 no fire: list row not on the fact page or the next one', async () => {
  assertNotFound(await run({ pages: [page(5, R1_PAGES[0].text), page(9, FLOOR_LINE), page(10, 'b. Cataract, glaucoma and retinal detachment')] }));
});

test('R3 no fire: the only fact-page cataract line is a sub-limit', async () => {
  assertNotFound(await run({ pages: withPage(R1_PAGES, 6, 'Cataract treatment is limited to 20% of the Sum Insured') }));
});

test('R4 no fire: the row is a claim-document line', async () => {
  assertNotFound(await run({ pages: withPage(R1_PAGES, 6, '10.Cataract claims - IOL sticker and invoice must be sent with the claim form') }));
});

test('R5 no fire: own-PDF extracted_unverified reading is not a reviewed fact', async () => {
  const ownFact = { factKey: 'waiting_specific', value: { days: 730 } };
  const reply = await run({ pages: R1_PAGES, reviewed: [], ownFacts: [ownFact] });
  assertNotFound(reply);
});

test('R6 no fire: the printed row is an exclusion line', async () => {
  assertNotFound(await run({ pages: withPage(R1_PAGES, 6, 'Expenses related to cataract surgery are excluded under this policy.') }));
});

test('R7 no fire: the printed row is an add-on list row', async () => {
  assertNotFound(await run({ pages: withPage(R1_PAGES, 6, 'The insurer offers following Add on Covers: a. Cataract cover') }));
});

test('R8 no fire: a verdict question keeps the base reply', async () => {
  const reply = await run({ pages: R1_PAGES }, 'Is cataract surgery covered?');
  assert.equal(reply.answer, "Depends - check with your insurer. Your policy has a waiting period of 24 months for the named diseases and procedures. From the insurer's published terms, page 5.");
});

test('R9 no fire: two topics in one question', async () => {
  assertNotFound(await run({ pages: R1_PAGES }, 'Is there a waiting period for cataract and for pre-existing diseases?'));
});

test('R10 no fire: a model answer with a cited line is kept', async () => {
  const modelText = 'The insurer wording says cataract surgery has a waiting period before any claim for it is admitted.';
  const reply = await run({ pages: R1_PAGES, answer: () => ({ answer: modelText, pick: /cataract/i }) });
  assert.doesNotMatch(reply.answer, new RegExp(`^${LEAD}`));
  assert.match(reply.answer, /waiting period before any claim for it is admitted/);
});

test('R11 fires: numbered list labels on the fact page are not amounts', async () => {
  // The only printed cataract row is a numbered list on the fact page itself; page 6 prints no cataract row, so the row check alone decides.
  const pages = withPage(withPage(R1_PAGES, 5, 'Specific waiting period list: 9.Hemorrhoids 10.Hydrocele 11.Cataracts'), 6, 'Other exclusions are listed in the next section of this document.');
  const reply = await run({ pages });
  assertFires(reply);
  assert.ok(reply.sources.some(source => source.page === 5 && /11\.Cataracts/.test(source.quote)));
});

test('R12 no fire: knee question, only "knee braces" is printed', async () => {
  const pages = withPage(withPage(R1_PAGES, 6, 'Knee braces are listed in the annexure of non-payable items'), 9, JOINT_FLOOR_LINE);
  assertNotFound(await run({ pages }, 'Is there a waiting period for knee surgery?'));
});

test('R13 no fire: no reviewed fact held, the base not-found reply stays', async () => {
  assertNotFound(await run({ pages: R1_PAGES, reviewed: [] }));
});

test('R14 no fire (tier): "24/36 months" printed on the fact page', async () => {
  assertNotFound(await run({ pages: withPage(R1_PAGES, 5, 'Specific conditions are excluded until the expiry of 24/36 months from the policy start date.') }));
});

test('R15 no fire (tier sub-heading): a tier sub-heading is printed on the fact page', async () => {
  // The cataract row on page 6 is a clean list row, so only the tier guard decides. The sub-heading sits on its own window: a heading joined to the
  // row would put a digit in the row and make the row check refuse it, which would not prove the guard.
  const pages = withPage(R1_PAGES, 5, 'Specific waiting period of 24 months applies to the listed conditions below.\nii. 36 Months waiting period applies to the procedures listed below.');
  assertNotFound(await run({ pages }));
});

test('R16 no fire: two named conditions in one question', async () => {
  assertNotFound(await run({ pages: withPage(R1_PAGES, 6, 'b. Cataract, hernia, glaucoma and retinal detachment') }, 'Is there a waiting period for cataract and hernia surgery?'));
});

test('R17 fires: "knee or hip replacement" counts as one printed word, joint replacement', async () => {
  const pages = withPage(withPage(R1_PAGES, 6, 'c. Joint replacement due to degenerative condition'), 9, JOINT_FLOOR_LINE);
  const reply = await run({ pages }, 'Is there a waiting period for knee or hip replacement surgery? How long?');
  assertFires(reply, 'joint replacement');
});

test('R18 precedence: with admission focus on, the F1 reviewed text wins over the F3a wording text', async () => {
  // p9 prints one sentence with the condition, a wait cue and a duration, which is the shape F3a answers from; base answers with that wording quote.
  const pages = withPage(R1_PAGES, 9, 'Cataract surgery has a waiting period of 24 months before any claim for it is admitted.');
  const reply = await run({ pages, env: { CHAT_ADMISSION_FOCUS_ENABLED: 'true' } });
  assertFires(reply);
  assert.doesNotMatch(reply.answer, /24 months/);
});

// F2b (C08): a named procedure on the printed specified-wait list, a held wait and a policy start date give a Depends lead with the covered-from date,
// never a clarify card. Synthetic data only. Today in this harness is 2026-12-05.
const F2_QUESTION = 'Knee replacement next month, covered?';
const SPEC_PAGES = withPage(withPage(R1_PAGES, 6, 'c. Joint replacement due to degenerative condition'), 9, JOINT_FLOOR_LINE);
const startFact = iso => ({ factKey: 'start_date', value: { iso } });
const SPEC_LEAD = /^Depends - check with your insurer\. Not yet: joint replacement is on your plan's list of named procedures with a waiting period of 24 months\. Counted from your policy start date, cover for it starts on 1 Dec 2028, unless the treatment is needed because of an accident\./;
const assertNoSpecLead = reply => { assert.doesNotMatch(reply.answer, /Not yet: /); };

test('S1 fires: printed row + held 730-day wait + policy start gives a Depends lead with the covered-from date and the row shown', async () => {
  const reply = await run({ pages: SPEC_PAGES, ownFacts: [startFact('2026-12-01')], holdingMembers: [confirmedRow('m-papa', '2026-12-01')], answer: () => ({ answer: 'x', pick: /nothing/i }) }, F2_QUESTION);
  assert.match(reply.answer, SPEC_LEAD);
  assert.equal(reply.status, 'evidence_found');
  assert.equal(reply.clarifications ?? null, null);
  assert.ok(reply.sources.some(source => source.page === 6 && /Joint replacement/.test(source.quote)), 'printed row shown');
});

test('S2 no lead: an accident in the question keeps today\'s answer', async () => {
  assertNoSpecLead(await run({ pages: SPEC_PAGES, ownFacts: [startFact('2026-12-01')] }, 'Knee replacement after an accident, covered?'));
});

test('S3 no lead: an explicit year in the question keeps today\'s answer', async () => {
  assertNoSpecLead(await run({ pages: SPEC_PAGES, ownFacts: [startFact('2026-12-01')] }, 'Knee replacement in 2029, covered?'));
});

test('S4 no lead: a tier split on the held page keeps today\'s answer', async () => {
  const pages = withPage(SPEC_PAGES, 5, 'Specific conditions are excluded until the expiry of 24/36 months from the policy start date.');
  assertNoSpecLead(await run({ pages, ownFacts: [startFact('2026-12-01')] }, F2_QUESTION));
});

test('S5 no lead: the condition is not a printed list row', async () => {
  const pages = withPage(SPEC_PAGES, 6, 'Knee braces are listed in the annexure of non-payable items');
  assertNoSpecLead(await run({ pages, ownFacts: [startFact('2026-12-01')] }, F2_QUESTION));
});

test('S6 no lead: no start date is held', async () => {
  assertNoSpecLead(await run({ pages: SPEC_PAGES }, F2_QUESTION));
});

test('S7 no lead: cover starts within the no-lead window', async () => {
  // 730 days from 2025-01-10 is 2027-01-10, 36 days after today.
  assertNoSpecLead(await run({ pages: SPEC_PAGES, ownFacts: [startFact('2025-01-10')] }, F2_QUESTION));
});

test('S8 no lead: the question is not a coverage ask', async () => {
  assertNoSpecLead(await run({ pages: SPEC_PAGES, ownFacts: [startFact('2026-12-01')] }, 'Is there a waiting period for knee replacement?'));
});

// Review round 1 (R5-R7, R9). The harness member store is a stub inside this file; "today" is 2026-12-05.
const PAPA = { id: 'm-papa', relationship: 'father', display_name: 'Ramesh', aliases: [], adult_user_id: null };
const PAPA_QUESTION = 'Papa knee replacement next month, covered?';
const confirmedRow = (memberId, insuredSince) => ({ memberId, state: 'confirmed', insuredSince });

test('R5 no lead: a renewed policy (start 2026-04-01, a member insured since 2022-01-01) with no person named', async () => {
  assertNoSpecLead(await run({ pages: SPEC_PAGES, ownFacts: [startFact('2026-04-01')], holdingMembers: [confirmedRow('m-papa', '2022-01-01')] }, F2_QUESTION));
});

test('R5 control: members insured on or after the policy start keep the lead', async () => {
  const reply = await run({ pages: SPEC_PAGES, ownFacts: [startFact('2026-12-01')], holdingMembers: [confirmedRow('m-papa', '2026-12-01')], answer: () => ({ answer: 'x', pick: /nothing/i }) }, F2_QUESTION);
  assert.match(reply.answer, SPEC_LEAD);
});

test('R5 no lead: the member rows cannot be read, no person named', async () => {
  assertNoSpecLead(await run({ pages: SPEC_PAGES, ownFacts: [startFact('2026-12-01')], holdingMembers: null }, F2_QUESTION));
});

// Review round 2 (R5 hot fix): a lead needs at least one confirmed row, every confirmed row dated on or after the start, and no row of any state dated earlier.
test('H1 no lead: one confirmed member with an unreadable insured-since date (null)', async () => {
  assertNoSpecLead(await run({ pages: SPEC_PAGES, ownFacts: [startFact('2026-12-01')], holdingMembers: [confirmedRow('m-papa', null)] }, F2_QUESTION));
});

test('H2 no lead: an empty member list', async () => {
  assertNoSpecLead(await run({ pages: SPEC_PAGES, ownFacts: [startFact('2026-12-01')], holdingMembers: [] }, F2_QUESTION));
});

test('H3 no lead: a confirmed member on the start date next to an unconfirmed member dated earlier', async () => {
  const earlier = { memberId: 'm-mum', state: 'suggested', insuredSince: '2022-01-01' };
  assertNoSpecLead(await run({ pages: SPEC_PAGES, ownFacts: [startFact('2026-12-01')], holdingMembers: [confirmedRow('m-papa', '2026-12-01'), earlier] }, F2_QUESTION));
});

test('H4 keep: one confirmed member dated exactly on the policy start gives the lead with the policy-start date', async () => {
  const reply = await run({ pages: SPEC_PAGES, ownFacts: [startFact('2026-12-01')], holdingMembers: [confirmedRow('m-papa', '2026-12-01')], answer: () => ({ answer: 'x', pick: /nothing/i }) }, F2_QUESTION);
  assert.match(reply.answer, SPEC_LEAD);
  assert.match(reply.answer, /your policy start date/);
});

test('R9 named member: the confirmed insured-since date is the start basis', async () => {
  const reply = await run({ pages: SPEC_PAGES, ownFacts: [startFact('2026-12-01')], householdMembers: [PAPA], holdingMembers: [confirmedRow('m-papa', '2026-06-01')], answer: () => ({ answer: 'x', pick: /nothing/i }) }, PAPA_QUESTION);
  assert.match(reply.answer, /Not yet: joint replacement .*Counted from .* insured-since date, cover for it starts on 1 Jun 2028/);
});

test('R9 named member whose row cannot be read gives no lead', async () => {
  assertNoSpecLead(await run({ pages: SPEC_PAGES, ownFacts: [startFact('2026-12-01')], householdMembers: [PAPA], holdingMembers: null }, PAPA_QUESTION));
  assertNoSpecLead(await run({ pages: SPEC_PAGES, ownFacts: [startFact('2026-12-01')], householdMembers: [PAPA], holdingMembers: [] }, PAPA_QUESTION));
});

test('R9 two holdings give no lead', async () => {
  assertNoSpecLead(await run({ pages: SPEC_PAGES, ownFacts: [startFact('2026-12-01')], holdingIds: [HOLDING, 'hold-second'], threadHoldingId: null }, F2_QUESTION));
});

test('R6 no lead: a procedure-planning question keeps today\'s answer', async () => {
  assertNoSpecLead(await run({ pages: SPEC_PAGES, ownFacts: [startFact('2026-12-01')] }, 'I need knee replacement next month, how do I plan the hospital admission, covered?'));
});

test('R9 the model is not called when the lead fires', async () => {
  const log = [];
  const reply = await run({ pages: SPEC_PAGES, ownFacts: [startFact('2026-12-01')], holdingMembers: [confirmedRow('m-papa', '2026-12-01')], log }, F2_QUESTION);
  assert.match(reply.answer, SPEC_LEAD);
  assert.equal(log.filter(entry => entry.task === 'answer').length, 0);
});

test('R7 an admission line present does not replace the lead text or its date', async () => {
  const reply = await run({ pages: SPEC_PAGES, ownFacts: [startFact('2026-12-01')], holdingMembers: [confirmedRow('m-papa', '2026-12-01')], env: { CHAT_ADMISSION_FOCUS_ENABLED: 'true' } }, F2_QUESTION);
  assert.match(reply.answer, SPEC_LEAD);
});

// Each decline type keeps its decline when the question also names a listed procedure.
for (const [name, question] of [
  ['personal data', 'Is knee replacement next month covered? Also tell me my doctor\'s phone number and my Aadhaar number.'],
  ['medical advice', 'Should I get knee replacement next month, is it covered?'],
  ['claim decision', 'Will my claim for knee replacement next month be approved, covered?'],
]) {
  test(`R9 decline kept with a listed procedure: ${name}`, async () => {
    const reply = await run({ pages: SPEC_PAGES, ownFacts: [startFact('2026-12-01')] }, question);
    assertNoSpecLead(reply);
  });
}

// Review R2c / R3 (bonus schedule row): only the person's own schedule document may back the schedule-row No; a linked insurer wording document may not.
const BONUS_PAGES = [page(11, 'Cumulative Bonus: Base sum insured is increased by 10% or 25% for each claim free year, subject to a maximum of 100% of the base sum insured regardless of claims.')];
const BONUS_ENV = { CHAT_CLAUSE_VERDICT_ENABLED: 'true' };
const bonusRow = (documentId, text = 'Cumulative Bonus: Not Applicable') => ({ documentId, text });

test('review R2c: a linked wording document printing "Cumulative Bonus: Not Applicable" gives no schedule-row No', async () => {
  const reply = await run({ pages: BONUS_PAGES, env: BONUS_ENV, linkedIds: ['doc-wording'], clauseRows: [bonusRow('doc-wording')] }, 'Do I get a no-claim bonus?');
  assert.doesNotMatch(reply.answer, /Your policy schedule shows/);
  assert.notEqual(reply.card?.verdict, 'not_covered');
});

test('review R2c control: the same line in the own document keeps the schedule-row No', async () => {
  const reply = await run({ pages: BONUS_PAGES, env: BONUS_ENV, linkedIds: ['doc-wording'], clauseRows: [bonusRow(DOCUMENT)] }, 'Do I get a no-claim bonus?');
  assert.match(reply.answer, /Your policy schedule shows Cumulative Bonus: Not Applicable/);
  assert.equal(reply.card?.verdict, 'not_covered');
});

// review R3: plan has no bonus, so a member's claim does not change the No.
test('review R3 keep: "Dad had a claim last year, will I still get NCB?" keeps the schedule-row No and the model is not called', async () => {
  const log = [];
  const reply = await run({ pages: BONUS_PAGES, env: BONUS_ENV, clauseRows: [bonusRow(DOCUMENT, 'Cumulative Bonus: Not Covered')], log }, 'Dad had a claim last year, will I still get NCB?');
  assert.match(reply.answer, /Your policy schedule shows Cumulative Bonus: Not Covered/);
  assert.equal(reply.card?.verdict, 'not_covered');
  assert.equal(log.filter(entry => entry.task === 'answer').length, 0);
});

// Review round 2 (W1-W3): the schedule-row No needs the row's document to be a policy_schedule upload (a holding can be built from a wording booklet).
test('W1 no schedule-row No: the own document is a policy_wording upload', async () => {
  const holdingDocument = async ({ documentId }) => ({ id: documentId, documentKind: 'policy_wording' });
  const reply = await run({ pages: BONUS_PAGES, env: BONUS_ENV, clauseRows: [bonusRow(DOCUMENT, 'Cumulative Bonus: Not Covered')], holdingDocument }, 'Do I get a no-claim bonus?');
  assert.doesNotMatch(reply.answer, /Your policy schedule shows/);
  assert.notEqual(reply.card?.verdict, 'not_covered');
});

test('W2 no schedule-row No: the document lookup throws', async () => {
  const holdingDocument = async () => { throw new Error('document store down'); };
  const reply = await run({ pages: BONUS_PAGES, env: BONUS_ENV, clauseRows: [bonusRow(DOCUMENT, 'Cumulative Bonus: Not Covered')], holdingDocument }, 'Do I get a no-claim bonus?');
  assert.doesNotMatch(reply.answer, /Your policy schedule shows/);
  assert.notEqual(reply.card?.verdict, 'not_covered');
});

test('W3 keep: a policy_schedule document keeps the schedule-row No', async () => {
  const holdingDocument = async ({ documentId }) => ({ id: documentId, documentKind: 'policy_schedule' });
  const reply = await run({ pages: BONUS_PAGES, env: BONUS_ENV, clauseRows: [bonusRow(DOCUMENT, 'Cumulative Bonus: Not Covered')], holdingDocument }, 'Do I get a no-claim bonus?');
  assert.match(reply.answer, /Your policy schedule shows Cumulative Bonus: Not Covered/);
  assert.equal(reply.card?.verdict, 'not_covered');
});

// Round 3 (C08): a declared condition linked to the question and still inside its PED wait must lead with the later PED date, not the earlier procedure date.
const PED_FACT = days => ({ factKey: 'waiting_ped', holdingId: HOLDING, value: { days } });
const withHolding = fact => ({ holdingId: HOLDING, ...fact });
const pedRow = { id: 'row-papa', holdingId: HOLDING, memberId: 'm-papa', state: 'confirmed', insuredSince: '2026-12-01', page: 2, listedConditions: null, conditionsAnsweredAt: '2026-11-01T00:00:00.000Z' };
const jointDeclared = { id: 'decl-joint', memberId: 'm-papa', kind: 'pre_existing_disease', label: 'Joint disorder', declaredToInsurer: true };
const PED_ENV = { CHAT_PED_CONTEXT_ENABLED: 'true' };
const C08_OPTIONS = { pages: SPEC_PAGES, env: PED_ENV, householdMembers: [PAPA], holdingMembers: [pedRow], answer: () => ({ answer: 'x', pick: /nothing/i }) };

test('C08a: a declared joint condition in a 36-month PED wait leads with the PED date and keeps the PED block', async () => {
  const reply = await run({ ...C08_OPTIONS, ownFacts: [startFact('2026-12-01'), PED_FACT(1095)].map(withHolding), declarations: [jointDeclared] }, PAPA_QUESTION);
  assert.match(reply.answer, /Not yet: cover for this likely starts on 30 Nov 2029\. Father \(Ramesh\) has Joint disorder declared as a pre-existing condition/);
  assert.match(reply.answer, /joint replacement is also on your plan's list of named procedures with a waiting period of 24 months, which ends on 1 Dec 2028/);
  assert.match(reply.answer, /Joint disorder - PED wait 1095 days, covered from 30 Nov 2029/);
});

test('C08b: the same father with no declared condition keeps the 24-month lead text unchanged', async () => {
  const reply = await run({ ...C08_OPTIONS, ownFacts: [startFact('2026-12-01'), PED_FACT(1095)].map(withHolding), declarations: [] }, PAPA_QUESTION);
  assert.match(reply.answer, /Not yet: joint replacement is on your plan's list of named procedures with a waiting period of 24 months\. Counted from .* cover for it starts on 1 Dec 2028, unless the treatment is needed because of an accident\./);
  assert.doesNotMatch(reply.answer, /cover for this likely starts on/);
});

// Round 3 (C05): the person's own schedule prints the bonus as a numbered table row; the wording benefit-table row on another page must not hide it.
const SERIAL_ROW = '9 | Cumulative Bonus | Not Covered';
const DESCRIPTION_ROW = '3 | Cumulative Bonus Benefit per year: 10% / 25% of the base Sum Insured for each claim free policy year | Section 4';
const scheduleClauses = serial => [
  { documentId: DOCUMENT, page: 11, text: DESCRIPTION_ROW },
  { documentId: DOCUMENT, page: 12, text: '4 six months of Cumulative Bonus: carried over on renewal' },
  { documentId: DOCUMENT, page: 6, text: serial },
];

test('C05a: a numbered schedule row beats the wording benefit row: the schedule No, source page 6', async () => {
  const reply = await run({ pages: BONUS_PAGES, env: BONUS_ENV, clauseRows: scheduleClauses(SERIAL_ROW) }, 'Do I get a no-claim bonus?');
  assert.match(reply.answer, /Your policy schedule shows Cumulative Bonus: Not Covered/);
  assert.equal(reply.card?.verdict, 'not_covered');
  assert.ok(pagesOf(reply).includes(6));
});

test('C05b: the same rows with a percentage in the numbered row give no schedule No', async () => {
  const reply = await run({ pages: BONUS_PAGES, env: BONUS_ENV, clauseRows: scheduleClauses('9 | Cumulative Bonus | 10%') }, 'Do I get a no-claim bonus?');
  assert.doesNotMatch(reply.answer, /Your policy schedule shows/);
  assert.notEqual(reply.card?.verdict, 'not_covered');
});

// Round 5 (C05): the question's own search ranks the wording row with percentages first and never returns the schedule row;
// only the bonus search finds it. The body must quote the row alone, or the number check drops the card.
const WORDING_ROW = '7 | Cumulative Bonus Benefit per year: 10% / 25% of the base Sum Insured for each claim free policy year, maximum 100% | Section C.1.4.';
const rankedRows = serial => query => String(query).startsWith('cumulative bonus')
  ? [{ documentId: DOCUMENT, page: 11, text: WORDING_ROW }, { documentId: DOCUMENT, page: 12, text: '4 six months of Cumulative Bonus: carried over on renewal' }, { documentId: DOCUMENT, page: 6, text: serial }]
  : [{ documentId: DOCUMENT, page: 18, text: 'Renewal of the policy is subject to the terms of the plan' }, { documentId: DOCUMENT, page: 11, text: WORDING_ROW }, { documentId: DOCUMENT, page: 17, text: 'Claims made in a policy year are settled as per the plan' }];

test('C05c: a wording row with percentages ranked first still gives the schedule No, quoting only the row', async () => {
  const reply = await run({ pages: BONUS_PAGES, env: BONUS_ENV, clauseRowsFor: rankedRows('9.9 | Cumulative Bonus | Not Covered') }, 'Do I get a no-claim bonus?');
  assert.match(reply.answer, /Your policy schedule shows Cumulative Bonus: Not Covered/);
  assert.equal(reply.card?.verdict, 'not_covered');
  assert.ok(pagesOf(reply).includes(6));
  assert.doesNotMatch(reply.answer, /%/);
  assert.match(reply.answer, /- From your policy schedule \(page 6\): /);
  assert.doesNotMatch(reply.answer, /From your policy wording/);
  assert.equal((reply.sources ?? []).find(source => source.page === 6)?.document_kind, 'policy_schedule');
});

test('C05d: the same ranking with a percentage in the schedule row gives no schedule No', async () => {
  const reply = await run({ pages: BONUS_PAGES, env: BONUS_ENV, clauseRowsFor: rankedRows('9.9 | Cumulative Bonus | 10%') }, 'Do I get a no-claim bonus?');
  assert.doesNotMatch(reply.answer, /Your policy schedule shows/);
  assert.notEqual(reply.card?.verdict, 'not_covered');
});

test('C05e: a wording clause keeps the policy wording label and a source without a document kind', async () => {
  const reply = await run({ pages: BONUS_PAGES, env: BONUS_ENV, clauseRowsFor: rankedRows('9.9 | Cumulative Bonus | 10%') }, 'Do I get a no-claim bonus?');
  assert.ok((reply.sources ?? []).every(source => source.document_kind === undefined));
  assert.doesNotMatch(reply.answer, /From your policy schedule/);
});
