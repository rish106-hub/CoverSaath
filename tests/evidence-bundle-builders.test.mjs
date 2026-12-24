// Builder tests for src/features/evidence-bundle: one row per source tier and gap reason, plus real record and claim route outputs.
// All data is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { validateEvidenceBundle } from '../src/contracts/evidence-bundle.js';
import { bundleAskOf, buildEvidenceBundle, bundleCoverage, holdingFromRecord } from '../src/features/evidence-bundle/index.js';
import { buildPolicyRecord } from '../src/features/policy-record/build-record.js';
import { routeClaim } from '../src/features/insurance-rules/index.js';
import { AS_OF, SCENARIOS } from './fixtures/claims-expert/scenarios.mjs';

const ask = (factKeys = [], termKeys = [], intent = 'coverage_check') => bundleAskOf({ intent, factKeys, termKeys });
const fact = (overrides = {}) => ({
  factKey: 'sum_insured', scopeKey: '', status: 'extracted_unverified', value: { amountMinor: 50000000 }, alternatives: [],
  sourceIds: ['s1'], sourceTier: 'own_pdf', ...overrides,
});
const PLACES = { s1: { page: 1, quote: 'Sum Insured: 5,00,000' }, s2: { page: 4, quote: 'Second printed line' } };
const holding = (overrides = {}) => ({
  holdingId: 'h1', hasDocument: true, facts: [fact()], places: PLACES, product: null, ...overrides,
});
const term = (overrides = {}) => ({
  termKey: 'cover.maternity', trust: 'extracted_unverified', status: 'covered_after_wait', value: { kind: 'months', n: 36, unit: 'months', per: null },
  conditions: ['plan_variant=a'], exceptions: ['Surrogacy'], scopeNote: 'Second delivery only', citation: { pageNumber: 7, quote: 'Maternity after 36 months' },
  ...overrides,
});
const product = (terms, extra = {}) => ({ linked: true, truncated: false, terms, standardClauses: [], ...extra });
const build = (askValue, holdings, claimRoute) => buildEvidenceBundle({ ask: askValue, holdings, claimRoute });
const itemsOf = (bundle, slot) => bundle.slots[slot].items;
const reasonsOf = (bundle, slot) => bundle.gaps.filter(gap => gap.slot === slot).map(gap => gap.reason);

test('ask: unknown and repeated keys are dropped and fact keys add their term keys', () => {
  const asked = bundleAskOf({ intent: 'coverage_check', factKeys: ['grace_period', 'grace_period', 'nope'], termKeys: ['cover.maternity', 'x'] });
  assert.deepEqual(asked.factKeys, ['grace_period']);
  assert.deepEqual(asked.termKeys, ['cover.maternity', 'admin.grace']);
});

test('input without holdings or with a repeated holding is refused', () => {
  for (const holdings of [[], [holding(), holding()], undefined]) {
    assert.throws(() => build(ask(['sum_insured']), holdings), { code: 'EVIDENCE_BUNDLE_INPUT_INVALID' });
  }
});

test('a result that breaks the contract is refused', () => {
  assert.throws(() => build({ ...ask(['sum_insured']), intent: 'Not A Code' }, [holding()]),
    error => error.code === 'EVIDENCE_BUNDLE_INVALID' && error.errors.length === 1);
});

test('a term whose conditions or exceptions do not fit becomes a gap, never a shortened item', () => {
  const twenty = Array.from({ length: 20 }, (_, index) => `Exception ${index}`);
  for (const overrides of [{ exceptions: twenty }, { conditions: [...twenty, 'One more'] }, { exceptions: ['x'.repeat(301)] }]) {
    const bundle = build(ask([], ['cover.maternity']), [holding({ product: product([term(overrides)]) })]);
    assert.deepEqual(itemsOf(bundle, 'policy_terms'), []);
    assert.deepEqual(reasonsOf(bundle, 'policy_terms'), ['unreadable']);
  }
  const fits = build(ask([], ['cover.maternity']), [holding({ product: product([term({ exceptions: twenty, scopeNote: '' })]) })]);
  assert.deepEqual(itemsOf(fits, 'policy_terms')[0].exceptions, twenty);
});

test('each source tier gives one cited item of the matching source kind and trust', () => {
  const rows = [
    ['own_pdf', 'extracted_unverified', ['s1'], 'own_schedule', 'extracted_unverified', 1],
    ['ida_wording', 'extracted_unverified', ['s1'], 'insurer_wording', 'extracted_unverified', 1],
    ['ida_wording', 'reviewed_reference', ['s1', 's2'], 'reviewed_term', 'reviewed', 4],
    ['user_declaration', 'user_confirmed', ['s1'], 'household_record', 'user_confirmed', 1],
  ];
  for (const [sourceTier, status, sourceIds, sourceKind, trust, page] of rows) {
    const bundle = build(ask(['sum_insured']), [holding({ facts: [fact({ sourceTier, status, sourceIds })] })]);
    const [item] = itemsOf(bundle, 'schedule_facts');
    assert.deepEqual([item.id, item.sourceKind, item.trust, item.provenance.page], ['eb:schedule_facts:1', sourceKind, trust, page]);
    assert.deepEqual(item.value, { kind: 'amount', n: 50000000, unit: 'paise', per: null });
  }
});

test('one row per gap reason', () => {
  const rows = [
    ['schedule_facts', 'no_document', ask(['sum_insured']), holding({ hasDocument: false, facts: [] })],
    ['schedule_facts', 'not_printed', ask(['sum_insured']), holding({ facts: [fact({ status: 'unknown', sourceTier: null })] })],
    ['schedule_facts', 'conflicting', ask(['sum_insured']), holding({ facts: [fact({ status: 'conflicting', sourceTier: null })] })],
    ['schedule_facts', 'unreadable', ask(['sum_insured']), holding({ facts: [fact({ value: { amountMinor: -1 } })] })],
    ['schedule_facts', 'unreadable', ask(['sum_insured']), holding({ facts: [fact({ status: 'user_confirmed' })] })],
    ['schedule_facts', 'uncited', ask(['sum_insured']), holding({ places: {} })],
    ['schedule_facts', 'uncited', ask(['sum_insured']), holding({ places: { s1: { page: 1, quote: '  ' } } })],
    ['schedule_facts', 'not_on_topic', ask([]), holding({ facts: { failed: 'timeout' } })],
    ['schedule_facts', 'source_error', ask(['sum_insured']), holding({ facts: null })],
    ['schedule_facts', 'timeout', ask(['sum_insured']), holding({ facts: { failed: 'timeout' } })],
    ['schedule_facts', 'gate_refused', ask(['sum_insured']), holding({ facts: { failed: 'gate_refused' } })],
    ['policy_terms', 'no_wording', ask([], ['cover.maternity']), holding()],
    ['policy_terms', 'no_wording', ask([], ['cover.maternity']), holding({ product: { linked: false, terms: [] } })],
    ['policy_terms', 'truncated', ask([], ['cover.maternity']), holding({ product: product([], { truncated: true }) })],
    ['policy_terms', 'source_error', ask([], ['cover.maternity']), holding({ product: { failed: 'source_error' } })],
    ['policy_terms', 'not_printed', ask([], ['cover.maternity']), holding({ product: product([]) })],
    ['policy_terms', 'not_printed', ask([], ['cover.maternity']), holding({ product: product([term({ status: 'not_stated' })]) })],
    ['policy_terms', 'conflicting', ask([], ['cover.maternity']), holding({ product: product([term({ trust: 'conflicting' })]) })],
    ['policy_terms', 'unreadable', ask([], ['cover.maternity']), holding({ product: product([term({ trust: 'unknown' })]) })],
    ['policy_terms', 'unreadable', ask([], ['cover.maternity']), holding({ product: product([term({ status: 'unclear' })]) })],
    ['policy_terms', 'unreadable', ask([], ['cover.maternity']), holding({ product: product([term({ value: { kind: 'months', n: 999, unit: 'months', per: null } })]) })],
    ['policy_terms', 'unreadable', ask([], ['cover.maternity']), holding({ product: product([term({ status: null, value: { kind: 'none', n: null, unit: 'none', per: null } })]) })],
    ['policy_terms', 'uncited', ask([], ['cover.maternity']), holding({ product: product([term({ citation: { pageNumber: 7, quote: '' } })]) })],
    ['irdai_rules', 'not_on_topic', ask(['sum_insured']), holding()],
    ['insurer_process', 'not_on_topic', ask(['sum_insured']), holding()],
  ];
  for (const [slot, reason, asked, held] of rows) {
    const bundle = build(asked, [held]);
    const failed = ['source_error', 'timeout', 'gate_refused', 'truncated'].includes(reason);
    assert.deepEqual(reasonsOf(bundle, slot), [reason], `${slot} ${reason}`);
    assert.deepEqual([bundle.slots[slot].status, bundle.slots[slot].reason], [failed ? 'failed' : 'empty', reason], `${slot} ${reason}`);
  }
});

test('a failed source outranks an earlier empty gap in the slot status', () => {
  const bundle = build(ask(['sum_insured']), [holding({ facts: [] }), holding({ holdingId: 'h2', facts: { failed: 'timeout' } })]);
  assert.deepEqual([bundle.slots.schedule_facts.status, bundle.slots.schedule_facts.reason], ['failed', 'timeout']);
});

test('a corrected user value never cites the line printed for another value', () => {
  const corrected = fact({
    sourceTier: 'user_declaration', status: 'user_confirmed', value: { amountMinor: 70000000 }, sourceIds: ['d1', 's1'],
    alternatives: [{ amountMinor: 50000000 }],
  });
  for (const alternatives of [[{ amountMinor: 50000000 }], [{ amountMinor: 70000000 }, { amountMinor: 50000000 }], []]) {
    const bundle = build(ask(['sum_insured']), [holding({ facts: [{ ...corrected, alternatives }] })]);
    assert.deepEqual(itemsOf(bundle, 'schedule_facts'), []);
    assert.deepEqual(reasonsOf(bundle, 'schedule_facts'), ['uncited']);
  }
  const agreed = build(ask(['sum_insured']), [holding({ facts: [{ ...corrected, alternatives: [{ amountMinor: 70000000 }] }] })]);
  assert.equal(itemsOf(agreed, 'schedule_facts')[0].provenance.quote, PLACES.s1.quote);
});

test('a scoped fact enters only when its term key is asked', () => {
  const cataract = fact({ factKey: 'waiting_specific', scopeKey: 'cataract', value: { days: 730 } });
  const without = build(ask(['waiting_specific']), [holding({ facts: [cataract] })]);
  assert.deepEqual(itemsOf(without, 'schedule_facts'), []);
  const asked = build(ask(['waiting_specific'], ['wait.specific.cataract']), [holding({ facts: [cataract] })]);
  assert.equal(itemsOf(asked, 'schedule_facts')[0].scopeKey, 'cataract');
});

test('two holdings keep their own holding id', () => {
  const places = new Map([['s1', PLACES.s1]]);
  const bundle = build(ask(['sum_insured']), [holding(), holding({ holdingId: 'h2', places })]);
  assert.deepEqual(itemsOf(bundle, 'schedule_facts').map(item => [item.id, item.holdingId]), [['eb:schedule_facts:1', 'h1'], ['eb:schedule_facts:2', 'h2']]);
  assert.deepEqual(bundle.scope, { holdingIds: ['h1', 'h2'], memberIds: [] });
});

const deepFreeze = value => {
  if (value !== null && typeof value === 'object') Object.values(value).forEach(deepFreeze);
  return Object.freeze(value);
};
const fullHolding = () => holding({
  facts: [fact(), fact({ factKey: 'network_type', value: { value: 'wide' } })],
  product: product([term(), term({ termKey: 'admin.grace', trust: 'reviewed', status: null, value: { days: 30 } })], {
    standardClauses: [{ termKey: 'excl.18', pageNumber: 9, quote: 'Maternity expenses (Excl18)' }],
  }),
});
const fullAsk = () => ask(['sum_insured', 'network_type', 'grace_period'], ['cover.maternity']);

test('input is left unchanged and unfrozen, output is frozen, and the same input gives the same bundle', () => {
  const holdings = [fullHolding()];
  const before = structuredClone(holdings);
  const first = build(fullAsk(), holdings);
  assert.deepEqual(holdings, before);
  assert.ok(!Object.isFrozen(holdings[0].product.terms[0].value) && !Object.isFrozen(holdings[0].places.s1));
  assert.ok(Object.isFrozen(first.slots.policy_terms.items[0].value) && Object.isFrozen(first.gaps));
  const frozen = build(fullAsk(), deepFreeze(structuredClone(holdings)));
  assert.deepEqual(frozen, first);
  assert.deepEqual(build(fullAsk(), holdings), first);
  assert.deepEqual(validateEvidenceBundle(first), { ok: true, errors: [] });
});

test('product terms, regulator rules and standard clauses become cited items', () => {
  const bundle = build(fullAsk(), [fullHolding()]);
  const [maternity, grace] = itemsOf(bundle, 'policy_terms');
  assert.deepEqual([maternity.sourceKind, maternity.status, maternity.exceptions], ['term_read', 'covered_after_wait', ['Surrogacy', 'Second delivery only']]);
  assert.deepEqual([grace.sourceKind, grace.trust, grace.value.kind], ['reviewed_term', 'reviewed', 'days']);
  const regulator = itemsOf(bundle, 'irdai_rules');
  assert.deepEqual(regulator.map(item => [item.key, item.holdingId]), [
    ['grace_period_monthly', null], ['grace_period_other', null], ['cashless_decision_time', null], ['discharge_authorisation_time', null],
    ['excl.18', 'h1'],
  ]);
  assert.match(regulator[0].provenance.source, /Chapter I para 8\(a\)/);
  assert.equal(itemsOf(bundle, 'insurer_process')[0].value.text, 'wide');
});

test('a real policy record feeds the builder', () => {
  const record = buildPolicyRecord({
    holding: { id: 'h1', policyId: 'p1', documentId: 'd1' },
    memoryFacts: [{ id: 's1', factKey: 'sum_insured', scopeKey: '', tier: 'own_pdf', status: 'extracted_unverified', value: { amountMinor: 50000000 } }],
    productTerms: { fssVersionId: 'v1', catalogueVersion: 'c1', truncated: false, terms: [term()], standardClauses: [] },
  });
  const bundle = build(ask(['sum_insured'], ['cover.maternity']), [holdingFromRecord({ record, places: PLACES })]);
  assert.equal(itemsOf(bundle, 'schedule_facts').length, 1);
  assert.equal(itemsOf(bundle, 'policy_terms').length, 1);
});

const routeInput = scenario => {
  const { id: _id, title: _title, expected: _expected, ...input } = scenario;
  return structuredClone(input);
};
const claimRouteOf = (scenario, tier = 'own_pdf') => ({
  result: routeClaim(routeInput(scenario), { asOf: AS_OF }),
  wording: scenario.covers.flatMap(cover => (cover.terms ?? []).map((entry, index) => ({
    ref: entry.ref, page: index + 1, text: entry.text, tier, holdingId: cover.id,
  }))),
});
const holdingsOf = scenario => scenario.covers.map(cover => holding({ holdingId: cover.id, facts: [] }));

test('a real claim route gives cited reasons and a computed route per cover', () => {
  const [scenario] = SCENARIOS;
  const bundle = build(ask([]), holdingsOf(scenario), claimRouteOf(scenario));
  const items = itemsOf(bundle, 'insurer_process');
  const reasons = items.filter(item => item.key !== 'route');
  assert.deepEqual(reasons.map(item => item.key), ['reason.not_cashless_here', 'reason.cb_loss_avoided']);
  assert.deepEqual(reasons.map(item => item.sourceKind), ['own_schedule', 'own_schedule']);
  const [route] = items.filter(item => item.key === 'route');
  assert.deepEqual([route.holdingId, route.value.text, route.conditions, route.provenance.rule], ['c1', 'cover', ['leg 1 of 1'], 'claim_route:cover']);
  assert.deepEqual(route.provenance.computedFrom, reasons.map(item => item.id));
  assert.deepEqual(reasonsOf(bundle, 'insurer_process'), ['uncited', 'uncited']);
});

test('claim route edges: wording tier, positions after facts, cash, ask first and no cited reason', () => {
  const [scenario] = SCENARIOS;
  const real = claimRouteOf(scenario, 'ida_wording');
  const holdings = holdingsOf(scenario);
  holdings[0].facts = [fact({ factKey: 'network_type', value: { value: 'wide' } })];
  const bundle = build(ask(['network_type']), holdings, real);
  const items = itemsOf(bundle, 'insurer_process');
  assert.deepEqual(items.map(item => item.sourceKind), ['own_schedule', 'insurer_wording', 'insurer_wording', 'computed']);
  assert.deepEqual(items.at(-1).provenance.computedFrom, ['eb:insurer_process:2', 'eb:insurer_process:3']);

  const cash = { ...real, result: { ...real.result, route: { kind: 'cash', coverIds: [] } } };
  const route = itemsOf(build(ask([]), holdingsOf(scenario), cash), 'insurer_process').at(-1);
  assert.deepEqual([route.holdingId, route.conditions], [null, []]);

  const askFirst = { ...real, result: { ...real.result, route: { kind: 'ask_first', coverIds: [] } } };
  assert.ok(reasonsOf(build(ask([]), holdingsOf(scenario), askFirst), 'insurer_process').includes('not_declared'));

  const missingLeg = { ...real, result: { ...real.result, route: { kind: 'cover_then_balance', coverIds: [holdings[0].holdingId, 'not-in-scope'] } } };
  const dropped = build(ask([]), holdingsOf(scenario), missingLeg);
  assert.ok(!itemsOf(dropped, 'insurer_process').some(item => item.key === 'route'));
  assert.ok(dropped.gaps.some(gap => gap.key === 'route' && gap.reason === 'uncited'));

  const other = build(ask([]), holdingsOf(scenario), claimRouteOf(scenario, 'user_declaration'));
  assert.deepEqual(itemsOf(other, 'insurer_process'), []);
  assert.ok(other.gaps.some(gap => gap.key === 'route' && gap.reason === 'uncited'));
});

test('coverage holds counts and closed codes only', () => {
  const bundle = build(fullAsk(), [fullHolding(), holding({ holdingId: 'h2', facts: [], places: {} })]);
  const coverage = bundleCoverage(bundle);
  assert.ok(Object.isFrozen(coverage.slots));
  assert.equal(coverage.cited, coverage.items);
  assert.equal(coverage.slots.household.status, 'not_configured');
  assert.equal(coverage.gaps.no_wording, 1);
  const text = JSON.stringify(coverage);
  for (const secret of ['h1', 'h2', 'eb:', 'sum_insured', 'cover.maternity', 'Maternity', 'Sum Insured', '50000000', 'wide']) {
    assert.ok(!text.includes(secret), secret);
  }
});

test('every claim scenario builds a valid bundle and a two leg route numbers its legs', () => {
  let twoLegRoutes = 0;
  for (const scenario of SCENARIOS) {
    const claimRoute = claimRouteOf(scenario);
    const bundle = build(ask([]), holdingsOf(scenario), claimRoute);
    assert.deepEqual(validateEvidenceBundle(bundle), { ok: true, errors: [] }, scenario.id);
    const routes = itemsOf(bundle, 'insurer_process').filter(item => item.key === 'route');
    if (claimRoute.result.route.kind !== 'cover_then_balance' || routes.length === 0) continue;
    twoLegRoutes += 1;
    assert.deepEqual(routes.map(item => item.conditions), [['leg 1 of 2'], ['leg 2 of 2']], scenario.id);
    assert.deepEqual(routes.map(item => item.holdingId), claimRoute.result.route.coverIds, scenario.id);
  }
  assert.ok(twoLegRoutes > 0, 'no scenario exercised the two leg path');
});
