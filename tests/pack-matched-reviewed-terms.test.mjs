// Pack match for reviewed terms (#839): a reviewed insurer term is served only when its document hash is in the holding's linked wording pack.
// Rows run the REAL claim-inputs and chat services over stub ports, once with the raw reviewed-terms port (the behaviour before the match)
// and once with the pack-matched one. Synthetic text only. No database, no network.
// Insurer names come from the closed list in src/features/insurance-rules/chat-router.js (NAMED_INSURER_PATTERNS).
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { createPackMatchedReviewedTerms, packDocumentShas } from '../src/backend/services/pack-matched-reviewed-terms.js';
import { createClaimInputsService } from '../src/backend/services/claim-inputs-service.js';
import { createChatV1Service } from '../src/backend/services/chat-v1-service.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { createModelRouter } from '../src/integrations/index.js';
import {
  ChatRepository, DeclarationRepository, FssHandoffRepository, HouseholdRepository, MemoryFactRepository, ReferenceCacheRepository, ReviewedTermsRepository,
} from '../src/backend/repositories/index.js';
import { HoldingPipelineRepository } from '../src/backend/repositories/holding-pipeline-repository.js';
import { HoldingMemberRepository } from '../src/backend/repositories/holding-member-repository.js';
import { loadTree } from './fixtures/chat-quality/clause-verdict-harness.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url)).replace(/\/$/, '');
const { stubAgent } = await loadTree(ROOT);

const HOUSEHOLD = 'hh-pack-match';
const HOLDING = 'hold-pack-match';
const DOCUMENT = 'doc-own-pack-match';
const ADULT = 'adult-pack-match';
const MEMBER = 'member-pack-match';
const VERSION = 'ver_pack_match';
const QUESTION = 'Is there a waiting period for cataract surgery? How long?';
const INSURERS = ['HDFC ERGO', 'Star Health', 'Niva Bupa', 'Care Health', 'ICICI Lombard', 'Bajaj Allianz', 'Aditya Birla', 'Tata AIG'];
const CASES = ['match', 'other_document', 'pages_missing', 'null_hash'];
const ON = { REVIEWED_TERMS_ENABLED: 'true' };
const OFF = { REVIEWED_TERMS_ENABLED: 'false' };

// Hashes and values differ per insurer, so a row served to the wrong insurer cannot look right.
function insurerFixture(name, index) {
  const months = 12 + index * 3;
  return {
    name,
    packSha: String(index + 1).repeat(64),
    otherSha: 'e'.repeat(64),
    copayBp: 500 * (index + 1),
    roomPaise: (index + 3) * 100000,
    pedDays: [365, 730, 1095][index % 3],
    months,
    waitDays: Math.round((months * 365) / 12),
    marker: `${name} synthetic wording`,
  };
}
const FIXTURES = INSURERS.map(insurerFixture);

const rowShaFor = (fixture, kind) => (kind === 'other_document' ? fixture.otherSha : kind === 'null_hash' ? null : fixture.packSha);

function packRows(fixture, kind) {
  const pages = [
    { pageNumber: 5, text: 'Specific waiting period: the conditions listed in the table below are excluded from the policy start date.' },
    { pageNumber: 6, text: 'b. Cataract, glaucoma and retinal detachment' },
    { pageNumber: 9, text: 'Cataract surgery has a waiting period before any claim for it is admitted.' },
  ];
  const body = {
    packVersion: 'f'.repeat(64), product: { productId: 'prod_pack_match' }, version: { versionId: VERSION },
    documents: [{ documentId: `doc_${VERSION}`, sha256: fixture.packSha, pages: pages.map(page => ({ pageNumber: page.pageNumber, pageSha256: 'a'.repeat(64) })) }],
    chunks: pages.map((page, i) => ({ id: `doc_${VERSION}:p${page.pageNumber}:c${i}`, documentId: `doc_${VERSION}`, pageNumber: page.pageNumber, text: page.text })),
  };
  const entry = { body, signature: signatureFor(body), fresh: true };
  return { async get(key) { return kind !== 'pages_missing' && key === packCacheKey('pages', VERSION) ? entry : null; } };
}

const reviewedRow = (fixture, kind, id, factKey, value, quote) => ({
  id, fss_version_id: VERSION, document_sha256: rowShaFor(fixture, kind), fact_key: factKey, value_json: JSON.stringify(value),
  headline: true, conditions: [], exceptions: [], scope_note: null, page_number: 5, quote, quote2: null, superseded_at: null,
});

const rawPort = rows => {
  const port = { calls: 0, versions: [], async listCurrent({ versionId } = {}) { port.calls += 1; port.versions.push(versionId); return rows; } };
  return port;
};

const counted = port => {
  const wrapper = { calls: 0, async listCurrent(args) { wrapper.calls += 1; return port.listCurrent(args); } };
  return wrapper;
};

const linksOf = householdId => ({ async linkFor(holdingId) { return holdingId === HOLDING ? { householdId, versionId: VERSION } : null; } });
const fssLinks = linksOf(HOUSEHOLD);

const claimRows = (fixture, kind) => [
  reviewedRow(fixture, kind, 'rpt_copay', 'copay_percent', { bp: fixture.copayBp }, `${fixture.marker}: co-payment of ${fixture.copayBp / 100}% applies to every claim.`),
  reviewedRow(fixture, kind, 'rpt_room', 'room_rent_limit', { amountMinor: fixture.roomPaise }, `${fixture.marker}: room rent is limited to Rs ${fixture.roomPaise / 100} per day.`),
  reviewedRow(fixture, kind, 'rpt_ped', 'waiting_ped', { days: fixture.pedDays }, `${fixture.marker}: pre-existing diseases wait ${fixture.pedDays} days.`),
];

const OWN_FACTS = [
  { id: 'fact-sum', factKey: 'sum_insured', value: { amountMinor: 50000000 } },
  { id: 'fact-start', factKey: 'start_date', value: { iso: '2020-04-01' } },
].map(fact => ({ scopeKey: '', alternatives: [], captureMethod: 'document', resolvesFactIds: [], tier: 'own_pdf', status: 'extracted_unverified', ...fact }));

function claimService(env, reviewedTerms, links) {
  const cashless = {
    holdingId: HOLDING, factKey: 'claim_cashless_here', scopeKey: 'claim', status: 'user_confirmed', createdAt: '2026-12-01T00:00:00.000Z',
    value: { text: JSON.stringify([{ ref: 'name:city general hospital', cashless: true, at: '2026-12-01T00:00:00.000Z' }]) },
  };
  const unused = { holdingId: HOLDING, factKey: 'claim_used_this_year', scopeKey: 'claim', status: 'user_confirmed', createdAt: '2026-12-01T00:00:00.000Z', value: { optionIds: ['no'] } };
  return createClaimInputsService({
    database: {
      async many() { return [{ id: HOLDING, household_id: HOUSEHOLD, policy_profile_id: null, kind: 'retail_health', kind_source: 'owner', claim_primary: null }]; },
      async one() { return { id: MEMBER }; },
    },
    households: { async listActiveRoles() { return [{ role: 'owner' }]; } },
    holdingRepository: { async currentMemory() { return OWN_FACTS; }, async ownFactSources() { return new Map(); }, async listConflicts() { return []; } },
    memoryFacts: { async listCurrent({ holdingId }) { return { facts: holdingId === HOLDING ? [cashless, unused] : [], truncated: false }; } },
    holdingMemberRepository: { async list() { return { members: [{ state: 'confirmed', memberId: MEMBER, insuredSince: null }] }; } },
    declarations: { async list() { return { declarations: [] }; } },
    hospitalRepository: { async byId() { return null; } },
    insurerOf: async () => null, reviewedTerms, fssLinks: links, env, clock: () => new Date('2026-12-07T10:00:00.000Z'),
  });
}

const claimOutput = (env, reviewedTerms, links = fssLinks) => claimService(env, reviewedTerms, links).scenarioFor({
  householdId: HOUSEHOLD, principal: { adultId: ADULT }, eventMemberId: MEMBER, hospital: { name: 'City General Hospital' }, asOf: '2026-12-07',
});

const CHAT_ENV = {
  MEMORY_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic', ANTHROPIC_API_KEY: 'test-key-not-real',
  ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15', ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
  CHAT_VERDICT_ENABLED: 'true', CHAT_ROUTER_ENABLED: 'true', CHAT_QUESTION_BANK_ENABLED: 'true',
};

const chatRows = (fixture, kind) => [
  reviewedRow(fixture, kind, 'rpt_0123456789abcdef01234567', 'waiting_specific', { days: fixture.waitDays, original: [{ amount: fixture.months, unit: 'month' }] },
    `${fixture.marker}: specific waiting period of ${fixture.months} months applies to the listed conditions.`),
];

const gatewayFor = env => createChatModelGateway({
  env, router: createModelRouter({ env }), providerCalls: null, budgetFor: createHouseholdDayBudget({ maxUsd: 1000 }),
  loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent: stubAgent({ answer: null, log: [] }),
});

const chatDatabase = {
  async many(sql) { return /FROM policy_clauses/.test(sql) || /'uploaded'/.test(sql) ? [] : /case_id = \?/.test(sql) ? [{ id: DOCUMENT }] : [{ id: HOLDING }]; },
  async one() { return { case_id: 'case-pack-match' }; },
};

const chatHoldingRepository = {
  async getHolding() { return { id: HOLDING, documentId: DOCUMENT }; },
  async confirmedNames() { return new Map(); },
  async currentMemory() { return []; },
  async ownFactSources() { return new Map(); },
  async listConflicts() { return []; },
  async linkedDocuments() { return []; },
  async holdingDocument({ documentId }) { return { id: documentId, documentKind: 'policy_schedule' }; },
  async readableDocuments({ documentIds }) { return new Set(documentIds); },
};

async function askChat(service) {
  const events = [];
  const run = await service.startTurn({ principal: { adultId: ADULT }, threadId: 'thread-pack-match', body: { message: QUESTION } });
  await run.run((event, data) => events.push([event, data]));
  assert.equal(events.find(([event]) => event === 'error'), undefined);
  return events.find(([event]) => event === 'answer')?.[1] ?? null;
}

function chatOutput(flags, reviewedTerms, referenceCache, links = fssLinks) {
  const env = { ...CHAT_ENV, ...flags };
  return askChat(createChatV1Service({
    chatRepository: {
      async getThread() { return { id: 'thread-pack-match', householdId: HOUSEHOLD, holdingId: HOLDING }; },
      async mayReadHoldingFacts() { return true; },
      async recentTurns() { return []; },
      async trace() { return { chunkIds: [] }; },
      async appendExchange() { return { assistantTurnId: 'turn-pack-match' }; },
      households: { async listMembers() { return []; } },
    },
    holdingMemberRepository: { async list() { return { members: [] }; } },
    holdingRepository: chatHoldingRepository, chunks: { async search() { return []; } }, clauses: { async searchClauses() { return []; } },
    database: chatDatabase, memory: { async ensureDocumentClauses() {}, async embedQuery() { return null; } },
    providerConsent: { async resolve() { return 'grant-pack-match'; }, async require() {} },
    gateway: gatewayFor(env), insurerWording: createInsurerWording({ fssHandoffs: links, referenceCache, holdingRepository: chatHoldingRepository }),
    reviewedTerms, fssLinks: links, loadKnownIdentifiers: async () => [], env, clock: () => new Date('2026-12-05T09:00:00.000Z'),
  }));
}

// base = the raw port (what the services saw before the pack match); matched = the pack-matched port over the same rows and the same cache.
async function compare(output, rows, cache) {
  const off = await output(OFF, rawPort(rows), cache);
  const unwrapped = rawPort(rows);
  const base = await output(ON, unwrapped, cache);
  const inner = rawPort(rows);
  const matched = await output(ON, createPackMatchedReviewedTerms({ reviewedTerms: inner, referenceCache: cache }), cache);
  const innerOff = rawPort(rows);
  const outerOff = counted(createPackMatchedReviewedTerms({ reviewedTerms: innerOff, referenceCache: cache }));
  const matchedOff = await output(OFF, outerOff, cache);
  return { off, base, matched, matchedOff, offCalls: outerOff.calls + innerOff.calls, askedByService: unwrapped.versions, askedByMatch: inner.versions };
}

const SERVICES = [
  { service: 'claim inputs', rowsFor: claimRows, output: (flags, port, cache, links) => claimOutput(flags, port, links) },
  { service: 'chat', rowsFor: chatRows, output: chatOutput },
];

for (const fixture of FIXTURES) {
  for (const kind of CASES) {
    for (const { service, rowsFor, output } of SERVICES) {
      test(`${service}: ${fixture.name}, ${kind}`, async () => {
        const { off, base, matched, matchedOff, offCalls, askedByService, askedByMatch } = await compare(output, rowsFor(fixture, kind), packRows(fixture, kind));
        assert.deepEqual(matchedOff, off);
        assert.equal(offCalls, 0);
        assert.deepEqual(askedByService, [VERSION]);
        assert.deepEqual(askedByMatch, kind === 'pages_missing' ? [] : [VERSION]);
        if (kind === 'match') {
          assert.deepEqual(matched, base);
          // Premise: the reviewed term really changes this answer, so equality above is not vacuous.
          assert.notDeepEqual(base, off);
          assert.match(JSON.stringify(matched), new RegExp(fixture.marker));
          return;
        }
        // Premise: without the match this row would have been served.
        assert.notDeepEqual(base, off);
        assert.deepEqual(matched, off);
        assert.doesNotMatch(JSON.stringify(matched), new RegExp(fixture.marker));
      });
    }
  }
}

for (const { service, rowsFor, output } of SERVICES) {
  test(`${service}: a link of another household is refused before the pack pages or the reviewed terms are read`, async () => {
    const fixture = FIXTURES[0];
    const ask = async householdId => {
      const cache = packRows(fixture, 'match');
      const pageReads = [];
      const counting = { async get(key) { if (key === packCacheKey('pages', VERSION)) pageReads.push(key); return cache.get(key); } };
      const inner = rawPort(rowsFor(fixture, 'match'));
      const outer = counted(createPackMatchedReviewedTerms({ reviewedTerms: inner, referenceCache: counting }));
      const answer = await output(ON, outer, counting, linksOf(householdId));
      return { answer: JSON.stringify(answer), pageReads: pageReads.length, termAsks: outer.calls, termReads: inner.calls };
    };
    // Control: the same harness with the household's own link does read both, so the zeros below are not vacuous.
    const own = await ask(HOUSEHOLD);
    assert.ok(own.pageReads > 0 && own.termReads > 0);
    const other = await ask('hh-another');
    assert.deepEqual([other.pageReads, other.termAsks, other.termReads], [0, 0, 0]);
    assert.doesNotMatch(other.answer, new RegExp(fixture.marker));
  });
}

const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);
const pagesEntry = (documents, { versionId = VERSION, ...state } = {}) => ({ fresh: true, ...state, body: { version: { versionId }, documents } });
const cacheOf = entry => ({ async get(key) { return key === packCacheKey('pages', VERSION) ? entry : null; } });

const UNPROVEN_PACKS = {
  'no pages row': null,
  'stale pages row': pagesEntry([{ sha256: SHA_A }], { fresh: false }),
  'freshness not stated': pagesEntry([{ sha256: SHA_A }], { fresh: undefined }),
  'pages of another version': pagesEntry([{ sha256: SHA_A }], { versionId: 'ver_other' }),
  'no body': { fresh: true },
  'documents not a list': pagesEntry({ sha256: SHA_A }),
  'no documents': pagesEntry([]),
  'no usable hash': pagesEntry([null, {}, { sha256: SHA_A.toUpperCase() }, { sha256: 'a'.repeat(63) }, { sha256: 42 }]),
};

for (const [label, entry] of Object.entries(UNPROVEN_PACKS)) {
  test(`empty list, inner port not read: ${label}`, async () => {
    const inner = rawPort([{ id: 'r', document_sha256: SHA_A }]);
    const port = createPackMatchedReviewedTerms({ reviewedTerms: inner, referenceCache: cacheOf(entry) });
    assert.deepEqual(await port.listCurrent({ versionId: VERSION }), []);
    assert.equal(inner.calls, 0);
    assert.equal(packDocumentShas(entry, VERSION), null);
  });
}

test('a row with a missing, malformed or unlisted hash is dropped; kept rows are the same objects in the same order, across two documents', async () => {
  const kept = [{ id: 'second-document', document_sha256: SHA_B }, { id: 'first-document', document_sha256: SHA_A }, { id: 'first-again', document_sha256: SHA_A }];
  const dropped = [
    { id: 'null', document_sha256: null }, { id: 'missing' }, { id: 'upper', document_sha256: SHA_A.toUpperCase() }, { id: 'short', document_sha256: 'a'.repeat(63) },
    { id: 'listed', document_sha256: [SHA_A] }, { id: 'unlisted', document_sha256: 'c'.repeat(64) },
  ];
  const inner = rawPort([dropped[0], kept[0], dropped[1], dropped[2], kept[1], dropped[3], dropped[4], kept[2], dropped[5]]);
  const port = createPackMatchedReviewedTerms({ reviewedTerms: inner, referenceCache: cacheOf(pagesEntry([{ sha256: SHA_A }, { sha256: SHA_B }])) });
  const rows = await port.listCurrent({ versionId: VERSION });
  assert.deepEqual(inner.versions, [VERSION]);
  assert.equal(rows.length, kept.length);
  rows.forEach((row, index) => assert.equal(row, kept[index]));
});

test('an error from either port passes through', async () => {
  const cacheDown = createPackMatchedReviewedTerms({ reviewedTerms: rawPort([]), referenceCache: { async get() { throw new Error('cache down'); } } });
  await assert.rejects(cacheDown.listCurrent({ versionId: VERSION }), /cache down/);
  const termsDown = createPackMatchedReviewedTerms({ reviewedTerms: { async listCurrent() { throw new Error('terms down'); } }, referenceCache: cacheOf(pagesEntry([{ sha256: SHA_A }])) });
  await assert.rejects(termsDown.listCurrent({ versionId: VERSION }), /terms down/);
});

test('both dependencies are required', () => {
  assert.throws(() => createPackMatchedReviewedTerms({ referenceCache: cacheOf(null) }), { name: 'TypeError', message: 'reviewedTerms is required.' });
  assert.throws(() => createPackMatchedReviewedTerms({ reviewedTerms: rawPort([]) }), { name: 'TypeError', message: 'referenceCache is required.' });
});

// Wiring, proved by behaviour on the built services: the repositories are stubbed at their prototypes, so no database is needed.
// The stub carries the brand isDatabaseInterface reads, because repository constructors refuse anything else.
const builtDatabase = reads => ({
  [Symbol.for('cover_saath.database_interface')]: true,
  async transaction(work) { return work(); },
  async query() { return { rows: [] }; },
  async run() { return { changes: 0 }; },
  ...reads,
});
function builtServices(t, { fixture, kind, rows }) {
  const env = { ...CHAT_ENV, ...ON, HOLDINGS_ENABLED: 'true' };
  const cache = packRows(fixture, kind);
  const stub = (repository, name, implementation) => t.mock.method(repository.prototype, name, implementation);
  stub(ReferenceCacheRepository, 'get', key => cache.get(key));
  const asked = [];
  stub(ReviewedTermsRepository, 'listCurrent', async ({ versionId } = {}) => { asked.push(versionId); return rows; });
  stub(FssHandoffRepository, 'linkFor', holdingId => fssLinks.linkFor(holdingId));
  return { env, stub, asked };
}

for (const kind of ['match', 'other_document']) {
  const fixture = FIXTURES[0];

  test(`wiring: the built claim inputs service reads through the pack match (${kind})`, async t => {
    const { env, stub, asked } = builtServices(t, { fixture, kind, rows: claimRows(fixture, kind) });
    stub(HouseholdRepository, 'listActiveRoles', async () => [{ role: 'owner' }]);
    stub(HoldingPipelineRepository, 'currentMemory', async () => OWN_FACTS);
    stub(HoldingPipelineRepository, 'ownFactSources', async () => new Map());
    stub(HoldingPipelineRepository, 'listConflicts', async () => []);
    stub(MemoryFactRepository, 'listCurrent', async () => ({ facts: [], truncated: false }));
    stub(HoldingMemberRepository, 'list', async () => ({ members: [] }));
    stub(DeclarationRepository, 'list', async () => ({ declarations: [] }));
    const database = builtDatabase({
      async many() { return [{ id: HOLDING, household_id: HOUSEHOLD, policy_profile_id: null, kind: 'retail_health', kind_source: 'owner', claim_primary: null }]; },
      async one() { return { id: MEMBER }; },
    });
    const out = await createBackendServices(database, { env }).claimInputs.scenarioFor({
      householdId: HOUSEHOLD, principal: { adultId: ADULT }, eventMemberId: MEMBER, hospital: {}, asOf: '2026-12-07',
    });
    assert.deepEqual(asked, [VERSION]);
    assert.equal(out.provenance[`${HOLDING}.copayPct`] === 'reviewed', kind === 'match', JSON.stringify(out.provenance));
  });

  test(`wiring: the built chat service reads through the pack match (${kind})`, async t => {
    const { env, stub, asked } = builtServices(t, { fixture, kind, rows: chatRows(fixture, kind) });
    stub(ChatRepository, 'getThread', async () => ({ id: 'thread-pack-match', householdId: HOUSEHOLD, holdingId: HOLDING }));
    stub(ChatRepository, 'mayReadHoldingFacts', async () => true);
    stub(ChatRepository, 'recentTurns', async () => []);
    stub(ChatRepository, 'trace', async () => ({ chunkIds: [] }));
    stub(ChatRepository, 'appendExchange', async () => ({ assistantTurnId: 'turn-pack-match' }));
    for (const [name, implementation] of Object.entries(chatHoldingRepository)) stub(HoldingPipelineRepository, name, implementation);
    stub(HouseholdRepository, 'listMembers', async () => []);
    stub(HoldingMemberRepository, 'list', async () => ({ members: [] }));
    stub(DeclarationRepository, 'list', async () => ({ declarations: [] }));
    stub(MemoryFactRepository, 'listCurrent', async () => ({ facts: [], truncated: false }));
    // The one row also answers the consent lookup, so the model path runs and reads the held reviewed term.
    const services = createBackendServices(builtDatabase({ ...chatDatabase, async one() { return { case_id: 'case-pack-match', id: 'grant-pack-match' }; } }), { env, modelGateway: gatewayFor(env) });
    const answer = await askChat(services.chatV1);
    assert.deepEqual(asked, [VERSION]);
    assert.equal(JSON.stringify(answer).includes(fixture.marker), kind === 'match', JSON.stringify(answer));
  });
}
