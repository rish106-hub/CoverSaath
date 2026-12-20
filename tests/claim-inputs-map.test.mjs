import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AS_OF, SCENARIOS } from './fixtures/claims-expert/scenarios.mjs';
import { CONDITIONS } from '../src/contracts/holding-setup.js';
import { routeClaim } from '../src/features/insurance-rules/index.js';
import {
  CLAIM_EVENT_CATEGORIES, CONDITION_CATEGORY, FACT_TERM_TOPICS, bandToInr, bandToPct, buildScenario, chatAnswersOf, daysToMonths, rupeesOf,
} from '../src/features/insurance-rules/claim-inputs.js';

// The claim-input adapter (#501 T3), pure rows: every design.md field-map rule both ways (known, then unknown as a caveat or blocking), the
// units, the policy-year staleness of the siLeft answer, the group-tap fence for a retail holding, and one S1-shaped household through routeClaim.
// Synthetic data only.

const ASOF = '2026-12-07';
const fact = (factKey, value, extra = {}) => ({ factKey, status: 'extracted_unverified', sourceTier: 'own_pdf', value, quote: null, ...extra });
const money = rupees => ({ amountMinor: rupees * 100 });
const answer = (value, createdAt = '2026-06-01T10:00:00.000Z') => ({ value, createdAt });

// A cover with every blocking input answered. Overrides replace whole keys.
function holding(overrides = {}) {
  return {
    id: 'h1', kind: 'retail_health', kindSource: 'owner', claimPrimary: null,
    memberRows: [{ memberId: 'm1', insuredSince: null }, { memberId: 'm2', insuredSince: null }],
    facts: [fact('sum_insured', money(500000)), fact('start_date', { iso: '2020-04-01' })],
    answers: { claim_used_this_year: answer(false), claim_cb_amount_band: answer('inr_0') },
    cashlessList: [{ ref: 'name:hospital h1', cashless: true }], directoryCashless: null,
    ...overrides,
  };
}
const run = (holdings, extra = {}) => buildScenario({
  asOf: ASOF, eventMemberId: 'm2', hospitalRef: 'name:hospital h1', household: { answers: {} }, members: [], holdings: Array.isArray(holdings) ? holdings : [holdings], ...extra,
});
const cover = out => out.scenario.covers[0];
const hasMissing = (out, field, questionId) => out.missing.some(item => item.field === field && (questionId === undefined || item.questionId === questionId));
const hasUnknown = (out, field) => out.unknown.some(item => item.field === field);
const group = (overrides = {}) => holding({ kind: 'group_health', answers: { claim_used_this_year: answer(false) }, ...overrides });

test('units: days to months rounds up, a band id reads as rupees or percent, basis points read as percent, paise as rupees', () => {
  assert.equal(daysToMonths(730), 24);
  assert.equal(daysToMonths(90), 3);
  assert.equal(daysToMonths(270), 9);
  assert.equal(daysToMonths(1), 1);
  assert.equal(daysToMonths(1095), 36);
  assert.equal(daysToMonths(-1), null);
  assert.equal(bandToPct({ bp: 50 }), 0.5);
  assert.equal(bandToPct('pct_20'), 20);
  assert.equal(bandToPct('pct_1_si'), null);
  assert.equal(bandToInr('inr_5000'), 5000);
  assert.equal(bandToInr('pct_20'), null);
  assert.equal(rupeesOf(12345), 123);
  assert.equal(rupeesOf(-1), null);
});

test('a fully answered retail cover is ready, and a blocking input is never defaulted', () => {
  const out = run(holding());
  assert.equal(out.ready, true);
  assert.equal(cover(out).kind, 'retail');
  assert.equal(cover(out).sumInsuredInr, 500000);
  assert.equal(cover(out).siLeftInr, 500000);
  assert.equal(cover(out).coverStart, '2020-04-01');
  assert.equal(out.provenance['h1.coverStart'], 'own_pdf');
  const blank = run(holding({ facts: [], answers: {}, cashlessList: [], memberRows: [] }));
  assert.equal(blank.ready, false);
  assert.equal(blank.scenario, null);
  for (const field of ['memberIds', 'sumInsuredInr', 'siLeftInr', 'cashlessHere']) assert.equal(hasMissing(blank, field), true, field);
});

test('household answers: known values are user-stated, unknown ones are null and never block', () => {
  const known = run(group(), { household: { answers: { claim_priority: 'hassle', claim_cash_comfort: 'inr_100000', claim_group_exit: 'months_3' } } });
  assert.deepEqual(known.scenario.household, { priority: 'hassle', cashComfortInr: 100000, groupExitWithinMonths: 3 });
  assert.equal(known.provenance['household.priority'], 'user_stated');
  const unknown = run(group());
  assert.deepEqual(unknown.scenario.household, { priority: null, cashComfortInr: null, groupExitWithinMonths: null });
  assert.equal(unknown.ready, true);
  assert.equal(hasUnknown(unknown, 'groupExitWithinMonths'), true, 'a group cover with no exit answer is a caveat');
  const noPlan = run(group(), { household: { answers: { claim_group_exit: 'no_plan' } } });
  assert.equal(noPlan.scenario.household.groupExitWithinMonths, null);
  assert.equal(hasUnknown(noPlan, 'groupExitWithinMonths'), false);
  const retailOnly = run(holding());
  assert.equal(retailOnly.provenance['household.groupExitWithinMonths'], 'not_needed');
  assert.equal(hasUnknown(run([group(), group({ id: 'h2' })]), 'groupExitWithinMonths'), true);
});

test('every setup condition id has a mapped category or is dropped and counted unknown', () => {
  assert.equal(CLAIM_EVENT_CATEGORIES.includes('maternity'), true);
  for (const id of CONDITIONS) {
    assert.equal(Object.hasOwn(CONDITION_CATEGORY, id), true, `${id} is in the map`);
    const out = run(holding(), { members: [{ id: 'm1', observations: [{ conditionId: id, listed: true, declaredToInsurer: null }] }] });
    const patient = out.scenario.members.find(member => member.id === 'm1');
    const category = CONDITION_CATEGORY[id];
    if (category === null) {
      assert.deepEqual(patient.conditions, [], `${id} is dropped`);
      assert.equal(out.unknown.some(item => item.reason === 'condition_has_no_category'), true, `${id} is counted`);
    } else {
      assert.deepEqual(patient.conditions, [{ category, declaredToInsurer: true }], id);
    }
  }
  assert.equal(CONDITION_CATEGORY.heart_disease, 'cardiac');
});

test('declaredToInsurer: listed or told is true, all "not told" is false, anything else is null with a caveat', () => {
  const observed = observations => run(holding(), { members: [{ id: 'm1', observations }] });
  const flag = out => out.scenario.members.find(member => member.id === 'm1').conditions[0].declaredToInsurer;
  assert.equal(flag(observed([{ conditionId: 'diabetes', listed: false, declaredToInsurer: false }, { conditionId: 'diabetes', listed: true, declaredToInsurer: null }])), true);
  assert.equal(flag(observed([{ conditionId: 'diabetes', listed: false, declaredToInsurer: true }])), true);
  assert.equal(flag(observed([{ conditionId: 'diabetes', listed: false, declaredToInsurer: false }])), false);
  const unsure = observed([{ conditionId: 'diabetes', listed: false, declaredToInsurer: null }]);
  assert.equal(flag(unsure), null);
  assert.equal(unsure.unknown.some(item => item.reason === 'declared_to_insurer_not_known'), true);
});

test('cover kind: mapped to the engine kind; a default kind is blocking; critical illness and other are left out and listed', () => {
  for (const [kind, engine] of [['retail_health', 'retail'], ['group_health', 'group'], ['top_up', 'top_up'], ['govt_scheme', 'govt']]) {
    const out = run(holding({ kind, answers: { claim_used_this_year: answer(false), claim_top_up_deductible: answer('inr_300000') } }));
    assert.equal(cover(out).kind, engine, kind);
  }
  const unset = run(holding({ kindSource: 'default' }));
  assert.equal(unset.ready, false);
  assert.deepEqual(unset.missing, [{ coverId: 'h1', field: 'kind', questionId: 'claim.cover_kind' }]);
  assert.equal(run(holding({ kindSource: 'upload_tag' })).ready, true);
  const mixed = run([holding(), holding({ id: 'h2', kind: 'critical_illness' }), holding({ id: 'h3', kind: 'other' })]);
  assert.deepEqual(mixed.scenario.covers.map(item => item.id), ['h1']);
  assert.deepEqual(mixed.unknown.filter(item => item.reason === 'not_a_claim_cover').map(item => item.coverId), ['h2', 'h3']);
  const none = run(holding({ kind: 'other' }));
  assert.equal(none.ready, false);
  assert.equal(hasMissing(none, 'covers'), true);
});

test('members on the cover: none confirmed is blocking', () => {
  assert.equal(hasMissing(run(holding({ memberRows: [] })), 'memberIds'), true);
  assert.deepEqual(cover(run(holding())).memberIds, ['m1', 'm2']);
});

test('sum insured: a usable reading is rupees, an absent one is blocking', () => {
  assert.equal(cover(run(holding({ facts: [fact('sum_insured', money(750000)), fact('start_date', { iso: '2020-04-01' })] }))).sumInsuredInr, 750000);
  assert.equal(hasMissing(run(holding({ facts: [] })), 'sumInsuredInr'), true);
});

test('siLeft: no claim gives the sum insured, a band gives its lower bound, an unanswered or band-less answer is blocking', () => {
  const withBand = band => run(holding({ answers: { claim_used_this_year: answer(true), ...(band ? { claim_si_left_band: answer(band) } : {}) } }));
  assert.equal(cover(withBand('most')).siLeftInr, 375000);
  assert.equal(cover(withBand('half')).siLeftInr, 250000);
  assert.equal(cover(withBand('little')).siLeftInr, 125000);
  assert.equal(cover(withBand('none')).siLeftInr, 0);
  assert.equal(hasMissing(withBand(null), 'siLeftInr', 'claim.si_left_band'), true);
  assert.equal(hasMissing(run(holding({ answers: {} })), 'siLeftInr', 'claim.used_this_year'), true);
});

test('siLeft staleness: before the policy-year start is blocking, after it is used, a past end date is blocking, a future renewal never stales', () => {
  const dated = (createdAt, facts = []) => run(holding({
    facts: [fact('sum_insured', money(500000)), fact('start_date', { iso: '2026-04-01' }), ...facts],
    answers: { claim_used_this_year: answer(false, createdAt) },
  }));
  const before = dated('2026-03-31T23:00:00.000Z');
  assert.equal(before.ready, false);
  assert.equal(hasMissing(before, 'siLeftInr', 'claim.used_this_year'), true);
  assert.equal(dated('2026-04-01T08:00:00.000Z').ready, true);
  assert.equal(dated('2026-09-01T08:00:00.000Z').ready, true);
  const ended = dated('2026-09-01T08:00:00.000Z', [fact('end_date', { iso: '2026-11-30' })]);
  assert.equal(ended.ready, false, 'asOf is after the end date');
  assert.equal(dated('2026-09-01T08:00:00.000Z', [fact('end_date', { iso: '2026-12-07' })]).ready, true, 'asOf on the end date is still in the period');
  assert.equal(dated('2026-09-01T08:00:00.000Z', [fact('renewal_date', { iso: '2027-04-01' })]).ready, true);
  const periodOnly = run(holding({
    facts: [fact('sum_insured', money(500000)), fact('policy_period', { startIso: '2026-04-01', endIso: '2027-03-31' })],
    answers: { claim_used_this_year: answer(false, '2026-03-01T00:00:00.000Z') },
  }));
  assert.equal(periodOnly.ready, false, 'the policy_period start is used when there is no start_date');
  const noStart = run(holding({ facts: [fact('sum_insured', money(500000))], answers: { claim_used_this_year: answer(false, '2020-01-01T00:00:00.000Z') } }));
  assert.equal(noStart.ready, true);
  assert.equal(noStart.assumptions.some(item => item.field === 'siLeftInr'), true, 'an answer that cannot be dated is recorded as unchecked');
});

test('cumulative bonus: percent of the sum insured, else the retail band, else group or govt zero, else a caveat', () => {
  assert.equal(cover(run(holding({ facts: [fact('sum_insured', money(500000)), fact('ncb_current', { bp: 3000 })] }))).cumulativeBonusInr, 150000);
  const band = run(holding({ answers: { claim_used_this_year: answer(false), claim_cb_amount_band: answer('inr_250000') } }));
  assert.equal(cover(band).cumulativeBonusInr, 250000);
  assert.equal(band.provenance['h1.cumulativeBonusInr'], 'user_stated');
  const unknown = run(holding({ answers: { claim_used_this_year: answer(false) } }));
  assert.equal(cover(unknown).cumulativeBonusInr, 0);
  assert.equal(hasUnknown(unknown, 'cumulativeBonusInr'), true);
  for (const kind of ['group_health', 'govt_scheme']) {
    const out = run(holding({ kind, answers: { claim_used_this_year: answer(false) } }));
    assert.equal(cover(out).cumulativeBonusInr, 0);
    assert.equal(out.provenance['h1.cumulativeBonusInr'], 'derived');
  }
});

test('bonus rule on a claim: read from the wording, a caveat when unknown and a bonus exists, not needed with a known zero bonus', () => {
  const withBonus = value => run(holding({
    facts: [fact('sum_insured', money(500000)), fact('ncb_current', { bp: 1000 }), ...(value ? [fact('ncb_on_claim', { value })] : [])],
  }));
  assert.equal(cover(withBonus('lost')).cbOnClaim, 'lost');
  assert.equal(cover(withBonus('reduced')).cbOnClaim, 'reduced');
  assert.equal(cover(withBonus('bogus')).cbOnClaim, null);
  assert.equal(hasUnknown(withBonus(null), 'cbOnClaim'), true);
  const none = run(holding());
  assert.equal(none.provenance['h1.cbOnClaim'], 'not_needed');
  assert.equal(hasUnknown(none, 'cbOnClaim'), false);
});

test('copay: a reading wins over a tap; a no tap is a known zero; a yes tap needs its band; unanswered is a caveat', () => {
  const taps = answers => run(group({ answers: { claim_used_this_year: answer(false), ...answers } }));
  const reading = taps({ claim_copay_applies: answer(false) });
  assert.equal(hasUnknown(reading, 'copayPct'), false);
  assert.equal(reading.provenance['h1.copayPct'], 'user_stated');
  assert.equal(cover(reading).copayPct, 0);
  const read = run(group({ facts: [fact('sum_insured', money(500000)), fact('copay_percent', { bp: 2000 })], answers: { claim_used_this_year: answer(false), claim_copay_applies: answer(false) } }));
  assert.equal(cover(read).copayPct, 20, 'the printed 20 percent wins over a stale "no copay" tap');
  assert.equal(read.provenance['h1.copayPct'], 'own_pdf');
  assert.equal(cover(taps({ claim_copay_applies: answer(true), claim_copay_band: answer('pct_30') })).copayPct, 30);
  const noBand = taps({ claim_copay_applies: answer(true) });
  assert.equal(noBand.ready, false);
  assert.equal(hasMissing(noBand, 'copayPct', 'claim.group.copay_band'), true);
  const asked = taps({});
  assert.equal(asked.ready, true);
  assert.equal(hasUnknown(asked, 'copayPct'), true);
  assert.equal(asked.provenance['h1.copayPct'], 'default');
});

test('room cap: a printed amount, "at actuals", a no tap, a yes tap with a band (rupees or a share of the sum insured), else caveat or blocking', () => {
  const taps = (answers, facts = []) => run(group({ facts: [fact('sum_insured', money(500000)), fact('start_date', { iso: '2020-04-01' }), ...facts], answers: { claim_used_this_year: answer(false), ...answers } }));
  assert.equal(cover(taps({}, [fact('room_rent_limit', money(4000))])).roomCapInrPerDay, 4000);
  for (const text of ['At Actuals', '  at actuals.']) {
    const out = taps({}, [fact('room_rent_text', { text })]);
    assert.equal(cover(out).roomCapInrPerDay, null, text);
    assert.equal(hasUnknown(out, 'roomCapInrPerDay'), false, text);
  }
  const partial = taps({}, [fact('room_rent_text', { text: 'at actuals up to the sum insured' })]);
  assert.equal(hasUnknown(partial, 'roomCapInrPerDay'), true, 'only a whole-cell "at actuals" counts');
  const none = taps({ claim_room_limit_applies: answer(false) });
  assert.equal(cover(none).roomCapInrPerDay, null);
  assert.equal(hasUnknown(none, 'roomCapInrPerDay'), false);
  assert.equal(cover(taps({ claim_room_limit_applies: answer(true), claim_room_cap_band: answer('inr_5000') })).roomCapInrPerDay, 5000);
  assert.equal(cover(taps({ claim_room_limit_applies: answer(true), claim_room_cap_band: answer('pct_1_si') })).roomCapInrPerDay, 5000);
  assert.equal(cover(taps({ claim_room_limit_applies: answer(true), claim_room_cap_band: answer('pct_2_si') })).roomCapInrPerDay, 10000);
  const noBand = taps({ claim_room_limit_applies: answer(true) });
  assert.equal(hasMissing(noBand, 'roomCapInrPerDay', 'claim.group.room_cap_band'), true);
  const asked = taps({});
  assert.equal(asked.ready, true);
  assert.equal(hasUnknown(asked, 'roomCapInrPerDay'), true);
});

test('proportionate deduction: read, assumed true when a cap applies and it is unknown, not needed without a cap', () => {
  const capped = facts => run(holding({ facts: [fact('sum_insured', money(500000)), fact('room_rent_limit', money(5000)), ...facts] }));
  assert.equal(cover(capped([fact('room_rent_proportional', { value: false })])).proportionalDeduction, false);
  const assumed = capped([]);
  assert.equal(cover(assumed).proportionalDeduction, true);
  assert.deepEqual(assumed.assumptions.filter(item => item.field === 'proportionalDeduction').map(item => item.assumption), ['standard_proportionate_deduction_clause']);
  const uncapped = run(holding());
  assert.equal(cover(uncapped).proportionalDeduction, false);
  assert.equal(uncapped.provenance['h1.proportionalDeduction'], 'not_needed');
});

test('PED wait: a reading in months wins, a day-one tap is zero, a no tap needs its band, unanswered is a caveat', () => {
  const taps = (answers, facts = []) => run(group({ facts: [fact('sum_insured', money(500000)), fact('start_date', { iso: '2020-04-01' }), ...facts], answers: { claim_used_this_year: answer(false), ...answers } }));
  assert.equal(cover(taps({}, [fact('waiting_ped', { days: 1095 })])).pedWaitMonths, 36);
  assert.equal(cover(taps({ claim_ped_day_one: answer(false), claim_ped_wait_band: answer('months_12') }, [fact('waiting_ped', { days: 730 })])).pedWaitMonths, 24);
  const dayOne = taps({ claim_ped_day_one: answer(true) });
  assert.equal(cover(dayOne).pedWaitMonths, 0);
  assert.equal(dayOne.provenance['h1.pedWaitMonths'], 'user_stated');
  assert.equal(cover(taps({ claim_ped_day_one: answer(false), claim_ped_wait_band: answer('months_48') })).pedWaitMonths, 48);
  assert.equal(hasMissing(taps({ claim_ped_day_one: answer(false) }), 'pedWaitMonths', 'claim.group.ped_wait_band'), true);
  assert.equal(hasUnknown(taps({}), 'pedWaitMonths'), true);
});

test('maternity: a reading, a day-one tap, a band, "not covered" as an exclusion; a missing band blocks only a maternity event', () => {
  const taps = (answers, facts = [], extra = {}) => run(group({ facts: [fact('sum_insured', money(500000)), fact('start_date', { iso: '2020-04-01' }), ...facts], answers: { claim_used_this_year: answer(false), ...answers } }), extra);
  assert.deepEqual(cover(taps({}, [fact('waiting_maternity', { days: 730 })])).waits, [{ category: 'maternity', months: 24 }]);
  assert.deepEqual(cover(taps({ claim_maternity_day_one: answer(true) })).waits, []);
  assert.deepEqual(cover(taps({ claim_maternity_day_one: answer(false), claim_maternity_wait_band: answer('months_9') })).waits, [{ category: 'maternity', months: 9 }]);
  const notCovered = taps({ claim_maternity_day_one: answer(false), claim_maternity_wait_band: answer('not_covered') });
  assert.deepEqual(cover(notCovered).exclusions, ['maternity']);
  assert.deepEqual(cover(notCovered).waits, []);
  const noBand = answers => taps({ claim_maternity_day_one: answer(false) }, [], answers);
  assert.equal(noBand({ eventCategory: 'maternity' }).ready, false);
  assert.equal(hasMissing(noBand({ eventCategory: 'maternity' }), 'waits', 'claim.group.maternity_wait_band'), true);
  const other = noBand({ eventCategory: 'cardiac' });
  assert.equal(other.ready, true);
  assert.equal(hasUnknown(other, 'waits'), true);
  assert.equal(taps({}, [], { eventCategory: 'maternity' }).ready, true, 'an unanswered day-one tap is a caveat, not blocking');
  assert.equal(hasUnknown(taps({}), 'waits'), true, 'specific and initial waits are always a caveat');
});

test('exclusions: always empty with a caveat unless the maternity band says not covered', () => {
  const out = run(holding());
  assert.deepEqual(cover(out).exclusions, []);
  assert.equal(hasUnknown(out, 'exclusions'), true);
});

test('restrictive tap with no band: room yes, copay yes, PED day-one no and maternity day-one no (maternity event) are each blocking, never the favourable default', () => {
  const blocking = (answers, extra = {}) => run(group({ answers: { claim_used_this_year: answer(false), ...answers }, facts: [fact('sum_insured', money(500000)), fact('start_date', { iso: '2020-04-01' })] }), extra);
  const cases = [
    [{ claim_room_limit_applies: answer(true) }, 'roomCapInrPerDay', {}],
    [{ claim_copay_applies: answer(true) }, 'copayPct', {}],
    [{ claim_ped_day_one: answer(false) }, 'pedWaitMonths', {}],
    [{ claim_maternity_day_one: answer(false) }, 'waits', { eventCategory: 'maternity' }],
  ];
  for (const [answers, field, extra] of cases) {
    const out = blocking(answers, extra);
    assert.equal(out.ready, false, field);
    assert.equal(out.scenario, null, field);
    assert.equal(hasMissing(out, field), true, field);
  }
});

test('group taps are read only for a group cover: a retail cover with stale group rows gets the caveat path, never copay 0 or no cap (M1)', () => {
  const stale = {
    claim_used_this_year: answer(false), claim_cb_amount_band: answer('inr_0'),
    claim_copay_applies: answer(false), claim_room_limit_applies: answer(false), claim_ped_day_one: answer(true), claim_maternity_day_one: answer(true),
    claim_copay_band: answer('pct_20'), claim_room_cap_band: answer('inr_5000'), claim_ped_wait_band: answer('months_12'),
  };
  for (const kind of ['retail_health', 'top_up', 'govt_scheme']) {
    const out = run(holding({ kind, answers: { ...stale, claim_top_up_deductible: answer('inr_300000') } }));
    assert.equal(out.ready, true, kind);
    for (const field of ['copayPct', 'roomCapInrPerDay', 'pedWaitMonths']) {
      assert.equal(hasUnknown(out, field), true, `${kind} ${field} is a caveat`);
      assert.equal(out.provenance[`h1.${field}`], 'default', `${kind} ${field} is not user-stated`);
    }
    assert.equal(hasUnknown(out, 'waits'), true);
  }
  // The same rows on a group cover are used.
  const group_ = run(holding({ kind: 'group_health', answers: stale }));
  assert.equal(group_.provenance['h1.copayPct'], 'user_stated');
  assert.equal(group_.provenance['h1.roomCapInrPerDay'], 'user_stated');
});

test('cover start: the member insured-since, then continuous coverage, then the policy start; absent blocks only when a wait applies', () => {
  const withWait = (overrides, facts) => run(holding({ facts: [fact('sum_insured', money(500000)), fact('waiting_ped', { days: 1095 }), ...facts], ...overrides }));
  assert.equal(cover(withWait({ memberRows: [{ memberId: 'm1', insuredSince: null }, { memberId: 'm2', insuredSince: '2018-01-15' }] }, [fact('start_date', { iso: '2020-04-01' })])).coverStart, '2018-01-15');
  assert.equal(cover(withWait({}, [fact('start_date', { iso: '2020-04-01' }), fact('continuous_coverage_since', { iso: '2016-02-01' })])).coverStart, '2016-02-01');
  assert.equal(cover(withWait({}, [fact('policy_period', { startIso: '2025-04-01', endIso: '2027-03-31' })])).coverStart, '2025-04-01');
  const absent = withWait({}, []);
  assert.equal(absent.ready, false);
  assert.equal(hasMissing(absent, 'coverStart'), true);
  const noWait = run(holding({ facts: [fact('sum_insured', money(500000))] }));
  assert.equal(noWait.ready, true);
  assert.equal(cover(noWait).coverStart, ASOF);
  assert.equal(noWait.provenance['h1.coverStart'], 'not_needed');
  const maternityWait = run(group({ facts: [fact('sum_insured', money(500000)), fact('waiting_maternity', { days: 270 })] }));
  assert.equal(hasMissing(maternityWait, 'coverStart'), true, 'any category wait needs a start');
});

test('cashless here: a stated answer wins over the directory; the directory serves retail and top-up only; otherwise blocking', () => {
  const stated = run(holding({ cashlessList: [{ ref: 'nh:h-1', cashless: false }], directoryCashless: true }), { hospitalRef: ['nh:h-1'] });
  assert.equal(cover(stated).cashlessHere, false);
  assert.equal(stated.provenance['h1.cashlessHere'], 'user_stated');
  const directory = run(holding({ cashlessList: [], directoryCashless: true }));
  assert.equal(cover(directory).cashlessHere, true);
  assert.equal(directory.provenance['h1.cashlessHere'], 'directory');
  assert.equal(cover(run(holding({ kind: 'top_up', cashlessList: [], directoryCashless: false, answers: { claim_used_this_year: answer(false), claim_top_up_deductible: answer('inr_300000') } }))).cashlessHere, false);
  for (const kind of ['group_health', 'govt_scheme']) {
    const out = run(holding({ kind, cashlessList: [], directoryCashless: true }));
    assert.equal(out.ready, false, `${kind} never uses the directory`);
    assert.equal(hasMissing(out, 'cashlessHere'), true);
  }
  assert.equal(hasMissing(run(holding({ cashlessList: [], directoryCashless: null })), 'cashlessHere'), true);
  const otherHospital = run(holding({ cashlessList: [{ ref: 'name:another place', cashless: true }] }));
  assert.equal(hasMissing(otherHospital, 'cashlessHere'), true, 'an answer for another hospital does not count');
});

test('government primary: a stated flag is used, NULL becomes false with a caveat, other kinds are not asked', () => {
  const govt = claimPrimary => run(holding({ kind: 'govt_scheme', claimPrimary }));
  assert.equal(cover(govt(true)).primary, true);
  assert.equal(cover(govt(false)).primary, false);
  const unasked = govt(null);
  assert.equal(cover(unasked).primary, false);
  assert.equal(hasUnknown(unasked, 'primary'), true);
  assert.equal(cover(run(holding({ claimPrimary: true }))).primary, false, 'only a government scheme may be primary');
});

test('deductible: a reading; a top-up has no default and needs its tap; other kinds get a caveat', () => {
  assert.equal(cover(run(holding({ facts: [fact('sum_insured', money(500000)), fact('deductible', money(300000))] }))).deductibleInr, 300000);
  const topUp = answers => run(holding({ kind: 'top_up', answers: { claim_used_this_year: answer(false), ...answers } }));
  assert.equal(cover(topUp({ claim_top_up_deductible: answer('inr_500000') })).deductibleInr, 500000);
  assert.equal(hasMissing(topUp({}), 'deductibleInr', 'claim.top_up_deductible'), true);
  const retail = run(holding());
  assert.equal(cover(retail).deductibleInr, 0);
  assert.equal(hasUnknown(retail, 'deductibleInr'), true);
});

test('terms: a fact with a printed quote becomes a term with its topic; a user-stated tap gives none', () => {
  const out = run(holding({
    facts: [
      fact('sum_insured', money(500000), { quote: 'Sum insured: Rs 5,00,000.' }), fact('start_date', { iso: '2020-04-01' }),
      fact('waiting_ped', { days: 1095 }, { quote: 'Pre-existing diseases are covered after 36 months.' }),
      fact('copay_percent', { bp: 1000 }, { quote: 'Co-payment of 10% applies.' }),
    ],
  }));
  assert.deepEqual(cover(out).terms.map(term => [term.ref, term.topic]), [['h1.t1', 'sum_insured'], ['h1.t2', 'ped_wait']]);
  assert.equal(Object.values(FACT_TERM_TOPICS).every(topic => typeof topic === 'string'), true);
  assert.deepEqual(run(group({ answers: { claim_used_this_year: answer(false), claim_copay_applies: answer(false) } })).scenario.covers[0].terms, []);
});

test('a synthetic S1-shaped household passes routeClaim validation and gives the S1 route and runnerUp', () => {
  const s1 = SCENARIOS.find(row => row.id === 'S1');
  const out = buildScenario({
    asOf: AS_OF, eventMemberId: 'm2', eventCategory: 'dermatology', hospitalRef: 'nh:h1',
    household: { answers: { claim_priority: 'money', claim_cash_comfort: 'inr_200000', claim_group_exit: 'no_plan' } },
    // The father declared heart disease to the insurer of the retail cover and it is listed on the group schedule.
    members: [
      { id: 'm1', observations: [{ conditionId: 'heart_disease', listed: true, declaredToInsurer: true }] },
      { id: 'm2', observations: [] },
      { id: 'm3', observations: [] },
    ],
    holdings: [
      {
        id: 'c1', kind: 'group_health', kindSource: 'owner', claimPrimary: null,
        memberRows: ['m1', 'm2', 'm3'].map(memberId => ({ memberId, insuredSince: null })),
        facts: [fact('sum_insured', money(500000)), fact('start_date', { iso: '2010-04-01' })],
        answers: {
          claim_used_this_year: answer(true, '2026-06-01T00:00:00.000Z'), claim_si_left_band: answer('most', '2026-06-01T00:00:00.000Z'),
          claim_ped_day_one: answer(true), claim_maternity_day_one: answer(true), claim_room_limit_applies: answer(false), claim_copay_applies: answer(false),
        },
        cashlessList: [{ ref: 'nh:h1', cashless: false }], directoryCashless: null,
      },
      {
        id: 'c2', kind: 'retail_health', kindSource: 'owner', claimPrimary: null,
        memberRows: ['m1', 'm2', 'm3'].map(memberId => ({ memberId, insuredSince: null })),
        facts: [
          fact('sum_insured', money(500000)), fact('start_date', { iso: '2015-06-01' }), fact('waiting_ped', { days: 1095 }),
          fact('ncb_current', { bp: 3000 }), fact('ncb_on_claim', { value: 'lost' }, { quote: 'The accrued cumulative bonus is withdrawn at the next renewal.' }),
        ],
        answers: { claim_used_this_year: answer(false, '2026-06-01T00:00:00.000Z') },
        cashlessList: [], directoryCashless: true,
      },
    ],
  });
  assert.equal(out.ready, true, JSON.stringify(out.missing));
  // The event and the engine's own validation: only the fields #503 adds.
  const scenario = { ...out.scenario, event: { memberId: 'm2', category: 'dermatology', billInr: 90000, roomRentInrPerDay: null, emergency: false } };
  const routed = routeClaim(scenario, { asOf: AS_OF });
  assert.deepEqual(routed.route, s1.expected.route);
  assert.deepEqual(routed.runnerUp, s1.expected.runnerUp);
  assert.equal(out.scenario.members.find(member => member.id === 'm1').conditions[0].category, 'cardiac');
  // The SI band cannot reproduce 400000 exactly; the lower bound is used.
  assert.equal(out.scenario.covers[0].siLeftInr, 375000);
});

// #501/#503 R19: chatAnswersOf, the stored answers in the chat card's input shape. One stored hospital ref answered on every usable cover is
// the turn's hospital; 0 refs, 2+ refs or a cover missing the ref leave every cover without a cashless answer. Never a route.
const chat = (holdings, household = { answers: {} }) => chatAnswersOf({ asOf: ASOF, holdings, household });
const second = (overrides = {}) => holding({ id: 'h2', kind: 'group_health', answers: { claim_used_this_year: answer(false) }, ...overrides });

test('R19 chatAnswersOf: ONE stored ref answered on every cover -> each cover gets its cashless answer and the ref is the hospital', () => {
  const out = chat([holding(), second({ cashlessList: [{ ref: 'name:hospital h1', cashless: false }] })], { answers: { claim_priority: 'money', claim_cash_comfort: 'inr_50000', claim_group_exit: 'months_6' } });
  assert.equal(out.hospitalRef, 'name:hospital h1');
  assert.deepEqual(out.covers.h1, { kind: 'retail_health', siLeftInr: 500000, cashlessHere: true });
  assert.deepEqual(out.covers.h2, { kind: 'group_health', siLeftInr: 500000, cashlessHere: false });
  assert.deepEqual(out.household, { cashComfortInr: 50000, priority: 'money', groupExitWithinMonths: 6 });
});

test('R19 chatAnswersOf: 0 refs -> no hospital and no cashless answer; kind and SI left still pass', () => {
  const out = chat([holding({ cashlessList: [] })]);
  assert.equal(out.hospitalRef, null);
  assert.deepEqual(out.covers.h1, { kind: 'retail_health', siLeftInr: 500000 });
});

test('R19 chatAnswersOf: 2 refs -> no hospital and no cover gets a cashless answer', () => {
  const two = [holding({ cashlessList: [{ ref: 'name:hospital h1', cashless: true }, { ref: 'name:other', cashless: true }] }), second({ cashlessList: [{ ref: 'name:hospital h1', cashless: true }] })];
  const out = chat(two);
  assert.equal(out.hospitalRef, null);
  for (const id of ['h1', 'h2']) assert.equal('cashlessHere' in out.covers[id], false, id);
  assert.equal(out.covers.h1.kind, 'retail_health');
});

test('R19 chatAnswersOf: a usable cover missing the one ref -> no hospital; a cover left out of the route (default kind) does not count', () => {
  const missing = chat([holding(), second({ cashlessList: [] })]);
  assert.equal(missing.hospitalRef, null);
  assert.equal('cashlessHere' in missing.covers.h1, false);
  // A default-kind holding is not usable (its kind is still asked), so it neither needs the ref nor gets a kind.
  const defaultKind = chat([holding(), second({ kindSource: 'default', cashlessList: [] })]);
  assert.equal(defaultKind.hospitalRef, 'name:hospital h1');
  assert.deepEqual(defaultKind.covers.h2, {});
});

test('R19 chatAnswersOf: a stale SI-left answer (before the policy year started) gives no siLeftInr, with buildScenario\'s own rule', () => {
  const stale = holding({ facts: [fact('sum_insured', money(500000)), fact('start_date', { iso: '2026-11-01' })], answers: { claim_used_this_year: answer(false, '2026-06-01T10:00:00.000Z') } });
  assert.equal('siLeftInr' in chat([stale]).covers.h1, false);
  assert.equal(hasMissing(run(stale), 'siLeftInr', 'claim.used_this_year'), true);
  const used = holding({ answers: { claim_used_this_year: answer(true), claim_si_left_band: answer('half') } });
  assert.equal(chat([used]).covers.h1.siLeftInr, 250000);
});

test('R19 chatAnswersOf: the group exit is passed only with a group cover; an unknown band or priority is left out', () => {
  assert.deepEqual(chat([holding()], { answers: { claim_group_exit: 'months_6', claim_priority: 'cheapest', claim_cash_comfort: 'lots' } }).household, {});
});

// G2 F3: the stored govt-scheme primary answer reaches the chat card input; it is passed only for a govt cover and only when it is a boolean.
test('G2 F3 chatAnswersOf: govt cover with claimPrimary true -> primary true', () => {
  const out = chat([holding({ kind: 'govt_scheme', claimPrimary: true })]);
  assert.equal(out.covers.h1.primary, true);
});

test('G2 F3 chatAnswersOf: govt cover never asked (null) -> no primary key', () => {
  const out = chat([holding({ kind: 'govt_scheme', claimPrimary: null })]);
  assert.equal('primary' in out.covers.h1, false);
});

test('G2 F3 chatAnswersOf: retail cover with claimPrimary true -> no primary key', () => {
  const out = chat([holding({ kind: 'retail_health', claimPrimary: true })]);
  assert.equal('primary' in out.covers.h1, false);
});
