import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { ProductTermRepository } from '../src/backend/repositories/product-term-repository.js';
import { TERM_KEYS, TERM_STATUS, TERM_READERS, GUARD_FLAGS, MACHINE_TRUST, REGULATOR_TRUST, REGULATOR_READER, REGULATOR_TERM_KEYS, TERM_CATALOGUE_VERSION } from '../src/contracts/policy-terms.js';

// Product term reads (migration 096): constraints, append-only trigger, lockdown, repository validation, idempotence, precedence and the read model.
// Synthetic data only: no real policy text, no UIN.

const opts = postgresTestOptions();
const hex = character => character.repeat(64);
const at = '2026-12-22T10:00:00.000Z';
const later = '2026-12-23T10:00:00.000Z';
const QUOTE = 'synthetic quote for a waiting period';
const VERSION = 'synthetic-version-1';
const NONE = { kind: 'none', n: null, unit: 'none', per: null };
const MONTHS = months => ({ kind: 'months', n: months, unit: 'months', per: null });
const clock = () => new Date(at);

// One valid caller row (snake_case, no repository-owned columns).
const read = (overrides = {}) => ({
  fss_version_id: VERSION, document_sha256: hex('a'), term_key: 'wait.ped', status: 'covered_after_wait', trust: 'extracted_unverified', reader: 'rule', agree_count: 1,
  guard_flags: [], value_json: MONTHS(36), headline: false, conditions: [], exceptions: [], scope_note: null, page_number: 3, page_sha256: hex('b'), quote: QUOTE,
  quote2: null, char_start: 10, char_end: 10 + QUOTE.length, catalogue_version: TERM_CATALOGUE_VERSION, ...overrides,
});
// One complete read group: three distinct readers that agree.
const group = (overrides = {}) => TERM_READERS.map(reader => read({ reader, agree_count: 3, ...overrides }));

// A full row for raw SQL inserts, as the repository would store it.
const rawRow = (overrides = {}) => ({
  id: 'ptr-1', fss_version_id: VERSION, document_sha256: hex('a'), term_key: 'wait.ped', status: 'covered_after_wait', trust: 'extracted_unverified', reader: 'rule', agree_count: 1,
  guard_flags: [], value_json: MONTHS(36), headline: false, conditions: [], exceptions: [], scope_note: null, page_number: 3, page_sha256: hex('b'), quote: QUOTE, quote2: null,
  char_start: 10, char_end: 10 + QUOTE.length, catalogue_version: TERM_CATALOGUE_VERSION, read_hash: hex('c'), read_batch: 'synthetic-batch', superseded_at: null, created_at: at,
  ...overrides,
});
const arrayColumns = ['guard_flags', 'conditions', 'exceptions'];
const insertRaw = (db, row) => {
  const columns = Object.keys(row);
  return db.run(`INSERT INTO product_term_reads (${columns.join(', ')}) VALUES (${columns.map(column => (column === 'value_json' ? 'CAST(? AS jsonb)' : arrayColumns.includes(column) ? 'CAST(? AS text[])' : '?')).join(', ')})`,
    columns.map(column => (column === 'value_json' ? JSON.stringify(row[column]) : row[column])));
};
const reviewedRow = (overrides = {}) => ({
  id: 'rpt-1', fss_version_id: VERSION, document_sha256: hex('a'), fact_key: 'waiting_ped', value_json: { months: 36 }, headline: true, conditions: [], exceptions: [], scope_note: null,
  page_number: 3, page_sha256: hex('b'), quote: QUOTE, quote2: null, review_hash: hex('c'), reviewed_by: 'owner', reviewed_at: at, import_batch: 'synthetic-review-batch',
  superseded_at: null, created_at: at, ...overrides,
});
const insertReviewed = (db, row) => {
  const columns = Object.keys(row);
  return db.run(`INSERT INTO reviewed_product_terms (${columns.join(', ')}) VALUES (${columns.map(column => (column === 'value_json' ? 'CAST(? AS jsonb)' : column === 'conditions' || column === 'exceptions' ? 'CAST(? AS text[])' : '?')).join(', ')})`,
    columns.map(column => (column === 'value_json' ? JSON.stringify(row[column]) : row[column])));
};
const total = async db => Number((await db.one('SELECT CAST(COUNT(*) AS integer) AS total FROM product_term_reads')).total);
const constraint = pattern => error => { assert.match(error.message, pattern); return true; };
const refused = (promise, reason) => assert.rejects(promise, error => {
  assert.equal(error.code, 'PRODUCT_TERMS_INVALID');
  assert.equal(error.statusCode, 400);
  assert.equal(error.reason, reason);
  return true;
});
const repoFor = (db, options = {}) => new ProductTermRepository(db, { clock, ...options });

test('row 1: the table exists with RLS on and no anon, authenticated or PUBLIC grant', opts, async t => {
  const { db } = await freshDatabase(t);
  assert.equal((await db.one("SELECT relrowsecurity FROM pg_class WHERE relname = 'product_term_reads'")).relrowsecurity, true);
  const grants = await db.many(`SELECT grantee FROM information_schema.role_table_grants WHERE table_schema = 'public' AND table_name = 'product_term_reads' AND grantee IN ('anon', 'authenticated', 'PUBLIC')`);
  assert.deepEqual(grants, []);
});

test('row 2: no personal column and no foreign key; the column list is exactly the 25 pinned names', opts, async t => {
  const { db } = await freshDatabase(t);
  const columns = (await db.many("SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'product_term_reads' ORDER BY ordinal_position")).map(row => row.column_name);
  assert.deepEqual(columns, ['id', 'fss_version_id', 'document_sha256', 'term_key', 'status', 'trust', 'reader', 'agree_count', 'guard_flags', 'value_json', 'headline', 'conditions',
    'exceptions', 'scope_note', 'page_number', 'page_sha256', 'quote', 'quote2', 'char_start', 'char_end', 'catalogue_version', 'read_hash', 'read_batch', 'superseded_at', 'created_at']);
  const foreignKeys = await db.one("SELECT CAST(COUNT(*) AS integer) AS total FROM pg_constraint WHERE conrelid = 'public.product_term_reads'::regclass AND contype = 'f'");
  assert.equal(Number(foreignKeys.total), 0);
});

test('row 3: append-only: content UPDATE refused, one stamp allowed, second stamp, un-stamp and mixed stamp refused, DELETE allowed', opts, async t => {
  const { db } = await freshDatabase(t);
  await insertRaw(db, rawRow());
  await assert.rejects(db.run("UPDATE product_term_reads SET quote = 'synthetic changed quote text' WHERE id = 'ptr-1'"), constraint(/append-only/));
  await assert.rejects(db.run('UPDATE product_term_reads SET superseded_at = ?, headline = true WHERE id = ?', [later, 'ptr-1']), constraint(/append-only/));
  assert.equal((await db.run('UPDATE product_term_reads SET superseded_at = ? WHERE id = ?', [later, 'ptr-1'])).changes, 1);
  await assert.rejects(db.run('UPDATE product_term_reads SET superseded_at = ? WHERE id = ?', ['2026-12-24T10:00:00.000Z', 'ptr-1']), constraint(/append-only/));
  await assert.rejects(db.run('UPDATE product_term_reads SET superseded_at = NULL WHERE id = ?', ['ptr-1']), constraint(/append-only/));
  assert.equal((await db.run('DELETE FROM product_term_reads WHERE id = ?', ['ptr-1'])).changes, 1);
});

test('row 4: CHECK constraints refuse and accept the pinned values', opts, async t => {
  const { db } = await freshDatabase(t);
  let counter = 0;
  // Each insert gets its own version id so the one-current index never interferes with a CHECK.
  const attempt = overrides => insertRaw(db, rawRow({ id: `ptr-check-${counter += 1}`, fss_version_id: `synthetic-check-${counter}`, ...overrides }));
  const rejected = [
    { trust: 'reviewed' }, { trust: 'user_confirmed' }, { status: 'yes' }, { reader: 'model_c' }, { agree_count: 0 }, { agree_count: 4 }, { guard_flags: ['other'] },
    { quote: 'a'.repeat(11), char_end: 21 }, { quote: 'a'.repeat(201), char_end: 211 }, { term_key: 'Cover.Maternity' }, { term_key: 'cover' }, { term_key: 'a.b.c.d' },
    { char_end: 10 }, { headline: true, conditions: ['only after the first year'] }, { value_json: [] },
  ];
  for (const overrides of rejected) await assert.rejects(attempt(overrides), constraint(/violates check constraint/), JSON.stringify(overrides).slice(0, 80));
  const accepted = [
    ...['extracted_unverified', 'conflicting', 'unknown'].map(trust => ({ trust })),
    ...TERM_STATUS.map(status => ({ status })),
    ...TERM_READERS.map(reader => ({ reader })),
    ...GUARD_FLAGS.map(flag => ({ guard_flags: [flag] })),
    { quote: 'a'.repeat(12), char_end: 22 }, { quote: 'a'.repeat(200), char_end: 210 },
    { agree_count: 1 }, { agree_count: 3 }, { term_key: 'excl.04' }, { term_key: 'excl.other.war' },
  ];
  for (const overrides of accepted) await attempt(overrides);
  assert.equal(await total(db), accepted.length);
});

test('row 5: SQL vocabularies equal the W1 contract', opts, async t => {
  const { db } = await freshDatabase(t);
  const definitions = (await db.many("SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint WHERE conrelid = 'public.product_term_reads'::regclass AND contype = 'c'")).map(row => row.definition);
  const words = definition => [...definition.matchAll(/'([a-z_]+)'::text/g)].map(match => match[1]).sort();
  const pick = fragment => {
    const matches = definitions.filter(definition => definition.includes(fragment));
    assert.equal(matches.length, 1, `one CHECK holds ${fragment}`);
    return matches[0];
  };
  assert.deepEqual(words(pick('status = ANY')), [...TERM_STATUS].sort());
  assert.deepEqual(words(pick('reader = ANY')), [...TERM_READERS, REGULATOR_READER].sort());
  assert.deepEqual(words(pick('guard_flags <@')), [...GUARD_FLAGS].sort());
  assert.deepEqual(words(pick('trust = ANY')), [...MACHINE_TRUST, REGULATOR_TRUST].sort());
  const regexOf = definition => new RegExp(definition.match(/~ '([^']+)'/)[1]);
  const termKeyPattern = regexOf(pick('length(term_key)'));
  for (const key of TERM_KEYS) assert.match(key, termKeyPattern);
  assert.match(TERM_CATALOGUE_VERSION, regexOf(pick('catalogue_version ~')));
});

test('row 6: repository validation: each reason has a row and nothing is written on any error', opts, async t => {
  const { db } = await freshDatabase(t);
  const repo = repoFor(db);
  const cases = [
    ['shape', { rows: 'not-an-array', batch: 'b1' }],
    ['shape', { rows: [], batch: 'b1' }],
    ['shape', { rows: [(({ page_number, ...rest }) => rest)(read())], batch: 'b1' }],
    ['unknown_field', { rows: [read({ household_id: 'synthetic-household' })], batch: 'b1' }],
    ['version_id', { rows: [read({ fss_version_id: '' })], batch: 'b1' }],
    ['sha', { rows: [read({ document_sha256: 'not-a-sha' })], batch: 'b1' }],
    ['sha', { rows: [read({ page_sha256: hex('G') })], batch: 'b1' }],
    ['term_key', { rows: [read({ term_key: 'cover.nothing' })], batch: 'b1' }],
    ['status', { rows: [read({ status: 'yes' })], batch: 'b1' }],
    ['status', { rows: [read({ status: 'not_covered' })], batch: 'b1' }],
    ['trust', { rows: [read({ trust: 'reviewed' })], batch: 'b1' }],
    ['trust', { rows: [read({ trust: 'user_confirmed' })], batch: 'b1' }],
    ['reader', { rows: [read({ reader: 'model_c' })], batch: 'b1' }],
    ['guard_flag', { rows: [read({ guard_flags: ['other'] })], batch: 'b1' }],
    ['agree_count', { rows: [read({ agree_count: 0 })], batch: 'b1' }],
    ['agree_count', { rows: [read({ agree_count: 4 })], batch: 'b1' }],
    ['group_mixed', { rows: [read({ agree_count: 3 })], batch: 'b1' }],
    ['value', { rows: [read({ value_json: [] })], batch: 'b1' }],
    ['value', { rows: [read({ value_json: { kind: 'bogus', n: 1, unit: 'x', per: null } })], batch: 'b1' }],
    ['quote', { rows: [read({ quote: 'a'.repeat(11), char_end: 21 })], batch: 'b1' }],
    ['quote', { rows: [read({ quote: 'a'.repeat(201), char_end: 211 })], batch: 'b1' }],
    ['span', { rows: [read({ char_end: 10 + QUOTE.length + 1 })], batch: 'b1' }],
    ['catalogue_version', { rows: [read({ catalogue_version: 'policy-terms/v0' })], batch: 'b1' }],
    ['batch', { rows: [read()], batch: '' }],
    // F1: the whole W1 status rule: group, value kind for the status, required guard flag.
    ['status', { rows: [read({ term_key: 'excl.04', status: 'covered', value_json: NONE })], batch: 'b1' }],
    ['status', { rows: [read({ term_key: 'excl.04', status: 'optional_addon', value_json: NONE })], batch: 'b1' }],
    ['status', { rows: [read({ value_json: NONE })], batch: 'b1' }],
    ['status', { rows: [read({ value_json: { kind: 'amount', n: 100, unit: 'paise', per: null } })], batch: 'b1' }],
    ['status', { rows: [read({ term_key: 'cover.maternity', status: 'covered', value_json: { kind: 'amount', n: 100, unit: 'paise', per: null } })], batch: 'b1' }],
    // F2: NUL bytes never reach SQL; F3: a lone surrogate is refused.
    ['quote', { rows: [read({ quote: `${'a'.repeat(11)}\u0000`, char_end: 22 })], batch: 'b1' }],
    ['quote', { rows: [read({ quote2: 'abc\u0000' })], batch: 'b1' }],
    ['shape', { rows: [read({ scope_note: 'note\u0000' })], batch: 'b1' }],
    ['shape', { rows: [read({ conditions: ['only\u0000'] })], batch: 'b1' }],
    ['shape', { rows: [read({ exceptions: ['except\u0000'] })], batch: 'b1' }],
    ['shape', { rows: [read({ fss_version_id: 'version\u0000' })], batch: 'b1' }],
    ['quote', { rows: [read({ quote: `\uD800${'a'.repeat(11)}`, char_end: 22 })], batch: 'b1' }],
    ['quote', { rows: [read({ quote2: '\uD800abc' })], batch: 'b1' }],
    // F6 limit: 301 code points is over the scope_note limit.
    ['shape', { rows: [read({ scope_note: '\u{1F600}'.repeat(301) })], batch: 'b1' }],
    ['group_mixed', { rows: [read({ reader: 'rule' }), read({ reader: 'rule' })], batch: 'b1' }],
    ['group_mixed', { rows: [read({ reader: 'rule', agree_count: 2 }), read({ reader: 'model_a', agree_count: 1 })], batch: 'b1' }],
    ['group_mixed', { rows: [read({ reader: 'rule', agree_count: 2 }), read({ reader: 'model_a', agree_count: 2, trust: 'unknown' })], batch: 'b1' }],
  ];
  for (const [reason, input] of cases) {
    await refused(repo.recordReads(input), reason);
    await refused(repo.replaceReads(input), reason);
  }
  // A code-point count, not a UTF-16 count: 12 astral characters are 12 code points but 24 UTF-16 units.
  const astral = '\u{1F600}'.repeat(12);
  assert.deepEqual(await repo.recordReads({ rows: [read({ quote: astral, char_end: 22 })], batch: 'b-astral' }), { inserted: 1, repeated: 0 });
  await refused(repo.recordReads({ rows: [read({ document_sha256: hex('d'), quote: astral, char_end: 34 })], batch: 'b-astral' }), 'span');
  await refused(repo.retireBatch(''), 'batch');
  assert.equal(await total(db), 1);
  // The two group-state reasons need a stored group.
  const stored = { fss_version_id: 'synthetic-version-group' };
  await repo.recordReads({ rows: group(stored), batch: 'b2' });
  await refused(repo.recordReads({ rows: group({ ...stored, value_json: MONTHS(24) }), batch: 'b3' }), 'group_changed');
  await refused(repo.recordReads({ rows: group(stored).slice(0, 2).map(row => ({ ...row, agree_count: 2 })), batch: 'b3' }), 'late_reader');
  assert.equal(await total(db), 4);
  assert.throws(() => repoFor(db, { reviewedKeyMap: { waiting_ped: 'cover.nothing' } }), error => error.reason === 'term_key');
});

test('row 7: the same group written twice is idempotent', opts, async t => {
  const { db } = await freshDatabase(t);
  const repo = repoFor(db);
  assert.deepEqual(await repo.recordReads({ rows: group(), batch: 'batch-1' }), { inserted: 3, repeated: 0 });
  assert.deepEqual(await repo.recordReads({ rows: group(), batch: 'batch-2' }), { inserted: 0, repeated: 3 });
  assert.equal(await total(db), 3);
  assert.deepEqual((await db.many('SELECT DISTINCT read_batch FROM product_term_reads')).map(row => row.read_batch), ['batch-1']);
});

test('row 8: a changed read or a new reader is refused; replaceReads supersedes the group and inserts the new rows', opts, async t => {
  const { db } = await freshDatabase(t);
  const repo = repoFor(db, { clock: () => new Date(later) });
  await repo.recordReads({ rows: group(), batch: 'batch-1' });
  await refused(repo.recordReads({ rows: group({ value_json: MONTHS(24) }), batch: 'batch-2' }), 'group_changed');
  const twoReaders = group().slice(0, 2).map(row => ({ ...row, agree_count: 2 }));
  await refused(repo.recordReads({ rows: twoReaders, batch: 'batch-2' }), 'late_reader');
  assert.equal(await total(db), 3);
  assert.deepEqual(await repo.replaceReads({ rows: group({ value_json: MONTHS(24) }), batch: 'batch-2' }), { inserted: 3, superseded: 3 });
  assert.equal(await total(db), 6);
  const current = await db.many('SELECT reader, value_json, read_batch FROM product_term_reads WHERE superseded_at IS NULL ORDER BY reader');
  assert.deepEqual(current.map(row => [row.reader, row.value_json.n, row.read_batch]), [['model_a', 24, 'batch-2'], ['model_b', 24, 'batch-2'], ['rule', 24, 'batch-2']]);
  assert.equal((await db.one("SELECT CAST(COUNT(*) AS integer) AS total FROM product_term_reads WHERE superseded_at = ?", [later])).total, 3);
  assert.equal(await repo.retireBatch('batch-2'), 3);
  assert.equal(await repo.retireBatch('batch-2'), 0);
});

test('row 9: precedence: reviewed beats conflicting beats extracted_unverified beats unknown; ties fall to agree_count then reader order', opts, async t => {
  const { db } = await freshDatabase(t);
  const repo = repoFor(db, { reviewedKeyMap: { waiting_ped: 'wait.ped' } });
  const [shaA, shaB, shaC] = [hex('a'), hex('b'), hex('c')];
  await repo.recordReads({ batch: 'trust', rows: [
    read({ document_sha256: shaA, trust: 'unknown', reader: 'model_b' }),
    read({ document_sha256: shaB, trust: 'extracted_unverified', reader: 'model_b' }),
    read({ document_sha256: shaC, trust: 'conflicting', reader: 'model_b' }),
  ] });
  const top = async shas => (await repo.productTermsFor({ fssVersionId: VERSION, currentDocumentSha256s: shas })).terms[0];
  const all = await top([shaA, shaB, shaC]);
  assert.deepEqual([all.source, all.trust, all.citation.documentSha256], ['read', 'conflicting', shaC]);
  assert.deepEqual(all.reads.map(row => row.trust), ['conflicting', 'extracted_unverified', 'unknown']);
  const noConflict = await top([shaA, shaB]);
  assert.deepEqual([noConflict.trust, noConflict.citation.documentSha256], ['extracted_unverified', shaB]);
  const onlyUnknown = await top([shaA]);
  assert.deepEqual([onlyUnknown.trust, onlyUnknown.citation.documentSha256], ['unknown', shaA]);
  // Reviewed beats all of them, and the reads stay listed.
  await insertReviewed(db, reviewedRow({ document_sha256: shaA }));
  const reviewed = await top([shaA, shaB, shaC]);
  assert.deepEqual([reviewed.source, reviewed.trust, reviewed.reads.length], ['reviewed', 'reviewed', 3]);

  // Ties: same trust, higher agree_count first.
  const agreeVersion = 'synthetic-version-agree';
  await repo.recordReads({ batch: 'agree', rows: [
    read({ fss_version_id: agreeVersion, document_sha256: shaA, reader: 'rule', agree_count: 2 }),
    read({ fss_version_id: agreeVersion, document_sha256: shaA, reader: 'model_a', agree_count: 2 }),
    read({ fss_version_id: agreeVersion, document_sha256: shaB, reader: 'rule', agree_count: 1 }),
  ] });
  const agree = (await repo.productTermsFor({ fssVersionId: agreeVersion, currentDocumentSha256s: [shaA, shaB] })).terms[0];
  assert.deepEqual(agree.reads.map(row => [row.reader, row.agreeCount, row.documentSha256 === shaA]), [['rule', 2, true], ['model_a', 2, true], ['rule', 1, false]]);
  // Ties: same trust and agree_count, reader order rule, model_a, model_b.
  const readerVersion = 'synthetic-version-reader';
  await repo.recordReads({ batch: 'reader', rows: [
    read({ fss_version_id: readerVersion, document_sha256: shaA, reader: 'model_b' }),
    read({ fss_version_id: readerVersion, document_sha256: shaB, reader: 'model_a' }),
    read({ fss_version_id: readerVersion, document_sha256: shaC, reader: 'rule' }),
  ] });
  const readers = (await repo.productTermsFor({ fssVersionId: readerVersion, currentDocumentSha256s: [shaA, shaB, shaC] })).terms[0];
  assert.deepEqual(readers.reads.map(row => row.reader), ['rule', 'model_a', 'model_b']);
});

test('row 10: rows of a document sha outside the set are hidden and counted; an empty set serves nothing', opts, async t => {
  const { db } = await freshDatabase(t);
  const repo = repoFor(db, { reviewedKeyMap: { waiting_ped: 'wait.ped' } });
  await repo.recordReads({ batch: 'sha', rows: [read({ document_sha256: hex('a') }), read({ document_sha256: hex('b'), term_key: 'wait.initial', value_json: MONTHS(1) })] });
  await insertReviewed(db, reviewedRow({ document_sha256: hex('b') }));
  const result = await repo.productTermsFor({ fssVersionId: VERSION, currentDocumentSha256s: [hex('a')] });
  assert.deepEqual(result.terms.map(term => [term.termKey, term.source]), [['wait.ped', 'read']]);
  assert.deepEqual(result.hidden, { staleSha: 2, oldCatalogue: 0, unknownTermKey: 0, unmappedReviewed: 0 });
  assert.deepEqual((await repo.productTermsFor({ fssVersionId: VERSION, currentDocumentSha256s: hex('a') })).terms.map(term => term.termKey), ['wait.ped']);
  for (const empty of [[], undefined, null]) assert.deepEqual((await repo.productTermsFor({ fssVersionId: VERSION, currentDocumentSha256s: empty })).terms, []);
  await refused(repo.productTermsFor({ fssVersionId: VERSION, currentDocumentSha256s: ['nope'] }), 'sha');
  await refused(repo.productTermsFor({ fssVersionId: VERSION, currentDocumentSha256s: Array.from({ length: 21 }, (_, index) => hex(index.toString(16)[0])) }), 'sha');
  await refused(repo.productTermsFor({ fssVersionId: '' }), 'version_id');
});

test('row 11: only a reviewed headline row answers plainly; a read never does, even at agree_count 3', opts, async t => {
  const { db } = await freshDatabase(t);
  const repo = repoFor(db, { reviewedKeyMap: { waiting_ped: 'wait.ped', room_rent_limit: 'limit.room_rent' } });
  await insertReviewed(db, reviewedRow({ id: 'rpt-a', fact_key: 'waiting_ped', headline: false, conditions: ['only after the first year'] }));
  await insertReviewed(db, reviewedRow({ id: 'rpt-b', fact_key: 'room_rent_limit', headline: true }));
  await repo.recordReads({ batch: 'headline', rows: group({ term_key: 'cover.maternity', status: 'covered', value_json: { kind: 'none', n: null, unit: 'none', per: null }, headline: true }) });
  const result = await repo.productTermsFor({ fssVersionId: VERSION, currentDocumentSha256s: [hex('a')] });
  const byKey = Object.fromEntries(result.terms.map(term => [term.termKey, term]));
  assert.deepEqual([byKey['wait.ped'].source, byKey['wait.ped'].plainAnswer, byKey['wait.ped'].reviewed.headline], ['reviewed', false, false]);
  assert.deepEqual([byKey['limit.room_rent'].source, byKey['limit.room_rent'].plainAnswer], ['reviewed', true]);
  assert.deepEqual([byKey['cover.maternity'].source, byKey['cover.maternity'].plainAnswer, byKey['cover.maternity'].reads.map(row => row.agreeCount)], ['read', false, [3, 3, 3]]);
  assert.deepEqual(byKey['wait.ped'].citation.charStart, null);
});

test('row 12: cross-document disagreement is conflicting; unmapped reviewed rows, old catalogue reads and unknown term keys are hidden and counted', opts, async t => {
  const { db } = await freshDatabase(t);
  const repo = repoFor(db);
  await repo.recordReads({ batch: 'g7', rows: [read({ document_sha256: hex('a'), value_json: MONTHS(36) }), read({ document_sha256: hex('b'), value_json: MONTHS(24) })] });
  const disagree = await repo.productTermsFor({ fssVersionId: VERSION, currentDocumentSha256s: [hex('a'), hex('b')] });
  assert.deepEqual([disagree.terms[0].trust, disagree.terms[0].plainAnswer], ['conflicting', false]);
  const agreeing = await repo.productTermsFor({ fssVersionId: VERSION, currentDocumentSha256s: [hex('a')] });
  assert.equal(agreeing.terms[0].trust, 'extracted_unverified');

  const hiddenVersion = 'synthetic-version-hidden';
  await insertReviewed(db, reviewedRow({ id: 'rpt-unmapped', fss_version_id: hiddenVersion, fact_key: 'waiting_ped' }));
  await insertReviewed(db, reviewedRow({ id: 'rpt-other', fss_version_id: hiddenVersion, fact_key: 'room_rent_limit' }));
  await insertRaw(db, rawRow({ id: 'ptr-old', fss_version_id: hiddenVersion, catalogue_version: 'policy-terms/v0' }));
  await insertRaw(db, rawRow({ id: 'ptr-unknown', fss_version_id: hiddenVersion, term_key: 'cover.zzz_unlisted' }));
  const hidden = await repoFor(db, { reviewedKeyMap: { waiting_ped: 'wait.ped' } }).productTermsFor({ fssVersionId: hiddenVersion, currentDocumentSha256s: [hex('a')] });
  assert.deepEqual(hidden.hidden, { staleSha: 0, oldCatalogue: 1, unknownTermKey: 1, unmappedReviewed: 1 });
  assert.deepEqual(hidden.terms.map(term => [term.termKey, term.source]), [['wait.ped', 'reviewed']]);
  // Under the default empty map every reviewed row is hidden.
  const defaultMap = await repo.productTermsFor({ fssVersionId: hiddenVersion, currentDocumentSha256s: [hex('a')] });
  assert.deepEqual(defaultMap.terms, []);
  assert.deepEqual(defaultMap.hidden, { staleSha: 0, oldCatalogue: 1, unknownTermKey: 1, unmappedReviewed: 2 });
});

test('fix F4: two concurrent replaceReads on one group: one wins, the other is group_changed, one current set remains', opts, async t => {
  const { db } = await freshDatabase(t);
  const repo = repoFor(db);
  let conflicts = 0;
  // The race is timing dependent, so retry on fresh groups until one overlap is seen; every attempt must still end with exactly one current set.
  for (let attempt = 0; attempt < 8 && conflicts === 0; attempt += 1) {
    const stored = { fss_version_id: `synthetic-version-race-${attempt}` };
    const outcomes = await Promise.allSettled([
      repo.replaceReads({ rows: group({ ...stored, value_json: MONTHS(24) }), batch: 'race-a' }),
      repo.replaceReads({ rows: group({ ...stored, value_json: MONTHS(12) }), batch: 'race-b' }),
    ]);
    for (const outcome of outcomes) {
      if (outcome.status === 'rejected') {
        assert.equal(outcome.reason.code, 'PRODUCT_TERMS_INVALID');
        assert.equal(outcome.reason.reason, 'group_changed');
        conflicts += 1;
      }
    }
    assert.equal(outcomes.filter(outcome => outcome.status === 'fulfilled').length + conflicts, 2);
    const current = await db.many('SELECT read_batch FROM product_term_reads WHERE fss_version_id = ? AND superseded_at IS NULL', [stored.fss_version_id]);
    assert.equal(current.length, 3);
    assert.equal(new Set(current.map(row => row.read_batch)).size, 1);
  }
  assert.ok(conflicts >= 1, 'an overlapping write was seen');
});

test('fix F5: the catalogue filter and the row cap apply in SQL; old-catalogue rows are only counted', opts, async t => {
  const { db } = await freshDatabase(t);
  const repo = repoFor(db);
  await repo.recordReads({ rows: [read()], batch: 'current' });
  await insertRaw(db, rawRow({ id: 'ptr-old-1', catalogue_version: 'policy-terms/v0' }));
  await insertRaw(db, rawRow({ id: 'ptr-old-2', catalogue_version: 'policy-terms/v0', term_key: 'wait.initial' }));
  const result = await repo.productTermsFor({ fssVersionId: VERSION, currentDocumentSha256s: [hex('a')] });
  assert.deepEqual([result.terms.map(term => term.termKey), result.truncated, result.hidden.oldCatalogue], [['wait.ped'], false, 2]);
  // Over the cap: the whole answer is refused, never a partial list.
  const cap = (TERM_KEYS.length * 3 + REGULATOR_TERM_KEYS.length) * 20;
  const capVersion = 'synthetic-version-cap';
  await db.run(`INSERT INTO product_term_reads (id, fss_version_id, document_sha256, term_key, status, trust, reader, agree_count, guard_flags, value_json, headline, conditions, exceptions,
      page_number, page_sha256, quote, char_start, char_end, catalogue_version, read_hash, read_batch, created_at)
    SELECT 'cap-' || n, ?, ?, 'cover.t' || n, 'covered', 'unknown', 'rule', 1, '{}', CAST(? AS jsonb), false, '{}', '{}', 1, ?, ?, 0, CAST(? AS integer), ?, ?, 'cap-batch', ?
    FROM generate_series(1, CAST(? AS integer)) AS n`,
  [capVersion, hex('a'), JSON.stringify(NONE), hex('b'), QUOTE, QUOTE.length, TERM_CATALOGUE_VERSION, hex('c'), at, cap + 1]);
  const capped = await repo.productTermsFor({ fssVersionId: capVersion, currentDocumentSha256s: [hex('a')] });
  assert.deepEqual([capped.terms, capped.truncated, capped.oldCatalogue], [[], true, 0]);
});

test('fix F6: scope_note and condition items are counted in code points', opts, async t => {
  const { db } = await freshDatabase(t);
  const repo = repoFor(db);
  const emoji200 = '\u{1F600}'.repeat(200);
  assert.deepEqual(await repo.recordReads({ rows: [read({ scope_note: emoji200, conditions: [emoji200], exceptions: [emoji200] })], batch: 'emoji' }), { inserted: 1, repeated: 0 });
  assert.equal((await db.one('SELECT scope_note FROM product_term_reads')).scope_note, emoji200);
});

test('fix F7: per-row agreement inside one call', opts, async t => {
  const { db } = await freshDatabase(t);
  const repo = repoFor(db);
  const split = (counts, trust = 'conflicting', version = 'synthetic-version-split') => [
    read({ fss_version_id: version, reader: 'rule', agree_count: counts[0], trust, value_json: MONTHS(36) }),
    read({ fss_version_id: version, reader: 'model_a', agree_count: counts[1], trust, value_json: MONTHS(36) }),
    read({ fss_version_id: version, reader: 'model_b', agree_count: counts[2], trust, value_json: MONTHS(24) }),
  ];
  await refused(repo.recordReads({ rows: split([2, 2, 2]), batch: 'b1' }), 'group_mixed');
  await refused(repo.recordReads({ rows: split([3, 3, 3]), batch: 'b1' }), 'group_mixed');
  await refused(repo.recordReads({ rows: split([2, 2, 1]).map((row, index) => (index === 0 ? { ...row, trust: 'unknown' } : row)), batch: 'b1' }), 'group_mixed');
  assert.equal(await total(db), 0);
  assert.deepEqual(await repo.recordReads({ rows: split([2, 2, 1]), batch: 'b1' }), { inserted: 3, repeated: 0 });
  assert.deepEqual(await repo.recordReads({ rows: split([2, 2, 1]), batch: 'b2' }), { inserted: 0, repeated: 3 });
  const agreeing = [read({ fss_version_id: 'synthetic-version-pair', reader: 'rule', agree_count: 1 }), read({ fss_version_id: 'synthetic-version-pair', reader: 'model_a', agree_count: 1 })];
  await refused(repo.recordReads({ rows: agreeing, batch: 'b1' }), 'group_mixed');
  assert.deepEqual(await repo.recordReads({ rows: group({ fss_version_id: 'synthetic-version-full' }), batch: 'b1' }), { inserted: 3, repeated: 0 });
});

// ---- W3e: regulator-standard row (migration 098) ------------------------------------------------------------------------------------
const exclusionRead = (overrides = {}) => read({ term_key: 'excl.18', status: 'not_covered', value_json: NONE, headline: false, ...overrides });
const regulatorRead = (overrides = {}) => exclusionRead({ trust: REGULATOR_TRUST, reader: REGULATOR_READER, agree_count: 1, headline: true, ...overrides });

test('W1: one group may hold model reads and one irdai_match row; the shared-trust and agreement rules skip the irdai_match member', opts, async t => {
  const { db } = await freshDatabase(t);
  const repo = repoFor(db);
  const rows = [
    ...TERM_READERS.map(reader => exclusionRead({ reader, agree_count: 3 })),
    regulatorRead(),
  ];
  assert.deepEqual(await repo.recordReads({ rows, batch: 'w1' }), { inserted: 4, repeated: 0 });
  assert.deepEqual(await repo.recordReads({ rows, batch: 'w1' }), { inserted: 0, repeated: 4 });
  const stored = await db.many("SELECT reader, trust FROM product_term_reads WHERE term_key = 'excl.18' ORDER BY reader");
  assert.deepEqual(stored.map(row => [row.reader, row.trust]), [['irdai_match', REGULATOR_TRUST], ['model_a', 'extracted_unverified'], ['model_b', 'extracted_unverified'], ['rule', 'extracted_unverified']]);
  // The other members are still checked among themselves: two machine trusts in one group stay refused.
  const mixed = [exclusionRead({ reader: 'rule', agree_count: 2, trust: 'unknown' }), exclusionRead({ reader: 'model_a', agree_count: 2 }), regulatorRead({ fss_version_id: 'synthetic-version-mixed' })];
  await assert.rejects(repo.recordReads({ rows: mixed.map(row => ({ ...row, fss_version_id: 'synthetic-version-mixed' })), batch: 'w1' }), error => error.code === 'PRODUCT_TERMS_INVALID' && error.reason === 'group_mixed');
  // Reader distinctness still covers every member: two irdai_match rows in one group are refused.
  await assert.rejects(repo.recordReads({ rows: [regulatorRead({ fss_version_id: 'synthetic-version-two' }), regulatorRead({ fss_version_id: 'synthetic-version-two' })], batch: 'w1' }), error => error.reason === 'group_mixed');
});

test('W2: a machine row claiming the regulator trust or the irdai_match reader, or a regulator row out of shape, is refused as trust', opts, async t => {
  const { db } = await freshDatabase(t);
  const repo = repoFor(db);
  const refusedAsTrust = row => assert.rejects(repo.recordReads({ rows: [row], batch: 'w2' }), error => error.code === 'PRODUCT_TERMS_INVALID' && error.reason === 'trust');
  await refusedAsTrust(exclusionRead({ trust: REGULATOR_TRUST, reader: 'rule' }));
  await refusedAsTrust(exclusionRead({ trust: 'extracted_unverified', reader: REGULATOR_READER }));
  await refusedAsTrust(regulatorRead({ term_key: 'cover.ayush', status: 'covered', value_json: NONE }));
  await refusedAsTrust(regulatorRead({ term_key: 'excl.01' }));
  await refusedAsTrust(regulatorRead({ status: 'covered' }));
  await refusedAsTrust(regulatorRead({ headline: false }));
  await refusedAsTrust(regulatorRead({ agree_count: 2 }));
  await refusedAsTrust(regulatorRead({ guard_flags: ['waiver_line'] }));
  await refusedAsTrust(regulatorRead({ headline: false, conditions: ['only after the first year'] }));
  await refusedAsTrust(regulatorRead({ headline: false, exceptions: ['except accidents'] }));
  assert.equal(await total(db), 0);
  await repo.recordReads({ rows: [regulatorRead()], batch: 'w2' });
  assert.equal(await total(db), 1);
});

test('E2a: a current read of a related cover term (maternity covered) makes the regulator excl.18 term conflicting, never plain', opts, async t => {
  const { db } = await freshDatabase(t);
  const repo = repoFor(db);
  await repo.recordReads({ rows: [regulatorRead()], batch: 'e2a' });
  const termFor = async () => (await repo.productTermsFor({ fssVersionId: VERSION, currentDocumentSha256s: [hex('a')] })).terms.find(term => term.termKey === 'excl.18');
  assert.deepEqual([(await termFor()).plainAnswer, (await termFor()).source], [true, 'regulator']);
  await repo.recordReads({ rows: [read({ term_key: 'cover.maternity', status: 'covered', value_json: NONE, headline: false })], batch: 'e2a-2' });
  const term = await termFor();
  assert.deepEqual([term.plainAnswer, term.trust, term.source], [false, 'conflicting', 'read']);
  // A related read that agrees there is no cover (not stated) leaves the regulator answer plain.
  const { db: other } = await freshDatabase(t);
  const otherRepo = repoFor(other);
  await otherRepo.recordReads({ rows: [regulatorRead(), read({ term_key: 'cover.maternity', status: 'not_stated', value_json: NONE, headline: false })], batch: 'e2a-3' });
  const plain = (await otherRepo.productTermsFor({ fssVersionId: VERSION, currentDocumentSha256s: [hex('a')] })).terms.find(item => item.termKey === 'excl.18');
  assert.equal(plain.plainAnswer, true);
});

test('E2b: a reviewed row mapped to a related cover term makes the regulator excl.18 term conflicting', opts, async t => {
  const { db } = await freshDatabase(t);
  const repo = repoFor(db, { reviewedKeyMap: { waiting_ped: 'cover.maternity' } });
  await repo.recordReads({ rows: [regulatorRead()], batch: 'e2b' });
  await insertReviewed(db, reviewedRow({ fact_key: 'waiting_ped' }));
  const term = (await repo.productTermsFor({ fssVersionId: VERSION, currentDocumentSha256s: [hex('a')] })).terms.find(item => item.termKey === 'excl.18');
  assert.deepEqual([term.plainAnswer, term.trust], [false, 'conflicting']);
});
