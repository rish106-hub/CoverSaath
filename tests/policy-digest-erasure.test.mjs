import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { seedWorld, insert, hex } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { HoldingPipelineRepository } from '../src/backend/repositories/holding-pipeline-repository.js';
import { PolicyDigestRepository } from '../src/backend/repositories/policy-digest-repository.js';
import { eraseMemoryForConsentGrant, eraseMemoryForDocuments, eraseMemoryForHousehold } from '../src/backend/repositories/memory-erasure.js';

// Policy digest erasure (migration 074, ADR 0040, spec section C): household erasure, document withdrawal, revocation of the chat grant and
// of a document grant, and holding delete each remove the digest and the chat threads that cited its lines, and never touch another household.
// Synthetic data only. Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const NOW = '2026-11-24T10:00:00.000Z';
const lineOf = key => `dl_${key.repeat(16).slice(0, 16)}`;

async function world(t) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const services = createBackendServices(db, { env: { HOLDINGS_ENABLED: 'true' } });
  const repo = new PolicyDigestRepository(db);
  const out = { ...fresh, services, repo };
  for (const key of ['a', 'b']) {
    const w = await seedWorld(handle.pool, key);
    w.chatGrant = `chat-grant-${key}`;
    await insert(handle.pool, 'consent_grants', { id: w.chatGrant, household_id: w.household, subject_adult_id: w.adult });
    w.holding = (await services.policyHoldings.create({ householdId: w.household, adultId: w.adult, documentId: w.document, kind: 'retail_health', policyId: w.policy })).id;
    w.line = lineOf(key === 'a' ? 'a' : 'b');
    await repo.upsertDigest({
      householdId: w.household, holdingId: w.holding, status: 'ready', digestMd: `# Digest ${key}\n- CANARY-${key}-digest ^${w.line}\n`,
      lineIndex: [{ id: w.line, statement: `CANARY-${key}-line` }], sourceFingerprint: hex('a'), fssVersionId: 'v-1', packSignature: hex('b'),
      ownDocumentIds: [w.document], ownConsentGrantIds: [w.consent], modelConsentGrantId: w.chatGrant, promptVersion: 'policy-digest-v1', modelId: 'model-x',
      sectionsBuilt: ['sum_insured'], lineIds: [w.line], buildStats: { calls: 1 }, now: NOW,
    });
    // A chat thread (not tied to the holding) whose answer cited the digest line.
    w.thread = `thread-${key}`;
    await insert(handle.pool, 'chat_threads', { id: w.thread, household_id: w.household, created_by_adult_id: w.adult });
    await insert(handle.pool, 'chat_turns', { id: `turn-${key}`, household_id: w.household, thread_id: w.thread, role: 'assistant', content_enc: `enc2.k1.CANARY-${key}-turn` });
    await insert(handle.pool, 'retrieval_traces', { id: `trace-${key}`, household_id: w.household, thread_id: w.thread, turn_id: `turn-${key}`, chunk_ids: [`digest:${w.line}`] });
    out[key] = w;
  }
  return out;
}

const count = (s, table, household) => s.db.one(`SELECT count(*)::int AS n FROM ${table} WHERE household_id = ?`, [household]).then(row => row.n);
const hits = async (s, needle) => {
  const found = {};
  for (const { tablename } of await s.db.many("SELECT tablename FROM pg_tables WHERE schemaname = 'public'")) {
    const n = Number((await s.db.one(`SELECT count(*) AS n FROM "${tablename}" t WHERE t::text LIKE ?`, [`%${needle}%`])).n);
    if (n > 0) found[tablename] = n;
  }
  return found;
};

async function assertAErased(s) {
  assert.equal(await count(s, 'policy_digests', s.a.household), 0, 'digest of A is gone');
  assert.equal(await count(s, 'chat_threads', s.a.household), 0, 'thread citing the digest is gone');
  assert.deepEqual(await hits(s, s.a.line), {}, 'the line id appears in no table');
  assert.deepEqual(await hits(s, 'CANARY-a-turn'), {}, 'no turn canary of A in any table');
  assert.equal(await count(s, 'policy_digests', s.b.household), 1, 'digest of B survives');
  assert.equal(await count(s, 'chat_threads', s.b.household), 1, 'thread of B survives');
  assert.ok((await s.repo.getDigest({ householdId: s.b.household, holdingId: s.b.holding })).digestMd.includes('CANARY-b-digest'));
}

test('household erasure removes the digest and its citing threads, not another household', opts, async t => {
  const s = await world(t);
  const counts = await eraseMemoryForHousehold(s.db, { householdId: s.a.household });
  assert.equal(counts.digests, 1);
  await assertAErased(s);
});

test('document withdrawal removes the digest of that document and its citing threads', opts, async t => {
  const s = await world(t);
  const counts = await eraseMemoryForDocuments(s.db, { householdId: s.a.household, documentIds: [s.a.document] });
  assert.equal(counts.digests, 1);
  await assertAErased(s);
});

test('document withdrawal reaches a digest that lists the document without owning the holding', opts, async t => {
  const s = await world(t);
  // A second holding of household A whose digest names A's document as an own document.
  const doc2 = 'document-a2';
  await insert(s.handle.pool, 'document_uploads', { id: doc2, household_id: s.a.household, case_id: s.a.case, uploaded_by_adult_id: s.a.adult, consent_grant_id: s.a.consent });
  const other = (await s.services.policyHoldings.create({ householdId: s.a.household, adultId: s.a.adult, documentId: doc2, kind: 'retail_health', policyId: s.a.policy })).id;
  await s.repo.upsertDigest({
    householdId: s.a.household, holdingId: other, status: 'ready', digestMd: '# other\n', lineIndex: [], sourceFingerprint: hex('c'), fssVersionId: 'v-1', packSignature: hex('d'),
    ownDocumentIds: [s.a.document, doc2], ownConsentGrantIds: [s.a.consent], modelConsentGrantId: null, promptVersion: 'policy-digest-v1', modelId: 'model-x',
    sectionsBuilt: [], lineIds: [], buildStats: {}, now: NOW,
  });
  await eraseMemoryForDocuments(s.db, { householdId: s.a.household, documentIds: [s.a.document] });
  assert.equal(await count(s, 'policy_digests', s.a.household), 0, 'both digests naming the document are gone');
});

test('revoking the chat grant removes the digest built under it and its citing threads', opts, async t => {
  const s = await world(t);
  const counts = await eraseMemoryForConsentGrant(s.db, { householdId: s.a.household, consentGrantId: s.a.chatGrant });
  assert.equal(counts.digests, 1);
  await assertAErased(s);
});

test('revoking a document grant removes the digest that read its document and its citing threads', opts, async t => {
  const s = await world(t);
  const counts = await eraseMemoryForConsentGrant(s.db, { householdId: s.a.household, consentGrantId: s.a.consent });
  assert.equal(counts.digests, 1);
  await assertAErased(s);
});

test('a grant of another household never touches this household digest', opts, async t => {
  const s = await world(t);
  await eraseMemoryForConsentGrant(s.db, { householdId: s.b.household, consentGrantId: s.a.chatGrant });
  assert.equal(await count(s, 'policy_digests', s.a.household), 1);
  assert.equal(await count(s, 'chat_threads', s.a.household), 1);
});

test('holding delete removes the digest and its citing threads in the same transaction', opts, async t => {
  const s = await world(t);
  await s.services.policyHoldings.delete({ householdId: s.a.household, adultId: s.a.adult, holdingId: s.a.holding });
  await assertAErased(s);
});

// A later rebuild may list fewer lines, documents and grants (or fail outright); the row keeps the union, so erasure still finds it.
async function rebuildWithOtherIds(s) {
  const base = {
    householdId: s.a.household, holdingId: s.a.holding, sourceFingerprint: hex('c'), fssVersionId: 'v-2', packSignature: hex('d'), modelConsentGrantId: s.a.chatGrant,
    promptVersion: 'policy-digest-v1', modelId: 'model-x', sectionsBuilt: [], buildStats: {}, now: NOW,
  };
  await s.repo.upsertDigest({ ...base, status: 'failed', ownDocumentIds: [], ownConsentGrantIds: [], lineIds: [] });
  await s.repo.upsertDigest({ ...base, status: 'ready', digestMd: '# again\n', lineIndex: [], ownDocumentIds: ['document-other'], ownConsentGrantIds: ['grant-other'], lineIds: [lineOf('z')] });
}

test('after a failed rebuild and a rebuild with other ids, document withdrawal still erases the thread that cited the first line', opts, async t => {
  const s = await world(t);
  await rebuildWithOtherIds(s);
  await eraseMemoryForDocuments(s.db, { householdId: s.a.household, documentIds: [s.a.document] });
  await assertAErased(s);
});

test('after a failed rebuild and a rebuild with other ids, document-grant revocation still erases the thread that cited the first line', opts, async t => {
  const s = await world(t);
  await rebuildWithOtherIds(s);
  await eraseMemoryForConsentGrant(s.db, { householdId: s.a.household, consentGrantId: s.a.consent });
  await assertAErased(s);
});

test('absorbing a standalone holding into a policy erases its digest and the thread that cited it', opts, async t => {
  const s = await world(t);
  const doc2 = 'document-a-wording';
  await insert(s.handle.pool, 'document_uploads', { id: doc2, household_id: s.a.household, case_id: s.a.case, uploaded_by_adult_id: s.a.adult, consent_grant_id: s.a.consent });
  const standalone = (await s.services.policyHoldings.create({ householdId: s.a.household, adultId: s.a.adult, documentId: doc2, kind: 'retail_health', policyId: s.a.policy })).id;
  const line = lineOf('s');
  await s.repo.upsertDigest({
    householdId: s.a.household, holdingId: standalone, status: 'ready', digestMd: '# standalone\n', lineIndex: [], sourceFingerprint: hex('e'), fssVersionId: 'v-1', packSignature: hex('f'),
    ownDocumentIds: [doc2], ownConsentGrantIds: [s.a.consent], modelConsentGrantId: null, promptVersion: 'policy-digest-v1', modelId: 'model-x', sectionsBuilt: [], lineIds: [line], buildStats: {}, now: NOW,
  });
  await insert(s.handle.pool, 'chat_threads', { id: 'thread-standalone', household_id: s.a.household, created_by_adult_id: s.a.adult });
  await insert(s.handle.pool, 'chat_turns', { id: 'turn-standalone', household_id: s.a.household, thread_id: 'thread-standalone', role: 'assistant', content_enc: 'enc2.k1.CANARY-a-standalone-turn' });
  await insert(s.handle.pool, 'retrieval_traces', { id: 'trace-standalone', household_id: s.a.household, thread_id: 'thread-standalone', turn_id: 'turn-standalone', chunk_ids: [`digest:${line}`] });
  const pipeline = new HoldingPipelineRepository(s.db);
  const linked = await pipeline.linkDocument({ householdId: s.a.household, holdingId: s.a.holding, documentId: doc2, kind: 'wording' });
  assert.equal(linked.linked, true);
  assert.equal(await count(s, 'policy_holdings', s.a.household), 1, 'the standalone holding was absorbed');
  assert.equal((await s.repo.getDigest({ householdId: s.a.household, holdingId: standalone })), null);
  assert.deepEqual(await hits(s, line), {}, 'the line id appears in no table');
  assert.deepEqual(await hits(s, 'CANARY-a-standalone-turn'), {});
  assert.equal(await count(s, 'policy_digests', s.a.household), 1, 'the policy holding digest is untouched');
  assert.equal(await count(s, 'chat_threads', s.b.household), 1);
});
