import { randomUUID } from 'node:crypto';

// Paid policy slots (migration 067) and their payment facts (migration 075). Rows are Razorpay orders of one household; only a
// server-verified payment fact marks one paid. This is the one owner-checked place the webhook, checkout verify and reconcile paths read and
// write through: SQL only, every household-facing statement filters on household_id, and there is no refund method.

/** Local order row id. 'sp_' + 32 hex = 35 characters, so it fits the 40-character Razorpay receipt limit. */
export const newOrderRowId = () => `sp_${randomUUID().replaceAll('-', '')}`;

export class PolicySlotRepository {
  constructor(database, { clock = () => new Date() } = {}) {
    this.database = database;
    this.clock = clock;
  }

  /**
   * Paid slots count only for the Razorpay mode now running: a test-mode payment never buys a live slot.
   * A slot counts while status is paid and no dispute is open or lost (migration 094). Refunded and charged-back orders have another
   * status, so they stop counting without a separate clause; a partial refund leaves the order paid and the slot kept.
   */
  async counts(householdId, providerMode) {
    assertProviderMode(providerMode);
    const paid = await this.database.one(
      "SELECT count(*) AS n FROM policy_slot_payments WHERE household_id = ? AND status = 'paid' AND (dispute_state IS NULL OR dispute_state IN ('won', 'closed')) AND provider_mode = ?", [householdId, providerMode]);
    // A slot is an active CONFIRMED holding (policy_profile_id set by the owner's confirm), never an uploaded document: a misread first
    // policy must not cost the owner Rs 199.
    const used = await this.database.one(
      'SELECT count(*) AS n FROM policy_holdings WHERE household_id = ? AND policy_profile_id IS NOT NULL', [householdId]);
    return { paid: Number(paid?.n ?? 0), used: Number(used?.n ?? 0) };
  }

  /** Confirmed holdings of the household, not counting `excludeHoldingId` (the holding being confirmed right now). */
  async confirmedCount(householdId, excludeHoldingId = null) {
    const row = excludeHoldingId
      ? await this.database.one('SELECT count(*) AS n FROM policy_holdings WHERE household_id = ? AND policy_profile_id IS NOT NULL AND id <> ?', [householdId, excludeHoldingId])
      : await this.database.one('SELECT count(*) AS n FROM policy_holdings WHERE household_id = ? AND policy_profile_id IS NOT NULL', [householdId]);
    return Number(row?.n ?? 0);
  }

  /**
   * Active schedule or wording uploads that are not yet a confirmed holding and not attached to any holding as an extra document.
   * WHY: they are policies the owner may still confirm, so the upload gate counts them against the free slot; otherwise two uploads
   * made before the first confirm would both pass and both confirm free.
   */
  async unconfirmedCount(householdId) {
    const row = await this.database.one(
      `SELECT count(*) AS n FROM document_uploads d
       WHERE d.household_id = ? AND d.document_kind IN ('policy_schedule', 'policy_wording') AND d.lifecycle_state = 'active'
         AND NOT EXISTS (SELECT 1 FROM policy_holdings h WHERE h.household_id = d.household_id AND h.document_id = d.id AND h.policy_profile_id IS NOT NULL)
         AND NOT EXISTS (SELECT 1 FROM holding_documents l WHERE l.household_id = d.household_id AND l.document_id = d.id)`,
      [householdId]);
    return Number(row?.n ?? 0);
  }

  /** True when this household already holds an active schedule or wording with these bytes (a repeat upload is not a new policy). */
  async hasSchedule(householdId, contentSha256) {
    const row = await this.database.one(
      "SELECT 1 AS ok FROM document_uploads WHERE household_id = ? AND document_kind IN ('policy_wording', 'policy_schedule') AND lifecycle_state = 'active' AND content_sha256 = ? LIMIT 1",
      [householdId, contentSha256]);
    return Boolean(row);
  }

  async findOrder(householdId, orderId) {
    const row = await this.database.one(`SELECT ${ORDER_COLUMNS} FROM policy_slot_payments WHERE household_id = ? AND order_id = ?`, [householdId, orderId]);
    return row ? orderOf(row) : null;
  }

  // ---- Migration 075. Every household-facing statement filters on household_id; bounded, parameterised SQL only. ----

  /** The household's open order for a plan: unpaid (rank 0) and not superseded. At most one exists (partial unique index). */
  async findOpenOrder(householdId, planId) {
    const row = await this.database.one(
      `SELECT ${ORDER_COLUMNS} FROM policy_slot_payments WHERE household_id = ? AND plan_id = ? AND status_rank = 0 AND superseded_at IS NULL LIMIT 1`,
      [householdId, planId]);
    return row ? orderOf(row) : null;
  }

  async supersede(householdId, id) {
    const at = this.clock().toISOString();
    const result = await this.database.run(
      'UPDATE policy_slot_payments SET superseded_at = ?, updated_at = ? WHERE id = ? AND household_id = ? AND status_rank = 0 AND superseded_at IS NULL',
      [at, at, id, householdId]);
    return changesOf(result) === 1;
  }

  /**
   * Inserts an open order, or returns the one that already holds the slot. ON CONFLICT DO NOTHING (never a caught 23505: in PostgreSQL
   * that aborts the surrounding transaction). The WHERE clause must equal the partial unique index predicate exactly.
   * Returns { order, inserted }.
   */
  async insertOrder({ id = newOrderRowId(), householdId, adultId, planId, orderId, amountPaise, currency, providerMode }) {
    assertProviderMode(providerMode);
    const at = this.clock().toISOString();
    const result = await this.database.run(
      `INSERT INTO policy_slot_payments (id, household_id, adult_id, provider, order_id, amount_paise, currency, status, plan_id, provider_mode, created_at, updated_at)
       VALUES (?, ?, ?, 'razorpay', ?, ?, ?, 'created', ?, ?, ?, ?)
       ON CONFLICT (household_id, plan_id) WHERE status_rank = 0 AND superseded_at IS NULL DO NOTHING`,
      [id, householdId, adultId, orderId, amountPaise, currency, planId, providerMode, at, at]);
    if (changesOf(result) === 1) return { order: await this.#orderById(id), inserted: true };
    return { order: await this.findOpenOrder(householdId, planId), inserted: false };
  }

  async #orderById(id) {
    const row = await this.database.one(`SELECT ${ORDER_COLUMNS} FROM policy_slot_payments WHERE id = ?`, [id]);
    return row ? orderOf(row) : null;
  }

  /** Locks the order row for the rest of the transaction. `db` is the transaction handle. Webhook path: the household comes from the row. */
  async lockOrderByProviderId(db, orderId) {
    const row = await db.one(`SELECT ${ORDER_COLUMNS} FROM policy_slot_payments WHERE order_id = ? FOR UPDATE`, [orderId]);
    return row ? orderOf(row) : null;
  }

  /**
   * The Razorpay order id a payment id belongs to, or null. Used for dispute webhooks that carry no payment entity. Looks at the order row
   * first (set once paid), then at any stored fact of that payment that names an order. Payment ids are provider-unique.
   */
  async findOrderIdByPaymentId(db, paymentId) {
    const order = await db.one('SELECT order_id FROM policy_slot_payments WHERE payment_id = ? LIMIT 1', [paymentId]);
    if (order?.order_id) return order.order_id;
    const fact = await db.one('SELECT order_id FROM payment_events WHERE payment_id = ? AND order_id IS NOT NULL ORDER BY received_at LIMIT 1', [paymentId]);
    return fact?.order_id ?? null;
  }

  /** Adds a fact. ON CONFLICT DO NOTHING on either unique key; reports 'inserted' or 'duplicate'. */
  async insertEvent(db, event) {
    const result = await db.run(
      `INSERT INTO payment_events (id, household_id, order_row_id, provider_event_id, body_sha256, event_type, source, order_id, payment_id,
         amount_paise, currency, provider_status, error_code, provider_object_id, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
      [event.id ?? `payevt_${randomUUID()}`, event.householdId ?? null, event.orderRowId ?? null, event.providerEventId, event.bodySha256 ?? null,
        event.eventType, event.source, event.orderId ?? null, event.paymentId ?? null, event.amountPaise ?? null,
        event.currency ?? null, event.providerStatus ?? null, event.errorCode ?? null, event.providerObjectId ?? null, event.receivedAt ?? this.clock().toISOString()]);
    return changesOf(result) === 1 ? 'inserted' : 'duplicate';
  }

  /** All facts of one order, oldest first, bounded. */
  async listFacts(db, householdId, orderRowId, limit = 500) {
    return db.many(
      `SELECT provider_event_id, event_type, source, order_id, payment_id, amount_paise, currency, provider_status, error_code, provider_object_id, received_at
       FROM payment_events WHERE household_id = ? AND order_row_id = ? ORDER BY received_at, id LIMIT ?`,
      [householdId, orderRowId, Math.min(Math.max(1, Number(limit) || 500), 1000)]);
  }

  /** Writes a derived status only if it does not lower the rank (the trigger refuses it as well). Returns true when a row changed. */
  async writeDerived(db, { id, householdId, status, rank, paymentId = null, paidAt = null, attemptedAt = null, refundedPaise = 0, disputeState = null, reversedAt = null }) {
    // refunded_paise, dispute_state and reversed_at are plain sets, not COALESCE: the derivation is recomputed from every stored fact, so
    // it is the source of truth (a dispute that goes open -> won must overwrite 'open').
    const result = await db.run(
      `UPDATE policy_slot_payments SET status = ?, payment_id = COALESCE(payment_id, ?), paid_at = COALESCE(paid_at, ?),
         attempted_at = COALESCE(attempted_at, ?), refunded_paise = ?, dispute_state = ?, reversed_at = ?, updated_at = ?
       WHERE id = ? AND household_id = ? AND status_rank <= ?`,
      [status, paymentId, paidAt, attemptedAt, refundedPaise, disputeState, reversedAt, this.clock().toISOString(), id, householdId, rank]);
    return changesOf(result) === 1;
  }

  /** Attaches events that arrived before their order existed (household_id NULL) to the new order row. */
  async adoptOrphans(db, { orderId, householdId, orderRowId }) {
    const result = await db.run(
      'UPDATE payment_events SET household_id = ?, order_row_id = ? WHERE order_id = ? AND household_id IS NULL AND order_row_id IS NULL',
      [householdId, orderRowId, orderId]);
    return changesOf(result);
  }

  /** Deletes orphan events older than the cutoff, at most `limit` (PostgreSQL DELETE has no LIMIT, so a sub-select picks the rows). */
  async purgeOrphans(db, olderThanIso, limit = 100) {
    const result = await db.run(
      `DELETE FROM payment_events WHERE id IN (
         SELECT id FROM payment_events WHERE household_id IS NULL AND received_at < ? ORDER BY received_at LIMIT ?)`,
      [olderThanIso, Math.min(Math.max(1, Number(limit) || 100), 100)]);
    return changesOf(result);
  }

  /**
   * Retention purge (migration 093): deletes, oldest first and at most `limit`, the orders whose retention has ended, with their
   * payment events (events first: they point at the order row). One transaction, so an order never loses its events and stays.
   * "Ended" is decided in SQL from the database clock and payment_order_retention_end(), which also counts a capture fact that arrived
   * after erasure; the application clock is not used, so a skewed clock can neither delete early nor make the sweep fail.
   * Returns the number of orders deleted.
   */
  async purgeExpired(db, limit = 100) {
    const batch = Math.min(Math.max(1, Number(limit) || 100), 100);
    return db.transaction(async () => {
      const expired = await db.many(
        `SELECT id FROM policy_slot_payments WHERE retain_until IS NOT NULL AND retain_until < ${DB_NOW_TEXT}
           AND payment_order_retention_end(id) < ${DB_NOW_TEXT} ORDER BY retain_until, id LIMIT ? FOR UPDATE`,
        [batch]);
      if (expired.length === 0) return 0;
      const marks = expired.map(() => '?').join(', ');
      const ids = expired.map(row => row.id);
      await db.run(`DELETE FROM payment_events WHERE order_row_id IN (${marks})`, ids);
      return changesOf(await db.run(`DELETE FROM policy_slot_payments WHERE id IN (${marks})`, ids));
    });
  }

  /** Orders the retention purge would delete now (dry run). Same predicate as purgeExpired, no limit. */
  async countExpired(db) {
    const row = await db.one(
      `SELECT count(*) AS n FROM policy_slot_payments WHERE retain_until IS NOT NULL AND retain_until < ${DB_NOW_TEXT}
         AND payment_order_retention_end(id) < ${DB_NOW_TEXT}`);
    return Number(row?.n ?? 0);
  }

  /**
   * Orders the operator reconcile run must ask the provider about, every household, newest first, bounded at 100 per call and
   * to orders created at or after `sinceIso`: unpaid orders (superseded or not, because a customer can still pay a superseded order)
   * and orders marked paid with no captured fact (paid only by checkout verify, so the money is not yet confirmed). `verifyOnly` marks
   * the second group. Only orders of the given Razorpay mode are listed: a live client must not ask the live API about test orders.
   * WHY newest first within a window: abandoned and failed orders never end, so an unbounded oldest-first list re-reads the same stale
   * rows forever and a new lost payment is never reached.
   * The window is a text comparison on created_at; it is correct because every writer stores toISOString() (fixed format, UTC).
   */
  async listReconcileOrders(db, limit, sinceIso, providerMode) {
    assertProviderMode(providerMode);
    if (typeof sinceIso !== 'string' || Number.isNaN(Date.parse(sinceIso))) throw new TypeError('listReconcileOrders needs an ISO cutoff.');
    const rows = await db.many(
      `SELECT ${ORDER_COLUMNS} FROM policy_slot_payments p
       WHERE p.created_at >= ? AND p.provider_mode = ?
         AND (p.status_rank = 0
          OR (p.status = 'paid' AND NOT EXISTS (
                SELECT 1 FROM payment_events e WHERE e.order_row_id = p.id AND e.event_type IN ('payment.captured', 'order.paid'))))
       ORDER BY p.created_at DESC, p.id LIMIT ?`,
      [sinceIso, providerMode, Math.min(Math.max(1, Number(limit) || 20), 100)]);
    return rows.map(row => ({ ...orderOf(row), verifyOnly: row.status === 'paid' }));
  }
}

// A missing mode would silently default to test in SQL, so callers must name it.
const assertProviderMode = mode => { if (mode !== 'test' && mode !== 'live') throw new TypeError('providerMode must be test or live.'); };
// The database clock in the stored timestamp format (fixed-width UTC ISO text, so text comparison is time order).
const DB_NOW_TEXT = `to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const changesOf = result => Number(result?.changes ?? result?.rowCount ?? 0);
const ORDER_COLUMNS = 'id, household_id, adult_id, order_id, payment_id, amount_paise, currency, status, status_rank, plan_id, superseded_at, paid_at, attempted_at, provider_mode, refunded_paise, dispute_state, reversed_at';
const orderOf = row => ({
  id: row.id, householdId: row.household_id, adultId: row.adult_id, orderId: row.order_id, paymentId: row.payment_id, amountPaise: Number(row.amount_paise),
  currency: row.currency, status: row.status, statusRank: Number(row.status_rank), planId: row.plan_id,
  supersededAt: row.superseded_at, paidAt: row.paid_at, attemptedAt: row.attempted_at, providerMode: row.provider_mode,
  refundedPaise: Number(row.refunded_paise ?? 0), disputeState: row.dispute_state ?? null, reversedAt: row.reversed_at ?? null,
});
