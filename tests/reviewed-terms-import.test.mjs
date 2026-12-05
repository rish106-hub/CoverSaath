import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { ReferenceCacheRepository } from '../src/backend/repositories/reference-cache-repository.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { runImporter } from '../scripts/reviewed-terms/import.mjs';
import { collapse, reviewHashOf, sha256 } from '../scripts/reviewed-terms/lib.mjs';

// Reviewed terms importer (T3): one refusal row per check, happy paths for every mode. Synthetic data only: no real UIN, quote or product name.

const opts = postgresTestOptions();
const hex = character => character.repeat(64);
const VERSION = 'synthetic-version-1';
const DOCUMENT_SHA = hex('d');
const UIN = 'SYNTHUIN0001';
const PAGE_ONE_CHUNKS = ['Synthetic cover wording. The synthetic pre-existing', 'waiting period is 3 years from inception.'];
const PAGE_TWO_CHUNKS = ['Synthetic maternity cover is not payable under this synthetic plan.'];
const PAGE_THREE_CHUNKS = [];
const pageHash = chunks => sha256(chunks.join('\n'));
const PAGE_SHA = { 1: pageHash(PAGE_ONE_CHUNKS), 2: pageHash(PAGE_TWO_CHUNKS), 3: hex('3') };

function packBody({ documentSha = DOCUMENT_SHA, versionId = VERSION } = {}) {
  const chunk = (page, index, text) => ({ id: `doc-synth-1:p${page}:c${index}`, documentId: 'doc-synth-1', pageNumber: page, text });
  return {
    packVersion: 'synthetic', product: { productId: 'product-synth' }, version: { versionId },
    documents: [{ documentId: 'doc-synth-1', sha256: documentSha, pages: [1, 2, 3].map(pageNumber => ({ pageNumber, contentSha256: PAGE_SHA[pageNumber] })) }],
    chunks: [...PAGE_ONE_CHUNKS.map((text, index) => chunk(1, index, text)), ...PAGE_TWO_CHUNKS.map((text, index) => chunk(2, index, text))],
  };
}

async function cachePack(db, body = packBody()) {
  await new ReferenceCacheRepository(db).put({ key: packCacheKey('pages', VERSION), body, signature: signatureFor(body) });
}

const header = { format: 'reviewed-terms-approved/v1', uin: UIN, fss_version_id: VERSION, document_sha256: DOCUMENT_SHA };
function fact(overrides = {}) {
  const base = {
    key: 'waiting_ped', value: { days: 1095 }, headline: true, conditions: [], exceptions: [], scope_note: null, page: 1, page_sha256: PAGE_SHA[1],
    quote: 'Synthetic cover wording. The synthetic pre-existing', quote2: 'waiting period is 3 years from inception.', reviewed_by: 'owner', reviewed_at: '2026-12-05T10:00:00.000Z',
    ...overrides,
  };
  return { ...base, review_hash: overrides.review_hash ?? reviewHashOf(header, base) };
}
const maternityFact = (overrides = {}) => fact({
  key: 'maternity_covered', value: { value: false }, page: 2, page_sha256: PAGE_SHA[2], quote: 'Synthetic maternity cover is not payable', quote2: null, ...overrides,
});

function approvedDir(t, files) {
  const directory = mkdtempSync(join(tmpdir(), 'reviewed-terms-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  files.forEach((file, index) => writeFileSync(join(directory, `file-${index}.json`), JSON.stringify(file)));
  return directory;
}
const approvedFile = (facts, overrides = {}) => ({ ...header, ...overrides, facts });

async function run(db, argv, now = new Date('2026-12-05T10:30:00Z')) {
  const lines = [];
  const code = await runImporter({ argv, database: db, now, out: line => lines.push(line) });
  return { code, lines, text: lines.join('\n') };
}
const countRows = db => db.one('SELECT count(*)::int AS n FROM reviewed_product_terms').then(row => row.n);

async function assertRefused(t, factOverrides, expectedCheck, { packOverrides, fileOverrides, build } = {}) {
  const { db } = await freshDatabase(t);
  await cachePack(db, packOverrides ?? packBody());
  const target = build ? build() : fact(factOverrides);
  const directory = approvedDir(t, [approvedFile([target], fileOverrides)]);
  const result = await run(db, ['--apply', directory]);
  assert.equal(result.code, 1);
  assert.match(result.text, new RegExp(`check=${expectedCheck}`));
  assert.equal(await countRows(db), 0);
}

test('refuses a fact that is not owner reviewed', opts, t => assertRefused(t, { reviewed_by: 'drafter' }, 'not_owner_reviewed'));
test('refuses a review hash that does not match the core', opts, t => assertRefused(t, { review_hash: hex('0') }, 'review_hash_mismatch'));
test('refuses a changed value under an old hash', opts, t => assertRefused(t, {}, 'review_hash_mismatch', { build: () => ({ ...fact(), value: { days: 730 } }) }));
test('refuses a quote that is not on the rebuilt page', opts, t => assertRefused(t, { quote: 'Synthetic words that the page never printed' }, 'quote_not_on_page'));
test('refuses a second quote that is not on the page', opts, t => assertRefused(t, { quote2: 'a second synthetic line the page never printed' }, 'quote_not_on_page'));
test('refuses a page that has no chunks', opts, t => assertRefused(t, { page: 3, page_sha256: PAGE_SHA[3] }, 'page_without_chunks'));
test('refuses a document sha that the cached pack does not hold', opts, t => assertRefused(t, {}, 'document_sha_mismatch', { packOverrides: packBody({ documentSha: hex('e') }) }));
test('refuses a page sha that differs from the cached page', opts, t => assertRefused(t, { page_sha256: hex('9') }, 'page_sha_mismatch'));
test('refuses when the quote does not hold the value', opts, t => assertRefused(t, { value: { days: 730 } }, 'quote_lacks_value'));
test('refuses a headline with exceptions', opts, t => assertRefused(t, { exceptions: ['synthetic exception'] }, 'headline_with_exceptions'));
test('refuses a key that is not a product term', opts, t => assertRefused(t, { key: 'sum_insured', value: { amountMinor: 100, currency: 'INR' } }, 'key_not_product_term'));
test('refuses a key outside the registry', opts, t => assertRefused(t, { key: 'synthetic_unknown_key' }, 'key_not_in_registry'));
test('refuses a value that is not valid for its type', opts, t => assertRefused(t, { value: { days: 'three years' } }, 'value_invalid'));
test('FU1-1 refuses a quote of 201 characters', opts, t => assertRefused(t, { quote: 'q'.repeat(201) }, 'shape'));
test('FU1-2 refuses a second quote of 2 characters', opts, t => assertRefused(t, { quote2: 'ab' }, 'shape'));
test('FU1-3 refuses a second quote of 201 characters', opts, t => assertRefused(t, { quote2: 'q'.repeat(201) }, 'shape'));
test('FU1-4 refuses a scope note of 301 characters and accepts 300', opts, async t => {
  await assertRefused(t, { scope_note: 's'.repeat(301) }, 'shape');
  const { db } = await freshDatabase(t);
  await cachePack(db);
  const result = await run(db, ['--apply', approvedDir(t, [approvedFile([fact({ scope_note: 's'.repeat(300) })])])]);
  assert.equal(result.code, 0, result.text);
  assert.equal(await countRows(db), 1);
});
test('FU1-5 refuses a page sha that is not 64 hex characters', opts, t => assertRefused(t, { page_sha256: 'zz' }, 'shape'));
test('FU1-6 refuses the same key twice in one file', opts, async t => {
  const { db } = await freshDatabase(t);
  await cachePack(db);
  const result = await run(db, ['--apply', approvedDir(t, [approvedFile([fact(), fact()])])]);
  assert.equal(result.code, 1);
  assert.match(result.text, /key=waiting_ped check=duplicate_key/);
  assert.equal(await countRows(db), 0);
});

test('refuses every fact when the pack is not cached', opts, async t => {
  const { db } = await freshDatabase(t);
  const directory = approvedDir(t, [approvedFile([fact()])]);
  const result = await run(db, ['--apply', directory]);
  assert.equal(result.code, 1);
  assert.match(result.text, /check=pack_missing/);
});

test('one bad fact writes nothing, not even the good ones or a good file', opts, async t => {
  const { db } = await freshDatabase(t);
  await cachePack(db);
  const goodFile = approvedFile([fact()]);
  const badFile = approvedFile([maternityFact(), maternityFact({ reviewed_by: 'drafter' })], { fss_version_id: VERSION });
  const result = await run(db, ['--apply', approvedDir(t, [goodFile, badFile])]);
  assert.equal(result.code, 1);
  assert.equal(await countRows(db), 0);
  assert.match(result.text, /written=0/);
});

test('a quote that spans a chunk boundary is accepted', opts, async t => {
  const { db } = await freshDatabase(t);
  await cachePack(db);
  const spanning = fact({ quote: 'The synthetic pre-existing waiting period is 3 years', quote2: null });
  const result = await run(db, ['--apply', approvedDir(t, [approvedFile([spanning])])]);
  assert.equal(result.code, 0, result.text);
  assert.equal(await countRows(db), 1);
});

test('dry run prints counts and writes nothing', opts, async t => {
  const { db } = await freshDatabase(t);
  await cachePack(db);
  const directory = approvedDir(t, [approvedFile([fact(), maternityFact()])]);
  const result = await run(db, [directory]);
  assert.equal(result.code, 0);
  assert.equal(result.text, 'dry-run files=1 would_insert=2 would_supersede=0 unchanged=0');
  assert.equal(await countRows(db), 0);
});

test('apply inserts rows with the hash id and the dated batch, and a rerun of the same file changes nothing', opts, async t => {
  const { db } = await freshDatabase(t);
  await cachePack(db);
  const ped = fact();
  const directory = approvedDir(t, [approvedFile([ped, maternityFact()])]);
  const result = await run(db, ['--apply', directory]);
  assert.equal(result.code, 0);
  assert.equal(result.text, 'applied files=1 inserted=2 superseded=0 unchanged=0');
  const row = await db.one('SELECT id, import_batch, headline, fact_key, value_json FROM reviewed_product_terms WHERE fact_key = ?', ['waiting_ped']);
  assert.equal(row.id, `rpt_${ped.review_hash.slice(0, 24)}`);
  assert.equal(row.import_batch, `${UIN}-202612051030`);
  assert.deepEqual(row.value_json, { days: 1095 });
  const again = await run(db, ['--apply', directory]);
  assert.equal(again.code, 0);
  assert.equal(again.text, 'applied files=1 inserted=0 superseded=0 unchanged=2');
  assert.equal(await countRows(db), 2);
});

test('a changed review supersedes the current row and keeps the old one', opts, async t => {
  const { db } = await freshDatabase(t);
  await cachePack(db);
  await run(db, ['--apply', approvedDir(t, [approvedFile([fact()])])]);
  const changed = fact({ headline: false, conditions: ['synthetic condition'] });
  const result = await run(db, ['--apply', approvedDir(t, [approvedFile([changed])])], new Date('2026-12-06T09:00:00Z'));
  assert.equal(result.code, 0, result.text);
  assert.equal(result.text, 'applied files=1 inserted=1 superseded=1 unchanged=0');
  const rows = await db.many('SELECT headline, superseded_at FROM reviewed_product_terms ORDER BY created_at, headline DESC');
  assert.equal(rows.length, 2);
  assert.equal(rows.filter(row => row.superseded_at === null).length, 1);
});

test('retire stamps the batch, and a retired review is not imported again', opts, async t => {
  const { db } = await freshDatabase(t);
  await cachePack(db);
  const directory = approvedDir(t, [approvedFile([fact()])]);
  await run(db, ['--apply', directory]);
  const retired = await run(db, ['--retire', `${UIN}-202612051030`]);
  assert.deepEqual([retired.code, retired.text], [0, 'retire rows=1']);
  assert.equal((await db.one('SELECT count(*)::int AS n FROM reviewed_product_terms WHERE superseded_at IS NULL')).n, 0);
  const again = await run(db, ['--apply', directory]);
  assert.equal(again.code, 1);
  assert.match(again.text, /check=already_retired/);
});

test('count prints current and served rows per file', opts, async t => {
  const { db } = await freshDatabase(t);
  await cachePack(db);
  const directory = approvedDir(t, [approvedFile([fact(), maternityFact({ headline: false, conditions: ['synthetic condition'] })])]);
  await run(db, ['--apply', directory]);
  const result = await run(db, ['--count', directory]);
  assert.deepEqual([result.code, result.text], [0, 'count file=1 current=2 served=1']);
});

test('preflight counts pages, sha matches, text matches and pages without chunks', opts, async t => {
  const { db } = await freshDatabase(t);
  await cachePack(db);
  const hashRow = (page, overrides = {}) => ({
    uin: UIN, versionId: VERSION, documentSha256: DOCUMENT_SHA, page, contentSha256: PAGE_SHA[page],
    collapsedTextSha256: sha256(collapse({ 1: PAGE_ONE_CHUNKS, 2: PAGE_TWO_CHUNKS, 3: [] }[page].join('\n'))), ...overrides,
  });
  const good = approvedDir(t, [[hashRow(1), hashRow(2)]]);
  const ok = await run(db, ['--preflight', good]);
  assert.deepEqual([ok.code, ok.text], [0, 'preflight version=1 pack=found pages=2 sha_match=2 text_match=2 no_chunks=0 ok']);
  const bad = approvedDir(t, [[hashRow(1), hashRow(2, { collapsedTextSha256: hex('0') }), hashRow(3)]]);
  const refused = await run(db, ['--preflight', bad]);
  assert.equal(refused.code, 1);
  assert.equal(refused.text, 'preflight version=1 pack=found pages=3 sha_match=3 text_match=1 no_chunks=1 refused');
});

test('output never holds a quote, a value text or the UIN', opts, async t => {
  const { db } = await freshDatabase(t);
  await cachePack(db);
  const directory = approvedDir(t, [approvedFile([fact(), maternityFact({ reviewed_by: 'drafter' })])]);
  const outputs = [(await run(db, [directory])).text, (await run(db, ['--apply', directory])).text, (await run(db, ['--count', directory])).text];
  for (const text of outputs) {
    assert.doesNotMatch(text, /Synthetic|synthetic|SYNTHUIN|waiting period/);
  }
  assert.match(outputs[0], /key=maternity_covered check=not_owner_reviewed/);
});

test('usage errors and an unreadable path refuse with exit 1', opts, async t => {
  const { db } = await freshDatabase(t);
  assert.equal((await run(db, [])).code, 1);
  assert.equal((await run(db, ['--apply', '--count', '/nonexistent'])).code, 1);
  assert.equal((await run(db, ['--apply', '/nonexistent-reviewed-terms-path'])).code, 1);
});

test('the command line refuses to start without a database url', () => {
  const result = spawnSync(process.execPath, ['scripts/reviewed-terms/import.mjs', '--count', '/nonexistent'], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /DATABASE_URL/);
});

test('FU1-7 skips an empty-facts file, refuses nothing, and applies the valid file', opts, async t => {
  const { db } = await freshDatabase(t);
  await cachePack(db);
  const directory = approvedDir(t, [approvedFile([]), approvedFile([fact()])]);
  const dry = await run(db, [directory]);
  assert.equal(dry.code, 0, dry.text);
  assert.match(dry.text, /skipped file=1 facts=0/);
  assert.doesNotMatch(dry.text, /refused/);
  assert.equal(await countRows(db), 0);
  const applied = await run(db, ['--apply', directory]);
  assert.equal(applied.code, 0, applied.text);
  assert.match(applied.text, /skipped file=1 facts=0/);
  assert.equal(await countRows(db), 1);
});
