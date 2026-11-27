// Tests for the pure payment status derivation (ADR 0042 D5): all four statuses,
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

test('ranks and transitions match ADR 0042 and hold no extra status', () => {
  assert.deepEqual({ ...PAYMENT_STATUS_RANK }, { created: 0, attempted: 0, failed: 0, paid: 1 });
  assert.ok(Object.isFrozen(ALLOWED_TRANSITIONS));
  assert.deepEqual([...ALLOWED_TRANSITIONS.paid], []);
  assert.deepEqual(Object.keys(ALLOWED_TRANSITIONS).sort(), ['attempted', 'created', 'failed', 'paid']);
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

test('result carries exactly the seven documented keys', () => {
  const result = derivePaymentStatus({ order: OPEN_ORDER, facts: [] });
  assert.deepEqual(
    Object.keys(result).sort(),
    ['attemptedAt', 'extraCaptures', 'mismatched', 'paidAt', 'paymentId', 'rank', 'status'],
  );
});
