// I513-Q07-R2 voluntary co-payment + own schedule "No." verdict through the real chat v1 service and direct unit checks (synthetic pages/facts, offline).
// Why: when every co-payment line the answer saw is voluntary/opted/optional AND the household's own schedule facts (own_pdf) show no co-payment
// (a co-payment fact reading 0%/none/nil), code leads "No." instead of Depends. Schedule absent, schedule with no co-payment field, 10%, conflicting, or any
// mandatory/zone/age/non-network co-payment line, must stay Depends/unchanged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadTree } from './fixtures/chat-quality/clause-verdict-harness.mjs';
import { voluntaryCopayNo } from '../src/features/insurance-rules/limit-depends.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tree = await loadTree(ROOT);

const FILLER = { pageNumber: 1, text: 'Section A. Definitions.\nHospital means an institution with at least ten inpatient beds.\nSection B. General conditions apply to every claim.' };
const page = (n, text) => ({ pageNumber: n, text });
const COPAY = 'Does a co-payment apply to our claims?';
const OWN_SI = [{ factKey: 'sum_insured', tier: 'own_pdf', value: { amountMinor: 100000000, currency: 'INR' } }];
const OWN_COPAY_ZERO = [
  ...OWN_SI,
  { factKey: 'copay_percent', tier: 'own_pdf', value: { bp: 0 } },
];
const OWN_COPAY_10 = [
  ...OWN_SI,
  { factKey: 'copay_percent', tier: 'own_pdf', value: { bp: 1000 } },
];

const lead = answer => (/^\s*(yes|no|depends)\b/i.exec(String(answer ?? '')) ?? [])[1]?.toLowerCase() ?? null;
async function ask({ pages, ownFacts = [], answer = null, pick = /x^/, verdictFlag = true }) {
  const agent = tree.stubAgent({ answer: () => (answer ? { answer, pick } : null), log: [] });
  const env = {
    REVIEWED_TERMS_ENABLED: 'true',
    CHAT_LIMIT_DEPENDS_ENABLED: 'true',
    ...(verdictFlag ? { CHAT_CLAUSE_VERDICT_ENABLED: 'true' } : {}),
  };
  const res = await tree.createChat({ pages, ownFacts, agent, env }).ask(COPAY);
  return { res, answer: res.answer?.answer ?? '', card: res.answer?.card ?? null };
}

test('I513-Q07-R2 service MUST-STAY (#542 check): voluntary co-pay + schedule with no co-payment field never gives No.', async () => {
  const out = await ask({
    pages: [FILLER, page(20, 'If opted voluntarily by You, You shall bear 10% co-payment on each claim.')],
    ownFacts: OWN_SI,
  });
  assert.notEqual(lead(out.answer), 'no', out.answer);
  assert.notEqual(out.card?.verdict, 'not_covered');
  assert.ok(!/found no co-payment|shows none/i.test(out.answer), out.answer);
});

test('I513-Q07-R2 service: voluntary co-pay + own schedule copay 0% gives No.', async () => {
  const out = await ask({
    pages: [FILLER, page(20, 'If opted voluntarily by You, You shall bear 10% co-payment on each claim.')],
    ownFacts: OWN_COPAY_ZERO,
  });
  assert.equal(lead(out.answer), 'no');
  assert.equal(out.card?.verdict, 'not_covered');
  assert.equal(out.card.limit, 'none'); // #570: this No means no co-payment for you, not "not covered"
  assert.ok(out.answer.includes("The wording's co-payment (page 20) applies only if you opted for it, and your policy schedule shows none."), out.answer);
});

test('I513-Q07-R2 service: voluntary co-pay with schedule deferral + own schedule overrides Q7-U Depends to No.', async () => {
  const out = await ask({
    pages: [FILLER, page(20, 'a. If opted voluntarily and mentioned on the Policy Schedule that a Co-payment is effective, You shall bear 10% co-payment.')],
    ownFacts: OWN_COPAY_ZERO,
  });
  assert.equal(lead(out.answer), 'no');
  assert.equal(out.card?.verdict, 'not_covered');
  assert.ok(out.answer.includes('page 20'));
});

test('I513-Q07-R2 service: voluntary co-pay + definition + own schedule copay 0% gives No.', async () => {
  const out = await ask({
    pages: [
      FILLER,
      page(3, 'Co-payment means a cost-sharing requirement under a health insurance policy. A co-payment does not reduce the Sum Insured.'),
      page(39, 'Voluntary Co-payment: if the co-payment option is opted, a 10% co-payment applies.'),
    ],
    ownFacts: OWN_COPAY_ZERO,
  });
  assert.equal(lead(out.answer), 'no');
  assert.equal(out.card?.verdict, 'not_covered');
  assert.ok(out.answer.includes("The wording's co-payment (page 39) applies only if you opted for it, and your policy schedule shows none."), out.answer);
});

test('I513-Q07-R2 service: model cites voluntary co-pay + own schedule gives No.', async () => {
  const out = await ask({
    pages: [FILLER, page(10, 'Optional Co-payment: co-payment applies only if opted by the insured person.')],
    ownFacts: OWN_COPAY_ZERO,
    answer: 'A voluntary co-payment applies only if you opted for it.',
    pick: /Optional Co-payment/,
  });
  assert.equal(lead(out.answer), 'no');
  assert.equal(out.card?.verdict, 'not_covered');
});

test('I513-Q07-R2 service MUST-STAY: no schedule keeps Depends (never No.)', async () => {
  const out = await ask({
    pages: [FILLER, page(20, 'a. If opted voluntarily and mentioned on the Policy Schedule that a Co-payment is effective, You shall bear 10% co-payment.')],
    ownFacts: [],
  });
  assert.equal(lead(out.answer), 'depends');
  assert.equal(out.card?.verdict, 'depends');
});

test('I513-Q07-R2 service MUST-STAY: voluntary co-pay + schedule shows 10% never gives No.', async () => {
  const out = await ask({
    pages: [FILLER, page(20, 'If opted voluntarily by You, You shall bear 10% co-payment on each claim.')],
    ownFacts: OWN_COPAY_10,
  });
  assert.notEqual(lead(out.answer), 'no');
  assert.notEqual(out.card?.verdict, 'not_covered');
});

test('I513-Q07-R2 service MUST-STAY: zone co-pay beside voluntary co-pay stays Depends (never No.)', async () => {
  const out = await ask({
    pages: [
      FILLER,
      page(20, 'If opted voluntarily by You, You shall bear 10% co-payment on each claim.'),
      page(21, 'Those who pay Zone C premium rates and avail treatment in Zone B city will have to pay 5% co-payment on admissible claim amount.'),
    ],
    ownFacts: OWN_COPAY_ZERO,
  });
  assert.notEqual(lead(out.answer), 'no', out.answer);
  assert.notEqual(out.card?.verdict, 'not_covered');
});

test('I513-Q07-R2 service MUST-STAY: age co-pay never gives No.', async () => {
  const out = await ask({
    pages: [FILLER, page(39, 'A co-payment of 10% applies to each and every claim for insured persons aged 61 years and above at the time of entry.')],
    ownFacts: OWN_COPAY_ZERO,
    answer: 'Yes, a 10% co-payment applies for insured persons aged 61 years and above.',
    pick: /aged 61/,
  });
  assert.notEqual(lead(out.answer), 'no', out.answer);
  assert.notEqual(out.card?.verdict, 'not_covered');
});

test('I513-Q07-R2 service MUST-STAY: mandatory co-pay beside voluntary co-pay never gives No.', async () => {
  const out = await ask({
    pages: [
      FILLER,
      page(10, 'Voluntary Co-payment: if opted, 10% co-payment applies.'),
      page(15, 'A compulsory Co-payment of 20% is applicable on all claims in non-network hospitals.'),
    ],
    ownFacts: OWN_COPAY_ZERO,
  });
  assert.notEqual(lead(out.answer), 'no');
  assert.notEqual(out.card?.verdict, 'not_covered');
});

test('I513-Q07-R2 service MUST-STAY: flag off never gives No.', async () => {
  const out = await ask({
    pages: [FILLER, page(20, 'If opted voluntarily by You, You shall bear 10% co-payment on each claim.')],
    ownFacts: OWN_COPAY_ZERO,
    verdictFlag: false,
  });
  assert.notEqual(lead(out.answer), 'no');
  assert.notEqual(out.card?.verdict, 'not_covered');
});

test('I513-Q07-R2 direct voluntaryCopayNo: all boundary conditions', () => {
  const volLine = [{ line: 'Voluntary Co-payment: if opted, You shall bear 10% co-payment.', page: 20, tier: 'ida_wording' }];
  // #542 check: a schedule with cover fields but no co-payment field proves nothing -> null (fails closed).
  assert.equal(voluntaryCopayNo({ lines: volLine, ownFacts: OWN_SI }), null);
  // Positive: 0%/none/nil copay fact -> "shows none"
  const explicitZero = voluntaryCopayNo({ lines: volLine, ownFacts: OWN_COPAY_ZERO });
  assert.equal(explicitZero?.verdict, 'not_covered');
  assert.equal(explicitZero?.reason, "The wording's co-payment (page 20) applies only if you opted for it, and your policy schedule shows none.");
  assert.equal(voluntaryCopayNo({ lines: volLine, ownFacts: [{ factKey: 'copay_text', tier: 'own_pdf', value: 'None' }] })?.reason, "The wording's co-payment (page 20) applies only if you opted for it, and your policy schedule shows none.");
  assert.equal(voluntaryCopayNo({ lines: volLine, ownFacts: [{ factKey: 'copay_text', tier: 'own_pdf', value: { text: 'Nil' } }] })?.verdict, 'not_covered');
  // Must stay null: no schedule, non-cover schedule only, 10% schedule, conflict, definition only, mandatory/zone/age/non-network line
  assert.equal(voluntaryCopayNo({ lines: volLine, ownFacts: [] }), null);
  assert.equal(voluntaryCopayNo({ lines: volLine, ownFacts: [{ factKey: 'seller_name', tier: 'own_pdf', value: 'Agent' }] }), null);
  assert.equal(voluntaryCopayNo({ lines: volLine, ownFacts: OWN_COPAY_10 }), null);
  assert.equal(voluntaryCopayNo({ lines: volLine, ownFacts: OWN_COPAY_ZERO, conflictKeys: new Set(['copay_percent']) }), null);
  assert.equal(voluntaryCopayNo({ lines: [{ line: 'Co-payment means a cost-sharing requirement.', page: 3, tier: 'ida_wording' }], ownFacts: OWN_COPAY_ZERO }), null);
  assert.equal(voluntaryCopayNo({ lines: [...volLine, { line: 'A 10% co-payment applies for non-network hospitals.', page: 16, tier: 'ida_wording' }], ownFacts: OWN_COPAY_ZERO }), null);
  assert.equal(voluntaryCopayNo({ lines: [...volLine, { line: 'Zonal Co-payment applies outside Zone A.', page: 10, tier: 'ida_wording' }], ownFacts: OWN_COPAY_ZERO }), null);
  assert.equal(voluntaryCopayNo({ lines: [...volLine, { line: 'Co-payment of 10% applies for insured persons aged 61 years and above.', page: 39, tier: 'ida_wording' }], ownFacts: OWN_COPAY_ZERO }), null);
});
