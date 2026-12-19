import test from 'node:test';
import assert from 'node:assert/strict';
import { pedWaitingFor } from '../src/features/insurance-rules/index.js';
import { addCalendarDays, addCalendarMonths, waitText } from '../src/features/insurance-rules/ped-waiting.js';
import { extractNumbers, isGrounded, toCanonicalValues } from '../src/features/chat-answer-guard/number-normaliser.js';

const TODAY = '2026-11-30';
const run = ({ days = 1095, start = '2025-04-01', insuredSince = null, declaration, today = TODAY, waitingPed, coverStart } = {}) =>
  pedWaitingFor({
    waitingPed: waitingPed === undefined ? { days, factId: 'f1', status: 'extracted_unverified' } : waitingPed,
    coverStart: coverStart === undefined ? { date: start, factId: 'f2', status: 'extracted_unverified' } : coverStart,
    insuredSince,
    declaration: declaration === undefined ? { declaredToInsurer: null, listed: true, declarationId: 'd1' } : declaration,
    today,
  });

test('Sunita: listed Diabetes Mellitus, 1095 days from 2025-04-01 is waiting until 2028-03-31', () => {
  const r = run();
  assert.equal(r.state, 'waiting');
  assert.equal(r.verdict, 'depends');
  assert.equal(r.coveredFrom, '2028-03-31');
});

test('730 days and 1460 days', () => {
  assert.equal(run({ days: 730 }).coveredFrom, '2027-04-01');
  assert.equal(run({ days: 1460 }).coveredFrom, '2029-03-31');
});

test('insured-since earlier than period start wins and spans a leap day', () => {
  const r = run({ insuredSince: { date: '2023-06-15', rowId: 'm1' } });
  assert.equal(r.coveredFrom, '2026-06-14');
  assert.equal(r.state, 'served');
  assert.equal(r.verdict, 'covered');
});

test('leap day start plus 365 days', () => {
  assert.equal(run({ days: 365, start: '2024-02-29' }).coveredFrom, '2025-02-28');
});

test('boundary: today equals coveredFrom is served, one day earlier is waiting', () => {
  assert.equal(run({ today: '2028-03-31' }).state, 'served');
  assert.equal(run({ today: '2028-03-30' }).state, 'waiting');
});

test('Asha: declared, not listed, insurer check "No" is not_declared with no date', () => {
  const r = run({ declaration: { declaredToInsurer: false, listed: false, declarationId: 'd2' } });
  assert.equal(r.state, 'not_declared');
  assert.equal(r.verdict, 'unknown');
  assert.equal(r.coveredFrom, null);
});

test('"Not sure" (null) and no answer are unknown with no date', () => {
  for (const declaration of [{ declaredToInsurer: null, listed: false, declarationId: 'd3' }, { listed: false, declarationId: 'd4' }, null]) {
    const r = run({ declaration });
    assert.equal(r.state, 'unknown');
    assert.equal(r.verdict, 'unknown');
    assert.equal(r.coveredFrom, null);
    assert.deepEqual(r.values, []);
  }
});

test('declared to insurer, not listed, computes a date like a listed condition', () => {
  const r = run({ declaration: { declaredToInsurer: true, listed: false, declarationId: 'd5' } });
  assert.equal(r.state, 'waiting');
  assert.equal(r.coveredFrom, '2028-03-31');
});

test('missing waitingPed, days or coverStart is unknown, never a 1095 default', () => {
  const cases = [
    run({ waitingPed: null }),
    run({ waitingPed: { factId: 'f1', status: 'extracted_unverified' } }),
    run({ coverStart: null }),
    run({ coverStart: { date: 'not-a-date', factId: 'f2', status: 'extracted_unverified' } }),
  ];
  for (const r of cases) {
    assert.equal(r.state, 'unknown');
    assert.equal(r.verdict, 'unknown');
    assert.equal(r.coveredFrom, null);
    assert.deepEqual(r.values, []);
  }
});

test('values and inputs shapes', () => {
  const r = run();
  assert.deepEqual(r.values, [{ kind: 'duration_days', value: 1095 }, { kind: 'date', value: '2028-03-31' }]);
  assert.deepEqual(r.inputs, [{ factId: 'f1', status: 'extracted_unverified' }, { factId: 'f2', status: 'extracted_unverified' }]);
});

test('guard grounds headline numbers (1095 days, 31 Mar 2028) from values', () => {
  const pool = toCanonicalValues(run().values);
  const numbers = extractNumbers('PED wait 1095 days, covered from 31 Mar 2028');
  assert.equal(numbers.length, 2);
  for (const n of numbers) assert.equal(isGrounded(n, pool), true, JSON.stringify(n));
});

test('guard grounds the "(3 years)" display form from duration_days 1095, but not a wrong year count', () => {
  const pool = toCanonicalValues(run().values);
  const years = extractNumbers('(3 years)');
  assert.equal(years.length, 1);
  assert.equal(isGrounded(years[0], pool), true);
  assert.equal(extractNumbers('(2 years)').some((n) => isGrounded(n, pool)), false);
});

test('same input twice gives deep-equal output', () => {
  assert.deepEqual(run(), run());
});

// RM2.4 T3: the person says a condition the schedule lists does not apply. The reading stays, the rule says "depends" and picks no side.
const disputed = (extra = {}) => ({ declaredToInsurer: null, listed: true, declarationId: 'd1', disputedListed: true, ...extra });

test('disputed listed condition while the wait runs: conflicting, depends, no covered-from date, duration only', () => {
  const r = run({ declaration: disputed() });
  assert.equal(r.state, 'conflicting');
  assert.equal(r.verdict, 'depends');
  assert.equal(r.coveredFrom, null);
  assert.deepEqual(r.values, [{ kind: 'duration_days', value: 1095 }]);
  assert.deepEqual(r.inputs, run().inputs, 'the same facts are cited');
});

test('disputed listed condition with the wait already served is the normal listed result (covered either way)', () => {
  const served = { today: '2028-03-31' };
  assert.deepEqual(run({ ...served, declaration: disputed() }), run({ ...served }));
  assert.equal(run({ ...served, declaration: disputed() }).state, 'served');
  const insured = { insuredSince: { date: '2023-06-15', rowId: 'm1' } };
  assert.deepEqual(run({ ...insured, declaration: disputed() }), run({ ...insured }));
});

test('disputed listed condition with no usable wait or no start date: conflicting with no values or dates', () => {
  for (const missing of [{ waitingPed: null }, { coverStart: null }]) {
    const r = run({ ...missing, declaration: disputed() });
    assert.equal(r.state, 'conflicting');
    assert.equal(r.verdict, 'depends');
    assert.equal(r.coveredFrom, null);
    if (missing.waitingPed === null) assert.deepEqual(r.values, []);
  }
  assert.deepEqual(run({ waitingPed: null, declaration: disputed() }).values, []);
});

test('a dispute on a condition that is not listed changes nothing, for declared true, false and not sure', () => {
  for (const declaredToInsurer of [true, false, null]) {
    const base = { declaredToInsurer, listed: false, declarationId: 'd2' };
    assert.deepEqual(run({ declaration: { ...base, disputedListed: true } }), run({ declaration: base }), String(declaredToInsurer));
  }
});

test('disputedListed false or missing is the old behaviour for every listed result', () => {
  for (const today of ['2026-11-30', '2028-03-31']) {
    const plain = { declaredToInsurer: null, listed: true, declarationId: 'd1' };
    assert.deepEqual(run({ today, declaration: { ...plain, disputedListed: false } }), run({ today, declaration: plain }));
  }
});

// #737: a wait printed in years or months is counted on the calendar. Rows A1-A15 and A17 of docs/build/evals/I736-737.md.
const CAL = (days, original) => ({ days, original, factId: 'f-ped', status: 'extracted_unverified' });
const calendarRun = ({ start, wait, today, insuredSince = null }) =>
  pedWaitingFor({
    waitingPed: wait,
    coverStart: { date: start, factId: 'f2', status: 'extracted_unverified' },
    insuredSince,
    declaration: { declaredToInsurer: true, listed: false, declarationId: 'd1' },
    today,
  });

test('A1-A3: 3 years from 2026-06-17 is 2029-06-17 when the unit is printed, day math without it', () => {
  const months = calendarRun({ start: '2026-06-17', wait: CAL(1095, [{ amount: 36, unit: 'month' }]), today: '2026-12-19' });
  assert.equal(months.state, 'waiting');
  assert.equal(months.coveredFrom, '2029-06-17');
  assert.deepEqual(months.values, [{ kind: 'duration_days', value: 1095 }, { kind: 'date', value: '2029-06-17' }]);
  assert.equal(calendarRun({ start: '2026-06-17', wait: CAL(1095, [{ amount: 3, unit: 'year' }]), today: '2026-12-19' }).coveredFrom, '2029-06-17');
  assert.equal(calendarRun({ start: '2026-06-17', wait: CAL(1095), today: '2026-12-19' }).coveredFrom, '2029-06-16');
});

test('A4-A6: fixture start 2025-04-01, legacy day math kept, day-only waits stay days', () => {
  assert.equal(calendarRun({ start: '2025-04-01', wait: CAL(1095, [{ amount: 3, unit: 'year' }]), today: '2026-11-30' }).coveredFrom, '2028-04-01');
  assert.equal(calendarRun({ start: '2025-04-01', wait: CAL(1095), today: '2026-11-30' }).coveredFrom, '2028-03-31');
  assert.equal(calendarRun({ start: '2025-04-01', wait: CAL(30, [{ amount: 30, unit: 'day' }]), today: '2025-04-10' }).coveredFrom, '2025-05-01');
});

test('A7-A9: month-end and leap-day clamp', () => {
  assert.equal(calendarRun({ start: '2025-08-31', wait: CAL(180, [{ amount: 6, unit: 'month' }]), today: '2025-09-01' }).coveredFrom, '2026-02-28');
  assert.equal(calendarRun({ start: '2027-08-31', wait: CAL(180, [{ amount: 6, unit: 'month' }]), today: '2027-09-01' }).coveredFrom, '2028-02-29');
  assert.equal(calendarRun({ start: '2028-02-29', wait: CAL(365, [{ amount: 1, unit: 'year' }]), today: '2028-03-01' }).coveredFrom, '2029-02-28');
});

test('A10-A11: mixed years, months and days add months first, then days', () => {
  assert.equal(calendarRun({ start: '2026-01-15', wait: CAL(910, [{ amount: 2, unit: 'year' }, { amount: 6, unit: 'month' }]), today: '2026-02-01' }).coveredFrom, '2028-07-15');
  assert.equal(calendarRun({ start: '2026-01-15', wait: CAL(915, [{ amount: 2, unit: 'year' }, { amount: 6, unit: 'month' }, { amount: 5, unit: 'day' }]), today: '2026-02-01' }).coveredFrom, '2028-07-20');
});

test('A12: a printed unit that disagrees with the stored days is ignored', () => {
  assert.equal(calendarRun({ start: '2026-06-17', wait: CAL(1000, [{ amount: 3, unit: 'year' }]), today: '2026-12-19' }).coveredFrom, addCalendarDays('2026-06-17', 1000));
  assert.equal(addCalendarDays('2026-06-17', 1000), '2029-03-13');
});

test('A13-A14: boundary day is served, the day before is waiting', () => {
  const wait = CAL(1095, [{ amount: 36, unit: 'month' }]);
  const served = calendarRun({ start: '2026-06-17', wait, today: '2029-06-17' });
  assert.equal(served.state, 'served');
  assert.equal(served.verdict, 'covered');
  assert.equal(calendarRun({ start: '2026-06-17', wait, today: '2029-06-16' }).state, 'waiting');
});

test('A15: continuity date wins and uses calendar years', () => {
  const r = calendarRun({ start: '2025-04-01', wait: CAL(1095, [{ amount: 3, unit: 'year' }]), today: '2026-11-30', insuredSince: { date: '2019-04-01', rowId: 'm1' } });
  assert.equal(r.coveredFrom, '2022-04-01');
  assert.equal(r.state, 'served');
});

test('A17: waitText words the printed unit, null without a consistent one', () => {
  assert.equal(waitText(CAL(1095, [{ amount: 3, unit: 'year' }])), '3 years');
  assert.equal(waitText(CAL(1095, [{ amount: 36, unit: 'month' }])), '36 months');
  assert.equal(waitText(CAL(365, [{ amount: 1, unit: 'year' }])), '1 year');
  assert.equal(waitText(CAL(910, [{ amount: 2, unit: 'year' }, { amount: 6, unit: 'month' }])), '2 years 6 months');
  assert.equal(waitText(CAL(30, [{ amount: 30, unit: 'day' }])), '30 days');
  assert.equal(waitText(CAL(1, [{ amount: 1, unit: 'day' }])), '1 day');
  assert.equal(waitText(CAL(1095)), null);
  assert.equal(waitText(CAL(1000, [{ amount: 3, unit: 'year' }])), null);
});

test('addCalendarMonths rejects bad input', () => {
  assert.equal(addCalendarMonths('2025-02-30', 1), null);
  assert.equal(addCalendarMonths('2025-01-31', 1.5), null);
  assert.equal(addCalendarMonths('2025-01-31', 1), '2025-02-28');
  assert.equal(addCalendarMonths('2025-11-15', 3), '2026-02-15');
});
