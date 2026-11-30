// Source view resolver (T3.5, ADR 0044 D7): which chat sources may point the app at one of the caller's own PDFs. Uses in-memory
// stand-ins for the OCR, consent, document and holding repositories, so every denial path is exercised without a server or a
// provider. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createSourceViewResolver } from '../src/backend/services/source-view.js';
import { guardTurnAnswer } from '../src/backend/services/chat-answer-card.js';

const HOUSEHOLD = 'hh-own';
const NOW = Date.parse('2026-12-01T00:00:00.000Z');
const WORDING_QUOTE = 'Pre-existing diseases are covered after thirty six months of continuous coverage';

const page = (number, text) => ({ page: number, status: 'stored', blocks: [{ blockIndex: 0, text }] });

function world({ grantLive = true, linked = [{ documentId: 'doc-wording', kind: 'wording' }], pdfs = {} } = {}) {
  const calls = { linkedDocuments: [], pageReads: 0, grantChecks: 0 };
  const records = {
    'doc-schedule': { id: 'doc-schedule', householdId: HOUSEHOLD, lifecycleState: 'active', mimeType: 'application/pdf', logicalDocumentId: null, version: 1 },
    'doc-wording': { id: 'doc-wording', householdId: HOUSEHOLD, lifecycleState: 'active', mimeType: 'application/pdf', logicalDocumentId: null, version: 1 },
    'doc-foreign': { id: 'doc-foreign', householdId: 'hh-other', lifecycleState: 'active', mimeType: 'application/pdf', logicalDocumentId: null, version: 1 },
  };
  const pages = {
    'doc-schedule': [page(1, 'Schedule of benefits for the synthetic family floater'), page(2, 'Sum insured 500000')],
    'doc-wording': [page(1, 'Definitions and general terms'), page(2, 'Waiting periods'), page(3, `Clause 4.1. ${WORDING_QUOTE}.`)],
    'doc-foreign': [page(1, 'Another household schedule')],
    ...pdfs,
  };
  const ocr = {
    async getLatestJobForDocument() { return { status: 'succeeded', authorization: { consentGrantId: 'grant-1' } }; },
    async getJobsHoldingPages() { return [{ provider: 'sarvam', authorization: { consentGrantId: 'grant-1', requestedByAdultId: 'adult-1' } }]; },
    async getReadyDocument() { calls.grantChecks += 1; return grantLive ? { ready: true } : null; },
    async getDocumentBlockPages({ documentId }) { calls.pageReads += 1; return { documentId, complete: true, pages: pages[documentId] }; },
  };
  const consents = { async get() { return { revoked_at: grantLive ? null : '2026-11-30T00:00:00.000Z' }; } };
  const documents = {
    async getDocument(id) { return records[id] ?? null; },
    async latestActiveVersions() { return new Map(); },
  };
  const holdingPipelineRepository = { async linkedDocuments(args) { calls.linkedDocuments.push(args); return linked; } };
  return { calls, resolver: createSourceViewResolver({ ocr, consents, documents, holdingPipelineRepository, clock: () => NOW }) };
}

test('own PDF, the caller\'s own and readable now, gets a view', async () => {
  const { resolver } = world();
  assert.deepEqual(await resolver.ownDocument({ householdId: HOUSEHOLD, documentId: 'doc-schedule', page: 2 }), { documentId: 'doc-schedule', page: 2 });
  assert.equal(await resolver.ownDocument({ householdId: HOUSEHOLD, documentId: 'doc-schedule', page: 9 }), null, 'a page the document does not have');
  assert.equal(await resolver.ownDocument({ householdId: HOUSEHOLD, documentId: 'doc-schedule', page: null }), null);
});

test('insurer quote found in the linked wording on another page than the cited one gets that document and page', async () => {
  const { resolver, calls } = world();
  const view = await resolver.insurerQuote({ householdId: HOUSEHOLD, holdingIds: ['holding-1'], quote: `${WORDING_QUOTE.toUpperCase()}...`, page: 1 });
  assert.deepEqual(view, { documentId: 'doc-wording', page: 3 });
  assert.deepEqual(calls.linkedDocuments, [{ householdId: HOUSEHOLD, holdingId: 'holding-1' }]);
});

test('no linked wording gives a null view and the card is still released as a quote card', async () => {
  const { resolver } = world({ linked: [{ documentId: 'doc-schedule', kind: 'other' }] });
  const view = await resolver.insurerQuote({ householdId: HOUSEHOLD, holdingIds: ['holding-1'], quote: WORDING_QUOTE, page: 3 });
  assert.equal(view, null);
  const guarded = guardTurnAnswer({
    status: 'evidence_found', text: 'Pre-existing diseases are covered after 36 months.',
    wording: [{ documentId: 'insurer:v1', page: 3, ref: 'chunk-1', text: WORDING_QUOTE, tier: 'ida_wording', view }], facts: [],
  });
  assert.equal(guarded.released, true);
  assert.ok(guarded.card.sources.length > 0);
  assert.ok(guarded.card.sources.every(source => source.view === null));
});

test('a quote that is not in the linked wording gives null', async () => {
  const { resolver } = world();
  assert.equal(await resolver.insurerQuote({ householdId: HOUSEHOLD, holdingIds: ['holding-1'], quote: 'Cosmetic surgery is never covered under any plan', page: 1 }), null);
  assert.equal(await resolver.insurerQuote({ householdId: HOUSEHOLD, holdingIds: ['holding-1'], quote: 'covered', page: 3 }), null, 'a quote too short to be specific');
});

test('a revoked reading grant gives a null view without throwing or naming the document', async () => {
  const { resolver } = world({ grantLive: false });
  assert.equal(await resolver.ownDocument({ householdId: HOUSEHOLD, documentId: 'doc-schedule', page: 1 }), null);
  assert.equal(await resolver.insurerQuote({ householdId: HOUSEHOLD, holdingIds: ['holding-1'], quote: WORDING_QUOTE, page: 3 }), null);
});

test('another household\'s document id cannot be produced', async () => {
  const { resolver, calls } = world({ linked: [{ documentId: 'doc-foreign', kind: 'wording' }], pdfs: { 'doc-foreign': [page(1, WORDING_QUOTE)] } });
  assert.equal(await resolver.ownDocument({ householdId: HOUSEHOLD, documentId: 'doc-foreign', page: 1 }), null);
  assert.equal(await resolver.insurerQuote({ householdId: HOUSEHOLD, holdingIds: ['holding-1'], quote: WORDING_QUOTE, page: 1 }), null);
  // Candidates come only from the caller's holding, scoped by the caller's household.
  assert.ok(calls.linkedDocuments.every(args => args.householdId === HOUSEHOLD));
});

test('a view holds exactly documentId and page, never an FSS or pack id', async () => {
  const { resolver } = world();
  const view = await resolver.insurerQuote({ householdId: HOUSEHOLD, holdingIds: ['holding-1'], quote: WORDING_QUOTE, page: 3 });
  assert.deepEqual(Object.keys(view).sort(), ['documentId', 'page']);
  assert.equal(view.documentId, 'doc-wording');
  const own = await resolver.ownDocument({ householdId: HOUSEHOLD, documentId: 'doc-schedule', page: 1 });
  assert.deepEqual(Object.keys(own).sort(), ['documentId', 'page']);
  // An insurer-tier pack id given as a document id resolves to nothing.
  assert.equal(await resolver.ownDocument({ householdId: HOUSEHOLD, documentId: 'insurer:version-1', page: 1 }), null);
});

test('a lookup failure leaves a null view instead of throwing', async () => {
  const resolver = createSourceViewResolver({
    ocr: {}, consents: {}, documents: { async getDocument() { throw new Error('database down'); } },
    holdingPipelineRepository: { async linkedDocuments() { throw new Error('database down'); } },
  });
  assert.equal(await resolver.ownDocument({ householdId: HOUSEHOLD, documentId: 'doc-schedule', page: 1 }), null);
  assert.equal(await resolver.insurerQuote({ householdId: HOUSEHOLD, holdingIds: ['holding-1'], quote: WORDING_QUOTE, page: 1 }), null);
});

test('S8: within one turn three sources on the same document read its pages and grant once; a new turn reads again', async () => {
  const { resolver, calls } = world();
  const turn = resolver.forTurn();
  assert.deepEqual(await turn.ownDocument({ householdId: HOUSEHOLD, documentId: 'doc-schedule', page: 1 }), { documentId: 'doc-schedule', page: 1 });
  assert.deepEqual(await turn.ownDocument({ householdId: HOUSEHOLD, documentId: 'doc-schedule', page: 2 }), { documentId: 'doc-schedule', page: 2 });
  assert.equal(await turn.ownDocument({ householdId: HOUSEHOLD, documentId: 'doc-schedule', page: 9 }), null);
  assert.equal(calls.pageReads, 1);
  assert.equal(calls.grantChecks, 1);
  // The memo is the turn's own: the next turn re-checks the grant, so a revocation is never remembered across turns.
  await resolver.forTurn().ownDocument({ householdId: HOUSEHOLD, documentId: 'doc-schedule', page: 1 });
  assert.equal(calls.pageReads, 2);
});

test('S8: the insurer quote search shares the turn memo and the plain resolver still reads fresh each call', async () => {
  const { resolver, calls } = world();
  const turn = resolver.forTurn();
  await turn.insurerQuote({ householdId: HOUSEHOLD, holdingIds: ['holding-1'], quote: WORDING_QUOTE, page: 3 });
  await turn.insurerQuote({ householdId: HOUSEHOLD, holdingIds: ['holding-1'], quote: WORDING_QUOTE, page: 3 });
  assert.equal(calls.pageReads, 1);
  await resolver.ownDocument({ householdId: HOUSEHOLD, documentId: 'doc-wording', page: 1 });
  await resolver.ownDocument({ householdId: HOUSEHOLD, documentId: 'doc-wording', page: 1 });
  assert.equal(calls.pageReads, 3);
});
