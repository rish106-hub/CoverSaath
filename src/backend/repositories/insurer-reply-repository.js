import { randomUUID } from 'node:crypto';
import { householdLock } from '../database/postgres/locks.js';
import { resolveColumnCrypto } from '../security/column-crypto.js';
import { maskReplyText } from '../../features/insurer-reply/index.js';
import { SETUP_CONSENT_REQUEST } from '../../contracts/holding-setup.js';
import { fail, invalid, isDay, requireCollectionGrant, requirePerson, str } from './holdings-common.js';

// Insurer replies (migration 083, ADR 0047): the text an owner pastes from their insurer's e-mail reply to a Depends answer. The question copy and
// the reply text are health or policy content: sealed (AAD insurer_replies.<column>.<row id>), opened only here, and NEVER searched in SQL.
// The reply is masked (src/features/insurer-reply/mask.js) before it is sealed. Provenance is always user_pasted and status extracted_unverified:
// a reply never backs a verdict. Every read and write is the household OWNER's own; anyone else gets the same 404 as a missing reply. A write
// is made under the owner's profile_intake grant, re-checked FOR SHARE inside the transaction under the household lock, so a concurrent revoke
// waits for the commit (and erases the row) or refuses the write. Audit events are counts-only (ids and the masked count, never text).

const TABLE = 'insurer_replies';
export const INSURER_REPLY_HOUSEHOLD_LIMIT = 50;
const MAX_QUESTION_CHARS = 2000;
const notFound = () => fail('INSURER_REPLY_NOT_FOUND', 'Insurer reply not found.', 404);

// Exact-match form of a question for the keyless fallback: NFKC, lower case, spaces collapsed, trailing ?.! and spaces removed. No fuzzy match.
export const normaliseQuestion = text => String(text ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim().replace(/[?.!\s]+$/, '');

export class InsurerReplyRepository {
  constructor(database, { clock = () => new Date(), audit = null, households, ...options } = {}) {
    if (!database || !households) throw new TypeError('A database and households are required.');
    this.database = database;
    this.clock = clock;
    this.audit = audit;
    this.households = households;
    this.crypto = resolveColumnCrypto(options);
  }

  #dto(row) {
    return {
      id: row.id, householdId: row.household_id, holdingId: row.holding_id, sourceTurnId: row.source_turn_id, memberIds: row.member_ids, topicKeys: row.topic_keys,
      provenance: row.provenance, status: row.status, question: this.crypto.open(TABLE, 'question_enc', row.id, row.question_enc),
      replyText: this.crypto.open(TABLE, 'reply_text_enc', row.id, row.reply_text_enc), receivedOn: row.received_on, maskedCount: row.masked_count, createdAt: row.created_at,
    };
  }

  // The acting adult must be an active owner; a stranger gets the household 404, a non-owner member the reply 404 (one shape for "not yours").
  async #owner(householdId, adultId, { write = false } = {}) {
    const role = await requirePerson(this.households, householdId, adultId, { write });
    if (role.role !== 'owner') notFound();
  }

  /**
   * Masks, seals and stores one reply. `topicKeys` and `memberIds` come from the caller (pickTopicKeys and the turn's trace). With
   * `replaceSourceTurn`, an existing reply of the same source turn is deleted in the same transaction (a second paste replaces the first).
   * Throws INSURER_REPLY_UNSAFE (400, text still unsafe after masking), INSURER_REPLY_LIMIT (409), CONSENT_REQUIRED (403), INVALID_REQUEST (400).
   */
  async create({ householdId, adultId, holdingId, sourceTurnId = null, memberIds = [], topicKeys, question, replyText, receivedOn = null, consentGrantId, replaceSourceTurn = false }) {
    str(holdingId, 'holdingId', 100);
    str(question, 'question', MAX_QUESTION_CHARS);
    if (sourceTurnId !== null) str(sourceTurnId, 'sourceTurnId', 100);
    if (receivedOn !== null && !isDay(receivedOn)) invalid('receivedOn is invalid.');
    if (!Array.isArray(topicKeys) || !Array.isArray(memberIds)) invalid('topicKeys and memberIds are invalid.');
    // A trace cites members as `member:<id>`; member erasure matches the plain id, so the prefix is stripped here and any other colon is refused.
    const plainMemberIds = memberIds.map(id => (typeof id === 'string' ? id.replace(/^member:/, '') : id));
    if (plainMemberIds.some(id => typeof id !== 'string' || !id || id.includes(':'))) fail('INSURER_REPLY_INVALID', 'memberIds are invalid.', 400);
    const masked = maskReplyText(replyText);
    const db = this.database;
    const at = this.clock().toISOString();
    return db.transaction(async () => {
      await this.#owner(householdId, adultId, { write: true });
      await requireCollectionGrant(db, { householdId, grantId: consentGrantId, purpose: 'profile_intake', subjectAdultId: adultId, scope: SETUP_CONSENT_REQUEST.scopes[0], now: at, lock: true });
      if (replaceSourceTurn && sourceTurnId !== null) await db.run(`DELETE FROM ${TABLE} WHERE household_id = ? AND source_turn_id = ?`, [householdId, sourceTurnId]);
      const { n } = await db.one(`SELECT count(*) AS n FROM ${TABLE} WHERE household_id = ?`, [householdId]);
      if (Number(n) >= INSURER_REPLY_HOUSEHOLD_LIMIT) fail('INSURER_REPLY_LIMIT', 'This household has reached the limit of saved insurer replies.', 409);
      const rowId = `irep-${randomUUID()}`;
      try {
        await db.run(`INSERT INTO ${TABLE} (id, household_id, holding_id, source_turn_id, member_ids, topic_keys, provenance, status, question_enc, reply_text_enc, received_on, masked_count, consent_grant_id, created_by_adult_id, created_at)
          VALUES (?, ?, ?, ?, CAST(? AS text[]), CAST(? AS text[]), 'user_pasted', 'extracted_unverified', ?, ?, ?, ?, ?, ?, ?)`,
        [rowId, householdId, holdingId, sourceTurnId, plainMemberIds, topicKeys, this.crypto.seal(TABLE, 'question_enc', rowId, question), this.crypto.seal(TABLE, 'reply_text_enc', rowId, masked.text), receivedOn, masked.maskedCount, consentGrantId, adultId, at]);
      } catch (error) {
        if (/insurer reply must match/.test(String(error?.message))) notFound();
        if (/insurer_replies_one_per_turn/.test(String(error?.message)) || (error?.code === '23505' && /one_per_turn/.test(String(error?.constraint ?? error?.cause?.constraint ?? '')))) fail('INSURER_REPLY_DUPLICATE', 'This answer already has a saved insurer reply.', 409);
        throw error;
      }
      await this.audit?.append({ householdId, actorType: 'adult_user', actorId: adultId, action: 'insurer_reply.created', resourceType: 'insurer_reply', resourceId: rowId, payload: { maskedCount: masked.maskedCount } });
      return this.#dto(await db.one(`SELECT * FROM ${TABLE} WHERE id = ?`, [rowId]));
    }, { locks: [householdLock(householdId)] });
  }

  /** The owner's replies, newest first (at most the household limit). */
  async list({ householdId, adultId }) {
    await this.#owner(householdId, adultId);
    const rows = await this.database.many(`SELECT * FROM ${TABLE} WHERE household_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`, [householdId, INSURER_REPLY_HOUSEHOLD_LIMIT]);
    return rows.map(row => this.#dto(row));
  }

  /** The reply attached to a source turn, or null. */
  async forTurn({ householdId, adultId, sourceTurnId }) {
    await this.#owner(householdId, adultId);
    const row = await this.database.one(`SELECT * FROM ${TABLE} WHERE household_id = ? AND source_turn_id = ?`, [householdId, str(sourceTurnId, 'sourceTurnId', 100)]);
    return row ? this.#dto(row) : null;
  }

  /**
   * The newest reply of the holding that matches the question, or null; never throws for "none", and a non-owner gets null. Two deterministic steps,
   * both on plain columns: (1) the holding and at least one shared topic key; (2) only when the question has no topic keys, a reply of the holding
   * with no topic keys whose own question equals this one after normaliseQuestion (compared here after opening, never in SQL).
   */
  async latestFor({ householdId, adultId, holdingId, topicKeys = [], question = '' }) {
    try {
      await this.#owner(householdId, adultId);
    } catch {
      return null;
    }
    if (topicKeys.length > 0) {
      const row = await this.database.one(`SELECT * FROM ${TABLE} WHERE household_id = ? AND holding_id = ? AND topic_keys && CAST(? AS text[]) ORDER BY created_at DESC, id DESC LIMIT 1`, [householdId, holdingId, topicKeys]);
      return row ? this.#dto(row) : null;
    }
    const wanted = normaliseQuestion(question);
    if (!wanted) return null;
    const rows = await this.database.many(`SELECT * FROM ${TABLE} WHERE household_id = ? AND holding_id = ? AND cardinality(topic_keys) = 0 ORDER BY created_at DESC, id DESC LIMIT ?`, [householdId, holdingId, INSURER_REPLY_HOUSEHOLD_LIMIT]);
    for (const row of rows) {
      const reply = this.#dto(row);
      if (normaliseQuestion(reply.question) === wanted) return reply;
    }
    return null;
  }

  /** Owner deletes one reply (both sealed columns go with the row). Counts-only audit. */
  async delete({ householdId, adultId, replyId }) {
    const db = this.database;
    return db.transaction(async () => {
      await this.#owner(householdId, adultId, { write: true });
      const removed = await db.run(`DELETE FROM ${TABLE} WHERE id = ? AND household_id = ?`, [str(replyId, 'replyId', 100), householdId]);
      if (removed.changes === 0) notFound();
      await this.audit?.append({ householdId, actorType: 'adult_user', actorId: adultId, action: 'insurer_reply.deleted', resourceType: 'insurer_reply', resourceId: replyId, payload: {} });
      return { deleted: true };
    }, { locks: [householdLock(householdId)] });
  }
}
