// Agreement for product term reads (TPR S1, W3 B2): per-row agree_count, one trust per group, the union of guard flags, one row per reader per term, revalidation,
// and the W2 column row shape (proved against the real repository validator with a database that must never be reached). Synthetic text only.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { GUARD_FLAGS, TERM_CATALOGUE_VERSION } from '../src/contracts/policy-terms.js';
import { parsePack } from '../src/integrations/insurance-data/schemas.js';
import { ProductTermRepository } from '../src/backend/repositories/product-term-repository.js';
import { agree } from '../src/features/policy-record/product-read/agree.js';
import { checkRow } from '../src/features/policy-record/product-read/anchor-check.js';
import { buildRawPack } from './fixtures/product-wordings/index.mjs';

const PRODUCT = { product_id: 'syn-prod-x', product_name: 'SYN X', insurer_id: 'syn-ins-x', insurer_name: 'SYN Insurer Limited', line_of_business: 'health' };
const VERSION = { version_id: 'syn-ver-x-1', wording_version: 'syn-wording-1', effective_from: '2026-01-01' };
const MP = (...texts) => parsePack(buildRawPack({
  product: PRODUCT, version: VERSION, facts: [],
  documents: [{ document_id: 'syn-doc-x', pages: texts.map((text, index) => ({ page_number: index + 1, text })) }],
}));
const FSS = 'syn-ver-x-1';
const PED_MONTHS = value => ({ kind: 'months', n: value, unit: 'months', per: null });

// A checked row for wait.ped, produced by checkRow itself so the provenance is real.
const wait = (pack, reader, months, page = 1) => {
  const quote = `Pre-existing diseases: ${months} months`;
  const outcome = checkRow({ reader, term_key: 'wait.ped', status: 'covered_after_wait', value_kind: 'months', value_text: `${months} months`, per: null, conditions: [], page_number: page, quote }, { document: pack.documents[0], fssVersionId: FSS });
  assert.ok(outcome.row, JSON.stringify(outcome));
  return outcome.row;
};
const run = (pack, rows) => agree(rows, { fssVersionId: FSS, documentSha256: pack.documents[0].sha256 });

test('E9: model_a 36 months and the rule reader (3 years, printed as 36 months) agree: both rows agree_count 2, extracted_unverified', () => {
  const pack = MP('Pre-existing diseases: 36 months');
  const result = run(pack, [wait(pack, 'model_a', 36), { ...wait(pack, 'model_a', 36), reader: 'rule' }]);
  assert.equal(result.groups.length, 1);
  assert.deepEqual(result.groups[0].rows.map(item => [item.reader, item.agree_count, item.trust]), [['rule', 2, 'extracted_unverified'], ['model_a', 2, 'extracted_unverified']]);
  assert.deepEqual(result.groups[0].rows[0].value_json, PED_MONTHS(36));
});

test('E10: two anchored but different answers are conflicting with agree_count 1 on both rows', () => {
  const pack = MP('Pre-existing diseases: 24 months', 'Pre-existing diseases: 36 months');
  const result = run(pack, [wait(pack, 'model_a', 24, 1), wait(pack, 'model_b', 36, 2)]);
  assert.deepEqual(result.groups[0].rows.map(item => [item.reader, item.agree_count, item.trust]), [['model_a', 1, 'conflicting'], ['model_b', 1, 'conflicting']]);
  assert.equal(result.stats.conflicting, 1);
});

test('X9: 2 against 1 stores 2, 2, 1; every row is conflicting; the flag union is the same on all three and in GUARD_FLAGS order', () => {
  const pack = MP('Pre-existing diseases: 36 months', 'Pre-existing diseases: 24 months');
  const rule = { ...wait(pack, 'model_a', 36), reader: 'rule', guard_flags: ['narrowing_line'] };
  const modelA = { ...wait(pack, 'model_a', 36), guard_flags: ['exception_list', 'waiver_line'] };
  const modelB = wait(pack, 'model_b', 24, 2);
  const { groups } = run(pack, [modelB, modelA, rule]);
  assert.deepEqual(groups[0].rows.map(item => [item.reader, item.agree_count]), [['rule', 2], ['model_a', 2], ['model_b', 1]]);
  for (const item of groups[0].rows) {
    assert.equal(item.trust, 'conflicting');
    assert.deepEqual(item.guard_flags, ['waiver_line', 'exception_list', 'narrowing_line']);
    assert.notEqual(item.trust, 'reviewed');
  }
  assert.deepEqual(groups[0].rows[0].guard_flags, GUARD_FLAGS.filter(flag => groups[0].rows[0].guard_flags.includes(flag)));
});

test('E11: a reader that answers two ways drops out of the term (self_conflict); the other reader keeps its row with agree_count 1', () => {
  const pack = MP('Pre-existing diseases: 24 months', 'Pre-existing diseases: 36 months');
  const result = run(pack, [wait(pack, 'model_a', 24, 1), wait(pack, 'model_a', 36, 2), wait(pack, 'model_b', 36, 2)]);
  assert.deepEqual(result.dropped, [{ reason: 'self_conflict', term_key: 'wait.ped', reader: 'model_a' }]);
  assert.deepEqual(result.groups[0].rows.map(item => [item.reader, item.agree_count, item.trust]), [['model_b', 1, 'extracted_unverified']]);
});

test('E11 twin: the same answer twice from one reader keeps the first in document order and counts the reader once', () => {
  const pack = MP('Pre-existing diseases: 36 months', 'Pre-existing diseases: 36 months');
  const early = wait(pack, 'model_a', 36, 1);
  const late = wait(pack, 'model_a', 36, 2);
  const result = run(pack, [late, early]);
  assert.deepEqual(result.dropped, [{ reason: 'reader_duplicate', term_key: 'wait.ped', reader: 'model_a' }]);
  assert.equal(result.groups[0].rows.length, 1);
  assert.deepEqual([result.groups[0].rows[0].page_number, result.groups[0].rows[0].agree_count], [1, 1]);
});

test('E17: one reader three times gives one row with agree_count 1; one model plus one rule row gives agree_count 2 on both', () => {
  const pack = MP('Pre-existing diseases: 36 months');
  const same = wait(pack, 'model_a', 36);
  const three = run(pack, [same, { ...same }, { ...same }]);
  assert.deepEqual(three.groups[0].rows.map(item => [item.agree_count, item.trust]), [[1, 'extracted_unverified']]);
  assert.equal(three.groups[0].rows.length, 1);
  const pair = run(pack, [same, { ...same, reader: 'rule' }]);
  assert.deepEqual(pair.groups[0].rows.map(item => item.agree_count), [2, 2]);
});

test('X10: a row that fails W1 under the group figures leaves the group, and what is left is counted again', () => {
  const pack = MP('Pre-existing diseases: 36 months');
  const good = wait(pack, 'model_a', 36);
  const broken = { ...wait(pack, 'model_b', 36), value: { kind: 'months', n: 36.5, unit: 'months', per: null } };
  const result = run(pack, [good, broken]);
  assert.deepEqual(result.dropped, [{ reason: 'group_revalidated', term_key: 'wait.ped', reader: 'model_b' }]);
  assert.deepEqual(result.groups[0].rows.map(item => [item.reader, item.agree_count, item.trust]), [['model_a', 1, 'extracted_unverified']]);
  const allBroken = run(pack, [broken]);
  assert.deepEqual(allBroken.groups, []);
});

test('the answer key ignores guard flags but not conditions: a conditioned row never agrees with a plain row', () => {
  const pack = MP('Pre-existing diseases: 36 months');
  const plain = wait(pack, 'model_a', 36);
  const flagged = { ...wait(pack, 'model_b', 36), guard_flags: ['negation_near'] };
  assert.deepEqual(run(pack, [plain, flagged]).groups[0].rows.map(item => item.agree_count), [2, 2]);
  const conditioned = { ...wait(pack, 'model_b', 36), conditions: { plan_variant: 'Silver' } };
  const split = run(pack, [plain, conditioned]);
  assert.deepEqual(split.groups[0].rows.map(item => [item.agree_count, item.trust, item.headline]), [[1, 'conflicting', true], [1, 'conflicting', false]]);
  assert.deepEqual(split.groups[0].rows[1].conditions, ['plan_variant="Silver"']);
});

test('the W2 column row: exact fields, headline only without flags or conditions, a deterministic batch, and the real repository validator accepts it', async () => {
  const pack = MP('Pre-existing diseases: 36 months');
  const result = run(pack, [wait(pack, 'model_a', 36), { ...wait(pack, 'model_a', 36), reader: 'rule', guard_flags: ['narrowing_line'] }]);
  const expectedBatch = `ptr-${createHash('sha256').update(`${FSS}\n${pack.documents[0].sha256}\n${TERM_CATALOGUE_VERSION}`).digest('hex').slice(0, 24)}`;
  assert.equal(result.batch, expectedBatch);
  assert.equal(result.groups[0].batch, expectedBatch);
  const [rule, modelA] = result.groups[0].rows;
  assert.deepEqual(Object.keys(modelA).sort(), [
    'agree_count', 'catalogue_version', 'char_end', 'char_start', 'conditions', 'document_sha256', 'exceptions', 'fss_version_id', 'guard_flags', 'headline', 'page_number',
    'page_sha256', 'quote', 'quote2', 'reader', 'scope_note', 'status', 'term_key', 'trust', 'value_json',
  ]);
  assert.deepEqual([modelA.catalogue_version, modelA.exceptions, modelA.scope_note, modelA.quote2, modelA.fss_version_id], [TERM_CATALOGUE_VERSION, [], null, null, FSS]);
  assert.equal(modelA.headline, false, 'the union carries narrowing_line');
  assert.equal(rule.headline, false);
  const clean = run(pack, [wait(pack, 'model_a', 36)]).groups[0].rows[0];
  assert.equal(clean.headline, true);
  const unreachable = new Error('the database must not be reached');
  const repository = new ProductTermRepository({ run: async () => { throw unreachable; }, many: async () => { throw unreachable; }, one: async () => { throw unreachable; }, transaction: async () => { throw unreachable; } });
  for (const rows of [result.groups[0].rows, [clean]]) {
    await assert.rejects(repository.recordReads({ rows, batch: result.batch }), error => error === unreachable, 'validation passed and the write was attempted');
  }
});

test('agreement is per document and per term: two terms make two groups, and an empty input makes none', () => {
  const pack = MP('Pre-existing diseases: 36 months\nGrace period: 30 days');
  const grace = checkRow({ reader: 'model_a', term_key: 'admin.grace', status: 'covered_with_limit', value_kind: 'days', value_text: '30 days', per: null, conditions: [], page_number: 1, quote: 'Grace period: 30 days' }, { document: pack.documents[0], fssVersionId: FSS });
  assert.ok(grace.row);
  const result = run(pack, [grace.row, wait(pack, 'model_a', 36)]);
  assert.deepEqual(result.groups.map(group => group.termKey).sort(), ['admin.grace', 'wait.ped']);
  assert.deepEqual(result.stats.agree, { 1: 2, 2: 0, 3: 0 });
  assert.deepEqual(run(pack, []).groups, []);
});
