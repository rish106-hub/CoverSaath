import test from 'node:test';
import assert from 'node:assert/strict';
import { ProductTermRepository } from '../src/backend/repositories/product-term-repository.js';
import { buildPolicyRecord } from '../src/features/policy-record/build-record.js';
import { decide } from '../src/features/policy-record/decide.js';
import { wordAnswer } from '../src/features/policy-record/word-answer.js';
import { TERM_CATALOGUE_VERSION } from '../src/contracts/policy-terms.js';

// W3e option (b): a regulator-standard row (trust 'regulator_standard', reader 'irdai_match') never becomes a term and never changes a verdict.
// It is served as a cited standard clause and printed as one fact sentence. In-memory database stub with the same call contract as
// scripts/live-run/v08-offline.mjs (one `many`, two `one`, then reviewedTerms.listCurrent). Synthetic values only. FOR LEGAL REVIEW.

const SHA = 'a'.repeat(64);
const PAGE_SHA = 'b'.repeat(64);
let serial = 0;
const row = (over = {}) => ({
  id: `00000000-0000-4000-8000-${String((serial += 1)).padStart(12, '0')}`, fss_version_id: 'fss-syn-1', document_sha256: SHA, term_key: 'excl.18',
  status: 'not_covered', trust: 'extracted_unverified', reader: 'model_a', agree_count: 1, guard_flags: [], value_json: { kind: 'none' }, headline: false,
  conditions: [], exceptions: [], scope_note: null, page_number: 9, page_sha256: PAGE_SHA, quote: 'SYN maternity clause quote', quote2: null,
  char_start: 0, char_end: 26, catalogue_version: TERM_CATALOGUE_VERSION, read_hash: 'c'.repeat(64), read_batch: 'w3c-syn', superseded_at: null,
  created_at: '2026-12-22T00:00:00.000Z', ...over,
});
const regulator = (over = {}) => row({ trust: 'regulator_standard', reader: 'irdai_match', headline: true, scope_note: 'IRDAI standard exclusion Excl18 (2019 guidelines), printed word for word.', ...over });

async function termsFor(rows, { shas = [SHA] } = {}) {
  const calls = [];
  const database = {
    async run() { throw new Error('read only'); },
    async many() { calls.push('many'); return rows; },
    async one() { calls.push('one'); return { total: 0 }; },
    async transaction(fn) { return fn(); },
  };
  const repository = new ProductTermRepository(database, { reviewedTerms: { async listCurrent() { calls.push('listCurrent'); return []; } } });
  const result = await repository.productTermsFor({ fssVersionId: 'fss-syn-1', currentDocumentSha256s: shas });
  return { result, calls, term: termKey => result.terms.find(term => term.termKey === termKey) };
}

test('RB1: a regulator row never becomes the term: the term equals the base term from the model read, the regulator row only ends the reads list', async () => {
  const machine = [row({ reader: 'model_a' }), row({ reader: 'model_b' })];
  const base = await termsFor(machine);
  const withClause = await termsFor([regulator(), ...machine]);
  const { reads: baseReads, ...baseTerm } = base.term('excl.18');
  const { reads, ...term } = withClause.term('excl.18');
  assert.deepEqual(term, baseTerm);
  assert.deepEqual([term.source, term.trust, term.plainAnswer], ['read', 'extracted_unverified', false]);
  assert.deepEqual(reads.map(read => read.reader), [...baseReads.map(read => read.reader), 'irdai_match']);
  // A disagreeing read keeps the base conflict logic: the regulator row adds no conflict of its own.
  const covered = await termsFor([regulator(), row({ status: 'covered', guard_flags: ['waiver_line'] })]);
  assert.equal(covered.term('excl.18').status, 'covered');
  assert.equal(covered.term('excl.18').plainAnswer, false);
});

test('RB2: a regulator-only key makes no term and gives one standard clause', async () => {
  const { result } = await termsFor([regulator()]);
  assert.deepEqual(result.terms, []);
  assert.deepEqual(result.standardClauses, [{ termKey: 'excl.18', code: 'Excl18', documentSha256: SHA, pageNumber: 9, quote: 'SYN maternity clause quote' }]);
});

test('RB3: the standard clause quote is cut at 160 characters', async () => {
  const long = 'x'.repeat(200);
  const { result } = await termsFor([regulator({ quote: long, char_end: 200 })]);
  assert.equal(result.standardClauses[0].quote.length, 160);
  const emoji = await termsFor([regulator({ quote: '\u{1F600}'.repeat(200), char_end: 200 })]);
  assert.equal([...emoji.result.standardClauses[0].quote].length, 160);
});

test('RB4: a malformed regulator row is not listed; clauses are sorted and only for the served document shas', async () => {
  const other = 'd'.repeat(64);
  const { result } = await termsFor([
    regulator({ term_key: 'excl.05', document_sha256: other }), regulator({ term_key: 'excl.18' }), regulator({ term_key: 'excl.05' }),
    regulator({ reader: 'model_a' }), regulator({ status: 'covered' }), regulator({ term_key: 'cover.ayush', status: 'not_covered' }),
  ], { shas: [SHA, other] });
  assert.deepEqual(result.standardClauses.map(clause => [clause.termKey, clause.documentSha256]), [['excl.05', SHA], ['excl.05', other], ['excl.18', SHA]]);
});

test('RB5: no regulator row gives an empty list, the truncated path gives an empty list, and the queries are unchanged', async () => {
  const none = await termsFor([row()]);
  assert.deepEqual(none.result.standardClauses, []);
  assert.deepEqual(none.calls, ['many', 'one', 'one', 'listCurrent']);
  const same = await termsFor([regulator(), row()]);
  assert.deepEqual(same.calls, ['many', 'one', 'one', 'listCurrent']);
  const rows = Array.from({ length: 5000 }, () => regulator());
  const truncated = await termsFor(rows);
  assert.equal(truncated.result.truncated, true);
  assert.deepEqual(truncated.result.standardClauses, []);
});

// ---- record, engine and wording ----
const HOLDING = Object.freeze({ id: 'h-syn-1', policyId: 'p-syn-1', documentId: 'd-syn-1' });
const MEMBER = { id: 'hm-self', memberId: 'mem-self', state: 'confirmed', source: 'read', relationPrinted: 'self', relationToOwner: 'self', insuredSince: '2020-01-01', ageBand: null, listedConditions: { ids: [], raw: [] }, page: 1 };
const FORM = Object.freeze({
  ask: 'is_covered', term_keys: ['excl.18'], item: { category: 'none', text: '' }, member: 'self', holding: 'all', setting: 'unspecified',
  confidence: 'high', signals: { negation: false, full_ask: false, amount_named: false },
});
const record = productTerms => buildPolicyRecord({ holding: HOLDING, memoryFacts: [], members: [MEMBER], productTerms });
const T0 = '2026-12-22';

test('RC1: the record carries standardClauses on its product; an unlinked record adds nothing; a non-array list becomes []', async () => {
  const { result } = await termsFor([regulator(), row()]);
  assert.deepEqual(record(result).product.standardClauses, result.standardClauses);
  assert.equal(Object.hasOwn(record(null).product, 'standardClauses'), false);
  assert.deepEqual(record({ ...result, standardClauses: 'x' }).product.standardClauses, []);
});

test('RC2: the engine answer with and without the clause differs only in notes; the note carries code, page and quote', async () => {
  const plain = (await termsFor([row()])).result;
  const noted = (await termsFor([regulator(), row()])).result;
  const { notes: noNotes, ...without } = decide(FORM, record(plain), T0);
  const { notes, ...withClause } = decide(FORM, record(noted), T0);
  assert.deepEqual(withClause, without);
  assert.deepEqual(noNotes, []);
  assert.deepEqual(notes, [{ kind: 'standard_exclusion', termKey: 'excl.18', code: 'Excl18', page: 9, quote: 'SYN maternity clause quote', documentSha256: SHA }]);
  assert.notEqual(withClause.verdict, 'no');
});

test('RW1: the answer text gains one fact sentence per note (at most two); without notes the text is unchanged', async () => {
  const plain = (await termsFor([row()])).result;
  const noted = (await termsFor([regulator(), row()])).result;
  const base = wordAnswer(decide(FORM, record(plain), T0));
  const answer = wordAnswer(decide(FORM, record(noted), T0));
  assert.equal(answer.why, `${base.why} Your policy wording prints standard exclusion Excl18 in the words set by IRDAI, the insurance regulator (page 9).`);
  assert.equal(answer.lead, base.lead);
  assert.equal(wordAnswer({ ...decide(FORM, record(plain), T0), notes: [] }).text, base.text);
  const three = { ...decide(FORM, record(noted), T0), notes: ['Excl04', 'Excl05', 'Excl06'].map(code => ({ code, page: 2 })) };
  assert.equal(wordAnswer(three).why.split('Your policy wording prints standard exclusion').length - 1, 2);
  const noPage = wordAnswer({ ...decide(FORM, record(plain), T0), notes: [{ code: 'Excl04', page: null }] });
  assert.ok(noPage.why.endsWith('Your policy wording prints standard exclusion Excl04 in the words set by IRDAI, the insurance regulator.'));
});
