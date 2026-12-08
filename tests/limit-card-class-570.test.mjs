// #570: a limit answer ("Is there a room rent limit?", "Does a co-payment apply?") carries `card.limit` ('applies' / 'none') next to its unchanged
// verdict and lead, so a reader never takes a "no limit" No as "not covered" or a cap Yes as "covered". Code owns the field like the verdict:
// only the three limit producers set it, the guard rejects a card whose limit is not its rule's, and a Depends card never carries one.
// Offline, stub model, synthetic wording pages only; service rows run through the real chat v1 service.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadTree } from './fixtures/chat-quality/clause-verdict-harness.mjs';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { ANSWER_CARD_CONTRACT, ANSWER_CARD_LIMIT_CLASSES, ANSWER_CARD_LIMIT_VERDICT, ANSWER_CARD_VERDICTS, ANSWER_CARD_VERDICT_LEADS, validateAnswerCardShape } from '../src/contracts/answer-card.js';
import { GUARD_CHECK_IDS, guardAnswerCard, speechFromHeadline } from '../src/features/chat-answer-guard/index.js';
import { buildTurnCardDraft } from '../src/backend/services/chat-answer-card.js';
import { limitCapYes, roomRentNoLimit, voluntaryCopayNo } from '../src/features/insurance-rules/limit-depends.js';
import { clauseVerdict } from '../src/features/insurance-rules/clause-verdict.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tree = await loadTree(ROOT);

// ---- contract ----

test('limit classes are frozen and each pairs with one verdict whose lead is unchanged', () => {
  assert.ok(Object.isFrozen(ANSWER_CARD_LIMIT_CLASSES));
  assert.ok(Object.isFrozen(ANSWER_CARD_LIMIT_VERDICT));
  assert.deepEqual([...ANSWER_CARD_LIMIT_CLASSES], ['applies', 'none']);
  assert.deepEqual({ ...ANSWER_CARD_LIMIT_VERDICT }, { applies: 'covered', none: 'not_covered' });
  assert.deepEqual([...ANSWER_CARD_VERDICTS], ['covered', 'not_covered', 'partly_covered', 'depends', 'unknown']);
  assert.equal(ANSWER_CARD_VERDICT_LEADS.covered, 'Yes.');
  assert.equal(ANSWER_CARD_VERDICT_LEADS.not_covered, 'No.');
});

const shapeCard = (over = {}) => ({
  contract: ANSWER_CARD_CONTRACT, status: 'evidence_found', verdict: 'covered', ruleResultId: 'clause_verdict:abc', headline: 'Room rent is capped', explanation: '',
  conditions: [], sources: [], actions: [], followups: [], speech: null, ...over,
});

test('shape: limit is optional and valid only on the verdict it pairs with', () => {
  assert.deepEqual(validateAnswerCardShape(shapeCard()).errors, []);
  for (const limit of ANSWER_CARD_LIMIT_CLASSES) {
    for (const verdict of ANSWER_CARD_VERDICTS) {
      const { errors } = validateAnswerCardShape(shapeCard({ verdict, limit }));
      if (ANSWER_CARD_LIMIT_VERDICT[limit] === verdict) assert.deepEqual(errors, [], `${limit} + ${verdict}`);
      else assert.deepEqual(errors, ['limit'], `${limit} + ${verdict}`);
    }
  }
  for (const limit of ['no_limit', 'limit_applies', '', null, 1]) assert.deepEqual(validateAnswerCardShape(shapeCard({ limit })).errors, ['limit'], String(limit));
});

// ---- producers ----

const wording = (text, extra = {}) => ({ text, page: 4, tier: 'ida_wording', ...extra });
const Y1 = 'Room Rent, Boarding, Nursing Expenses as provided by the Hospital / Nursing Home up to 2% of the sum insured subject to maximum of Rs.5000/-per day.';
const FLAT = 'A co-payment of 20% on each and every claim applies.';
const ACTUALS = 'Room rent: Actuals up to Sum Insured';
const VOLUNTARY = 'If opted voluntarily by You, You shall bear 10% co-payment on each claim.';
const OWN_COPAY_ZERO = [{ factKey: 'copay_percent', tier: 'own_pdf', value: { bp: 0 } }];

test('producers: roomRentNoLimit -> none, limitCapYes room and co-pay -> applies, voluntaryCopayNo -> none; each pairs with its verdict', () => {
  const rows = [
    ['room_actuals', roomRentNoLimit({ evidence: [wording(ACTUALS, { page: 46 })], context: [] }), 'none'],
    ['room_cap', limitCapYes({ topic: 'room', evidence: [wording(Y1)], context: [] }), 'applies'],
    ['copay_flat', limitCapYes({ topic: 'copay', evidence: [wording(FLAT)], context: [] }), 'applies'],
    ['voluntary_copay_none', voluntaryCopayNo({ lines: [{ line: VOLUNTARY, page: 20, tier: 'ida_wording' }], ownFacts: OWN_COPAY_ZERO }), 'none'],
  ];
  for (const [kind, hit, limit] of rows) {
    assert.equal(hit?.kind, kind);
    assert.equal(hit.limit, limit, kind);
    assert.equal(ANSWER_CARD_LIMIT_VERDICT[hit.limit], hit.verdict, kind);
  }
});

test('R28-1b fail-closed: a cap Yes from a per-variant page stays null, so no limit', () => {
  assert.equal(limitCapYes({ topic: 'room', evidence: [wording(Y1, { variantPage: true })], context: [] }), null);
  assert.equal(limitCapYes({ topic: 'copay', evidence: [wording(FLAT, { variantPage: true })], context: [] }), null);
});

test('clauseVerdict (EXCL9) output never carries a limit', () => {
  const hit = clauseVerdict({ question: 'Is cosmetic surgery covered?', evidence: [{ text: 'Cosmetic or plastic surgery: Expenses for cosmetic or plastic surgery are excluded. (Code - Excl08)', page: 12, tier: 'ida_wording' }], context: [] });
  if (hit) assert.equal(Object.hasOwn(hit, 'limit'), false);
});

// ---- card builder ----

const builderInput = (rule) => ({
  status: 'evidence_found', text: 'Your wording caps room rent at 2% of the sum insured (page 4).', verdictLead: true,
  wording: [{ documentId: 'doc1', ref: 'r1', text: Y1, page: 4, tier: 'ida_wording' }], facts: [], ruleResults: [rule],
});

test('builder: card.limit is copied only from the backing rule and only when it pairs with the final verdict', () => {
  const capRule = { ruleResultId: 'clause_verdict:cap', verdict: 'covered', limit: 'applies', values: [], inputs: [] };
  const card = buildTurnCardDraft(builderInput(capRule)).card;
  assert.equal(card.verdict, 'covered');
  assert.equal(card.limit, 'applies');
  assert.match(card.answer, /^Yes\. /);
  const noLimit = buildTurnCardDraft(builderInput({ ...capRule, verdict: 'not_covered', limit: 'none' })).card;
  assert.equal(noLimit.limit, 'none');
  assert.match(noLimit.answer, /^No\. /);
  // A mismatched pair, an unknown class and a rule without a limit all leave the key off (every other card keeps its exact shape).
  for (const rule of [{ ...capRule, limit: 'none' }, { ...capRule, limit: 'no_limit' }, { ...capRule, limit: undefined }, { ...capRule, verdict: 'depends' }]) {
    assert.equal(Object.hasOwn(buildTurnCardDraft(builderInput(rule)).card, 'limit'), false, JSON.stringify(rule));
  }
});

// ---- guard ----

const guardCard = (over = {}) => {
  const card = { contract: ANSWER_CARD_CONTRACT, status: 'evidence_found', verdict: 'covered', limit: 'applies', ruleResultId: 'rr1', headline: 'Room rent is capped.', explanation: '',
    conditions: [], sources: [{ id: 's1', factIds: ['f1'], tier: 'own_pdf', status: 'reviewed_reference', page: 4, clause: null, quote: 'Room rent is capped' }],
    gaps: [], actions: [], followups: [], speech: null, answer: 'Yes. Room rent is capped.', legalReview: 'pending', ...over };
  card.speech = { lang: 'en', text: speechFromHeadline(card) };
  return card;
};
const guardEvidence = { s1: { text: 'Room rent is capped as printed.', factIds: ['f1'], values: [] } };
const run = (card, rule) => guardAnswerCard({ card, evidence: guardEvidence, ruleResults: { rr1: rule }, mode: 'text' });

test('guard C4: a card limit equal to its rule\'s releases; a different or missing rule limit fails', () => {
  const rule = { verdict: 'covered', limit: 'applies', values: [], inputs: [{ factId: 'f1', status: 'reviewed_reference' }] };
  const ok = run(guardCard(), rule);
  assert.equal(ok.released, true, JSON.stringify(ok.failedChecks));
  assert.equal(ok.card.limit, 'applies');
  for (const bad of [{ ...rule, limit: undefined }, { ...rule, limit: 'none' }]) {
    const r = run(guardCard(), bad);
    assert.equal(r.released, false);
    assert.ok(r.failedChecks.includes(GUARD_CHECK_IDS.verdict), JSON.stringify(r.failedChecks));
  }
  const noRule = guardAnswerCard({ card: guardCard(), evidence: guardEvidence, ruleResults: {}, mode: 'text' });
  assert.equal(noRule.released, false);
});

test('guard C9: a limit card downgraded to depends drops limit and gets the Depends lead', () => {
  const rule = { verdict: 'covered', limit: 'applies', values: [], inputs: [{ factId: 'f9', status: 'extracted_unverified' }] };
  const r = run(guardCard(), rule);
  assert.equal(r.released, true, JSON.stringify(r.failedChecks));
  assert.equal(r.card.verdict, 'depends');
  assert.equal(Object.hasOwn(r.card, 'limit'), false);
  assert.match(r.card.answer, /^Depends - check with your insurer\. /);
  assert.deepEqual(validateAnswerCardShape(r.card).errors, []);
});

// ---- through the real chat service ----

const FILLER = { pageNumber: 1, text: 'Section A. Definitions.\nHospital means an institution with at least ten inpatient beds.\nSection B. General conditions apply to every claim.' };
const page = (pageNumber, text) => ({ pageNumber, text });
const ROOM_Q = 'Is there a limit on room rent? How much per day?';
const COPAY_Q = 'Does a co-payment apply to our claims?';
const multiAgent = ({ answer, picks }) => settings => ({ async generate({ prompt }) {
  if (/canonical_question/.test(String(settings.instructions))) return { output: { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] }, totalUsage: { inputTokens: 50, outputTokens: 10 } };
  const hits = (parseRenderedReference(prompt).payload.facts ?? []).filter(fact => picks.some(pick => pick.test(String(fact.value))));
  if (hits.length === 0) return { output: { status: 'unknown', headline: 'x', answer: 'The documents do not say.', member: null, evidence: [], factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
  return { output: { status: 'extracted_unverified', headline: 'Answer from the documents.', member: null, evidence: [], answer, factsUsed: hits.map(hit => hit.fact_id) }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
} });
async function ask({ q, pages, answer, picks, ownFacts = [], flagOn = true }) {
  const env = { REVIEWED_TERMS_ENABLED: 'true', CHAT_CLAUSE_VERDICT_ENABLED: 'true', ...(flagOn ? { CHAT_LIMIT_DEPENDS_ENABLED: 'true' } : {}) };
  const res = await tree.createChat({ pages, ownFacts, agent: multiAgent({ answer, picks }), env }).ask(q);
  return { answer: res.answer?.answer ?? '', card: res.answer?.card ?? null };
}

const SERVICE_ROWS = [
  { id: 'room actuals', q: ROOM_Q, pages: [FILLER, page(46, 'Hospitalization Room Rent Actuals up to Sum Insured Treatment')], answer: 'Room rent is covered at actuals up to the sum insured.', picks: [/Actuals up to Sum Insured/], verdict: 'not_covered', limit: 'none', lead: /^No\. / },
  { id: 'room cap', q: ROOM_Q, pages: [FILLER, page(4, Y1)], answer: 'Room rent is capped at 2% of the sum insured up to Rs 5,000 per day.', picks: [/Room Rent/i], verdict: 'covered', limit: 'applies', lead: /^Yes\. / },
  { id: 'flat co-pay', q: COPAY_Q, pages: [FILLER, page(4, FLAT)], answer: 'Yes, a 20% co-payment applies to each and every claim.', picks: [/co-payment/i], verdict: 'covered', limit: 'applies', lead: /^Yes\. / },
  { id: 'voluntary co-pay', q: COPAY_Q, pages: [FILLER, page(20, VOLUNTARY)], answer: null, picks: [/x^/], ownFacts: [{ factKey: 'sum_insured', tier: 'own_pdf', value: { amountMinor: 100000000, currency: 'INR' } }, { factKey: 'copay_percent', tier: 'own_pdf', value: { bp: 0 } }], verdict: 'not_covered', limit: 'none', lead: /^No\. / },
];

for (const row of SERVICE_ROWS) {
  test(`service ${row.id}: verdict ${row.verdict}, limit ${row.limit}, lead unchanged`, async () => {
    const out = await ask(row);
    assert.equal(out.card?.verdict, row.verdict, out.answer);
    assert.equal(out.card.limit, row.limit, out.answer);
    assert.match(out.answer, row.lead, out.answer);
    assert.equal(out.card.answer, out.answer);
  });
}

test('service: copay entry-age Depends and the plan-scoped room line carry no limit', async () => {
  const age = await ask({ q: COPAY_Q, pages: [FILLER, page(6, 'Co-payment: a co-payment of 20% applies to each claim for Insured Persons aged 60 years and above at entry.')], answer: 'Yes, a 20% co-payment applies to each claim for insured persons aged 60 years and above.', picks: [/Co-payment/] });
  assert.equal(age.card?.verdict, 'depends', age.answer);
  assert.equal(Object.hasOwn(age.card, 'limit'), false);
  const plan = await ask({ q: ROOM_Q, pages: [FILLER, page(10, 'Room rent up to 1% of sum insured per day for Gold Plan.')], answer: 'Room rent terms apply.', picks: [/Gold Plan/] });
  assert.equal(Object.hasOwn(plan.card ?? {}, 'limit'), false, plan.answer);
});

test('service: CHAT_LIMIT_DEPENDS_ENABLED off gives no cap Yes and no limit', async () => {
  const off = await ask({ ...SERVICE_ROWS[1], flagOn: false });
  assert.notEqual(off.card?.verdict, 'covered');
  assert.equal(Object.hasOwn(off.card ?? {}, 'limit'), false);
});
