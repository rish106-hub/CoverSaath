// I513-Q07 co-payment limit-depends rules through the real chat v1 service and direct unit checks (synthetic pages, offline stub model).
// Why: zonal / out-of-zone co-payment clauses and zone-change-only co-payment waivers must produce a code Depends lead (never a bare reply that overclaims "no"
// or a false not-found), while negated zone waivers, flat co-payments, moratorium boilerplate, voluntary-only lines and room-rent asks must stay unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadTree } from './fixtures/chat-quality/clause-verdict-harness.mjs';
import { limitDependsReason, roomRentNoLimit } from '../src/features/insurance-rules/limit-depends.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tree = await loadTree(ROOT);

const FILLER = { pageNumber: 1, text: 'Section A. Definitions.\nHospital means an institution with at least ten inpatient beds.\nSection B. General conditions apply to every claim.' };
const page = (n, text) => ({ pageNumber: n, text });
const COPAY = 'Does a co-payment apply to our claims?';
const ROOM = 'Is there a limit on room rent? How much per day?';

const serviceRows = [
  // Fire: zone-change-only co-pay waiver cited by model (E13-q07 shape, prevents overclaim)
  {
    id: 'C1-zone-change-waiver',
    expect: 'fire',
    kind: 'zone_only',
    q: COPAY,
    pages: [FILLER, page(37, 'i. No co-payment shall apply due to change in zone and insured person can avail treatment in any of the zones.')],
    answer: 'The plan wording states that no co-payment applies due to a change in zone.',
    pick: /due to change in zone/,
  },
  // Fire: out-of-zone co-payment on model unknown (E18-q07 shape, Q7-U)
  {
    id: 'C2-out-of-zone-unknown',
    expect: 'fire',
    kind: 'tier',
    q: COPAY,
    pages: [FILLER, page(10, 'If You choose to take treatment out of Zone then the co-pay percentages will apply in conjunction.')],
    answer: null,
    pick: /x^/,
  },
  // Fire: Zonal Co-payment on model unknown
  {
    id: 'C3-zonal-copay-unknown',
    expect: 'fire',
    kind: 'tier',
    q: COPAY,
    pages: [FILLER, page(14, 'Any Mandatory or Zonal Co-payment shall be applicable on the admissible claim amount.')],
    answer: null,
    pick: /x^/,
  },
  // Must NOT fire: flat co-payment (model already says Yes)
  {
    id: 'K1-flat-copay',
    expect: 'keep',
    q: COPAY,
    pages: [FILLER, page(16, 'A flat 10% co-payment applies to each and every claim under this policy.')],
    answer: 'Yes, a 10% co-payment applies to each claim.',
    pick: /10% co-payment/,
  },
  // Must NOT fire: negated zone-based co-payment
  {
    id: 'K2-no-zone-based',
    expect: 'keep',
    q: COPAY,
    pages: [FILLER, page(56, 'There shall be no zone-based Co-Payment applicable.')],
    answer: null,
    pick: /x^/,
  },
  // Must NOT fire: treatment without any co-pay
  {
    id: 'K3-without-copay',
    expect: 'keep',
    q: COPAY,
    pages: [FILLER, page(12, 'Insured can avail treatment outside the zone without any co-pay.')],
    answer: null,
    pick: /x^/,
  },
  // Must NOT fire: moratorium boilerplate ("subject to all limits, sub limits, co-payments ... as per the policy contract")
  {
    id: 'K4-moratorium-boilerplate',
    expect: 'keep',
    q: COPAY,
    pages: [FILLER, page(29, 'After five continuous years, the policies would however be subject to all limits, sub limits, co-payments, deductibles as per the policy contract.')],
    answer: null,
    pick: /x^/,
  },
  // Must NOT fire: voluntary-only co-payment with no schedule deferral
  {
    id: 'K5-voluntary-only',
    expect: 'keep',
    q: COPAY,
    pages: [FILLER, page(39, 'If opted voluntarily, You shall bear 10% co-payment on each claim.')],
    answer: null,
    pick: /x^/,
  },
  // Must NOT fire: room-rent ask on an out-of-zone sentence
  {
    id: 'K6-room-ask-out-of-zone',
    expect: 'keep',
    q: ROOM,
    pages: [FILLER, page(10, 'Room rent charges for treatment outside the zone are covered up to Rs. 5,000 per day.')],
    answer: 'Room rent is capped at Rs. 5,000 per day.',
    pick: /Room rent charges/,
  },
  // Must NOT fire: flag off
  {
    id: 'K7-flag-off',
    expect: 'keep',
    flagOff: true,
    q: COPAY,
    pages: [FILLER, page(37, 'i. No co-payment shall apply due to change in zone and insured person can avail treatment in any of the zones.')],
    answer: 'The plan wording states that no co-payment applies due to a change in zone.',
    pick: /due to change in zone/,
  },
];

const lead = answer => (/^\s*(yes|no|depends)\b/i.exec(String(answer ?? '')) ?? [])[1]?.toLowerCase() ?? null;
async function ask(row, flagOn) {
  const agent = tree.stubAgent({ answer: () => (row.answer ? { answer: row.answer, pick: row.pick } : null), log: [] });
  const env = { REVIEWED_TERMS_ENABLED: 'true', CHAT_CLAUSE_VERDICT_ENABLED: 'true', ...(flagOn ? { CHAT_LIMIT_DEPENDS_ENABLED: 'true' } : {}) };
  const res = await tree.createChat({ pages: row.pages, agent, env }).ask(row.q);
  return { res, answer: res.answer?.answer ?? '', card: res.answer?.card ?? null };
}

for (const row of serviceRows) {
  test(`I513-Q07 service ${row.id}: ${row.expect === 'fire' ? 'Depends lead' : 'reply unchanged'}`, async () => {
    const base = await ask(row, false);
    const on = await ask(row, !row.flagOff);
    const newYesNo = ['yes', 'no'].includes(lead(on.answer)) && lead(on.answer) !== lead(base.answer);
    assert.equal(newYesNo, false, 'code never adds a Yes or No lead');
    if (row.expect === 'fire') {
      assert.notEqual(lead(base.answer), 'depends');
      assert.equal(lead(on.answer), 'depends');
      assert.equal(on.card?.verdict, 'depends');
    } else {
      assert.equal(on.answer, base.answer);
      assert.equal(on.card?.verdict ?? null, base.card?.verdict ?? null);
    }
  });
}

test('I513-Q07 direct limitDependsReason: copay zonal and zone-change-only boundaries', () => {
  assert.equal(limitDependsReason(['i. No co-payment shall apply due to change in zone.'], { topic: 'copay' })?.kind, 'zone_only');
  assert.equal(limitDependsReason(['Any Mandatory or Zonal Co-payment shall be applicable.'], { topic: 'copay' })?.kind, 'tier');
  assert.equal(limitDependsReason(['Aforesaid Co-payments for claims occurring outside of the Zone will apply.'], { topic: 'copay' })?.kind, 'tier');
  const roomCat = limitDependsReason(['If you choose a room outside your plan’s category, the Copayment (as per Annexure V) will apply on the entire claim.'], { topic: 'copay' });
  assert.equal(roomCat?.kind, 'room_category');
  assert.ok(roomCat?.reason.includes('Annexure V'));
  const annex = limitDependsReason(['Annexure V – Co-payments for Room Category:'], { topic: 'copay' });
  assert.equal(annex?.kind, 'room_category');
  assert.ok(annex?.reason.includes('Annexure V'));
  // Negated / waived / non-copay must stay null
  assert.equal(limitDependsReason(['Zonal co-payment is waived for emergency hospitalisation.'], { topic: 'copay' }), null);
  assert.equal(limitDependsReason(['No co-payment applies to treatment taken outside the zone.'], { topic: 'copay' }), null);
  assert.equal(limitDependsReason(['Note: Co-payment will NOT apply to Annual Health Check-up.'], { topic: 'copay' }), null);
  assert.equal(limitDependsReason(['Room rent outside the zone is covered up to Rs. 5,000 per day.'], { topic: 'room' }), null);
  assert.equal(limitDependsReason(['No co-payment shall apply due to change in zone.'], { topic: 'room' }), null);
  assert.equal(limitDependsReason(['Annexure V – Co-payments for Room Category:'], { topic: 'room' }), null);
});

test('I513-Q04 service: Room Rent Actuals up to Sum Insured gives No. lead; caps/plans/ICU/add-ons stay unchanged', async () => {
  const actuals = await ask({
    q: ROOM,
    pages: [FILLER, page(46, 'Hospitalization Room Rent Actuals up to Sum Insured Treatment')],
    answer: 'The plan wording covers hospitalization room rent for actual expenses up to the sum insured.',
    pick: /Actuals up to Sum Insured/,
  }, true);
  assert.equal(lead(actuals.answer), 'no');
  assert.equal(actuals.card?.verdict, 'not_covered');
  assert.equal(actuals.card.limit, 'none'); // #570: no per-day limit, not "not covered"
  assert.ok(/actuals/i.test(actuals.answer));
  assert.ok(actuals.answer.includes('page 46'));

  // Flag off (CHAT_CLAUSE_VERDICT_ENABLED off) must stay unchanged (no lead added)
  const agentOff = tree.stubAgent({ answer: () => ({ answer: 'The plan wording covers hospitalization room rent for actual expenses up to the sum insured.', pick: /Actuals up to Sum Insured/ }), log: [] });
  const actualsOffRes = await tree.createChat({
    pages: [FILLER, page(46, 'Hospitalization Room Rent Actuals up to Sum Insured Treatment')],
    agent: agentOff,
    env: { REVIEWED_TERMS_ENABLED: 'true', CHAT_LIMIT_DEPENDS_ENABLED: 'true' },
  }).ask(ROOM);
  assert.notEqual(lead(actualsOffRes.answer?.answer ?? ''), 'no');

  // Must-stay rows: per-plan, ICU cap, % cap, Single Private Room, optional cover
  const mustStayLines = [
    { id: 'plan-table', text: 'Room Rent for Gold Plan is Actuals up to Sum Insured.', pick: /Gold Plan/ },
    { id: 'icu-cap', text: 'Room Rent Actuals up to Sum Insured; ICU capped at 2% of Sum Insured.', pick: /ICU capped/ },
    { id: 'single-private', text: 'Room Rent covered up to Single Private Room Actuals up to Sum Insured.', pick: /Single Private/ },
    { id: 'option-line', text: 'Option 1: Room Rent Actuals up to Sum Insured.', pick: /Option 1/ },
  ];
  for (const row of mustStayLines) {
    const off = await ask({ q: ROOM, pages: [FILLER, page(10, row.text)], answer: 'Room rent terms apply.', pick: row.pick }, false);
    const on = await ask({ q: ROOM, pages: [FILLER, page(10, row.text)], answer: 'Room rent terms apply.', pick: row.pick }, true);
    assert.notEqual(lead(on.answer), 'no', `${row.id} must not get a No. lead`);
    assert.notEqual(lead(on.answer), 'yes', `${row.id} must not get a Yes. lead`);
    assert.equal(on.card?.verdict === 'not_covered', false, `${row.id} must not be not_covered`);
    if (row.id !== 'plan-table') assert.equal(on.answer, off.answer, `${row.id} must stay unchanged`);
  }
  // R28-1b: an unconditional room cap gets the code Yes. lead; #570 marks it with card.limit 'applies'.
  const percentCap = await ask({ q: ROOM, pages: [FILLER, page(10, 'Room Rent covered up to 1% of Sum Insured per day.')], answer: 'Room rent terms apply.', pick: /1% of Sum Insured/ }, true);
  assert.equal(lead(percentCap.answer), 'yes', percentCap.answer);
  assert.equal(percentCap.card?.verdict, 'covered');
  assert.equal(percentCap.card.limit, 'applies');
});

test('I513-Q04 direct roomRentNoLimit: addOn/conditional/context cap all fail closed to null', () => {
  const baseEv = [{ text: 'Room rent: Actuals up to Sum Insured', page: 46, tier: 'ida_wording' }];
  assert.equal(roomRentNoLimit({ evidence: baseEv, context: [] })?.verdict, 'not_covered');
  // Definition context line is quiet: still gives No.
  assert.equal(roomRentNoLimit({ evidence: baseEv, context: [{ text: 'Room Rent means the amount charged by a Hospital towards Room and Boarding' }] })?.verdict, 'not_covered');
  // Explicit optional/elective context line is quiet: still gives No.
  assert.equal(roomRentNoLimit({ evidence: baseEv, context: [{ text: 'Optional cover: Room Rent Type Option 1 - Single Private Room' }] })?.verdict, 'not_covered');
  // Must-stay-null rows (review #3a-#3e):
  // a. bare "Option" with a cap in context must block No.
  assert.equal(roomRentNoLimit({ evidence: baseEv, context: [{ text: 'Room Rent: Option 1 - up to 1% of SI per day; Option 2 - Actuals up to Sum Insured' }] }), null);
  // b. "Room, Boarding and Nursing" (matches /\broom\b/) with cap in context must block No.
  assert.equal(roomRentNoLimit({ evidence: baseEv, context: [{ text: 'Room, Boarding and Nursing expenses up to 1% of Sum Insured per day' }] }), null);
  // c. per-plan cap with "SI" abbreviation in context must block No.
  assert.equal(roomRentNoLimit({ evidence: baseEv, context: [{ text: 'Room rent up to 2% of SI per day for Plan A' }] }), null);
  // d. evidence line with plan-scope qualifier must return null
  assert.equal(roomRentNoLimit({ evidence: [{ text: 'Room rent: Actuals up to Sum Insured (applicable for Gold Plan only)', page: 46, tier: 'ida_wording' }], context: [] }), null);
  // e. evidence line flagged addOn true (or conditional true) must return null
  assert.equal(roomRentNoLimit({ evidence: [{ ...baseEv[0], addOn: true }], context: [] }), null);
  assert.equal(roomRentNoLimit({ evidence: [{ ...baseEv[0], conditional: true }], context: [] }), null);
  // Additional base-plan context caps
  assert.equal(roomRentNoLimit({ evidence: baseEv, context: [{ text: 'Room rent is capped at Rs. 5,000 per day.' }] }), null);
  assert.equal(roomRentNoLimit({ evidence: baseEv, context: [{ text: 'Room category is restricted to Single Private Room.' }] }), null);
  // Reviewed room_rent_text fact
  assert.equal(roomRentNoLimit({ evidence: [{ text: 'Inpatient Room Rent Actuals up to Sum Insured', page: 30, tier: 'ida_wording', factId: 'r1', factKey: 'room_rent_text', value: 'Actuals up to Sum Insured' }], context: [] })?.verdict, 'not_covered');
});
