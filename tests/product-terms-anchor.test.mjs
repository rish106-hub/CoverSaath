// Row check for product term reads (TPR S1, W3 B2): locate, value parse, label anchor, nearby label, table cells, Nil cells, exclusion code position,
// polarity, guard flags and the closed drop order, each as a both-direction pair (a row that must be kept next to its twin that must be dropped).
// Synthetic text only. Where a row id appears in the title it is the id of docs/build/evals/TPR-W3-B2.md; reasons follow the pins P19 to P34.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { GUARD_FLAGS, TERM_KEYS } from '../src/contracts/policy-terms.js';
import { parsePack } from '../src/integrations/insurance-data/schemas.js';
import {
  DROP_REASONS, GUARD_PATTERNS, TERM_LABELS, anchorCheck, checkRow, codeTokens, guardFlags, locateQuote, parseValueText,
} from '../src/features/policy-record/product-read/anchor-check.js';
import { buildRawPack } from './fixtures/product-wordings/index.mjs';

const PRODUCT = { product_id: 'syn-prod-x', product_name: 'SYN X', insurer_id: 'syn-ins-x', insurer_name: 'SYN Insurer Limited', line_of_business: 'health' };
const VERSION = { version_id: 'syn-ver-x-1', wording_version: 'syn-wording-1', effective_from: '2026-01-01' };
const FSS = 'syn-ver-x-1';
// MP(...pages): a one-document synthetic pack, parsed the way the real pack is.
const MP = (...texts) => parsePack(buildRawPack({
  product: PRODUCT, version: VERSION, facts: [],
  documents: [{ document_id: 'syn-doc-x', pages: texts.map((text, index) => ({ page_number: index + 1, text })) }],
}));
const candidate = (termKey, status, quote, extra = {}) => ({
  reader: 'model_a', term_key: termKey, status, value_kind: 'none', value_text: null, per: null, conditions: [], page_number: 1, quote, ...extra,
});
const check = (pack, row) => checkRow(row, { document: pack.documents[0], fssVersionId: FSS });
const kept = result => { assert.ok(result.row, `expected a row, got ${JSON.stringify(result)}`); return result.row; };
const dropped = (result, reason) => assert.deepEqual(result, { reason });

test('the drop reasons are a closed list and every TERM key has labels or a code', () => {
  assert.equal(new Set(DROP_REASONS).size, DROP_REASONS.length);
  for (const key of TERM_KEYS) assert.ok(TERM_LABELS[key].length > 0 || /^excl\.1[0-4]$/.test(key), key);
  assert.deepEqual(TERM_LABELS['excl.10'], []);
});

// ---- locate -----------------------------------------------------------------------------------------------------------------
test('E12: a quote that occurs twice (also with different whitespace) is ambiguous; a longer quote on the twin page is unique', () => {
  const page = 'Grace period: 30 days. Other terms apply.\nGrace  period:\n30 days. More text.';
  assert.deepEqual(locateQuote(page, 'Grace period: 30 days'), { reason: 'quote_ambiguous' });
  const pack = MP(page);
  dropped(check(pack, candidate('admin.grace', 'covered_with_limit', 'Grace period: 30 days', { value_kind: 'days', value_text: '30 days' })), 'quote_ambiguous');
  const twin = 'Grace period: 30 days for annual payment. Grace period: 15 days for monthly payment.';
  const located = locateQuote(twin, 'Grace period: 30 days for annual payment');
  assert.deepEqual(located, { charStart: 0, charEnd: 40, quote: twin.slice(0, 40) });
  const row = kept(check(MP(twin), candidate('admin.grace', 'covered_with_limit', 'Grace period: 30 days for annual payment', { value_kind: 'days', value_text: '30 days' })));
  assert.deepEqual(row.value, { kind: 'days', n: 30, unit: 'days', per: null });
});

test('X5: a whitespace-only quote is refused with quote_length and never found at offset 0', () => {
  const pack = MP('Any page text that is long enough to hold a row.');
  for (const quote of ['               ', '\n\n\t \n \n\t  \n']) {
    assert.deepEqual(locateQuote(pack.documents[0].sourcePages[0].text, quote), { reason: 'quote_length' });
    dropped(check(pack, candidate('admin.nominee', 'unclear', quote)), 'quote_length');
  }
});

test('X6: quote length edges: 11 and 201 characters are refused, 12 and 200 are kept', () => {
  const body = length => `nominee ${'x'.repeat(length - 'nominee '.length)}`;
  for (const [length, expected] of [[11, 'quote_length'], [12, null], [200, null], [201, 'quote_length']]) {
    const quote = body(length);
    assert.equal(quote.length, length);
    const result = check(MP(`${quote}`), candidate('admin.nominee', 'unclear', quote));
    if (expected) dropped(result, expected);
    else assert.equal(kept(result).quote.length, length);
  }
});

test('P22: offsets are Unicode code points: an emoji before the quote shifts nothing', () => {
  const page = '😀 Grace period: 30 days';
  const row = kept(check(MP(page), candidate('admin.grace', 'covered_with_limit', 'Grace period: 30 days', { value_kind: 'days', value_text: '30 days' })));
  assert.equal(row.char_start, 2, 'one emoji and one space come before the quote');
  assert.equal(row.char_end - row.char_start, Array.from(row.quote).length);
  assert.equal(row.quote, Array.from(page).slice(row.char_start, row.char_end).join(''));
  assert.notEqual(row.quote, page.slice(row.char_start, row.char_end), 'a UTF-16 slice would be wrong');
  assert.deepEqual(anchorCheck({ termKey: row.term_key, status: row.status, value: row.value, pageText: page, charStart: row.char_start, charEnd: row.char_end }), { ok: true });
});

test('X7: a wrong page and an unknown page are refused; the kept row carries the pack page hash', () => {
  const pack = MP('Free look period: 15 days', 'Some other text that has nothing to do with the free look rule.');
  const row = candidate('admin.free_look', 'covered_with_limit', 'Free look period: 15 days', { value_kind: 'days', value_text: '15 days' });
  const ok = kept(check(pack, row));
  assert.equal(ok.page_sha256, pack.documents[0].sourcePages[0].pageSha256);
  assert.equal(ok.document_sha256, pack.documents[0].sha256);
  dropped(check(pack, { ...row, page_number: 2 }), 'quote_not_on_page');
  dropped(check(pack, { ...row, page_number: 99 }), 'page_unknown');
  dropped(check(pack, { ...row, page_number: 2, gate_changed: true }), 'gate_changed');
});

// ---- value parse -------------------------------------------------------------------------------------------------------------
test('X8: value parsing, each form both ways', () => {
  assert.deepEqual(parseValueText('days', 'thirty (30) days', null, 'wait').value, { kind: 'days', n: 30, unit: 'days', per: null });
  assert.deepEqual(parseValueText('days', 'thirty (45) days', null, 'wait'), { reason: 'value_words_mismatch' });
  assert.deepEqual(parseValueText('days', 'thirty days', null, 'wait').value.n, 30);
  assert.deepEqual(parseValueText('months', '2 years', null, 'wait').value, { kind: 'months', n: 24, unit: 'months', per: null });
  assert.deepEqual(parseValueText('months', 'twenty-four months', null, 'wait').value.n, 24);
  assert.deepEqual(parseValueText('amount', 'Rs 5,000', 'day', 'limit').value, { kind: 'amount', n: 500000, unit: 'paise', per: 'day' });
  assert.equal(parseValueText('amount', 'Rs 1.5 lakh', null, 'limit').value.n, 15_000_000);
  assert.equal(parseValueText('amount', 'Rs. 5,00,000', null, 'limit').value.n, 50_000_000);
  assert.equal(parseValueText('amount', '₹ 2 crore', null, 'limit').value.n, 2e9);
  assert.equal(parseValueText('percent_of_claim', '0.5%', null, 'share').value.n, 50);
  assert.equal(parseValueText('percent_of_si', '1% of Sum Insured', 'day', 'limit').value.n, 100);
  assert.deepEqual(parseValueText('percent_of_si', '1%', 'day', 'limit'), { reason: 'value_unparsed' }, 'a bare percent in a limit has no base');
  assert.deepEqual(parseValueText('amount', 'abc', null, 'limit'), { reason: 'value_unparsed' });
  assert.deepEqual(parseValueText('percent_of_si', 'Rs 5,000', null, 'limit'), { reason: 'value_kind_mismatch' });
  assert.deepEqual(parseValueText('days', 'Rs 5,000', null, 'admin'), { reason: 'value_kind_mismatch' });
  assert.deepEqual(parseValueText('none', null, null, 'cover').value, { kind: 'none', n: null, unit: 'none', per: null });
  const pack = MP('Free look period: thirty (30) days', 'Free look period: thirty (45) days');
  const row = candidate('admin.free_look', 'covered_with_limit', 'Free look period: thirty (30) days', { value_kind: 'days', value_text: 'thirty (30) days' });
  assert.equal(kept(check(pack, row)).value.n, 30);
  dropped(check(pack, { ...row, page_number: 2, quote: 'Free look period: thirty (45) days', value_text: 'thirty (45) days' }), 'value_words_mismatch');
  dropped(check(pack, { ...row, value_text: 'abc' }), 'value_unparsed');
  dropped(check(pack, { ...row, value_kind: 'amount' }), 'value_kind_mismatch');
});

// ---- anchor ------------------------------------------------------------------------------------------------------------------
test('E3: room rent is kept on its own line; the same value on "Room rent and ICU: ICU at actuals" is dropped', () => {
  const pack = MP('Room rent: up to 1% of Sum Insured per day\nRoom rent and ICU: ICU at actuals');
  const base = candidate('limit.room_rent', 'covered_with_limit', 'Room rent: up to 1% of Sum Insured per day', { value_kind: 'percent_of_si', value_text: '1% of Sum Insured', per: 'day' });
  const row = kept(check(pack, base));
  assert.deepEqual(row.value, { kind: 'percent_of_si', n: 100, unit: 'basis_points', per: 'day' });
  assert.equal(row.char_start, 0);
  dropped(check(pack, { ...base, quote: 'Room rent and ICU: ICU at actuals' }), 'anchor_value_missing');
});

test('E4: one token under two labels is dropped as a nearby label; the twin with different tokens is kept', () => {
  const pack = MP('Room rent: 1% of SI; ICU: 1% of SI', 'Room rent: 1% of SI; ICU: 2% of SI');
  const base = candidate('limit.room_rent', 'covered_with_limit', 'Room rent: 1% of SI; ICU: 1% of SI', { value_kind: 'percent_of_si', value_text: '1% of SI', per: 'day' });
  dropped(check(pack, base), 'nearby_label_same_token');
  kept(check(pack, { ...base, page_number: 2, quote: 'Room rent: 1% of SI; ICU: 2% of SI' }));
  const icu = candidate('limit.icu', 'covered_with_limit', 'Room rent: 1% of SI; ICU: 1% of SI', { value_kind: 'percent_of_si', value_text: '1% of SI', per: 'day' });
  dropped(check(pack, icu), 'nearby_label_same_token');
});

test('E5: Nil is never a co-payment; a real percentage of the claim is kept', () => {
  const pack = MP('Co-payment: Nil', 'Co-payment: 20% of admissible claim');
  const value = candidate('share.copay', 'covered_with_limit', 'Co-payment: Nil', { value_kind: 'percent_of_claim', value_text: '20%', per: 'claim' });
  dropped(check(pack, value), 'nil_cell');
  dropped(check(pack, { ...value, status: 'covered', value_kind: 'none', value_text: null, per: null }), 'anchor_value_missing');
  const row = kept(check(pack, { ...value, page_number: 2, quote: 'Co-payment: 20% of admissible claim', value_text: '20% of admissible claim' }));
  assert.deepEqual(row.value, { kind: 'percent_of_claim', n: 2000, unit: 'basis_points', per: 'claim' });
});

test('X2: Nil, NA, n.a., Not applicable and dash cells never make a value row; a real amount does', () => {
  const quotes = ['Deductible: NA', 'Deductible: n.a.', 'Deductible: Not applicable', 'Deductible: -', 'Deductible | - |', 'Deductible: Nil'];
  const pack = MP(...quotes, 'Deductible: Rs 10,000');
  const base = candidate('share.deductible', 'covered_with_limit', '', { value_kind: 'amount', value_text: 'Rs 10,000', per: 'year' });
  quotes.forEach((quote, index) => dropped(check(pack, { ...base, page_number: index + 1, quote }), 'nil_cell'));
  assert.equal(kept(check(pack, { ...base, page_number: 7, quote: 'Deductible: Rs 10,000' })).value.n, 1_000_000);
  const dash = MP('Deductible - Rs 10,000 per year applies');
  assert.equal(kept(check(dash, { ...base, page_number: 1, quote: 'Deductible - Rs 10,000 per year applies' })).value.n, 1_000_000, 'a dash before a real amount is a joiner, not a Nil cell');
});

test('E6 (P34): a header row followed by a value row is a fail-safe drop; the one-line twin is kept', () => {
  const pack = MP('Room Rent | ICU\nRs 5,000 | Rs 10,000', 'Room Rent: Rs 5,000 per day');
  const table = 'Room Rent | ICU\nRs 5,000 | Rs 10,000';
  dropped(check(pack, candidate('limit.room_rent', 'covered_with_limit', table, { value_kind: 'amount', value_text: 'Rs 5,000', per: 'day' })), 'table_cell_split');
  dropped(check(pack, candidate('limit.icu', 'covered_with_limit', table, { value_kind: 'amount', value_text: 'Rs 10,000', per: 'day' })), 'table_cell_split');
  const twin = kept(check(pack, candidate('limit.room_rent', 'covered_with_limit', 'Room Rent: Rs 5,000 per day', { page_number: 2, value_kind: 'amount', value_text: 'Rs 5,000', per: 'day' })));
  assert.equal(twin.value.n, 500_000);
});

test('P34: a label and its value in two cells of one line are dropped; both in the same cell are kept', () => {
  const pack = MP('Cardiac procedures: at actuals | Dialysis: Rs. 1,500 per day', 'Dialysis: Rs. 1,500 per day | Cardiac procedures: at actuals', 'Dialysis: Rs. 1,500 per day | ICU: Rs. 8,000 per day');
  const cardiac = candidate('sublimit.cardiac', 'covered_with_limit', 'Cardiac procedures: at actuals | Dialysis: Rs. 1,500 per day', { value_kind: 'amount', value_text: 'Rs. 1,500', per: 'day' });
  dropped(check(pack, cardiac), 'table_cell_split');
  const dialysis = candidate('sublimit.renal', 'covered_with_limit', 'Dialysis: Rs. 1,500 per day | Cardiac procedures: at actuals', { page_number: 2, value_kind: 'amount', value_text: 'Rs. 1,500', per: 'day' });
  assert.equal(kept(check(pack, dialysis)).value.n, 150_000);
  const second = candidate('limit.icu', 'covered_with_limit', 'Dialysis: Rs. 1,500 per day | ICU: Rs. 8,000 per day', { page_number: 3, value_kind: 'amount', value_text: 'Rs. 8,000', per: 'day' });
  assert.equal(kept(check(pack, second)).value.n, 800_000);
  const wrongCell = { ...second, term_key: 'sublimit.renal', value_text: 'Rs. 8,000' };
  dropped(check(pack, wrongCell), 'anchor_value_mismatch');
});

test('X1: a negation in the gap blocks the anchor; the twin is kept with a narrowing flag and the overlapping cataract label is no nearby label', () => {
  const pack = MP('Sub-limit on cataract surgery is not Rs 40,000 per eye.', 'Cataract surgery: Rs 40,000 per eye.');
  const base = candidate('sublimit.ophthalmic', 'covered_with_limit', 'Sub-limit on cataract surgery is not Rs 40,000 per eye.', { value_kind: 'amount', value_text: 'Rs 40,000', per: 'claim' });
  dropped(check(pack, base), 'anchor_gap');
  const row = kept(check(pack, { ...base, page_number: 2, quote: 'Cataract surgery: Rs 40,000 per eye.' }));
  assert.equal(row.value.n, 4_000_000);
  assert.ok(row.guard_flags.includes('narrowing_line'));
});

test('X4: another label in the gap blocks the anchor; each twin keeps its own value', () => {
  const pack = MP('Room rent and ICU: Rs 5,000 per day', 'Room rent: Rs 5,000 per day', 'ICU: Rs 5,000 per day');
  const base = { value_kind: 'amount', value_text: 'Rs 5,000', per: 'day' };
  dropped(check(pack, candidate('limit.room_rent', 'covered_with_limit', 'Room rent and ICU: Rs 5,000 per day', base)), 'anchor_gap');
  kept(check(pack, candidate('limit.room_rent', 'covered_with_limit', 'Room rent: Rs 5,000 per day', { ...base, page_number: 2 })));
  kept(check(pack, candidate('limit.icu', 'covered_with_limit', 'ICU: Rs 5,000 per day', { ...base, page_number: 3 })));
});

test('the joiner: "up to" and "limited to" pass, a digit, a pipe or a stray word does not', () => {
  const lines = ['Room rent: limited to Rs 5,000 per day', 'Room rent shall be capped at Rs 5,000 per day', 'Room rent under plan A is Rs 5,000 per day', 'Room rent 2 nights Rs 5,000 per day'];
  const pack = MP(...lines);
  const base = { value_kind: 'amount', value_text: 'Rs 5,000', per: 'day' };
  kept(check(pack, candidate('limit.room_rent', 'covered_with_limit', lines[0], { ...base, page_number: 1 })));
  kept(check(pack, candidate('limit.room_rent', 'covered_with_limit', lines[1], { ...base, page_number: 2 })));
  dropped(check(pack, candidate('limit.room_rent', 'covered_with_limit', lines[2], { ...base, page_number: 3 })), 'anchor_gap');
  dropped(check(pack, candidate('limit.room_rent', 'covered_with_limit', lines[3], { ...base, page_number: 4 })), 'anchor_gap');
  const limited = kept(check(pack, candidate('limit.room_rent', 'covered_with_limit', lines[0], { ...base, page_number: 1 })));
  assert.ok(!limited.guard_flags.includes('narrowing_line'), '"limited to" inside the label-to-value region does not flag the row');
});

test('the wrong value for the right label is anchor_value_mismatch, and a value before its label is no value', () => {
  const pack = MP('Room rent: Rs 4,000 per day', '5% of the claim is the co-payment');
  const room = candidate('limit.room_rent', 'covered_with_limit', 'Room rent: Rs 4,000 per day', { value_kind: 'amount', value_text: 'Rs 8,000', per: 'day' });
  dropped(check(pack, room), 'anchor_value_mismatch');
  dropped(check(pack, candidate('share.copay', 'covered_with_limit', '5% of the claim is the co-payment', { page_number: 2, value_kind: 'percent_of_claim', value_text: '5% of the claim', per: 'claim' })), 'anchor_value_missing');
});

test('no label of the term in the span is anchor_label_missing', () => {
  const pack = MP('Grace period: 30 days is printed here');
  dropped(check(pack, candidate('admin.free_look', 'covered_with_limit', 'Grace period: 30 days is printed here', { value_kind: 'days', value_text: '30 days' })), 'anchor_label_missing');
});

// ---- rows without a value ----------------------------------------------------------------------------------------------------
test('E7: an exclusion code at the head of its clause makes a row; a moved code is refused', () => {
  const head = '(Code - Excl08) Cosmetic or plastic surgery and its complications are excluded from this policy.';
  const moved = 'Hydrotherapy and similar services are not offered thereof. Code - Excl12 Treatments in spas and nature cure clinics are not covered under this plan.';
  assert.equal(codeTokens(head)[0].layout, 'head');
  assert.equal(codeTokens(moved)[0].layout, 'loose');
  const pack = MP(head, moved);
  kept(check(pack, candidate('excl.08', 'not_covered', head)));
  const movedQuote = 'Code - Excl12 Treatments in spas and nature cure clinics are not covered under this plan.';
  dropped(check(pack, candidate('excl.12', 'not_covered', movedQuote, { page_number: 2 })), 'excl_code_position');
  dropped(check(pack, candidate('excl.12', 'not_covered', 'thereof. Code - Excl12 Treatments in spas', { page_number: 2 })), 'excl_code_position');
});

test('P31: a loose code never makes a row, not even through the name of the exclusion', () => {
  const page = 'Medical tourism is out of scope for this plan thereof. Code - Excl05 Rest cure and rehabilitation stays out of cover.';
  dropped(check(MP(page), candidate('excl.05', 'not_covered', 'Code - Excl05 Rest cure and rehabilitation stays out of cover.')), 'excl_code_position');
  const named = MP('Rest cure and rehabilitation are not covered under this policy.');
  assert.ok(check(named, candidate('excl.05', 'not_covered', 'Rest cure and rehabilitation are not covered under this policy.')).row, 'without a code token the name route applies');
  dropped(check(named, candidate('excl.05', 'covered', 'Rest cure and rehabilitation are not covered under this policy.')), 'status_flag_missing');
});

test('X3: a code at the tail of its clause is trusted, the same code mid-clause is not', () => {
  const tail = 'Treatment for obesity is not covered under this plan. Excl06';
  const mid = 'Excl06 stays printed in the middle of this clause because more text follows.';
  assert.equal(codeTokens(tail)[0].layout, 'tail');
  assert.equal(codeTokens(mid)[0].layout, 'loose');
  kept(check(MP(tail), candidate('excl.06', 'not_covered', tail)));
  dropped(check(MP(mid), candidate('excl.06', 'not_covered', mid)), 'excl_code_position');
});

test('E8: a buy-back line keeps optional_addon with its flag; covered without a waiver line is dropped; with a waiver line it is kept', () => {
  const line = '(Code - Excl18) Maternity expenses are excluded; maternity cover is available as an optional add-on on payment of an additional premium.';
  const waived = `${line} This exclusion shall not apply to members who opt in.`;
  const pack = MP(line, waived);
  const buyBack = kept(check(pack, candidate('excl.18', 'optional_addon', line)));
  assert.ok(buyBack.guard_flags.includes('buyback_line'));
  dropped(check(pack, candidate('excl.18', 'covered', line)), 'status_flag_missing');
  const waiver = kept(check(pack, candidate('excl.18', 'covered', line, { page_number: 2 })));
  assert.ok(waiver.guard_flags.includes('waiver_line'));
  dropped(check(MP('(Code - Excl18) Maternity expenses are excluded from this policy.'), candidate('excl.18', 'optional_addon', '(Code - Excl18) Maternity expenses are excluded from this policy.')), 'status_flag_missing');
});

test('P20: zero forms are decided by the ZERO phrase, and any other negation in the sentence drops them', () => {
  const pack = MP('There is no co-payment under this policy.', 'There is no co-payment unless the insured is above 60 years.', 'The co-payment is shown in the schedule.', 'There is no waiting period for accidents.');
  const zero = candidate('share.copay', 'covered', 'There is no co-payment under this policy.');
  assert.deepEqual(kept(check(pack, zero)).value, { kind: 'none', n: null, unit: 'none', per: null });
  dropped(check(pack, { ...zero, page_number: 2, quote: 'There is no co-payment unless the insured is above 60 years.' }), 'polarity_mixed');
  dropped(check(pack, { ...zero, page_number: 3, quote: 'The co-payment is shown in the schedule.' }), 'anchor_value_missing');
  const wait = candidate('wait.initial', 'covered_after_wait', 'There is no waiting period for accidents.', { page_number: 4, value_kind: 'days', value_text: '0 days' });
  dropped(check(pack, wait), 'anchor_label_missing');
});

test('polarity: covered needs a cover phrase and no negation, not_covered needs its phrase, and a zero status needs the printed ZERO phrase', () => {
  const pack = MP(
    'Cashless facility is available at network hospitals.', 'Cashless facility is not available for planned treatment.', 'Cashless facility is described in the claims guide.',
    'Nomination is not allowed after the claim date.', 'The nominee can be changed any time.',
  );
  kept(check(pack, candidate('admin.cashless', 'covered', 'Cashless facility is available at network hospitals.')));
  dropped(check(pack, candidate('admin.cashless', 'covered', 'Cashless facility is not available for planned treatment.', { page_number: 2 })), 'polarity_missing');
  kept(check(pack, candidate('admin.cashless', 'not_covered', 'Cashless facility is not available for planned treatment.', { page_number: 2 })));
  dropped(check(pack, candidate('admin.cashless', 'covered', 'Cashless facility is described in the claims guide.', { page_number: 3 })), 'polarity_missing');
  kept(check(pack, candidate('admin.cashless', 'unclear', 'Cashless facility is described in the claims guide.', { page_number: 3 })));
  dropped(check(pack, candidate('admin.nominee', 'optional_addon', 'Nomination is not allowed after the claim date.', { page_number: 4 })), 'polarity_missing');
  const mixed = MP('Nomination is available but not for minors.');
  dropped(check(mixed, candidate('admin.nominee', 'covered', 'Nomination is available but not for minors.')), 'polarity_mixed');
});

test('conditions: each mapping both ways, and a co-payment that prints an age needs its age band', () => {
  const pack = MP('Co-payment: 20% of admissible claim for insured persons aged 60 years and above', 'Co-payment: 10% of admissible claim');
  const age = candidate('share.copay_age', 'covered_with_limit', 'Co-payment: 20% of admissible claim for insured persons aged 60 years and above', { value_kind: 'percent_of_claim', value_text: '20% of admissible claim', per: 'claim' });
  dropped(check(pack, age), 'condition_missing');
  const row = kept(check(pack, { ...age, conditions: [{ key: 'age_band', text: '60 years and above' }] }));
  assert.deepEqual(row.conditions, { age_band: { min_years: 60, max_years: null } });
  dropped(check(pack, { ...age, term_key: 'share.copay' }), 'condition_missing');
  dropped(check(pack, { ...age, conditions: [{ key: 'age_band', text: 'elderly' }] }), 'condition_unparsed');
  dropped(check(pack, { ...age, conditions: [{ key: 'member_type', text: 'child' }] }), 'condition_unparsed');
  dropped(check(pack, { ...age, conditions: [{ key: 'zone', text: 'zone / <b>' }] }), 'condition_unparsed');
  dropped(check(pack, { ...age, conditions: [{ key: 'plan_variant', text: 'A' }, { key: 'plan_variant', text: 'B' }] }), 'condition_unparsed');
  const plain = kept(check(pack, candidate('share.copay', 'covered_with_limit', 'Co-payment: 10% of admissible claim', { page_number: 2, value_kind: 'percent_of_claim', value_text: '10%', per: 'claim' })));
  assert.deepEqual(plain.conditions, {});
  const variant = kept(check(pack, { ...age, term_key: 'share.copay_age', conditions: [{ key: 'age_band', text: '60 years and above' }, { key: 'plan_variant', text: 'Silver' }, { key: 'addon_required', text: 'Zone Cover' }, { key: 'si_band', text: 'Rs 5 lakh and above' }] }));
  assert.deepEqual(Object.keys(variant.conditions).sort(), ['addon_required', 'age_band', 'plan_variant', 'si_band']);
  assert.equal(variant.conditions.addon_required, 'zone_cover');
  assert.deepEqual(variant.conditions.si_band, { min_paise: 50_000_000, max_paise: null });
});

// ---- guard flags --------------------------------------------------------------------------------------------------------------
test('guard flags: waiver, buy-back, variant, exception, negation and narrowing each raise their flag in GUARD_FLAGS order, outside the label-to-value region', () => {
  const flag = (window, from, to) => guardFlags({ windowText: window, regionStart: from, regionEnd: to, labelStart: from, labelEnd: from + 4 });
  assert.deepEqual(flag('Waiver: this exclusion shall not apply to accidents. Room rent: Rs 5,000', 51, 71), ['waiver_line', 'negation_near']);
  assert.deepEqual(flag('Optional cover may be added. Room rent: Rs 5,000 per day', 28, 49), ['buyback_line']);
  assert.deepEqual(flag('Maternity benefit is available under Option B only.', 0, 18), ['variant_qualifier', 'narrowing_line']);
  assert.deepEqual(flag('Hazardous sports are covered other than sports taken up as a hobby.', 0, 16), ['exception_list']);
  assert.deepEqual(flag('There is no sub-limit on cataract surgery.', 25, 41), ['negation_near', 'narrowing_line'], 'the printed words "sub-limit" narrow too');
  assert.deepEqual(flag('Joint replacement: Rs. 1,25,000 per knee', 0, 30), ['narrowing_line']);
  assert.deepEqual(flag('Room rent: Rs 5,000 per day', 0, 21), []);
  assert.equal(GUARD_FLAGS.length, 6);
  const flat = ['Option plan', 'option is', 'Plan B', 'silver cover', 'Optional cover'].map(text => GUARD_PATTERNS.variant_qualifier.test(text));
  assert.deepEqual(flat, [false, false, true, true, false]);
});

test('guard flags on stored rows: moratorium beside the PED wait keeps the wait and flags nothing', () => {
  const page = 'Moratorium period: 60 months. Pre-existing diseases: 36 months.';
  const row = kept(check(MP(page), candidate('wait.ped', 'covered_after_wait', 'Pre-existing diseases: 36 months', { value_kind: 'months', value_text: '36 months' })));
  assert.deepEqual(row.value, { kind: 'months', n: 36, unit: 'months', per: null });
  dropped(check(MP(page), candidate('wait.ped', 'covered_after_wait', 'Moratorium period: 60 months. Pre-existing diseases: 36 months', { value_kind: 'months', value_text: '60 months' })), 'anchor_value_mismatch');
  dropped(check(MP(page), candidate('admin.moratorium', 'covered_with_limit', 'Pre-existing diseases: 36 months', { value_kind: 'months', value_text: '36 months' })), 'anchor_label_missing');
});

test('drift: the exception_list pattern equals the private NAMED_EXCEPTION of clause-verdict.js, line by line on the must-flag lines', () => {
  const source = readFileSync(new URL('../src/features/insurance-rules/clause-verdict.js', import.meta.url), 'utf8');
  const match = /const NAMED_EXCEPTION = \/(.+)\/i;/.exec(source);
  assert.ok(match, 'clause-verdict.js still defines NAMED_EXCEPTION');
  const original = new RegExp(match[1], 'i');
  assert.equal(GUARD_PATTERNS.exception_list.source, original.source);
  assert.equal(GUARD_PATTERNS.exception_list.flags, original.flags);
  const mustFlag = ['covered unless it is a hobby', 'excluded except in an accident', 'excepting dental', 'covered other than amateur sport', 'save for cancer', 'save where the insurer agrees', 'excluded but not for burns', 'excluding cosmetic work'];
  const mustNotFlag = ['including but not limited to rafting', 'covered for all insured persons', 'excepted persons are listed', 'saved for later'];
  for (const line of mustFlag) { assert.ok(original.test(line), line); assert.ok(GUARD_PATTERNS.exception_list.test(line), line); }
  for (const line of mustNotFlag) { assert.ok(!original.test(line), line); assert.ok(!GUARD_PATTERNS.exception_list.test(line), line); }
});

// ---- order and independence ---------------------------------------------------------------------------------------------------
test('X14: the first failing step names the reason', () => {
  const pack = MP('Deductible: Nil', 'Room rent: 1% of SI; ICU: 1% of SI', 'Grace period: 30 days. Other.\nGrace period: 30 days. More.');
  dropped(check(pack, candidate('share.deductible', 'covered_with_limit', 'Deductible: Nil', { page_number: 9, value_kind: 'amount', value_text: 'Rs 10,000' })), 'page_unknown');
  dropped(check(pack, candidate('admin.grace', 'covered_with_limit', 'Grace period: 30 days', { page_number: 3, value_kind: 'days', value_text: 'abc' })), 'quote_ambiguous');
  dropped(check(pack, candidate('limit.room_rent', 'covered_with_limit', 'Room rent: 1% of SI; ICU: 1% of SI', { page_number: 2, value_kind: 'percent_of_si', value_text: 'abc', per: 'day' })), 'value_unparsed');
  dropped(check(pack, candidate('limit.room_rent', 'covered_with_limit', 'Room rent: 1% of SI; ICU: 1% of SI', { page_number: 2, value_kind: 'percent_of_si', value_text: '1% of SI', per: 'day' })), 'nearby_label_same_token');
  dropped(check(pack, candidate('limit.room_rent', 'covered_with_limit', 'Room rent: 1% of SI; ICU: 1% of SI', { page_number: 2, value_kind: 'percent_of_si', value_text: '1% of SI', per: 'weekly' })), 'value_unparsed');
});

test('a W1 failure is term_invalid: a status the group does not know, or a value kind the status refuses', () => {
  const pack = MP('Grace period: 30 days');
  const row = candidate('admin.grace', 'covered_after_wait', 'Grace period: 30 days', { value_kind: 'days', value_text: '30 days' });
  dropped(check(pack, row), 'term_invalid');
  dropped(check(pack, { ...row, term_key: 'not.a.key' }), 'term_invalid');
});

test('anchorCheck alone: a stored span re-passes, and a changed value or span fails', () => {
  const page = 'Room rent: Rs. 4,000 per day';
  const value = { kind: 'amount', n: 400000, unit: 'paise', per: 'day' };
  const args = { termKey: 'limit.room_rent', status: 'covered_with_limit', value, pageText: page, charStart: 0, charEnd: page.length };
  assert.deepEqual(anchorCheck(args), { ok: true });
  assert.deepEqual(anchorCheck({ ...args, value: { ...value, n: 500000 } }), { reason: 'anchor_value_mismatch' });
  assert.deepEqual(anchorCheck({ ...args, termKey: 'limit.icu' }), { reason: 'anchor_label_missing' });
  assert.deepEqual(anchorCheck({ ...args, charStart: 11 }), { reason: 'anchor_label_missing' });
});

test('every returned row is machine-only: reader kept, trust fields absent, flags in order, provenance matches the page', () => {
  const pack = MP('Room rent: Rs. 4,000 per day only');
  const result = kept(check(pack, candidate('limit.room_rent', 'covered_with_limit', 'Room rent: Rs. 4,000 per day only', { value_kind: 'amount', value_text: 'Rs. 4,000', per: 'day' })));
  assert.equal(result.reader, 'model_a');
  assert.equal(result.fss_version_id, FSS);
  assert.deepEqual(result.guard_flags, ['narrowing_line']);
  assert.equal(result.trust, undefined);
});
