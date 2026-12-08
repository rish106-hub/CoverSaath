// #570 review follow-up (MINORs on #616): service-path rows for the limit class, and producer rows driven by the kinds the code returns.
// - C9 on the service path: a cap whose printed figure falls past the card's 160-character quote is downgraded to Depends, and the card keeps no `limit`.
// - R28-1b on the service path: a cap read from a per-variant page gets no Yes and no `limit`.
// - Every limit kind limit-depends.js returns (read from its source) has a row that produces it with the limit class the source pairs it with.
// Offline, stub model, synthetic wording pages only; service rows run through the real chat v1 service.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadTree } from './fixtures/chat-quality/clause-verdict-harness.mjs';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { ANSWER_CARD_LIMIT_VERDICT } from '../src/contracts/answer-card.js';
import { limitCapYes, roomRentNoLimit, voluntaryCopayNo } from '../src/features/insurance-rules/limit-depends.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tree = await loadTree(ROOT);

const FILLER = { pageNumber: 1, text: 'Section A. Definitions.\nHospital means an institution with at least ten inpatient beds.\nSection B. General conditions apply to every claim.' };
const page = (pageNumber, text) => ({ pageNumber, text });
const ROOM_Q = 'Is there a limit on room rent? How much per day?';
const multiAgent = ({ answer, picks }) => settings => ({ async generate({ prompt }) {
  if (/canonical_question/.test(String(settings.instructions))) return { output: { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] }, totalUsage: { inputTokens: 50, outputTokens: 10 } };
  const hits = (parseRenderedReference(prompt).payload.facts ?? []).filter(fact => picks.some(pick => pick.test(String(fact.value))));
  if (hits.length === 0) return { output: { status: 'unknown', headline: 'x', answer: 'The documents do not say.', member: null, evidence: [], factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
  return { output: { status: 'extracted_unverified', headline: 'Answer from the documents.', member: null, evidence: [], answer, factsUsed: hits.map(hit => hit.fact_id) }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
} });
async function ask({ q = ROOM_Q, pages, answer, picks, flagOn = true }) {
  const env = { REVIEWED_TERMS_ENABLED: 'true', CHAT_CLAUSE_VERDICT_ENABLED: 'true', ...(flagOn ? { CHAT_LIMIT_DEPENDS_ENABLED: 'true' } : {}) };
  const res = await tree.createChat({ pages, agent: multiAgent({ answer, picks }), env }).ask(q);
  return { answer: res.answer?.answer ?? '', card: res.answer?.card ?? null };
}
const CAP_ANSWER = 'Room rent is capped at 2% of the sum insured per day.';

// The cap line: a plain cap the producer reads as an unconditional Yes, once with the figure inside the first 160 characters (the card quote) and once
// with a long printed preamble that pushes the figure past it.
const SHORT_CAP = 'Room Rent, Boarding and Nursing Expenses as provided by the Hospital are payable up to 2% of the sum insured per day.';
const LONG_CAP = 'Room Rent, Boarding and Nursing Expenses as provided by the Hospital, including the charges for the bed, the attending nurse, the meals served to the patient and the routine'
  + ' hospital services listed in the bill, are payable up to 2% of the sum insured per day.';

test('C9 service row: a cap whose figure is past the card quote is downgraded to Depends with no limit key; the same cap inside the quote keeps Yes and limit', async () => {
  assert.ok(LONG_CAP.indexOf('2% of the sum insured') > 160, 'the figure sits past the 160-character quote');
  // The producer itself reads both lines as the same cap: only the card's evidence differs.
  for (const text of [SHORT_CAP, LONG_CAP]) assert.equal(limitCapYes({ topic: 'room', evidence: [{ text, page: 4, tier: 'ida_wording' }], context: [] })?.limit, 'applies');
  const inside = await ask({ pages: [FILLER, page(4, SHORT_CAP)], answer: CAP_ANSWER, picks: [/Room Rent/] });
  assert.equal(inside.card?.verdict, 'covered', inside.answer);
  assert.equal(inside.card.limit, 'applies');
  assert.match(inside.answer, /^Yes\. /);
  const past = await ask({ pages: [FILLER, page(4, LONG_CAP)], answer: CAP_ANSWER, picks: [/Room Rent/] });
  assert.equal(past.card?.verdict, 'depends', past.answer);
  // The Depends is C9's downgrade of the code cap verdict (the clause rule stays named), not a turn that never had one.
  assert.match(String(past.card.ruleResultId), /^clause_verdict:/);
  assert.equal(Object.hasOwn(past.card, 'limit'), false, JSON.stringify(past.card));
  assert.match(past.answer, /^Depends - check with your insurer\. /);
});

// R28-1b: a page that prints two variants of one title (the V4 shape in limit-cap-yes-r28) is a per-variant page.
const PLAIN_PAGES = [
  page(1, 'Section A. General conditions apply to every claim made under this policy.'),
  page(2, 'Section B. Definitions of terms used in this policy wording.'),
  page(3, 'Section C. Notices and communication under this policy wording.'),
  page(4, 'Section D. Cancellation and renewal conditions of this policy.'),
];
const VARIANT_CAP = 'Room Rent: Covered up to 2% of Sum Insured for a Hospital Room, up to a maximum of Rs 3,000 per day.';

test('variantPage service row: a cap on a per-variant page gets no Yes and no limit; the same cap on a plain page gets both', async () => {
  const variant = await ask({ pages: [...PLAIN_PAGES, page(5, `ProHealth Select (A) ProHealth Select (B)\n${VARIANT_CAP}`)], answer: CAP_ANSWER, picks: [/Room Rent/] });
  assert.doesNotMatch(variant.answer, /^\s*yes\b/i, variant.answer);
  assert.notEqual(variant.card?.verdict, 'covered');
  assert.equal(Object.hasOwn(variant.card ?? {}, 'limit'), false, JSON.stringify(variant.card));
  const plain = await ask({ pages: [...PLAIN_PAGES, page(5, VARIANT_CAP)], answer: CAP_ANSWER, picks: [/Room Rent/] });
  assert.equal(plain.card?.verdict, 'covered', plain.answer);
  assert.equal(plain.card.limit, 'applies');
});

// Producer kinds read from limit-depends.js: every returned object that carries `limit:` names its kind(s) on its `kind:` line.
const SOURCE = readFileSync(join(ROOT, 'src/features/insurance-rules/limit-depends.js'), 'utf8');
const KINDS_FROM_CODE = (() => {
  const out = {};
  for (const block of SOURCE.split('Object.freeze({').slice(1)) {
    const body = block.slice(0, block.indexOf('});'));
    const limit = /\blimit:\s*'([a-z_]+)'/.exec(body)?.[1];
    const kindLine = /\bkind:([^\n]*)/.exec(body)?.[1];
    if (!limit || !kindLine) continue;
    // Result strings only: a `topic === 'room'` test in a ternary is not a kind.
    for (const [, kind] of kindLine.matchAll(/(?<!===\s*)'([a-z_]+)'/g)) out[kind] = limit;
  }
  return out;
})();

const ROWS = {
  room_actuals: () => roomRentNoLimit({ evidence: [{ text: 'Room rent: Actuals up to Sum Insured', page: 46, tier: 'ida_wording' }], context: [] }),
  room_cap: () => limitCapYes({ topic: 'room', evidence: [{ text: SHORT_CAP, page: 4, tier: 'ida_wording' }], context: [] }),
  copay_flat: () => limitCapYes({ topic: 'copay', evidence: [{ text: 'A co-payment of 20% on each and every claim applies.', page: 4, tier: 'ida_wording' }], context: [] }),
  voluntary_copay_none: () => voluntaryCopayNo({ lines: [{ line: 'If opted voluntarily by You, You shall bear 10% co-payment on each claim.', page: 20, tier: 'ida_wording' }], ownFacts: [{ factKey: 'copay_percent', tier: 'own_pdf', value: { bp: 0 } }] }),
};

test('producer kinds read from limit-depends.js: the source returns at least the four known limit kinds', () => {
  assert.deepEqual(Object.keys(KINDS_FROM_CODE).sort(), ['copay_flat', 'room_actuals', 'room_cap', 'voluntary_copay_none']);
});

for (const [kind, limit] of Object.entries(KINDS_FROM_CODE)) {
  test(`producer ${kind}: a row produces it with limit ${limit} and the verdict that limit pairs with`, () => {
    assert.ok(Object.hasOwn(ROWS, kind), `no row for producer kind ${kind}: add one`);
    const hit = ROWS[kind]();
    assert.equal(hit?.kind, kind);
    assert.equal(hit.limit, limit);
    assert.equal(hit.verdict, ANSWER_CARD_LIMIT_VERDICT[limit]);
  });
}
