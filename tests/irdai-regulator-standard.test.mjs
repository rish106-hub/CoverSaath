import test from 'node:test';
import assert from 'node:assert/strict';
import { ProductTermRepository } from '../src/backend/repositories/product-term-repository.js';
import { buildPolicyRecord } from '../src/features/policy-record/build-record.js';
import { decide } from '../src/features/policy-record/decide.js';
import { wordAnswer } from '../src/features/policy-record/word-answer.js';
import { TERM_CATALOGUE_VERSION } from '../src/contracts/policy-terms.js';

// W3e read path and engine: a regulator-standard row (trust 'regulator_standard', reader 'irdai_match') answers "No, excluded" only
// when nothing else on the term disagrees. In-memory database stub with the same call contract as scripts/live-run/v08-offline.mjs
// (one `many`, two `one`, then reviewedTerms.listCurrent). Synthetic values only. FOR LEGAL REVIEW.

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

async function termsFor(rows) {
  const calls = [];
  const database = {
    async run() { throw new Error('read only'); },
    async many() { calls.push('many'); return rows; },
    async one() { calls.push('one'); return { total: 0 }; },
    async transaction(fn) { return fn(); },
  };
  const repository = new ProductTermRepository(database, { reviewedTerms: { async listCurrent() { calls.push('listCurrent'); return []; } } });
  const result = await repository.productTermsFor({ fssVersionId: 'fss-syn-1', currentDocumentSha256s: [SHA] });
  return { result, calls, term: termKey => result.terms.find(term => term.termKey === termKey) };
}

test('RS1: a regulator row with agreeing machine reads is a plain "not_covered" answer', async () => {
  const { term } = await termsFor([regulator(), row({ reader: 'model_a' }), row({ reader: 'model_b' })]);
  const got = term('excl.18');
  assert.equal(got.trust, 'regulator_standard');
  assert.equal(got.source, 'regulator');
  assert.equal(got.plainAnswer, true);
  assert.equal(got.status, 'not_covered');
  assert.deepEqual([got.conditions, got.exceptions, got.guardFlags], [[], [], []]);
  assert.equal(got.reads.length, 3);
});

test('RS2: a regulator row alone is a plain answer', async () => {
  const { term } = await termsFor([regulator()]);
  assert.equal(term('excl.18').plainAnswer, true);
});

test('RS3: any disagreeing read makes the term conflicting, never plain', async () => {
  for (const other of [
    row({ status: 'covered', guard_flags: ['waiver_line'] }), row({ status: 'optional_addon', guard_flags: ['buyback_line'] }), row({ status: 'unclear' }),
    row({ guard_flags: ['negation_near'] }), row({ conditions: ['plan_variant'] }), row({ exceptions: ['SYN exception'] }), row({ trust: 'conflicting' }),
    row({ trust: 'unknown', status: 'not_stated' }), row({ document_sha256: SHA, status: 'not_stated' }),
  ]) {
    const { term } = await termsFor([regulator(), other]);
    assert.equal(term('excl.18').trust, 'conflicting', JSON.stringify(other));
    assert.equal(term('excl.18').plainAnswer, false);
  }
});

test('RS4: a regulator row in any other shape is never plain (wrong key, reader, status, headline, flags)', async () => {
  for (const bad of [
    regulator({ term_key: 'wait.ped' }), regulator({ term_key: 'excl.other.war' }), regulator({ reader: 'rule' }), regulator({ status: 'covered' }),
    regulator({ headline: false }), regulator({ guard_flags: ['waiver_line'] }), regulator({ conditions: ['plan_variant'] }),
  ]) {
    const { result } = await termsFor([bad]);
    const [got] = result.terms;
    assert.equal(got.plainAnswer, false, JSON.stringify(bad));
    assert.equal(got.trust, 'conflicting');
  }
});

test('RS5: machine-only terms are unchanged (no regulator row)', async () => {
  const { term } = await termsFor([row({ reader: 'model_a' }), row({ reader: 'model_b' })]);
  const got = term('excl.18');
  assert.equal(got.trust, 'extracted_unverified');
  assert.equal(got.plainAnswer, false);
  assert.equal(got.source, 'read');
  assert.equal(Object.hasOwn(got, 'guardFlags'), false);
});

test('RS6 (D8): productTermsFor calls are unchanged: one many, two one, then listCurrent', async () => {
  const { calls } = await termsFor([regulator(), row()]);
  assert.deepEqual(calls, ['many', 'one', 'one', 'listCurrent']);
});

// ---- engine ----
const HOLDING = Object.freeze({ id: 'h-syn-1', policyId: 'p-syn-1', documentId: 'd-syn-1' });
const MEMBER = { id: 'hm-self', memberId: 'mem-self', state: 'confirmed', source: 'read', relationPrinted: 'self', relationToOwner: 'self', insuredSince: '2020-01-01', ageBand: null, listedConditions: { ids: [], raw: [] }, page: 1 };
const FORM = Object.freeze({
  ask: 'is_covered', term_keys: ['excl.18'], item: { category: 'none', text: '' }, member: 'self', holding: 'all', setting: 'unspecified',
  confidence: 'high', signals: { negation: false, full_ask: false, amount_named: false },
});
const record = productTerms => buildPolicyRecord({ holding: HOLDING, memoryFacts: [], members: [MEMBER], productTerms });
const T0 = '2026-12-22';

test('RE1: a regulator term answers No, excluded (R5) and names its source', async () => {
  const { result } = await termsFor([regulator(), row()]);
  const out = decide(FORM, record(result), T0);
  assert.equal(out.verdict, 'no');
  assert.equal(out.reason, 'excluded');
  const [line] = out.terms;
  assert.equal(line.row, 'R5');
  assert.equal(line.source, 'regulator_standard');
  assert.equal(out.citations[0].source, 'regulator_standard');
  assert.ok(out.gaps.includes('exclusion_unclear'));
  assert.equal(wordAnswer(out).why, 'Your policy wording excludes maternity expenses, in the standard exclusion words set by IRDAI, the insurance regulator.');
});

test('RE2: fail-safe rows: a conflicting regulator term, missing guard flags, a negated question, or a cover key all answer depends', async () => {
  const conflicting = await termsFor([regulator(), row({ status: 'covered', guard_flags: ['waiver_line'] })]);
  assert.equal(decide(FORM, record(conflicting.result), T0).verdict, 'depends');

  const plain = (await termsFor([regulator()])).result;
  const noFlags = { ...plain, terms: plain.terms.map(term => { const copy = { ...term }; delete copy.guardFlags; return copy; }) };
  const unseen = decide(FORM, record(noFlags), T0);
  assert.equal(unseen.verdict, 'depends');
  assert.equal(unseen.terms[0].detail, 'guard_flags_unseen');

  const negated = decide({ ...FORM, signals: { ...FORM.signals, negation: true } }, record(plain), T0);
  assert.equal(negated.verdict, 'depends');

  const cover = { ...plain, terms: plain.terms.map(term => ({ ...term, termKey: 'cover.maternity' })) };
  const coverOut = decide({ ...FORM, term_keys: ['cover.maternity'] }, record(cover), T0);
  assert.notEqual(coverOut.verdict, 'no');
  assert.notEqual(coverOut.verdict, 'yes');
});

test('RE3: a regulator term never says Yes, and a non-plain regulator term is unverified', async () => {
  const plain = (await termsFor([regulator()])).result;
  const notPlain = { ...plain, terms: plain.terms.map(term => ({ ...term, plainAnswer: false })) };
  const out = decide(FORM, record(notPlain), T0);
  assert.equal(out.verdict, 'depends');
  assert.equal(out.terms[0].detail, 'read_unverified');
});
