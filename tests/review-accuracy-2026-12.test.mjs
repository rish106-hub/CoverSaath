// Regression rows for the December 2026 review of chat accuracy and erasure. Each row pins one verified defect: a cost split shown without
// the room figures, a declaration surviving erasure of what it rests on, a confirmed reading tied to the wrong document, a claim promise
// slipping past the guard, a member name column not read, and a co-payment "No." missed. No database, no network; synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatV1Service } from '../src/backend/services/chat-v1-service.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { HoldingPipelineRepository } from '../src/backend/repositories/holding-pipeline-repository.js';
import { eraseMemoryForDocuments } from '../src/backend/repositories/memory-erasure.js';
import { planProcedure } from '../src/features/insurance-rules/procedure-planning.js';
import { OUTCOME_PROMISE_PHRASES, firstMatch } from '../src/features/chat-answer-guard/banned-phrases.js';
import { extractInsuredMembers } from '../src/features/policy-members/index.js';

const rupees = amount => ({ amountMinor: amount * 100, currency: 'INR' });

test('procedure plan: no cost split while the room rent per day or the stay length is missing', () => {
  const facts = { room_rent_limit: { id: 'f-room', value: rupees(5_000) } };
  const planFor = room => planProcedure({ facts, procedure: { estimatedCostMinor: 30_000_000, ...room } });
  assert.equal(planFor({}).summary, null, 'room rent per day missing');
  assert.equal(planFor({ roomRentPerDayMinor: 800_000 }).summary, null, 'stay length missing for a room above the limit');
  assert.notEqual(planFor({ roomRentPerDayMinor: 800_000, stayDays: 3 }).summary, null);
  assert.notEqual(planFor({ roomRentPerDayMinor: 400_000 }).summary, null, 'a room within the limit needs no stay length');
});

test('document erasure removes the declarations that rest on an erased reading, and the declarations resting on those', async () => {
  const declarations = [
    { id: 'decl-confirm', household_id: 'hh-1', resolves_fact_ids: ['read-1'] },
    { id: 'decl-choice', household_id: 'hh-1', resolves_fact_ids: ['decl-confirm', 'other'] },
    { id: 'decl-unrelated', household_id: 'hh-1', resolves_fact_ids: ['other'] },
  ];
  const runs = [];
  const db = {
    async many(sql, params) {
      if (/resolves_fact_ids &&/.test(sql)) return declarations.filter(row => row.resolves_fact_ids.some(id => params[0].includes(id)));
      return /SELECT id, household_id FROM household_memory_facts WHERE source_document_id/.test(sql) ? [{ id: 'read-1', household_id: 'hh-1' }] : [];
    },
    async run(sql, params) { runs.push({ sql, params }); return { changes: 0 }; },
  };
  await eraseMemoryForDocuments(db, { householdId: 'hh-1', documentIds: ['doc-linked'] });
  const deletedById = runs.filter(run => /^DELETE FROM household_memory_facts WHERE id = ANY/.test(run.sql)).flatMap(run => run.params[0]);
  assert.deepEqual(deletedById.sort(), ['decl-choice', 'decl-confirm']);
  const threads = runs.find(run => /DELETE FROM chat_threads/.test(run.sql));
  assert.ok(threads.params[2].includes('decl-choice'), 'chat answers resting on an erased declaration go too');
});

test('confirming a reading keeps it tied to the document it was read from, not the holding document', async () => {
  const row = {
    id: 'read-1', fact_key: 'sum_insured', scope_key: '', fact_class: 'personal_value', source_tier: 'own_pdf', status: 'extracted_unverified',
    value_enc: 'sealed', consent_grant_id: 'grant-linked', source_document_id: 'doc-linked', resolves_fact_ids: [],
  };
  const inserts = [];
  const database = {
    async transaction(work) { return work(); },
    async many() { return [row]; },
    async run(sql, params) { if (/^INSERT INTO/.test(sql)) inserts.push(Object.fromEntries(/\(([^)]*)\)/.exec(sql)[1].split(', ').map((column, index) => [column, params[index]]))); return { changes: 1 }; },
  };
  const columnCrypto = { seal: (_table, _column, _id, text) => text, open: () => JSON.stringify({ value: rupees(500_000), alternatives: [] }) };
  const repository = new HoldingPipelineRepository(database, { columnCrypto });
  await repository.confirmReading({ holding: { id: 'hold-1', householdId: 'hh-1', documentId: 'doc-own', policyId: 'pol-1' }, factId: 'read-1', adultId: 'adult-1' });
  assert.equal(inserts[0].source_document_id, 'doc-linked');
});

test('answer guard: a claim sentence that continues after a semicolon is still a promise', () => {
  const rule = text => firstMatch(OUTCOME_PROMISE_PHRASES, text);
  assert.equal(rule('Your claim will be processed; full payment follows.'), 'claim_will_be');
  assert.equal(rule('Your claim will be processed within 15 days; approval is assured.'), 'claim_will_be');
  assert.equal(rule('Your claim will be processed within 15 days.'), null);
  assert.equal(rule('Your claim will be processed within 15 days\nKeep the bills.'), null);
});

test('policy schedule: a "Member\'s Name" column is read as the member names', () => {
  const rows = [['Member\'s Name', 'Relationship'], ['Asha Rao', 'Self'], ['Vikram Rao', 'Spouse']];
  const text = `<table>${rows.map(cells => `<tr>${cells.map(cell => `<td>${cell}</td>`).join('')}</tr>`).join('')}</table>`;
  const { members } = extractInsuredMembers([{ pageNumber: 1, blocks: [{ tag: 'table', text }] }]);
  assert.deepEqual(members.map(member => member.printedName).sort(), ['Asha Rao', 'Vikram Rao']);
});

// A real chat v1 service and insurer wording over a synthetic pack. The first-pass searches never return the co-payment line, so the pool the
// voluntary co-payment rule reads is non-empty yet silent about co-payment: the case where the wording was not fetched before.
async function askCopay({ voluntaryLine, ownCopayBp }) {
  const env = {
    MEMORY_ENABLED: 'true', CHAT_MODEL_ENABLED: 'false', CHAT_VERDICT_ENABLED: 'true', CHAT_CLAUSE_VERDICT_ENABLED: 'true',
    CHAT_LIMIT_DEPENDS_ENABLED: 'true', REVIEWED_TERMS_ENABLED: 'true',
  };
  const pages = ['Our claims team applies these conditions to every claim.', voluntaryLine];
  const pack = {
    packVersion: 'f'.repeat(64), product: { productId: 'prod_review' }, version: { versionId: 'ver_review' },
    documents: [{ documentId: 'doc_review', sha256: 'd'.repeat(64), pages: pages.map((_, index) => ({ pageNumber: index + 1, pageSha256: 'a'.repeat(64) })) }],
    chunks: pages.map((text, index) => ({ id: `doc_review:p${index + 1}:c0`, documentId: 'doc_review', pageNumber: index + 1, text })),
  };
  const holdingRepository = {
    async getHolding() { return { id: 'hold-review', documentId: 'doc-own-review' }; },
    async confirmedNames() { return new Map(); },
    async currentMemory() {
      return [{ id: 'fact-copay', factKey: 'copay_percent', tier: 'own_pdf', scopeKey: '', status: 'extracted_unverified', value: { bp: ownCopayBp }, alternatives: [] }];
    },
    async ownFactSources() { return new Map(); },
    async listConflicts() { return []; },
    async linkedDocuments() { return []; },
    async readableDocuments({ documentIds }) { return new Set(documentIds); },
  };
  const wording = createInsurerWording({
    fssHandoffs: { async linkFor() { return { householdId: 'hh-review', versionId: 'ver_review' }; } },
    referenceCache: { async get(key) { return key === packCacheKey('pages', 'ver_review') ? { body: pack, signature: signatureFor(pack) } : null; } },
    holdingRepository,
  });
  const fallbackSearches = [];
  const firstPassLines = [];
  const insurerWording = {
    ...wording,
    async linesFor(args) {
      const lines = await wording.linesFor(args);
      if (args.limit === 10 && args.rawQuestion) { fallbackSearches.push(args.question); return lines; }
      // The first pass shows the other line in place of the co-payment one.
      const kept = lines.map(item => (item.line === voluntaryLine ? { ...item, line: pages[0], page: 1 } : item));
      firstPassLines.push(...kept);
      return kept;
    },
  };
  const service = createChatV1Service({
    chatRepository: {
      async getThread() { return { id: 'thread-review', householdId: 'hh-review', holdingId: 'hold-review' }; },
      async mayReadHoldingFacts() { return true; },
      async recentTurns() { return []; },
      async trace() { return { chunkIds: [] }; },
      async appendExchange() { return { assistantTurnId: 'turn-review' }; },
    },
    holdingRepository, chunks: { async search() { return []; } }, clauses: { async searchClauses() { return []; } },
    database: {
      async many(sql) { return /FROM policy_clauses|'uploaded'/.test(sql) ? [] : /case_id = \?/.test(sql) ? [{ id: 'doc-own-review' }] : [{ id: 'hold-review' }]; },
      async one() { return { case_id: 'case-review' }; },
    },
    memory: { async ensureDocumentClauses() {}, async embedQuery() { return null; } },
    providerConsent: { async resolve() { return 'grant-review'; }, async require() {} },
    gateway: null, insurerWording, loadKnownIdentifiers: async () => [], env, clock: () => new Date('2026-12-03T10:00:00.000Z'),
  });
  const events = [];
  const run = await service.startTurn({ principal: { adultId: 'adult-review' }, threadId: 'thread-review', body: { message: 'Will a co-payment apply to us?' } });
  await run.run((event, data) => events.push([event, data]));
  return { answer: events.find(([event]) => event === 'answer')?.[1]?.answer ?? '', fallbackSearches, firstPassLines };
}

test('co-payment: the wording is searched for a voluntary clause even when other lines were already found', async () => {
  const voluntaryLine = 'If opted voluntarily by You, You shall bear 10% co-payment on each claim.';
  const none = await askCopay({ voluntaryLine, ownCopayBp: 0 });
  assert.ok(none.firstPassLines.length > 0, 'the pool the rule reads already holds a line');
  assert.equal(none.fallbackSearches.length, 1);
  assert.match(none.answer, /^No\./);
  const applies = await askCopay({ voluntaryLine, ownCopayBp: 1000 });
  assert.doesNotMatch(applies.answer, /^No\./, 'a schedule that shows a co-payment never reads as No');
});
