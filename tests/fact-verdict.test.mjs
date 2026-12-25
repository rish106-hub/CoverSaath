import test from 'node:test';
import assert from 'node:assert/strict';
import { ANSWER_CARD_SOURCE_STATUSES, ANSWER_CARD_SOURCE_TIERS } from '../src/contracts/answer-card.js';
import { getPolicyFactKey } from '../src/contracts/policy-facts.js';
import { guardTurnAnswer } from '../src/backend/services/chat-answer-card.js';
import { askedEventAmountMinor, askedPerDayAmountMinor, factVerdict, specifiedWaitVerdict } from '../src/features/insurance-rules/fact-verdict.js';
import { DAY_ONE_QUESTION } from '../src/features/insurance-rules/fact-answer-phrases.js';
import { formatFactValue } from '../src/features/insurance-rules/fact-format.js';
import { quoteHoldsValue } from '../src/features/insurance-rules/quote-holds-value.js';

// S1 code verdict (design section 3). Synthetic facts only. A fact is { factKey, entry, status, value, sourceIds, sourceTier, checkWithInsurer }
// as chat-v1-service.js gatherContext builds it; a place is what holdingRepository.ownFactSources returns for the fact's source id.
const TODAY = '2026-12-02';
const CLAIM_FREE = 'Is it covered?';
const mk = (factKey, value, { status = 'extracted_unverified', tier = 'own_pdf', id = `id-${factKey}`, check = false } = {}) =>
  ({ factKey, entry: getPolicyFactKey(factKey), status, value, sourceIds: [id], sourceTier: tier, checkWithInsurer: check, holdingId: 'h1' });
const money = rupees => ({ amountMinor: rupees * 100 });
const days = count => ({ days: count });
const flag = value => ({ value });
const textOf = text => ({ text });
// One printed place per fact: page 6 and a quote that holds the value, unless the scenario overrides it.
const placed = (facts, quotes = {}, page = 6) => new Map(facts.map(fact => [fact.sourceIds[0], quotes[fact.factKey] === null ? undefined : { documentId: 'doc-1', page, quote: quotes[fact.factKey] ?? defaultQuote(fact) }]).filter(([, place]) => place));
const defaultQuote = fact => {
  const { factKey, value } = fact;
  if (factKey.startsWith('waiting_')) return `Waiting period: ${value.days} days`;
  if (value.amountMinor !== undefined) return `Limit: Rs. ${Math.trunc(value.amountMinor / 100).toLocaleString('en-IN')}`;
  if (value.bp !== undefined) return `Co-payment: ${value.bp / 100}%`;
  if (value.text !== undefined) return `Printed: ${value.text}`;
  if (typeof value.iso === 'string') return `Date: ${value.iso.slice(0, 4)}`;
  if (value.startIso) return `Period of Insurance: 01/01/${value.startIso.slice(0, 4)} to 31/12/${value.startIso.slice(0, 4)}`;
  const stems = { maternity_covered: 'Maternity Cover: Yes', day_care_covered: 'Day Care Procedures: Covered', mental_health_covered: 'Mental health: Covered', restoration_available: 'Restoration: Yes', cashless_non_network: 'Cashless at non-network: Yes' };
  return stems[factKey] ?? 'Printed';
};
const group = (...keys) => ({ keys, allOf: false, alternatives: false });
const run = ({ question, groups, facts, quotes = {}, conflictKeys = [], beyondFacts = false, page = 6, today = TODAY }) =>
  factVerdict({ question, topicGroups: groups, facts, conflictKeys: new Set(conflictKeys), places: placed(facts, quotes, page), today, beyondFacts });

const START = () => mk('policy_period', { startIso: '2026-01-01', endIso: '2026-12-31' });

// Every row of the design table: [name, scenario, expected verdict, text starts with].
const ROOM_ASK = 'Will the full room rent be paid?';
const rows = [
  ['room: at actuals', { question: ROOM_ASK, groups: [group('room_rent_text')], facts: [mk('room_rent_text', textOf('At Actuals'))], quotes: { room_rent_text: 'Room Rent: At Actuals' } }, 'covered', 'Your room rent is covered at actuals, so there is no per-day cap on the room. As printed on your policy schedule, page 6.'],
  ['room: other no-cap form', { question: ROOM_ASK, groups: [group('room_rent_text')], facts: [mk('room_rent_text', textOf('No limit'))], quotes: { room_rent_text: 'Room rent: no limit' } }, 'covered', 'Your policy schedule prints no per-day cap on room rent. '],
  ['room: any room', { question: ROOM_ASK, groups: [group('room_rent_text')], facts: [mk('room_rent_text', textOf('Any room'))], quotes: { room_rent_text: 'Room rent: any room' } }, 'covered', 'Your policy schedule prints no per-day cap on room rent. '],
  ['room: money cap, amount at the cap', { question: 'Rs 9,000/day room, will it be paid?', groups: [group('room_rent_limit')], facts: [mk('room_rent_limit', money(9000))] }, 'covered', 'Your room rent limit is INR 9,000 a day, which covers the daily amount you named. '],
  ['room: money cap, amount below the cap', { question: 'Rs 5,000 per day room, will it be paid?', groups: [group('room_rent_limit')], facts: [mk('room_rent_limit', money(9000))] }, 'covered', 'Your room rent limit is INR 9,000 a day, which covers the daily amount you named. '],
  ['room: money cap, amount above the cap', { question: '9500 a day room, will it be paid?', groups: [group('room_rent_limit')], facts: [mk('room_rent_limit', money(9000))] }, 'depends', 'Your room rent is capped at INR 9,000 a day, which is less than the daily amount you named. '],
  ['room: money cap, no amount', { question: 'Is the room covered?', groups: [group('room_rent_limit')], facts: [mk('room_rent_limit', money(9000))] }, 'depends', 'Your room rent is covered up to INR 9,000 a day. '],
  ['room: other text', { question: 'Is the room covered?', groups: [group('room_rent_text')], facts: [mk('room_rent_text', textOf('Rs 5000 per day for single private room'))], quotes: { room_rent_text: 'Printed: Rs 5000 per day for single private room' } }, 'depends', 'Your policy schedule prints the room rent limit as "Rs 5000 per day for single private room". '],
  ['room: category', { question: 'Is a private room covered?', groups: [group('room_category')], facts: [mk('room_category', { value: 'single_private_room' })] }, 'depends', 'Your policy schedule covers this room category: single private room. '],
  ['room: no-cap text and a money cap disagree', { question: ROOM_ASK, groups: [group('room_rent_limit', 'room_rent_text')], facts: [mk('room_rent_limit', money(9000)), mk('room_rent_text', textOf('At Actuals'))], quotes: { room_rent_text: 'Room Rent: At Actuals' } }, 'depends', 'Your room rent is covered up to INR 9,000 a day. '],
  ['icu: at actuals', { question: 'Is ICU covered?', groups: [group('icu_limit_text')], facts: [mk('icu_limit_text', textOf('Actuals'))], quotes: { icu_limit_text: 'ICU charges: Actuals' } }, 'covered', 'Your ICU charges are covered at actuals, so there is no per-day cap on ICU charges. '],
  ['icu: money cap above ask', { question: 'Rs 8,000/day ICU, will it be paid?', groups: [group('icu_limit')], facts: [mk('icu_limit', money(10000))] }, 'covered', 'Your ICU charge limit is INR 10,000 a day, which covers the daily amount you named. '],
  ['icu: money cap below ask', { question: 'Rs 12,000/day ICU, will it be paid?', groups: [group('icu_limit')], facts: [mk('icu_limit', money(10000))] }, 'depends', 'Your ICU charges are capped at INR 10,000 a day, which is less than the daily amount you named. '],
  ['icu: money cap, no ask', { question: 'Is ICU covered?', groups: [group('icu_limit')], facts: [mk('icu_limit', money(10000))] }, 'depends', 'Your ICU charges are covered up to INR 10,000 a day. '],
  ['ambulance: at the cap', { question: 'The ambulance charged Rs 3,000. Will insurance pay for it?', groups: [group('ambulance_limit')], facts: [mk('ambulance_limit', money(3000))] }, 'covered', 'Your ambulance cover is INR 3,000, which covers the amount you named. '],
  ['ambulance: above the cap', { question: 'The ambulance charged Rs 4,000. Will insurance pay for it?', groups: [group('ambulance_limit')], facts: [mk('ambulance_limit', money(3000))] }, 'depends', 'Your ambulance cover is capped at INR 3,000, less than the amount you named. '],
  ['ambulance: no amount', { question: 'Is ambulance covered?', groups: [group('ambulance_limit')], facts: [mk('ambulance_limit', money(3000))] }, 'depends', 'Your ambulance cover is up to INR 3,000. '],
  ['day one: ped', { question: 'Are pre-existing diseases covered from day one?', groups: [group('waiting_ped')], facts: [mk('waiting_ped', days(1095))] }, 'not_covered', 'Cover for pre-existing diseases starts only after a 1095-day (3-year) waiting period. '],
  ['day one: ped, not whole years', { question: 'Are pre-existing diseases covered from day one?', groups: [group('waiting_ped')], facts: [mk('waiting_ped', days(1000))] }, 'not_covered', 'Cover for pre-existing diseases starts only after a 1000-day waiting period. '],
  ['day one: initial', { question: 'Is treatment covered from day one?', groups: [group('waiting_initial')], facts: [mk('waiting_initial', days(30))] }, 'depends', 'Your policy has a 30-day waiting period for the first days of cover. '],
  ['day one: maternity', { question: 'Is maternity covered from day one?', groups: [group('waiting_maternity', 'maternity_covered'), group('waiting_initial')], facts: [mk('waiting_maternity', days(730)), mk('waiting_initial', days(30)), mk('maternity_covered', flag(true))] }, 'not_covered', 'Maternity cover starts only after a 730-day waiting period. '],
  ['day one: specific beats initial', { question: 'Is cataract surgery covered from day one?', groups: [group('waiting_specific'), group('waiting_initial')], facts: [mk('waiting_specific', days(730)), mk('waiting_initial', days(30))] }, 'not_covered', 'Cover for the named diseases and procedures starts only after a 730-day waiting period. '],
  ['day one: knee falls back to initial', { question: 'Is knee replacement covered from day one?', groups: [group('waiting_specific'), group('waiting_initial')], facts: [mk('waiting_initial', days(30))] }, 'not_covered', 'Cover starts only after a 30-day initial waiting period. '],
  ['wait, not day one, not served', { question: 'Are pre-existing diseases covered?', groups: [group('waiting_ped')], facts: [mk('waiting_ped', days(1095)), START()], quotes: { policy_period: 'Period of Insurance: 01/01/2026 to 31/12/2026' } }, 'depends', 'Your policy has a 1095-day waiting period for pre-existing diseases; counted from the policy start on your schedule, it ends on 31 Dec 2028. '],
  ['wait, not day one, served', { question: 'Are pre-existing diseases covered?', groups: [group('waiting_ped')], facts: [mk('waiting_ped', days(30)), START()] }, 'depends', 'Your policy has a 30-day waiting period for pre-existing diseases; counted from the policy start on your schedule, it ended on 31 Jan 2026. '],
  ['wait, no start date', { question: 'Are pre-existing diseases covered?', groups: [group('waiting_ped')], facts: [mk('waiting_ped', days(1095))] }, 'depends', 'Your policy has a 1095-day waiting period for pre-existing diseases. '],
  ['wait, start_date fact', { question: 'Are pre-existing diseases covered?', groups: [group('waiting_ped')], facts: [mk('waiting_ped', days(30)), mk('start_date', { iso: '2026-12-01' })] }, 'depends', 'Your policy has a 30-day waiting period for pre-existing diseases; counted from the policy start on your schedule, it ends on 31 Dec 2026. '],
  ['maternity: no wait held', { question: 'Is maternity covered?', groups: [group('waiting_maternity', 'maternity_covered')], facts: [mk('maternity_covered', flag(true))] }, 'covered', 'Your policy schedule lists maternity as covered. '],
  ['maternity: wait not ended', { question: 'Is maternity covered?', groups: [group('waiting_maternity', 'maternity_covered')], facts: [mk('maternity_covered', flag(true)), mk('waiting_maternity', days(730)), START()] }, 'depends', 'Your policy schedule lists maternity as covered after a 730-day waiting period; counted from the policy start on your schedule, it ends on 1 Jan 2028. '],
  ['maternity: wait ended', { question: 'Is maternity covered?', groups: [group('waiting_maternity', 'maternity_covered')], facts: [mk('maternity_covered', flag(true)), mk('waiting_maternity', days(30)), START()] }, 'covered', 'Your policy schedule lists maternity as covered. '],
  ['maternity: wait, no start date', { question: 'Is maternity covered?', groups: [group('waiting_maternity', 'maternity_covered')], facts: [mk('maternity_covered', flag(true)), mk('waiting_maternity', days(730))] }, 'depends', 'Your policy schedule lists maternity as covered after a 730-day waiting period. '],
  ['maternity: not covered', { question: 'Is maternity covered?', groups: [group('waiting_maternity', 'maternity_covered')], facts: [mk('maternity_covered', flag(false))], quotes: { maternity_covered: 'Maternity Cover: Not covered' } }, 'not_covered', 'Your policy schedule lists maternity as not covered. '],
  ['maternity: wait only', { question: 'Is maternity covered?', groups: [group('waiting_maternity', 'maternity_covered')], facts: [mk('waiting_maternity', days(730))] }, 'depends', 'Your policy has a 730-day waiting period for maternity. '],
  ['maternity: beyond facts', { question: 'Is the delivery of twins covered?', groups: [group('waiting_maternity', 'maternity_covered')], facts: [mk('maternity_covered', flag(true))], beyondFacts: true }, 'depends', 'Your policy schedule lists maternity as covered; whether this exact treatment is included is set out in your policy wording. '],
  ['day care: covered', { question: 'Is day care covered?', groups: [group('day_care_covered')], facts: [mk('day_care_covered', flag(true))] }, 'covered', 'Your policy schedule lists day-care procedures as covered. '],
  ['day care: beyond facts', { question: 'Is day-care chemotherapy covered?', groups: [group('day_care_covered')], facts: [mk('day_care_covered', flag(true))], beyondFacts: true }, 'depends', 'Your policy schedule lists day-care procedures as covered; whether this exact treatment is included is set out in your policy wording. '],
  ['day care: not covered', { question: 'Is day care covered?', groups: [group('day_care_covered')], facts: [mk('day_care_covered', flag(false))], beyondFacts: true, quotes: { day_care_covered: 'Day Care Procedures: Not Covered' } }, 'not_covered', 'Your policy schedule lists day-care procedures as not covered. '],
  ['mental health', { question: 'Is mental health covered?', groups: [group('mental_health_covered')], facts: [mk('mental_health_covered', flag(true))] }, 'covered', 'Your policy schedule lists mental health treatment as covered. '],
  ['restoration', { question: 'Is restoration included?', groups: [group('restoration_available')], facts: [mk('restoration_available', flag(true))] }, 'covered', 'Your policy schedule lists restoring the sum insured after it is used up as covered. '],
  ['cashless non-network', { question: 'Is cashless at a non-network hospital covered?', groups: [group('cashless_non_network')], facts: [mk('cashless_non_network', flag(false))], quotes: { cashless_non_network: 'Cashless at non-network hospitals: No' } }, 'not_covered', 'Your policy schedule lists cashless treatment at non-network hospitals as not covered. '],
  ['co-pay on a "fully paid" ask', { question: ROOM_ASK, groups: [group('room_rent_text')], facts: [mk('room_rent_text', textOf('At Actuals')), mk('copay_percent', { bp: 2000 })], quotes: { room_rent_text: 'Room Rent: At Actuals' } }, 'depends', 'Your room rent is covered at actuals, so there is no per-day cap on the room, but you pay 20% of each claim yourself as co-payment. '],
  ['co-pay zone share', { question: ROOM_ASK, groups: [group('room_rent_text')], facts: [mk('room_rent_text', textOf('At Actuals')), mk('copay_zone_percent', { bp: 1250 })], quotes: { room_rent_text: 'Room Rent: At Actuals' } }, 'depends', 'Your room rent is covered at actuals, so there is no per-day cap on the room, but you pay 12.5% of each claim yourself as co-payment. '],
  ['deductible on a "fully paid" ask', { question: ROOM_ASK, groups: [group('room_rent_text')], facts: [mk('room_rent_text', textOf('At Actuals')), mk('deductible', money(25000))], quotes: { room_rent_text: 'Room Rent: At Actuals' } }, 'depends', 'Your room rent is covered at actuals, so there is no per-day cap on the room, but the first INR 25,000 of a claim is yours to pay as a deductible. '],
  ['co-pay wins over the deductible', { question: ROOM_ASK, groups: [group('room_rent_text')], facts: [mk('room_rent_text', textOf('At Actuals')), mk('deductible', money(25000)), mk('copay_percent', { bp: 1000 })], quotes: { room_rent_text: 'Room Rent: At Actuals' } }, 'depends', 'Your room rent is covered at actuals, so there is no per-day cap on the room, but you pay 10% of each claim yourself as co-payment. '],
  ['co-pay is ignored when the ask is not "fully paid"', { question: 'Is the room covered?', groups: [group('room_rent_text')], facts: [mk('room_rent_text', textOf('At Actuals')), mk('copay_percent', { bp: 2000 })], quotes: { room_rent_text: 'Room Rent: At Actuals' } }, 'covered', 'Your room rent is covered at actuals, so there is no per-day cap on the room. '],
  ['a zero co-pay changes nothing', { question: ROOM_ASK, groups: [group('room_rent_text')], facts: [mk('room_rent_text', textOf('At Actuals')), mk('copay_percent', { bp: 0 })], quotes: { room_rent_text: 'Room Rent: At Actuals' } }, 'covered', 'Your room rent is covered at actuals, so there is no per-day cap on the room. '],
];

for (const [name, scenario, verdict, start] of rows) {
  test(`table: ${name}`, () => {
    const result = run(scenario);
    assert.ok(result, 'a decision');
    assert.equal(result.ruleResult.verdict, verdict);
    assert.ok(result.text.startsWith(start), `${result.text}\n!= ${start}`);
    assert.ok(result.text.endsWith('.'));
    assert.ok(result.ruleResult.ruleResultId.startsWith('fact_verdict:'));
    assert.equal(result.ruleResult.ruleResultId, `fact_verdict:${result.factsUsed[0].sourceIds[0]}`);
    assert.equal(result.ruleResult.inputs.length, result.factsUsed.length);
  });

  // Each template must pass the real guard (numbers grounded, no banned phrase), through the same card builder the chat service uses.
  test(`guard: ${name}`, () => {
    const scenarioPlaces = placed(scenario.facts, scenario.quotes, scenario.page);
    const result = run(scenario);
    const facts = result.factsUsed.map(fact => ({
      factId: fact.sourceIds[0], factKey: fact.factKey, status: fact.status, tier: fact.sourceTier, page: scenarioPlaces.get(fact.sourceIds[0])?.page ?? null,
      quote: scenarioPlaces.get(fact.sourceIds[0])?.quote ?? '', valueText: formatFactValue(fact.entry.type, fact.value), notConfirmed: fact.checkWithInsurer === true,
    }));
    const guarded = guardTurnAnswer({ status: 'evidence_found', text: result.text, facts, ruleResults: [result.ruleResult], verdictLead: true, claimNote: true });
    assert.equal(guarded.released, true, JSON.stringify(guarded.failedChecks));
    assert.equal(guarded.card.verdict, verdict, 'the guard keeps the code verdict');
    assert.match(guarded.card.answer, /^(Yes\.|No\.|Depends - check with your insurer\.) /);
  });
}

test('every row of the table is covered by the cases above (rooms, ICU, ambulance, waits, maternity, categories, money conditions)', () => {
  const names = rows.map(row => row[0]).join('|');
  for (const word of ['room', 'icu', 'ambulance', 'day one', 'wait', 'maternity', 'day care', 'mental', 'restoration', 'cashless', 'co-pay', 'deductible']) assert.match(names, new RegExp(word, 'i'), word);
});

test('as-printed inputs carry basis, tier and page; the verdict is a Yes or No only then', () => {
  const result = run(rows[0][1]);
  assert.deepEqual(result.ruleResult.inputs, [{ factId: 'id-room_rent_text', status: 'extracted_unverified', tier: 'own_pdf', basis: 'as_printed', page: 6 }]);
  assert.deepEqual(result.factsUsed.map(fact => fact.factKey), ['room_rent_text']);
});

test('tier gate: over every status and tier a Yes needs confirmed, reviewed or an own printed reading; everything else is depends', () => {
  for (const status of ANSWER_CARD_SOURCE_STATUSES) {
    for (const tier of ANSWER_CARD_SOURCE_TIERS) {
      const fact = mk('room_rent_text', textOf('At Actuals'), { status, tier });
      const result = run({ question: ROOM_ASK, groups: [group('room_rent_text')], facts: [fact], quotes: { room_rent_text: 'Room Rent: At Actuals' } });
      const label = `${status} ${tier}`;
      if (status === 'conflicting' || status === 'unknown') { assert.equal(result, null, label); continue; }
      const verified = status === 'user_confirmed' || status === 'reviewed_reference';
      const ownPrinted = tier === 'own_pdf' && status === 'extracted_unverified';
      assert.equal(result.ruleResult.verdict, verified || ownPrinted ? 'covered' : 'depends', label);
      const input = result.ruleResult.inputs[0];
      assert.equal(input.basis === 'as_printed', ownPrinted, label);
      if (!verified && !ownPrinted) assert.deepEqual(Object.keys(input).sort(), ['factId', 'status', 'tier'], label);
    }
  }
});

test('tier gate: a quote without the value, a missing page, or a missing quote gives depends with the same reason', () => {
  const same = 'Your room rent is covered at actuals, so there is no per-day cap on the room. ';
  const base = { question: ROOM_ASK, groups: [group('room_rent_text')] };
  const fact = () => mk('room_rent_text', textOf('At Actuals'));
  const cases = {
    'quote lacks the value': run({ ...base, facts: [fact()], quotes: { room_rent_text: 'Room Rent: Category A' } }),
    'no place': run({ ...base, facts: [fact()], quotes: { room_rent_text: null } }),
    'empty quote': run({ ...base, facts: [fact()], quotes: { room_rent_text: '   ' } }),
    'page 0': run({ ...base, facts: [fact()], page: 0 }),
  };
  for (const [name, result] of Object.entries(cases)) {
    assert.equal(result.ruleResult.verdict, 'depends', name);
    assert.ok(result.text.startsWith(same), `${name}: ${result.text}`);
    assert.ok(!result.ruleResult.inputs.some(input => input.basis === 'as_printed'), name);
  }
  // checkWithInsurer is true for every unreviewed product_term (collate.js:193): an own printed reading is exempt, an insurer-tier one never reaches a Yes.
  const flagged = run({ ...base, facts: [mk('room_rent_text', textOf('At Actuals'), { check: true })], quotes: { room_rent_text: 'Room Rent: At Actuals' } });
  assert.equal(flagged.ruleResult.verdict, 'covered');
  const insurerFlagged = run({ ...base, facts: [mk('room_rent_text', textOf('At Actuals'), { check: true, tier: 'ida_wording' })], quotes: { room_rent_text: 'Room Rent: At Actuals' } });
  assert.equal(insurerFlagged.ruleResult.verdict, 'depends');
  // A reading that failed the as-printed gate is never described as "as printed" (round 2, 14b).
  for (const [name, result] of Object.entries(cases)) {
    assert.ok(!/As printed on your policy schedule/.test(result.text), `${name}: ${result.text}`);
    assert.ok(result.text.endsWith('Read from your policy schedule, not yet confirmed by you.'), `${name}: ${result.text}`);
  }
});

test('tier gate: a numeric value must be in the quote (a number inside a longer digit run does not count)', () => {
  const ask = { question: 'Are pre-existing diseases covered from day one?', groups: [group('waiting_ped')], facts: [mk('waiting_ped', days(60))] };
  assert.equal(run({ ...ask, quotes: { waiting_ped: 'Waiting period: 60 days' } }).ruleResult.verdict, 'not_covered');
  assert.equal(run({ ...ask, quotes: { waiting_ped: 'Waiting period: 160 days' } }).ruleResult.verdict, 'depends');
  assert.equal(run({ ...ask, facts: [mk('waiting_ped', days(1095))], quotes: { waiting_ped: 'Waiting period: 36 months' } }).ruleResult.verdict, 'not_covered');
});

test('tier gate: a bool needs its stem in the quote, a wait that has ended needs the start year', () => {
  const ask = { question: 'Is day care covered?', groups: [group('day_care_covered')], facts: [mk('day_care_covered', flag(true))] };
  assert.equal(run({ ...ask, quotes: { day_care_covered: 'Day Care Procedures: Covered' } }).ruleResult.verdict, 'covered');
  assert.equal(run({ ...ask, quotes: { day_care_covered: 'Maternity: Yes' } }).ruleResult.verdict, 'depends');
  const ended = { question: 'Is maternity covered?', groups: [group('waiting_maternity', 'maternity_covered')], facts: [mk('maternity_covered', flag(true)), mk('waiting_maternity', days(30)), START()] };
  assert.equal(run(ended).ruleResult.verdict, 'covered');
  assert.equal(run({ ...ended, quotes: { policy_period: 'Period of Insurance: see schedule' } }).ruleResult.verdict, 'depends');
});

test('the same key with a different value on two holdings gives no decision', () => {
  const facts = [mk('room_rent_text', textOf('At Actuals'), { id: 'a' }), { ...mk('room_rent_text', textOf('Category A'), { id: 'b' }), holdingId: 'h2' }];
  assert.equal(run({ question: ROOM_ASK, groups: [group('room_rent_text')], facts }), null);
  const agree = [mk('room_rent_text', textOf('At Actuals'), { id: 'a' }), { ...mk('room_rent_text', textOf('At Actuals'), { id: 'b' }), holdingId: 'h2' }];
  // The same value on two holdings is still two holdings: never a Yes or No.
  assert.equal(run({ question: ROOM_ASK, groups: [group('room_rent_text')], facts: agree }).ruleResult.verdict, 'depends');
});

test('an open conflict on any topic key gives no decision', () => {
  const scenario = rows[0][1];
  assert.ok(run(scenario));
  assert.equal(run({ ...scenario, conflictKeys: ['room_rent_text'] }), null);
  assert.ok(run({ ...scenario, conflictKeys: ['sum_insured'] }), 'a conflict on another topic does not block');
});

test('shapes that must give no verdict', () => {
  const room = { groups: [group('room_rent_text')], facts: [mk('room_rent_text', textOf('At Actuals'))], quotes: { room_rent_text: 'Room Rent: At Actuals' } };
  for (const question of ['What is the room rent limit?', 'Is there any co-payment?', 'Is cosmetic surgery excluded?', 'Does the policy pay for a single room stay, and is there a daily cap?', 'Tell me about room rent', '', null]) {
    assert.equal(run({ ...room, question }), null, String(question));
  }
  // Two topics and not a day-one question: code does not pick one.
  assert.equal(run({ question: 'Is room rent and maternity covered?', groups: [room.groups[0], group('maternity_covered')], facts: [...room.facts, mk('maternity_covered', flag(true))], quotes: room.quotes }), null);
  // No topic, no facts, a fact of another topic, and topics the table does not decide.
  assert.equal(run({ question: CLAIM_FREE, groups: [], facts: room.facts }), null);
  assert.equal(run({ ...room, question: ROOM_ASK, facts: [] }), null);
  assert.equal(run({ ...room, question: ROOM_ASK, facts: [mk('sum_insured', money(1000000))] }), null);
  for (const key of ['sum_insured', 'sub_limit', 'copay_percent', 'deductible', 'clause_exclusion', 'clause_ayush', 'portability_allowed']) {
    const entry = getPolicyFactKey(key);
    const value = entry.type === 'money' ? money(5000) : entry.type === 'percent' ? { bp: 1000 } : entry.type === 'bool' ? flag(true) : textOf('Printed');
    assert.equal(run({ question: 'Is it covered?', groups: [group(key)], facts: [mk(key, value)] }), null, key);
  }
  // A day-one question with no held wait, or a wait of zero days, has no decision.
  assert.equal(run({ question: 'Is treatment covered from day one?', groups: [group('waiting_initial')], facts: [] }), null);
  assert.equal(run({ question: 'Is treatment covered from day one?', groups: [group('waiting_initial')], facts: [mk('waiting_initial', days(0))] }), null);
  // The general waiting question (several waits held) is not decided.
  assert.equal(run({ question: 'Are my illnesses covered?', groups: [group('waiting_initial', 'waiting_ped', 'waiting_specific')], facts: [mk('waiting_initial', days(30)), mk('waiting_ped', days(1095))] }), null);
});

test('tiers: reviewed and confirmed facts are Yes or No without a page; the source sentence names the real tier', () => {
  const reviewed = run({ question: 'Is treatment covered from day one?', groups: [group('waiting_initial')], facts: [mk('waiting_initial', days(30), { status: 'reviewed_reference', tier: 'ida_wording' })], quotes: { waiting_initial: null } });
  assert.equal(reviewed.ruleResult.verdict, 'depends', 'no subject named: never a firm No');
  assert.equal(reviewed.text, "Your policy has a 30-day waiting period for the first days of cover. From the insurer's published terms.");
  const illness = run({ question: 'Is illness covered from day one?', groups: [group('waiting_initial')], facts: [mk('waiting_initial', days(30), { status: 'reviewed_reference', tier: 'ida_wording' })], quotes: { waiting_initial: null } });
  assert.equal(illness.ruleResult.verdict, 'not_covered');
  assert.equal(illness.text, "Cover starts only after a 30-day initial waiting period. From the insurer's published terms.");
  const withPage = run({ question: 'Is treatment covered from day one?', groups: [group('waiting_initial')], facts: [mk('waiting_initial', days(30), { status: 'reviewed_reference', tier: 'ida_wording' })] });
  assert.ok(withPage.text.endsWith("From the insurer's published terms, page 6."));
  const confirmed = run({ question: ROOM_ASK, groups: [group('room_rent_text')], facts: [mk('room_rent_text', textOf('At Actuals'), { status: 'user_confirmed', tier: 'user_declaration' })], quotes: { room_rent_text: null } });
  assert.equal(confirmed.ruleResult.verdict, 'covered');
  assert.ok(confirmed.text.endsWith('As confirmed by you.'));
  const unchecked = run({ question: ROOM_ASK, groups: [group('room_rent_text')], facts: [mk('room_rent_text', textOf('At Actuals'), { tier: 'ida_wording' })], quotes: { room_rent_text: 'Room Rent: At Actuals' } });
  assert.equal(unchecked.ruleResult.verdict, 'depends');
  assert.ok(unchecked.text.endsWith("From the insurer's wording, page 6."));
});

test('several distinct pages are named, at most two', () => {
  const facts = [mk('maternity_covered', flag(true), { id: 'm1' }), mk('waiting_maternity', days(30), { id: 'm2' }), START()];
  const places = new Map([['m1', { documentId: 'd', page: 6, quote: 'Maternity Cover: Yes' }], ['m2', { documentId: 'd', page: 7, quote: 'Waiting period: 30 days' }], ['id-policy_period', { documentId: 'd', page: 1, quote: 'Period of Insurance: 01/01/2026 to 31/12/2026' }]]);
  const result = factVerdict({ question: 'Is maternity covered?', topicGroups: [group('waiting_maternity', 'maternity_covered')], facts, conflictKeys: new Set(), places, today: TODAY, beyondFacts: false });
  assert.equal(result.ruleResult.verdict, 'covered');
  assert.ok(result.text.endsWith('As printed on your policy schedule, pages 1 and 6.'), result.text);
});

test('amount parse: per-day amounts, "2 days" is not an amount, two different amounts give none', () => {
  assert.equal(askedPerDayAmountMinor('Rs 9,000/day room for 2 days, full paid hoga?'), 900000);
  assert.equal(askedPerDayAmountMinor('9000 a day'), 900000);
  assert.equal(askedPerDayAmountMinor('room at Rs 7,500 per day'), 750000);
  assert.equal(askedPerDayAmountMinor('Rs. 6000/- per day'), 600000);
  assert.equal(askedPerDayAmountMinor('I stayed 2 days in hospital'), null);
  assert.equal(askedPerDayAmountMinor('2 days a day'), null);
  assert.equal(askedPerDayAmountMinor('Rs 9,000 per day or Rs 7,000 per day'), null);
  assert.equal(askedPerDayAmountMinor('Rs 9,000 per day and 9000 a day'), 900000);
  assert.equal(askedPerDayAmountMinor('50 per day'), null, 'under 100 rupees is not a room rate');
  assert.equal(askedEventAmountMinor('The ambulance charged Rs 4,000'), 400000);
  assert.equal(askedEventAmountMinor('bill of Rs 1.2 lakh'), 12_000_000);
  assert.equal(askedEventAmountMinor('Rs 4,000 and Rs 5,000'), null);
  assert.equal(askedEventAmountMinor('2 days'), null);
});

test('quote-holds-value is the shared check the service imports (numbers whole, units bridged, other types pass)', () => {
  assert.equal(quoteHoldsValue('duration', days(60), 'Waiting 60 days'), true);
  assert.equal(quoteHoldsValue('duration', days(60), 'Waiting 160 days'), false);
  assert.equal(quoteHoldsValue('duration', days(1095), 'Waiting 3 years'), true);
  assert.equal(quoteHoldsValue('duration', days(90), 'Waiting 3 months'), true);
  assert.equal(quoteHoldsValue('money', money(5000), 'Limit Rs 5,000 a day'), true);
  assert.equal(quoteHoldsValue('money', money(5000), 'Limit Rs 15,000 a day'), false);
  assert.equal(quoteHoldsValue('percent', { bp: 2000 }, 'Co-payment 20%'), true);
  assert.equal(quoteHoldsValue('text', textOf('x'), 'anything'), true);
});

test('DAY_ONE_QUESTION is exported from the fact phrases', () => {
  for (const question of ['covered from day one?', 'from day 1', 'from the start', 'immediately', 'right away', 'no waiting']) assert.match(question, DAY_ONE_QUESTION);
  assert.doesNotMatch('Is maternity covered?', DAY_ONE_QUESTION);
});

// S1 fix round 1 (Opus review): rows 12 a-i of docs/build/evals/S1.md at the module level.
const ROOM_Q = { question: ROOM_ASK, groups: [group('room_rent_text')] };
const ACTUALS = () => mk('room_rent_text', textOf('At Actuals'));
const ACTUALS_QUOTE = { room_rent_text: 'Room Rent: At Actuals' };

test('fix c: a 100% or "without deduction" ask with a co-payment is depends with the co-pay clause', () => {
  for (const question of ['Is room rent 100% covered?', 'Is room rent covered 100%?', 'Is room rent paid without any deduction?', 'Is room rent paid in full?', 'Is room rent paid with no deduction?']) {
    const result = run({ question, groups: [group('room_rent_text')], facts: [ACTUALS(), mk('copay_percent', { bp: 2000 })], quotes: ACTUALS_QUOTE });
    assert.equal(result.ruleResult.verdict, 'depends', question);
    assert.match(result.text, /, but you pay 20% of each claim yourself as co-payment/, question);
  }
  assert.equal(run({ question: 'Is room rent covered?', groups: [group('room_rent_text')], facts: [ACTUALS(), mk('copay_percent', { bp: 2000 })], quotes: ACTUALS_QUOTE }).ruleResult.verdict, 'covered');
});

test('fix d: a bool needs a positive token and no negative one for true, the reverse for false', () => {
  const ask = { question: 'Is day care covered?', groups: [group('day_care_covered')] };
  const verdictFor = (value, quote) => run({ ...ask, facts: [mk('day_care_covered', flag(value))], quotes: { day_care_covered: quote } }).ruleResult.verdict;
  assert.equal(verdictFor(false, 'Day Care Procedures: Covered'), 'depends');
  assert.equal(verdictFor(true, 'Day Care Procedures: Not Covered'), 'depends');
  assert.equal(verdictFor(true, 'Day Care Procedures: Nil'), 'depends');
  assert.equal(verdictFor(true, 'Day Care Procedures: No'), 'depends');
  assert.equal(verdictFor(true, 'Day Care Procedures'), 'depends');
  for (const quote of ['Day Care Procedures: Covered', 'Day care: Yes', 'Day care: Available', 'Day care: Included']) assert.equal(verdictFor(true, quote), 'covered', quote);
  for (const quote of ['Day Care Procedures: Not Covered', 'Day care: No', 'Day care: Excluded', 'Day care: Not available']) assert.equal(verdictFor(false, quote), 'not_covered', quote);
  // a8 base fix C1: a Nil cell is not a No (cautious: it may be a nil waiting period or a nil sub-limit).
  assert.equal(verdictFor(false, 'Day care: Nil'), 'depends');
  const maternity = (value, quote) => run({ question: 'Is maternity covered?', groups: [group('waiting_maternity', 'maternity_covered')], facts: [mk('maternity_covered', flag(value))], quotes: { maternity_covered: quote } }).ruleResult.verdict;
  assert.equal(maternity(false, 'Maternity Cover: Yes'), 'depends');
  assert.equal(maternity(false, 'Maternity Cover: No'), 'not_covered');
});

test('fix e: a day-one question that names an accident, injury, fracture or emergency gets Depends with the wait and its source, never a No', () => {
  const groups = [group('waiting_specific'), group('waiting_initial')];
  const facts = [mk('waiting_initial', days(30))];
  assert.equal(run({ question: 'Is knee replacement covered from day one?', groups, facts }).ruleResult.verdict, 'not_covered');
  for (const question of ['Is a fracture from a road accident covered from day one?', 'Is an injury covered from day one?', 'Is an emergency admission covered from day one?', 'Are accidents covered from day one?',
    'Is a bee sting covered from day one?', 'Are accidents and illnesses covered from day one?']) {
    const result = run({ question, groups, facts });
    assert.equal(result.ruleResult.verdict, 'depends', question);
    assert.match(result.text, /^Your policy has a 30-day waiting period for the first days of cover\. .*policy schedule/, question);
    assert.doesNotMatch(result.text, /\bNo\b|accident/i, question);
  }
});

test('fix f: the room value must follow the room rent label in the quote', () => {
  assert.equal(run({ ...ROOM_Q, facts: [ACTUALS()], quotes: { room_rent_text: 'Room Rent: Single AC room; ICU at Actuals' } }).ruleResult.verdict, 'depends');
  assert.equal(run({ ...ROOM_Q, facts: [ACTUALS()], quotes: { room_rent_text: 'Room rent - at actuals.' } }).ruleResult.verdict, 'covered');
  assert.equal(run({ ...ROOM_Q, facts: [ACTUALS()], quotes: { room_rent_text: 'ICU: At Actuals' } }).ruleResult.verdict, 'depends');
  assert.equal(run({ question: 'Is ICU covered?', groups: [group('icu_limit_text')], facts: [mk('icu_limit_text', textOf('Actuals'))], quotes: { icu_limit_text: 'ICU Charges: Actuals' } }).ruleResult.verdict, 'covered');
});

test('fix g: an open conflict on any input key gives no code verdict', () => {
  const withCopay = { question: ROOM_ASK, groups: [group('room_rent_text')], facts: [ACTUALS(), mk('copay_percent', { bp: 2000 })], quotes: ACTUALS_QUOTE };
  assert.equal(run({ ...withCopay, conflictKeys: ['copay_percent'] }), null);
  const withDeductible = { ...withCopay, facts: [ACTUALS(), mk('deductible', money(25000))] };
  assert.equal(run({ ...withDeductible, conflictKeys: ['deductible'] }), null);
  const maternity = { question: 'Is maternity covered?', groups: [group('waiting_maternity', 'maternity_covered')], facts: [mk('maternity_covered', flag(true)), mk('waiting_maternity', days(30)), START()] };
  assert.equal(run({ ...maternity, conflictKeys: ['policy_period'] }), null, 'policy_period');
  const withStartDate = { ...maternity, facts: [mk('maternity_covered', flag(true)), mk('waiting_maternity', days(30)), mk('start_date', { iso: '2026-01-01' })] };
  assert.ok(run(withStartDate));
  assert.equal(run({ ...withStartDate, conflictKeys: ['start_date'] }), null, 'start_date');
  assert.ok(run({ ...maternity, conflictKeys: ['sum_insured'] }));
});

test('fix h: facts of two holdings, or a member question, give depends unless every fact is from the member holding', () => {
  const fact = (holdingId, id) => ({ ...mk('room_rent_text', textOf('At Actuals'), { id }), holdingId });
  const base = { question: ROOM_ASK, groups: [group('room_rent_text')], quotes: ACTUALS_QUOTE };
  const args = (facts, memberHoldingIds) => ({ ...base, facts, topicGroups: base.groups, conflictKeys: new Set(), places: placed(facts, ACTUALS_QUOTE), today: TODAY, beyondFacts: false, ...(memberHoldingIds === undefined ? {} : { memberHoldingIds }) });
  assert.equal(factVerdict(args([fact('h1', 'a'), fact('h2', 'b')])).ruleResult.verdict, 'depends');
  assert.equal(factVerdict(args([fact('h1', 'a')])).ruleResult.verdict, 'covered');
  assert.equal(factVerdict(args([fact('h1', 'a')], new Set(['h1']))).ruleResult.verdict, 'covered');
  assert.equal(factVerdict(args([fact('h1', 'a')], new Set(['h2']))).ruleResult.verdict, 'depends');
  assert.equal(factVerdict(args([fact('h1', 'a')], new Set())).ruleResult.verdict, 'depends');
  assert.equal(factVerdict(args([fact('h1', 'a')], null)).ruleResult.verdict, 'depends');
  assert.equal(factVerdict(args([fact('h1', 'a'), fact('h2', 'b')], new Set(['h1', 'h2']))).ruleResult.verdict, 'depends');
});

test('round 2 (14a): the bool token must sit right after the label', () => {
  const maternity = quote => run({ question: 'Is maternity covered?', groups: [group('waiting_maternity', 'maternity_covered')], facts: [mk('maternity_covered', flag(false))], quotes: { maternity_covered: quote } });
  assert.equal(maternity('Maternity: Rs 50,000 limit, no waiting for newborn').ruleResult.verdict, 'depends');
  assert.equal(maternity('Maternity: Not covered').ruleResult.verdict, 'not_covered');
  // The gap after the label stops at the next separator, and "No waiting period" is not a negative reading.
  assert.equal(maternity('Maternity benefit (Section 4); Day Care: No').ruleResult.verdict, 'depends');
  assert.equal(maternity('Maternity Cover: No waiting period').ruleResult.verdict, 'depends');
  assert.equal(maternity('Maternity benefit (Section 4) Day Care: No').ruleResult.verdict, 'depends');
  assert.equal(maternity('Maternity Cover: No').ruleResult.verdict, 'not_covered');
  const dayCare = quote => run({ question: 'Is day care covered?', groups: [group('day_care_covered')], facts: [mk('day_care_covered', flag(false))], quotes: { day_care_covered: quote } });
  assert.equal(dayCare('Day Care Procedures: 140 listed, no co-pay').ruleResult.verdict, 'depends');
  assert.equal(dayCare('Day Care Procedures: No').ruleResult.verdict, 'not_covered');
  const covered = quote => run({ question: 'Is day care covered?', groups: [group('day_care_covered')], facts: [mk('day_care_covered', flag(true))], quotes: { day_care_covered: quote } }).ruleResult.verdict;
  assert.equal(covered('Day Care Procedures: 140 listed, covered'), 'depends');
  assert.equal(covered('Day Care Procedures: Covered'), 'covered');
  assert.equal(covered('Day Care Procedures: Not covered'), 'depends');
});

test('A18: a wait printed in months ends on the same calendar date as the PED wait; no printed unit keeps day math', () => {
  const groups = [group('waiting_specific')];
  const start = mk('start_date', { iso: '2027-04-01' });
  const question = 'Is cataract covered?';
  const printed = run({ question, groups, today: '2027-06-01', facts: [mk('waiting_specific', { days: 730, original: [{ amount: 24, unit: 'month' }] }), start] });
  assert.match(printed.text, /it ends on 1 Apr 2029\./);
  const legacy = run({ question, groups, today: '2027-06-01', facts: [mk('waiting_specific', days(730)), start] });
  assert.match(legacy.text, /it ends on 31 Mar 2029\./);
});

// F2b (C08): specifiedWaitVerdict turns a held specific wait and a start date into a Depends lead with the covered-from date. Pure.
const specArgs = (overrides = {}) => ({
  label: 'joint replacement', heldFact: mk('waiting_specific', { days: 730, original: [{ amount: 24, unit: 'month' }] }, { status: 'reviewed_reference', tier: 'ida_wording' }),
  startIso: '2026-12-01', startBasis: 'your policy start date', today: TODAY, ...overrides,
});

test('F2b-1: a printed 24-month wait counts on the calendar and names the covered-from date; the verdict is Depends', () => {
  const result = specifiedWaitVerdict(specArgs());
  assert.equal(result.coveredFrom, '2028-12-01');
  assert.equal(result.text, "Not yet: joint replacement is on your plan's list of named procedures with a waiting period of 24 months. Counted from your policy start date, cover for it starts on 1 Dec 2028, unless the treatment is needed because of an accident.");
  assert.equal(result.ruleResult.verdict, 'depends');
  assert.equal(result.ruleResult.ruleResultId, 'fact_verdict:spec_wait:id-waiting_specific');
  assert.deepEqual(result.ruleResult.values, [{ kind: 'duration', days: 730 }, { kind: 'date', iso: '2028-12-01' }]);
  assert.deepEqual(result.ruleResult.inputs, [{ factId: 'id-waiting_specific', status: 'reviewed_reference', tier: 'ida_wording' }]);
});

test('F2b-2: a member start basis is named in the text; a wait with no printed unit counts days and prints days', () => {
  const result = specifiedWaitVerdict(specArgs({ heldFact: mk('waiting_specific', days(730), { status: 'user_confirmed' }), startIso: '2026-03-01', startBasis: "Father's insured-since date" }));
  assert.equal(result.coveredFrom, '2028-02-29');
  assert.match(result.text, /waiting period of 730 days\. Counted from Father's insured-since date, cover for it starts on 29 Feb 2028,/);
});

test('F2b-3: no lead when the wait or the start cannot give a future date', () => {
  assert.equal(specifiedWaitVerdict(specArgs({ startIso: '2020-01-01' })), null, 'wait already ended');
  assert.equal(specifiedWaitVerdict(specArgs({ startIso: 'not-a-date' })), null);
  assert.equal(specifiedWaitVerdict(specArgs({ startIso: null })), null);
  assert.equal(specifiedWaitVerdict(specArgs({ heldFact: mk('waiting_specific', days(0)) })), null);
  assert.equal(specifiedWaitVerdict(specArgs({ heldFact: mk('waiting_specific', days(730), { status: 'conflicting' }) })), null);
  assert.equal(specifiedWaitVerdict(specArgs({ startBasis: '' })), null);
  assert.equal(specifiedWaitVerdict(specArgs({ today: null })), null);
});

// Round 3 (C08): a declared condition whose PED wait ends later than the procedure wait leads the text with the later date.
const laterWait = (overrides = {}) => ({ who: 'Father (Ramesh Verma)', label: 'Joint disorder', coveredFrom: '2029-12-01', values: [{ kind: 'duration_days', value: 1095 }], inputs: [{ factId: 'id-waiting_ped', status: 'extracted_unverified', tier: 'own_pdf' }], ...overrides });

test('L1: a later PED date leads the text, names both dates, and rides on the rule result', () => {
  const result = specifiedWaitVerdict(specArgs({ later: laterWait() }));
  assert.ok(result.text.startsWith('Not yet: cover for this likely starts on 1 Dec 2029.'));
  assert.ok(result.text.includes('1 Dec 2029') && result.text.includes('1 Dec 2028'));
  assert.equal(result.coveredFrom, '2029-12-01');
  assert.ok(result.ruleResult.values.some(value => value.kind === 'date' && value.iso === '2029-12-01'));
  assert.ok(result.ruleResult.values.some(value => value.kind === 'date' && value.iso === '2028-12-01'));
  assert.deepEqual(result.ruleResult.inputs.slice(1), laterWait().inputs);
  assert.equal(result.ruleResult.verdict, 'depends');
});

test('L2: a later item that is equal or earlier changes nothing', () => {
  const base = specifiedWaitVerdict(specArgs());
  for (const coveredFrom of ['2028-12-01', '2027-06-01']) {
    const result = specifiedWaitVerdict(specArgs({ later: laterWait({ coveredFrom }) }));
    assert.equal(result.text, base.text);
    assert.equal(result.coveredFrom, base.coveredFrom);
    assert.deepEqual(result.ruleResult.values, base.ruleResult.values);
  }
});

test('L3: a later item with an empty who changes nothing', () => {
  const base = specifiedWaitVerdict(specArgs());
  const result = specifiedWaitVerdict(specArgs({ later: laterWait({ who: '' }) }));
  assert.equal(result.text, base.text);
  assert.equal(result.coveredFrom, base.coveredFrom);
  assert.deepEqual(result.ruleResult.values, base.ruleResult.values);
});

test('wait end date uses the wait\'s own holding (#844)', () => {
  const onHolding = (holdingId, fact) => ({ ...fact, holdingId });
  const period = (holdingId, startIso, endIso) => onHolding(holdingId, mk('policy_period', { startIso, endIso }, { id: `period-${holdingId}` }));
  const maternity = facts => run({ question: 'Is maternity covered?', groups: [group('waiting_maternity', 'maternity_covered')], facts });
  const h2Wait = [onHolding('h2', mk('maternity_covered', flag(true), { id: 'm-h2' })), onHolding('h2', mk('waiting_maternity', days(270), { id: 'w-h2' }))];

  // (a) The wait is on h2: the end date counts from h2's start (1 Jul 2026), never h1's (1 Apr 2026).
  const both = maternity([...h2Wait, period('h1', '2026-04-01', '2027-03-31'), period('h2', '2026-07-01', '2027-06-30')]);
  assert.match(both.text, /28 Mar 2027/);
  assert.doesNotMatch(both.text, /27 Dec 2026/);

  // (b) The only printed start belongs to the other holding: no end date is built.
  const otherOnly = maternity([...h2Wait, period('h1', '2026-04-01', '2027-03-31')]);
  assert.doesNotMatch(otherOnly.text, /counted from the policy start/);

  // (c) The wait is on h1 and both holdings print a start: the end counts from h1's start.
  const h1Wait = [onHolding('h1', mk('maternity_covered', flag(true), { id: 'm-h1' })), onHolding('h1', mk('waiting_maternity', days(270), { id: 'w-h1' }))];
  const h1Result = maternity([...h1Wait, period('h1', '2026-04-01', '2027-03-31'), period('h2', '2026-07-01', '2027-06-30')]);
  assert.match(h1Result.text, /27 Dec 2026/);
  assert.doesNotMatch(h1Result.text, /28 Mar 2027/);

  // (d) One holding: same output as the existing single-policy row 'maternity: wait not ended'.
  const single = maternity([mk('maternity_covered', flag(true)), mk('waiting_maternity', days(730)), START()]);
  assert.ok(single.text.startsWith('Your policy schedule lists maternity as covered after a 730-day waiting period; counted from the policy start on your schedule, it ends on 1 Jan 2028. '), single.text);
});

// #844 D1, D2 and D4: the ask words come from every text of the turn, and a printed no-cap text backs a full word only.
test('#844: a full or count word in the typed message lowers a Yes, a no-cap text backs full only, and a No stays No', () => {
  const decide = (question, facts, quotes, askTexts = []) => factVerdict({ question, topicGroups: [group(facts[0].factKey)], facts, places: placed(facts, quotes), today: TODAY, askTexts });
  const maternity = value => [mk('maternity_covered', flag(value))];
  const covered = { maternity_covered: 'Maternity Cover: Yes' };
  assert.equal(decide('Is maternity covered?', maternity(true), covered).ruleResult.verdict, 'covered');
  assert.equal(decide('Is maternity covered?', maternity(true), covered, ['Kya maternity poora cover hai?']).ruleResult.verdict, 'depends');
  assert.equal(decide('Is maternity covered?', maternity(true), covered, ['Maternity do baar cover hoga?']).ruleResult.verdict, 'depends');
  assert.equal(decide('Is maternity covered in full twice?', maternity(false), { maternity_covered: 'Maternity Cover: No' }).ruleResult.verdict, 'not_covered');
  const room = [mk('room_rent_text', textOf('At Actuals'))];
  assert.equal(decide(ROOM_ASK, room, { room_rent_text: 'Room Rent: At Actuals' }).ruleResult.verdict, 'covered');
  assert.equal(decide(ROOM_ASK, room, { room_rent_text: 'Room Rent: At Actuals' }, ['Is it paid twice?']).ruleResult.verdict, 'depends');
});
