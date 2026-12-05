import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { ReviewedTermsRepository } from '../src/backend/repositories/reviewed-terms-repository.js';

// Reviewed product terms (migration 084, ADR 0048): constraints, append-only trigger, lockdown and repository. Synthetic data only: no real policy
// text, no UIN.

const opts = postgresTestOptions();
const hex = character => character.repeat(64);
const at = '2026-12-05T10:00:00.000Z';
const later = '2026-12-06T10:00:00.000Z';

const term = (overrides = {}) => ({
  id: 'rpt-1', fss_version_id: 'synthetic-version-1', document_sha256: hex('a'), fact_key: 'waiting_ped', value_json: { months: 36 }, headline: true, conditions: [],
  exceptions: [], scope_note: null, page_number: 3, page_sha256: hex('b'), quote: 'synthetic quote for a waiting period', quote2: null, review_hash: hex('c'),
  reviewed_by: 'owner', reviewed_at: at, import_batch: 'synthetic-batch-1', superseded_at: null, created_at: at, ...overrides,
});

const insertTerm = (db, row) => {
  const columns = Object.keys(row);
  return db.run(`INSERT INTO reviewed_product_terms (${columns.join(', ')}) VALUES (${columns.map(column => (column === 'value_json' ? 'CAST(? AS jsonb)' : column === 'conditions' || column === 'exceptions' ? 'CAST(? AS text[])' : '?')).join(', ')})`,
    columns.map(column => (column === 'value_json' ? JSON.stringify(row[column]) : row[column])));
};
const constraint = pattern => error => { assert.match(error.message, pattern); return true; };

test('a valid reviewed term is stored', opts, async t => {
  const { db } = await freshDatabase(t);
  await insertTerm(db, term());
  const row = await db.one('SELECT fact_key, value_json, headline, reviewed_by FROM reviewed_product_terms WHERE id = ?', ['rpt-1']);
  assert.deepEqual([row.fact_key, row.value_json, row.headline, row.reviewed_by], ['waiting_ped', { months: 36 }, true, 'owner']);
});

test('a headline term with conditions or exceptions is refused, a non-headline one is kept', opts, async t => {
  const { db } = await freshDatabase(t);
  await assert.rejects(insertTerm(db, term({ id: 'rpt-c', conditions: ['only after the first year'] })), constraint(/violates check constraint "reviewed_product_terms_check"/));
  await assert.rejects(insertTerm(db, term({ id: 'rpt-e', exceptions: ['accidents'] })), constraint(/violates check constraint "reviewed_product_terms_check"/));
  await insertTerm(db, term({ id: 'rpt-ok', headline: false, conditions: ['only after the first year'], exceptions: ['accidents'] }));
});

test('reviewed_by other than owner is refused', opts, async t => {
  const { db } = await freshDatabase(t);
  await assert.rejects(insertTerm(db, term({ reviewed_by: 'curator' })), constraint(/violates check constraint "reviewed_product_terms_reviewed_by_check"/));
});

test('a second current row for the same version and fact key is refused; a superseded one does not block', opts, async t => {
  const { db } = await freshDatabase(t);
  await insertTerm(db, term());
  await assert.rejects(insertTerm(db, term({ id: 'rpt-2' })), constraint(/reviewed_product_terms_one_current|duplicate key/));
  await insertTerm(db, term({ id: 'rpt-3', fact_key: 'room_rent_limit' }));
  await insertTerm(db, term({ id: 'rpt-4', fss_version_id: 'synthetic-version-2' }));
  await db.run('UPDATE reviewed_product_terms SET superseded_at = ? WHERE id = ?', [later, 'rpt-1']);
  await insertTerm(db, term({ id: 'rpt-5' }));
});

test('a quote, a fact key and a page number outside their limits are refused', opts, async t => {
  const { db } = await freshDatabase(t);
  await assert.rejects(insertTerm(db, term({ id: 'rpt-q', quote: 'too short' })), constraint(/violates check constraint "reviewed_product_terms_quote_check"/));
  await assert.rejects(insertTerm(db, term({ id: 'rpt-k', fact_key: 'Waiting PED' })), constraint(/violates check constraint "reviewed_product_terms_fact_key_check"/));
  await assert.rejects(insertTerm(db, term({ id: 'rpt-p', page_number: 0 })), constraint(/violates check constraint "reviewed_product_terms_page_number_check"/));
});

test('an UPDATE of the quote is refused; stamping superseded_at is allowed once, a second stamp is refused', opts, async t => {
  const { db } = await freshDatabase(t);
  await insertTerm(db, term());
  await assert.rejects(db.run("UPDATE reviewed_product_terms SET quote = 'synthetic changed quote text' WHERE id = 'rpt-1'"), constraint(/append-only/));
  assert.equal((await db.run('UPDATE reviewed_product_terms SET superseded_at = ? WHERE id = ?', [later, 'rpt-1'])).changes, 1);
  await assert.rejects(db.run('UPDATE reviewed_product_terms SET superseded_at = ? WHERE id = ?', ['2026-12-07T10:00:00.000Z', 'rpt-1']), constraint(/append-only/));
});

test('anon and authenticated hold no grant and the table has RLS on', opts, async t => {
  const { db } = await freshDatabase(t);
  const grants = await db.many(`SELECT grantee FROM information_schema.role_table_grants WHERE table_schema = 'public' AND table_name = 'reviewed_product_terms' AND grantee IN ('anon', 'authenticated', 'PUBLIC')`);
  assert.deepEqual(grants, []);
  assert.equal((await db.one("SELECT relrowsecurity FROM pg_class WHERE relname = 'reviewed_product_terms'")).relrowsecurity, true);
});

test('importBatch supersedes the current row for the same version and key, then inserts', opts, async t => {
  const { db } = await freshDatabase(t);
  const repo = new ReviewedTermsRepository(db, { clock: () => new Date(later) });
  assert.deepEqual(await repo.importBatch({ rows: [term({ id: 'rpt-a' }), term({ id: 'rpt-b', fact_key: 'room_rent_limit' })], batch: 'batch-1' }), { inserted: 2, superseded: 0 });
  assert.deepEqual(await repo.importBatch({ rows: [term({ id: 'rpt-c', value_json: { months: 24 } })], batch: 'batch-2' }), { inserted: 1, superseded: 1 });
  const current = await repo.listCurrent({ versionId: 'synthetic-version-1' });
  assert.deepEqual(current.map(row => [row.id, row.fact_key, row.import_batch]), [['rpt-b', 'room_rent_limit', 'batch-1'], ['rpt-c', 'waiting_ped', 'batch-2']]);
  assert.equal((await db.one("SELECT superseded_at FROM reviewed_product_terms WHERE id = 'rpt-a'")).superseded_at, later);
});

test('importBatch rolls back whole when one row is refused', opts, async t => {
  const { db } = await freshDatabase(t);
  const repo = new ReviewedTermsRepository(db, { clock: () => new Date(later) });
  await repo.importBatch({ rows: [term({ id: 'rpt-a' })], batch: 'batch-1' });
  await assert.rejects(repo.importBatch({ rows: [term({ id: 'rpt-b' }), term({ id: 'rpt-bad', fact_key: 'room_rent_limit', quote: 'short' })], batch: 'batch-2' }));
  assert.deepEqual((await repo.listCurrent({ versionId: 'synthetic-version-1' })).map(row => row.id), ['rpt-a']);
});

test('retireBatch stamps only that batch and returns the count; listCurrent excludes superseded rows', opts, async t => {
  const { db } = await freshDatabase(t);
  const repo = new ReviewedTermsRepository(db, { clock: () => new Date(later) });
  await repo.importBatch({ rows: [term({ id: 'rpt-a' }), term({ id: 'rpt-b', fact_key: 'room_rent_limit' })], batch: 'batch-1' });
  await repo.importBatch({ rows: [term({ id: 'rpt-c', fss_version_id: 'synthetic-version-2' })], batch: 'batch-2' });
  assert.equal(await repo.retireBatch('batch-1'), 2);
  assert.equal(await repo.retireBatch('batch-1'), 0);
  assert.deepEqual(await repo.listCurrent({ versionId: 'synthetic-version-1' }), []);
  assert.deepEqual((await repo.listCurrent({ versionId: 'synthetic-version-2' })).map(row => row.id), ['rpt-c']);
});

test('FU1-8 importBatch keeps the defaults when scope_note and quote2 are undefined', opts, async t => {
  const { db } = await freshDatabase(t);
  const repo = new ReviewedTermsRepository(db, { clock: () => new Date(later) });
  await repo.importBatch({ rows: [term({ id: 'rpt-u', scope_note: undefined, quote2: undefined, conditions: undefined, exceptions: undefined, reviewed_by: undefined })], batch: 'batch-1' });
  const row = await db.one("SELECT scope_note, quote2, conditions, exceptions, reviewed_by FROM reviewed_product_terms WHERE id = 'rpt-u'");
  assert.deepEqual([row.scope_note, row.quote2, row.conditions, row.exceptions, row.reviewed_by], [null, null, [], [], 'owner']);
});
