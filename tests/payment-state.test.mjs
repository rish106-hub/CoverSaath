// Tests for the pure payment status derivation: every status including refunded and charged_back (migration 094),
// order-independence over every permutation of the facts, and a rank that never falls.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ALLOWED_TRANSITIONS,
  PAYMENT_STATUS_RANK,
  derivePaymentStatus,
} from '../src/backend/services/payment-state.js';

const OPEN_ORDER = Object.freeze({
  amountPaise: 19900,
  currency: 'INR',
  paymentId: null,
  paidAt: null,
  attemptedAt: null,
});

function fact(eventType, providerStatus, minute, overrides = {}) {
  const { n = 1, ...rest } = overrides;
  return {
    eventType,
    paymentId: `pay_TEST${n}`,
    amountPaise: 19900,
    currency: 'INR',
    providerStatus,
    receivedAt: `2026-11-27T10:${String(minute).padStart(2, '0')}:00Z`,
    ...rest,
  };
}

function permutations(items) {
  if (items.length <= 1) return [items];
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [item, ...rest]));
}

test('ranks and transitions match and hold no extra status', () => {
  assert.deepEqual({ ...PAYMENT_STATUS_RANK }, { created: 0, attempted: 0, failed: 0, paid: 1, refunded: 2, charged_back: 2 });
  assert.ok(Object.isFrozen(ALLOWED_TRANSITIONS));
  assert.deepEqual([...ALLOWED_TRANSITIONS.paid], ['refunded', 'charged_back']);
  assert.deepEqual([...ALLOWED_TRANSITIONS.refunded], []);
  assert.deepEqual([...ALLOWED_TRANSITIONS.charged_back], []);
  assert.deepEqual(Object.keys(ALLOWED_TRANSITIONS).sort(), ['attempted', 'charged_back', 'created', 'failed', 'paid', 'refunded']);
  // Every transition goes forward in rank or sideways inside the unpaid rank; none ever lowers it.
  for (const [from, targets] of Object.entries(ALLOWED_TRANSITIONS)) {
    for (const to of targets) assert.ok(PAYMENT_STATUS_RANK[to] >= PAYMENT_STATUS_RANK[from], `${from} -> ${to}`);
  }
});

test('each of the four statuses is reached', () => {
  const derive = (facts) => derivePaymentStatus({ order: OPEN_ORDER, facts });
  assert.equal(derive([]).status, 'created');
  assert.equal(derive([fact('payment.authorized', 'authorized', 1)]).status, 'attempted');
  assert.equal(derive([fact('payment.failed', 'failed', 1)]).status, 'failed');
  const paid = derive([fact('payment.captured', 'captured', 1)]);
  assert.equal(paid.status, 'paid');
  assert.equal(paid.rank, 1);
  assert.equal(paid.paymentId, 'pay_TEST1');
  assert.equal(paid.paidAt, '2026-11-27T10:01:00Z');
});

test('a retry after a failure on the same order is attempted, not failed', () => {
  const result = derivePaymentStatus({
    order: OPEN_ORDER,
    facts: [fact('payment.failed', 'failed', 1), fact('payment.authorized', 'authorized', 2, { n: 2 })],
  });
  assert.equal(result.status, 'attempted');
});

test('every permutation of a 4-fact set gives the same result', () => {
  const facts = [
    fact('payment.authorized', 'authorized', 1),
    fact('payment.failed', 'failed', 2, { n: 2 }),
    fact('payment.captured', 'captured', 3),
    fact('order.paid', 'paid', 4),
  ];
  const orders = permutations(facts);
  assert.equal(orders.length, 24);
  const expected = derivePaymentStatus({ order: OPEN_ORDER, facts });
  assert.equal(expected.status, 'paid');
  for (const ordered of orders) {
    assert.deepEqual(derivePaymentStatus({ order: OPEN_ORDER, facts: ordered }), expected);
  }
});

test('adding any fact never lowers the rank', () => {
  const pool = [
    fact('payment.authorized', 'authorized', 1),
    fact('payment.failed', 'failed', 2, { n: 2 }),
    fact('payment.captured', 'captured', 3, { n: 3 }),
    fact('order.paid', 'paid', 4, { n: 3 }),
    fact('payment.captured', 'captured', 5, { n: 4, amountPaise: 100 }),
  ];
  for (const ordered of permutations(pool)) {
    let previousRank = 0;
    for (let count = 0; count <= ordered.length; count += 1) {
      const { rank } = derivePaymentStatus({ order: OPEN_ORDER, facts: ordered.slice(0, count) });
      assert.ok(rank >= previousRank);
      previousRank = rank;
    }
  }
});

test('a late failed after captured stays paid', () => {
  const result = derivePaymentStatus({
    order: OPEN_ORDER,
    facts: [fact('payment.captured', 'captured', 1), fact('payment.failed', 'failed', 9)],
  });
  assert.equal(result.status, 'paid');
  assert.equal(result.rank, 1);
});

test('a stored paid order keeps rank 1 after a late failure', () => {
  const paidOrder = { ...OPEN_ORDER, paymentId: 'pay_TEST1', paidAt: '2026-11-27T10:00:00Z' };
  const result = derivePaymentStatus({ order: paidOrder, facts: [fact('payment.failed', 'failed', 30)] });
  assert.equal(result.status, 'paid');
  assert.equal(result.rank, 1);
  assert.equal(result.paymentId, 'pay_TEST1');
  assert.equal(result.paidAt, '2026-11-27T10:00:00Z');
});

test('an amount or currency mismatch is ignored and listed', () => {
  const wrongAmount = fact('payment.captured', 'captured', 1, { amountPaise: 100 });
  const wrongCurrency = fact('payment.captured', 'captured', 1, { currency: 'USD' });
  const amountResult = derivePaymentStatus({ order: OPEN_ORDER, facts: [wrongAmount] });
  assert.notEqual(amountResult.status, 'paid');
  assert.equal(amountResult.rank, 0);
  assert.deepEqual(amountResult.mismatched, [wrongAmount]);
  const currencyResult = derivePaymentStatus({ order: OPEN_ORDER, facts: [wrongCurrency] });
  assert.notEqual(currencyResult.status, 'paid');
  assert.deepEqual(currencyResult.mismatched, [wrongCurrency]);
});

test('earliest capture wins and a second capture is listed as extra', () => {
  const later = fact('payment.captured', 'captured', 2, { n: 2 });
  const earlier = fact('payment.captured', 'captured', 1, { n: 1 });
  for (const facts of [[later, earlier], [earlier, later]]) {
    const result = derivePaymentStatus({ order: OPEN_ORDER, facts });
    assert.equal(result.status, 'paid');
    assert.equal(result.paymentId, 'pay_TEST1');
    assert.deepEqual(result.extraCaptures, [{ paymentId: 'pay_TEST2', amountPaise: 19900 }]);
  }
});

test('captures with the same time are tied by payment id', () => {
  const second = fact('payment.captured', 'captured', 1, { n: 2 });
  const first = fact('payment.captured', 'captured', 1, { n: 1 });
  const result = derivePaymentStatus({ order: OPEN_ORDER, facts: [second, first] });
  assert.equal(result.paymentId, 'pay_TEST1');
});

test('order.paid and payment.captured for one payment are not an extra capture', () => {
  const result = derivePaymentStatus({
    order: OPEN_ORDER,
    facts: [fact('payment.captured', 'captured', 1), fact('order.paid', 'paid', 2), fact('checkout.verified', 'captured', 3)],
  });
  assert.deepEqual(result.extraCaptures, []);
  assert.equal(result.paidAt, '2026-11-27T10:01:00Z');
});

test('stored paymentId is kept even when an earlier capture arrives later', () => {
  const paidOrder = { ...OPEN_ORDER, paymentId: 'pay_TEST2', paidAt: '2026-11-27T10:02:00Z' };
  const result = derivePaymentStatus({
    order: paidOrder,
    facts: [fact('payment.captured', 'captured', 1, { n: 1 }), fact('payment.captured', 'captured', 2, { n: 2 })],
  });
  assert.equal(result.paymentId, 'pay_TEST2');
  assert.deepEqual(result.extraCaptures, [{ paymentId: 'pay_TEST1', amountPaise: 19900 }]);
});

test('result carries exactly the ten documented keys', () => {
  const result = derivePaymentStatus({ order: OPEN_ORDER, facts: [] });
  assert.deepEqual(
    Object.keys(result).sort(),
    ['attemptedAt', 'disputeState', 'extraCaptures', 'mismatched', 'paidAt', 'paymentId', 'rank', 'refundedPaise', 'reversedAt', 'status'],
  );
  assert.equal(result.refundedPaise, 0);
  assert.equal(result.disputeState, null);
  assert.equal(result.reversedAt, null);
});

// ---- Refund, dispute and chargeback facts (migration 094) ----

const capture = fact('payment.captured', 'captured', 1);
const refund = (refundId, amountPaise, minute, overrides = {}) => fact('refund.processed', 'processed', minute, { providerObjectId: refundId, amountPaise, ...overrides });
const dispute = (eventType, providerStatus, minute, overrides = {}) => fact(eventType, providerStatus, minute, { providerObjectId: 'disp_TEST1', ...overrides });
const derive = facts => derivePaymentStatus({ order: OPEN_ORDER, facts });

test('S1: a full refund of the paid payment makes the order refunded at rank 2', () => {
  const result = derive([capture, refund('rfnd_TEST1', 19900, 5)]);
  assert.equal(result.status, 'refunded');
  assert.equal(result.rank, 2);
  assert.equal(result.refundedPaise, 19900);
  assert.equal(result.reversedAt, '2026-11-27T10:05:00Z');
  assert.equal(result.paymentId, 'pay_TEST1');
});

test('S2: a partial refund keeps the order paid and records the amount', () => {
  const result = derive([capture, refund('rfnd_TEST1', 9900, 5)]);
  assert.equal(result.status, 'paid');
  assert.equal(result.rank, 1);
  assert.equal(result.refundedPaise, 9900);
  assert.equal(result.reversedAt, null);
});

test('S6: the same refund id twice counts once; two different refunds of 9950 add up to refunded', () => {
  const once = derive([capture, refund('rfnd_TEST1', 9950, 5), refund('rfnd_TEST1', 9950, 6, { providerEventId: 'evt_other' })]);
  assert.equal(once.status, 'paid');
  assert.equal(once.refundedPaise, 9950);
  const twice = derive([capture, refund('rfnd_TEST1', 9950, 5), refund('rfnd_TEST2', 9950, 6)]);
  assert.equal(twice.status, 'refunded');
  assert.equal(twice.refundedPaise, 19900);
  assert.equal(twice.reversedAt, '2026-11-27T10:05:00Z');
});

test('S3: a refund of another (extra capture) payment id changes nothing', () => {
  const extra = fact('payment.captured', 'captured', 2, { n: 2 });
  const result = derive([capture, extra, refund('rfnd_TEST9', 19900, 5, { paymentId: 'pay_TEST2' })]);
  assert.equal(result.status, 'paid');
  assert.equal(result.refundedPaise, 0);
});

test('refund facts that are not a processed refund of captured money are recorded but never count', () => {
  const ignored = [
    fact('refund.created', 'created', 5, { providerObjectId: 'rfnd_TEST1', amountPaise: 19900 }),
    fact('refund.failed', 'failed', 5, { providerObjectId: 'rfnd_TEST2', amountPaise: 19900 }),
    fact('refund.speed_changed', 'processed', 5, { providerObjectId: 'rfnd_TEST3', amountPaise: 19900 }),
    refund('rfnd_TEST4', 19900, 5, { providerStatus: 'uncaptured' }),
    refund('rfnd_TEST5', 19900, 5, { providerStatus: 'some_new_status' }),
  ];
  const result = derive([capture, ...ignored]);
  assert.equal(result.status, 'paid');
  assert.equal(result.refundedPaise, 0);
});

test('S4: an open dispute is recorded as open; a won dispute is won and the order stays paid', () => {
  const open = derive([capture, dispute('payment.dispute.created', 'open', 5)]);
  assert.equal(open.status, 'paid');
  assert.equal(open.disputeState, 'open');
  for (const [eventType, status] of [['payment.dispute.under_review', 'under_review'], ['payment.dispute.action_required', 'open']]) {
    assert.equal(derive([capture, dispute(eventType, status, 5)]).disputeState, 'open', eventType);
  }
  const won = derive([capture, dispute('payment.dispute.created', 'open', 5), dispute('payment.dispute.won', 'won', 6)]);
  assert.equal(won.status, 'paid');
  assert.equal(won.disputeState, 'won');
  assert.equal(won.reversedAt, null);
});

test('S5: a lost dispute makes the order charged_back in either arrival order', () => {
  const created = dispute('payment.dispute.created', 'open', 5);
  const lost = dispute('payment.dispute.lost', 'lost', 6);
  const forward = derive([capture, created, lost]);
  const reverse = derive([capture, lost, created]);
  assert.deepEqual(forward, reverse);
  assert.equal(forward.status, 'charged_back');
  assert.equal(forward.rank, 2);
  assert.equal(forward.disputeState, 'lost');
  assert.equal(forward.reversedAt, '2026-11-27T10:06:00Z');
});

test('a dispute closed as lost is a chargeback; closed without a lost outcome keeps the slot', () => {
  const closedLost = derive([capture, dispute('payment.dispute.closed', 'lost', 6)]);
  assert.equal(closedLost.status, 'charged_back');
  assert.equal(closedLost.disputeState, 'lost');
  const closed = derive([capture, dispute('payment.dispute.created', 'open', 5), dispute('payment.dispute.closed', 'closed', 6)]);
  assert.equal(closed.status, 'paid');
  assert.equal(closed.disputeState, 'closed', 'created then closed without a loss ends closed and keeps the slot');
  for (const ordered of permutations([capture, dispute('payment.dispute.created', 'open', 5), dispute('payment.dispute.closed', 'closed', 6)])) {
    assert.equal(derive(ordered).disputeState, 'closed');
  }
  const onlyClosed = derive([capture, dispute('payment.dispute.closed', 'closed', 6)]);
  assert.equal(onlyClosed.status, 'paid');
  assert.equal(onlyClosed.disputeState, 'closed');
});

test('a dispute fact with an unknown status is stored but never changes state, unless the lost, won or closed event itself decides', () => {
  const result = derive([capture, dispute('payment.dispute.created', 'brand_new_status', 5), dispute('payment.dispute.under_review', 'brand_new_status', 6)]);
  assert.equal(result.status, 'paid');
  assert.equal(result.disputeState, null);
  // The event type decides the outcome even when the status text is not one we know.
  const lost = derive([capture, dispute('payment.dispute.created', 'open', 5), dispute('payment.dispute.lost', 'lost_final', 6)]);
  assert.equal(lost.status, 'charged_back');
  assert.equal(lost.disputeState, 'lost');
  assert.equal(derive([capture, dispute('payment.dispute.created', 'open', 5), dispute('payment.dispute.won', 'won_final', 6)]).disputeState, 'won');
  assert.equal(derive([capture, dispute('payment.dispute.created', 'open', 5), dispute('payment.dispute.closed', 'closed_final', 6)]).disputeState, 'closed');
});

test('several disputes on one payment settle per dispute id: any lost, else any open, else won, else closed', () => {
  const one = (eventType, status, minute) => dispute(eventType, status, minute, { providerObjectId: 'disp_TEST1' });
  const two = (eventType, status, minute) => dispute(eventType, status, minute, { providerObjectId: 'disp_TEST2' });
  const cases = [
    [[one('payment.dispute.created', 'open', 5), one('payment.dispute.won', 'won', 6), two('payment.dispute.created', 'open', 7)], 'open'],
    [[one('payment.dispute.created', 'open', 5), one('payment.dispute.closed', 'closed', 6), two('payment.dispute.created', 'open', 7)], 'open'],
    [[one('payment.dispute.created', 'open', 5), one('payment.dispute.won', 'won', 6), two('payment.dispute.created', 'open', 7), two('payment.dispute.closed', 'closed', 8)], 'won'],
    [[one('payment.dispute.created', 'open', 5), one('payment.dispute.closed', 'closed', 6), two('payment.dispute.created', 'open', 7), two('payment.dispute.closed', 'closed', 8)], 'closed'],
    [[one('payment.dispute.created', 'open', 5), one('payment.dispute.won', 'won', 6), two('payment.dispute.created', 'open', 7), two('payment.dispute.lost', 'lost', 8)], 'lost'],
  ];
  for (const [facts, expected] of cases) {
    for (const ordered of permutations([capture, ...facts])) assert.equal(derive(ordered).disputeState, expected, expected);
  }
  // Lost wins over a later win on the same dispute id (no restore).
  assert.equal(derive([capture, one('payment.dispute.lost', 'lost', 5), one('payment.dispute.won', 'won', 6)]).status, 'charged_back');
});

test('a full refund after a lost dispute (or before) ends charged_back; the dispute decides', () => {
  const facts = [capture, refund('rfnd_TEST1', 19900, 5), dispute('payment.dispute.lost', 'lost', 6)];
  for (const ordered of permutations(facts)) assert.equal(derive(ordered).status, 'charged_back');
});

test('S7: refund and dispute facts on an unpaid order change nothing, including a failed status', () => {
  const base = derive([fact('payment.authorized', 'authorized', 1)]);
  for (const reversal of [
    refund('rfnd_TEST1', 19900, 5),
    refund('rfnd_TEST2', 19900, 5, { providerStatus: 'failed' }),
    dispute('payment.dispute.created', 'open', 5),
    dispute('payment.dispute.lost', 'lost', 5),
    dispute('payment.dispute.created', 'failed', 5),
  ]) {
    const result = derive([fact('payment.authorized', 'authorized', 1), reversal]);
    assert.equal(result.status, base.status);
    assert.equal(result.attemptedAt, base.attemptedAt);
    assert.equal(result.refundedPaise, 0);
    assert.equal(result.disputeState, null);
  }
  // With no payment fact at all the order stays created: a reversal fact never makes it attempted or failed.
  assert.equal(derive([refund('rfnd_TEST1', 19900, 5, { providerStatus: 'failed' })]).status, 'created');
  assert.equal(derive([dispute('payment.dispute.created', 'failed', 5)]).attemptedAt, null);
});

test('S8: any arrival order of capture, refund and dispute facts gives the same result', () => {
  const facts = [capture, refund('rfnd_TEST1', 9950, 5), refund('rfnd_TEST2', 9950, 6), dispute('payment.dispute.created', 'open', 7), dispute('payment.dispute.won', 'won', 8)];
  const expected = derive(facts);
  assert.equal(expected.status, 'refunded');
  for (const ordered of permutations(facts)) assert.deepEqual(derive(ordered), expected);
});

test('reversal facts never count as captures, mismatches or extra captures', () => {
  const result = derive([capture, refund('rfnd_TEST1', 5000, 5, { amountPaise: 5000 }), dispute('payment.dispute.created', 'open', 6, { amountPaise: 1 })]);
  assert.deepEqual(result.mismatched, []);
  assert.deepEqual(result.extraCaptures, []);
});

test('adding a reversal fact never lowers the rank', () => {
  const pool = [capture, refund('rfnd_TEST1', 9950, 5), refund('rfnd_TEST2', 9950, 6), dispute('payment.dispute.created', 'open', 7), dispute('payment.dispute.lost', 'lost', 8)];
  for (const ordered of permutations(pool)) {
    let previousRank = 0;
    for (let count = 0; count <= ordered.length; count += 1) {
      const { rank } = derive(ordered.slice(0, count));
      assert.ok(rank >= previousRank);
      previousRank = rank;
    }
  }
});
