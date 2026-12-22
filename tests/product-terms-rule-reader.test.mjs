// Rule reader for product term reads (TPR S1, W3 B2): FSS facts that the insurer reviewed (verified only) in the printed unit, and exclusion codes printed
// at the head or tail of their clause. Source A yields nothing on today's published packs (parsePack downgrades every fact to unchecked), so it is proven
// here with hand-built facts. Synthetic text only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePack } from '../src/integrations/insurance-data/schemas.js';
import { checkRow } from '../src/features/policy-record/product-read/anchor-check.js';
import { readRuleTerms } from '../src/features/policy-record/product-read/rule-reader.js';
import { buildRawPack, loadCorpus } from './fixtures/product-wordings/index.mjs';

const PRODUCT = { product_id: 'syn-prod-x', product_name: 'SYN X', insurer_id: 'syn-ins-x', insurer_name: 'SYN Insurer Limited', line_of_business: 'health' };
const VERSION = { version_id: 'syn-ver-x-1', wording_version: 'syn-wording-1', effective_from: '2026-01-01' };
const MP = (...texts) => parsePack(buildRawPack({
  product: PRODUCT, version: VERSION, facts: [],
  documents: [{ document_id: 'syn-doc-x', pages: texts.map((text, index) => ({ page_number: index + 1, text })) }],
}));
const duration = (value, unit) => ({ duration: { value, unit } });
// A parsed fact the way parsePack hands it over: the value fields mapFssFacts reads, one evidence item on this document and page.
const factOf = (pack, factType, value, quote, { page = 1, outcome = 'verified', sha = pack.documents[0].sha256 } = {}) => ({
  factId: `syn-fact-${factType}`, factType, outcome, conditions: [], exceptions: [], value,
  evidence: [{ documentId: 'syn-doc-x', pageNumber: page, sha256: sha, pageSha256: pack.documents[0].sourcePages[page - 1].pageSha256, quote }],
});
const rule = (pack, facts = []) => readRuleTerms({ pack: { ...pack, facts }, documentSha256: pack.documents[0].sha256 });
const byKey = result => Object.fromEntries(result.candidates.map(candidate => [candidate.term_key, candidate]));

test('X11: each fact becomes its term in the printed unit, never converted to days', () => {
  const pack = MP(
    'Initial waiting period: 30 days', 'Initial waiting period: 1 month', 'Pre-existing diseases: 3 years', 'Room rent: Rs 5,000 per day', 'Co-payment: 20% of admissible claim',
    'Pre-hospitalisation: 60 days', 'Free look period: 15 days', 'Post-hospitalisation: 90 days',
  );
  const cases = [
    [factOf(pack, 'initial_waiting_period', duration(30, 'day'), 'Initial waiting period: 30 days', { page: 1 }), 'wait.initial', 'covered_after_wait', { kind: 'days', n: 30, unit: 'days', per: null }],
    [factOf(pack, 'initial_waiting_period', duration(1, 'month'), 'Initial waiting period: 1 month', { page: 2 }), 'wait.initial', 'covered_after_wait', { kind: 'months', n: 1, unit: 'months', per: null }],
    [factOf(pack, 'pre_existing_disease_waiting_period', duration(3, 'year'), 'Pre-existing diseases: 3 years', { page: 3 }), 'wait.ped', 'covered_after_wait', { kind: 'months', n: 36, unit: 'months', per: null }],
    [factOf(pack, 'room_rent_limit', { limitType: 'fixed_amount_per_day', amount: 5000, currency: 'INR' }, 'Room rent: Rs 5,000 per day', { page: 4 }), 'limit.room_rent', 'covered_with_limit', { kind: 'amount', n: 500000, unit: 'paise', per: 'day' }],
    [factOf(pack, 'copay', { percentage: 20 }, 'Co-payment: 20% of admissible claim', { page: 5 }), 'share.copay', 'covered_with_limit', { kind: 'percent_of_claim', n: 2000, unit: 'basis_points', per: 'claim' }],
    [factOf(pack, 'pre_hospitalisation_days', duration(60, 'day'), 'Pre-hospitalisation: 60 days', { page: 6 }), 'cover.pre_hosp', 'covered_with_limit', { kind: 'days', n: 60, unit: 'days', per: 'claim' }],
    [factOf(pack, 'free_look_period', duration(15, 'day'), 'Free look period: 15 days', { page: 7 }), 'admin.free_look', 'covered_with_limit', { kind: 'days', n: 15, unit: 'days', per: null }],
    [factOf(pack, 'post_hospitalisation_days', duration(90, 'day'), 'Post-hospitalisation: 90 days', { page: 8 }), 'cover.post_hosp', 'covered_with_limit', { kind: 'days', n: 90, unit: 'days', per: 'claim' }],
  ];
  for (const [fact, termKey, status, value] of cases) {
    const result = rule(pack, [fact]);
    assert.equal(result.candidates.length, 1, termKey);
    const [candidate] = result.candidates;
    assert.deepEqual([candidate.reader, candidate.term_key, candidate.status, candidate.value, candidate.conditions], ['rule', termKey, status, value, []]);
    assert.equal(candidate.page_number, fact.evidence[0].pageNumber);
    assert.equal(candidate.quote, fact.evidence[0].quote);
    const row = checkRow(candidate, { document: pack.documents[0], fssVersionId: 'syn-ver-x-1' });
    assert.ok(row.row, `${termKey} ${JSON.stringify(row)}`);
    assert.deepEqual(row.row.value, value);
  }
});

test('X11: a yes/no day-care fact gives covered or not_covered with no value; clause_ayush gives nothing in any state', () => {
  const pack = MP('Day care procedures are covered under this plan.', 'Day care procedures are not covered under this plan.', 'Systems of medicine covered under this plan.');
  const yes = rule(pack, [factOf(pack, 'day_care_covered', { kind: 'bool', text: 'yes' }, 'Day care procedures are covered under this plan.', { page: 1 })]);
  assert.deepEqual([yes.candidates[0].term_key, yes.candidates[0].status, yes.candidates[0].value.kind], ['cover.daycare', 'covered', 'none']);
  assert.ok(checkRow(yes.candidates[0], { document: pack.documents[0], fssVersionId: 'v' }).row);
  const no = rule(pack, [factOf(pack, 'day_care_covered', { kind: 'bool', text: 'no' }, 'Day care procedures are not covered under this plan.', { page: 2 })]);
  assert.deepEqual([no.candidates[0].status, no.candidates[0].value.kind], ['not_covered', 'none']);
  for (const outcome of ['verified', 'unchecked']) {
    const ayush = rule(pack, [factOf(pack, 'clause_ayush', { kind: 'bool', text: 'yes' }, 'Systems of medicine covered under this plan.', { page: 3, outcome })]);
    assert.deepEqual(ayush.candidates, [], outcome);
  }
});

test('E14: unchecked facts never make a rule row (one model must not count as two readers)', () => {
  const [star] = loadCorpus({ split: 'dev' });
  const pack = parsePack(star.raw);
  const sha = pack.documents[0].sha256;
  assert.ok(pack.facts.length >= 4);
  assert.ok(pack.facts.every(fact => fact.outcome === 'unchecked'), 'parsePack downgrades every pack fact');
  const factRows = candidates => candidates.filter(candidate => !candidate.term_key.startsWith('excl.'));
  // (a) as shipped
  assert.deepEqual(factRows(readRuleTerms({ pack, documentSha256: sha }).candidates), []);
  // (b) all verified: the facts speak; then one flipped back to unchecked: its term disappears
  const verified = { ...pack, facts: pack.facts.map(fact => ({ ...fact, outcome: 'verified' })) };
  const all = Object.fromEntries(factRows(readRuleTerms({ pack: verified, documentSha256: sha }).candidates).map(candidate => [candidate.term_key, candidate]));
  assert.deepEqual(Object.keys(all).sort(), ['admin.free_look', 'share.copay', 'wait.initial', 'wait.ped']);
  const flipped = { ...pack, facts: verified.facts.map(fact => (fact.factType === 'pre_existing_disease_waiting_period' ? { ...fact, outcome: 'unchecked' } : fact)) };
  assert.deepEqual(factRows(readRuleTerms({ pack: flipped, documentSha256: sha }).candidates).map(candidate => candidate.term_key).sort(), ['admin.free_look', 'share.copay', 'wait.initial']);
  // (c) a verified fact whose evidence sits on another document gives no row
  const elsewhere = { ...pack, facts: verified.facts.map(fact => ({ ...fact, evidence: fact.evidence.map(item => ({ ...item, sha256: 'f'.repeat(64) })) })) };
  assert.deepEqual(factRows(readRuleTerms({ pack: elsewhere, documentSha256: sha }).candidates), []);
  // a conditional fact is not the headline term
  const conditional = { ...pack, facts: verified.facts.map(fact => ({ ...fact, conditions: ['Silver plan'] })) };
  assert.deepEqual(factRows(readRuleTerms({ pack: conditional, documentSha256: sha }).candidates), []);
});

test('E9: a verified 3-year PED wait reads as 36 months, never 1095 days', () => {
  const pack = MP('Pre-existing diseases: 36 months');
  const result = rule(pack, [factOf(pack, 'pre_existing_disease_waiting_period', duration(3, 'year'), 'Pre-existing diseases: 36 months')]);
  assert.deepEqual(result.candidates[0].value, { kind: 'months', n: 36, unit: 'months', per: null });
  assert.ok(checkRow(result.candidates[0], { document: pack.documents[0], fssVersionId: 'v' }).row, 'the printed 36 months matches 3 years in the printed unit');
});

test('X11 codes: Excl01 to Excl03 are waits and give no exclusion row; Excl04 and Excl18 at the head do, with no value and no conditions', () => {
  const pack = MP(
    '(Code - Excl01) Pre-existing diseases are excluded for 36 months of continuous cover.', '(Code - Excl02) Specified diseases are excluded for 24 months of continuous cover.',
    '(Code - Excl03) Any illness in the first 30 days is excluded except an accident.', '(Code - Excl04) Investigation and evaluation expenses are not covered under this policy.',
    '(Code - Excl18) Maternity expenses are excluded from this policy.',
  );
  const result = rule(pack);
  assert.deepEqual(result.candidates.map(candidate => candidate.term_key), ['excl.04', 'excl.18']);
  for (const candidate of result.candidates) {
    assert.deepEqual([candidate.reader, candidate.status, candidate.value, candidate.conditions], ['rule', 'not_covered', { kind: 'none', n: null, unit: 'none', per: null }, []]);
    assert.ok(checkRow(candidate, { document: pack.documents[0], fssVersionId: 'v' }).row);
  }
});

test('X11 codes: a waiver word in the window keeps not_covered and adds waiver_line', () => {
  const pack = MP('(Code - Excl08) Cosmetic or plastic surgery is excluded. This exclusion shall not apply to reconstruction after an accident.');
  const [candidate] = rule(pack).candidates;
  assert.equal(candidate.status, 'not_covered');
  const { row } = checkRow(candidate, { document: pack.documents[0], fssVersionId: 'v' });
  assert.equal(row.status, 'not_covered');
  assert.ok(row.guard_flags.includes('waiver_line'));
});

// P35: one coded head line per alternative of the buy-back regex; none may give a rule row.
const P35_LINES = [
  ['optional cover', '(Code - Excl08) Cosmetic surgery is excluded unless an optional benefit is bought with the schedule.'],
  ['add-on', '(Code - Excl09) Hospital cash is excluded unless the add-on is chosen at inception.'],
  ['buy-back', '(Code - Excl10) Dental treatment is excluded, a buy back option is offered at renewal.'],
  ['additional premium', '(Code - Excl11) Obesity treatment is excluded, cover is available on payment of additional premium.'],
];
for (const [alternative, line] of P35_LINES) {
  test(`P35: a coded head line with ${alternative} gives no Source B row`, () => {
    const result = rule(MP(line));
    assert.deepEqual(result.candidates, []);
    assert.deepEqual(result.dropped, []);
  });
}

test('P35: a coded head line with none of the buy-back words still gives not_covered', () => {
  const result = rule(MP('(Code - Excl08) Cosmetic or plastic surgery is excluded from this policy under all circumstances.'));
  assert.deepEqual(result.candidates.map(candidate => [candidate.term_key, candidate.status]), [['excl.08', 'not_covered']]);
});

test('E7: a code at the head of its clause is read, a moved code is not and is logged as excl_code_position', () => {
  const pack = MP('(Code - Excl08) Cosmetic or plastic surgery and its complications are excluded from this policy.',
    'Hydrotherapy and similar services are not offered thereof. Code - Excl12 Treatments in spas and nature cure clinics are not covered under this plan.');
  const result = rule(pack);
  assert.deepEqual(result.candidates.map(candidate => candidate.term_key), ['excl.08']);
  assert.deepEqual(result.dropped, [{ reason: 'excl_code_position', term_key: 'excl.12', page_number: 2 }]);
});

test('X3: a code at the tail is read with the last 200 characters, a code mid-clause is not', () => {
  const filler = 'Treatment taken for the condition named in this clause is not covered under the policy and no benefit is payable for it ';
  const longTail = `${filler.repeat(3)}as printed in the schedule. Excl06`;
  assert.ok(longTail.length > 200);
  const pack = MP(longTail, 'Treatment for obesity is not covered under this plan. Excl06', 'Excl06 stays printed in the middle of this clause because more text follows.');
  const result = rule(pack);
  assert.deepEqual(result.candidates.map(candidate => [candidate.term_key, candidate.page_number]), [['excl.06', 1], ['excl.06', 2]]);
  const [long, short] = result.candidates;
  assert.ok(long.quote.length <= 200 && long.quote.includes('Excl06') && longTail.endsWith(long.quote));
  assert.ok(/^\S/.test(long.quote), 'the cut starts at a word boundary');
  assert.equal(short.quote, 'Treatment for obesity is not covered under this plan. Excl06');
  assert.ok(checkRow(long, { document: pack.documents[0], fssVersionId: 'v' }).row);
  assert.ok(checkRow(short, { document: pack.documents[0], fssVersionId: 'v' }).row);
});

test('the head quote of a long clause is its first 200 characters cut at a word boundary and still holds the code', () => {
  const clause = `(Code - Excl05) Rest cure, rehabilitation and respite care are not covered ${'under any plan or variant of this policy '.repeat(8)}as printed.`;
  assert.ok(clause.length > 200);
  const pack = MP(clause);
  const [candidate] = rule(pack).candidates;
  assert.ok(candidate.quote.length <= 200 && clause.startsWith(candidate.quote) && candidate.quote.includes('Excl05'));
  assert.ok(!candidate.quote.endsWith(' '));
});

test('the rule reader runs no model, has no clock and no household: the same pack always gives the same candidates', () => {
  const pack = MP('(Code - Excl04) Investigation and evaluation expenses are not covered under this policy.');
  assert.deepEqual(byKey(rule(pack)), byKey(rule(pack)));
});
