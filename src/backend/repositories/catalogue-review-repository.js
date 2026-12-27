import { createHash, randomUUID } from 'node:crypto';
import { householdLock } from '../database/postgres/locks.js';
import { AuditRepository } from './audit-repository.js';
import { resolveColumnCrypto } from '../security/column-crypto.js';

// Reviewed facts and reviewer grants for the decision catalogue (PostgreSQL 013, 014).
// Reviews are immutable; a later review of the same fact supersedes an earlier one when read. Erasure deletes them
// (ClauseRepository.eraseDerived and a document trigger). Audit payloads carry ids, decision and counts, never fact values.
// Every write runs in one transaction holding the household advisory lock first (S3.2 design, section 3), so grant
// checks, writes and the household audit chain are serialised per household.

export const REVIEW_DECISIONS = Object.freeze(['accepted', 'rejected', 'disputed']);
export const REVIEW_REASON_CODES = Object.freeze(['matches_clause', 'does_not_match_clause', 'clause_ambiguous', 'other_source_conflicts', 'wrong_policy_or_person']);

function coded(code, message, statusCode) { return Object.assign(new Error(message), { code, statusCode }); }
const invalid = message => coded('CATALOGUE_REVIEW_INVALID', message, 400);
const grantNotFound = () => coded('CATALOGUE_REVIEWER_GRANT_NOT_FOUND', 'Reviewer grant not found.', 404);
const notAuthorised = () => coded('REVIEWER_NOT_AUTHORISED', 'The caller is not an active reviewer for this household.', 403);
export const MAX_INDEPENDENT_GRANT_DAYS = 30;
const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const str = (value, name, max = 256) => {
  if (typeof value !== 'string' || !value || value.length > max) throw invalid(`${name} is invalid.`);
  return value;
};

export class CatalogueReviewRepository {
  /** @param database the async database interface (postgres/db.js createDatabase). */
  constructor(database, { clock = () => new Date(), audit = null, ...options } = {}) {
    if (!database || typeof database !== 'object') throw new TypeError('A database is required.');
    this.database = database;
    this.clock = clock;
    this.audit = audit ?? new AuditRepository(database, { clock });
    // The reviewed fact value is sealed and opened in the DTO.
    this.crypto = resolveColumnCrypto(options);
  }

  // The audit append inside `work` takes the same household lock again (re-entrant within one transaction).
  #atomic(householdId, work) {
    return this.database.transaction(work, { locks: [householdLock(householdId)] });
  }

  // A grant is live only while it is active and unexpired. A grant with no expiry is live for a household confirmer (their
  // authority ends with their household role) and never for an independent reviewer: that kind must be temporary.
  #live(row) {
    if (!row || row.status !== 'active') return false;
    if (row.expires_at == null) return row.kind !== 'independent_reviewer';
    return Date.parse(row.expires_at) > this.clock().getTime();
  }

  // Runs inside the caller's household transaction.
  async #grant(householdId, adultUserId, kind, grantedBy, actorType, { caseId = null, expiresAt = null } = {}) {
    const db = this.database;
    const at = this.clock().toISOString();
    const existing = await db.one('SELECT * FROM catalogue_reviewer_grants WHERE household_id = ? AND adult_user_id = ? AND kind = ?', [householdId, adultUserId, kind]);
    if (existing && this.#live(existing) && kind === 'household_confirmer') return existing;
    let id = existing?.id;
    if (existing) {
      await db.run("UPDATE catalogue_reviewer_grants SET status = 'active', revoked_at = NULL, granted_by = ?, expires_at = ?, case_id = ?, granted_at = ? WHERE id = ?", [grantedBy, expiresAt, caseId, at, id]);
    } else {
      id = `crg-${randomUUID()}`;
      await db.run(`INSERT INTO catalogue_reviewer_grants (id, household_id, adult_user_id, kind, status, granted_by, created_at, expires_at, case_id, granted_at)
        VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?)`, [id, householdId, adultUserId, kind, grantedBy, at, expiresAt, caseId, at]);
    }
    await this.audit.append({ householdId, caseId, actorType, actorId: grantedBy, action: existing ? 'catalogue_reviewer.regranted' : 'catalogue_reviewer.granted', resourceType: 'catalogue_reviewer_grant', resourceId: id, payload: { kind, expiresAt } });
    return db.one('SELECT * FROM catalogue_reviewer_grants WHERE id = ?', [id]);
  }

  // A role held now: active, started and not ended (the rule of HouseholdRepository.listActiveRoles). `role` null accepts any role.
  async #holdsRole(householdId, adultUserId, role = null) {
    const at = this.clock().toISOString();
    return Boolean(await this.database.one(`SELECT 1 FROM household_roles WHERE household_id = ? AND adult_user_id = ? AND status = 'active'
      AND (?::text IS NULL OR role = ?)
      AND (starts_at IS NULL OR julianday(starts_at) <= julianday(?))
      AND (ends_at IS NULL OR julianday(ends_at) > julianday(?)) LIMIT 1`, [householdId, adultUserId, role, role, at, at]));
  }

  /** The household owner designates a household adult. Self confirmation: its reviews never reach `proven`. */
  async grantHouseholdConfirmer({ householdId, adultUserId, grantedByAdultId }) {
    str(householdId, 'householdId'); str(adultUserId, 'adultUserId'); str(grantedByAdultId, 'grantedByAdultId');
    // The owner and target roles are read inside the write transaction.
    return this.#atomic(householdId, async () => {
      if (!await this.#holdsRole(householdId, grantedByAdultId, 'owner')) throw notAuthorised();
      if (!await this.#holdsRole(householdId, adultUserId)) throw invalid('adultUserId holds no active role in this household.');
      return this.#grant(householdId, adultUserId, 'household_confirmer', grantedByAdultId, 'adult_user');
    });
  }

  /**
   * The household owner ends a confirmer grant. Anyone else, and a grant that is missing, of another household, independent or
   * already revoked, gets the same 404. Independent grants are ended by operator tooling (revokeGrant).
   */
  async revokeHouseholdConfirmer({ householdId, grantId, revokedByAdultId }) {
    str(householdId, 'householdId'); str(grantId, 'grantId'); str(revokedByAdultId, 'revokedByAdultId');
    return this.#atomic(householdId, async () => {
      if (!await this.#holdsRole(householdId, revokedByAdultId, 'owner')) throw grantNotFound();
      const done = await this.database.run(`UPDATE catalogue_reviewer_grants SET status = 'revoked', revoked_at = ?
        WHERE id = ? AND household_id = ? AND kind = 'household_confirmer' AND status = 'active'`, [this.clock().toISOString(), grantId, householdId]);
      if (!(done.changes > 0)) throw grantNotFound();
      await this.audit.append({ householdId, actorType: 'adult_user', actorId: revokedByAdultId, action: 'catalogue_reviewer.revoked', resourceType: 'catalogue_reviewer_grant', resourceId: grantId });
      return { grantId, status: 'revoked' };
    });
  }

  /**
   * Operator tooling only: no route calls this. An independent reviewer is a person outside the household's own data, bound
   * to one case of that household and to a short window. A regrant replaces the case and the window.
   */
  async grantIndependentReviewer({ householdId, adultUserId, operatorId, caseId, expiresAt }) {
    str(householdId, 'householdId'); str(adultUserId, 'adultUserId'); str(operatorId, 'operatorId', 128); str(caseId, 'caseId');
    if (operatorId === adultUserId) throw invalid('An operator cannot grant themselves.');
    const now = this.clock().getTime();
    if (typeof expiresAt !== 'string' || !ISO_INSTANT.test(expiresAt) || !(Date.parse(expiresAt) > now)
      || Date.parse(expiresAt) > now + MAX_INDEPENDENT_GRANT_DAYS * 86_400_000) throw invalid(`expiresAt must be a future UTC instant within ${MAX_INDEPENDENT_GRANT_DAYS} days.`);
    const db = this.database;
    return this.#atomic(householdId, async () => {
      if (!(await db.one('SELECT 1 FROM service_cases WHERE id = ? AND household_id = ?', [caseId, householdId]))) throw invalid('caseId is not a case of this household.');
      // Independent means outside the household's own data: an adult with any role in this household is refused.
      if (await db.one('SELECT 1 FROM household_roles WHERE household_id = ? AND adult_user_id = ?', [householdId, adultUserId])) {
        throw invalid('A person with a role in this household cannot be its independent reviewer.');
      }
      return this.#grant(householdId, adultUserId, 'independent_reviewer', `operator:${operatorId}`.slice(0, 128), 'system', { caseId, expiresAt });
    });
  }

  async revokeGrant({ householdId, grantId, revokedBy = 'operator' }) {
    str(householdId, 'householdId'); str(grantId, 'grantId');
    const db = this.database;
    return this.#atomic(householdId, async () => {
      const at = this.clock().toISOString();
      const done = await db.run("UPDATE catalogue_reviewer_grants SET status = 'revoked', revoked_at = ? WHERE id = ? AND household_id = ? AND status = 'active'", [at, grantId, householdId]);
      if (done.changes > 0) await this.audit.append({ householdId, actorType: 'system', actorId: String(revokedBy).slice(0, 128), action: 'catalogue_reviewer.revoked', resourceType: 'catalogue_reviewer_grant', resourceId: grantId });
      return done.changes > 0;
    });
  }

  /**
   * The strongest live grant wins. Authority comes from this row, never from the request. Expiry, revocation and the case
   * binding are re-checked on every call. An independent grant answers only for the case it was issued for.
   */
  async activeGrant(householdId, adultUserId, caseId = null) {
    if (typeof householdId !== 'string' || typeof adultUserId !== 'string') return null;
    const rows = (await this.database.many("SELECT * FROM catalogue_reviewer_grants WHERE household_id = ? AND adult_user_id = ? AND status = 'active' ORDER BY created_at, id", [householdId, adultUserId]))
      .filter(row => this.#live(row) && (row.kind !== 'independent_reviewer' || (caseId != null && row.case_id === caseId)));
    return rows.find(row => row.kind === 'independent_reviewer') ?? rows[0] ?? null;
  }

  /**
   * @param review { householdId, caseId, reviewerAdultId, idempotencyKey, decision, reasonCode, documentId, sourceVersion,
   *                 clauseIds, sourceDigests, factKey, fact }
   * @returns the stored review plus `replayed`.
   */
  async record(review) {
    const householdId = str(review.householdId, 'householdId');
    const caseId = str(review.caseId, 'caseId');
    const key = str(review.idempotencyKey, 'idempotencyKey', 128);
    if (key.length < 8) throw invalid('idempotencyKey is invalid.');
    if (!REVIEW_DECISIONS.includes(review.decision)) throw invalid('decision is not supported.');
    if (!REVIEW_REASON_CODES.includes(review.reasonCode)) throw invalid('reasonCode is not supported.');
    str(review.reviewerAdultId, 'reviewerAdultId');
    const factJson = JSON.stringify(review.fact ?? null);
    if (factJson.length > 16000) throw invalid('The reviewed fact is too large to store.');
    const db = this.database;
    return this.#atomic(householdId, async () => {
      // The grant is read inside the write transaction, under the household lock revokeGrant also takes: a revocation or
      // expiry that lands first is seen, one that lands after leaves a review whose reviewer is no longer active.
      const grant = await this.activeGrant(householdId, review.reviewerAdultId, caseId);
      if (!grant) throw notAuthorised();
      const authority = grant.kind === 'independent_reviewer' ? 'independent' : 'household';
      const requestDigest = createHash('sha256').update(JSON.stringify([review.factKey, review.decision, review.reasonCode, review.sourceVersion, review.clauseIds, factJson, authority])).digest('hex');
      const prior = await db.one('SELECT * FROM catalogue_reviews WHERE household_id = ? AND case_id = ? AND idempotency_key = ?', [householdId, caseId, key]);
      if (prior) {
        if (prior.request_digest !== requestDigest || prior.reviewer_adult_id !== review.reviewerAdultId) throw coded('IDEMPOTENCY_CONFLICT', 'The idempotency key was used for a different review.', 409);
        return { ...this.#dto(prior), replayed: true };
      }
      const id = `crv-${randomUUID()}`;
      const at = this.clock().toISOString();
      await db.run(`INSERT INTO catalogue_reviews
        (id, household_id, case_id, grant_id, reviewer_adult_id, authority, decision, reason_code, idempotency_key, request_digest,
         document_id, source_version, clause_ids_json, source_digests_json, fact_key, fact_json, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, householdId, caseId, grant.id, review.reviewerAdultId, authority, review.decision, review.reasonCode, key, requestDigest,
        str(review.documentId, 'documentId'), str(review.sourceVersion, 'sourceVersion', 128), JSON.stringify(review.clauseIds ?? []),
        JSON.stringify(review.sourceDigests ?? []), str(review.factKey, 'factKey', 64), this.crypto.seal('catalogue_reviews', 'fact_json', id, factJson), at]);
      await this.audit.append({
        householdId, caseId, actorType: authority === 'independent' ? 'human_reviewer' : 'adult_user', actorId: review.reviewerAdultId, action: 'catalogue_review.recorded',
        resourceType: 'catalogue_review', resourceId: id, payload: { decision: review.decision, reasonCode: review.reasonCode, authority },
      });
      return { ...this.#dto(await db.one('SELECT * FROM catalogue_reviews WHERE id = ?', [id])), replayed: false };
    });
  }

  #dto(row) {
    return {
      reviewId: row.id, householdId: row.household_id, caseId: row.case_id, reviewerAdultId: row.reviewer_adult_id, authority: row.authority,
      decision: row.decision, reasonCode: row.reason_code, documentId: row.document_id, sourceVersion: row.source_version,
      clauseIds: JSON.parse(row.clause_ids_json), sourceDigests: JSON.parse(row.source_digests_json), factKey: row.fact_key,
      fact: JSON.parse(this.crypto.open('catalogue_reviews', 'fact_json', row.id, row.fact_json)), createdAt: row.created_at,
    };
  }

  /**
   * Per fact key one review is current: the strongest authority among reviews whose grant is still active, then the
   * latest. A household confirmation never supersedes an independent review. Reviews whose grant was revoked are
   * returned with `reviewerActive: false` and count for nothing.
   */
  async list({ householdId, caseId }) {
    // Insertion order breaks created_at ties (SQLite used rowid). A review is inserted under the household lock in the same
    // transaction as its `catalogue_review.recorded` audit event, so that event's identity id is the insertion order.
    const rows = await this.database.many(`SELECT review.*, reviewer_grant.status AS grant_status, reviewer_grant.kind AS grant_kind, reviewer_grant.expires_at AS grant_expires_at, reviewer_grant.case_id AS grant_case_id, reviewer_grant.granted_at AS grant_granted_at
      FROM catalogue_reviews review
      JOIN catalogue_reviewer_grants reviewer_grant ON reviewer_grant.id = review.grant_id
      LEFT JOIN audit_events recorded ON recorded.case_id = review.case_id AND recorded.household_id = review.household_id
        AND recorded.action = 'catalogue_review.recorded' AND recorded.resource_type = 'catalogue_review' AND recorded.resource_id = review.id
      WHERE review.household_id = ? AND review.case_id = ? ORDER BY review.created_at, recorded.id NULLS LAST, review.id`, [str(householdId, 'householdId'), str(caseId, 'caseId')]);
    const rank = row => (row.authority === 'independent' ? 2 : 1);
    // A review counts only while its reviewer's grant is live: not revoked, not expired, and (independent) still bound to this case.
    const live = row => this.#live({ status: row.grant_status, kind: row.grant_kind, expires_at: row.grant_expires_at })
      // An independent review counts only inside the grant window that is current now: a regrant does not revive older reviews.
      && (row.grant_kind !== 'independent_reviewer' || (row.grant_case_id === row.case_id && (row.grant_granted_at == null || row.created_at >= row.grant_granted_at)));
    for (const row of rows) row.reviewer_live = live(row);
    const winner = new Map();
    for (const row of rows) {
      if (!row.reviewer_live) continue;
      const held = winner.get(row.fact_key);
      if (!held || rank(row) >= rank(held)) winner.set(row.fact_key, row);
    }
    return rows.map(row => ({ ...this.#dto(row), reviewerActive: row.reviewer_live, superseded: row.reviewer_live && winner.get(row.fact_key)?.id !== row.id }));
  }
}
