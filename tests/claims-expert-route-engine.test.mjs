import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AS_OF, REASON_CODES, SCENARIOS } from './fixtures/claims-expert/scenarios.mjs';
import { CLAIM_REASON_CODES, InsuranceRulesValidationError, routeClaim } from '../src/features/insurance-rules/index.js';

function inputOf(row) {
  const { id: _id, title: _title, expected: _expected, ...input } = row;
  return structuredClone(input);
}

function assertDeepFrozen(value, path = 'out') {
  if (value === null || typeof value !== 'object') return;
  assert.ok(Object.isFrozen(value), `${path} is frozen`);
  for (const [k, v] of Object.entries(value)) assertDeepFrozen(v, `${path}.${k}`);
}

test('CLAIM_REASON_CODES equals the key list in order', () => {
  assert.deepEqual([...CLAIM_REASON_CODES], [...REASON_CODES]);
});

for (const row of SCENARIOS) {
  test(`${row.id}: routeClaim matches the answer key`, () => {
    const out = routeClaim(inputOf(row), { asOf: AS_OF });
    assert.deepEqual(out, row.expected);
    assertDeepFrozen(out);
  });
}

test('every row: at most 5 reasons and every code is a known code', () => {
  for (const row of SCENARIOS) {
    const out = routeClaim(inputOf(row), { asOf: AS_OF });
    assert.ok(out.reasons.length <= 5, row.id);
    for (const r of out.reasons) assert.ok(CLAIM_REASON_CODES.includes(r.code), `${row.id} ${r.code}`);
  }
});

test('the input is not mutated', () => {
  const input = inputOf(SCENARIOS[1]);
  const before = structuredClone(input);
  routeClaim(input, { asOf: AS_OF });
  assert.deepEqual(input, before);
});

const base = () => inputOf(SCENARIOS[0]);
const invalidRows = [
  ['missing event', (s) => { delete s.event; }, 'event'],
  ['null event', (s) => { s.event = null; }, 'event'],
  ['unknown cover kind', (s) => { s.covers[0].kind = 'travel'; }, 'covers.0.kind'],
  ['negative bill', (s) => { s.event.billInr = -1; }, 'event.billInr'],
  ['zero bill', (s) => { s.event.billInr = 0; }, 'event.billInr'],
  ['term ref names a cover that does not exist', (s) => { s.covers[0].terms[0].ref = 'c9.t1'; }, 'covers.0.terms.0.ref'],
  ['term ref names another cover', (s) => { s.covers[0].terms[0].ref = 'c2.t1'; }, 'covers.0.terms.0.ref'],
  ['cover memberIds names an unknown member', (s) => { s.covers[1].memberIds.push('m9'); }, 'covers.1.memberIds.3'],
  ['event memberId names an unknown member', (s) => { s.event.memberId = 'm9'; }, 'event.memberId'],
  ['duplicate cover id', (s) => { s.covers[1].id = 'c1'; }, 'covers.1.id'],
  ['unknown priority', (s) => { s.household.priority = 'speed'; }, 'household.priority'],
  ['unknown cbOnClaim', (s) => { s.covers[1].cbOnClaim = 'halved'; }, 'covers.1.cbOnClaim'],
  ['copay above 100', (s) => { s.covers[0].copayPct = 120; }, 'covers.0.copayPct'],
  ['siLeft above sum insured', (s) => { s.covers[0].siLeftInr = 600000; }, 'covers.0.siLeftInr'],
  ['impossible coverStart', (s) => { s.covers[0].coverStart = '2023-02-30'; }, 'covers.0.coverStart'],
  ['missing asOf', null, 'options.asOf'],
  ['term without a topic', (s) => { delete s.covers[0].terms[0].topic; }, 'covers.0.terms.0.topic'],
  ['term with an unknown topic', (s) => { s.covers[0].terms[0].topic = 'network_list'; }, 'covers.0.terms.0.topic'],
  ['primary not a boolean', (s) => { s.covers[0].primary = 'yes'; }, 'covers.0.primary'],
  ['two primary covers', (s) => { s.covers[0].kind = 'govt'; s.covers[1].kind = 'govt'; s.covers[0].primary = true; s.covers[1].primary = true; }, 'covers'],
  ['primary on a non-govt cover', (s) => { s.covers[0].kind = 'group'; s.covers[0].primary = true; }, 'covers.0.primary'],
];
for (const [name, mutate, path] of invalidRows) {
  test(`validation: ${name}`, () => {
    const s = base();
    if (mutate) mutate(s);
    const opts = mutate ? { asOf: AS_OF } : {};
    assert.throws(() => routeClaim(s, opts), (err) => {
      assert.ok(err instanceof InsuranceRulesValidationError);
      assert.equal(err.code, 'INVALID_INSURANCE_RULES_INPUT');
      assert.equal(err.path, path);
      return true;
    });
  });
}

test('validation: scenario not an object', () => {
  assert.throws(() => routeClaim(null, { asOf: AS_OF }), InsuranceRulesValidationError);
});

// Self-adversarial perturbations (design.md section 5): route, runnerUp and askFirst as the header rules say.
const byId = (id) => inputOf(SCENARIOS.find((r) => r.id === id));
const brief = (s) => {
  const o = routeClaim(s, { asOf: AS_OF });
  return { route: o.route, runnerUp: o.runnerUp, askFirst: o.askFirst, codes: o.reasons.map((r) => r.code) };
};
const cover = (...ids) => ({ kind: ids.length > 1 ? 'cover_then_balance' : 'cover', coverIds: ids });
const cash = { kind: 'cash', coverIds: [] };
const perturbations = [
  ['P1a S9 bill = comfort', (s) => { s.event.billInr = 50000; }, 'S9', { route: cash, runnerUp: cover('c1'), askFirst: [] }],
  ['P1b S9 bill = comfort + 1', (s) => { s.event.billInr = 50001; }, 'S9', { route: cover('c1'), runnerUp: null, askFirst: [], codes: ['CASHLESS_HERE'] }],
  ['P2a S1 priority hassle', (s) => { s.household.priority = 'hassle'; }, 'S1', { route: cash, runnerUp: cover('c2'), askFirst: [] }],
  ['P2b S1 priority future', (s) => { s.household.priority = 'future'; }, 'S1', { route: cover('c1'), runnerUp: cash, askFirst: [] }],
  ['P3a S1 comfort null', (s) => { s.household.cashComfortInr = null; }, 'S1', { route: cover('c1'), runnerUp: cover('c2'), askFirst: [] }],
  ['P3b S9 comfort null', (s) => { s.household.cashComfortInr = null; }, 'S9', { route: cover('c1'), runnerUp: null, askFirst: ['CASH_COMFORT'] }],
  ['P4a S2 shortfall = CB', (s) => { s.event.billInr = 325000; }, 'S2', { route: cover('c1'), runnerUp: cover('c1', 'c2'), askFirst: [] }],
  ['P4b S2 shortfall = CB + 1', (s) => { s.event.billInr = 325001; }, 'S2', { route: cover('c1', 'c2'), runnerUp: cover('c2'), askFirst: [] }],
  ['P5a S12 no cashless cover', (s) => { s.covers[0].cashlessHere = false; }, 'S12', { route: cover('c2'), runnerUp: cover('c1', 'c2'), askFirst: [] }],
  ['P5b S12 not an emergency', (s) => { s.event.emergency = false; }, 'S12', { route: cover('c2'), runnerUp: cover('c1', 'c2'), askFirst: [] }],
];
for (const [name, mutate, id, want] of perturbations) {
  test(`perturbation ${name}`, () => {
    const s = byId(id);
    mutate(s);
    const got = brief(s);
    assert.deepEqual(got.route, want.route);
    assert.deepEqual(got.runnerUp, want.runnerUp);
    assert.deepEqual(got.askFirst, want.askFirst);
    if (want.codes) assert.deepEqual(got.codes, want.codes);
  });
}

test('perturbation: S5 reduced bonus is never cited and adds no CB value', () => {
  const s = byId('S5');
  s.covers[1].cbOnClaim = 'reduced';
  const out = routeClaim(s, { asOf: AS_OF });
  assert.deepEqual(out.route, cover('c2'));
  assert.ok(!out.reasons.some((r) => r.code === 'CB_LOSS_AVOIDED'));
  assert.ok(!('cbAtRiskInr' in out.showValues) && !('cbKeptInr' in out.showValues));
});

test('raw key rows (frozen, with id/title/expected) give the same output as stripped rows', () => {
  for (const row of SCENARIOS) assert.deepEqual(routeClaim(row, { asOf: AS_OF }), row.expected, row.id);
});

test('X1/X2 S6 money priority, comfort 0: room deduction vs CB threshold', () => {
  const at = (bill) => { const s = byId('S6'); s.household.priority = 'money'; s.household.cashComfortInr = 0; s.event.billInr = bill; return brief(s); };
  assert.deepEqual(at(74999).route, cover('c1'));
  assert.deepEqual(at(75001).route, cover('c1', 'c2'));
  assert.deepEqual(at(75001).runnerUp, cover('c2'));
});

test('X4 S7 kept bonus under money priority: group by tie-break, no CB reason', () => {
  const s = byId('S7');
  s.covers[1].cbOnClaim = 'kept';
  s.household.priority = 'money';
  const got = brief(s);
  assert.deepEqual(got.route, cover('c1'));
  assert.deepEqual(got.codes, ['GROUP_ENDS_SOON', 'PRIORITY_MONEY']);
});

test('X5 S11 copay on the balance cover that never bites is not cited', () => {
  const s = byId('S11');
  s.covers[1].copayPct = 10;
  const out = routeClaim(s, { asOf: AS_OF });
  assert.deepEqual(out.route, cover('c1', 'c2'));
  assert.ok(!out.reasons.some((r) => r.code === 'COPAY_COST'));
  assert.ok(!('copayInr' in out.showValues));
  assert.deepEqual(out.reasons.find((r) => r.code === 'BALANCE_ON_OTHER').refs, ['c2.t1']);
  assert.ok(out.reasons.some((r) => r.code === 'CB_LOSS_AVOIDED'));
});

test('X6 S11 copay on the balance cover that bites is cited with its rupees', () => {
  const s = byId('S11');
  s.covers[1].copayPct = 10;
  s.covers[1].siLeftInr = 400000;
  s.event.billInr = 900000; // c1 pays 500000, unpaid 400000; c2 on the bill pays min(810000, 400000) = 400000, no bite
  let out = routeClaim(s, { asOf: AS_OF });
  assert.ok(!out.reasons.some((r) => r.code === 'COPAY_COST'));
  s.covers[1].sumInsuredInr = 1000000;
  s.covers[1].siLeftInr = 1000000;
  s.event.billInr = 520000; // unpaid 20000; c2 on the bill pays 468000 -> balance 20000, no bite either
  out = routeClaim(s, { asOf: AS_OF });
  assert.ok(!out.reasons.some((r) => r.code === 'COPAY_COST'));
  const t = byId('S5');
  t.covers[1].copayPct = 20; // single cover route: pays 120000 of 150000, the copay bites
  out = routeClaim(t, { asOf: AS_OF });
  assert.deepEqual(out.reasons.map((r) => r.code), ['SI_EXHAUSTED', 'COPAY_COST', 'CASHLESS_HERE', 'DEFAULT_PRIORITY_MONEY']);
  assert.equal(out.showValues.copayInr, 30000);
  assert.equal(out.showValues.outOfPocketInr, 30000);
});

test('X7 six reasons are cut to five from the end of tier 4; priority stays', () => {
  const s = byId('S4');
  s.members[1].conditions = [{ name: 'heart disease', category: 'cardiac', diagnosedYear: 2020, declaredToInsurer: true }];
  const out = routeClaim(s, { asOf: AS_OF });
  assert.deepEqual(out.reasons, SCENARIOS.find((r) => r.id === 'S4').expected.reasons);
});

test('X8 never-run branches: excluded on one cover, nothing pays above comfort, day one via PED wait', () => {
  const a = byId('S10');
  a.covers[1].exclusions = [];
  let got = brief(a);
  assert.deepEqual(got.route, cash);
  assert.ok(got.codes.includes('EXCLUDED_ON_COVER'));
  const b = byId('S10');
  b.event.billInr = 150000;
  got = brief(b);
  assert.deepEqual(got.route, cash);
  assert.equal(got.runnerUp, null);
  assert.deepEqual(got.codes, ['EXCLUDED_ALL']);
  const c = byId('S3');
  c.covers[0].memberIds.push('m2');
  got = brief(c);
  assert.deepEqual(got.route, cover('c1'));
  assert.deepEqual(got.codes.slice(0, 2), ['GROUP_FIRST_DAY_ONE', 'PED_WAIT_NOT_SERVED']);
});

test('P1b/P4a/P5a: with topics each reason cites the right clause or none', () => {
  const refsOf = (s, code) => routeClaim(s, { asOf: AS_OF }).reasons.find((r) => r.code === code).refs;
  const p1b = byId('S9'); p1b.event.billInr = 50001;
  assert.deepEqual(refsOf(p1b, 'CASHLESS_HERE'), ['covers.c1.cashlessHere']); // c1.t1 is a bonus clause, not cited
  const p4a = byId('S2'); p4a.event.billInr = 325000;
  assert.deepEqual(refsOf(p4a, 'CB_LOSS_AVOIDED'), ['covers.c2.cumulativeBonusInr']); // c2 has no bonus clause; PED c2.t2 not cited
  const p5a = byId('S12'); p5a.covers[0].cashlessHere = false;
  assert.deepEqual(refsOf(p5a, 'NOT_CASHLESS_HERE'), ['covers.c2.cashlessHere']); // c2.t1 is the balance clause, not cited
  assert.deepEqual(refsOf(p5a, 'CB_LOSS_AVOIDED'), ['covers.c1.cumulativeBonusInr']); // c1.t1 is a cashless clause, not cited
});

test('primary flag, not kind, drives the override', () => {
  const a = byId('S11');
  a.covers[0].primary = false; // govt kind without the flag: no override
  let out = routeClaim(a, { asOf: AS_OF });
  assert.ok(!out.reasons.some((r) => r.code === 'GOVT_SCHEME_RULES'));
});

test('BALANCE_ON_OTHER cites a PED clause only when the PED wait applied', () => {
  const s = byId('S2');
  s.members[1].conditions = [];
  const out = routeClaim(s, { asOf: AS_OF });
  assert.deepEqual(out.reasons.find((r) => r.code === 'BALANCE_ON_OTHER').refs, ['c2.t1']);
});
