// Payments reconcile and orphan purge. Operator script, no HTTP route: shell access to the machine is the privilege.
// Usage (one mode per run):
//   node --env-file-if-exists=.env.local scripts/payments-reconcile.mjs --reconcile [--limit <n>]
//   node --env-file-if-exists=.env.local scripts/payments-reconcile.mjs --purge-orphans [--limit <n>]
// Modes:
//   --reconcile      Reads the orders to check (unpaid, superseded or not, plus paid orders with no captured fact, newest first, only those created in the last 7 days), asks Razorpay for each order's payments and applies every
//                    captured, authorized or failed payment as a fact through the shared apply path. This recovers a payment whose webhook
//                    and checkout verify were both lost. Event id is 'reconcile:<payment_id>:<status>', so a second run adds nothing.
//                    Counts extra_capture (a second captured payment on a paid order) and unconfirmed_paid (an order paid by checkout verify
//                    only, whose payments Razorpay has not captured). Needs DATABASE_URL and the Razorpay settings (RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET).
//   --purge-orphans  Deletes payment facts that never matched an order and are older than 30 days. Needs DATABASE_URL only.
//   --limit <n>      Caps both modes. Default 20, at most 100 (a larger value is lowered to 100).
// Output: one JSON line { ok, mode, code?, counts }. No provider id and no secret is ever printed.
// Exit codes: 0 ok, 1 coded refusal or failure, 2 usage error (checked before any database or provider call).
// There is no refund mode: CoverSaath gives no refunds.
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const RECONCILE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const ORPHAN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
// Razorpay payment status -> stored event type. 'created' (no attempt yet) and 'refunded' (money went back, so the order is not paid)
// produce no fact: the apply path has no event type for them and a refunded payment must never mark an order paid.
const EVENT_TYPE_BY_PAYMENT_STATUS = Object.freeze({
  captured: 'payment.captured',
  authorized: 'payment.authorized',
  failed: 'payment.failed',
});

export function readLimit(raw) {
  if (raw === undefined) return DEFAULT_LIMIT;
  if (!/^[0-9]{1,9}$/.test(raw) || Number(raw) < 1) return null;
  return Math.min(Number(raw), MAX_LIMIT);
}

/**
 * Runs one mode and returns { ok, mode, code?, counts }. State changes only through applier.applyFact and repository.purgeOrphans.
 * Never throws for a provider failure on one order: that order is counted as failed and the run continues.
 */
export async function runReconcile({ database, client, applier, repository, mode, limit = DEFAULT_LIMIT, clock = () => new Date() }) {
  const cappedLimit = Math.min(Math.max(1, Number(limit) || DEFAULT_LIMIT), MAX_LIMIT);

  if (mode === 'purge-orphans') {
    const cutoff = new Date(clock().getTime() - ORPHAN_RETENTION_MS).toISOString();
    const purged = await database.transaction(async () => repository.purgeOrphans(database, cutoff, cappedLimit));
    return { ok: true, mode, counts: { purged } };
  }
  if (mode !== 'reconcile') return { ok: false, mode: String(mode), code: 'MODE_UNKNOWN', counts: {} };
  if (!client?.configured) return { ok: false, mode, code: 'PAYMENTS_NOT_CONFIGURED', counts: {} };

  const counts = { orders: 0, applied: 0, duplicate: 0, skipped: 0, mismatch: 0, failed_orders: 0, paid: 0, extra_capture: 0, unconfirmed_paid: 0 };
  // WHY not only open orders: a superseded order can still be paid by a customer holding its checkout, and an order marked paid by checkout
  // verify alone has no captured fact yet. Both need the provider's word.
  // WHY only the client's mode: a live client asking the live API about test order ids (or the reverse) only produces provider errors.
  // WHY a 7-day window, newest first: abandoned and failed orders never end, so an unbounded oldest-first list would re-read stale rows forever.
  const sinceIso = new Date(clock().getTime() - RECONCILE_WINDOW_MS).toISOString();
  const reconcileOrders = await repository.listReconcileOrders(database, cappedLimit, sinceIso, client.mode);
  for (const order of reconcileOrders) {
    counts.orders += 1;
    let payments;
    try {
      payments = await client.fetchOrderPayments({ orderId: order.orderId });
    } catch {
      // One unreachable order must not stop the others; the next run retries it.
      counts.failed_orders += 1;
      continue;
    }
    if (order.verifyOnly && !payments.some(payment => payment.paymentId === order.paymentId && payment.status === 'captured')) counts.unconfirmed_paid += 1;
    for (const payment of payments) {
      const eventType = EVENT_TYPE_BY_PAYMENT_STATUS[payment.status];
      if (!eventType) {
        counts.skipped += 1;
        continue;
      }
      const outcome = await applier.applyFact({
        match: { orderId: order.orderId },
        fact: {
          providerEventId: `reconcile:${payment.paymentId}:${payment.status}`, eventType, source: 'reconcile', orderId: order.orderId,
          paymentId: payment.paymentId, amountPaise: payment.amountPaise, currency: payment.currency, providerStatus: payment.status,
        },
      });
      if (outcome.result === 'duplicate') counts.duplicate += 1;
      else if (outcome.result === 'mismatch') counts.mismatch += 1;
      else counts.applied += 1;
      if (outcome.derived?.status === 'paid' && outcome.result === 'applied') counts.paid += 1;
      if (outcome.extraCapture) counts.extra_capture += 1;
    }
  }
  return { ok: true, mode, counts };
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({
      args: process.argv.slice(2), strict: true, allowPositionals: false,
      options: { reconcile: { type: 'boolean' }, 'purge-orphans': { type: 'boolean' }, limit: { type: 'string' } },
    }));
  } catch {
    process.stderr.write('Usage: payments-reconcile.mjs (--reconcile | --purge-orphans) [--limit <n>]\n');
    return 2;
  }
  const limit = readLimit(values.limit);
  if (values.reconcile === values['purge-orphans'] || limit === null) {
    process.stderr.write('Usage: payments-reconcile.mjs (--reconcile | --purge-orphans) [--limit <n>]\n');
    return 2;
  }
  const mode = values.reconcile ? 'reconcile' : 'purge-orphans';

  // Imported only after the arguments are valid, so a usage error never touches the database or the provider.
  const [{ createPostgresPool, postgresPoolOptionsFromEnv }, { createDatabase }, { PolicySlotRepository }, { createPaymentApplier }, { createRazorpayClient }] = await Promise.all([
    import('../src/backend/database/postgres/index.js'),
    import('../src/backend/database/postgres/db.js'),
    import('../src/backend/repositories/policy-slot-repository.js'),
    import('../src/backend/services/payment-apply.js'),
    import('../src/integrations/index.js'),
  ]);
  let pool;
  try {
    pool = createPostgresPool(postgresPoolOptionsFromEnv(process.env));
    const database = createDatabase(pool);
    const repository = new PolicySlotRepository(database);
    const applier = createPaymentApplier({ database, repository });
    const client = createRazorpayClient({ env: process.env });
    const result = await runReconcile({ database, client, applier, repository, mode, limit });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return result.ok ? 0 : 1;
  } catch (error) {
    const code = typeof error?.code === 'string' && /^[A-Z_]{3,60}$/.test(error.code) ? error.code : 'UNKNOWN';
    process.stdout.write(`${JSON.stringify({ ok: false, mode, code, counts: {} })}\n`);
    return 1;
  } finally {
    await pool?.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
