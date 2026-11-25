import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { seedWorld, hex } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { PolicyDigestRepository } from '../src/backend/repositories/policy-digest-repository.js';

// Policy digest store (migration 074, ADR 0040): sealed columns, household scope, replace-in-place, failed rows without text, scope trigger.
// Synthetic data only. Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const MARKER = 'SYNTH-DIGEST-MARKER-7731';
const NOW = '2026-11-24T10:00:00.000Z';

async function world(t) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  const b = await seedWorld(handle.pool, 'b');
  const services = createBackendServices(db, { env: { HOLDINGS_ENABLED: 'true' } });
  const holdingOf = async w => (await services.policyHoldings.create({ householdId: w.household, adultId: w.adult, documentId: w.document, kind: 'retail_health', policyId: w.policy })).id;
  return { ...fresh, a, b, holdingA: await holdingOf(a), holdingB: await holdingOf(b), repo: new PolicyDigestRepository(db) };
}

const input = (s, overrides = {}) => ({
  householdId: s.a.household, holdingId: s.holdingA, status: 'ready', digestMd: `# Digest\n- ${MARKER} (own_pdf) ^dl_0123456789abcdef\n`,
  lineIndex: [{ id: 'dl_0123456789abcdef', section: 'sum_insured', statement: MARKER, status: 'extracted_unverified' }],
  sourceFingerprint: hex('a'), fssVersionId: 'v-1', packSignature: hex('b'), ownDocumentIds: [s.a.document], ownConsentGrantIds: [s.a.consent],
  modelConsentGrantId: s.a.consent, promptVersion: 'policy-digest-v1', modelId: 'model-x', sectionsBuilt: ['sum_insured'], lineIds: ['dl_0123456789abcdef'],
  buildStats: { calls: 2, tokens: 900, dropped: { quote: 1 } }, now: NOW, ...overrides,
});
const rawRows = s => s.db.many('SELECT * FROM policy_digests ORDER BY id');

test('sealed columns hold only enc2 envelopes and no plain marker text', opts, async t => {
  const s = await world(t);
  await s.repo.upsertDigest(input(s));
  const [row] = await rawRows(s);
  assert.match(row.digest_md_enc, /^enc2\./);
  assert.match(row.line_index_enc, /^enc2\./);
  assert.equal(JSON.stringify(row).includes(MARKER), false, 'marker text must not appear in any raw column');
  const read = await s.repo.getDigest({ householdId: s.a.household, holdingId: s.holdingA });
  assert.ok(read.digestMd.includes(MARKER));
  assert.equal(read.lineIndex[0].id, 'dl_0123456789abcdef');
  assert.deepEqual(read.buildStats, { calls: 2, tokens: 900, dropped: { quote: 1 } });
  assert.deepEqual(await s.repo.getFingerprint({ householdId: s.a.household, holdingId: s.holdingA }), { sourceFingerprint: hex('a'), fssVersionId: 'v-1', status: 'ready' });
});

test('AAD swap: a sealed value copied into another row fails to open', opts, async t => {
  const s = await world(t);
  await s.repo.upsertDigest(input(s));
  await s.repo.upsertDigest(input(s, { householdId: s.b.household, holdingId: s.holdingB, ownDocumentIds: [s.b.document], ownConsentGrantIds: [s.b.consent], modelConsentGrantId: s.b.consent }));
  const rowA = await s.db.one('SELECT digest_md_enc FROM policy_digests WHERE holding_id = ?', [s.holdingA]);
  await s.db.run('UPDATE policy_digests SET digest_md_enc = ? WHERE holding_id = ?', [rowA.digest_md_enc, s.holdingB]);
  await assert.rejects(s.repo.getDigest({ householdId: s.b.household, holdingId: s.holdingB }));
  assert.ok((await s.repo.getDigest({ householdId: s.a.household, holdingId: s.holdingA })).digestMd.includes(MARKER), 'row A still opens');
});

test('another household gets null', opts, async t => {
  const s = await world(t);
  await s.repo.upsertDigest(input(s));
  assert.equal(await s.repo.getDigest({ householdId: s.b.household, holdingId: s.holdingA }), null);
  assert.equal(await s.repo.getFingerprint({ householdId: s.b.household, holdingId: s.holdingA }), null);
  assert.equal(await s.repo.deleteForHolding({ householdId: s.b.household, holdingId: s.holdingA }), 0);
  assert.equal((await rawRows(s)).length, 1);
});

test('upserting the same holding twice keeps one row and the second content wins', opts, async t => {
  const s = await world(t);
  const first = await s.repo.upsertDigest(input(s));
  const second = await s.repo.upsertDigest(input(s, { digestMd: '# Second\n', lineIndex: [], sourceFingerprint: hex('c'), fssVersionId: 'v-2', status: 'partial' }));
  assert.equal(first.id, second.id);
  assert.equal((await rawRows(s)).length, 1);
  const read = await s.repo.getDigest({ householdId: s.a.household, holdingId: s.holdingA });
  assert.deepEqual([read.digestMd, read.lineIndex, read.sourceFingerprint, read.fssVersionId, read.status], ['# Second\n', [], hex('c'), 'v-2', 'partial']);
  assert.equal(await s.repo.deleteForHolding({ householdId: s.a.household, holdingId: s.holdingA }), 1);
  assert.equal((await rawRows(s)).length, 0);
});

test('a failed row stores no text, and the CHECK refuses failed with text or ready without', opts, async t => {
  const s = await world(t);
  await s.repo.upsertDigest(input(s, { status: 'failed' }));
  const [row] = await rawRows(s);
  assert.equal(row.digest_md_enc, null);
  assert.equal(row.line_index_enc, null);
  const read = await s.repo.getDigest({ householdId: s.a.household, holdingId: s.holdingA });
  assert.deepEqual([read.status, read.digestMd, read.lineIndex], ['failed', null, null]);
  const raw = (status, md) => s.handle.pool.query(`INSERT INTO policy_digests (id, household_id, holding_id, status, digest_md_enc, line_index_enc, source_fingerprint, fss_version_id, pack_signature,
      own_document_ids, own_consent_grant_ids, prompt_version, model_id, sections_built, built_at, updated_at)
    VALUES ('pd-raw', $1, $2, $3, $4, $4, $5, 'v-1', $5, '{}', '{}', 'policy-digest-v1', 'model-x', '{}', 'now', 'now')`, [s.b.household, s.holdingB, status, md, hex('a')]);
  await assert.rejects(raw('failed', 'enc2.k1.AAAA.BBBB.CCCC'), error => error.code === '23514');
  await assert.rejects(raw('ready', null), error => error.code === '23514');
  await assert.rejects(raw('ready', 'plain text'), error => error.code === '23514');
});

test('a stored value that does not parse is a coded 500 that names no text', opts, async t => {
  const s = await world(t);
  await s.repo.upsertDigest(input(s));
  await s.db.run(`UPDATE policy_digests SET build_stats_json = 'not json SYNTH-LEAK' WHERE holding_id = ?`, [s.holdingA]);
  await assert.rejects(s.repo.getDigest({ householdId: s.a.household, holdingId: s.holdingA }), error => {
    assert.equal(error.code, 'DIGEST_UNREADABLE');
    assert.equal(error.statusCode, 500);
    assert.equal(error.message.includes('SYNTH-LEAK'), false);
    return true;
  });
});

test('a replace unions the id arrays so no earlier document, grant or line id is lost', opts, async t => {
  const s = await world(t);
  await s.repo.upsertDigest(input(s, { lineIds: ['dl_1'], ownDocumentIds: ['doc-1'], ownConsentGrantIds: ['grant-1'] }));
  await s.repo.upsertDigest(input(s, { status: 'failed', lineIds: ['dl_2'], ownDocumentIds: ['doc-2'], ownConsentGrantIds: ['grant-2'] }));
  const read = await s.repo.getDigest({ householdId: s.a.household, holdingId: s.holdingA });
  assert.deepEqual([...read.lineIds].sort(), ['dl_1', 'dl_2']);
  assert.deepEqual([...read.ownDocumentIds].sort(), ['doc-1', 'doc-2']);
  assert.deepEqual([...read.ownConsentGrantIds].sort(), ['grant-1', 'grant-2']);
});

test('rebuild keeps old line ids for erasure: a smaller rebuild does not drop an id a chat trace may still hold', opts, async t => {
  const s = await world(t);
  await s.repo.upsertDigest(input(s, { lineIds: ['dl_a', 'dl_b', 'dl_c'] }));
  await s.repo.upsertDigest(input(s, { lineIds: ['dl_b'] }));
  const read = await s.repo.getDigest({ householdId: s.a.household, holdingId: s.holdingA });
  assert.deepEqual([...read.lineIds].sort(), ['dl_a', 'dl_b', 'dl_c']);
});

test('the scope trigger rejects a holding or a model grant of another household', opts, async t => {
  const s = await world(t);
  await assert.rejects(s.repo.upsertDigest(input(s, { holdingId: s.holdingB })), { code: 'HOLDING_NOT_FOUND' });
  await assert.rejects(s.repo.upsertDigest(input(s, { modelConsentGrantId: s.b.consent })), { code: 'CONSENT_REQUIRED' });
  assert.equal((await rawRows(s)).length, 0);
  await s.repo.upsertDigest(input(s, { modelConsentGrantId: null }));
  assert.equal((await rawRows(s)).length, 1);
});

test('build stats must hold counts only: any string, a bad key or an array is a coded error', opts, async t => {
  const s = await world(t);
  await assert.rejects(s.repo.upsertDigest(input(s, { buildStats: { note: 'x'.repeat(41) } })), { code: 'DIGEST_STATS_INVALID' });
  await assert.rejects(s.repo.upsertDigest(input(s, { buildStats: { dropped: { reason: 'y'.repeat(200) } } })), { code: 'DIGEST_STATS_INVALID' });
  assert.equal((await rawRows(s)).length, 0);
  await assert.rejects(s.repo.upsertDigest(input(s, { buildStats: { note: 'ok' } })), { code: 'DIGEST_STATS_INVALID' }, 'even a short string is refused');
  await assert.rejects(s.repo.upsertDigest(input(s, { buildStats: { 'Bad Key': 1 } })), { code: 'DIGEST_STATS_INVALID' });
  await assert.rejects(s.repo.upsertDigest(input(s, { buildStats: { calls: [1] } })), { code: 'DIGEST_STATS_INVALID' });
  assert.equal((await rawRows(s)).length, 0);
  await s.repo.upsertDigest(input(s, { buildStats: { calls: 2, cached: true, none: null, dropped: { quote_missing: 1 } } }));
  assert.equal((await rawRows(s)).length, 1);
});
