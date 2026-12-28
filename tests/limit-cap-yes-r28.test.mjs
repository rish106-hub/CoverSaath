// R28-1b: limitCapYes gives a code "Yes." on a limit question when the cited insurer line prints an unconditional cap (room rent or flat co-payment).
// Why: after R28-1 the model can no longer lead with Yes on a limit question, so a plain printed cap would otherwise get no verdict at all.
// Every conditional shape (plan, band, zone, age, optional, schedule, actuals, conflicting context) must stay without a Yes: fail closed.
// Offline, stub model, synthetic wording pages only, through the real chat v1 service for the service rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadTree } from './fixtures/chat-quality/clause-verdict-harness.mjs';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { limitCapYes } from '../src/features/insurance-rules/limit-depends.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tree = await loadTree(ROOT);

const Y1 = 'Room Rent, Boarding, Nursing Expenses as provided by the Hospital / Nursing Home up to 2% of the sum insured subject to maximum of Rs.5000/-per day.';
const Y2 = 'Room rent: up to Rs 3,000 per day.';
const Y3 = 'A co-payment of 20% on each and every claim applies.';
const N2 = 'Room rent up to 1% of sum insured per day for Gold Plan.';
const N4 = 'Co-payment of 20% on each and every claim for insured persons aged 61 years and above.';
const wording = (text, extra = {}) => ({ text, page: 4, tier: 'ida_wording', ...extra });
const cap = (topic, text, context = [], extra = {}) => limitCapYes({ topic, evidence: [wording(text, extra)], context });

test('Y1 room cap in percent and rupees is covered', () => {
  const hit = cap('room', Y1);
  assert.equal(hit?.verdict, 'covered');
  assert.equal(hit.kind, 'room_cap');
  assert.equal(hit.limit, 'applies');
  assert.equal(hit.anchor, '2% of the sum insured');
  assert.equal(hit.page, 4);
  assert.equal(hit.clause, Y1);
  assert.ok(Object.isFrozen(hit));
});

test('Y2 room cap in rupees per day is covered', () => {
  assert.equal(cap('room', Y2)?.verdict, 'covered');
});

test('Y3 flat co-payment on every claim is covered', () => {
  const hit = cap('copay', Y3);
  assert.equal(hit?.verdict, 'covered');
  assert.equal(hit.kind, 'copay_flat');
});

const NULL_ROWS = [
  ['N1 sum insured band', 'room', 'Room rent Rs 2,000 per day for Sum Insured up to Rs 2 lakh.'],
  ['N2 named plan', 'room', N2],
  ['N3 zone', 'copay', 'Co-payment of 20% on every claim for treatment in Zone B.'],
  ['N4 entry age', 'copay', N4],
  ['N5 optional', 'copay', 'Optional co-payment of 10% on every claim, if opted.'],
  ['N6 voluntary', 'copay', 'Voluntary co-payment of 20% on each and every claim.'],
  ['N7 higher category', 'room', 'Room rent up to 1% of sum insured per day, or a higher room category if the insured pays the difference.'],
  ['N8 schedule', 'room', 'Room rent up to the limit specified in the policy schedule, 1% of sum insured.'],
  ['N11 actuals', 'room', 'Room rent at actuals up to sum insured.'],
];
for (const [name, topic, text] of NULL_ROWS) {
  test(`${name} stays without a Yes`, () => assert.equal(cap(topic, text), null));
}

test('N7b a separate pro-rata sentence does not block a plain cap', () => {
  const text = 'Room rent up to 1% of sum insured per day. If the insured opts for a room higher than that specified, expenses are paid pro-rata.';
  assert.equal(cap('room', text)?.verdict, 'covered');
});

test('N9 a conflicting plan cap in the same context blocks the Yes', () => {
  const context = [{ text: 'Room rent up to Rs 5,000 per day for Platinum plan.', page: 4 }];
  assert.equal(cap('room', Y2, context), null);
});

test('N9b a different unconditional cap in context blocks the Yes', () => {
  const context = [{ text: 'Room rent up to Rs 5,000 per day.', page: 4 }];
  assert.equal(cap('room', Y2, context), null);
});

test('N9c an add-on or excluded context line does not block, the same text is ignored', () => {
  const context = [{ text: Y2, page: 4 }, { text: 'Room rent up to Rs 9,000 per day for Platinum plan.', addOn: true }, { text: 'Room rent up to Rs 9,000 per day.', excluded: true }];
  assert.equal(cap('room', Y2, context)?.verdict, 'covered');
});

test('N10 add-on, conditional, unpaged and unknown-tier evidence is not used', () => {
  assert.equal(cap('room', Y2, [], { addOn: true }), null);
  assert.equal(cap('room', Y2, [], { conditional: true }), null);
  assert.equal(cap('room', Y2, [], { page: null }), null);
  assert.equal(cap('room', Y2, [], { tier: 'user_declaration' }), null);
});

test('N12 copay entry age in another cited line blocks the Yes', () => {
  const evidence = [wording(Y3), wording(N4, { page: 6 })];
  assert.equal(limitCapYes({ topic: 'copay', evidence, context: [] }), null);
});

test('N13 a room line for the copay topic and an unknown topic give null', () => {
  assert.equal(cap('copay', Y2), null);
  assert.equal(cap('ped', Y2), null);
  assert.equal(limitCapYes(), null);
});

test('reason names whose wording and the page', () => {
  assert.equal(limitCapYes({ topic: 'room', evidence: [{ text: Y2, page: 3, tier: 'own_pdf' }], context: [] }).reason.startsWith('Your policy wording caps room rent at'), true);
  assert.match(cap('copay', Y3).reason, /^The insurer's wording applies a co-payment of .* \(page 4\)\.$/);
});

const FILLER = { pageNumber: 1, text: 'Section A. Definitions.\nHospital means an institution with at least ten inpatient beds.\nSection B. General conditions apply to every claim.' };
const ROOM_Q = 'Is there a limit on room rent? How much per day?';
const COPAY_Q = 'Does a co-payment apply to our claims?';
const agentFor = ({ answer, pick }) => settings => ({ async generate({ prompt }) {
  if (/canonical_question/.test(String(settings.instructions))) return { output: { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] }, totalUsage: { inputTokens: 50, outputTokens: 10 } };
  const hit = (parseRenderedReference(prompt).payload.facts ?? []).find(fact => pick.test(String(fact.value)));
  if (!hit) return { output: { status: 'unknown', headline: 'x', answer: 'The documents do not say.', member: null, evidence: [], factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
  return { output: { status: 'extracted_unverified', headline: 'Answer from the documents.', member: null, evidence: [], answer, factsUsed: [hit.fact_id] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
} });
async function ask({ q, line, answer, pick, flagOn = true }) {
  const env = { REVIEWED_TERMS_ENABLED: 'true', CHAT_CLAUSE_VERDICT_ENABLED: 'true', ...(flagOn ? { CHAT_LIMIT_DEPENDS_ENABLED: 'true' } : {}) };
  const res = await tree.createChat({ pages: [FILLER, { pageNumber: 4, text: line }], agent: agentFor({ answer, pick }), env }).ask(q);
  return { res, answer: res.answer?.answer ?? '', card: res.answer?.card ?? null };
}
const YES_LEAD = /^\s*yes\b/i;
const ROOM_ANSWER = 'Yes, room rent is capped at 2% of the sum insured up to Rs 5,000 per day.';

test('S1 flag on: unconditional room cap gets a code Yes with the cap in the quote', async () => {
  const out = await ask({ q: ROOM_Q, line: Y1, answer: ROOM_ANSWER, pick: /Room Rent/i });
  assert.equal(out.card?.verdict, 'covered', out.answer);
  assert.equal(out.card.limit, 'applies'); // #570: this Yes means a limit applies, not "covered"
  assert.match(out.answer, /^Yes\./, out.answer);
  assert.ok(out.answer.includes('2% of the sum insured'), out.answer);
});

test('S2 flag off: no Yes lead', async () => {
  const out = await ask({ q: ROOM_Q, line: Y1, answer: ROOM_ANSWER, pick: /Room Rent/i, flagOn: false });
  assert.doesNotMatch(out.answer, YES_LEAD, out.answer);
  assert.notEqual(out.card?.verdict, 'covered');
  assert.equal(out.card?.limit, undefined);
});

test('S3 plan-scoped room line gets no Yes lead', async () => {
  const out = await ask({ q: ROOM_Q, line: N2, answer: ROOM_ANSWER, pick: /Room Rent/i });
  assert.doesNotMatch(out.answer, YES_LEAD, out.answer);
  assert.notEqual(out.card?.verdict, 'covered');
});

test('S4 co-payment: flat line gets Yes, age-scoped line does not', async () => {
  const answer = 'Yes, a 20% co-payment applies to each and every claim.';
  const flat = await ask({ q: COPAY_Q, line: Y3, answer, pick: /Co-payment/i });
  assert.match(flat.answer, /^Yes\./, flat.answer);
  assert.equal(flat.card?.verdict, 'covered');
  const aged = await ask({ q: COPAY_Q, line: N4, answer, pick: /Co-payment/i });
  assert.doesNotMatch(aged.answer, YES_LEAD, aged.answer);
  assert.notEqual(aged.card?.verdict, 'covered');
});

// R28-1b guard rows: a per-variant table page and a schedule-deferred on-topic line both fail closed.
test('V1 evidence from a per-variant table page gets no Yes', () => {
  // R28-1b guard
  assert.equal(cap('room', Y1, [], { variantPage: true }), null);
});

test('V2 an on-topic context line that leaves the room limit to the schedule blocks the Yes', () => {
  // R28-1b guard
  const context = [{ text: 'Room rent as specified in the Policy Schedule.', page: 6 }];
  assert.equal(cap('room', Y1, context), null);
});

test('V3 an off-topic schedule line (co-payment) on a room question does not block the Yes', () => {
  // R28-1b guard
  const context = [{ text: 'Co-payment: as specified in the Policy Schedule.', page: 6 }];
  assert.equal(cap('room', Y1, context)?.verdict, 'covered');
});

const VARIANT_VERSION = 'ver_variant_1';
const variantRows = async pages => {
  const body = {
    packVersion: 'f'.repeat(64), product: { productId: 'prod_variant' }, version: { versionId: VARIANT_VERSION },
    documents: [{ documentId: 'doc_v', sha256: 'd'.repeat(64), pages: pages.map((_, i) => ({ pageNumber: i + 1, pageSha256: 'a'.repeat(64) })) }],
    chunks: pages.map((lines, i) => ({ id: `doc_v:p${i + 1}:c0`, documentId: 'doc_v', pageNumber: i + 1, text: lines.join('\n') })),
  };
  const insurerWording = createInsurerWording({
    fssHandoffs: { linkFor: async () => ({ householdId: 'hh-1', versionId: VARIANT_VERSION }) },
    referenceCache: { get: async key => (key === packCacheKey('pages', VARIANT_VERSION) ? { body, signature: signatureFor(body) } : null) },
    holdingRepository: { getHolding: async () => ({ documentId: 'd1' }), readableDocuments: async () => new Set(['d1']) },
  });
  return insurerWording.linesFor({ householdId: 'hh-1', holdingIds: ['hold-1'], question: 'Is there a limit on room rent?', mode: 'ranked', limit: 20 });
};

test('V4 a room line on a page printing two variants of one title is a variant page; a plain page is not', async () => {
  // R28-1b guard
  const out = await variantRows([
    ['Section A. General conditions apply to every claim made under this policy.'],
    ['Section B. Definitions of terms used in this policy wording.'],
    ['Section C. Notices and communication under this policy wording.'],
    ['Section D. Cancellation and renewal conditions of this policy.'],
    ['ProHealth Select (A) ProHealth Select (B)', 'Room Rent: Covered up to 2% of Sum Insured for a Hospital Room, up to a maximum of Rs 3,000 per day.'],
    ['Room Rent: Covered up to 1% of Sum Insured per day for every insured person.'],
  ]);
  const onVariantPage = out.find(item => item.page === 5 && /2% of Sum Insured/.test(item.line));
  const onPlainPage = out.find(item => item.page === 6 && /1% of Sum Insured/.test(item.line));
  assert.ok(onVariantPage, JSON.stringify(out));
  assert.ok(onPlainPage, JSON.stringify(out));
  assert.equal(onVariantPage.variantPage, true);
  assert.equal(onPlainPage.variantPage, undefined);
});

test('V5 a page with a single option label is not a variant page', async () => {
  // R28-1b guard
  const out = await variantRows([['Option 1: Room Rent Actuals up to Sum Insured.']]);
  const row = out.find(item => /Room Rent Actuals/.test(item.line));
  assert.ok(row, JSON.stringify(out));
  assert.equal(row.variantPage, undefined);
});

// KNO-350: the model's bare yes/no word is never shown, and the code verdict or reason of the turn stays as on origin/main.
const BARE_CAP_ROWS = [
  ["room cap", ROOM_Q, Y1, /Room Rent/i, "Yes. The insurer's wording caps room rent at 2% of the sum insured (page 4).\n\n\"Room Rent, Boarding, Nursing Expenses as provided by the Hospital / Nursing Home up to 2% of the sum insured subject to maximum of Rs.5000/-per day.\"\n\nSource: the insurer's general wording for your plan, not your uploaded documents."],
  ["co-payment", COPAY_Q, Y3, /Co-payment/i, "Yes. The insurer's wording applies a co-payment of 20% on each and every claim (page 4).\n\n\"A co-payment of 20% on each and every claim applies.\"\n\nSource: the insurer's general wording for your plan, not your uploaded documents."],
];
for (const [name, q, line, pick, expected] of BARE_CAP_ROWS) {
  test(`KNO-350 must not change: a bare word on an unconditional ${name} keeps the code Yes and its quote`, async () => {
    for (const answer of ['Yes', 'Haan']) {
      const out = await ask({ q, line, answer, pick });
      assert.equal(out.answer, expected, answer);
      assert.equal(out.card.verdict, 'covered', answer);
    }
  });
}
const BARE_REASON_ROWS = [
  ["age-scoped co-payment", COPAY_Q, N4, /Co-payment/i, "Yes", "depends", "Depends - check with your insurer. It depends on each member's age: the wording applies this co-payment only to insured persons aged 61 or above at entry.\n\nSee the cited line (policy wording, page 4).\n\nSource: the insurer's general wording for your plan, not your uploaded documents."],
  ["plan-scoped room line", ROOM_Q, N2, /Room rent/i, "Haan", "depends", "Depends - check with your insurer. It depends on which plan you hold: the wording gives a different rule for some plans.\n\nSee the cited line (policy wording, page 4).\n\nSource: the insurer's general wording for your plan, not your uploaded documents."],
];
for (const [name, q, line, pick, answer, verdict, expected] of BARE_REASON_ROWS) {
  test(`KNO-350: a bare "${answer}" on the ${name} keeps the code reason, then points at the line`, async () => {
    const out = await ask({ q, line, answer, pick });
    assert.equal(out.answer, expected);
    assert.equal(out.card.verdict, verdict);
  });
}
