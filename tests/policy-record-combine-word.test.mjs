import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildPolicyRecord } from '../src/features/policy-record/build-record.js';
import { decide } from '../src/features/policy-record/decide.js';
import { combineHoldings } from '../src/features/policy-record/combine-holdings.js';
import { wordAnswer } from '../src/features/policy-record/word-answer.js';

// Holdings combine and wording rows (TPR S3, W5, eval file docs/build/evals/TPR-W5.md, CW rows). Pure; no database. Synthetic values only.
// One test per eval row; rows with several cases loop inside one test so the totals stay one per row.

const T0 = '2026-12-22';
const HOLDING = Object.freeze({ id: 'h-syn-1', policyId: 'p-syn-1', documentId: 'd-syn-1' });
const bool = value => ({ value });
const amt = amountMinor => ({ amountMinor, currency: 'INR' });
const pct = number => ({ bp: number * 100 });
const days = count => ({ days: count });
const iso = value => ({ iso: value });
let serial = 0;
const S = (factKey, value, scope = '') => ({
  id: `c${String((serial += 1)).padStart(5, '0')}`, factKey, scopeKey: scope, tier: 'user_declaration', status: 'user_confirmed', value, alternatives: [], captureMethod: 'reading_confirm',
  resolvesFactIds: [],
});
const member = (relation, since, listed = [], id = `hm-${relation}`) => ({
  id, memberId: `mem-${id}`, state: 'confirmed', source: 'read', relationPrinted: relation, relationToOwner: relation, insuredSince: since, ageBand: null,
  listedConditions: { ids: listed, raw: listed.map(() => 'SYN') }, page: 1,
});
const build = ({ facts = [S('day_care_covered', bool(true))], members = [member('self', '2020-01-01')], terms = [] } = {}) => buildPolicyRecord({
  holding: HOLDING, memoryFacts: facts, members, productTerms: { fssVersionId: 'fss-syn-1', catalogueVersion: 'policy-terms/v1', truncated: false, terms },
});
const F0 = Object.freeze({
  ask: 'is_covered', term_keys: ['cover.daycare'], item: { category: 'none', text: '' }, member: 'self', holding: 'all', setting: 'unspecified', confidence: 'high',
  signals: { negation: false, full_ask: false, amount_named: false },
});
const form = (over = {}) => ({ ...F0, ...over });
const cardForm = (holding = 'all') => ({ holding });

const R_YES = decide(F0, build(), T0);
const R_STATED = decide(form({ ask: 'how_much', term_keys: ['limit.room_rent'] }), build({ facts: [S('room_rent_limit', amt(500000))] }), T0);
const R_DEP = decide(F0, build({ facts: [{ ...S('day_care_covered', bool(true)), tier: 'own_pdf', status: 'extracted_unverified', captureMethod: null }] }), T0);
const R_INC = decide(form({ term_keys: ['cover.opd'] }), build(), T0);
const R_LIMIT = decide(form({ term_keys: ['limit.icu'] }), build({ facts: [S('icu_limit', amt(300000))] }), T0);
const R_CITED = decide(F0, buildPolicyRecord({
  holding: HOLDING, memoryFacts: [], members: [member('self', '2020-01-01')],
  productTerms: { fssVersionId: 'fss-syn-1', catalogueVersion: 'policy-terms/v1', truncated: false, terms: [{
    termKey: 'cover.daycare', source: 'read', trust: 'extracted_unverified', plainAnswer: false, status: 'covered', value: { kind: 'none', n: null, unit: 'none', per: null },
    conditions: [], exceptions: [], scopeNote: null, citation: { pageNumber: 4, quote: 'SYN quote text twelve+ chars', documentSha256: 'a'.repeat(64) } }] },
}), T0);

const val = (termKey, role, kind, n, over = {}) => ({ termKey, role, kind, n, per: null, iso: null, confirmed: true, ...over });
// A hand-built result with every key the engine writes.
const hand = (over = {}) => {
  const base = {
    engineVersion: 'decide/v3', tableVersion: 'decision-table/v3', holdingId: 'h-syn-1', ask: 'is_covered', verdict: 'depends', reason: 'no_rule', row: 'R14', detail: null,
    complete: true, termKeys: ['cover.daycare'], values: [], shareClear: null, citations: [], pages: [], quotes: [], gaps: [], member: { asked: 'self', resolvedCount: 1 }, ...over,
  };
  return { ...base, terms: over.terms ?? base.termKeys.map(termKey => ({ termKey, verdict: base.verdict, reason: base.reason, row: base.row, detail: base.detail, source: 'schedule_confirmed', status: 'covered' })) };
};
const W = over => wordAnswer(hand(over));
const isDeepFrozen = value => value === null || typeof value !== 'object' || (Object.isFrozen(value) && Object.values(value).every(isDeepFrozen));
const GENERIC = 'I need to check this one another way.';
const NEGATION_TEXT = 'It depends. Your question asks about an exception or a "not", so I can\'t give a plain yes or no here.';

// ---- P: combineHoldings ---------------------------------------------------------------------------------------------------------------

test('P01: an invalid holdingCount is form_invalid', () => {
  for (const count of [0, -1, 1.5, '1', null, undefined, Number.NaN, Infinity]) {
    const card = combineHoldings(cardForm(), [R_YES], count);
    assert.equal(card.verdict, 'depends', String(count));
    assert.equal(card.reason, 'form_invalid', String(count));
  }
});
test('P02: an invalid form.holding is form_invalid', () => {
  for (const holding of ['x', -1, 1.5, null, undefined]) assert.equal(combineHoldings({ holding }, [R_YES], 1).reason, 'form_invalid', String(holding));
});
test('P03: no results is no_holding', () => {
  const card = combineHoldings(cardForm(), [], 1);
  assert.deepEqual([card.verdict, card.reason, card.complete], ['depends', 'no_holding', false]);
});
test('P04: fewer results than holdings is holding_missing', () => {
  const card = combineHoldings(cardForm(), [R_YES], 2);
  assert.deepEqual([card.verdict, card.reason, card.complete], ['depends', 'holding_missing', false]);
});
test('P05: no results beats the count check', () => {
  assert.equal(combineHoldings(cardForm(), [], 2).reason, 'no_holding');
});
test('P06: one yes result is copied', () => {
  const card = combineHoldings(cardForm(), [R_YES], 1);
  assert.deepEqual([card.verdict, card.reason, card.complete], ['yes', 'covered', true]);
  const [line] = card.holdings;
  assert.deepEqual([line.row, line.detail, line.termKeys, line.values, line.citations], [R_YES.row, R_YES.detail, R_YES.termKeys, R_YES.values, R_YES.citations]);
});
test('P07: one depends result is copied', () => {
  const card = combineHoldings(cardForm(), [R_DEP], 1);
  assert.deepEqual([card.verdict, card.reason, card.holdings[0].row, card.holdings[0].detail], ['depends', 'unverified', 'R3', 'schedule_uncited']);
});
test('P08: one stated result is copied', () => {
  const card = combineHoldings(cardForm(), [R_STATED], 1);
  assert.deepEqual([card.verdict, card.reason], ['stated', 'value_stated']);
});
test('P09: an incomplete result keeps complete false', () => {
  assert.equal(combineHoldings(cardForm(), [R_INC], 1).complete, false);
});
test('P10: two yes results are multi_holding', () => {
  const card = combineHoldings(cardForm('all'), [R_YES, R_YES], 2);
  assert.deepEqual([card.verdict, card.reason, card.complete], ['depends', 'multi_holding', true]);
});
test('P11: a yes and a no are multi_holding, not mixed_terms', () => {
  const card = combineHoldings(cardForm(), [R_YES, hand({ verdict: 'no', reason: 'excluded', row: 'R5' })], 2);
  assert.deepEqual([card.verdict, card.reason], ['depends', 'multi_holding']);
});
test('P12: one incomplete result makes the card incomplete', () => {
  assert.deepEqual([combineHoldings(cardForm(), [R_YES, R_INC], 2).reason, combineHoldings(cardForm(), [R_YES, R_INC], 2).complete], ['multi_holding', false]);
});
test('P13: three results keep their input order', () => {
  const card = combineHoldings(cardForm('unspecified'), [R_YES, R_DEP, R_STATED], 3);
  assert.equal(card.reason, 'multi_holding');
  assert.deepEqual(card.holdings.map(line => line.verdict), ['yes', 'depends', 'stated']);
});
test('P14: each line equals its source result fields', () => {
  const card = combineHoldings(cardForm(), [R_LIMIT, R_CITED], 2);
  [R_LIMIT, R_CITED].forEach((result, position) => {
    const line = card.holdings[position];
    assert.deepEqual([line.verdict, line.reason, line.row, line.detail, line.termKeys, line.values, line.citations],
      [result.verdict, result.reason, result.row, result.detail, result.termKeys, result.values, result.citations]);
  });
  assert.ok(card.holdings[0].values.length > 0 && card.holdings[1].citations.length > 0);
});
test('P15: an integer form.holding moves that line to the front and keeps its index', () => {
  const [r0, r1, r2] = [R_YES, R_DEP, R_STATED];
  const card = combineHoldings(cardForm(1), [r0, r1, r2], 3);
  assert.deepEqual([card.verdict, card.reason], ['depends', 'multi_holding']);
  assert.deepEqual(card.holdings.map(line => line.verdict), ['depends', 'yes', 'stated']);
  assert.deepEqual(card.holdings.map(line => line.index), [1, 0, 2]);
});
test('P16: an out-of-range holding keeps the order, and extra results are all listed', () => {
  const out = combineHoldings(cardForm(7), [R_YES, R_DEP], 2);
  assert.deepEqual([out.reason, out.holdings.map(line => line.verdict)], ['multi_holding', ['yes', 'depends']]);
  const extra = combineHoldings(cardForm(), [R_YES, R_YES, R_YES], 2);
  assert.deepEqual([extra.reason, extra.complete, extra.holdings.length], ['multi_holding', true, 3]);
});
test('P17: an integer holding with one result copies the result', () => {
  const card = combineHoldings(cardForm(1), [R_YES], 1);
  assert.deepEqual([card.verdict, card.reason], ['yes', 'covered']);
});
test('P18: results that are not an array, or hold non-objects', () => {
  for (const results of [null, {}, 'x']) {
    const card = combineHoldings(cardForm(), results, 1);
    assert.deepEqual([card.verdict, card.reason, card.complete], ['depends', 'no_holding', false]);
  }
  for (const results of [[null, R_YES], [R_YES, 5]]) {
    const card = combineHoldings(cardForm(), results, 2);
    assert.deepEqual([card.verdict, card.reason, card.complete], ['depends', 'holding_missing', false]);
  }
});
test('P19: combineHoldings never throws', () => {
  const cyclic = { holding: 'all' };
  cyclic.self = cyclic;
  const throwing = {};
  Object.defineProperty(throwing, 'holding', { get() { throw new Error('boom'); } });
  const proxy = new Proxy({}, { get() { throw new Error('boom'); } });
  const frozenResults = Object.freeze([Object.freeze({ ...R_YES }), Object.freeze({ ...R_YES })]);
  const calls = [() => combineHoldings(), () => combineHoldings(undefined, undefined, undefined), () => combineHoldings(null, null, null), () => combineHoldings(cyclic, [], 1),
    () => combineHoldings(throwing, [R_YES], 1), () => combineHoldings(proxy, [R_YES], 1), () => combineHoldings(cardForm(), proxy, 1), () => combineHoldings(Object.freeze(cardForm()), frozenResults, 2)];
  for (const call of calls) assert.equal(call().verdict, 'depends');
});
test('P20: inputs are not mutated or frozen, the output is frozen and stable', () => {
  const results = [structuredClone(R_YES), structuredClone(R_STATED)];
  const before = structuredClone(results);
  const input = cardForm(1);
  const card = combineHoldings(input, results, 2);
  assert.deepStrictEqual(results, before);
  assert.ok(!Object.isFrozen(results) && !Object.isFrozen(results[0]) && !Object.isFrozen(results[0].values));
  assert.ok(isDeepFrozen(card));
  assert.deepStrictEqual(combineHoldings(input, results, 2), card);
});
test('P21: no member id, name or date in the card', () => {
  const secret = { ...member('self', '2019-07-07', ['c-synth-1'], 'm-synth-1'), name: 'Synth Name' };
  const wait = build({ facts: [S('day_care_covered', bool(true)), S('maternity_covered', bool(true)), S('waiting_maternity', days(3650))], members: [secret] });
  const results = [decide(form({ term_keys: ['cover.maternity'] }), wait, T0), decide(F0, build({ members: [secret] }), T0)];
  const json = JSON.stringify(combineHoldings(cardForm(), results, 2));
  for (const text of ['m-synth-1', 'Synth Name', '2019-07-07', 'c-synth-1']) assert.ok(!json.includes(text), text);
});
test('P22: lines keep their own verdicts inside a multi_holding card', () => {
  const card = combineHoldings(cardForm(), [R_STATED, R_YES], 2);
  assert.deepEqual([card.verdict, card.reason], ['depends', 'multi_holding']);
  assert.deepEqual(card.holdings.map(line => line.verdict), ['stated', 'yes']);
});

// ---- V: wording ---------------------------------------------------------------------------------------------------------------------------

test('V01: lead tokens', () => {
  assert.equal(W({ verdict: 'yes', reason: 'covered' }).lead, 'Yes.');
  assert.equal(W({ verdict: 'no', reason: 'excluded' }).lead, 'No.');
  assert.equal(W({ verdict: 'depends', reason: 'no_rule' }).lead, 'It depends.');
  assert.equal(W({ verdict: 'stated', reason: 'value_stated', detail: 'share_none', termKeys: ['share.copay'] }).lead, '');
  const unknown = W({ verdict: 'maybe', reason: 'no_rule' });
  assert.ok(!/\b(Yes|No)\./.test(unknown.lead));
});
test('V02: an empty lead leaves no leading space', () => {
  const answer = wordAnswer(R_STATED);
  assert.equal(answer.lead, '');
  assert.equal(answer.text, 'Room rent is covered up to INR 5,000 a day.');
});
test('V03: the check-another-way reasons', () => {
  for (const reason of ['form_invalid', 'ask_not_handled', 'bad_today', 'record_incomplete', 'ask_term_mismatch']) {
    const answer = W({ reason });
    assert.equal(answer.why, GENERIC, reason);
    assert.equal(answer.text, `It depends. ${GENERIC}`, reason);
  }
});
test('V04: member_not_on_holding', () => { assert.equal(W({ reason: 'member_not_on_holding' }).why, "I could not find that person on this policy's member list."); });
test('V05: member_ambiguous', () => { assert.equal(W({ reason: 'member_ambiguous' }).why, 'More than one person on this policy matches, so tell me who you mean.'); });
test('V06: conflict names the term', () => {
  assert.equal(W({ reason: 'conflict', detail: 'schedule_conflicting' }).why, 'We read different values for day-care treatment, so this needs checking with the insurer.');
});
test('V07: a negation guard gives the fixed text and no term label', () => {
  for (const detail of ['negation_signal_missing', 'negation_question', 'negation_item_text']) {
    const answer = W({ reason: 'guarded', detail });
    assert.equal(answer.text, NEGATION_TEXT, detail);
    assert.ok(!answer.text.includes('day-care'));
  }
});
test('V08: another guard detail names the term', () => {
  for (const detail of ['waiver_status', 'buyback_status', 'exception_list', 'guard_flags_unseen', 'guard_flag_x']) {
    assert.equal(W({ reason: 'guarded', detail }).why, 'The wording for day-care treatment has a condition or exception that changes the answer, so it depends on the details.', detail);
  }
});
test('V09: a negation-only guard never states a policy exception', () => {
  const answer = W({ reason: 'guarded', detail: 'negation_question', quotes: ['synthetic exception clause'],
    terms: [{ termKey: 'cover.daycare', verdict: 'depends', reason: 'guarded', row: 'R2', detail: 'exception_list', source: 'read', status: 'covered', note: 'synthetic exception clause' }] });
  assert.equal(answer.text, NEGATION_TEXT);
  assert.ok(!answer.text.includes('synthetic exception clause'));
});
test('V10: unverified', () => { assert.equal(W({ reason: 'unverified', detail: 'read_unverified' }).why, 'The wording for day-care treatment has been read but not yet checked by us.'); });
test('V11: member_excluded', () => { assert.equal(W({ verdict: 'no', reason: 'member_excluded' }).why, 'Your schedule lists this as excluded for this member.'); });
test('V12: excluded, addon_not_bought, addon_unknown', () => {
  assert.equal(W({ verdict: 'no', reason: 'excluded', termKeys: ['excl.08'] }).why, 'Your policy wording excludes cosmetic surgery.');
  assert.equal(W({ verdict: 'no', reason: 'addon_not_bought' }).why, 'Day-care treatment is only paid with an add-on, and your schedule shows no add-ons bought.');
  assert.equal(W({ reason: 'addon_unknown' }).why, 'Day-care treatment may only be paid with an add-on, and we could not tell from your schedule if you bought it.');
});
test('V13: wait_not_read', () => {
  assert.equal(W({ reason: 'wait_not_read', termKeys: ['cover.maternity'] }).why, 'Maternity usually has a waiting period, and we have not confirmed yours yet.');
});
test('V14: wait_date_unknown with a wait value', () => {
  const answer = W({ reason: 'wait_date_unknown', detail: 'anchor_missing', values: [val('wait.maternity', 'wait', 'days', 730)] });
  assert.equal(answer.why, 'There is a waiting period of 730 days, and we could not confirm the date your cover first started.');
  assert.deepEqual(answer.numbers, ['730 days']);
});
test('V15: wait_date_unknown with no wait value', () => {
  const answer = W({ reason: 'wait_date_unknown', detail: 'wait_n_unknown' });
  assert.equal(answer.why, 'There may be a waiting period here, and we could not confirm its length or when your cover first started.');
  assert.deepEqual(answer.numbers, []);
});
const RUNNING_VALUES = [val('wait.maternity', 'wait', 'days', 270), val('cover.maternity', 'wait_end', 'date', null, { iso: '2026-10-01' })];
test('V16: wait_running with a printed anchor', () => {
  assert.equal(W({ reason: 'wait_running', detail: 'anchor_printed', values: RUNNING_VALUES }).why,
    'There is a waiting period of 270 days; counted from the date on your schedule, it ends on 1 October 2026.');
});
test('V17: wait_running with a confirmed anchor', () => {
  assert.equal(W({ reason: 'wait_running', detail: 'anchor_confirmed', values: RUNNING_VALUES }).why,
    'There is a waiting period of 270 days; counted from the date you confirmed, it ends on 1 October 2026.');
});
test('V18: wait_anchor_unconfirmed', () => {
  assert.equal(W({ reason: 'wait_anchor_unconfirmed', detail: 'anchor_printed', values: [RUNNING_VALUES[0]] }).why,
    'There is a waiting period of 270 days; it may have passed, but the start date on your schedule is not yet confirmed.');
});
test('V19: ped_listed', () => {
  assert.equal(W({ reason: 'ped_listed' }).why, 'A pre-existing condition may be listed on this policy, and it can have its own waiting period.');
});
test('V20: limit_needs_* names the word', () => {
  const words = { limit_needs_plan_variant: 'plan variant', limit_needs_si_band: 'sum insured', limit_needs_age_band: 'age', limit_needs_zone: 'zone', limit_needs_member_type: 'member type',
    limit_needs_addon_required: 'add-on', limit_needs_condition: 'policy details' };
  for (const [reason, word] of Object.entries(words)) assert.equal(W({ reason }).why, `The answer for day-care treatment changes with your ${word}.`, reason);
});
const SHARE_PCT = (termKey, over = {}) => val(termKey, 'share', 'percent_of_claim', 2000, over);
test('V21: a confirmed percent share from share.copay', () => {
  assert.equal(W({ reason: 'covered_with_share', values: [SHARE_PCT('share.copay')] }).why, 'Day-care treatment is covered, but you pay 20% of each claim yourself.');
});
test('V22: share.copay_age and share.copay_zone use the may wording', () => {
  for (const key of ['share.copay_age', 'share.copay_zone']) {
    assert.equal(W({ reason: 'covered_with_share', values: [SHARE_PCT(key)] }).why, 'Day-care treatment is covered, but you may have to pay up to 20% of each claim yourself.', key);
  }
});
test('V23: an unconfirmed share uses the may wording', () => {
  assert.equal(W({ reason: 'covered_with_share', values: [SHARE_PCT('share.copay', { confirmed: false })] }).why,
    'Day-care treatment is covered, but you may have to pay up to 20% of each claim yourself.');
});
test('V24: a confirmed amount share', () => {
  assert.equal(W({ reason: 'covered_with_share', values: [val('share.deductible', 'share', 'amount', 1000000)] }).why,
    'Day-care treatment is covered, but the first INR 10,000 of a claim is yours to pay.');
});
test('V25: no share value', () => {
  const answer = W({ reason: 'covered_with_share' });
  assert.equal(answer.why, 'Day-care treatment is covered, but you may have to pay part of each claim yourself.');
  assert.ok(!/\d/.test(answer.why));
});
test('V26: category_not_item', () => {
  assert.equal(W({ reason: 'category_not_item' }).why, 'Day-care treatment is covered as a category; whether this exact treatment is included is set out in your policy wording.');
});
test('V27: limit_vs_amount for both details', () => {
  for (const detail of ['amount_named', 'full_ask']) {
    const answer = W({ reason: 'limit_vs_amount', detail, termKeys: ['limit.room_rent'], values: [val('limit.room_rent', 'limit', 'amount', 500000, { per: 'day' })] });
    assert.equal(answer.why, 'Room rent is covered up to INR 5,000 a day, so whether your bill is paid in full depends on the amount.', detail);
  }
});
const LIMIT_FIELDS = { verdict: 'yes', reason: 'covered_limit', termKeys: ['limit.room_rent'], values: [val('limit.room_rent', 'limit', 'amount', 500000, { per: 'day' })] };
test('V28: covered_limit with a clear share has no share line', () => {
  assert.equal(W({ ...LIMIT_FIELDS, shareClear: true }).why, 'Room rent is covered up to INR 5,000 a day.');
});
test('V29: covered_limit with a confirmed share', () => {
  assert.equal(W({ ...LIMIT_FIELDS, shareClear: false, values: [...LIMIT_FIELDS.values, SHARE_PCT('share.copay')] }).why, 'Room rent is covered up to INR 5,000 a day. You also pay 20% of each claim.');
});
test('V30: covered_limit with a zone or unconfirmed share', () => {
  const tail = 'Room rent is covered up to INR 5,000 a day. You may also pay up to 20% of each claim.';
  assert.equal(W({ ...LIMIT_FIELDS, shareClear: false, values: [...LIMIT_FIELDS.values, SHARE_PCT('share.copay_zone')] }).why, tail);
  assert.equal(W({ ...LIMIT_FIELDS, shareClear: false, values: [...LIMIT_FIELDS.values, SHARE_PCT('share.copay', { confirmed: false })] }).why, tail);
});
test('V31: covered_limit with no share value', () => {
  assert.equal(W({ ...LIMIT_FIELDS, shareClear: false }).why, 'Room rent is covered up to INR 5,000 a day. You may also pay part of each claim yourself.');
});
test('V32: covered with a Yes lead', () => {
  const answer = W({ verdict: 'yes', reason: 'covered' });
  assert.equal(answer.lead, 'Yes.');
  assert.equal(answer.why, 'Day-care treatment is covered under your policy.');
});
const STATED = (detail, termKey, values) => ({ verdict: 'stated', reason: 'value_stated', detail, termKeys: [termKey], values });
test('V33: a stated percent share', () => {
  assert.equal(W(STATED('share_percent', 'share.copay', [val('share.copay', 'value', 'percent_of_claim', 2000)])).why, 'You pay 20% of each claim yourself.');
  for (const key of ['share.copay_age', 'share.copay_zone']) {
    assert.equal(W(STATED('share_percent', key, [val(key, 'value', 'percent_of_claim', 2000)])).why, 'You may have to pay up to 20% of each claim yourself.', key);
  }
});
test('V34: a stated amount share', () => {
  assert.equal(W(STATED('share_amount', 'share.deductible', [val('share.deductible', 'value', 'amount', 1000000)])).why, 'The first INR 10,000 of a claim is yours to pay.');
});
test('V35: a stated share of none', () => {
  assert.equal(W(STATED('share_none', 'share.deductible', [])).why, 'No deductible is printed for your policy.');
  assert.equal(W(STATED('share_none', 'share.copay', [])).why, 'No co-payment is printed for your policy.');
});
test('V36: a stated wait', () => {
  assert.equal(W(STATED('wait_value', 'wait.initial', [val('wait.initial', 'value', 'days', 730)])).why, 'The waiting period for new illnesses in the first days is 730 days.');
  assert.equal(W(STATED('wait_none', 'wait.initial', [])).why, 'No waiting period is printed for new illnesses in the first days.');
});
test('V37: a stated limit with a clear and an unclear share', () => {
  const value = val('limit.room_rent', 'value', 'amount', 500000, { per: 'day' });
  const clear = W({ ...STATED('limit_value', 'limit.room_rent', [value]), shareClear: true });
  assert.deepEqual([clear.lead, clear.why], ['', 'Room rent is covered up to INR 5,000 a day.']);
  const unclear = W({ ...STATED('limit_value', 'limit.room_rent', [value, SHARE_PCT('share.copay')]), shareClear: false });
  assert.deepEqual([unclear.lead, unclear.why], ['', 'Room rent is covered up to INR 5,000 a day. You also pay 20% of each claim.']);
});
test('V38: limit_none', () => { assert.equal(W(STATED('limit_none', 'limit.room_rent', [])).why, 'No cap is printed for room rent.'); });
test('V39: admin_value', () => {
  const answer = W(STATED('admin_value', 'admin.claim_intimation', [val('admin.claim_intimation', 'value', 'days', 2)]));
  assert.equal(answer.why, 'For the claim notice window, your policy prints 2 days.');
  assert.deepEqual(answer.numbers, ['2 days']);
});
test('V40: not_stated and no_rule', () => {
  assert.equal(W({ reason: 'not_stated' }).why, 'Your policy does not say anything we could read about day-care treatment.');
  assert.equal(W({ reason: 'no_rule' }).why, 'We could not reach a clear answer for day-care treatment from your policy.');
});
test('V41: mixed_terms', () => {
  assert.equal(W({ reason: 'mixed_terms' }).why, 'Your question touches more than one part of the policy, and they point different ways.');
});
test('V42: a multi_holding card lists each policy in line order', () => {
  const card = combineHoldings(cardForm(1), [R_YES, R_DEP], 2);
  const answer = wordAnswer(card);
  assert.ok(answer.text.startsWith('You have more than one policy; here is what each one says.'));
  const first = answer.text.indexOf('Policy 2: It depends. The wording for day-care treatment has been read but not yet checked by us.');
  const second = answer.text.indexOf('Policy 1: Yes. Day-care treatment is covered under your policy.');
  assert.ok(first > 0 && second > first);
});
test('V43: no_holding and holding_missing', () => {
  for (const card of [combineHoldings(cardForm(), [], 1), combineHoldings(cardForm(), [R_YES], 2)]) assert.equal(wordAnswer(card).why, 'I could not read every policy for this question.');
});
const tokensFor = values => W({ ...LIMIT_FIELDS, shareClear: true, values }).numbers;
test('V44: amount format', () => {
  const printed = [300000, 150000000, 5000, 99].map(n => tokensFor([val('limit.room_rent', 'limit', 'amount', n)])[0]);
  assert.deepEqual(printed, ['INR 3,000', 'INR 15,00,000', 'INR 50', 'INR 0.99']);
});
test('V45: percent, date and per formats', () => {
  assert.deepEqual(W(STATED('share_percent', 'share.copay', [val('share.copay', 'value', 'percent_of_claim', 2000)])).numbers, ['20%']);
  const dated = W({ reason: 'wait_running', detail: 'anchor_printed', values: [RUNNING_VALUES[0], val('cover.maternity', 'wait_end', 'date', null, { iso: '2027-06-01' })] });
  assert.deepEqual(dated.numbers, ['270 days', '1 June 2027']);
  const perText = per => W({ ...LIMIT_FIELDS, shareClear: true, values: [val('limit.room_rent', 'limit', 'amount', 500000, { per })] }).why;
  assert.equal(perText('day'), 'Room rent is covered up to INR 5,000 a day.');
  assert.equal(perText('claim'), 'Room rent is covered up to INR 5,000 per claim.');
  assert.equal(perText('year'), 'Room rent is covered up to INR 5,000 a year.');
  assert.equal(perText('policy'), 'Room rent is covered up to INR 5,000 per policy.');
  assert.equal(perText(null), 'Room rent is covered up to INR 5,000.');
});
test('V46: wait lengths print their stored kind', () => {
  const printed = [['days', 730], ['days', 30], ['days', 45], ['months', 24]].map(([kind, n]) => W(STATED('wait_value', 'wait.initial', [val('wait.initial', 'value', kind, n)])).numbers[0]);
  assert.deepEqual(printed, ['730 days', '30 days', '45 days', '24 months']);
});
test('V47: numbers hold each printed token once, in print order', () => {
  const answer = W({ reason: 'wait_running', detail: 'anchor_printed', values: RUNNING_VALUES });
  assert.deepEqual(answer.numbers, ['270 days', '1 October 2026']);
  for (const token of answer.numbers) assert.equal(answer.text.split(token).length - 1, 1);
});
const WORDING_FIXTURES = () => [
  wordAnswer(R_YES), wordAnswer(R_STATED), wordAnswer(R_DEP), wordAnswer(R_LIMIT), wordAnswer(R_CITED), wordAnswer(R_INC),
  W({ reason: 'wait_running', detail: 'anchor_printed', values: RUNNING_VALUES }), W({ reason: 'covered_with_share', values: [SHARE_PCT('share.copay')] }),
  W({ ...LIMIT_FIELDS, shareClear: false, values: [...LIMIT_FIELDS.values, SHARE_PCT('share.copay')] }), wordAnswer(combineHoldings(cardForm(), [R_YES, R_LIMIT], 2)),
  W(STATED('admin_value', 'admin.claim_intimation', [val('admin.claim_intimation', 'value', 'days', 2)])), W({ reason: 'limit_needs_si_band' }), W({ reason: 'excluded', termKeys: ['excl.10'] }),
];
const digitsLeft = (answer, textValue) => {
  let remaining = textValue;
  for (const token of answer.numbers) remaining = remaining.split(token).join('');
  return /\p{Nd}/u.test(remaining.replace(/Policy \d+:/g, ''));
};
test('V48: no digit is left in lead and why once the printed tokens are removed', () => {
  const answers = WORDING_FIXTURES();
  assert.ok(answers.length > 10);
  for (const answer of answers) assert.ok(!digitsLeft(answer, `${answer.lead} ${answer.why}`), answer.text);
});
test('V49: digits in non-value fields are never printed', () => {
  const answer = W({ reason: 'no_rule', detail: 'si_band=5l', termKeys: ['excl.10'], member: { asked: 'spouse', resolvedCount: 2 }, values: [{ ...val('excl.10', 'value', 'days', null) }] });
  assert.ok(!/\d/.test(`${answer.lead} ${answer.why}`), answer.text);
  const odd = W({ reason: 'r2d2', detail: 'x1' });
  assert.ok(!/\d/.test(`${odd.lead} ${odd.why}`));
});
test('V50: lead tokens and numbers come from the engine output', () => {
  for (const result of [R_YES, R_STATED, R_DEP, R_LIMIT, R_CITED, R_INC]) {
    const answer = wordAnswer(result);
    const expected = { yes: 'Yes.', no: 'No.', depends: 'It depends.', stated: '' }[result.verdict];
    assert.equal(answer.lead, expected);
    assert.ok(answer.numbers.length <= result.values.length);
    for (const token of answer.numbers) assert.ok(answer.text.includes(token));
  }
});
test('V51: no member detail or raw term key in the text', () => {
  const answer = W({ reason: 'ped_listed', member: { asked: 'spouse', resolvedCount: 1 }, detail: 'zone=a' });
  for (const word of ['spouse', 'cover.daycare', 'zone=a', 'diabetes']) assert.ok(!answer.text.includes(word), word);
  assert.ok(!wordAnswer(R_YES).text.includes('cover.daycare'));
});
const CITES = [{ quote: 'synthetic quote 5,00,000', page: 3 }, { quote: 'second', page: 9 }];
test('V52: the quote is the first citation, unchanged', () => {
  const answer = W({ citations: CITES });
  assert.deepEqual(answer.quote, { text: 'synthetic quote 5,00,000', page: 3 });
  assert.ok(!answer.text.includes('second'));
});
test('V53: the text ends with the quote', () => {
  const answer = W({ verdict: 'yes', reason: 'covered', citations: CITES });
  assert.equal(answer.text, `${answer.lead} ${answer.why} "synthetic quote 5,00,000" (page 3)`);
});
test('V54: no citation means no quote even when quotes is filled', () => {
  const answer = W({ citations: [], quotes: ['orphan quote'] });
  assert.equal(answer.quote, null);
  assert.ok(!answer.text.includes('"') && !answer.text.includes('(page'));
});
test('V55: a quote with digits is not added to numbers', () => {
  assert.deepEqual(W({ verdict: 'yes', reason: 'covered', citations: CITES }).numbers, []);
});
test('V56: a citation without a valid page drops the quote', () => {
  for (const page of [undefined, 0, '3']) {
    const answer = W({ citations: [{ quote: 'synthetic quote', page }] });
    assert.equal(answer.quote, null, String(page));
    assert.ok(!answer.text.includes('"') && !answer.text.includes('(page'), String(page));
  }
});
test('V57: citations only come from the deciding source', () => {
  const withTerm = decide(F0, build({ terms: [{ termKey: 'cover.daycare', source: 'read', trust: 'extracted_unverified', plainAnswer: false, status: 'covered', value: { kind: 'none', n: null, unit: 'none', per: null },
    conditions: [], exceptions: [], scopeNote: null, citation: { quote: 'synthetic q', pageNumber: 4 } }] }), T0);
  assert.equal(wordAnswer(withTerm).quote, null);
});
test('V58: draft is always true', () => {
  for (const answer of [...WORDING_FIXTURES(), wordAnswer(null), wordAnswer(combineHoldings(cardForm(), [], 1))]) assert.equal(answer.draft, true);
});
test('V59: share.voluntary_copay is not a may key', () => {
  assert.equal(W({ reason: 'covered_with_share', values: [SHARE_PCT('share.voluntary_copay')] }).why, 'Day-care treatment is covered, but you pay 20% of each claim yourself.');
  assert.equal(W(STATED('share_percent', 'share.voluntary_copay', [val('share.voluntary_copay', 'value', 'percent_of_claim', 2000)])).why, 'You pay 20% of each claim yourself.');
});
test('V60: a term without a label never gets a Yes', () => {
  const answer = W({ verdict: 'yes', reason: 'covered', termKeys: ['foo.bar'] });
  assert.equal(answer.lead, 'It depends.');
  assert.equal(answer.why, GENERIC);
  assert.deepEqual(answer.numbers, []);
});
test('V61: wordAnswer never throws', () => {
  const cyclic = {};
  cyclic.self = cyclic;
  const throwing = {};
  Object.defineProperty(throwing, 'verdict', { get() { throw new Error('boom'); } });
  const proxy = new Proxy({}, { get() { throw new Error('boom'); } });
  const inputs = [undefined, null, [], 'x', 5, cyclic, throwing, proxy, hand({ verdict: 'yes', reason: 'covered_limit', values: [val('limit.icu', 'limit', 'amount', Number.NaN)] }),
    hand({ verdict: 'yes', reason: 'covered_limit', values: [val('limit.icu', 'limit', 'amount', Infinity)] }), hand({ verdict: 'yes', reason: 'covered_limit', values: [val('limit.icu', 'limit', 'amount', -5)] }),
    hand({ reason: 'zzz' }), hand({ values: 'x' })];
  for (const input of inputs) {
    const answer = wordAnswer(input);
    assert.deepEqual(Object.keys(answer).sort(), ['draft', 'lead', 'numbers', 'quote', 'text', 'why']);
    assert.deepEqual(answer.numbers, []);
    assert.ok(!/\d/.test(`${answer.lead} ${answer.why}`));
  }
});
test('V62: a non-result input gives the neutral line', () => {
  for (const input of [null, 'x', 5, [], {}]) {
    const answer = wordAnswer(input);
    assert.equal(answer.lead, 'It depends.');
    assert.equal(answer.why, GENERIC);
    assert.equal(answer.quote, null);
    assert.equal(answer.text, `It depends. ${GENERIC}`);
    assert.deepEqual(answer.numbers, []);
    assert.equal(answer.draft, true);
  }
});
test('V63: stable, no mutation, no freezing of input, frozen output', () => {
  const input = structuredClone(R_LIMIT);
  const before = structuredClone(input);
  const answer = wordAnswer(input);
  assert.deepStrictEqual(input, before);
  assert.ok(!Object.isFrozen(input) && !Object.isFrozen(input.values));
  assert.deepStrictEqual(wordAnswer(input), answer);
  assert.ok(isDeepFrozen(answer) && Object.isFrozen(answer.numbers));
});
test('V64: the purity grep over the four source files finds nothing', () => {
  const banned = /new\s+Date|\bDate\.|Math\.random|console\.|process\.env|import\(/;
  for (const name of ['decide', 'decision-table', 'combine-holdings', 'word-answer']) {
    assert.ok(!banned.test(readFileSync(new URL(`../src/features/policy-record/${name}.js`, import.meta.url), 'utf8')), name);
  }
});
test('V65: no clock is read', (t) => {
  const run = now => {
    t.mock.timers.enable({ apis: ['Date'], now });
    const realNow = Date.now;
    const realRandom = Math.random;
    Date.now = () => { throw new Error('clock read'); };
    Math.random = () => { throw new Error('random read'); };
    try { return wordAnswer(R_LIMIT).text; } finally { Date.now = realNow; Math.random = realRandom; t.mock.timers.reset(); }
  };
  assert.equal(run(1_000_000_000_000), run(1_100_000_000_000));
});
test('Q20: the values vocabulary over every decide-produced fixture', () => {
  const fixtures = [R_YES, R_STATED, R_DEP, R_LIMIT, R_CITED, R_INC,
    decide(form({ term_keys: ['cover.maternity'] }), build({ facts: [S('maternity_covered', bool(true)), S('waiting_maternity', days(270))], members: [member('self', '2026-06-01')] }), T0),
    decide(form({ ask: 'cost_share', term_keys: ['share.copay'] }), build({ facts: [S('copay_percent', pct(20))] }), T0),
    decide(F0, build({ facts: [S('day_care_covered', bool(true)), S('copay_percent', pct(20))] }), T0),
    decide(form({ ask: 'waiting', term_keys: ['wait.initial'] }), build({ facts: [S('waiting_initial', days(730))] }), T0),
    decide(form({ ask: 'how_much', term_keys: ['admin.claim_intimation'] }), build({ facts: [S('claim_intimation_window', days(2))] }), T0)];
  let seen = 0;
  for (const result of fixtures) {
    for (const value of result.values) {
      seen += 1;
      assert.ok(['limit', 'share', 'wait', 'wait_end', 'value'].includes(value.role), value.role);
      assert.ok(['amount', 'percent_of_si', 'percent_of_claim', 'days', 'months', 'count', 'date'].includes(value.kind), value.kind);
      assert.ok(['claim', 'year', 'day', 'policy', null].includes(value.per), String(value.per));
    }
  }
  assert.ok(seen >= 6);
});
