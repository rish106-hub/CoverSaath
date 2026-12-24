import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildPolicyRecord } from '../src/features/policy-record/build-record.js';
import { decide } from '../src/features/policy-record/decide.js';
import { REGULATOR_TERM_KEYS } from '../src/contracts/policy-terms.js';
import {
  DECISION_TABLE_VERSION, REASON_CODES, GAP_CODES, ITEM_CATEGORIES, ROWS,
} from '../src/features/policy-record/decision-table.js';

// Verdict engine rows (TPR S3, W5, eval file docs/build/evals/TPR-W5.md, DE rows). Pure; no database. Every value is synthetic.
// One test per eval row (name starts with the row id); rows with several cases loop inside one test so the totals stay one per row.

const T0 = '2026-12-22';
const HOLDING = Object.freeze({ id: 'h-syn-1', policyId: 'p-syn-1', documentId: 'd-syn-1' });
const bool = value => ({ value });
const amt = amountMinor => ({ amountMinor, currency: 'INR' });
const pct = number => ({ bp: number * 100 });
const days = count => ({ days: count });
const text = value => ({ text: value });
const iso = value => ({ iso: value });

let rowSerial = 0;
const memoryRow = (factKey, scopeKey, value, tier, status, extra = {}) => ({
  id: `r${String((rowSerial += 1)).padStart(5, '0')}`, factKey, scopeKey, tier, status, value, alternatives: [], captureMethod: null, resolvesFactIds: [], ...extra,
});
// S(...) = schedule entry as a memory row. status: user_confirmed | extracted_unverified | conflicting | unknown | reviewed_reference | not_stated.
// tier: own | insurer | reference (reference is the insurer tier with a reviewed_reference status).
const S = (factKey, value, { status = 'user_confirmed', tier = 'own', scope = '', alternatives = [] } = {}) => {
  if (status === 'user_confirmed') return memoryRow(factKey, scope, value, 'user_declaration', 'user_confirmed', { captureMethod: 'reading_confirm' });
  if (status === 'reviewed_reference' || tier === 'reference') return memoryRow(factKey, scope, value, 'ida_wording', 'reviewed_reference');
  return memoryRow(factKey, scope, value, tier === 'insurer' ? 'ida_wording' : 'own_pdf', status, { alternatives });
};
const own = (factKey, value, extra = {}) => S(factKey, value, { status: 'extracted_unverified', ...extra });
const CITE = { pageNumber: 4, quote: 'SYN quote text twelve+ chars', documentSha256: 'a'.repeat(64) };
const NONE_VALUE = { kind: 'none', n: null, unit: 'none', per: null };
const P = (termKey, { trust = 'extracted_unverified', plain = false, status = 'covered', value = NONE_VALUE, cond = [], exc = [], cite = CITE } = {}) => ({
  termKey, source: trust === 'reviewed' ? 'reviewed' : 'read', trust, plainAnswer: plain, status: trust === 'reviewed' ? null : status, value,
  conditions: cond, exceptions: exc, scopeNote: null, citation: cite,
});
const reviewed = (termKey, value, extra = {}) => P(termKey, { trust: 'reviewed', plain: true, value, ...extra });
const M = (relation, insuredSince, listed = [], state = 'confirmed', id = `hm-${relation}-${String(insuredSince)}`) => ({
  id, memberId: `mem-${id}`, state, source: 'read', relationPrinted: relation, relationToOwner: relation, insuredSince, ageBand: null,
  listedConditions: listed === null ? null : { ids: listed, raw: listed.map(() => 'SYN') }, page: 1,
});
const M1 = (since = '2020-01-01', listed = []) => M('self', since, listed);

const build = ({ facts = [S('day_care_covered', bool(true))], members = [M1()], terms = [], complete = true, standardClauses } = {}) => buildPolicyRecord({
  holding: HOLDING, memoryFacts: facts, members,
  productTerms: { fssVersionId: 'fss-syn-1', catalogueVersion: 'policy-terms/v1', truncated: !complete, terms, ...(standardClauses === undefined ? {} : { standardClauses }) },
});
const R0 = build();
const SIGNALS = { negation: false, full_ask: false, amount_named: false };
const F0 = Object.freeze({
  ask: 'is_covered', term_keys: ['cover.daycare'], item: { category: 'none', text: '' }, member: 'self', holding: 'all', setting: 'unspecified',
  confidence: 'high', signals: SIGNALS,
});
const form = (over = {}) => ({ ...F0, ...over });
const sig = (over = {}) => ({ ...SIGNALS, ...over });
const without = (source, key) => { const copy = { ...source }; delete copy[key]; return copy; };
const keys = (...termKeys) => ({ term_keys: termKeys });

const SEEN = [];
const D = (f, record = R0, ...rest) => { const result = decide(f, record, rest.length > 0 ? rest[0] : T0); SEEN.push({ form: f, result }); return result; };
const check = (result, expected, label = '') => {
  for (const [key, value] of Object.entries(expected)) {
    if (key === 'gaps+') assert.ok(result.gaps.includes(value), `${label} gaps+ ${value}: ${JSON.stringify(result.gaps)}`);
    else assert.deepEqual(result[key], value, `${label} ${key}: got ${JSON.stringify(result[key])} (${result.reason}/${result.row}/${result.detail})`);
  }
};
const dep = (reason, row, detail, extra = {}) => ({ verdict: 'depends', reason, row, ...(detail === undefined ? {} : { detail }), ...extra });
const endOf = result => result.values.find(value => value.role === 'wait_end')?.iso;
const itemF = (category, textValue, over = {}) => form({ item: { category, text: textValue }, ...over });
const B_YES = { verdict: 'yes', reason: 'covered', row: 'R11', complete: true };

// Fixture builders reused across rows.
const maternityF = (over = {}) => form({ ...keys('cover.maternity'), ...over });
// WM: maternity with a wait of `waitDays`; I = member insuredSince; C = confirmed continuous cover date; trusted = confirmed wait.
const WM = ({ waitDays = 270, since = '2026-01-01', C, trusted = true, members, extra = [] } = {}) => build({
  facts: [S('day_care_covered', bool(true)), S('maternity_covered', bool(true)),
    trusted ? S('waiting_maternity', days(waitDays)) : own('waiting_maternity', days(waitDays)),
    ...(C ? [S('continuous_coverage_since', iso(C))] : []), ...extra],
  members: members ?? [M1(since)],
});
const withEntries = (record, entries) => ({ ...record, schedule: [...record.schedule, ...entries] });
const entry = (factKey, termKey, status, value, sourceTier = 'own_pdf') => ({
  factKey, scopeKey: '', family: termKey, termKey, factClass: 'product_term', valueType: 'bool', unit: 'none', status, value, sourceTier, sourceIds: ['x'], alternatives: [],
  checkWithInsurer: false,
});
const limitRecord = (extra = [], key = 'icu_limit', value = amt(500000)) => build({ facts: [S(key, value), ...extra] });
const howF = (termKey, over = {}) => form({ ask: 'how_much', ...keys(termKey), ...over });

// ---- A: form, record, pre-checks ------------------------------------------------------------------------------------------

test('A01: an unknown form key is form_invalid', () => {
  check(D({ ...F0, extra: 1 }), { verdict: 'depends', reason: 'form_invalid', complete: false });
});
test('A02: a missing non-signals key is form_invalid', () => {
  check(D(without(F0, 'setting')), { verdict: 'depends', reason: 'form_invalid', complete: false });
});
test('A03: a missing signals key is valid and guarded (negation_signal_missing)', () => {
  check(D(without(F0, 'signals')), { verdict: 'depends', reason: 'guarded', row: 'R2', detail: 'negation_signal_missing', complete: true, 'gaps+': 'negation_signal_missing' });
});
test('A04: values outside every closed list are form_invalid', () => {
  const cases = [{ ask: 'covered' }, { ask: 'IS_COVERED' }, { member: 'Self' }, { member: 'parent' }, { holding: -1 }, { holding: 1.5 }, { holding: '2' }, { holding: Number.NaN },
    { setting: 'online' }, { confidence: 'medium' }, { item: { category: 'term', text: '' } }, { item: { category: 'named_other', text: '' } }, { item: { category: 'Cardiac', text: '' } }];
  for (const over of cases) check(D(form(over)), { verdict: 'depends', reason: 'form_invalid', complete: false }, JSON.stringify(over));
});
test('A05: the item shape is closed', () => {
  const items = [{ category: 'none' }, { category: 'none', text: '', x: 1 }, { category: 'none', text: 'x'.repeat(61) }, { category: 'none', text: 'a\u0007b' },
    { category: 'none', text: 'a\u200bb' }, null, 'cardiac'];
  for (const item of items) check(D(form({ item })), { verdict: 'depends', reason: 'form_invalid', complete: false }, JSON.stringify(item));
});
test('A06: an item text of exactly 60 characters is valid (near-miss for A05)', () => {
  const result = D(itemF('cardiac', 'x'.repeat(60)));
  assert.notEqual(result.reason, 'form_invalid');
  check(result, dep('category_not_item', 'R9n'));
});
test('A07: a bad signals shape is form_invalid', () => {
  const shapes = [{ negation: false, extra: true }, { negation: 'false' }, { full_ask: 1 }, [], null];
  for (const signals of shapes) check(D(form({ signals })), { verdict: 'depends', reason: 'form_invalid', row: 'P01', complete: false }, JSON.stringify(signals));
});
test('A08: the term_keys shape is closed', () => {
  const shapes = [['cover.daycare', 'cover.maternity', 'limit.icu', 'limit.room_rent'], ['cover.daycare', 'cover.daycare'], 'cover.daycare', [5]];
  for (const termKeys of shapes) check(D(form({ term_keys: termKeys })), { verdict: 'depends', reason: 'form_invalid', complete: false }, JSON.stringify(termKeys));
});
test('A09: a form that is not an object is form_invalid', () => {
  for (const bad of [null, undefined, [], 'x', 5, without(F0, 'ask')]) check(D(bad), { verdict: 'depends', reason: 'form_invalid', complete: false });
});
test('A10: an invalid record is form_invalid', () => {
  const bad = [null, {}, { ...R0, recordVersion: 'policy-record/v0' }, without(R0, 'recordVersion'), { ...R0, product: { ...R0.product, terms: undefined } },
    { ...R0, members: {} }, { ...R0, schedule: 'x' }];
  for (const record of bad) check(D(F0, record), { verdict: 'depends', reason: 'form_invalid', complete: false });
});
test('A11: asks that are not handled stop at ask_not_handled', () => {
  for (const ask of ['process', 'schedule_fact', 'other']) check(D(form({ ask })), { verdict: 'depends', reason: 'ask_not_handled', complete: false }, ask);
});
test('A12: low confidence is ask_not_handled', () => {
  check(D(form({ confidence: 'low' })), { verdict: 'depends', reason: 'ask_not_handled', complete: false });
});
test('A13: zero term keys is a valid form that answers ask_not_handled', () => {
  const result = D(form({ term_keys: [] }));
  check(result, { verdict: 'depends', reason: 'ask_not_handled', complete: false });
  assert.notEqual(result.reason, 'form_invalid');
});
test('A14: an incomplete record is record_incomplete, not ask_not_handled (near-miss)', () => {
  check(D(F0, build({ complete: false })), { verdict: 'depends', reason: 'record_incomplete', complete: false });
});
test('A15: an invalid today is bad_today', () => {
  const bad = ['', null, undefined, '20261222', '22-12-2026', '2026-12-22T00:00:00Z', '2026-2-3', '2026-13-01', '2026-00-10', '2026-04-31', '2026-02-29', '2027-02-29', 1,
    { toISOString: () => T0 }];
  for (const today of bad) check(D(F0, R0, today), { verdict: 'depends', reason: 'bad_today', complete: false }, String(today));
});
test('A16: a real leap day is a valid today (near-miss for A15)', () => {
  check(D(F0, R0, '2028-02-29'), B_YES);
});
test('A17: record.complete must be exactly true', () => {
  for (const complete of [false, 'true', undefined, 1]) check(D(F0, { ...R0, complete }), { verdict: 'depends', reason: 'record_incomplete', complete: false }, String(complete));
});
test('A18: a term key whose group the ask does not allow is ask_term_mismatch', () => {
  const pairs = [['is_covered', 'share.copay'], ['is_covered', 'admin.claim_intimation'], ['how_much', 'wait.initial'], ['how_much', 'excl.08'], ['waiting', 'cover.daycare'],
    ['waiting', 'limit.room_rent'], ['cost_share', 'limit.room_rent'], ['cost_share', 'cover.daycare'], ['cost_share', 'wait.initial']];
  for (const [ask, key] of pairs) check(D(form({ ask, ...keys(key) })), { verdict: 'depends', reason: 'ask_term_mismatch', complete: false }, `${ask} ${key}`);
});
test('A19: allowed ask and group pairs reach a table row (near-miss for A18)', () => {
  const record = build({ facts: [S('clause_exclusion', text('SYN'), { scope: 'excl08' }), S('waiting_initial', days(30)), S('icu_limit', amt(500000)),
    S('claim_intimation_window', days(2)), S('copay_percent', pct(10)), S('deductible', amt(1000000))] });
  const pairs = [['is_covered', 'excl.08'], ['is_covered', 'wait.initial'], ['is_covered', 'limit.icu'], ['how_much', 'admin.claim_intimation'], ['how_much', 'share.copay'],
    ['waiting', 'wait.initial'], ['cost_share', 'share.deductible']];
  for (const [ask, key] of pairs) assert.notEqual(D(form({ ask, ...keys(key) }), record).reason, 'ask_term_mismatch', `${ask} ${key}`);
});
test('A20: one bad key in a mixed list is enough for ask_term_mismatch', () => {
  check(D(form(keys('cover.daycare', 'share.copay'))), { verdict: 'depends', reason: 'ask_term_mismatch', complete: false });
});
test('A21: a named member who is not on the holding is member_not_on_holding', () => {
  check(D(form({ member: 'spouse' })), { verdict: 'depends', reason: 'member_not_on_holding', complete: false });
});
test('A22: a not_on_policy member does not count', () => {
  check(D(form({ member: 'spouse' }), build({ members: [M1(), M('spouse', '2020-01-01', [], 'not_on_policy')] })), { verdict: 'depends', reason: 'member_not_on_holding', complete: false });
});
test('A23: two active spouses are member_ambiguous', () => {
  check(D(form({ member: 'spouse' }), build({ members: [M('spouse', '2020-01-01', [], 'active', 'a'), M('spouse', '2020-01-01', [], 'active', 'b')] })),
    { verdict: 'depends', reason: 'member_ambiguous', complete: false });
});
test('A24: two self members (active and pending) are member_ambiguous', () => {
  check(D(form({ member: 'self' }), build({ members: [M('self', '2020-01-01', [], 'active', 'a'), M('self', '2020-01-01', [], 'pending', 'b')] })),
    { verdict: 'depends', reason: 'member_ambiguous', complete: false });
});
test('A25: two spouses with one not_on_policy resolve to one (near-miss for A23)', () => {
  const result = D(form({ member: 'spouse' }), build({ members: [M('spouse', '2020-01-01', [], 'not_on_policy', 'a'), M('spouse', '2020-01-01', [], 'active', 'b')] }));
  check(result, B_YES);
  assert.equal(result.member.resolvedCount, 1);
});
test('A26: a pending member counts as active', () => {
  const result = D(form({ member: 'son' }), build({ members: [M('son', '2020-01-01', [], 'pending', 'a')] }));
  check(result, B_YES);
  assert.deepEqual(result.member, { asked: 'son', resolvedCount: 1 });
});
test('A27: all and unspecified take every active member', () => {
  const record = build({ members: [M('self', '2020-01-01', [], 'confirmed', 'a'), M('spouse', '2020-01-01', [], 'confirmed', 'b')] });
  for (const member of ['all', 'unspecified']) {
    const result = D(form({ member }), record);
    check(result, B_YES, member);
    assert.deepEqual(result.member, { asked: member, resolvedCount: 2 });
  }
});
test('A28: pre-check precedence, first check wins', () => {
  const noMember = form({ member: 'spouse' });
  const incomplete = build({ complete: false });
  const cases = [
    [D(form({ ask: 'covered' }), R0, 'bad'), 'form_invalid'], [D(form({ ask: 'process' }), R0, 'bad'), 'ask_not_handled'],
    [D(form({ term_keys: [] }), incomplete), 'ask_not_handled'], [D(F0, incomplete, 'bad'), 'bad_today'],
    [D(form(keys('share.copay')), incomplete), 'record_incomplete'], [D(form({ ...keys('share.copay'), member: 'spouse' })), 'ask_term_mismatch'],
    [D(noMember, build({ facts: [S('day_care_covered', bool(true), { status: 'conflicting' })].map(row => ({ ...row, tier: 'own_pdf', status: 'conflicting' })) })), 'member_not_on_holding'],
  ];
  for (const [result, reason] of cases) check(result, { reason, complete: false });
});

// ---- B: conflicts -------------------------------------------------------------------------------------------------------------

const conflictingOwn = (factKey, alternatives) => S(factKey, null, { status: 'conflicting', alternatives });
const termOnly = (...terms) => build({ facts: [], terms });
const TWO_OWN = (first, second) => withEntries(build({ facts: [] }), [
  entry('day_care_covered', 'cover.daycare', 'extracted_unverified', first), entry('day_care_covered', 'cover.daycare', 'extracted_unverified', second)]);

test('B01: a conflicting schedule entry is R1 schedule_conflicting', () => {
  check(D(F0, build({ facts: [conflictingOwn('day_care_covered', [bool(true), bool(false)])] })), dep('conflict', 'R1', 'schedule_conflicting', { complete: true }));
});
test('B02: an unknown slot is dropped by the record, so the answer is R13 (near-miss)', () => {
  const result = D(F0, build({ facts: [S('day_care_covered', bool(true), { status: 'unknown' })] }));
  check(result, dep('not_stated', 'R13', undefined, { complete: false, 'gaps+': 'no_term_row' }));
  assert.notEqual(result.reason, 'conflict');
});
test('B03: a conflicting product term is R1 term_conflicting', () => {
  check(D(F0, termOnly(P('cover.daycare', { trust: 'conflicting' }))), dep('conflict', 'R1', 'term_conflicting'));
});
test('B04: a product term with trust unknown is R3 read_unknown (near-miss)', () => {
  check(D(F0, termOnly(P('cover.daycare', { trust: 'unknown' }))), dep('unverified', 'R3', 'read_unknown'));
});
test('B05: two siblings with different values are R1 sibling_slots', () => {
  check(D(F0, TWO_OWN(bool(true), bool(false))), dep('conflict', 'R1', 'sibling_slots'));
});
test('B06: two siblings with the same value are not a conflict (near-miss)', () => {
  const result = D(F0, TWO_OWN(bool(true), bool(true)));
  assert.notEqual(result.reason, 'conflict');
  check(result, dep('unverified', 'R3', 'schedule_uncited'));
});
test('B07: unclear counts as different, so two Nil cells are sibling_slots', () => {
  check(D(F0, TWO_OWN(text('Nil'), text('Nil'))), dep('conflict', 'R1', 'sibling_slots'));
});
test('B08: an unconfirmed own entry that differs from the product term is schedule_vs_term', () => {
  const record = build({ facts: [own('day_care_covered', bool(true))], terms: [P('cover.daycare', { plain: true, status: 'covered', value: bool(false) })] });
  check(D(F0, record), dep('conflict', 'R1', 'schedule_vs_term'));
});
test('B09: a confirmed entry is never compared with the product term (near-miss)', () => {
  check(D(F0, build({ terms: [P('cover.daycare', { status: 'covered', value: bool(false) })] })), B_YES);
});
test('B10: two fact keys on one term that disagree are sibling_slots (P15)', () => {
  const record = withEntries(build({ facts: [] }), [entry('day_care_covered', 'cover.daycare', 'extracted_unverified', bool(true)),
    entry('synthetic_second_key', 'cover.daycare', 'extracted_unverified', bool(false))]);
  check(D(F0, record), dep('conflict', 'R1', 'sibling_slots'));
});
test('B11: R1 beats later rows', () => {
  const record = build({ facts: [conflictingOwn('day_care_covered', [bool(true), bool(false)])], terms: [P('cover.daycare', { exc: ['SYN exception'] })] });
  check(D(without(F0, 'signals'), record), dep('conflict', 'R1'));
});

// ---- C: guards ---------------------------------------------------------------------------------------------------------------

const GUARD_MISSING = { verdict: 'depends', reason: 'guarded', row: 'R2', detail: 'negation_signal_missing', complete: true, 'gaps+': 'negation_signal_missing' };
test('C01: missing signals is negation_signal_missing', () => { check(D(without(F0, 'signals')), GUARD_MISSING); });
test('C02: signals without a negation key is negation_signal_missing', () => { check(D(form({ signals: { full_ask: false, amount_named: false } })), GUARD_MISSING); });
test('C03: empty signals is negation_signal_missing', () => { check(D(form({ signals: {} })), GUARD_MISSING); });
test('C04: signals.negation true is negation_question', () => {
  check(D(form({ signals: sig({ negation: true }) })), dep('guarded', 'R2', 'negation_question', { complete: true }));
});
test('C05: signals.negation false with the term item is not guarded (near-miss)', () => { check(D(form({ signals: sig() })), B_YES); });
test('C06: negation_question applies to every handled ask', () => {
  const record = build({ facts: [S('room_rent_limit', amt(500000)), S('waiting_initial', days(30)), S('copay_percent', pct(20))] });
  const negated = sig({ negation: true });
  for (const f of [howF('limit.room_rent', { signals: negated }), form({ ask: 'waiting', ...keys('wait.initial'), signals: negated }),
    form({ ask: 'cost_share', ...keys('share.copay'), signals: negated })]) check(D(f, record), dep('guarded', 'R2', 'negation_question'), f.ask);
});
test('C07: missing signals on how_much, waiting and cost_share is negation_signal_missing', () => {
  const record = build({ facts: [S('room_rent_limit', amt(500000)), S('waiting_initial', days(30)), S('copay_percent', pct(20))] });
  for (const f of [howF('limit.room_rent'), form({ ask: 'waiting', ...keys('wait.initial') }), form({ ask: 'cost_share', ...keys('share.copay') })]) {
    check(D(without(f, 'signals'), record), dep('guarded', 'R2', 'negation_signal_missing'), f.ask);
  }
});
test('C08: an exclusion term the wording marks covered is waiver_status', () => {
  check(D(form(keys('excl.08')), termOnly(P('excl.08', { plain: true, status: 'covered' }))), dep('guarded', 'R2', 'waiver_status'));
});
test('C09: an exclusion term marked not covered is only unverified (near-miss)', () => {
  const result = D(form(keys('excl.08')), termOnly(P('excl.08', { plain: true, status: 'not_covered' })));
  assert.notEqual(result.detail, 'waiver_status');
  check(result, dep('unverified', 'R3'));
});
test('C10: an exclusion term marked add-on is buyback_status', () => {
  check(D(form(keys('excl.08')), termOnly(P('excl.08', { plain: true, status: 'optional_addon' }))), dep('guarded', 'R2', 'buyback_status'));
});
test('C11: a product term with an exception list is exception_list', () => {
  check(D(F0, build({ terms: [P('cover.daycare', { plain: true, exc: ['synthetic exception'] })] })), dep('guarded', 'R2', 'exception_list'));
});
test('C12: the same term without exceptions or conditions leaves the yes alone (near-miss)', () => {
  check(D(F0, build({ terms: [P('cover.daycare', { plain: true })] })), B_YES);
});
test('C13: a reviewed term has unseen guard flags', () => {
  check(D(F0, termOnly(reviewed('cover.daycare', bool(true)))), dep('guarded', 'R2', 'guard_flags_unseen', { 'gaps+': 'guard_flags_unseen' }));
});
test('C14: the same term read by a machine is unverified, not guarded (near-miss)', () => {
  check(D(F0, termOnly(P('cover.daycare', { plain: true }))), dep('unverified', 'R3', 'read_unverified'));
});
test('C15: guard_flag_<name> must-fire', { skip: 'P3: the record carries no guard flags, so this row cannot fire in S3' }, () => {});
test('C16: R2 runs after R1 and before R3', () => {
  const conflict = build({ facts: [conflictingOwn('day_care_covered', [bool(true), bool(false)])], terms: [reviewed('cover.daycare', bool(true))] });
  check(D(F0, conflict), dep('conflict', 'R1'));
  const guarded = build({ facts: [S('day_care_covered', bool(true), { status: 'extracted_unverified', tier: 'insurer' })], terms: [reviewed('cover.daycare', bool(true))] });
  check(D(F0, guarded), dep('guarded', 'R2'));
});

// ---- N: negation words in the item text --------------------------------------------------------------------------------------

const negationHit = (textValue, label) => check(D(itemF('cardiac', textValue)), dep('guarded', 'R2', 'negation_item_text', { complete: true }), label ?? textValue);
const asNotItem = textValue => check(D(itemF('cancer', textValue)), dep('category_not_item', 'R9n'), textValue);
const wordList = value => value.split(' ');

test('N01: English negation words', () => {
  for (const word of wordList('no not never none nothing neither nor without wo non except excluding excluded exclude excludes exclusion unless besides barring cannot')) negationHit(`bypass ${word} stent`, word);
});
test('N02: contractions without the apostrophe', () => {
  for (const word of wordList('dont doesnt didnt isnt arent wasnt werent wont cant couldnt shouldnt wouldnt havent hasnt hadnt aint')) negationHit(`bypass ${word} stent`, word);
});
test('N03: straight apostrophe contractions', () => {
  for (const word of ["doesn't", "don't", "isn't", "wasn't", "aren't", "won't", "can't", "ain't", "couldn't"]) negationHit(`bypass ${word} stent`, word);
});
test('N04: apostrophe-like characters inside doesn_t', () => {
  for (const mark of ['\u2019', '\u2018', '`', '\u00B4', '\u02BC', '\u2032']) negationHit(`doesn${mark}t`, mark);
});
test('N05: contraction stems count as whole words', () => {
  for (const word of wordList('doesn don isn wasn aren won can')) negationHit(word, word);
  negationHit('can I get this');
  negationHit('can bypass');
});
test('N06: Hinglish negation words', () => {
  for (const word of wordList('nahi nahin nahee nhi nhin nai na naa mat bina bagair bagaer alawa alava siwa siwaay sivay chhodkar chodke')) negationHit(`stent ${word}`, word);
});
test('N07: Devanagari negation words', () => {
  for (const word of ['\u0928\u0939\u0940\u0902', '\u0928\u0939\u0940', '\u0928', '\u092E\u0924', '\u092C\u093F\u0928\u093E', '\u0938\u093F\u0935\u093E', '\u0905\u0932\u093E\u0935\u093E']) negationHit(word, word);
  negationHit('\u0926\u093E\u0902\u0924 \u0915\u093E \u092C\u093F\u0928\u093E');
});
test('N08: negation phrases', () => {
  for (const phrase of ['other than', 'but not', 'instead of', 'apart from', 'save for', 'aside from', 'ke alawa', 'ke siva']) negationHit(`stent ${phrase} bypass`, phrase);
});
test('N09: w/o anywhere counts', () => {
  for (const value of ['w/o stent', 'stent w/o', 'knee-w/o-x', 'W/O', 'w/out']) negationHit(value);
});
test('N10: case and punctuation do not hide a negation word', () => {
  for (const value of ['NOT', 'Not.', 'no,thanks', 'non-network', '(never)', 'Excluded:']) negationHit(value);
});
test('N11: words that only contain a negation word are not negation (near-miss)', () => {
  for (const word of ['maternity', 'cancer', 'organ donor', 'nasal', 'noted', 'nonstop', 'cannon', 'another', 'nano', 'knot', 'onset', 'canal', 'donate']) asNotItem(word);
});
test('N12: Devanagari words that start with a negation word are not negation', () => {
  for (const word of ['\u0928\u093E\u092D\u093F', '\u092E\u0924\u0926\u093E\u0928', '\u0928\u092F\u093E', '\u092C\u093F\u0928\u093E\u0915\u093E']) asNotItem(word);
});
test('N13: negation text with category none is negation_item_text', () => {
  check(D(itemF('none', 'no stent')), dep('guarded', 'R2', 'negation_item_text'));
});
test('N14: missing full_ask and amount_named count as true', () => {
  check(D(form({ ...keys('limit.icu'), signals: { negation: false } }), limitRecord()), dep('limit_vs_amount', 'R9a', 'amount_named'));
  check(D(form({ signals: { negation: false } })), B_YES);
});
test('N15: Nil and dash cells are not negation', () => {
  for (const value of ['-', 'nil', 'n/a']) check(D(itemF('cardiac', value)), dep('category_not_item', 'R9n'), value);
});

// ---- E: trust ---------------------------------------------------------------------------------------------------------------

test('E01: an unconfirmed own entry is schedule_uncited, never yes or no', () => {
  check(D(F0, build({ facts: [own('day_care_covered', bool(true))] })), dep('unverified', 'R3', 'schedule_uncited'));
});
test('E02: an unknown slot is R13', () => {
  check(D(F0, build({ facts: [S('day_care_covered', bool(true), { status: 'unknown' })] })), dep('not_stated', 'R13', undefined, { complete: false, 'gaps+': 'no_term_row' }));
});
test('E03: an unchecked insurer entry is schedule_insurer', () => {
  check(D(F0, build({ facts: [S('day_care_covered', bool(true), { status: 'extracted_unverified', tier: 'insurer' })] })), dep('unverified', 'R3', 'schedule_insurer'));
});
test('E04: a reference entry is schedule_reference', () => {
  check(D(F0, build({ facts: [S('day_care_covered', bool(true), { status: 'reviewed_reference', tier: 'reference' })] })), dep('unverified', 'R3', 'schedule_reference'));
});
test('E05: P8, an insurer-tier reviewed_reference entry is schedule_reference', () => {
  check(D(F0, build({ facts: [S('day_care_covered', bool(true), { status: 'reviewed_reference', tier: 'insurer' })] })), dep('unverified', 'R3', 'schedule_reference', { complete: true }));
});
test('E06: a machine-read product term alone is read_unverified', () => {
  check(D(F0, termOnly(P('cover.daycare', { plain: true }))), dep('unverified', 'R3', 'read_unverified'));
});
test('E07: trust unknown is read_unknown', () => {
  check(D(F0, termOnly(P('cover.daycare', { trust: 'unknown' }))), dep('unverified', 'R3', 'read_unknown'));
});
test('E08: trust conflicting is term_conflicting', () => {
  check(D(F0, termOnly(P('cover.daycare', { trust: 'conflicting' }))), dep('conflict', 'R1', 'term_conflicting'));
});
test('E09: a reviewed term with a condition is guarded before R9', () => {
  check(D(F0, termOnly(reviewed('cover.daycare', bool(true), { cond: ['plan_variant:gold'] }))), dep('guarded', 'R2', 'guard_flags_unseen'));
});
test('E10: a reviewed term with an exception is exception_list', () => {
  check(D(F0, termOnly(reviewed('cover.daycare', bool(true), { exc: ['synthetic exception'] }))), dep('guarded', 'R2', 'exception_list', { complete: true }));
});
test('E11: a machine entry with page and quote is still schedule_uncited', () => {
  check(D(F0, build({ facts: [own('day_care_covered', bool(true))] })), dep('unverified', 'R3', 'schedule_uncited'));
});
test('E12: a trusted source is a yes (positive control)', () => { check(D(F0), { verdict: 'yes', reason: 'covered', row: 'R11' }); });
test('E13: a confirmed entry wins over a differing untrusted product term', () => {
  check(D(F0, build({ terms: [P('cover.daycare', { status: 'covered', value: bool(false) })] })), { verdict: 'yes', reason: 'covered', row: 'R11' });
});
test('E14: untrusted sources never give yes or no on any handled ask', () => {
  const sources = [build({ facts: [own('ambulance_limit', amt(300000)), own('waiting_initial', days(30)), own('copay_percent', pct(20))] }),
    build({ facts: [S('ambulance_limit', amt(300000), { status: 'extracted_unverified', tier: 'insurer' }), S('waiting_initial', days(30), { status: 'extracted_unverified', tier: 'insurer' }),
      S('copay_percent', pct(20), { status: 'extracted_unverified', tier: 'insurer' })] }),
    termOnly(P('cover.ambulance', { value: { kind: 'amount', n: 300000, unit: 'paise', per: null }, status: 'covered_with_limit' }),
      P('wait.initial', { status: 'covered_after_wait', value: { kind: 'days', n: 30, unit: 'days', per: null } }),
      P('share.copay', { status: 'covered_with_limit', value: { kind: 'percent_of_claim', n: 2000, unit: 'basis_points', per: null } }))];
  for (const record of sources) {
    for (const f of [form({ ask: 'how_much', ...keys('cover.ambulance') }), form({ ask: 'waiting', ...keys('wait.initial') }), form({ ask: 'cost_share', ...keys('share.copay') })]) {
      const result = D(f, record);
      assert.notEqual(result.verdict, 'yes');
      assert.notEqual(result.verdict, 'no');
      assert.equal(result.verdict, 'depends', f.ask);
    }
  }
});
test('E15: no fixture in this file ever outputs no', () => {
  for (const { result } of [...SEEN, ...SWEEP.map(([f, record]) => ({ result: decide(f, record, T0) }))]) assert.ok(['yes', 'depends', 'stated'].includes(result.verdict), result.verdict);
});
test('E16: an own entry without page or quote is schedule_uncited (P2)', () => {
  check(D(F0, build({ facts: [own('day_care_covered', bool(true))] })), dep('unverified', 'R3', 'schedule_uncited', { complete: true, 'gaps+': 'schedule_uncited' }));
});
test('E17: a confirmed own entry without page or quote is trusted', () => { check(D(F0), B_YES); });
test('E18: reviewed with plain answer but a status that cannot be derived', { skip: 'unreachable in S3: R2 guard_flags_unseen sits in front of every reviewed term' }, () => {});

// ---- F: add-on, exclusion and member rows --------------------------------------------------------------------------------------

test('F01: R4 member_excluded must-fire', { skip: 'P6: R4 is always false in v1' }, () => {});
test('F02: a member with a listed condition is ped_listed, never member_excluded (near-miss)', () => {
  check(D(F0, build({ members: [M1('2020-01-01', ['c-synth-1'])] })), dep('ped_listed', 'R8p'));
});
test('F03: R5 excluded must-fire', { skip: 'P4: unreachable in S3' }, () => {});
test('F04: a confirmed false on an exclusion is no_rule, never no', () => {
  check(D(form(keys('excl.08')), build({ facts: [S('clause_exclusion', bool(false), { scope: 'excl08' })] })), dep('no_rule', 'R14'));
});
test('F05: a confirmed true on an exclusion is no_rule', () => {
  check(D(form(keys('excl.08')), build({ facts: [S('clause_exclusion', bool(true), { scope: 'excl08' })] })), dep('no_rule', 'R14'));
});
test('F06: R6 addon_not_bought must-fire', { skip: 'P4: unreachable in S3' }, () => {});
test('F07: an add-on status with no add-ons bought is addon_unknown, never no (near-miss)', () => {
  const record = build({ facts: [S('day_care_covered', bool(true)), S('addons_section_read', bool(true)), S('addons_opted', text('none'))],
    terms: [P('cover.daycare', { plain: true, status: 'optional_addon' })] });
  check(D(F0, record), dep('addon_unknown', 'R7'));
});
test('F08: R7 must-fire', () => {
  check(D(F0, build({ terms: [P('cover.daycare', { plain: true, status: 'optional_addon' })] })), dep('addon_unknown', 'R7', undefined, { complete: true }));
});
test('F09: the same term with status covered is a yes (near-miss)', () => {
  check(D(F0, build({ terms: [P('cover.daycare', { plain: true, status: 'covered' })] })), { verdict: 'yes', reason: 'covered', row: 'R11' });
});
test('F10: mixed_terms must-fire', { skip: 'P4: no no verdict exists in S3' }, () => {});

// ---- H: waits ----------------------------------------------------------------------------------------------------------------

const RUNNING = (detail, end) => dep('wait_running', 'R8', detail, { ...(end ? {} : {}) });
const runningAt = (result, detail, end) => { check(result, dep('wait_running', 'R8', detail)); if (end) assert.equal(endOf(result), end); };
const matForm = (over = {}) => maternityF(over);

test('H01: R8a, no maternity wait source', () => {
  check(D(matForm(), build({ facts: [S('maternity_covered', bool(true))] })), dep('wait_not_read', 'R8a', undefined, { complete: true }));
});
test('H02: R8a, an unverified wait of 0 days', () => {
  check(D(matForm(), build({ facts: [S('maternity_covered', bool(true)), own('waiting_maternity', days(0))] })), dep('wait_not_read', 'R8a'));
});
test('H03: R8a, an unverified wait that is not stated', () => {
  check(D(matForm(), build({ facts: [S('maternity_covered', bool(true)), own('waiting_maternity', days(270), { status: 'not_stated' })] })), dep('wait_not_read', 'R8a'));
});
test('H04: a confirmed wait of 0 days is trusted and skipped (near-miss)', () => {
  check(D(matForm(), build({ facts: [S('maternity_covered', bool(true)), S('waiting_maternity', days(0))] })), B_YES);
});
test('H05: an unverified wait of 270 days is a running wait, not wait_not_read (near-miss)', () => {
  const result = D(matForm(), WM({ trusted: false }), '2026-06-01');
  runningAt(result, 'anchor_printed', '2026-10-01');
  assert.notEqual(result.reason, 'wait_not_read');
});
test('H06: a non-maternity cover with no wait data is a yes (near-miss)', () => { check(D(F0), B_YES); });
test('H07: a passed wait from an untrusted source is wait_unverified', () => {
  check(D(matForm(), WM({ trusted: false })), dep('wait_date_unknown', 'R8', 'wait_unverified', { 'gaps+': 'wait_unverified' }));
});
test('H08: a passed trusted wait with only a printed start is wait_anchor_unconfirmed', () => {
  check(D(matForm(), WM()), dep('wait_anchor_unconfirmed', 'R8'));
});
test('H09: a passed trusted wait with a confirmed start is a yes', () => {
  check(D(matForm(), WM({ C: '2026-01-01' })), { verdict: 'yes', reason: 'covered', row: 'R11' });
});
test('H10: a confirmed start earlier than the printed one leaves the start unconfirmed', () => {
  check(D(matForm(), WM({ C: '2025-06-01' })), dep('wait_anchor_unconfirmed', 'R8'));
});
test('H11: a confirmed start later than the printed one is the anchor', () => {
  const result = D(matForm(), WM({ C: '2026-06-01' }));
  runningAt(result, 'anchor_confirmed', '2027-03-01');
});
test('H12: the day before the end is still running', () => {
  runningAt(D(matForm(), WM({ C: '2026-01-01' }), '2026-09-30'), 'anchor_confirmed', '2026-10-01');
});
test('H13: on the end day the wait is still running', () => {
  runningAt(D(matForm(), WM({ C: '2026-01-01' }), '2026-10-01'), 'anchor_confirmed', '2026-10-01');
});
test('H14: the day after the end is a yes', () => {
  check(D(matForm(), WM({ C: '2026-01-01' }), '2026-10-02'), { verdict: 'yes', reason: 'covered', row: 'R11' });
});
test('H15: 730 days is 24 months, the later end is taken', () => {
  const record = WM({ waitDays: 730, since: '2024-01-01', C: '2024-01-01' });
  runningAt(D(matForm(), record, '2025-12-31'), 'anchor_confirmed');
  runningAt(D(matForm(), record, '2026-01-01'), 'anchor_confirmed', '2026-01-01');
  check(D(matForm(), record, '2026-01-02'), { verdict: 'yes', reason: 'covered', row: 'R11' });
});
test('H16: 24 months across a leap day ends on the calendar month end', () => {
  const record = WM({ waitDays: 730, since: '2023-03-01', C: '2023-03-01' });
  runningAt(D(matForm(), record, '2025-03-01'), 'anchor_confirmed', '2025-03-01');
  check(D(matForm(), record, '2025-03-02'), { verdict: 'yes', reason: 'covered', row: 'R11' });
});
test('H17: a wait that starts on a leap day', () => {
  const record = WM({ waitDays: 1460, since: '2024-02-29', C: '2024-02-29' });
  runningAt(D(matForm(), record, '2028-02-29'), 'anchor_confirmed', '2028-02-29');
  check(D(matForm(), record, '2028-03-01'), { verdict: 'yes', reason: 'covered', row: 'R11' });
});
test('H18: P23, 30 days from 31 January keeps the day-count end', () => {
  const record = WM({ waitDays: 30, since: '2027-01-31', C: '2027-01-31' });
  runningAt(D(matForm(), record, '2027-03-01'), 'anchor_confirmed', '2027-03-02');
  runningAt(D(matForm(), record, '2027-03-02'), 'anchor_confirmed', '2027-03-02');
  check(D(matForm(), record, '2027-03-03'), { verdict: 'yes', reason: 'covered', row: 'R11' });
});
test('H19: a length that is not whole months is counted in days', () => {
  const record = WM({ waitDays: 45, since: '2026-01-01', C: '2026-01-01' });
  runningAt(D(matForm(), record, '2026-02-15'), 'anchor_confirmed', '2026-02-15');
  check(D(matForm(), record, '2026-02-16'), { verdict: 'yes', reason: 'covered', row: 'R11' });
});
test('H20: an unclear or conflicting wait length is wait_n_unknown', () => {
  const unclear = build({ facts: [S('maternity_covered', bool(true)), S('waiting_maternity', text('two years'))] });
  check(D(matForm(), unclear), dep('wait_date_unknown', 'R8', 'wait_n_unknown'));
  const conflicting = build({ facts: [S('maternity_covered', bool(true)), conflictingOwn('waiting_maternity', [days(270), days(730)])] });
  check(D(matForm(), conflicting), dep('wait_date_unknown', 'R8', 'wait_n_unknown'));
});
test('H21: a missing or invalid insuredSince is anchor_missing', () => {
  const bad = [null, undefined, '', '2020-02-30', '20200101', 'yesterday', 20200101, '2020-1-1', '2020-13-01', '2020-01-01T00:00:00Z'];
  for (const since of bad) {
    const member = M1(since);
    if (since === undefined) delete member.insuredSince;
    check(D(matForm(), WM({ members: [member] })), dep('wait_date_unknown', 'R8', 'anchor_missing', { 'gaps+': 'anchor_missing' }), String(since));
  }
});
test('H22: a future insuredSince is a valid date', () => {
  const result = D(matForm(), WM({ since: '2031-01-01' }));
  check(result, dep('wait_running', 'R8', 'anchor_printed', { complete: true }));
  assert.equal(endOf(result), '2031-10-01');
});
test('H23: an invalid continuous-cover date is ignored', () => {
  check(D(matForm(), WM({ C: '2026-13-40' })), dep('wait_anchor_unconfirmed', 'R8'));
});
test('H24: policy start and renewal dates never anchor a wait', () => {
  const record = WM({ since: null, extra: [S('start_date', iso('2020-01-01')), S('renewal_date', iso('2026-04-01'))] });
  check(D(matForm(), record), dep('wait_date_unknown', 'R8', 'anchor_missing'));
});
test('H25: the end comes from insuredSince, not from a policy start date', () => {
  const record = WM({ since: '2026-01-01', extra: [S('start_date', iso('2019-01-01')), S('renewal_date', iso('2020-01-01'))] });
  runningAt(D(matForm(), record, '2026-06-01'), 'anchor_printed', '2026-10-01');
});
test('H26: a later renewal date is not used', () => {
  check(D(matForm(), WM({ since: '2020-01-01', extra: [S('renewal_date', iso('2026-12-01'))] })), dep('wait_anchor_unconfirmed', 'R8'));
});
test('H27: no resolved member is anchor_missing', () => {
  const record = WM({ members: [M('self', '2020-01-01', [], 'not_on_policy')] });
  check(D(matForm({ member: 'all' }), record), dep('wait_date_unknown', 'R8', 'anchor_missing'));
});
test('H28: a member with no date makes the answer wait_date_unknown first', () => {
  const record = WM({ members: [M('self', null), M('spouse', '2026-12-01')] });
  check(D(matForm({ member: 'all' }), record), dep('wait_date_unknown', 'R8', 'anchor_missing'));
});
test('H29: the latest end of several members is returned', () => {
  const record = WM({ members: [M('self', '2026-01-01'), M('spouse', '2026-03-01')] });
  runningAt(D(matForm({ member: 'all' }), record, '2026-06-01'), 'anchor_printed', '2026-12-01');
});
test('H30: running beats anchor_unconfirmed', () => {
  const record = WM({ members: [M('self', '2020-01-01'), M('spouse', '2026-06-01')] });
  check(D(matForm({ member: 'all' }), record), dep('wait_running', 'R8'));
});
test('H31: a named member uses their own date', () => {
  const record = WM({ members: [M('self', '2020-01-01'), M('spouse', '2026-06-01')] });
  check(D(matForm({ member: 'spouse' }), record), dep('wait_running', 'R8'));
});
test('H32: a trusted reviewed wait term counts', () => {
  const record = build({ facts: [S('maternity_covered', bool(true)), S('continuous_coverage_since', iso('2026-01-01'))], members: [M1('2026-01-01')],
    terms: [reviewed('wait.maternity', days(270))] });
  check(D(matForm(), record), { verdict: 'yes', reason: 'covered', row: 'R11' });
});
test('H33: wait.initial applies to every is_covered ask when any source holds it', () => {
  const record = build({ facts: [S('day_care_covered', bool(true)), S('waiting_initial', days(30))], members: [M1('2026-12-10')] });
  const result = D(F0, record);
  check(result, dep('wait_running', 'R8', 'anchor_printed', { complete: true }));
  assert.equal(endOf(result), '2027-01-10');
});
test('H34: the PED wait applies only when it is a term key', () => {
  check(D(F0, build({ facts: [S('day_care_covered', bool(true)), S('waiting_ped', days(730))] })), B_YES);
});
test('H35: the PED wait as the term itself', () => {
  check(D(form(keys('wait.ped')), build({ facts: [S('waiting_ped', days(730))], members: [M1('2026-06-01')] })), dep('wait_running', 'R8'));
});
test('H36: a wait term itself never gives a yes', () => {
  check(D(form(keys('wait.initial')), build({ facts: [S('waiting_initial', days(30)), S('continuous_coverage_since', iso('2020-01-01'))] })), dep('no_rule', 'R14'));
});
const specificWaits = facts => build({ facts: [S('day_care_covered', bool(true)), S('continuous_coverage_since', iso('2025-06-01')), ...facts], members: [M1('2025-06-01')] });
test('H37: a named condition wait and the general wait, the latest end is returned', () => {
  const record = specificWaits([S('waiting_specific', days(365), { scope: 'cataract' }), S('waiting_specific', days(730))]);
  const result = D(itemF('ophthalmic', 'cataract'), record);
  runningAt(result, 'anchor_confirmed', '2027-06-01');
});
test('H38: category joint_replacement selects the specified-disease wait', () => {
  runningAt(D(itemF('joint_replacement', ''), specificWaits([S('waiting_specific', days(730))])), 'anchor_confirmed');
});
test('H39: the underscore text form matches the wait phrase', () => {
  check(D(itemF('orthopaedic', 'joint_replacement'), specificWaits([S('waiting_specific', days(730))])), dep('wait_running', 'R8'));
});
test('H40: a category alone does not select a named wait', () => {
  check(D(itemF('ophthalmic', ''), specificWaits([S('waiting_specific', days(730), { scope: 'cataract' })])), dep('category_not_item', 'R9n'));
});
test('H41: an unrelated item with a running specified-disease wait is category_not_item', () => {
  check(D(itemF('orthopaedic', 'knee'), specificWaits([S('waiting_specific', days(730))])), dep('category_not_item', 'R9n'));
});
test('H42: every wait phrase selects its own wait', () => {
  const phrases = { cataract: 'cataract', hernia: 'hernia', 'joint replacement': 'joint_replacement', hysterectomy: 'hysterectomy', piles: 'piles', tonsil: 'tonsil' };
  for (const [phrase, scope] of Object.entries(phrases)) check(D(itemF('other', phrase), specificWaits([S('waiting_specific', days(730), { scope })])), dep('wait_running', 'R8'), phrase);
});
test('H43: a wait phrase must match whole tokens', () => {
  check(D(itemF('other', 'tonsillectomy'), specificWaits([S('waiting_specific', days(730), { scope: 'tonsil' })])), dep('category_not_item', 'R9n'));
  runningAt(D(itemF('other', 'hernia repair'), specificWaits([S('waiting_specific', days(730), { scope: 'hernia' })])), 'anchor_confirmed', '2027-06-01');
});
test('H44: a named wait that is not held is skipped', () => {
  check(D(itemF('ophthalmic', 'cataract'), specificWaits([])), dep('category_not_item', 'R9n'));
});
test('H45: an untrusted wait of 0 days on a named condition is wait_unverified', () => {
  check(D(itemF('ophthalmic', 'cataract'), specificWaits([own('waiting_specific', days(0), { scope: 'cataract' })])), dep('wait_date_unknown', 'R8', 'wait_unverified'));
});
test('H46: an insurer-tier wait of 0 days on maternity is wait_not_read', () => {
  const record = build({ facts: [S('maternity_covered', bool(true)), S('waiting_maternity', days(0), { status: 'extracted_unverified', tier: 'insurer' })] });
  check(D(matForm(), record), dep('wait_not_read', 'R8a'));
});

// ---- I: pre-existing disease list ------------------------------------------------------------------------------------------

test('I01: a null or absent listed-condition list is ped_listed', () => {
  check(D(F0, build({ members: [M1('2020-01-01', null)] })), dep('ped_listed', 'R8p', undefined, { 'gaps+': 'ped_list_unknown' }));
  const bare = M1();
  delete bare.listedConditions;
  check(D(F0, build({ members: [bare] })), dep('ped_listed', 'R8p', undefined, { 'gaps+': 'ped_list_unknown' }));
});
test('I02: a listed condition is ped_listed', () => {
  check(D(F0, build({ members: [M1('2020-01-01', ['c-synth-1'])] })), dep('ped_listed', 'R8p'));
});
test('I03: an empty list is a yes (near-miss)', () => { check(D(F0, build({ members: [M1('2020-01-01', [])] })), B_YES); });
test('I04: no member resolved is ped_listed', () => {
  check(D(form({ member: 'all' }), build({ members: [M('self', '2020-01-01', [], 'not_on_policy')] })), dep('ped_listed', 'R8p'));
});
test('I05: one member with a listed condition is enough', () => {
  check(D(form({ member: 'all' }), build({ members: [M('self', '2020-01-01', []), M('spouse', '2020-01-01', ['c-synth-2'])] })), dep('ped_listed', 'R8p'));
});
test('I06: R8p is for is_covered only (near-miss)', () => {
  const record = build({ facts: [S('room_rent_limit', amt(500000))], members: [M1('2020-01-01', ['c-synth-1'])] });
  check(D(howF('limit.room_rent'), record), { verdict: 'stated', reason: 'value_stated', detail: 'limit_value' });
});
test('I07: a running wait comes before ped_listed', () => {
  const record = WM({ members: [M1('2026-06-01', ['c-synth-1'])] });
  check(D(matForm(), record), dep('wait_running', 'R8'));
});

// ---- J: conditions on a product term -----------------------------------------------------------------------------------------

const withCondition = (cond, extra = {}) => build({ facts: [S('day_care_covered', bool(true))], terms: [P('cover.daycare', { plain: true, status: 'covered', cond, ...extra })] });
test('J01: the first typed condition names the reason', () => {
  const cases = [['plan_variant:gold', 'limit_needs_plan_variant'], ['si_band=5l', 'limit_needs_si_band'], ['age_band:60+', 'limit_needs_age_band'], ['zone=a', 'limit_needs_zone'],
    ['member_type:child', 'limit_needs_member_type'], ['addon_required:x', 'limit_needs_addon_required']];
  for (const [condition, reason] of cases) check(D(F0, withCondition([condition])), dep(reason, 'R9'), condition);
});
test('J02: untyped conditions are limit_needs_condition', () => {
  for (const condition of ['other:x', 'plan_variant', 'zone2:b', 'age_band']) check(D(F0, withCondition([condition])), dep('limit_needs_condition', 'R9'), condition);
});
test('J03: only the first condition counts', () => {
  check(D(F0, withCondition(['other:x', 'zone=a'])), dep('limit_needs_condition', 'R9'));
  check(D(F0, withCondition(['zone=a', 'other:x'])), dep('limit_needs_zone', 'R9'));
});
test('J04: an empty condition list leaves the yes alone (near-miss)', () => { check(D(F0, withCondition([])), B_YES); });
test('J05: P5, any condition beside a confirmed fact gives depends', () => {
  const result = D(F0, withCondition(['zone=a']));
  check(result, dep('limit_needs_zone', 'R9'));
  assert.notEqual(result.verdict, 'yes');
});
test('J06: R9 beats R9a', () => {
  const record = build({ facts: [S('room_rent_limit', amt(500000))], terms: [P('limit.room_rent', { plain: true, status: 'covered_with_limit', cond: ['si_band=5l'] })] });
  check(D(howF('limit.room_rent', { signals: sig({ amount_named: true }) }), record), dep('limit_needs_si_band', 'R9'));
});
test('J07: R9 beats R9s', () => {
  const record = build({ facts: [S('day_care_covered', bool(true)), S('copay_percent', pct(20))], terms: [P('cover.daycare', { plain: true, cond: ['zone=a'] })] });
  check(D(F0, record), dep('limit_needs_zone', 'R9'));
});
test('J08: R9 applies when the deciding source says not covered', () => {
  const record = build({ facts: [S('day_care_covered', bool(false))], terms: [P('cover.daycare', { plain: true, cond: ['zone=a'] })] });
  check(D(F0, record), dep('limit_needs_zone', 'R9'));
});

// ---- K: share, item, signals and limits ---------------------------------------------------------------------------------------

const shareRecord = (...facts) => build({ facts: [S('day_care_covered', bool(true)), ...facts] });
const icuF = (over = {}) => form({ ...keys('limit.icu'), ...over });
const STATED_LIMIT = { verdict: 'stated', reason: 'value_stated', row: 'RV', detail: 'limit_value' };

test('K01: a confirmed co-payment is covered_with_share', () => { check(D(F0, shareRecord(S('copay_percent', pct(20)))), dep('covered_with_share', 'R9s')); });
test('K02: a confirmed deductible is covered_with_share', () => { check(D(F0, shareRecord(S('deductible', amt(1000000)))), dep('covered_with_share', 'R9s')); });
test('K03: R9s comes before R9a and R10 on a covered limit', () => {
  check(D(icuF(), limitRecord([S('copay_percent', pct(10))])), dep('covered_with_share', 'R9s'));
});
test('K04: an unclear share is not clear', () => { check(D(F0, shareRecord(S('copay_percent', text('Nil')))), dep('covered_with_share', 'R9s')); });
test('K05: a conflicting share is not clear', () => {
  check(D(F0, shareRecord(conflictingOwn('copay_percent', [pct(0), pct(20)]))), dep('covered_with_share', 'R9s'));
});
test('K06: a confirmed co-payment of 0 is clear (near-miss)', () => {
  check(D(F0, shareRecord(S('copay_percent', pct(0)))), { ...B_YES, shareClear: true });
});
test('K07: no share term, or a share term that is not stated, is clear', () => {
  check(D(F0), { ...B_YES, shareClear: true });
  check(D(F0, build({ terms: [P('share.copay', { status: 'not_stated' })] })), { ...B_YES, shareClear: true });
});
test('K08: R9s is is_covered only, how_much states the limit with shareClear false (near-miss)', () => {
  check(D(howF('limit.room_rent'), build({ facts: [S('room_rent_limit', amt(500000)), S('copay_percent', pct(20))] })), { ...STATED_LIMIT, shareClear: false });
});
test('K09: a category other than none is category_not_item', () => { check(D(itemF('cardiac', '')), dep('category_not_item', 'R9n')); });
test('K10: an item text with category none is category_not_item', () => { check(D(itemF('none', 'knee')), dep('category_not_item', 'R9n')); });
test('K11: a named treatment in a covered category is category_not_item', () => {
  check(D(itemF('joint_replacement', 'knee_replacement')), dep('category_not_item', 'R9n'));
});
test('K12: the item that is the term is a yes (near-miss)', () => { check(D(itemF('none', '')), B_YES); });
test('K13: R12 on admin and share terms with a named item', () => {
  const record = build({ facts: [S('claim_intimation_window', days(2)), S('copay_percent', pct(20))] });
  check(D(howF('admin.claim_intimation', { item: { category: 'cardiac', text: '' } }), record), dep('category_not_item', 'R12'));
  check(D(form({ ask: 'cost_share', ...keys('share.copay'), item: { category: 'cardiac', text: '' } }), record), dep('category_not_item', 'R12'));
});
test('K14: a wait term with a named item still states the wait (near-miss for R12)', () => {
  check(D(form({ ask: 'waiting', ...keys('wait.initial'), item: { category: 'cardiac', text: 'bypass' } }), build({ facts: [S('waiting_initial', days(30))] })),
    { verdict: 'stated', reason: 'value_stated', detail: 'wait_value' });
});
test('K15: R9n comes before R9a', () => {
  check(D(icuF({ item: { category: 'cardiac', text: '' }, signals: sig({ amount_named: true }) }), limitRecord()), dep('category_not_item', 'R9n'));
});
test('K16: R9a on is_covered', () => {
  check(D(icuF({ signals: sig({ amount_named: true }) }), limitRecord()), dep('limit_vs_amount', 'R9a', 'amount_named'));
});
test('K17: R9a on how_much', () => {
  check(D(howF('limit.room_rent', { signals: sig({ amount_named: true }) }), limitRecord([], 'room_rent_limit')), dep('limit_vs_amount', 'R9a', 'amount_named'));
});
test('K18: amount_named on other asks never gives limit_vs_amount', () => {
  const named = sig({ amount_named: true });
  for (const ask of ['waiting', 'cost_share']) check(D(form({ ask, ...keys('limit.icu'), signals: named }), limitRecord()), { verdict: 'depends', reason: 'ask_term_mismatch' }, ask);
  for (const ask of ['process', 'schedule_fact', 'other']) check(D(form({ ask, ...keys('limit.icu'), signals: named }), limitRecord()), { verdict: 'depends', reason: 'ask_not_handled' }, ask);
});
test('K19: R9f on is_covered and how_much', () => {
  const full = sig({ full_ask: true });
  check(D(icuF({ signals: full }), limitRecord()), dep('limit_vs_amount', 'R9f', 'full_ask'));
  check(D(form({ ask: 'how_much', ...keys('limit.icu'), signals: full }), limitRecord()), dep('limit_vs_amount', 'R9f', 'full_ask'));
});
test('K20: both signals true give amount_named first', () => {
  check(D(icuF({ signals: sig({ full_ask: true, amount_named: true }) }), limitRecord()), dep('limit_vs_amount', 'R9a', 'amount_named'));
});
test('K21: a capped item with both signals false is yes, then stated (near-miss)', () => {
  check(D(icuF(), limitRecord()), { verdict: 'yes', reason: 'covered_limit', row: 'R10' });
  check(D(form({ ask: 'how_much', ...keys('limit.icu') }), limitRecord()), { verdict: 'stated', reason: 'value_stated', detail: 'limit_value' });
});
test('K22: amount_named on a plain cover is a yes (near-miss)', () => {
  check(D(form({ signals: sig({ amount_named: true }) })), B_YES);
});
test('K23: a cover with an amount is covered_limit', () => {
  check(D(F0, build({ facts: [S('day_care_covered', amt(500000))] })), { verdict: 'yes', reason: 'covered_limit', row: 'R10' });
});
test('K24: a cover with a day count above 0 is covered_limit', () => {
  check(D(F0, build({ facts: [S('day_care_covered', days(30))] })), { verdict: 'yes', reason: 'covered_limit', row: 'R10' });
});
test('K25: a limit with a percent above 0 is covered_limit', () => {
  check(D(icuF(), limitRecord([], 'icu_limit', pct(50))), { verdict: 'yes', reason: 'covered_limit', row: 'R10' });
});
test('K26: a limit of 0 is no_rule', () => { check(D(icuF(), limitRecord([], 'icu_limit', amt(0))), dep('no_rule', 'R14')); });
test('K27: a cover amount of 0 is no_rule', () => { check(D(F0, build({ facts: [S('day_care_covered', amt(0))] })), dep('no_rule', 'R14')); });
test('K28: a sublimit key is covered_limit', () => {
  check(D(form(keys('sublimit.ophthalmic')), build({ facts: [S('sub_limit', amt(2500000), { scope: 'cataract' })] })), { verdict: 'yes', reason: 'covered_limit', row: 'R10' });
});
test('K29: a room rent cap on is_covered is covered_limit', () => {
  check(D(form(keys('limit.room_rent')), limitRecord([], 'room_rent_limit')), { verdict: 'yes', reason: 'covered_limit', row: 'R10' });
});
test('K30: R9s beats R10', () => {
  check(D(form(keys('limit.room_rent')), limitRecord([S('copay_percent', pct(10))], 'room_rent_limit')), dep('covered_with_share', 'R9s'));
});

// ---- L: stated values and unclear cells --------------------------------------------------------------------------------------------

const costF = (termKey, over = {}) => form({ ask: 'cost_share', ...keys(termKey), ...over });
const waitF = (termKey, over = {}) => form({ ask: 'waiting', ...keys(termKey), ...over });
const stated = detail => ({ verdict: 'stated', reason: 'value_stated', row: 'RV', detail });
const NIL_CELLS = ['nil', 'nill', 'null', 'na', 'n/a', 'n.a', 'n. a', 'not applicable', 'not available', 'none', 'not opted', '-', '--', '---', '\u2014', '\u2013', ''];
const BARS = ['|', '\uFF5C', '\u2502', '\u00A6'];

test('L01: share percent is stated', () => { check(D(costF('share.copay'), build({ facts: [S('copay_percent', pct(20))] })), { ...stated('share_percent'), complete: true }); });
test('L02: share amount is stated', () => { check(D(costF('share.deductible'), build({ facts: [S('deductible', amt(1000000))] })), stated('share_amount')); });
test('L03: share none is stated, never a yes', () => {
  const result = D(costF('share.copay'), build({ facts: [S('copay_percent', pct(0))] }));
  check(result, stated('share_none'));
  assert.notEqual(result.verdict, 'yes');
});
test('L04: how_much on a co-payment is stated', () => { check(D(howF('share.copay'), build({ facts: [S('copay_percent', pct(20))] })), stated('share_percent')); });
test('L05: a wait value is stated', () => { check(D(waitF('wait.initial'), build({ facts: [S('waiting_initial', days(730))] })), stated('wait_value')); });
test('L06: a wait of 0 is wait_none', () => { check(D(waitF('wait.initial'), build({ facts: [S('waiting_initial', days(0))] })), stated('wait_none')); });
test('L07: a limit value is stated with its per', () => {
  const result = D(howF('limit.room_rent'), limitRecord([], 'room_rent_limit'));
  check(result, STATED_LIMIT);
  assert.equal(result.values[0].per, 'day');
});
test('L08: how_much on a cover with an amount is limit_value', () => {
  check(D(howF('cover.daycare'), build({ facts: [S('day_care_covered', amt(500000))] })), STATED_LIMIT);
});
test('L09: RV limit_none must-fire', { skip: 'no trusted source can derive status covered on a limit term in S3 (spec v2 E row B10)' }, () => {});
test('L10: an admin value is stated', () => {
  check(D(howF('admin.claim_intimation'), build({ facts: [S('claim_intimation_window', days(2))] })), stated('admin_value'));
});
test('L11: covered with no value to state is no_rule (near-miss)', () => { check(D(howF('cover.daycare')), dep('no_rule', 'R14')); });
test('L12: a Nil wait is no_rule (near-miss)', () => { check(D(waitF('wait.initial'), build({ facts: [S('waiting_initial', text('Nil'))] })), dep('no_rule', 'R14')); });
test('L13: an unverified wait is never stated', () => {
  const value = { kind: 'days', n: 730, unit: 'days', per: null };
  check(D(waitF('wait.initial'), termOnly(P('wait.initial', { status: 'covered_after_wait', value }))), dep('unverified', 'R3', 'read_unverified'));
});
test('L14: an unverified co-payment is never stated', () => {
  const value = { kind: 'percent_of_claim', n: 2000, unit: 'basis_points', per: null };
  check(D(costF('share.copay'), termOnly(P('share.copay', { status: 'covered_with_limit', value }))), dep('unverified', 'R3'));
});
test('L15: a share with a named item is category_not_item, not stated', () => {
  check(D(costF('share.copay', { item: { category: 'cardiac', text: '' } }), build({ facts: [S('copay_percent', pct(20))] })), dep('category_not_item', 'R12'));
});
test('L16: how_much on a capped item with a confirmed share is stated with shareClear false', () => {
  check(D(howF('limit.room_rent'), build({ facts: [S('room_rent_limit', amt(500000)), S('copay_percent', pct(20))] })), { ...STATED_LIMIT, shareClear: false });
});
test('L17: no source gives R13 on every ask', () => {
  const cases = [form(keys('cover.opd')), howF('cover.opd'), waitF('wait.ped'), costF('share.copay')];
  for (const f of cases) check(D(f), dep('not_stated', 'R13', undefined, { complete: false, 'gaps+': 'no_term_row' }), f.ask);
});
test('L18: a schedule entry that is not stated is R13', () => {
  check(D(F0, build({ facts: [S('day_care_covered', bool(true), { status: 'not_stated' })] })), dep('not_stated', 'R13', undefined, { complete: false }));
});
test('L19: an unclear entry is no_rule, not not_stated (near-miss)', () => {
  check(D(F0, build({ facts: [S('day_care_covered', text('hello'))] })), dep('no_rule', 'R14', undefined, { complete: true }));
});
test('L20: Nil cells on a cover are no_rule', () => {
  for (const cell of NIL_CELLS) check(D(F0, build({ facts: [S('day_care_covered', text(cell))] })), dep('no_rule', 'R14', undefined, { complete: true }), JSON.stringify(cell));
});
test('L21: Nil cells on a limit are never stated', () => {
  for (const cell of NIL_CELLS) check(D(howF('limit.room_rent'), build({ facts: [S('room_rent_text', text(cell))] })), dep('no_rule', 'R14'), JSON.stringify(cell));
});
test('L22: column bar values are no_rule', () => {
  const cells = BARS.flatMap(bar => [`500000 ${bar} 250000`, `Yes ${bar} No`, `${bar} 500000`, `500000 ${bar}`]);
  for (const cell of cells) {
    check(D(F0, build({ facts: [S('day_care_covered', text(cell))] })), dep('no_rule', 'R14'), cell);
    check(D(howF('limit.room_rent'), build({ facts: [S('room_rent_text', text(cell))] })), dep('no_rule', 'R14'), cell);
  }
});
test('L23: the same number with no bar is a limit (near-miss)', () => {
  check(D(F0, build({ facts: [S('day_care_covered', amt(500000))] })), { verdict: 'yes', reason: 'covered_limit', row: 'R10' });
  check(D(howF('limit.room_rent'), limitRecord([], 'room_rent_limit')), { verdict: 'stated', detail: 'limit_value' });
});
test('L24: a confirmed not covered is no_rule, never no (P11)', () => {
  const result = D(F0, build({ facts: [S('day_care_covered', bool(false))] }));
  check(result, dep('no_rule', 'R14'));
  assert.notEqual(result.verdict, 'no');
});
test('L25: a boolean from a fact outside the six-key list is no_rule', () => {
  check(D(form(keys('limit.room_rent')), build({ facts: [S('room_rent_proportional', bool(true))] })), dep('no_rule', 'R14'));
});
const SIX_BOOLS = [
  ['day_care_covered', 'cover.daycare', 'is_covered', []], ['maternity_covered', 'cover.maternity', 'is_covered', [S('waiting_maternity', days(0))]],
  ['restoration_available', 'cover.restoration', 'is_covered', []], ['mental_health_covered', 'cover.mental_illness', 'is_covered', []],
  ['cashless_non_network', 'admin.cashless', 'how_much', []], ['portability_allowed', 'admin.portability', 'how_much', []],
];
test('L26: the six boolean facts confirmed true', () => {
  for (const [fact, termKey, ask, extra] of SIX_BOOLS) {
    const result = D(form({ ask, ...keys(termKey) }), build({ facts: [S(fact, bool(true)), ...extra] }));
    if (ask === 'is_covered') check(result, B_YES, fact);
    else check(result, dep('no_rule', 'R14'), fact);
  }
});
test('L27: the six boolean facts confirmed false are never no', () => {
  for (const [fact, termKey, ask, extra] of SIX_BOOLS) check(D(form({ ask, ...keys(termKey) }), build({ facts: [S(fact, bool(false)), ...extra] })), dep('no_rule', 'R14'), fact);
});
test('L28: text values are always unclear', () => {
  for (const value of ['Covered', 'Yes', 'Not covered']) check(D(F0, build({ facts: [S('day_care_covered', text(value))] })), dep('no_rule', 'R14'), value);
});
test('L29: a reviewed boolean is guarded (reviewed terms carry unseen flags)', () => {
  check(D(F0, termOnly(reviewed('cover.daycare', bool(true)))), dep('guarded', 'R2', 'guard_flags_unseen'));
});
test('L30: admin true on how_much has no value to state', () => {
  check(D(howF('admin.claim_intimation'), build({ facts: [S('claim_intimation_window', bool(true))] })), dep('no_rule', 'R14'));
});

// ---- M: asks over share terms, sweeps and several keys ------------------------------------------------------------------------------

test('M01: a co-payment of 0 never reads as covered', () => {
  check(D(form(keys('share.copay')), build({ facts: [S('copay_percent', pct(0))] })), { verdict: 'depends', reason: 'ask_term_mismatch' });
});
test('M02: a deductible never reads as covered', () => {
  check(D(form(keys('share.deductible')), build({ facts: [S('deductible', amt(1000000))] })), { verdict: 'depends', reason: 'ask_term_mismatch' });
});
test('M03: value asks only give stated or depends', () => {
  const rows = [...SEEN, ...SWEEP.map(([f, record]) => ({ form: f, result: decide(f, record, T0) }))].filter(({ form: f }) => ['how_much', 'waiting', 'cost_share'].includes(f?.ask));
  assert.ok(rows.length > 20);
  for (const { result } of rows) assert.ok(['stated', 'depends'].includes(result.verdict), result.verdict);
});
test('M04: is_covered only gives yes or depends', () => {
  const rows = [...SEEN, ...SWEEP.map(([f, record]) => ({ form: f, result: decide(f, record, T0) }))].filter(({ form: f }) => f?.ask === 'is_covered');
  assert.ok(rows.length > 50);
  for (const { result } of rows) assert.ok(['yes', 'depends'].includes(result.verdict), result.verdict);
});
const twoKeys = (...facts) => build({ facts: [S('day_care_covered', bool(true)), S('maternity_covered', bool(true)), S('waiting_maternity', days(270)),
  S('continuous_coverage_since', iso('2026-01-01')), ...facts], members: [M1('2026-01-01')] });
test('M05: several keys that are all yes give yes', () => {
  check(D(form(keys('cover.daycare', 'cover.maternity')), twoKeys()), { verdict: 'yes', complete: true });
});
test('M06: one yes and one depends gives the depends term\'s reason and row', () => {
  const record = build({ facts: [S('day_care_covered', bool(true)), own('maternity_covered', bool(true)), S('waiting_maternity', days(0))] });
  check(D(form(keys('cover.daycare', 'cover.maternity')), record), dep('unverified', 'R3'));
});
test('M07: with two depends terms the first key decides', () => {
  const record = build({ facts: [own('day_care_covered', bool(true)), conflictingOwn('clause_ayush', [bool(true), bool(false)])] });
  check(D(form(keys('cover.daycare', 'cover.ayush')), record), dep('unverified', 'R3'));
  check(D(form(keys('cover.ayush', 'cover.daycare')), record), dep('conflict', 'R1'));
});
test('M08: several keys that are all stated give stated', () => {
  check(D(form({ ask: 'how_much', ...keys('limit.room_rent', 'limit.icu') }), build({ facts: [S('room_rent_limit', amt(500000)), S('icu_limit', amt(1000000))] })), { verdict: 'stated' });
});
test('M09: three keys are valid and use the all-yes rule', () => {
  const record = twoKeys(S('icu_limit', amt(500000)));
  const result = D(form(keys('cover.daycare', 'cover.maternity', 'limit.icu')), record);
  assert.notEqual(result.reason, 'form_invalid');
  check(result, { verdict: 'yes' });
});
test('M10: one key without a source gives R13 with complete false', () => {
  const expected = dep('not_stated', 'R13', undefined, { complete: false, 'gaps+': 'no_term_row' });
  check(D(form(keys('cover.daycare', 'cover.opd')), build({ facts: [S('day_care_covered', bool(true))] })), expected);
  check(D(form({ ask: 'how_much', ...keys('limit.room_rent', 'limit.icu') }), build({ facts: [S('room_rent_limit', amt(500000))] })), expected);
});
test('M11: several keys, one yes and one no', { skip: 'P4: no no verdict exists in S3, mixed_terms is unreachable' }, () => {});

// ---- O: output shape ----------------------------------------------------------------------------------------------------------------

const OUTPUT_KEYS = ['ask', 'citations', 'complete', 'detail', 'engineVersion', 'gaps', 'holdingId', 'member', 'notes', 'pages', 'quotes', 'reason', 'row', 'shareClear', 'shares', 'tableVersion',
  'termKeys', 'terms', 'values', 'verdict', 'waits'];
const isDeepFrozen = value => value === null || typeof value !== 'object' || (Object.isFrozen(value) && Object.values(value).every(isDeepFrozen));

test('O01: every answer carries the same keys', () => {
  for (const result of [D(F0), D(form({ ask: 'process' }))]) {
    assert.deepEqual(Object.keys(result).sort(), OUTPUT_KEYS);
    assert.equal(result.engineVersion, 'decide/v5');
    assert.equal(result.tableVersion, DECISION_TABLE_VERSION);
  }
});
test('O02: terms[] carries one item per key in term_keys order', () => {
  const result = D(form(keys('cover.maternity', 'cover.daycare')), twoKeys());
  assert.deepEqual(result.terms.map(term => term.termKey), ['cover.maternity', 'cover.daycare']);
  for (const term of result.terms) assert.deepEqual(Object.keys(term).sort(), ['detail', 'reason', 'row', 'source', 'status', 'termKey', 'verdict']);
});
test('O03: values carry their keys and confirmed follows the deciding source', () => {
  const confirmed = D(icuF(), limitRecord());
  assert.deepEqual(Object.keys(confirmed.values[0]).sort(), ['confirmed', 'iso', 'kind', 'n', 'per', 'role', 'termKey']);
  assert.equal(confirmed.values[0].confirmed, true);
  const unconfirmed = D(matForm(), WM({ trusted: false }), '2026-06-01');
  assert.ok(unconfirmed.values.length > 0);
  assert.equal(unconfirmed.values.find(value => value.role === 'wait').confirmed, false);
});
test('O04: no member id, name, condition id or member date appears in the output', () => {
  const member = { ...M('self', '2019-07-07', ['c-synth-1'], 'confirmed', 'm-synth-1'), name: 'Synth Name', printedName: 'Synth Name' };
  const running = D(matForm(), WM({ waitDays: 3650, members: [member] }));
  check(running, dep('wait_running', 'R8'));
  const listed = D(F0, build({ members: [member] }));
  check(listed, dep('ped_listed', 'R8p'));
  for (const result of [running, listed]) {
    const json = JSON.stringify(result);
    for (const secret of ['m-synth-1', 'Synth Name', '2019-07-07', 'c-synth-1']) assert.ok(!json.includes(secret), secret);
  }
});
test('O05: citations come only from the deciding source', () => {
  const cite = { quote: 'synthetic q', page: 4 };
  const fromTerm = D(F0, termOnly(P('cover.daycare', { cite })));
  assert.equal(fromTerm.citations.length, 1);
  assert.equal(fromTerm.citations[0].quote, 'synthetic q');
  assert.equal(fromTerm.citations[0].page, 4);
  assert.deepEqual(fromTerm.pages, [4]);
  const fromSchedule = D(F0, build({ terms: [P('cover.daycare', { cite })] }));
  assert.deepEqual([fromSchedule.citations, fromSchedule.pages, fromSchedule.quotes], [[], [], []]);
  const printed = own('day_care_covered', bool(true));
  const uncited = D(F0, build({ facts: [printed] }));
  const cited = D(F0, build({ facts: [{ ...printed, place: { documentId: 'doc-1', page: 6, quote: 'synthetic schedule line' } }] }));
  assert.deepEqual(cited.citations, [{ termKey: 'cover.daycare', source: 'schedule', page: 6, quote: 'synthetic schedule line', documentSha256: null }]);
  assert.deepEqual([cited.pages, cited.quotes], [[6], ['synthetic schedule line']]);
  for (const field of ['verdict', 'reason', 'row', 'terms', 'values', 'gaps', 'notes', 'complete']) assert.deepEqual(cited[field], uncited[field], field);
});
test('O06: the member echo', () => {
  const spouse = D(form({ member: 'spouse' }), build({ members: [M('spouse', '2020-01-01')] }));
  assert.deepEqual(spouse.member, { asked: 'spouse', resolvedCount: 1 });
  const all = D(form({ member: 'all' }), build({ members: [M('self', '2020-01-01', [], 'confirmed', 'a'), M('spouse', '2020-01-01', [], 'confirmed', 'b')] }));
  assert.deepEqual(all.member, { asked: 'all', resolvedCount: 2 });
});
test('O07: complete is false for the pre-checks and R13, true for the other rows', () => {
  const rows = SEEN.map(({ result }) => result).filter(result => result.row.startsWith('P') || result.termKeys.length === 1);
  assert.ok(rows.length > 100);
  for (const result of rows) assert.equal(result.complete, !(result.row.startsWith('P') || result.row === 'R13'), `${result.row} ${result.reason}`);
});
test('O08: R13 is complete false with the no_term_row gap', () => {
  check(D(form(keys('cover.opd'))), dep('not_stated', 'R13', undefined, { complete: false, 'gaps+': 'no_term_row' }));
});
test('O09: shareClear is a boolean on cover and limit answers', () => {
  for (const clear of [shareRecord(S('copay_percent', pct(0))), shareRecord()]) assert.equal(D(F0, clear).shareClear, true);
  const unclear = [S('copay_percent', pct(20)), S('deductible', amt(1000000)), S('copay_percent', text('Nil')), conflictingOwn('copay_percent', [pct(0), pct(20)])];
  for (const fact of unclear) assert.equal(D(F0, shareRecord(fact)).shareClear, false);
  assert.equal(D(form({ ask: 'how_much', ...keys('cover.daycare') }), shareRecord()).shareClear, null);
});

// ---- Q: closed vocabularies and details ---------------------------------------------------------------------------------------------

test('Q01: a term key outside the registry is form_invalid', () => {
  for (const key of ['foo.bar', 'cover.', 'cover.day_care', 'excl.01']) check(D(form({ term_keys: [key] })), { verdict: 'depends', reason: 'form_invalid', row: 'P01', complete: false }, key);
});
test('Q02: holdingId comes from record.holdingId, null when the record is invalid', () => {
  assert.equal(D(F0).holdingId, 'h-syn-1');
  assert.equal(D(F0, null).holdingId, null);
});
test('Q03: the pre-check row codes', () => {
  const rows = [[D({ ...F0, extra: 1 }), 'P01'], [D(form({ ask: 'process' })), 'P02'], [D(F0, R0, '2026-13-01'), 'P03'], [D(F0, { ...R0, complete: false }), 'P04'],
    [D(form({ ask: 'how_much', ...keys('wait.initial') })), 'P05'], [D(form({ member: 'spouse' })), 'P06'],
    [D(form({ member: 'spouse' }), build({ members: [M('spouse', '2020-01-01', [], 'active', 'a'), M('spouse', '2020-01-01', [], 'active', 'b')] })), 'P06']];
  for (const [result, row] of rows) assert.equal(result.row, row);
});
test('Q06: a confirmed entry beside an unconfirmed sibling is sibling_slots', () => {
  const record = build({ facts: [S('room_rent_limit', amt(500000)), own('room_rent_text', text('synthetic no cap'))] });
  check(D(form(keys('limit.room_rent')), record), dep('conflict', 'R1', 'sibling_slots'));
});
test('Q07: a reviewed term beside a confirmed entry is still guarded', () => {
  check(D(F0, build({ terms: [reviewed('cover.daycare', bool(true))] })), dep('guarded', 'R2', 'guard_flags_unseen'));
});
test('Q08: the first detail in the spec order wins inside one row', () => {
  const conflicting = build({ facts: [conflictingOwn('room_rent_limit', [amt(1), amt(2)]), own('room_rent_text', text('x'))] });
  check(D(form(keys('limit.room_rent')), conflicting), dep('conflict', 'R1', 'schedule_conflicting'));
  check(D(F0, termOnly(reviewed('cover.daycare', bool(true), { exc: ['synthetic exception'] }))), dep('guarded', 'R2', 'exception_list'));
  check(D(without(itemF('other', 'no stent'), 'signals')), dep('guarded', 'R2', 'negation_signal_missing'));
});
test('Q11: any relationship and all or unspecified resolve members', () => {
  for (const [relation, count] of [['in_law', 1], ['other', 1]]) {
    const result = D(form({ member: relation }), build({ members: [M(relation, '2020-01-01')] }));
    check(result, B_YES);
    assert.equal(result.member.resolvedCount, count);
  }
  const result = D(form({ member: 'all' }), build({ members: [M('self', '2020-01-01', [], 'confirmed', 'a'), M(null, '2020-01-01', [], 'confirmed', 'b')] }));
  check(result, B_YES);
  assert.equal(result.member.resolvedCount, 2);
});
test('Q13: only a user-confirmed continuous-cover date counts', () => {
  const record = WM({ extra: [own('continuous_coverage_since', iso('2026-01-01'))] });
  check(D(matForm(), record), dep('wait_anchor_unconfirmed', 'R8', 'anchor_printed'));
});
test('Q21: gap emission', () => {
  check(D(F0, withCondition(['zone=a'])), { 'gaps+': 'conditions_untyped' });
  check(D(F0, termOnly(reviewed('cover.daycare', bool(true)))), { 'gaps+': 'reviewed_status_derived' });
  check(D(form(keys('excl.08')), build({ facts: [S('clause_exclusion', bool(false), { scope: 'excl08' })] })), { 'gaps+': 'exclusion_unclear' });
});

// ---- Z: purity ------------------------------------------------------------------------------------------------------------------------

const SOURCES = ['decide', 'decision-table', 'combine-holdings', 'word-answer'].map(name => new URL(`../src/features/policy-record/${name}.js`, import.meta.url));
test('Z01: the purity grep over the four source files finds nothing', () => {
  const banned = /new\s+Date|\bDate\.|Math\.random|console\.|process\.env|import\(/;
  for (const file of SOURCES) assert.ok(!banned.test(readFileSync(file, 'utf8')), String(file));
});
test('Z02: decide never throws', () => {
  const cyclicForm = { ...F0 };
  cyclicForm.self = cyclicForm;
  const cyclicRecord = { recordVersion: 'policy-record/v1' };
  cyclicRecord.self = cyclicRecord;
  const throwingForm = { ...F0 };
  Object.defineProperty(throwingForm, 'ask', { enumerable: true, get() { throw new Error('boom'); } });
  const proxyRecord = new Proxy({ ...R0 }, { get() { throw new Error('boom'); }, ownKeys() { throw new Error('boom'); }, getPrototypeOf() { throw new Error('boom'); } });
  let nested = { category: 'none', text: '' };
  for (let level = 0; level < 1000; level += 1) nested = { category: nested, text: '' };
  const calls = [() => decide(), () => decide(undefined, undefined, undefined), () => decide(null, null, null), () => decide([], [], []), () => decide('x', 1, 2),
    () => decide(F0, R0, undefined), () => decide(cyclicForm, R0, T0), () => decide(F0, cyclicRecord, T0), () => decide(throwingForm, R0, T0), () => decide(F0, proxyRecord, T0),
    () => decide({ ...F0, ask: Symbol('x') }, { ...R0, recordVersion: Symbol('y') }, T0), () => decide({ ...F0, holding: 10n }, { ...R0, schedule: [10n] }, 10n),
    () => decide({ ...F0, term_keys: new Array(100000).fill('cover.daycare') }, R0, T0), () => decide({ ...F0, item: nested }, R0, T0)];
  for (const call of calls) {
    const result = call();
    assert.equal(result.verdict, 'depends');
    assert.equal(result.complete, false);
  }
});
test('Z03: the same input twice gives the same output', () => {
  const fixtures = [[F0, R0], [matForm(), WM()], [form(keys('cover.daycare', 'cover.maternity')), twoKeys()], [{ ...F0, extra: 1 }, R0]];
  for (const [f, record] of fixtures) assert.deepStrictEqual(decide(f, record, T0), decide(f, record, T0));
});
test('Z04: inputs are not mutated and frozen inputs do not throw', () => {
  const f = structuredClone(F0);
  const record = structuredClone(R0);
  const before = [structuredClone(f), structuredClone(record)];
  decide(f, record, T0);
  assert.deepStrictEqual([f, record], before);
  const freeze = value => { if (value && typeof value === 'object') { Object.values(value).forEach(freeze); Object.freeze(value); } return value; };
  assert.equal(decide(freeze(structuredClone(F0)), freeze(structuredClone(R0)), T0).verdict, 'yes');
});
test('Z05: the output is deeply frozen', () => {
  const answers = [D({ ...F0, extra: 1 }), D(F0), D(howF('limit.room_rent'), limitRecord([], 'room_rent_limit')), D(form(keys('cover.daycare', 'cover.maternity')), twoKeys()),
    D(F0, termOnly(P('cover.daycare')))];
  for (const answer of answers) assert.ok(isDeepFrozen(answer));
});
test('Z06: the output never freezes or aliases the input', () => {
  const record = structuredClone(termOnly(P('cover.daycare')));
  const f = structuredClone(F0);
  const result = decide(f, record, T0);
  assert.ok(!Object.isFrozen(record) && !Object.isFrozen(f) && !Object.isFrozen(record.product.terms[0].citation));
  const before = structuredClone(result);
  record.product.terms[0].citation.quote = 'changed';
  record.product.terms[0].citation.pageNumber = 99;
  assert.deepStrictEqual(result, before);
});
test('Z07: no clock is read', (t) => {
  const record = WM({ C: '2026-01-01' });
  const run = now => {
    t.mock.timers.enable({ apis: ['Date'], now });
    const realNow = Date.now;
    const realRandom = Math.random;
    Date.now = () => { throw new Error('clock read'); };
    Math.random = () => { throw new Error('random read'); };
    try { return decide(matForm(), record, T0); } finally { Date.now = realNow; Math.random = realRandom; t.mock.timers.reset(); }
  };
  assert.deepStrictEqual(run(1_000_000_000_000), run(1_100_000_000_000));
});
test('Z08: the answer depends on today only through its argument', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000_000_000 });
  const record = WM({ C: '2026-01-01' });
  const early = decide(matForm(), record, '2026-09-30');
  const late = decide(matForm(), record, '2026-10-02');
  t.mock.timers.reset();
  check(early, dep('wait_running', 'R8', 'anchor_confirmed'));
  assert.equal(endOf(early), '2026-10-01');
  check(late, { verdict: 'yes', reason: 'covered', row: 'R11' });
});

// Fixtures swept by E15, M03 and M04: a spread of records against a spread of forms (mismatches answer depends, which the sweeps allow).
const SWEEP = (() => {
  const records = [R0, shareRecord(S('copay_percent', pct(20))), shareRecord(S('copay_percent', pct(0))), limitRecord(), limitRecord([S('copay_percent', pct(10))]),
    limitRecord([], 'room_rent_limit'), build({ facts: [S('waiting_initial', days(30)), S('deductible', amt(1000000)), S('claim_intimation_window', days(2))] }),
    build({ facts: [own('day_care_covered', bool(true)), own('icu_limit', amt(500000))] }), build({ facts: [S('day_care_covered', bool(false))] }),
    build({ facts: [conflictingOwn('day_care_covered', [bool(true), bool(false)])] }), termOnly(reviewed('cover.daycare', bool(true))), termOnly(P('cover.daycare', { plain: true })),
    twoKeys(), WM({ C: '2026-01-01' }), WM(), withCondition(['zone=a']), build({ facts: [S('day_care_covered', text('Nil')), S('room_rent_text', text('Nil'))] })];
  const forms = [F0, form(keys('limit.icu')), form(keys('limit.room_rent')), form(keys('cover.maternity')), form(keys('cover.daycare', 'cover.maternity')), form(keys('wait.initial')),
    itemF('cardiac', ''), form({ signals: sig({ amount_named: true }) }), form({ signals: sig({ full_ask: true }) }), without(F0, 'signals'),
    howF('limit.room_rent'), howF('limit.icu'), howF('cover.daycare'), howF('share.copay'), howF('admin.claim_intimation'), waitF('wait.initial'), costF('share.copay'), costF('share.deductible'),
    form({ ask: 'how_much', ...keys('limit.room_rent', 'limit.icu') })];
  return records.flatMap(record => forms.map(f => [f, record]));
})();

// ---- W3e option (b): a regulator-standard clause is a cited note and never a verdict (N1 to N5) --------------------------------------
const CLAUSE = (termKey = 'excl.18') => ({ termKey, code: `Excl${termKey.slice(5)}`, documentSha256: 'a'.repeat(64), pageNumber: 7, quote: 'SYN standard exclusion quote text' });
const withoutNotes = result => without(result, 'notes');
const NOTE = (termKey = 'excl.18') => ({ kind: 'standard_exclusion', termKey, code: CLAUSE(termKey).code, page: 7, quote: CLAUSE(termKey).quote, documentSha256: 'a'.repeat(64) });
test('N1: a clause with no term for that key leaves verdict, reason and row as they are and adds one note with its code', () => {
  const plain = D(form(keys('excl.18')), build());
  const noted = D(form(keys('excl.18')), build({ standardClauses: [CLAUSE()] }));
  assert.deepEqual(withoutNotes(noted), withoutNotes(plain));
  assert.deepEqual(plain.notes, []);
  assert.deepEqual(noted.notes, [NOTE()]);
  assert.equal(noted.verdict, 'depends');
});
test('N2: a reviewed covered term plus a clause is still a yes, plus the note', () => {
  const terms = [P('cover.daycare', { plain: true, status: 'covered' })];
  const noted = D(F0, build({ terms, standardClauses: [CLAUSE('cover.daycare')] }));
  check(noted, { verdict: 'yes', reason: 'covered', row: 'R11' });
  assert.deepEqual(withoutNotes(noted), withoutNotes(D(F0, build({ terms }))));
  assert.deepEqual(noted.notes, [{ ...NOTE('cover.daycare'), code: CLAUSE('cover.daycare').code }]);
});
test('N3: a model read of not_covered plus a clause gives the same output as without the clause, plus the note', () => {
  const terms = [P('excl.18', { status: 'not_covered' })];
  const plain = D(form(keys('excl.18')), build({ terms }));
  const noted = D(form(keys('excl.18')), build({ terms, standardClauses: [CLAUSE()] }));
  assert.deepEqual(withoutNotes(noted), withoutNotes(plain));
  assert.notEqual(noted.verdict, 'no');
  assert.deepEqual(noted.notes, [NOTE()]);
});
test('N4: differential over every regulator term key: with and without a clause every output key except notes is equal', () => {
  assert.equal(REGULATOR_TERM_KEYS.length, 15);
  for (const termKey of REGULATOR_TERM_KEYS) {
    for (const terms of [[], [P(termKey, { status: 'not_covered' })], [P(termKey, { status: 'not_covered', plain: true, trust: 'reviewed' })], [P(termKey, { status: 'covered' })]]) {
      const asked = form(keys(termKey));
      const plain = D(asked, build({ terms }));
      const noted = D(asked, build({ terms, standardClauses: [CLAUSE(termKey)] }));
      assert.deepEqual(withoutNotes(noted), withoutNotes(plain), termKey);
      assert.deepEqual(noted.notes, [NOTE(termKey)], termKey);
    }
  }
});
test('N5: a stop (P05) carries notes [], and a clause for a key that was not asked or a non-array list adds nothing', () => {
  const stopped = D(form({ ask: 'how_much', ...keys('wait.initial') }), build({ standardClauses: [CLAUSE('wait.initial')] }));
  assert.equal(stopped.row, 'P05');
  assert.deepEqual(stopped.notes, []);
  assert.deepEqual(D(form(keys('excl.18')), build({ standardClauses: [CLAUSE('excl.05')] })).notes, []);
  assert.deepEqual(D(form(keys('excl.18')), { ...build(), product: { ...build().product, standardClauses: 'x' } }).notes, []);
  assert.deepEqual(D(form(keys('excl.18')), build({ standardClauses: [null, 5, { termKey: 7 }] })).notes, []);
});

// ---- WT: verdict-neutral wait trace (CARD-R1, docs/build/evals/CARD-R1.md rows WT-01 to WT-05) -----------------------------------------------
// The R1 inputs below are the card rows' inputs (R1-01 to R1-16) at engine level: maternity covered, a wait fact or term, a continuous-cover anchor.
const SYN_QUOTE = 'SYN quote 24 chars here.';
const waitCite = (over = {}) => ({ pageNumber: 7, quote: SYN_QUOTE, documentSha256: 'a'.repeat(64), ...over });
const anchorFact = value => S('continuous_coverage_since', iso(value));
const maternityRecord = ({ facts = [], members = [M1('2020-01-01')], terms = [] } = {}) => build({ facts: [S('maternity_covered', bool(true)), ...facts], members, terms });
const WT_FORM = maternityF({ member: 'unspecified' });
const R1_INPUTS = Object.freeze({
  'R1-01': () => maternityRecord({ facts: [S('waiting_maternity', days(730)), anchorFact('2026-01-01')] }),
  'R1-02': () => maternityRecord({ facts: [S('waiting_maternity', days(730)), anchorFact('2020-01-01')] }),
  'R1-03': () => maternityRecord(),
  'R1-04': () => maternityRecord({ facts: [S('waiting_maternity', days(730)), anchorFact('2020-01-01')], members: [M1(null)] }),
  'R1-05': () => maternityRecord({ facts: [S('waiting_maternity', days(730))] }),
  'R1-06': () => maternityRecord({ facts: [own('waiting_maternity', days(730)), anchorFact('2020-01-01')] }),
  'R1-07': () => maternityRecord({ facts: [S('waiting_maternity', bool(false)), anchorFact('2020-01-01')] }),
  'R1-08': () => maternityRecord({ facts: [S('waiting_maternity', days(0)), anchorFact('2020-01-01')] }),
  'R1-09': () => maternityRecord({ facts: [S('waiting_maternity', days(730)), anchorFact('2019-01-01')] }),
  'R1-10': () => maternityRecord({ facts: [anchorFact('2020-01-01')], terms: [reviewed('wait.maternity', days(730), { cite: waitCite() })] }),
  'R1-11': () => maternityRecord({ facts: [anchorFact('2026-01-01')], terms: [reviewed('wait.maternity', days(730), { cite: waitCite() })] }),
  'R1-12': () => maternityRecord({
    facts: [anchorFact('2020-01-01')],
    terms: [P('wait.maternity', { status: 'covered_after_wait', value: { kind: 'days', n: 730, unit: 'days', per: null }, cite: waitCite() })],
  }),
  'R1-13': () => maternityRecord({ facts: [anchorFact('2020-01-01')], terms: [reviewed('wait.maternity', days(730), { cite: waitCite({ pageNumber: 0 }) })] }),
  'R1-14': () => maternityRecord({ facts: [anchorFact('2020-01-01')], terms: [reviewed('wait.maternity', days(730), { cite: waitCite({ quote: 'q'.repeat(190) }) })] }),
  'R1-16': () => maternityRecord({ facts: [S('waiting_maternity', days(730)), anchorFact('2020-01-01')], members: [M1('2020-01-01'), M('spouse', '2025-06-01')] }),
});
const R1_DAYCARE = () => build({ facts: [S('day_care_covered', bool(true))] });

// WT-02 literals: the verdict fields each R1 input printed on decide/v3 (origin/main 95525f36), run through the base engine and pasted here.
// R1-15 is the day care input (no wait applies).
const DECIDE_V3_PRINTED = {
  "R1-01": {
    "verdict": "depends",
    "reason": "wait_running",
    "row": "R8",
    "detail": "anchor_confirmed",
    "values": [
      {
        "termKey": "wait.maternity",
        "role": "wait",
        "kind": "days",
        "n": 730,
        "per": null,
        "iso": null,
        "confirmed": true
      },
      {
        "termKey": "cover.maternity",
        "role": "wait_end",
        "kind": "date",
        "n": null,
        "per": null,
        "iso": "2028-01-01",
        "confirmed": true
      }
    ],
    "gaps": [],
    "citations": []
  },
  "R1-02": {
    "verdict": "yes",
    "reason": "covered",
    "row": "R11",
    "detail": null,
    "values": [],
    "gaps": [],
    "citations": []
  },
  "R1-03": {
    "verdict": "depends",
    "reason": "wait_not_read",
    "row": "R8a",
    "detail": null,
    "values": [],
    "gaps": [],
    "citations": []
  },
  "R1-04": {
    "verdict": "depends",
    "reason": "wait_date_unknown",
    "row": "R8",
    "detail": "anchor_missing",
    "values": [
      {
        "termKey": "wait.maternity",
        "role": "wait",
        "kind": "days",
        "n": 730,
        "per": null,
        "iso": null,
        "confirmed": true
      }
    ],
    "gaps": [
      "anchor_missing"
    ],
    "citations": []
  },
  "R1-05": {
    "verdict": "depends",
    "reason": "wait_anchor_unconfirmed",
    "row": "R8",
    "detail": "anchor_printed",
    "values": [
      {
        "termKey": "wait.maternity",
        "role": "wait",
        "kind": "days",
        "n": 730,
        "per": null,
        "iso": null,
        "confirmed": true
      }
    ],
    "gaps": [],
    "citations": []
  },
  "R1-06": {
    "verdict": "depends",
    "reason": "wait_date_unknown",
    "row": "R8",
    "detail": "wait_unverified",
    "values": [
      {
        "termKey": "wait.maternity",
        "role": "wait",
        "kind": "days",
        "n": 730,
        "per": null,
        "iso": null,
        "confirmed": false
      }
    ],
    "gaps": [
      "wait_unverified"
    ],
    "citations": []
  },
  "R1-07": {
    "verdict": "depends",
    "reason": "wait_date_unknown",
    "row": "R8",
    "detail": "wait_n_unknown",
    "values": [],
    "gaps": [],
    "citations": []
  },
  "R1-08": {
    "verdict": "yes",
    "reason": "covered",
    "row": "R11",
    "detail": null,
    "values": [],
    "gaps": [],
    "citations": []
  },
  "R1-09": {
    "verdict": "depends",
    "reason": "wait_anchor_unconfirmed",
    "row": "R8",
    "detail": "anchor_printed",
    "values": [
      {
        "termKey": "wait.maternity",
        "role": "wait",
        "kind": "days",
        "n": 730,
        "per": null,
        "iso": null,
        "confirmed": true
      }
    ],
    "gaps": [],
    "citations": []
  },
  "R1-10": {
    "verdict": "yes",
    "reason": "covered",
    "row": "R11",
    "detail": null,
    "values": [],
    "gaps": [],
    "citations": []
  },
  "R1-11": {
    "verdict": "depends",
    "reason": "wait_running",
    "row": "R8",
    "detail": "anchor_confirmed",
    "values": [
      {
        "termKey": "wait.maternity",
        "role": "wait",
        "kind": "days",
        "n": 730,
        "per": null,
        "iso": null,
        "confirmed": true
      },
      {
        "termKey": "cover.maternity",
        "role": "wait_end",
        "kind": "date",
        "n": null,
        "per": null,
        "iso": "2028-01-01",
        "confirmed": true
      }
    ],
    "gaps": [],
    "citations": []
  },
  "R1-12": {
    "verdict": "depends",
    "reason": "wait_date_unknown",
    "row": "R8",
    "detail": "wait_unverified",
    "values": [
      {
        "termKey": "wait.maternity",
        "role": "wait",
        "kind": "days",
        "n": 730,
        "per": null,
        "iso": null,
        "confirmed": false
      }
    ],
    "gaps": [
      "wait_unverified"
    ],
    "citations": []
  },
  "R1-13": {
    "verdict": "yes",
    "reason": "covered",
    "row": "R11",
    "detail": null,
    "values": [],
    "gaps": [],
    "citations": []
  },
  "R1-14": {
    "verdict": "yes",
    "reason": "covered",
    "row": "R11",
    "detail": null,
    "values": [],
    "gaps": [],
    "citations": []
  },
  "R1-16": {
    "verdict": "depends",
    "reason": "wait_running",
    "row": "R8",
    "detail": "anchor_printed",
    "values": [
      {
        "termKey": "wait.maternity",
        "role": "wait",
        "kind": "days",
        "n": 730,
        "per": null,
        "iso": null,
        "confirmed": true
      },
      {
        "termKey": "cover.maternity",
        "role": "wait_end",
        "kind": "date",
        "n": null,
        "per": null,
        "iso": "2027-06-01",
        "confirmed": true
      }
    ],
    "gaps": [],
    "citations": []
  },
  "R1-15": {
    "verdict": "yes",
    "reason": "covered",
    "row": "R11",
    "detail": null,
    "values": [],
    "gaps": [],
    "citations": []
  }
};
const verdictFieldsOf = result => ({
  verdict: result.verdict, reason: result.reason, row: result.row, detail: result.detail, values: result.values, gaps: result.gaps, citations: result.citations,
});
const R1_DAYCARE_FORM = form({ ...keys('cover.daycare'), member: 'unspecified' });
const r1Result = id => (id === 'R1-15' ? D(R1_DAYCARE_FORM, R1_DAYCARE()) : D(WT_FORM, R1_INPUTS[id]()));
const WAIT_KEYS = ['anchorConfirmed', 'citation', 'end', 'kind', 'lengthConfirmed', 'n', 'source', 'state', 'termKey', 'waitKey'];

test('WT-02: every R1 input keeps the verdict, reason, row, detail, values, gaps and citations decide/v3 printed', () => {
  assert.equal(Object.keys(DECIDE_V3_PRINTED).length, 16);
  for (const [id, printed] of Object.entries(DECIDE_V3_PRINTED)) assert.deepEqual(verdictFieldsOf(r1Result(id)), printed, id);
});
test('WT-03: waits is [] for ask how_much, waiting and cost_share and for every stop row', () => {
  const record = R1_INPUTS['R1-02']();
  for (const f of [howF('limit.room_rent'), form({ ask: 'waiting', ...keys('wait.maternity') }), form({ ask: 'cost_share', ...keys('share.copay') })]) {
    assert.deepEqual(D(f, record).waits, [], f.ask);
  }
  const stops = [
    ['P01', D(null, record)],
    ['P02', D(form({ ask: 'process' }), record)],
    ['P03', D(WT_FORM, record, 'not-a-date')],
    ['P04', D(WT_FORM, build({ facts: [S('maternity_covered', bool(true))], complete: false }))],
    ['P05', D(form({ ...keys('share.copay'), member: 'unspecified' }), record)],
    ['P06', D(maternityF({ member: 'spouse' }), record)],
  ];
  for (const [row, result] of stops) {
    assert.equal(result.row, row);
    assert.deepEqual(result.waits, [], row);
  }
});
test('WT-04: wait entries carry exactly the trace keys and no member date, member id or holding id', () => {
  let seen = 0;
  for (const id of Object.keys(R1_INPUTS)) {
    const result = r1Result(id);
    for (const entry of result.waits) {
      seen += 1;
      assert.deepEqual(Object.keys(entry).sort(), WAIT_KEYS, id);
    }
    const text = JSON.stringify(result.waits);
    for (const forbidden of ['insuredSince', 'hm-', 'mem-', HOLDING.id]) assert.equal(text.includes(forbidden), false, `${id} ${forbidden}`);
  }
  assert.ok(seen >= 15);
});
test('WT-05: the R1-02 trace is one ended entry with the end read from waitEnd', () => {
  // Hand check of waitEnd: 730 days reads as 24 whole months (730 = 2 x 365); 2020-01-01 + 24 months = 2022-01-01 is later than
  // 2020-01-01 + 730 days = 2021-12-31 (2020 is a leap year), so the later end is taken.
  assert.deepEqual(r1Result('R1-02').waits, [{
    termKey: 'cover.maternity', waitKey: 'wait.maternity', state: 'ended', source: 'schedule_confirmed', lengthConfirmed: true, kind: 'days', n: 730,
    end: '2022-01-01', anchorConfirmed: true, citation: null,
  }]);
});
test('WT-06: trace states for each R1 shape (not_read, none, length_unknown, anchor_missing, running, reviewed citation)', () => {
  const state = id => r1Result(id).waits.map(entry => entry.state);
  assert.deepEqual(state('R1-03'), ['not_read']);
  assert.deepEqual(state('R1-04'), ['anchor_missing']);
  assert.deepEqual(state('R1-07'), ['length_unknown']);
  assert.deepEqual(state('R1-08'), ['none']);
  assert.deepEqual(state('R1-01'), ['running']);
  assert.deepEqual(state('R1-16'), ['ended', 'running']);
  assert.deepEqual(r1Result('R1-15').waits, []);
  const reviewedTrace = r1Result('R1-10').waits[0];
  assert.equal(reviewedTrace.source, 'reviewed');
  assert.deepEqual(reviewedTrace.citation, { termKey: 'wait.maternity', source: 'reviewed', page: 7, quote: SYN_QUOTE, documentSha256: 'a'.repeat(64) });
  assert.equal(r1Result('R1-12').waits[0].lengthConfirmed, false);
  const noMembers = D(WT_FORM, maternityRecord({ facts: [S('waiting_maternity', days(730))], members: [] }));
  assert.deepEqual(noMembers.waits.map(entry => entry.state), ['anchor_missing']);
});
test('WT-07: the answer with its wait trace stays deep-frozen', () => {
  assert.equal(isDeepFrozen(r1Result('R1-02')), true);
  assert.equal(isDeepFrozen(r1Result('R1-10')), true);
});

test('WT-08: a failure inside the wait trace leaves every verdict field equal and waits empty', () => {
  const base = maternityRecord({ facts: [anchorFact('2020-01-01')], terms: [reviewed('wait.maternity', days(730), { cite: waitCite() })] });
  const throwingCitation = {};
  Object.defineProperty(throwingCitation, 'pageNumber', { get() { throw new Error('synthetic trace failure'); }, enumerable: true });
  const broken = {
    ...base,
    product: { ...base.product, terms: base.product.terms.map(term => (term.termKey === 'wait.maternity' ? { ...term, citation: throwingCitation } : term)) },
  };
  const healthy = D(WT_FORM, base);
  const failed = D(WT_FORM, broken);
  assert.equal(healthy.waits.length, 1);
  assert.deepEqual(failed.waits, []);
  assert.deepEqual(verdictFieldsOf(failed), verdictFieldsOf(healthy));
  assert.equal(failed.row, healthy.row);
});

// ---- SH: share trace (CARD-R3, docs/build/evals/CARD-R3.md rows SH-01 to SH-06) -------------------------------------------------------

const SH_FORM = form({ ...keys('cover.ambulance'), member: 'unspecified' });
const SH_KEYS = ['share.copay', 'share.copay_zone', 'share.deductible', 'share.coinsurance', 'share.copay_age'];
const shTraceRecord = (extraFacts = [], terms = []) => build({ facts: [S('ambulance_limit', amt(300000)), ...extraFacts], terms });
const shTraceEntry = (result, termKey) => result.shares.filter(item => item.termKey === termKey);

test('SH-01: a confirmed 20 percent co-payment gives one share entry and four not_read keys', () => {
  const result = D(SH_FORM, shTraceRecord([S('copay_percent', pct(20))]));
  assert.deepEqual(shTraceEntry(result, 'share.copay'), [{
    termKey: 'share.copay', state: 'share', source: 'schedule_confirmed', confirmed: true, kind: 'percent_of_claim', n: 2000, conditional: false, citation: null,
  }]);
  for (const entry of result.shares.filter(item => item.termKey !== 'share.copay')) assert.deepEqual([entry.state, entry.source], ['not_read', 'none']);
  assert.equal(result.shares.length, 5);
  assert.equal(SH_KEYS.length, 5);
});
test('SH-02: a confirmed zero co-payment reads as none', () => {
  assert.deepEqual(shTraceEntry(D(SH_FORM, shTraceRecord([S('copay_percent', { bp: 0 })])), 'share.copay').map(item => item.state), ['none']);
});
test('SH-03: a confirmed zone co-payment is share and conditional', () => {
  const entry = shTraceEntry(D(SH_FORM, shTraceRecord([S('copay_zone_percent', { bp: 1000 })])), 'share.copay_zone')[0];
  assert.deepEqual([entry.state, entry.conditional], ['share', true]);
});
test('SH-04: a reviewed co-payment term carries its page, quote and document hash', () => {
  const entry = shTraceEntry(D(SH_FORM, shTraceRecord([], [reviewed('share.copay', pct(20))])), 'share.copay')[0];
  assert.deepEqual([entry.state, entry.source, entry.confirmed], ['share', 'reviewed', true]);
  assert.deepEqual(entry.citation, { page: 4, quote: CITE.quote, documentSha256: CITE.documentSha256 });
});
test('SH-05: a how-much question has no share trace', () => {
  assert.deepEqual(D(form({ ask: 'cost_share', ...keys('share.copay') }), shTraceRecord([S('copay_percent', pct(20))])).shares, []);
});
test('SH-06: a failure inside the share trace leaves every verdict field equal and shares empty', () => {
  const base = shTraceRecord([], [reviewed('share.copay', pct(20))]);
  const throwingCitation = {};
  Object.defineProperty(throwingCitation, 'pageNumber', { get() { throw new Error('synthetic trace failure'); }, enumerable: true });
  const broken = { ...base, product: { ...base.product, terms: base.product.terms.map(term => (term.termKey === 'share.copay' ? { ...term, citation: throwingCitation } : term)) } };
  const plain = D(SH_FORM, base);
  const failed = D(SH_FORM, broken);
  assert.deepEqual(failed.shares, []);
  assert.deepEqual(verdictFieldsOf(failed), verdictFieldsOf(plain));
});
