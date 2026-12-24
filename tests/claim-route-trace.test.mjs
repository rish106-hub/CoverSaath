// EB-A6 evals, rows 1 and 2 (#842): every claim-route card line has a stable id and templateIds, and every computed number names the
// scenario fields it was worked out from. It exists so a shown rupee or date can be traced by code without changing any visible text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { AS_OF, SCENARIOS } from './fixtures/claims-expert/scenarios.mjs';
import { routeClaim, showInputsOf } from '../src/features/insurance-rules/claim-route.js';
import { MISSING_KEYS } from '../src/features/insurance-rules/claim-route-inputs.js';
import {
  REASON_SENTENCES, SHOW_VALUE_PHRASES, SINGLE_COVER_LINE_IDS,
  buildClaimRouteCard, buildNeedsAnswersCard, buildSingleCoverCard,
} from '../src/features/insurance-rules/claim-route-card.js';

// Both digests were computed from origin/main before this change (line texts; engine output with rule result values and inputs).
const BASE_TEXT_SHA256 = '020ab3d0ba009dd9e6ad94e92d1fd9fbc869f28a8acd0f94676065451806e3c9';
const BASE_ENGINE_SHA256 = 'bcc3843f6ac733b9eb3c20afb31e474d029be875136beb2a88931bc115fd711c';
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

const inputOf = (row) => {
  const { id: _id, title: _title, expected: _expected, ...input } = structuredClone(row);
  return input;
};
const labelsOf = (row) => new Map(row.covers.map((cover, index) => [cover.id, `Policy ${String.fromCharCode(65 + index)}`]));
const wordingOf = (row) => row.covers.flatMap((cover) => cover.terms.map((term) => ({ ref: term.ref, documentId: 'doc-x', page: 1, text: term.text, tier: 'own_pdf' })));
const build = (row, input = inputOf(row)) => {
  const result = routeClaim(input, { asOf: AS_OF });
  return { row, input, result, card: buildClaimRouteCard({ result, labels: labelsOf(row), wording: wordingOf(row), exclusionsRead: false }) };
};
const ALL = SCENARIOS.map((row) => build(row));
const questionsCard = () => buildNeedsAnswersCard({ missing: MISSING_KEYS.map((key) => ({ key, coverId: 'h-1' })), labels: new Map([['h-1', 'Policy A']]) });
const singleCard = () => buildSingleCoverCard({ labels: new Map(), holdingId: 'h-1' });
const allCards = () => [...ALL.map((item) => item.card), questionsCard(), singleCard()];
const lineOf = (card, id) => card.lines.find((line) => line.id === id);

test('1a every line of every card has a unique id and non-empty templateIds', () => {
  for (const card of allCards()) {
    const ids = card.lines.map((line) => line.id);
    assert.equal(new Set(ids).size, ids.length, ids.join());
    for (const line of card.lines) {
      assert.ok(typeof line.id === 'string' && line.id.length > 0);
      assert.ok(Array.isArray(line.templateIds) && line.templateIds.length > 0, line.id);
      assert.ok(line.templateIds.every((t) => typeof t === 'string' && t.length > 0), line.id);
    }
  }
  assert.deepEqual(singleCard().lines.map((line) => line.id), [...SINGLE_COVER_LINE_IDS]);
});

test('1b a question keeps its id whatever else is asked; a repeated key is numbered', () => {
  const labels = new Map([['h-1', 'Policy A'], ['h-2', 'Policy B']]);
  const cashless = { key: 'cashless_here', coverId: 'h-1' };
  const alone = buildNeedsAnswersCard({ missing: [cashless], labels });
  const many = buildNeedsAnswersCard({
    missing: ['member', 'treatment', 'bill', 'cashless_here'].map((key) => ({ key, coverId: 'h-1' })).concat({ key: 'cashless_here', coverId: 'h-2' }),
    labels,
  });
  assert.equal(alone.lines[1].id, 'question_cashless_here');
  assert.equal(many.lines.length, 6);
  assert.deepEqual(many.lines.slice(4).map((line) => [line.id, line.templateIds]), [
    ['question_cashless_here', ['needs.cashless_here']],
    ['question_cashless_here_2', ['needs.cashless_here']],
  ]);
});

test('1c why and money list one templateId per sentence or phrase, in order', () => {
  for (const { result, card, row } of ALL) {
    const why = lineOf(card, 'why');
    if (why) {
      assert.deepEqual(why.templateIds, result.reasons.map((r) => `reason.${r.code}`), row.id);
      let from = 0;
      for (const templateId of why.templateIds) {
        // The sentence text after the cover label placeholder must appear after the previous one.
        const tail = REASON_SENTENCES[templateId.slice('reason.'.length)].split('{X}').at(-1);
        const at = why.text.indexOf(tail, from);
        assert.ok(at >= 0, `${row.id} ${templateId}`);
        from = at + tail.length;
      }
    }
    const money = lineOf(card, 'money');
    if (money) {
      assert.deepEqual(money.templateIds, Object.keys(result.showValues).map((key) => `money.${key}`), row.id);
      const phrases = money.text.replace(/^Money: /, '').split('; ');
      assert.equal(phrases.length, money.templateIds.length, row.id);
      money.templateIds.forEach((templateId, i) => {
        assert.ok(phrases[i].startsWith(SHOW_VALUE_PHRASES[templateId.slice('money.'.length)].split('{V}')[0]), `${row.id} ${templateId}`);
      });
    }
  }
});

test('1d no id or templateId holds a cover id, a label or an amount', () => {
  const forbidden = SCENARIOS.flatMap((row) => [
    ...row.covers.map((c) => c.id),
    ...labelsOf(row).values(),
    String(row.event.billInr),
  ]).concat('h-1', 'Policy A', 'Rs ');
  for (const card of allCards()) {
    for (const value of card.lines.flatMap((line) => [line.id, ...line.templateIds])) {
      for (const word of forbidden) assert.ok(!new RegExp(`(^|[._ ])${word}($|[._ ])`).test(value), `${value} holds ${word}`);
      assert.ok(!/\d{3}/.test(value), value);
    }
  }
});

test('1e every line text equals base for the 12 scenarios, the questions card and the single-cover card', () => {
  assert.equal(sha256(allCards().flatMap((card) => card.lines.map((line) => line.text)).join('\n')), BASE_TEXT_SHA256);
});

test('2a one trace per rule result value, same order, each with inputs', () => {
  for (const { row, result, card } of ALL) {
    const keys = Object.keys(result.showValues);
    assert.equal(card.ruleResult.traces.length, card.ruleResult.values.length, row.id);
    assert.deepEqual(card.ruleResult.traces.map((t) => t.key), keys, row.id);
    for (const trace of card.ruleResult.traces) {
      assert.equal(trace.rule, `claim_route.${trace.key}`);
      assert.ok(trace.computedFrom.length > 0, `${row.id} ${trace.key}`);
      assert.equal(new Set(trace.computedFrom).size, trace.computedFrom.length);
    }
  }
});

function resolveInput(input, id) {
  const parts = id.split('.');
  if (parts[0] === 'event' && parts.length === 2) return input.event[parts[1]];
  if (parts[0] !== 'covers') return undefined;
  const cover = input.covers.find((c) => c.id === parts[1]);
  if (parts.length === 3) return cover?.[parts[2]];
  return parts[2] === 'waits' && parts.length === 5 ? cover?.waits[Number(parts[3])]?.[parts[4]] : undefined;
}

test('2b every computedFrom id resolves to a non-null scenario field', () => {
  for (const { row, input, card } of ALL) {
    for (const id of card.ruleResult.traces.flatMap((t) => t.computedFrom)) {
      assert.ok(resolveInput(input, id) != null, `${row.id} ${id}`);
    }
  }
});

// One member and one retail cover, so each input's part in a number is visible on its own.
const scenarioWith = (cover = {}, event = {}) => ({
  household: { priority: 'money', cashComfortInr: 0, groupExitWithinMonths: null },
  members: [{ id: 'm1', conditions: [] }],
  covers: [{
    id: 'c1', kind: 'retail', memberIds: ['m1'], sumInsuredInr: 500000, siLeftInr: 500000, coverStart: '2020-01-01', cashlessHere: true,
    ...cover,
  }],
  event: { memberId: 'm1', category: 'cardiac', billInr: 100000, roomRentInrPerDay: 10000, ...event },
});
const tracesOf = (scenario) => {
  const result = routeClaim(scenario, { asOf: AS_OF });
  return { show: result.showValues, inputs: showInputsOf(result) };
};

test('2c an input that took no part is not listed', () => {
  const plain = tracesOf(scenarioWith());
  assert.deepEqual(plain.inputs.retailPaysInr, ['event.billInr', 'covers.c1.siLeftInr']);
  const underCap = tracesOf(scenarioWith({ roomCapInrPerDay: 20000, proportionalDeduction: true }));
  assert.deepEqual(underCap.inputs.retailPaysInr, plain.inputs.retailPaysInr);
  const noRent = tracesOf(scenarioWith({ roomCapInrPerDay: 5000, proportionalDeduction: true }, { roomRentInrPerDay: null }));
  assert.deepEqual(noRent.inputs.retailPaysInr, plain.inputs.retailPaysInr);
});

test('2c every listed input can change the number', () => {
  const cuts = { roomCapInrPerDay: 5000, proportionalDeduction: true, copayPct: 10, deductibleInr: 1000 };
  const base = tracesOf(scenarioWith(cuts));
  assert.deepEqual(base.inputs.retailPaysInr, [
    'event.billInr', 'covers.c1.proportionalDeduction', 'covers.c1.roomCapInrPerDay', 'event.roomRentInrPerDay', 'covers.c1.copayPct', 'covers.c1.deductibleInr', 'covers.c1.siLeftInr',
  ]);
  assert.deepEqual(base.inputs.roomDeductionInr, ['event.billInr', 'covers.c1.proportionalDeduction', 'covers.c1.roomCapInrPerDay', 'event.roomRentInrPerDay']);
  assert.deepEqual(base.inputs.copayInr, ['event.billInr', 'covers.c1.proportionalDeduction', 'covers.c1.roomCapInrPerDay', 'event.roomRentInrPerDay', 'covers.c1.copayPct']);
  const changed = [
    scenarioWith(cuts, { billInr: 200000 }),
    scenarioWith({ ...cuts, proportionalDeduction: false }),
    scenarioWith({ ...cuts, roomCapInrPerDay: 6000 }),
    scenarioWith(cuts, { roomRentInrPerDay: 8000 }),
    scenarioWith({ ...cuts, copayPct: 20 }),
    scenarioWith({ ...cuts, deductibleInr: 2000 }),
    scenarioWith({ ...cuts, siLeftInr: 30000 }),
  ];
  for (const scenario of changed) assert.notEqual(tracesOf(scenario).show.retailPaysInr, base.show.retailPaysInr);
});

test('2c a waiting period end date traces to the cover start and the wait that applied', () => {
  const waits = [{ category: 'cancer', months: 1 }, { category: 'cardiac', months: 48 }];
  assert.deepEqual(tracesOf(scenarioWith({ coverStart: '2026-01-01', waits })).inputs.waitEndsOn, ['covers.c1.coverStart', 'covers.c1.waits.1.months']);
  const declared = scenarioWith({ coverStart: '2026-01-01', pedWaitMonths: 36 });
  declared.members[0].conditions = [{ category: 'cardiac', declaredToInsurer: true }];
  assert.deepEqual(tracesOf(declared).inputs.waitEndsOn, ['covers.c1.coverStart', 'covers.c1.pedWaitMonths']);
});

test('2d engine output, rule result values and inputs equal base', () => {
  const engine = ALL.map(({ result, card }) => [result, card.ruleResult.values, card.ruleResult.inputs]);
  assert.equal(sha256(JSON.stringify(engine)), BASE_ENGINE_SHA256);
});

test('2e a result the engine did not produce gets no traces', () => {
  const { row, result } = ALL[0];
  const card = buildClaimRouteCard({ result: structuredClone(result), labels: labelsOf(row), wording: wordingOf(row) });
  assert.ok(card.ruleResult.values.length > 0);
  assert.deepEqual(card.ruleResult.traces, []);
});

test('2c: a room cut names its on/off field, and a bonus names the field that says a claim loses it', () => {
  let rooms = 0;
  let bonuses = 0;
  for (const scenario of SCENARIOS) {
    const { id: _id, title: _title, expected: _expected, ...input } = structuredClone(scenario);
    const refs = showInputsOf(routeClaim(input, { asOf: AS_OF }));
    if (refs.roomDeductionInr) { rooms += 1; assert.ok(refs.roomDeductionInr.some((ref) => ref.endsWith('.proportionalDeduction')), scenario.id); }
    for (const list of [refs.cbKeptInr, refs.cbAtRiskInr].filter(Boolean)) {
      bonuses += 1;
      const covers = (field) => list.filter((ref) => ref.endsWith(field)).length;
      assert.ok(covers('.cbOnClaim') > 0 && covers('.cbOnClaim') === covers('.cumulativeBonusInr'), scenario.id);
    }
  }
  assert.ok(rooms > 0 && bonuses > 0);
});
