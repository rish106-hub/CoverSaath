import { randomUUID } from 'node:crypto';

// Paid policy slots (migration 067) and their payment facts (migration 075, ADR 0042). Rows are Razorpay orders of one household; only a
// server-verified payment fact marks one paid. This is the one owner-checked place the webhook, checkout verify and reconcile paths read and
// write through: SQL only, every household-facing statement filters on household_id, and there is no refund method (ADR 0042 Amendment A1).

/** Local order row id. 'sp_' + 32 hex = 35 characters, so it fits the 40-character Razorpay receipt limit. */
export const newOrderRowId = () => `sp_${randomUUID().replaceAll('-', '')}`;

export class PolicySlotRepository {
  constructor(database, { clock = () => new Date() } = {}) {
    this.database = database;
    this.clock = clock;
  }

  async counts(householdId) {
    const paid = await this.database.one("SELECT count(*) AS n FROM policy_slot_payments WHERE household_id = ? AND status = 'paid'", [householdId]);
    const used = await this.database.one(
      "SELECT count(*) AS n FROM document_uploads WHERE household_id = ? AND document_kind = 'policy_schedule' AND lifecycle_state = 'active'", [householdId]);
    return { paid: Number(paid?.n ?? 0), used: Number(used?.n ?? 0) };
  }

  /** True when this household already holds an active schedule with these bytes (a repeat upload is not a new policy). */
  async hasSchedule(householdId, contentSha256) {
    const row = await this.database.one(
      "SELECT 1 AS ok FROM document_uploads WHERE household_id = ? AND document_kind = 'policy_schedule' AND lifecycle_state = 'active' AND content_sha256 = ? LIMIT 1",
      [householdId, contentSha256]);
    return Boolean(row);
  }

  async createOrder({ householdId, adultId, orderId, amountPaise, currency }) {
    const id = `slotpay_${randomUUID()}`;
    await this.database.run(
      "INSERT INTO policy_slot_payments (id, household_id, adult_id, provider, order_id, amount_paise, currency, status, created_at) VALUES (?, ?, ?, 'razorpay', ?, ?, ?, 'created', ?)",
      [id, householdId, adultId, orderId, amountPaise, currency, this.clock().toISOString()]);
    return id;
  }

  async findOrder(householdId, orderId) {
    const row = await this.database.one(`SELECT ${ORDER_COLUMNS} FROM policy_slot_payments WHERE household_id = ? AND order_id = ?`, [householdId, orderId]);
    return row ? orderOf(row) : null;
  }

  /** created -> paid, once. Returns false when another request marked it first. */
  async markPaid({ id, paymentId }) {
    const result = await this.database.run(
      "UPDATE policy_slot_payments SET status = 'paid', payment_id = ?, paid_at = ? WHERE id = ? AND status = 'created'",
      [paymentId, this.clock().toISOString(), id]);
    return Number(result?.changes ?? result?.rowCount ?? 0) === 1;
  }

  // ---- Migration 075 (ADR 0042). Every household-facing statement filters on household_id; bounded, parameterised SQL only. ----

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
  async insertOrder({ id = newOrderRowId(), householdId, adultId, planId, orderId, amountPaise, currency }) {
    const at = this.clock().toISOString();
    const result = await this.database.run(
      `INSERT INTO policy_slot_payments (id, household_id, adult_id, provider, order_id, amount_paise, currency, status, plan_id, created_at, updated_at)
       VALUES (?, ?, ?, 'razorpay', ?, ?, ?, 'created', ?, ?, ?)
       ON CONFLICT (household_id, plan_id) WHERE status_rank = 0 AND superseded_at IS NULL DO NOTHING`,
      [id, householdId, adultId, orderId, amountPaise, currency, planId, at, at]);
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

  /** Locks the order whose paid payment id, or a payment id already recorded in its events, is this one. */
  async lockOrderByPaymentId(db, paymentId) {
    const row = await db.one(
      `SELECT ${ORDER_COLUMNS} FROM policy_slot_payments
       WHERE payment_id = ? OR id IN (SELECT order_row_id FROM payment_events WHERE payment_id = ? AND order_row_id IS NOT NULL)
       ORDER BY created_at LIMIT 1 FOR UPDATE`,
      [paymentId, paymentId]);
    return row ? orderOf(row) : null;
  }

  /** Adds a fact. ON CONFLICT DO NOTHING on either unique key; reports 'inserted' or 'duplicate'. */
  async insertEvent(db, event) {
    const result = await db.run(
      `INSERT INTO payment_events (id, household_id, order_row_id, provider_event_id, body_sha256, event_type, source, order_id, payment_id,
         amount_paise, currency, provider_status, error_code, received_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT DO NOTHING`,
      [event.id ?? `payevt_${randomUUID()}`, event.householdId ?? null, event.orderRowId ?? null, event.providerEventId, event.bodySha256 ?? null,
        event.eventType, event.source, event.orderId ?? null, event.paymentId ?? null, event.amountPaise ?? null,
        event.currency ?? null, event.providerStatus ?? null, event.errorCode ?? null, event.receivedAt ?? this.clock().toISOString()]);
    return changesOf(result) === 1 ? 'inserted' : 'duplicate';
  }

  /** All facts of one order, oldest first, bounded. */
  async listFacts(db, householdId, orderRowId, limit = 500) {
    return db.many(
      `SELECT provider_event_id, event_type, source, order_id, payment_id, amount_paise, currency, provider_status, error_code, received_at
       FROM payment_events WHERE household_id = ? AND order_row_id = ? ORDER BY received_at, id LIMIT ?`,
      [householdId, orderRowId, Math.min(Math.max(1, Number(limit) || 500), 1000)]);
  }

  /** Writes a derived status only if it does not lower the rank (the trigger refuses it as well). Returns true when a row changed. */
  async writeDerived(db, { id, householdId, status, rank, paymentId = null, paidAt = null, attemptedAt = null }) {
    const result = await db.run(
      `UPDATE policy_slot_payments SET status = ?, payment_id = COALESCE(payment_id, ?), paid_at = COALESCE(paid_at, ?),
         attempted_at = COALESCE(attempted_at, ?), updated_at = ?
       WHERE id = ? AND household_id = ? AND status_rank <= ?`,
      [status, paymentId, paidAt, attemptedAt, this.clock().toISOString(), id, householdId, rank]);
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
   * Open orders of every household, oldest first, for the operator reconcile script (P7) only. Deliberately not household scoped:
   * the script has no household and asks the provider about each order. Bounded at 100 per call.
   */
  async listOpenOrders(db, limit) {
    const rows = await db.many(
      `SELECT ${ORDER_COLUMNS} FROM policy_slot_payments WHERE status_rank = 0 AND superseded_at IS NULL ORDER BY created_at, id LIMIT ?`,
      [Math.min(Math.max(1, Number(limit) || 20), 100)]);
    return rows.map(orderOf);
  }
}

const changesOf = result => Number(result?.changes ?? result?.rowCount ?? 0);
const ORDER_COLUMNS = 'id, household_id, adult_id, order_id, payment_id, amount_paise, currency, status, status_rank, plan_id, superseded_at, paid_at, attempted_at';
const orderOf = row => ({
  id: row.id, householdId: row.household_id, adultId: row.adult_id, orderId: row.order_id, paymentId: row.payment_id, amountPaise: Number(row.amount_paise),
  currency: row.currency, status: row.status, statusRank: Number(row.status_rank), planId: row.plan_id,
  supersededAt: row.superseded_at, paidAt: row.paid_at, attemptedAt: row.attempted_at,
});
