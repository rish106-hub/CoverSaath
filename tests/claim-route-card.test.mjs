import { test } from 'node:test';
import assert from 'node:assert/strict';
import { AS_OF, SCENARIOS } from './fixtures/claims-expert/scenarios.mjs';
import { CLAIM_REASON_CODES, routeClaim } from '../src/features/insurance-rules/index.js';
import { CLAIM_ROUTE_KINDS } from '../src/features/insurance-rules/claim-route.js';
import { MISSING_KEYS } from '../src/features/insurance-rules/claim-route-inputs.js';
import {
  EXCLUSIONS_NOT_CHECKED, HOSPITAL_LINE, NEEDS_LEAD, NEEDS_QUESTIONS, REASON_SENTENCES, ROUTE_LINES, SHOW_VALUE_PHRASES,
  buildClaimRouteCard, buildNeedsAnswersCard, buildSingleCoverCard,
} from '../src/features/insurance-rules/claim-route-card.js';
import { buildTurnCardDraft } from '../src/backend/services/chat-answer-card.js';
import { containsIdentifier, guardAnswerCard } from '../src/features/chat-answer-guard/index.js';
import { ADVICE_PHRASES, OUTCOME_PROMISE_PHRASES, firstMatch } from '../src/features/chat-answer-guard/banned-phrases.js';

const inputOf = (row) => {
  const { id: _id, title: _title, expected: _expected, ...input } = structuredClone(row);
  return input;
};
const labelsOf = (row) => new Map(row.covers.map((cover, index) => [cover.id, `Policy ${String.fromCharCode(65 + index)}`]));
// Wording = the terms of every cover, as own-PDF quotes; the card keeps only the ones a shown reason cites.
const wordingOf = (row) => row.covers.flatMap((cover) => cover.terms.map((term) => ({ ref: term.ref, documentId: 'doc-x', page: 1, text: term.text, tier: 'own_pdf' })));
const cardOf = (row, wording = wordingOf(row)) => {
  const result = routeClaim(inputOf(row), { asOf: AS_OF });
  return { result, card: buildClaimRouteCard({ result, labels: labelsOf(row), wording, exclusionsRead: false }) };
};
const textOf = (card) => card.lines.map((line) => line.text).join('\n');
const releaseOf = (card, { codeRuleId = 'claim_route', status = 'evidence_found' } = {}) => {
  const draft = buildTurnCardDraft({ status, text: textOf(card), wording: card.wording, ruleResults: [card.ruleResult], ...(codeRuleId ? { codeRuleId } : {}) });
  return { draft, verdict: guardAnswerCard({ card: draft.card, evidence: draft.evidence, ruleResults: draft.ruleResults, mode: 'text' }) };
};
const row = (id) => SCENARIOS.find((r) => r.id === id);

test('a: every reason code, route kind and engine showValues key has a template', () => {
  for (const code of CLAIM_REASON_CODES) assert.equal(typeof REASON_SENTENCES[code], 'string', code);
  assert.equal(Object.keys(REASON_SENTENCES).length, CLAIM_REASON_CODES.length);
  assert.equal(CLAIM_REASON_CODES.length, 25);
  for (const kind of CLAIM_ROUTE_KINDS) assert.equal(typeof ROUTE_LINES[kind], 'string', kind);
  // The 16 keys of the engine's `show` block: four cover prefixes x (pays, sum insured left), five single keys, bonus x2, wait end.
  const emitted = [
    ...['group', 'retail', 'topUp', 'govt'].flatMap((prefix) => [`${prefix}PaysInr`, `${prefix}SiLeftInr`]),
    'balanceInr', 'outOfPocketInr', 'cashCostInr', 'roomDeductionInr', 'copayInr', 'cbAtRiskInr', 'cbKeptInr', 'waitEndsOn',
  ];
  assert.equal(emitted.length, 16);
  for (const key of emitted) assert.equal(typeof SHOW_VALUE_PHRASES[key], 'string', key);
  assert.equal(Object.keys(SHOW_VALUE_PHRASES).length, 16);
  for (const key of MISSING_KEYS) assert.equal(typeof NEEDS_QUESTIONS[key], 'string', key);
});

test('b: 12 scenario rows are present', () => {
  assert.equal(SCENARIOS.length, 12);
});

for (const scenario of SCENARIOS) {
  test(`b: ${scenario.id} card releases with codeRuleId and fails number_grounded without it`, () => {
    const { result, card } = cardOf(scenario);
    assert.equal(card.codeRuleId, 'claim_route');
    // Every shown number traces to the engine output: the rule result holds exactly the showValues.
    const expectedValues = Object.entries(result.showValues).map(([key, value]) => (key === 'waitEndsOn' ? { kind: 'date', iso: value } : { kind: 'money', amountMinor: value * 100 }));
    assert.deepEqual(card.ruleResult.values, expectedValues);
    assert.ok(card.wording.length > 0, 'cited wording present');

    const { draft, verdict } = releaseOf(card);
    assert.equal(verdict.released, true, JSON.stringify(verdict.failedChecks));
    assert.equal(draft.card.verdict, 'unknown');
    assert.equal(draft.card.ruleResultId, 'claim_route');
    assert.equal(verdict.card.verdict, 'unknown');

    const without = releaseOf(card, { codeRuleId: null });
    assert.equal(without.draft.card.ruleResultId, null);
    assert.equal(without.verdict.released, false);
    assert.ok(JSON.stringify(without.verdict.failedChecks).includes('number_grounded'), JSON.stringify(without.verdict.failedChecks));
  });
}

test('b: a code rule that decides a verdict backs the card through the existing path, not through codeRuleId', () => {
  const { card } = cardOf(row('S1'));
  const decided = { ...card.ruleResult, verdict: 'covered' };
  const { card: out } = buildTurnCardDraft({ status: 'evidence_found', text: textOf(card), wording: card.wording, ruleResults: [decided], codeRuleId: 'claim_route' });
  assert.equal(out.verdict, 'covered');
  const { card: other } = buildTurnCardDraft({ status: 'evidence_found', text: textOf(card), wording: card.wording, ruleResults: [card.ruleResult], codeRuleId: 'not_a_rule' });
  assert.equal(other.ruleResultId, null);
  const { card: notFound } = buildTurnCardDraft({ status: 'unknown', text: textOf(card), wording: card.wording, ruleResults: [card.ruleResult], codeRuleId: 'claim_route' });
  assert.equal(notFound.ruleResultId, null);
});

test('c: golden text for S1', () => {
  assert.equal(textOf(cardOf(row('S1')).card), [
    'Claim this on Policy A.',
    'Money: the group cover pays Rs 90,000; paying yourself costs Rs 90,000; bonus at stake: Rs 1,50,000.',
    'Why, for you: Policy A is not cashless at this hospital, so it pays back after you file the bills. Not claiming on Policy B keeps its no-claim bonus. Policy B also covers a family member with a declared long-term condition, so its bonus is worth keeping. This keeps the most money in your hand, as you prefer.',
    'Other option: pay this bill yourself and keep your covers unclaimed.',
    'I have not checked exclusions for this treatment.',
    "The final claim decision is your insurer's.",
  ].join('\n'));
});

test('c: golden text for S3', () => {
  assert.equal(textOf(cardOf(row('S3')).card), [
    'Before I suggest a route: could you pay this bill yourself without strain?',
    'Money: the waiting period ends on 1 February 2028.',
    'Why, for you: Policy A does not cover this family member. Policy B cannot pay yet: the pre-existing disease waiting period is not over. Paying yourself may work out better; tell me how much you can pay without strain.',
    'I have not checked exclusions for this treatment.',
    "The final claim decision is your insurer's.",
  ].join('\n'));
});

test('c: golden text for S12', () => {
  const { result, card } = cardOf(row('S12'));
  assert.equal(card.lines[0].text, 'Claim on Policy A first, then the balance on Policy B.');
  assert.equal(card.lines[1].text, 'Money: the personal policy pays Rs 3,00,000; the balance claim is Rs 1,00,000; you pay Rs 0 yourself.');
  assert.equal(result.route.kind, 'cover_then_balance');
  assert.equal(card.lines.at(-1).text, "The final claim decision is your insurer's.");
});

test('c: forced cash and exclusions-read variants', () => {
  const s10 = cardOf(row('S10'));
  assert.equal(s10.card.lines[0].text, ROUTE_LINES.cash);
  const forced = buildClaimRouteCard({
    result: { route: { kind: 'cash', coverIds: [] }, runnerUp: null, reasons: [{ code: 'EXCLUDED_ALL', refs: [] }], askFirst: [], showValues: { cashCostInr: 40000 } },
    labels: new Map(), wording: [], exclusionsRead: true,
  });
  assert.equal(forced.lines[0].text, ROUTE_LINES.cash_forced);
  assert.ok(!forced.lines.some((line) => line.id === 'exclusions_not_checked'));
});

test('d: no sentence carries a digit except the Money line', () => {
  for (const scenario of SCENARIOS) {
    const { card } = cardOf(scenario);
    for (const line of card.lines) {
      if (line.id === 'money') continue;
      assert.ok(!/\d/.test(line.text), `${scenario.id} ${line.id}: ${line.text}`);
    }
  }
  for (const text of [...Object.values(REASON_SENTENCES), ...Object.values(ROUTE_LINES), EXCLUSIONS_NOT_CHECKED]) assert.ok(!/\d/.test(text), text);
});

test('e: a needs-answers card shows at most 5 questions, in MISSING_KEYS order, with no digits', () => {
  const missing = [...MISSING_KEYS].reverse().map((key) => ({ key, coverId: key === 'cover_kind' || key.startsWith('doc_') || key === 'cashless_here' ? 'h-1' : null }));
  const labels = new Map([['h-1', 'Policy A']]);
  const { lines } = buildNeedsAnswersCard({ missing, labels });
  assert.equal(lines[0].text, NEEDS_LEAD);
  const questions = lines.slice(1);
  assert.equal(questions.length, 5);
  assert.ok(questions.every((line) => line.text.startsWith('- ')));
  assert.deepEqual(questions.map((line) => line.text), [
    '- Who is the treatment for?',
    '- What treatment is it for?',
    '- Roughly how much is the bill?',
    '- Is Policy A from your employer, your own policy, a top-up or a government scheme?',
    '- Is this hospital cashless on Policy A?',
  ]);
  assert.ok(!/\d/.test(lines.map((line) => line.text).join(' ')));
  const all = buildNeedsAnswersCard({ missing: MISSING_KEYS.map((key) => ({ key, coverId: null })), labels }).lines;
  assert.ok(all.length <= 6);
  const released = buildTurnCardDraft({ status: 'unknown', text: lines.map((line) => line.text).join('\n') });
  const guard = guardAnswerCard({ card: released.card, evidence: released.evidence, ruleResults: released.ruleResults, mode: 'text' });
  assert.equal(guard.released, true, JSON.stringify(guard.failedChecks));
  assert.equal(released.card.status, 'unknown');
});

test('f: every template string passes the advice and outcome-promise phrases and holds no identifier', () => {
  const sentences = [
    ...Object.values(ROUTE_LINES), ...Object.values(REASON_SENTENCES), ...Object.values(SHOW_VALUE_PHRASES), ...Object.values(NEEDS_QUESTIONS),
    EXCLUSIONS_NOT_CHECKED, NEEDS_LEAD,
  ].map((text) => text.replace('{A}', 'Policy A').replace('{B}', 'Policy B').replace('{X}', 'Policy A').replace('{L}', 'Policy A').replace('{V}', 'Rs 1,000'));
  for (const text of sentences) {
    assert.equal(firstMatch(ADVICE_PHRASES, text), null, text);
    assert.equal(firstMatch(OUTCOME_PROMISE_PHRASES, text), null, text);
    assert.equal(containsIdentifier(text), false, text);
  }
});

test('g: zero wording leaves out the Money line and the card still releases with status unknown', () => {
  for (const scenario of SCENARIOS) {
    const { card } = cardOf(scenario, []);
    assert.equal(card.wording.length, 0);
    assert.ok(!card.lines.some((line) => line.id === 'money'), scenario.id);
    const { draft, verdict } = releaseOf(card, { codeRuleId: 'claim_route', status: 'unknown' });
    assert.equal(draft.card.status, 'unknown', scenario.id);
    assert.equal(verdict.released, true, `${scenario.id} ${JSON.stringify(verdict.failedChecks)}`);
  }
});

test('memberIds hold every member of a shown reason ref, for the erasure trace', () => {
  assert.deepEqual(cardOf(row('S1')).card.memberIds, ['m1']);
  assert.deepEqual(cardOf(row('S2')).card.memberIds, []);
});

test('r1: doc_conflict renders its question with the cover label and no numeral', () => {
  const { lines } = buildNeedsAnswersCard({ missing: [{ key: 'doc_conflict', coverId: 'h-1' }], labels: new Map([['h-1', 'Policy A']]) });
  assert.equal(lines[1].text, '- Your documents show two different readings of a limit on Policy A (co-payment, room rent, deductible or no-claim bonus). Please check it with your insurer.');
  assert.ok(!/\d/.test(lines[1].text));
});

// #501/#503 R19: the hospital line. The port passes `hospital` only when the household's stored cashless answers hold exactly one hospital ref
// answered on every cover (claim-inputs.js chatAnswersOf); with 0 or 2+ refs it passes none, and the card has no hospital line.
test('R19 hospital line: one stored ref -> "For <hospital>." right under the route line, and the card still releases', () => {
  const result = routeClaim(inputOf(row('S1')), { asOf: AS_OF });
  const card = buildClaimRouteCard({ result, labels: labelsOf(row('S1')), wording: wordingOf(row('S1')), exclusionsRead: false, hospital: 'city care hospital' });
  assert.equal(HOSPITAL_LINE, 'For {H}.');
  assert.deepEqual(card.lines.slice(0, 2).map((line) => line.id), ['route', 'hospital']);
  assert.equal(card.lines[1].text, 'For city care hospital.');
  const { verdict } = releaseOf(card);
  assert.equal(verdict.released, true, JSON.stringify(verdict.failedChecks));
});

test('R19 hospital line: no hospital (0 or 2+ stored refs) -> no hospital line, and the card is byte-equal to today', () => {
  const result = routeClaim(inputOf(row('S1')), { asOf: AS_OF });
  const base = buildClaimRouteCard({ result, labels: labelsOf(row('S1')), wording: wordingOf(row('S1')), exclusionsRead: false });
  for (const hospital of [null, undefined, '', '   ']) {
    const card = buildClaimRouteCard({ result, labels: labelsOf(row('S1')), wording: wordingOf(row('S1')), exclusionsRead: false, hospital });
    assert.deepEqual(card, base, String(hospital));
    assert.equal(card.lines.some((line) => line.id === 'hospital'), false);
  }
});

test('single cover card: four fixed lines, no numerals, no rule result, no wording', () => {
  const card = buildSingleCoverCard({ labels: new Map([['h1', 'your personal policy']]), holdingId: 'h1' });
  assert.deepEqual(card.lines.map((line) => line.text), [
    'This is the only policy on file, so the claim goes to it.',
    'For a planned stay, ask the hospital if it is cashless with your insurer and get pre-authorisation before admission.',
    'Otherwise pay the hospital and claim reimbursement within the time limit in your policy.',
    'If you hold another cover (for example from work) that is not added here, add it to compare.',
  ]);
  assert.equal(card.ruleResult, null);
  assert.deepEqual(card.wording, []);
  assert.ok(card.lines.every((line) => !/\d/.test(line.text)));
});

// ---- unread limits (#839) ----
const unreadEntry = (unread, holdingId) => ({ ref: null, unread, holdingId });

test('unread: one line per item in fixed order after the money line, labels joined, never returned as wording', () => {
  const scenario = row('S12');
  const [first, second] = scenario.covers.map((cover) => cover.id);
  const entries = ['bonus', 'deductible', 'sub_limit', 'room', 'copay'].map((item) => unreadEntry(item, first));
  entries.push(unreadEntry('copay', second));
  const { card } = cardOf(scenario, [...wordingOf(scenario), ...entries]);
  assert.deepEqual(card.lines.slice(1, 7).map((line) => line.id), ['money', 'unread_copay', 'unread_room', 'unread_sub_limit', 'unread_deductible', 'unread_bonus']);
  assert.ok(card.lines[1].text.startsWith('Money, before the items I have not read: '));
  assert.equal(card.lines[2].text, 'I have not read the co-pay for Policy A and Policy B, so you may pay more.');
  assert.deepEqual(card.lines[2].templateIds, ['unread_copay']);
  assert.ok(card.wording.every((item) => !item.unread));
});

test('unread: with no money line the lines still follow the route and hospital lines', () => {
  const result = routeClaim(inputOf(row('S12')), { asOf: AS_OF });
  const card = buildClaimRouteCard({ result, labels: new Map(), wording: [unreadEntry('room', 'x')], hospital: 'City Care' });
  assert.deepEqual(card.lines.slice(0, 3).map((line) => line.id), ['route', 'hospital', 'unread_room']);
  assert.equal(card.lines[2].text, 'I have not read the room rent limit for any of your covers, so you may pay more.');
});

test('unread: a forced cash route shows no unread line and keeps the money line', () => {
  const card = buildClaimRouteCard({
    result: { route: { kind: 'cash', coverIds: [] }, runnerUp: null, reasons: [{ code: 'EXCLUDED_ALL', refs: ['h.t1'] }], askFirst: [], showValues: { cashCostInr: 40000 } },
    labels: new Map(), wording: [{ ref: 'h.t1', text: 'x' }, unreadEntry('copay', 'h')], exclusionsRead: true,
  });
  assert.equal(card.lines[1].text, 'Money: paying yourself costs Rs 40,000.');
  assert.ok(!card.lines.some((line) => line.id.startsWith('unread_')));
});
