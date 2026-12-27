import { randomUUID } from 'node:crypto';
import { householdLock } from '../database/postgres/locks.js';
import { AnalyticsOutboxRepository } from './analytics-outbox-repository.js';
import { resolveColumnCrypto } from '../security/column-crypto.js';
import { PROFILE_SOURCE } from './memory-erasure.js';
import { fail, requirePerson, requireScopedGrant, str } from './holdings-common.js';
import { ANSWER_CARD_LIMIT_CLASSES, ANSWER_CARD_VERDICTS } from '../../contracts/answer-card.js';
import { CHAT_ANSWER_FALLBACKS, CHAT_DECLINE_KINDS, CHAT_NPS_AFTER_ANSWERS } from '../../contracts/chat.js';
import { CHAT_SCHEMA_FIELDS } from '../../features/ai-analysis/gateway-contract.js';
import { CONDITION_DECLARATION_KINDS } from '../../features/insurance-rules/claim-route-inputs.js';
import { ERASED_NAME } from '../../contracts/data-lifecycle.js';
import { ANALYTICS_PURPOSE } from '../../contracts/analytics-events.js';
import { CHAT_CONSENT_PURPOSE, chatScopeFor } from '../../contracts/data-purpose-registry.js';

// Chat v1 storage (migration 054): threads, turns and retrieval traces.
//
//   * Every read and write is scoped to a household the acting adult can see (requirePerson); a thread of another household answers the
//     same 404 as a missing one (CHAT_THREAD_NOT_FOUND). Content is sealed (AAD chat_turns.content_enc.<row id>, transcript_enc likewise).
//   * A turn and its trace are written together in one transaction under the household lock, so a thread never shows an answer without
//     the trace that explains it. Turn indexes are assigned inside that transaction.
//   * The voice fields (transcript, audio document) belong to a user turn of input kind voice. The audio document id is stored only when
//     the caller passes it, and the service passes it only under VOICE_AUDIO_RETAIN exactly "true".
//   * Rows are deleted, never redacted, on erasure (memory-erasure.js).
//   * An answer is stored only while everything it could have read still exists: the sources are listed before the turn reads anything
//     (getThread withSources) and listed again under the household lock, which every erasure and consent withdrawal also takes.

const TURNS = 'chat_turns';
const HISTORY_LIMIT = 8;
const ID_LIST = 200;
// The rows an answer can rest on whose removal is an erasure or a withdrawal. Facts, passages, digests and printed members hang on one of these.
// A declaration is listed with its revision: correcting one also removes the answers that used it.
// Analytics consent is left out: no answer is derived from it. A premium due is only ever deleted with its policy or its consent, so it needs no entry.
const SOURCES_SQL = `SELECT 'holding:' || id AS source FROM policy_holdings WHERE household_id = ?
  UNION ALL SELECT 'doc:' || id FROM document_uploads WHERE household_id = ? AND lifecycle_state IN ('active', 'quarantined')
  UNION ALL SELECT 'link:' || holding_id || ':' || document_id FROM holding_documents WHERE household_id = ?
  UNION ALL SELECT 'grant:' || id FROM consent_grants WHERE household_id = ? AND revoked_at IS NULL AND purpose <> ?
  UNION ALL SELECT 'member:' || id FROM household_members WHERE household_id = ? AND display_name <> ?
  UNION ALL SELECT 'decl:' || id || ':' || revision FROM member_declarations WHERE household_id = ?
  UNION ALL SELECT 'pay:' || id FROM premium_payments WHERE household_id = ?`;
// What a claim answer was computed from. It weighs every fact of its policies, not only the quoted ones, the owner's stored claim answers of the whole
// household, the people on the policies and every declared condition (the patient may be unknown, and another member's condition is a reason too). So its
// trace names the documents (`doc:`, linked now or only cited by a fact), the consents (`grant:`), the members and the declarations behind those rows.
// An owner-set cover kind has no consent column: PROFILE_SOURCE stands for every profile consent of the household, in one entry.
const CLAIM_SOURCES_SQL = `SELECT 'doc:' || document_id AS source FROM holding_documents WHERE household_id = ? AND holding_id = ANY(CAST(? AS text[]))
  UNION SELECT 'doc:' || source_document_id FROM household_memory_facts WHERE household_id = ? AND superseded_at IS NULL AND source_document_id IS NOT NULL
    AND (holding_id IS NULL OR holding_id = ANY(CAST(? AS text[])))
  UNION SELECT 'grant:' || consent_grant_id FROM household_memory_facts WHERE household_id = ? AND superseded_at IS NULL
    AND (holding_id IS NULL OR holding_id = ANY(CAST(? AS text[])) OR scope_key = 'claim')
  UNION SELECT 'grant:' || consent_grant_id FROM holding_members WHERE household_id = ? AND holding_id = ANY(CAST(? AS text[]))
  UNION SELECT 'member:' || member_id FROM holding_members WHERE household_id = ? AND holding_id = ANY(CAST(? AS text[])) AND member_id IS NOT NULL
  UNION SELECT '${PROFILE_SOURCE}' FROM policy_holdings WHERE household_id = ? AND id = ANY(CAST(? AS text[])) AND kind_source = 'owner'
  UNION SELECT 'decl:' || id FROM member_declarations WHERE household_id = ? AND kind = ANY(CAST(? AS text[]))`;
const notFound = () => fail('CHAT_THREAD_NOT_FOUND', 'The chat thread was not found.', 404);
const ids = (list, name) => {
  if (!Array.isArray(list) || list.length > ID_LIST || list.some(item => typeof item !== 'string' || item.length === 0 || item.length > 100)) throw fail('INVALID_REQUEST', `${name} is invalid.`, 400);
  return list;
};

// S5a outcome columns (migration 080). All three absent stores NULLs (older callers); a present but invalid value is refused here, so the
// database CHECK is never the first line of defence. The detail pairing repeats chat_turns_outcome_check.
function outcomeColumns({ verdict, fallbackKind, fallbackDetail }) {
  if (verdict === undefined && fallbackKind === undefined && fallbackDetail === undefined) return [null, null, null];
  const detail = fallbackDetail ?? null;
  const pairedDetail = fallbackKind === 'decline' ? CHAT_DECLINE_KINDS.includes(detail)
    : fallbackKind === 'invalid_schema' ? detail === null || CHAT_SCHEMA_FIELDS.includes(detail) : detail === null;
  if (!ANSWER_CARD_VERDICTS.includes(verdict) || !CHAT_ANSWER_FALLBACKS.includes(fallbackKind) || !pairedDetail) throw fail('INVALID_REQUEST', 'The turn outcome is invalid.', 400);
  return [verdict, fallbackKind, detail];
}

// #578 limit class (migration 090). Absent or null stores NULL. A class is valid only from the closed set and only on a covered / not_covered verdict
// (a limit answer rides one of those two), which repeats chat_turns_limit_class_check and chat_turns_limit_class_verdict_check.
function limitClassColumn({ limitClass, verdict }) {
  if (limitClass === undefined || limitClass === null) return null;
  if (!ANSWER_CARD_LIMIT_CLASSES.includes(limitClass) || !['covered', 'not_covered'].includes(verdict)) throw fail('INVALID_REQUEST', 'The turn outcome is invalid.', 400);
  return limitClass;
}

export class ChatRepository {
  constructor(database, { clock = () => new Date(), households, ...options } = {}) {
    if (!database || !households) throw new TypeError('A database and households are required.');
    this.database = database;
    this.clock = clock;
    this.households = households;
    this.crypto = resolveColumnCrypto(options);
    // Analytics consent is the legal basis for keeping feedback and NPS state, so the check runs here, inside the household-locked
    // transaction, and not in the service (a revoke that commits between a service check and the write would otherwise leave a row behind).
    this.analyticsConsent = new AnalyticsOutboxRepository(database, { clock });
  }

  #thread(row) { return Object.freeze({ id: row.id, householdId: row.household_id, holdingId: row.holding_id, createdAt: row.created_at, updatedAt: row.updated_at }); }

  async createThread({ householdId, adultId, holdingId = null }) {
    str(householdId, 'householdId'); str(adultId, 'adultId');
    const at = this.clock().toISOString();
    const db = this.database;
    return db.transaction(async () => {
      await requirePerson(this.households, householdId, adultId, { write: true });
      if (holdingId !== null && !(await db.one('SELECT id FROM policy_holdings WHERE id = ? AND household_id = ?', [str(holdingId, 'holdingId'), householdId]))) fail('HOLDING_NOT_FOUND', 'Holding not found.', 404);
      const id = `thread-${randomUUID()}`;
      await db.run('INSERT INTO chat_threads (id, household_id, holding_id, created_by_adult_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [id, householdId, holdingId, adultId, at, at]);
      return this.#thread({ id, household_id: householdId, holding_id: holdingId, created_at: at, updated_at: at });
    }, { locks: [householdLock(householdId)] });
  }

  async #sources(householdId) {
    const h = householdId;
    return (await this.database.many(SOURCES_SQL, [h, h, h, h, ANALYTICS_PURPOSE, h, ERASED_NAME, h, h])).map(row => row.source);
  }

  /**
   * The thread when the adult may read it (member of its household) or, with `write`, when that adult also created it; else the same 404 as a
   * missing thread. `withSources` adds `sources`, the
   * household's sources as they are now, for appendExchange: ask for it before the turn reads anything.
   */
  async getThread({ threadId, adultId, write = false, withSources = false }) {
    str(threadId, 'threadId'); str(adultId, 'adultId');
    const row = await this.database.one('SELECT * FROM chat_threads WHERE id = ?', [threadId]);
    if (!row) throw notFound();
    try { await requirePerson(this.households, row.household_id, adultId, { write }); } catch { throw notFound(); }
    // A turn is written (and earlier turns are read back as history) only by the adult who created the thread, as in storedAssistantTurns.
    if (write && row.created_by_adult_id !== adultId) throw notFound();
    if (!withSources) return this.#thread(row);
    // Without this list the answer could outlive its source, so an unreadable source table refuses the turn before anything is read, shown or stored.
    let sources;
    try { sources = await this.#sources(row.household_id); } catch { fail('DATABASE_UNAVAILABLE', 'The database is temporarily unavailable. Try again later.', 503); }
    return Object.freeze({ ...this.#thread(row), sources });
  }

  /**
   * Holding facts, conflicts and fact-derived passages are the owner's to read (same rule as GET /holdings/{id}/facts and
   * /conflicts: owner role only; audit F7). A member with a write role may chat but is answered without them.
   */
  async mayReadHoldingFacts({ householdId, adultId }) {
    str(householdId, 'householdId'); str(adultId, 'adultId');
    const roles = await this.households.listActiveRoles(householdId, adultId);
    return roles.some(item => item.role === 'owner');
  }

  /** The last few turns, oldest first, opened for the owning household's own prompt history (still gated before any provider). */
  async recentTurns({ householdId, threadId, limit = HISTORY_LIMIT }) {
    const rows = await this.database.many(`SELECT * FROM chat_turns WHERE household_id = ? AND thread_id = ? ORDER BY turn_index DESC LIMIT ?`, [householdId, threadId, Math.min(Math.max(limit, 1), 50)]);
    return rows.reverse().map(row => Object.freeze({ id: row.id, index: row.turn_index, role: row.role, text: this.crypto.open(TURNS, 'content_enc', row.id, row.content_enc), intent: row.intent, answerSource: row.answer_source }));
  }

  /**
   * Stored assistant turns after a marker, for the adult who created the thread (recovery of a stalled answer stream). One read, no
   * transaction, no lock. A missing thread, a thread of another household, a role that cannot write and a thread another adult created
   * all answer the same 404 CHAT_THREAD_NOT_FOUND. `after` is 'start' or the id of an assistant turn of this thread (else 404 CHAT_TURN_NOT_FOUND).
   * Rows are chosen by ids and index only; the sealed content is opened after the read and never appears in a WHERE.
   */
  async storedAssistantTurns({ threadId, adultId, after }) {
    str(threadId, 'threadId'); str(adultId, 'adultId'); str(after, 'after');
    const thread = await this.database.one('SELECT * FROM chat_threads WHERE id = ?', [threadId]);
    if (!thread) throw notFound();
    try { await requirePerson(this.households, thread.household_id, adultId, { write: true }); } catch { throw notFound(); }
    if (thread.created_by_adult_id !== adultId) throw notFound();
    let afterIndex = -1;
    if (after !== 'start') {
      const marker = await this.database.one(`SELECT turn_index FROM chat_turns WHERE id = ? AND household_id = ? AND thread_id = ? AND role = 'assistant'`, [after, thread.household_id, threadId]);
      if (!marker) throw fail('CHAT_TURN_NOT_FOUND', 'The chat turn was not found.', 404);
      afterIndex = marker.turn_index;
    }
    const rows = await this.database.many(`SELECT * FROM chat_turns WHERE role = 'assistant' AND household_id = ? AND thread_id = ? AND turn_index > ? ORDER BY turn_index ASC LIMIT 5`, [thread.household_id, threadId, afterIndex]);
    return rows.map(row => Object.freeze({ id: row.id, intent: row.intent, answerSource: row.answer_source, fallbackKind: row.fallback_kind, createdAt: row.created_at, text: this.crypto.open(TURNS, 'content_enc', row.id, row.content_enc) }));
  }

  /**
   * Writes the user turn, the assistant turn and the trace of one exchange atomically. `user`: { text, inputKind, audioDocumentId }.
   * `assistant`: { text, intent, answerSource, provider, model, redactedPromptHash, tokensIn, tokensOut, costPaise, latencyMs, verdict, fallbackKind, fallbackDetail, limitClass }
   * (verdict, fallbackKind and fallbackDetail are the closed outcome of migration 080; all absent stores NULLs. limitClass is 'applies' or 'none' from
   * migration 090 and needs a covered or not_covered verdict; absent stores NULL).
   * `trace`: { mode, holdingIds, factIds, chunkIds, conflictIds }. Resolves { userTurnId, assistantTurnId, traceId }.
   * A model-worded answer (answerSource 'model') needs `consent: { grantId, adultId }`: the chat grant (purpose, scope and recipient exact,
   * the adult's own) is re-checked FOR SHARE inside the transaction and stored on the assistant turn; a revoked grant writes nothing
   * (CONSENT_REQUIRED 403). Deterministic answers called no provider and need none.
   * `sources` (from getThread): when any of them is gone the turn is refused with the retryable CHAT_TURN_FAILED and nothing is written.
   * `trace.claimAnswer`: the answer was computed from the stored claim data, so its sources are added to the trace here, under the lock.
   */
  async appendExchange({ householdId, threadId, user, assistant, trace, consent = null, sources = null }) {
    str(householdId, 'householdId'); str(threadId, 'threadId');
    const db = this.database;
    const at = this.clock().toISOString();
    const inputKind = user.inputKind === 'voice' ? 'voice' : 'text';
    const outcome = [...outcomeColumns(assistant), limitClassColumn(assistant)];
    return db.transaction(async () => {
      const thread = await db.one('SELECT id FROM chat_threads WHERE id = ? AND household_id = ? FOR UPDATE', [threadId, householdId]);
      if (!thread) throw notFound();
      const holdingIds = ids(trace.holdingIds ?? [], 'holdingIds');
      const claimSources = trace.claimAnswer !== true ? [] : (await db.many(CLAIM_SOURCES_SQL, [...Array.from({ length: 6 }, () => [householdId, holdingIds]).flat(), householdId, CONDITION_DECLARATION_KINDS])).map(row => row.source);
      const chunkIds = [...new Set([...(trace.chunkIds ?? []), ...claimSources])];
      const modelled = assistant.answerSource === 'model';
      if (modelled) await requireScopedGrant(db, { householdId, grantId: consent?.grantId, purpose: CHAT_CONSENT_PURPOSE, subjectAdultId: consent?.adultId ?? null, scope: chatScopeFor(consent?.provider ?? assistant.provider ?? 'anthropic'), now: at, lock: true });
      // After the consent check, so a withdrawn chat consent keeps its own error.
      if (sources !== null) {
        const current = new Set(await this.#sources(householdId));
        if (sources.some(source => !current.has(source))) fail('CHAT_TURN_FAILED', 'The information behind this answer changed. Ask again.', 409);
      }
      const next = (await db.one('SELECT COALESCE(MAX(turn_index) + 1, 0)::int AS n FROM chat_turns WHERE household_id = ? AND thread_id = ?', [householdId, threadId])).n;
      const userId = `turn-${randomUUID()}`;
      const assistantId = `turn-${randomUUID()}`;
      const traceId = `trace-${randomUUID()}`;
      await db.run(`INSERT INTO chat_turns (id, household_id, thread_id, turn_index, role, input_kind, content_enc, transcript_enc, audio_document_id, created_at)
        VALUES (?, ?, ?, ?, 'user', ?, ?, ?, ?, ?)`, [userId, householdId, threadId, next, inputKind, this.crypto.seal(TURNS, 'content_enc', userId, user.text),
        inputKind === 'voice' ? this.crypto.seal(TURNS, 'transcript_enc', userId, user.text) : null, inputKind === 'voice' ? user.audioDocumentId ?? null : null, at]);
      await db.run(`INSERT INTO chat_turns (id, household_id, thread_id, turn_index, role, input_kind, content_enc, intent, answer_source, provider, model, redacted_prompt_hash,
          tokens_in, tokens_out, cost_paise, latency_ms, created_at, consent_grant_id, verdict, fallback_kind, fallback_detail, limit_class)
        VALUES (?, ?, ?, ?, 'assistant', 'text', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [assistantId, householdId, threadId, next + 1, this.crypto.seal(TURNS, 'content_enc', assistantId, assistant.text),
        assistant.intent ?? null, assistant.answerSource ?? null, assistant.provider ?? null, assistant.model ?? null, assistant.redactedPromptHash ?? null,
        assistant.tokensIn ?? 0, assistant.tokensOut ?? 0, assistant.costPaise ?? 0, assistant.latencyMs ?? 0, at, modelled ? consent.grantId : null, ...outcome]);
      await db.run(`INSERT INTO retrieval_traces (id, household_id, thread_id, turn_id, mode, holding_ids, fact_ids, chunk_ids, conflict_ids, created_at)
        VALUES (?, ?, ?, ?, ?, CAST(? AS text[]), CAST(? AS text[]), CAST(? AS text[]), CAST(? AS text[]), ?)`, [traceId, householdId, threadId, assistantId, trace.mode, holdingIds,
        ids(trace.factIds ?? [], 'factIds'), ids(chunkIds, 'chunkIds'), ids(trace.conflictIds ?? [], 'conflictIds'), at]);
      await db.run('UPDATE chat_threads SET updated_at = ? WHERE id = ?', [at, threadId]);
      return Object.freeze({ userTurnId: userId, assistantTurnId: assistantId, traceId });
    }, { locks: [householdLock(householdId)] });
  }

  /**
   * Thumbs feedback on one assistant turn (S5b, migration 081), owner only. A turn that is missing, is not an assistant turn, or is not the
   * adult's to rate (not an active owner of its household) answers the same 404, so the error never tells which. One row per turn, last write
   * wins: the same value and reasons again changes nothing (`changed: false`), so a resend is safe and sends no second analytics event.
   * `reasons` must already be validated by the caller; they are stored de-duplicated and sorted. Resolves { changed, row, verdict, fallbackKind }
   * where verdict and fallbackKind are the turn's stored outcome (null for a turn written before migration 080).
   */
  async setFeedback({ turnId, adultId, value, reasons = [], at = this.clock().toISOString() }) {
    str(turnId, 'turnId'); str(adultId, 'adultId');
    const db = this.database;
    const missing = () => fail('CHAT_TURN_NOT_FOUND', 'The chat turn was not found.', 404);
    // Only the household id is read outside the transaction: it is needed to take the household lock. Everything that decides the write
    // (turn still there, assistant role, owner role, analytics consent) is read again under that lock, so a household erasure or a consent
    // withdrawal that commits in between cannot leave a feedback row behind.
    const located = await db.one('SELECT household_id FROM chat_turns WHERE id = ?', [turnId]);
    if (!located) throw missing();
    const sorted = [...new Set(reasons)].sort();
    return db.transaction(async () => {
      const turn = await db.one('SELECT household_id, role, verdict, fallback_kind FROM chat_turns WHERE id = ?', [turnId]);
      if (!turn || turn.household_id !== located.household_id || turn.role !== 'assistant') throw missing();
      const roles = await this.households.listActiveRoles(turn.household_id, adultId);
      if (!roles.some(item => item.role === 'owner')) throw missing();
      if (!(await this.analyticsConsent.hasConsent(turn.household_id, db))) throw fail('CONSENT_REQUIRED', 'Analytics consent is required for feedback.', 403);
      const current = await db.one('SELECT * FROM chat_turn_feedback WHERE turn_id = ? FOR UPDATE', [turnId]);
      const outcome = { verdict: turn.verdict ?? null, fallbackKind: turn.fallback_kind ?? null };
      if (current && current.value === value && JSON.stringify([...current.reasons].sort()) === JSON.stringify(sorted)) return Object.freeze({ changed: false, row: current, householdId: turn.household_id, ...outcome });
      // adult_id is not in the DO UPDATE set: the first owner to rate stays the row's adult, because the scope trigger fixes the row's identity.
      const row = await db.one(`INSERT INTO chat_turn_feedback (turn_id, household_id, adult_id, value, reasons, created_at, updated_at)
        VALUES (?, ?, ?, ?, CAST(? AS text[]), ?, ?)
        ON CONFLICT (turn_id) DO UPDATE SET value = EXCLUDED.value, reasons = EXCLUDED.reasons, updated_at = EXCLUDED.updated_at
        RETURNING *`, [turnId, turn.household_id, adultId, value, sorted, at, at]);
      return Object.freeze({ changed: true, row, householdId: turn.household_id, ...outcome });
    }, { locks: [householdLock(located.household_id)] });
  }

  /**
   * Counts one answered turn for an owner adult (S5c) and, when `mayShow`, claims the one NPS prompt: the conditional UPDATE sets `shown_at` for
   * exactly one caller (the row lock serialises two concurrent third answers, and `shown_at IS NULL` lets only the first win), so "due" is true
   * once per adult. Without `mayShow` (no analytics consent) nothing is written at all: no counter grows without consent, so answers asked
   * before the grant do not count toward the threshold (accepted trade-off, #391). Consent is re-read under the household lock, so a revoke that commits after `mayShow` was computed leaves no row. The caller has already checked the adult is an owner (the scope trigger repeats it). Resolves { due }.
   */
  async noteAnsweredTurn({ householdId, adultId, mayShow, at = this.clock().toISOString() }) {
    str(householdId, 'householdId'); str(adultId, 'adultId');
    if (!mayShow) return Object.freeze({ due: false });
    const db = this.database;
    // `mayShow` was computed by the caller outside any transaction, so an analytics revoke can commit after it. Consent is read again under the
    // household lock, the same lock the revoke holds while it erases chat_nps_prompts, so no counter row can be recreated after an erasure.
    return db.transaction(async () => {
      if (!(await this.analyticsConsent.hasConsent(householdId, db))) return Object.freeze({ due: false });
      await db.run(`INSERT INTO chat_nps_prompts (adult_id, household_id, answered_count, created_at, updated_at) VALUES (?, ?, 1, ?, ?)
        ON CONFLICT (adult_id) DO UPDATE SET answered_count = chat_nps_prompts.answered_count + 1, updated_at = EXCLUDED.updated_at`, [adultId, householdId, at, at]);
      const shown = await db.one(`UPDATE chat_nps_prompts SET shown_at = ?, updated_at = ? WHERE adult_id = ? AND shown_at IS NULL AND answered_count >= ? RETURNING adult_id`,
        [at, at, adultId, CHAT_NPS_AFTER_ANSWERS]);
      return Object.freeze({ due: Boolean(shown) });
    }, { locks: [householdLock(householdId)] });
  }

  /**
   * Closes the NPS prompt of an adult: `how` is 'answered' or 'dismissed'. No row, or a prompt that was never shown, is CHAT_NPS_NOT_DUE (409).
   * The same outcome again is a replay ({ changed: false }); the other outcome after close is CHAT_NPS_CLOSED (409). The score is not an input here:
   * it is never stored.
   */
  async closeNps({ adultId, how, at = this.clock().toISOString() }) {
    str(adultId, 'adultId');
    const db = this.database;
    const notDue = () => fail('CHAT_NPS_NOT_DUE', 'No survey is waiting.', 409);
    // The household id is read first only to take the household lock; the row is read again under it.
    const located = await db.one('SELECT household_id FROM chat_nps_prompts WHERE adult_id = ?', [adultId]);
    if (!located) throw notDue();
    return db.transaction(async () => {
      const row = await db.one('SELECT * FROM chat_nps_prompts WHERE adult_id = ? FOR UPDATE', [adultId]);
      if (!row || !row.shown_at || row.household_id !== located.household_id) throw notDue();
      // An adult who is no longer an owner of the household cannot change its survey state.
      const roles = await this.households.listActiveRoles(row.household_id, adultId);
      if (!roles.some(item => item.role === 'owner')) throw notDue();
      if (!(await this.analyticsConsent.hasConsent(row.household_id, db))) throw fail('CONSENT_REQUIRED', 'Analytics consent is required for the survey.', 403);
      if (row.closed_how === how) return Object.freeze({ changed: false, householdId: row.household_id });
      if (row.closed_how) throw fail('CHAT_NPS_CLOSED', 'The survey is already closed.', 409);
      await db.run('UPDATE chat_nps_prompts SET closed_how = ?, closed_at = ?, updated_at = ? WHERE adult_id = ?', [how, at, at, adultId]);
      return Object.freeze({ changed: true, householdId: row.household_id });
    }, { locks: [householdLock(located.household_id)] });
  }

  /** Counts for a household (a test or operator read). */
  async counts({ householdId }) {
    const one = async table => (await this.database.one(`SELECT count(*)::int AS n FROM ${table} WHERE household_id = ?`, [householdId])).n;
    return { threads: await one('chat_threads'), turns: await one('chat_turns'), traces: await one('retrieval_traces') };
  }

  async trace({ householdId, turnId }) {
    const row = await this.database.one('SELECT * FROM retrieval_traces WHERE household_id = ? AND turn_id = ?', [householdId, turnId]);
    return row ? Object.freeze({ id: row.id, threadId: row.thread_id, turnId: row.turn_id, mode: row.mode, holdingIds: row.holding_ids, factIds: row.fact_ids, chunkIds: row.chunk_ids, conflictIds: row.conflict_ids }) : null;
  }
}
