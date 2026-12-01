import { randomUUID } from 'node:crypto';
import { householdLock } from '../database/postgres/locks.js';
import { fail, str } from './holdings-common.js';

// FSS handoff state (migration 068, ADR 0037, docs/reference/contracts/fss-handoff-v1.md): one task per holding handed to FSS, and the mapping of
// a holding to the FSS product it matched. Identifiers, closed enums, a counter and times only: never an insurer name, product name or UIN.
// Callers are jobs and the signed-notice receiver (no person behind them), so the household scope is the holding's own household, enforced
// by the migration's scope trigger. A repeated notice is idempotent; a final state never changes; an unknown request id is dropped.
//
// A holding may have SEVERAL rows over time (history, one per request id); at most one is open, and the LATEST row (created_at, id) is the holding's
// current handoff. A non-matched final state is not forever: redriveCandidates lists holdings whose latest row is non-matched and decided long enough
// ago (backoff 1, 3, 7, then 14 days by the count of non-matched rows; hard cap FSS_REDRIVE_MAX_ROWS rows), and queue({ supersede }) adds a NEW row
// (new request id) under the household lock, only when that decided row is still the latest. Old rows stay as history; nothing else is deleted.
//
// Serialisation: queue() and applyNotice() both run under the HOUSEHOLD lock (lock order: household, then row locks), so a redrive claim and a late
// notice for the same holding never interleave. A notice for a row that is NOT the holding's latest row and is 'failed' (a superseded row) is IGNORED,
// whatever its state: the newer row carries the holding forward, and a late 'matched' on the old row would otherwise leave matched + queued side by side
// (or a late accepted/working would break the one-open-row index). Simplest correct choice: FSS decides the newer request itself. recordSendFailure
// takes only a row lock (household lock is never taken after a row lock), so the order stays household -> row everywhere.

export const FSS_OPEN_STATES = Object.freeze(['queued', 'accepted', 'working']);
export const FSS_FINAL_STATES = Object.freeze(['matched', 'no_match', 'needs_review', 'unavailable', 'rights_blocked', 'failed']);
const FSS_NOTICE_STATES = Object.freeze(['accepted', 'working', 'matched', 'no_match', 'needs_review', 'unavailable', 'rights_blocked']);
export const FSS_MATCHED_BY = Object.freeze(['alias', 'uin', 'manual']);
export const FSS_CONFIDENCE = Object.freeze(['high', 'medium', 'low']);
export const FSS_MAX_ATTEMPTS = 3;
// Non-matched final states: FSS data changes (wording ingested, rights cleared, aliases added), so these are retried (redrive), never final forever.
export const FSS_REDRIVE_STATES = Object.freeze(['no_match', 'needs_review', 'unavailable', 'rights_blocked', 'failed']);
// Wait after a decision before the next handoff, by the number of non-matched rows the holding already has (1, 2, 3, then every 14 days).
export const FSS_REDRIVE_BACKOFF_DAYS = Object.freeze([1, 3, 7, 14]);
// Hard cap on handoff rows per holding; at the cap the redrive stops (counted as 'exhausted' in handoffCounts).
export const FSS_REDRIVE_MAX_ROWS = 8;
const DAY_MS = 86_400_000;
const REDRIVE_IN = FSS_REDRIVE_STATES.map(state => `'${state}'`).join(', ');
// Latest row of a holding: the one with the greatest (created_at, id), the same order forHolding uses.
const LATEST_ROW = `(SELECT latest.id FROM fss_handoffs latest WHERE latest.holding_id = holding.id ORDER BY latest.created_at DESC, latest.id DESC LIMIT 1)`;
// Holding, profile, document and consent that make a holding eligible to be handed to FSS (backfill and redrive share it). One `?`: the current time.
const ELIGIBLE_FROM = `FROM policy_holdings holding
      JOIN policy_profiles profile ON profile.id = holding.policy_profile_id AND profile.household_id = holding.household_id
      JOIN document_uploads document ON document.id = holding.document_id AND document.household_id = holding.household_id
      JOIN consent_grants consent ON consent.id = document.consent_grant_id`;
const ELIGIBLE_WHERE = `holding.status NOT IN ('uploaded', 'insurer_pending')
        AND profile.insurer_state = 'reported' AND profile.insurer_name_enc IS NOT NULL
        AND profile.policy_name_state = 'reported' AND profile.policy_name_enc IS NOT NULL
        AND document.lifecycle_state = 'active' AND document.malware_status IN ('clean', 'not_scanned_fixture')
        AND consent.purpose = 'document_processing' AND consent.revoked_at IS NULL
        AND (consent.expires_at IS NULL OR julianday(consent.expires_at) > julianday(CAST(? AS text)))`;
// A matched handoff whose pull never finished (its job died) is re-queued by the hourly poll, at most this many times (about three days), then
// the outcome 'pull_gave_up' stops it. These outcomes end the redrive: the pull is done or can never succeed (a gate no longer holds, a wrong version).
export const FSS_PULL_REDRIVE_MAX = 72;
export const FSS_PULL_TERMINAL_OUTCOMES = Object.freeze(['pulled', 'pack_not_available', 'version_mismatch', 'no_handoff_id', 'pull_gave_up']);
// last_outcome codes that may appear in the counts event: the send errors, the local send outcomes, the pull outcomes and the FSS reasons the contract
// names. Anything else (FSS may add reasons) is counted as 'other', so the event carries a closed vocabulary only.
export const FSS_COUNTED_OUTCOMES = Object.freeze(new Set([
  'auth_failed', 'conflict', 'disabled', 'endpoint_not_allowed', 'not_configured', 'not_found', 'no_usable_facts', 'rate_limited', 'request_invalid', 'request_rejected',
  'response_invalid', 'response_too_large', 'unavailable', 'doc_not_ready', 'names_missing', 'handoff_not_matched', 'resume_gave_up', 'send_error', ...FSS_PULL_TERMINAL_OUTCOMES, 'product_unknown', 'wording_missing',
]));
const REQUEST_ID = /^[A-Za-z0-9_-]{8,64}$/;
const FSS_ID = /^[A-Za-z0-9_.:-]{1,100}$/;
const OUTCOME = /^[a-z][a-z0-9_]{1,59}$/;
const invalid = message => fail('INVALID_REQUEST', message, 400);

export class FssHandoffRepository {
  constructor(database, { clock = () => new Date() } = {}) {
    if (!database) throw new TypeError('A database is required.');
    this.database = database;
    this.clock = clock;
  }

  #dto(row) {
    return row ? Object.freeze({
      id: row.id, householdId: row.household_id, holdingId: row.holding_id, requestId: row.request_id, fssHandoffId: row.fss_handoff_id,
      versionId: row.fss_version_id, state: row.state, attempts: row.attempts, pullAttempts: row.pull_attempts, lastOutcome: row.last_outcome,
      createdAt: row.created_at, updatedAt: row.updated_at, decidedAt: row.decided_at,
    }) : null;
  }

  /**
   * Queues a handoff for a holding, or returns the open one (at most one open handoff per holding). Resolves { handoff, created }.
   * `onlyIfNone` (the backfill): no new handoff when the holding has ANY handoff row, open or decided; checked under the household lock, so two
   * pollers working from the same stale list never hand one holding off twice, and a decided holding (matched, no_match, failed) is never re-sent.
   * `supersede` (the redrive; a decided row's id): a new handoff only when that row is STILL the holding's latest row and still a non-matched
   * final state, checked under the household lock, so two pollers never queue twice and a late notice that matched it is respected.
   * `afterInsert(handoff)` runs INSIDE the same transaction, only when a row was created (the outbox hook: the send job is enqueued here, so a crash
   * can never leave a queued handoff without its job). If it throws, the new row rolls back too.
   */
  async queue({ householdId, holdingId, onlyIfNone = false, supersede = null, afterInsert = null }) {
    str(householdId, 'householdId'); str(holdingId, 'holdingId');
    const db = this.database;
    const at = this.clock().toISOString();
    return db.transaction(async () => {
      const open = await db.one(`SELECT * FROM fss_handoffs WHERE holding_id = ? AND household_id = ? AND state IN ('queued', 'accepted', 'working')`, [holdingId, householdId]);
      if (open) return { handoff: this.#dto(open), created: false };
      if (onlyIfNone || supersede) {
        const any = await db.one('SELECT * FROM fss_handoffs WHERE holding_id = ? AND household_id = ? ORDER BY created_at DESC, id DESC LIMIT 1 FOR UPDATE', [holdingId, householdId]);
        if (onlyIfNone && any) return { handoff: this.#dto(any), created: false };
        // No row at all (an erased holding) or a row that is no longer the decided latest: nothing to supersede. handoff is null when there is no row.
        if (supersede && (!any || any.id !== supersede || !FSS_REDRIVE_STATES.includes(any.state))) return { handoff: this.#dto(any), created: false };
      }
      const id = `fssh-${randomUUID()}`;
      try {
        await db.run(`INSERT INTO fss_handoffs (id, household_id, holding_id, request_id, state, attempts, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', 0, ?, ?)`,
          [id, householdId, holdingId, `req-${randomUUID()}`, at, at]);
      } catch (error) {
        if (/fss row must name a holding/.test(String(error?.message))) fail('HOLDING_NOT_FOUND', 'Holding not found.', 404);
        throw error;
      }
      const handoff = this.#dto(await db.one('SELECT * FROM fss_handoffs WHERE id = ?', [id]));
      if (typeof afterInsert === 'function') await afterInsert(handoff);
      return { handoff, created: true };
    }, { locks: [householdLock(householdId)] });
  }

  async byRequestId(requestId) {
    if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId)) return null;
    return this.#dto(await this.database.one('SELECT * FROM fss_handoffs WHERE request_id = ?', [requestId]));
  }

  async forHolding(holdingId) {
    str(holdingId, 'holdingId');
    return this.#dto(await this.database.one('SELECT * FROM fss_handoffs WHERE holding_id = ? ORDER BY created_at DESC, id DESC LIMIT 1', [holdingId]));
  }

  /** A send that FSS accepted (create answered 202 or 200): the FSS handoff id and the state FSS reported. Only moves a queued handoff forward. */
  async recordAccepted({ requestId, fssHandoffId, state }) {
    if (!FSS_ID.test(String(fssHandoffId ?? '')) || !['accepted', 'working'].includes(state)) invalid('fssHandoffId or state is invalid.');
    const at = this.clock().toISOString();
    const changed = await this.database.run(`UPDATE fss_handoffs SET fss_handoff_id = ?, state = ?, updated_at = ? WHERE request_id = ? AND state = 'queued'`, [fssHandoffId, state, at, requestId]);
    return changed.changes > 0;
  }

  /**
   * Holdings that never got a handoff (created before FSS_HANDOFF_ENABLED, or whose queue step failed), for the hourly backfill. Ids only, oldest
   * first, at most `limit`. Eligible: the owner confirmed both names (state 'reported' and a sealed value present; the sealed values are never read
   * or searched here), the holding is past insurer_pending, its document is active and clean, and the document's processing consent is current
   * (the same test as HoldingPipelineRepository.readableDocuments). No fss_handoffs row of any state: a decided holding is never handed off again.
   * Reads only; the claim is the insert in queue({ onlyIfNone }) under the household lock. An erased holding has no row, so it is never seen.
   */
  async backfillCandidates({ limit = 20 }) {
    const rows = await this.database.many(`SELECT holding.id AS holding_id, holding.household_id, holding.document_id, document.consent_grant_id
      ${ELIGIBLE_FROM}
      WHERE ${ELIGIBLE_WHERE}
        AND NOT EXISTS (SELECT 1 FROM fss_handoffs handoff WHERE handoff.holding_id = holding.id)
      ORDER BY holding.created_at ASC, holding.id ASC LIMIT ?`, [this.clock().toISOString(), Math.min(Math.max(limit, 1), 100)]);
    return rows.map(row => Object.freeze({ householdId: row.household_id, holdingId: row.holding_id, documentId: row.document_id, consentGrantId: row.consent_grant_id }));
  }

  /**
   * Holdings whose LATEST handoff is a non-matched final state, decided long enough ago, for the hourly redrive. Ids only, oldest decision first, at
   * most `limit`. Backoff by the holding's count of non-matched rows: 1 day, 3, 7, then 14 days since decided_at; a holding at FSS_REDRIVE_MAX_ROWS
   * rows is never listed, nor is one that has any matched row (an older row a late notice matched; its link stands). Same eligibility as backfillCandidates (names confirmed, past insurer_pending, active clean document, current consent).
   * Reads only; the claim is queue({ supersede: decidedId }) under the household lock. Resolves { householdId, holdingId, documentId, consentGrantId, decidedId }.
   */
  async redriveCandidates({ limit = 20 }) {
    const now = this.clock().getTime();
    const cutoffs = FSS_REDRIVE_BACKOFF_DAYS.map(days => new Date(now - days * DAY_MS).toISOString());
    const rows = await this.database.many(`SELECT holding.id AS holding_id, holding.household_id, holding.document_id, document.consent_grant_id, latest.id AS decided_id
      ${ELIGIBLE_FROM}
      JOIN fss_handoffs latest ON latest.id = ${LATEST_ROW}
      WHERE ${ELIGIBLE_WHERE}
        AND latest.state IN (${REDRIVE_IN}) AND latest.decided_at IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM fss_handoffs matched WHERE matched.holding_id = holding.id AND matched.state = 'matched')
        AND (SELECT count(*) FROM fss_handoffs total WHERE total.holding_id = holding.id) < ?
        AND latest.decided_at <= CASE (SELECT count(*) FROM fss_handoffs bad WHERE bad.holding_id = holding.id AND bad.state IN (${REDRIVE_IN}))
          WHEN 1 THEN ? WHEN 2 THEN ? WHEN 3 THEN ? ELSE ? END
      ORDER BY latest.decided_at ASC, holding.id ASC LIMIT ?`,
    [new Date(now).toISOString(), FSS_REDRIVE_MAX_ROWS, ...cutoffs, Math.min(Math.max(limit, 1), 100)]);
    return rows.map(row => Object.freeze({ householdId: row.household_id, holdingId: row.holding_id, documentId: row.document_id, consentGrantId: row.consent_grant_id, decidedId: row.decided_id }));
  }

  /**
   * Counts for the poll's observability event, no ids: handoff rows by state and last_outcome (closed codes; unknown ones count as 'other'), and `exhausted`, the holdings whose
   * latest row is non-matched and that sit at the row cap (the redrive stopped for them). Resolves { byState: [{ state, outcome, count }], exhausted }.
   */
  async handoffCounts() {
    const rows = await this.database.many('SELECT state, last_outcome, count(*) AS count FROM fss_handoffs GROUP BY state, last_outcome ORDER BY state, last_outcome');
    const capped = await this.database.one(`SELECT count(*) AS count FROM fss_handoffs latest
      WHERE latest.id = (SELECT x.id FROM fss_handoffs x WHERE x.holding_id = latest.holding_id ORDER BY x.created_at DESC, x.id DESC LIMIT 1)
        AND latest.state IN (${REDRIVE_IN}) AND (SELECT count(*) FROM fss_handoffs total WHERE total.holding_id = latest.holding_id) >= ?
        AND NOT EXISTS (SELECT 1 FROM fss_handoffs matched WHERE matched.holding_id = latest.holding_id AND matched.state = 'matched')`, [FSS_REDRIVE_MAX_ROWS]);
    const merged = new Map();
    for (const row of rows) {
      const outcome = row.last_outcome === null || row.last_outcome === undefined ? null : (FSS_COUNTED_OUTCOMES.has(row.last_outcome) ? row.last_outcome : 'other');
      const key = `${row.state}|${outcome}`;
      merged.set(key, { state: row.state, outcome, count: (merged.get(key)?.count ?? 0) + Number(row.count) });
    }
    return { byState: [...merged.values()], exhausted: Number(capped?.count ?? 0) };
  }

  /**
   * Claims 'queued' handoffs untouched since `olderThanIso`, for the poll to give a send job again (a crash, a dead job or a legacy row can leave a
   * queued row with no job; the send job's dedupe key keeps a live job from doubling). One statement per step, FOR UPDATE SKIP LOCKED; a claimed row's
   * updated_at moves to now (it leaves the window) and its attempts goes up by one, so a row whose jobs keep dying is not resumed forever: a row already at
   * FSS_MAX_ATTEMPTS is not claimed but marked 'failed' (outcome 'resume_gave_up'; the redrive asks again later). Resolves { claimed: [handoff], gaveUp: number }.
   */
  // Each resume claim counts an attempt (that is what caps a dead job), and a resumed send that fails counts another, so a resumed row gets
  // fewer FSS retries than a fresh one before it is 'failed'. Accepted: the redrive asks again after its backoff.
  async claimQueuedStale({ olderThanIso, limit = 20 }) {
    const at = this.clock().toISOString();
    const cap = Math.min(Math.max(limit, 1), 100);
    const gaveUp = await this.database.many(`UPDATE fss_handoffs SET state = 'failed', last_outcome = 'resume_gave_up', decided_at = ?, updated_at = ? WHERE id IN (
        SELECT id FROM fss_handoffs WHERE state = 'queued' AND updated_at <= ? AND attempts >= ? ORDER BY updated_at ASC LIMIT ? FOR UPDATE SKIP LOCKED
      ) RETURNING id`, [at, at, olderThanIso, FSS_MAX_ATTEMPTS, cap]);
    const rows = await this.database.many(`UPDATE fss_handoffs SET updated_at = ?, attempts = attempts + 1 WHERE id IN (
        SELECT id FROM fss_handoffs WHERE state = 'queued' AND updated_at <= ? AND attempts < ? ORDER BY updated_at ASC LIMIT ? FOR UPDATE SKIP LOCKED
      ) RETURNING *`, [at, olderThanIso, FSS_MAX_ATTEMPTS, cap]);
    return { claimed: rows.map(row => this.#dto(row)), gaveUp: gaveUp.length };
  }

  /**
   * A failed send: counts the attempt; the third failure marks the handoff 'failed' (the redrive asks again later). `final` marks it 'failed' at
   * once (a send that no job will retry: names missing, a permanent FSS error), so a queued row never waits for a job that is gone. Resolves the
   * new state or null.
   */
  async recordSendFailure({ requestId, outcome, final = false }) {
    if (!OUTCOME.test(String(outcome ?? ''))) invalid('outcome is invalid.');
    const at = this.clock().toISOString();
    const db = this.database;
    return db.transaction(async () => {
      const row = await db.one(`SELECT * FROM fss_handoffs WHERE request_id = ? AND state = 'queued' FOR UPDATE`, [requestId]);
      if (!row) return null;
      const attempts = Math.min(row.attempts + 1, FSS_MAX_ATTEMPTS);
      const failed = final || attempts >= FSS_MAX_ATTEMPTS;
      await db.run('UPDATE fss_handoffs SET attempts = ?, last_outcome = ?, state = ?, decided_at = ?, updated_at = ? WHERE id = ?',
        [attempts, outcome, failed ? 'failed' : 'queued', failed ? at : null, at, row.id]);
      return failed ? 'failed' : 'queued';
    });
  }

  /**
   * Applies a verified notice (or a poll answer). Resolves { result }: 'applied', 'duplicate' (same state again), 'ignored' (a final
   * state never changes, or the FSS handoff id differs from the stored one) or 'unknown' (no such request id: dropped, e.g. an erased holding).
   * `afterApply(handoff)` runs INSIDE the same transaction, right after the state row is written and only when it is 'applied' (the outbox hook:
   * the pull job is enqueued here, so a crash can never leave a matched handoff without its job). If it throws, the state change rolls back too.
   * `reason` (a closed FSS code, GET only) is kept as last_outcome of a non-matched final state.
   */
  async applyNotice({ requestId, fssHandoffId, state, versionId = null, reason = null, afterApply = null }) {
    if (!FSS_NOTICE_STATES.includes(state)) invalid('state is invalid.');
    if (!FSS_ID.test(String(fssHandoffId ?? '')) || (versionId !== null && !FSS_ID.test(String(versionId))) || (versionId !== null && state !== 'matched')) invalid('fssHandoffId or versionId is invalid.');
    const at = this.clock().toISOString();
    const db = this.database;
    // The household lock first (the holding's redrive claim takes it too), so the household is read before the transaction; the row is re-read under both locks.
    const owner = await db.one('SELECT household_id FROM fss_handoffs WHERE request_id = ?', [requestId]);
    if (!owner) return { result: 'unknown' };
    return db.transaction(async () => {
      const row = await db.one('SELECT * FROM fss_handoffs WHERE request_id = ? FOR UPDATE', [requestId]);
      if (!row) return { result: 'unknown' };
      if (row.fss_handoff_id && row.fss_handoff_id !== fssHandoffId) return { result: 'ignored' };
      if (row.state === state && (row.fss_version_id ?? null) === versionId) return { result: 'duplicate' };
      // A decided handoff never changes ('failed' is local: a late final notice may still decide it).
      if (FSS_FINAL_STATES.includes(row.state) && row.state !== 'failed') return { result: 'ignored' };
      // A failed row that a newer row superseded (the redrive) is history: a late notice for it, of any state, is a clean no-op (see the header).
      if (row.state === 'failed') {
        const latest = await db.one('SELECT id FROM fss_handoffs WHERE holding_id = ? AND household_id = ? ORDER BY created_at DESC, id DESC LIMIT 1', [row.holding_id, row.household_id]);
        if (latest && latest.id !== row.id) return { result: 'ignored' };
      }
      if (row.state === 'working' && state === 'accepted') return { result: 'ignored' };
      const final = FSS_FINAL_STATES.includes(state);
      const outcome = typeof reason === 'string' && OUTCOME.test(reason) && state !== 'matched' ? reason : row.last_outcome;
      await db.run('UPDATE fss_handoffs SET fss_handoff_id = ?, state = ?, fss_version_id = ?, last_outcome = ?, decided_at = ?, updated_at = ? WHERE id = ?',
        [fssHandoffId, state, versionId, outcome, final ? at : null, at, row.id]);
      const handoff = this.#dto(await db.one('SELECT * FROM fss_handoffs WHERE id = ?', [row.id]));
      if (typeof afterApply === 'function') await afterApply(handoff);
      return { result: 'applied', handoff };
    }, { locks: [householdLock(owner.household_id)] });
  }

  /**
   * Runs `work` in one transaction that holds the household lock (the lock order of every household write: household first). Used to check the
   * current consent and write the link atomically: a revocation takes the same lock, so it commits wholly before or wholly after.
   */
  async withHousehold(householdId, work) {
    str(householdId, 'householdId');
    return this.database.transaction(work, { locks: [householdLock(householdId)] });
  }

  /** Open handoffs FSS accepted but never reported on, oldest first, for the hourly poll. */
  async openForPoll({ olderThanIso, limit = 20 }) {
    const rows = await this.database.many(`SELECT * FROM fss_handoffs WHERE state IN ('accepted', 'working') AND updated_at <= ? ORDER BY updated_at ASC LIMIT ?`, [olderThanIso, Math.min(Math.max(limit, 1), 100)]);
    return rows.map(row => this.#dto(row));
  }

  /**
   * Claims open handoffs for one poller (hourly fallback). One statement: rows another poller holds locked are skipped (FOR UPDATE SKIP LOCKED) and
   * a claimed row's updated_at moves to now, so it leaves the poll window for an hour. Two machines polling at once never take the same handoff.
   * No transaction is held while FSS is called. A claim that finds FSS silent simply waits for the next hour, which is the poll cadence anyway.
   */
  async claimForPoll({ olderThanIso, limit = 20 }) {
    const at = this.clock().toISOString();
    const rows = await this.database.many(`UPDATE fss_handoffs SET updated_at = ? WHERE id IN (
        SELECT id FROM fss_handoffs WHERE state IN ('accepted', 'working') AND updated_at <= ? ORDER BY updated_at ASC LIMIT ? FOR UPDATE SKIP LOCKED
      ) RETURNING *`, [at, olderThanIso, Math.min(Math.max(limit, 1), 100)]);
    return rows.map(row => this.#dto(row)).sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));
  }

  /**
   * Claims matched handoffs whose pull never finished (the last outcome is not terminal) and that sat untouched since `olderThanIso`, for the hourly
   * poll to re-queue. One statement per step, FOR UPDATE SKIP LOCKED (two pollers never take the same row); a claimed row's updated_at moves to now and
   * its pull_attempts goes up by one. A row already at `maxAttempts` is not claimed: it is given up (outcome 'pull_gave_up', terminal). Resolves
   * { claimed: [handoff], gaveUp: number }.
   */
  async claimPullRedrive({ olderThanIso, limit = 20, maxAttempts = FSS_PULL_REDRIVE_MAX }) {
    const at = this.clock().toISOString();
    const cap = Math.min(Math.max(limit, 1), 100);
    const stuck = `state = 'matched' AND fss_version_id IS NOT NULL AND (last_outcome IS NULL OR last_outcome NOT IN (${FSS_PULL_TERMINAL_OUTCOMES.map(() => '?').join(', ')})) AND updated_at <= ?`;
    const terminal = [...FSS_PULL_TERMINAL_OUTCOMES];
    const gaveUp = await this.database.many(`UPDATE fss_handoffs SET last_outcome = 'pull_gave_up', updated_at = ? WHERE id IN (
        SELECT id FROM fss_handoffs WHERE ${stuck} AND pull_attempts >= ? ORDER BY updated_at ASC LIMIT ? FOR UPDATE SKIP LOCKED
      ) RETURNING id`, [at, ...terminal, olderThanIso, maxAttempts, cap]);
    const rows = await this.database.many(`UPDATE fss_handoffs SET updated_at = ?, pull_attempts = pull_attempts + 1 WHERE id IN (
        SELECT id FROM fss_handoffs WHERE ${stuck} AND pull_attempts < ? ORDER BY updated_at ASC LIMIT ? FOR UPDATE SKIP LOCKED
      ) RETURNING *`, [at, ...terminal, olderThanIso, maxAttempts, cap]);
    return { claimed: rows.map(row => this.#dto(row)), gaveUp: gaveUp.length };
  }

  /**
   * Claims matched handoffs whose pack was pulled (outcome 'pulled') a day or more ago, so the poll can check that the cached pack is still fresh
   * (the rights gate may have closed since). The claim moves updated_at to now: the same row is looked at once per window. SKIP LOCKED as above.
   */
  async claimPullRefresh({ olderThanIso, limit = 20 }) {
    const at = this.clock().toISOString();
    const rows = await this.database.many(`UPDATE fss_handoffs SET updated_at = ? WHERE id IN (
        SELECT id FROM fss_handoffs WHERE state = 'matched' AND fss_version_id IS NOT NULL AND last_outcome = 'pulled' AND updated_at <= ? ORDER BY updated_at ASC LIMIT ? FOR UPDATE SKIP LOCKED
      ) RETURNING *`, [at, olderThanIso, Math.min(Math.max(limit, 1), 100)]);
    return rows.map(row => this.#dto(row));
  }

  /** Stores the closed outcome of the last pull of a matched handoff's pack (nothing else changes). False when there is no such handoff. */
  async recordOutcome({ requestId, outcome }) {
    if (!OUTCOME.test(String(outcome ?? ''))) invalid('outcome is invalid.');
    // A finished pull clears the redrive counter (a later refresh that fails starts its own count).
    const changed = await this.database.run('UPDATE fss_handoffs SET last_outcome = ?, updated_at = ?, pull_attempts = CASE WHEN ? = \'pulled\' THEN 0 ELSE pull_attempts END WHERE request_id = ?', [outcome, this.clock().toISOString(), outcome, requestId]);
    return changed.changes > 0;
  }

  /** Records (or replaces) the mapping of a holding to the FSS product it matched. */
  async link({ householdId, holdingId, productId, versionId = null, matchedBy, confidence }) {
    str(householdId, 'householdId'); str(holdingId, 'holdingId');
    if (!FSS_ID.test(String(productId ?? '')) || (versionId !== null && !FSS_ID.test(String(versionId))) || !FSS_MATCHED_BY.includes(matchedBy) || !FSS_CONFIDENCE.includes(confidence)) invalid('The link is invalid.');
    const at = this.clock().toISOString();
    try {
      // A nested transaction is a savepoint: the scope trigger's failure rolls back only this statement, so an enclosing transaction stays usable.
      await this.database.transaction(() => this.database.run(`INSERT INTO holding_fss_links (holding_id, household_id, fss_product_id, fss_version_id, matched_by, confidence, matched_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (holding_id) DO UPDATE SET fss_product_id = EXCLUDED.fss_product_id, fss_version_id = EXCLUDED.fss_version_id, matched_by = EXCLUDED.matched_by, confidence = EXCLUDED.confidence, matched_at = EXCLUDED.matched_at
        WHERE holding_fss_links.household_id = EXCLUDED.household_id`, [holdingId, householdId, productId, versionId, matchedBy, confidence, at]));
    } catch (error) {
      if (/fss row must name a holding/.test(String(error?.message))) fail('HOLDING_NOT_FOUND', 'Holding not found.', 404);
      throw error;
    }
  }

  /** Removes the holding's link (household-scoped). True when a row was removed. Used when a gate withdraws the pack (404 on a re-pull). */
  async unlink({ householdId, holdingId }) {
    str(householdId, 'householdId'); str(holdingId, 'holdingId');
    return (await this.database.run('DELETE FROM holding_fss_links WHERE holding_id = ? AND household_id = ?', [holdingId, householdId])).changes > 0;
  }

  async linkFor(holdingId) {
    str(holdingId, 'holdingId');
    const row = await this.database.one('SELECT * FROM holding_fss_links WHERE holding_id = ?', [holdingId]);
    return row ? Object.freeze({ holdingId: row.holding_id, householdId: row.household_id, productId: row.fss_product_id, versionId: row.fss_version_id, matchedBy: row.matched_by, confidence: row.confidence, matchedAt: row.matched_at }) : null;
  }
}
