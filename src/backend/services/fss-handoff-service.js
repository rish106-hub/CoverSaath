import { randomUUID } from 'node:crypto';
import { createHandoffClient, createInsuranceDataClient, handoffEnabled, verifyNotice, ReferenceDataError } from '../../integrations/index.js';
import { FSS_MAX_ATTEMPTS } from '../repositories/fss-handoff-repository.js';
import { chunkExport, EXPORT_TTL_MS } from './holding-product-service.js';
import { packCacheKey, signatureFor } from './reference-data-port.js';

// FSS handoff service (ADR 0037, docs/reference/contracts/fss-handoff-v1.md). Identifiers only leave this process: an opaque request id, the insurer and
// product name the owner confirmed, and the confirmed UIN (to FSS's server only). No document, person, policy number or text.
//
//   queueForHolding  after the product is confirmed: one open handoff per holding, one outbox job `holding.fss_handoff` per handoff. The row and the
//                    job are written in ONE transaction (repository.queue afterInsert): a failed enqueue rolls the row back, so a queued row never lacks its job.
//   send             JOB ONLY: posts the handoff to FSS (idempotent on the request id). Retryable failure -> counted, rethrown (queue backoff);
//                    after FSS_MAX_ATTEMPTS the handoff is 'failed'. A send no job will retry (names missing, a permanent FSS error) marks it 'failed' AT ONCE
//                    (last_outcome says why), never leaves it 'queued' without a job: the redrive below asks again later (names confirmed, FSS fixed).
//   receiveNotice    signed webhook: signature and replay window first, then an idempotent, monotonic apply. Unknown request id -> dropped.
//   poll             hourly fallback for open handoffs that never got a notice. Claims rows with FOR UPDATE SKIP LOCKED (two machines never share one).
//                    Also backfills holdings that never got a handoff (confirmed names, current consent, no handoff row), at most `limit` per window,
//                    REDRIVES holdings whose latest handoff is a non-matched final state (no_match, needs_review, unavailable, rights_blocked, failed) by
//                    queueing a NEW handoff after a backoff (1, 3, 7, then 14 days; at most 8 rows per holding; FSS data changes, so no state is forever),
//                    gives a send job again to a queued row that lost its job, and emits counts by state (`fss.handoff_states`; no ids, names or UINs).
//
// The first time a handoff becomes `matched` (send answer, signed notice or poll: one path, `decide`) one outbox job `holding.fss_pull` is queued IN THE
// SAME TRANSACTION as the state change (repository.applyNotice `afterApply`): a crash or a failed enqueue rolls the state change back, so FSS's notice
// retry (or the hourly poll) replays it and a matched handoff never exists without its job. A repeat of the same state is 'duplicate' and queues nothing.
//   pull             JOB ONLY: reads the UIN pack of the MATCHED handoff (GET /v1/handoffs/{id}/pack, version-pinned and re-gated by FSS; docs/contracts/uin-pack-v1.md,
//                    FOR LEGAL REVIEW), checks its version is the one FSS matched, then writes PUBLIC data only: the holding_fss_links row (ids; the consent re-check
//                    and the link are ONE transaction under the household lock), the mapped facts and the page chunks in reference_cache
//                    (keyed by version id, never by household), and queues collate. Collate writes the ida_wording rows, so it re-checks the document and
//                    its current consent in its own transaction, and revocation erases the rows and the link. Before any write the holding and the document
//                    consent are re-read; an erased holding or a revoked consent drops the pull (counted, no write). 404 pack_not_available is permanent (recorded, never
//                    retried: a gate no longer holds); 409 handoff_not_matched, 5xx, timeout and 429 rethrow for queue backoff. No UIN is read or sent: the handoff id is the key.

export const FSS_HANDOFF_JOB_KIND = 'holding.fss_handoff';
export const FSS_PULL_JOB_KIND = 'holding.fss_pull';
// Queue backoff is 5 s doubling (15 min cap): 8 attempts span about ten minutes, enough for a 409 (FSS not yet matched) to settle.
export const FSS_PULL_MAX_ATTEMPTS = 8;
// A busy per-version lease puts the pull job back this long (plus up to the same again, as jitter), without counting an attempt.
export const FSS_PULL_BUSY_DELAY_MS = 5_000;
export const FSS_POLL_AFTER_MS = 60 * 60_000;
// A pulled pack's cache rows live EXPORT_TTL_MS (24 h); the poll re-pulls a linked holding's pack once its cached facts are no longer fresh.
export const FSS_PACK_REFRESH_AFTER_MS = EXPORT_TTL_MS;
const coded = (code, message, statusCode = 400) => Object.assign(new Error(message), { code, statusCode, retryable: false });

export function createFssHandoffService({
  repository, holdingRepository, jobQueue, referenceCache = null, onPulled = async () => {}, env = process.env, client = null, reader = null, clock = () => new Date(), onEvent = () => {},
}) {
  if (!repository || !holdingRepository || !jobQueue) throw new TypeError('createFssHandoffService needs the handoff repository, the holdings repository and the job queue.');
  const enabled = () => handoffEnabled(env);
  let built = client;
  const api = () => { built ??= createHandoffClient({ env }); return built; };
  let packReader = reader;
  const packs = () => { packReader ??= createInsuranceDataClient({ env }); return packReader; };

  // The one path to a decided state (send answer, notice, poll). Queues the pull job only on the first transition to matched.
  async function decide({ requestId, answer }) {
    const { result } = await repository.applyNotice({
      requestId, fssHandoffId: answer.handoffId, state: answer.state, versionId: answer.versionId, reason: answer.reason ?? null,
      afterApply: async handoff => { if (handoff.state === 'matched') await queuePull(handoff); },
    });
    return result;
  }

  async function queuePull(handoff) {
    if (!handoff.versionId) { onEvent({ type: 'fss.pull_skipped', reason: 'no_version' }); return; }
    const holding = await holdingRepository.getHolding({ householdId: handoff.householdId, holdingId: handoff.holdingId });
    if (!holding) { onEvent({ type: 'fss.pull_dropped', reason: 'holding_gone' }); return; }
    const document = await holdingRepository.holdingDocument({ householdId: holding.householdId, documentId: holding.documentId });
    await jobQueue.enqueue({
      kind: FSS_PULL_JOB_KIND, householdId: holding.householdId, documentId: holding.documentId, consentGrantId: document?.consentGrantId ?? null,
      payload: { holdingId: holding.id, requestId: handoff.requestId }, dedupeKey: `fss-pull:${handoff.requestId}`, maxAttempts: FSS_PULL_MAX_ATTEMPTS,
    });
  }

  const enqueueSend = ({ holding, consentGrantId, handoff }) => jobQueue.enqueue({
    kind: FSS_HANDOFF_JOB_KIND, householdId: holding.householdId, documentId: holding.documentId, consentGrantId,
    payload: { holdingId: holding.id, requestId: handoff.requestId }, dedupeKey: `fss-handoff:${handoff.requestId}`, maxAttempts: FSS_MAX_ATTEMPTS,
  });

  // The job is enqueued inside the repository's transaction (outbox), so the handoff row and its send job commit together or not at all.
  async function queueForHolding({ holding, consentGrantId = null, onlyIfNone = false, supersede = null }) {
    if (!enabled()) return { queued: false };
    const { handoff, created } = await repository.queue({
      householdId: holding.householdId, holdingId: holding.id, onlyIfNone, supersede, afterInsert: created => enqueueSend({ holding, consentGrantId, handoff: created }),
    });
    return { queued: created, requestId: handoff?.requestId ?? null };
  }

  async function send({ householdId, holdingId, requestId }) {
    if (!enabled()) throw coded('FSS_HANDOFF_DISABLED', 'FSS handoff is disabled.', 503);
    const handoff = await repository.byRequestId(requestId);
    if (!handoff || handoff.state !== 'queued' || handoff.householdId !== householdId || handoff.holdingId !== holdingId) return 'skipped';
    // The holding and its document's processing consent are re-read right before the provider call. A holding that is gone ends quietly (its row
    // cascades with it). A document that is not readable YET (scan pending, consent expired) is a counted, retryable failure: FSS is never called,
    // the job is retried, and after FSS_MAX_ATTEMPTS the handoff is 'failed'. It is never failed at once, because a scan still running is normal.
    const holding = await stillAllowed({ householdId, holdingId });
    if (!holding) {
      if (!(await holdingRepository.getHolding({ householdId, holdingId }))) return 'skipped';
      await repository.recordSendFailure({ requestId, outcome: 'doc_not_ready' });
      onEvent({ type: 'fss.handoff_send_failed', outcome: 'doc_not_ready', retryable: true });
      throw coded('FSS_DOC_NOT_READY', 'The document is not readable yet.', 503);
    }
    const names = (await holdingRepository.confirmedNames({ householdId, holdings: [holding] })).get(holding.id);
    if (!names?.insurerName || !names?.productName) {
      // Final at once: the job ends here and nothing retries it, so a 'queued' row would wait for a job that is gone. The redrive asks again later.
      await repository.recordSendFailure({ requestId, outcome: 'names_missing', final: true });
      onEvent({ type: 'fss.handoff_send_failed', outcome: 'names_missing', retryable: false });
      return 'names_missing';
    }
    const uin = holding.policyProfileId ? await holdingRepository.confirmedUin({ householdId, policyProfileId: holding.policyProfileId }) : null;
    try {
      const answer = await api().create({ requestId, insurerName: names.insurerName, productName: names.productName, ...(uin ? { uin } : {}) });
      const final = !['accepted', 'working'].includes(answer.state);
      if (final) await decide({ requestId, answer });
      else await repository.recordAccepted({ requestId, fssHandoffId: answer.handoffId, state: answer.state });
      return answer.state;
    } catch (error) {
      if (!(error instanceof ReferenceDataError)) {
        // An unexpected failure (a bug, a database error) still counts as an attempt, so a job that keeps dying ends 'failed' instead of a queued row forever.
        // A failure to record it never hides the original error.
        try { await repository.recordSendFailure({ requestId, outcome: 'send_error' }); } catch { /* the original error is rethrown below */ }
        onEvent({ type: 'fss.handoff_send_failed', outcome: 'send_error', retryable: true });
        throw error;
      }
      const outcome = String(error.code).toLowerCase().replace(/^reference_data_/, '').slice(0, 59);
      await repository.recordSendFailure({ requestId, outcome, final: error.retryable !== true });
      onEvent({ type: 'fss.handoff_send_failed', outcome, retryable: error.retryable === true });
      if (error.retryable) throw error;
      return 'failed_send';
    }
  }

  async function receiveNotice({ rawBody, header }) {
    const notice = verifyNotice({ rawBody, header, secret: env.FSS_NOTICE_SECRET, now: clock().getTime() });
    const result = await decide({ requestId: notice.requestId, answer: notice });
    if (result === 'unknown') onEvent({ type: 'fss.notice_dropped' });
    return { result };
  }

  // One row failing (any error) never stops the others: the code only is reported (no id, name or text), the row is looked at again next window.
  const rowFailed = (stage, error) => onEvent({ type: 'fss.poll_row_failed', stage, code: typeof error?.code === 'string' ? error.code.slice(0, 60) : 'FSS_POLL_ROW_FAILED' });

  /**
   * Hourly fallback. Three jobs, each claimed with FOR UPDATE SKIP LOCKED so two machines never share a row:
   *   1. open handoffs FSS never reported on: ask FSS (Get) and apply the answer through `decide`.
   *   2. matched handoffs whose pull never finished (the job died): re-queue the pull (same dedupe key, so a live job is never doubled), at most
   *      FSS_PULL_REDRIVE_MAX times, then the outcome 'pull_gave_up'.
   *   3. matched handoffs already pulled, whose cached facts are no longer fresh (24 h): re-queue the pull, so a rights gate that closed is noticed
   *      (the pull's 404 pack_not_available then deletes the cached rows and re-collates).
   *   4. holdings with confirmed names and current consent that never got a handoff: queue one (backfill, at most `limit` per window).
   *   5. holdings whose latest handoff is a non-matched final state, decided longer ago than the backoff: queue a NEW handoff (redrive).
   *   6. queued handoffs untouched for an hour (a lost job): give the send job again (same dedupe key). Each resume counts an attempt; at FSS_MAX_ATTEMPTS the
   *      row is 'failed' (resume_gave_up), and a row whose document is no longer readable is 'failed' (doc_not_ready); the redrive asks again later.
   * Then one counts-only event, `fss.handoff_states`.
   */
  async function poll({ limit = 20 } = {}) {
    if (!enabled()) return { polled: 0 };
    const now = clock().getTime();
    const open = await repository.claimForPoll({ olderThanIso: new Date(now - FSS_POLL_AFTER_MS).toISOString(), limit });
    let polled = 0;
    for (const handoff of open) {
      if (!handoff.fssHandoffId) continue;
      try {
        const answer = await api().get(handoff.fssHandoffId);
        if (answer.requestId === handoff.requestId) { await decide({ requestId: handoff.requestId, answer }); polled += 1; }
      } catch (error) { rowFailed('open', error); }
    }
    let requeued = 0;
    let gaveUp = 0;
    try {
      const redrive = await repository.claimPullRedrive({ olderThanIso: new Date(now - FSS_POLL_AFTER_MS).toISOString(), limit });
      gaveUp = redrive.gaveUp;
      for (const handoff of redrive.claimed) {
        try { await queuePull(handoff); requeued += 1; } catch (error) { rowFailed('redrive', error); }
      }
    } catch (error) { rowFailed('redrive_claim', error); }
    if (referenceCache) {
      try {
        const pulled = await repository.claimPullRefresh({ olderThanIso: new Date(now - FSS_PACK_REFRESH_AFTER_MS).toISOString(), limit });
        for (const handoff of pulled) {
          try {
            const row = handoff.versionId ? await referenceCache.get(packCacheKey('facts', handoff.versionId)) : null;
            if (row?.fresh) continue;
            await queuePull(handoff);
            requeued += 1;
          } catch (error) { rowFailed('refresh', error); }
        }
      } catch (error) { rowFailed('refresh_claim', error); }
    }
    // 4. Backfill: holdings that never got a handoff (created before the flag was on, or whose queue step failed). At most `limit` per window,
    // oldest first. The candidate query checks names, status and current consent; queue({ onlyIfNone }) re-checks "no row" under the household
    // lock, and send re-checks consent before FSS is called. The job carries the consent grant, so a revocation deletes it.
    let backfilled = 0;
    try {
      const candidates = await repository.backfillCandidates({ limit });
      for (const row of candidates) {
        try {
          const result = await queueForHolding({ holding: { id: row.holdingId, householdId: row.householdId, documentId: row.documentId }, consentGrantId: row.consentGrantId, onlyIfNone: true });
          if (result.queued) backfilled += 1;
        } catch (error) { rowFailed('backfill', error); }
      }
    } catch (error) { rowFailed('backfill_claim', error); }
    // 5. Redrive: a non-matched final state is not forever. The candidate query checks backoff, the row cap and eligibility; queue({ supersede }) re-checks
    // under the household lock that the decided row is still the latest (two pollers never queue twice). A new request id is a normal new handoff for FSS.
    let redriven = 0;
    try {
      const candidates = await repository.redriveCandidates({ limit });
      for (const row of candidates) {
        try {
          const result = await queueForHolding({ holding: { id: row.holdingId, householdId: row.householdId, documentId: row.documentId }, consentGrantId: row.consentGrantId, supersede: row.decidedId });
          if (result.queued) redriven += 1;
        } catch (error) { rowFailed('redrive_handoff', error); }
      }
    } catch (error) { rowFailed('redrive_handoff_claim', error); }
    // 6. A queued row with no live job (legacy rows, a dead job): enqueue again; the dedupe key makes a live job a no-op. The job carries the consent grant.
    let resumed = 0;
    let resumeGaveUp = 0;
    try {
      const claim = await repository.claimQueuedStale({ olderThanIso: new Date(now - FSS_POLL_AFTER_MS).toISOString(), limit });
      resumeGaveUp = claim.gaveUp;
      for (const handoff of claim.claimed) {
        try {
          const holding = await stillAllowed({ householdId: handoff.householdId, holdingId: handoff.holdingId });
          if (!holding) {
            // A holding that is gone cascades its row. A document that is not readable (revoked, expired, scan pending) decides the row at once
            // ('failed', doc_not_ready): the redrive re-checks eligibility after its backoff, so a queued row never waits for a job that cannot run.
            if (await holdingRepository.getHolding({ householdId: handoff.householdId, holdingId: handoff.holdingId })) {
              await repository.recordSendFailure({ requestId: handoff.requestId, outcome: 'doc_not_ready', final: true });
              onEvent({ type: 'fss.handoff_send_failed', outcome: 'doc_not_ready', retryable: false });
            }
            continue;
          }
          const document = await holdingRepository.holdingDocument({ householdId: holding.householdId, documentId: holding.documentId });
          const { created } = await enqueueSend({ holding, consentGrantId: document?.consentGrantId ?? null, handoff });
          if (created) resumed += 1;
        } catch (error) { rowFailed('resume', error); }
      }
    } catch (error) { rowFailed('resume_claim', error); }
    let redriveExhausted = 0;
    try {
      const counts = await repository.handoffCounts();
      redriveExhausted = counts.exhausted;
      onEvent({ type: 'fss.handoff_states', states: counts.byState, exhausted: counts.exhausted });
    } catch (error) { rowFailed('counts', error); }
    if (gaveUp > 0) onEvent({ type: 'fss.pull_gave_up', count: gaveUp });
    if (backfilled > 0) onEvent({ type: 'fss.backfilled', count: backfilled });
    if (redriven > 0) onEvent({ type: 'fss.redriven', count: redriven });
    if (resumed > 0) onEvent({ type: 'fss.send_resumed', count: resumed });
    if (resumeGaveUp > 0) onEvent({ type: 'fss.resume_gave_up', count: resumeGaveUp });
    return { polled, requeued, gaveUp, backfilled, redriven, resumed, redriveExhausted };
  }

  // Re-reads the holding and the current document consent. Null when either is gone (an erased holding, a revoked or expired consent).
  async function stillAllowed({ householdId, holdingId }) {
    const holding = await holdingRepository.getHolding({ householdId, holdingId });
    if (!holding) return null;
    const readable = await holdingRepository.readableDocuments({ householdId, documentIds: [holding.documentId] });
    return readable.has(holding.documentId) ? holding : null;
  }
  const drop = reason => { onEvent({ type: 'fss.pull_dropped', reason }); return 'dropped'; };

  // The cached public rows of a version (facts and pages), only when both are fresh and are of that very version. Never reads household data.
  async function freshCachedPack(versionId) {
    const [facts, pages] = await Promise.all([referenceCache.get(packCacheKey('facts', versionId)), referenceCache.get(packCacheKey('pages', versionId))]);
    if (!facts?.fresh || !pages?.fresh) return null;
    const productId = pages.body?.product?.productId;
    if (typeof productId !== 'string' || facts.body?.versionId !== versionId || pages.body?.version?.versionId !== versionId) return null;
    if (!Array.isArray(facts.body.facts) || !Array.isArray(pages.body.chunks)) return null;
    return { productId, stored: { facts: facts.body.facts.length, chunks: pages.body.chunks.length } };
  }

  // The consent re-check and the link are one transaction under the household lock: a revocation takes the same lock, so it commits wholly before
  // (the link is never written) or wholly after (its erasure removes the link). The pull can take seconds, so this re-read is not the first one.
  // Ids only. Matched by FSS's own handoff match (the pack is of the version FSS matched, checked by the caller): high.
  async function finishLink({ householdId, holdingId, requestId, productId, versionId, stored, cached = false }) {
    const holding = await repository.withHousehold(householdId, async () => {
      const current = await stillAllowed({ householdId, holdingId });
      if (!current) return null;
      try {
        await repository.link({ householdId, holdingId, productId, versionId, matchedBy: 'uin', confidence: 'high' });
      } catch (error) {
        if (error?.code === 'HOLDING_NOT_FOUND') return null;
        throw error;
      }
      return current;
    });
    if (!holding) return drop('holding_or_consent_gone');
    await repository.recordOutcome({ requestId, outcome: 'pulled' });
    // Collate reads the cached facts through the link and writes the ida_wording rows (consent re-checked in its own transaction).
    await onPulled({ holding });
    onEvent({ type: 'fss.pull_stored', facts: stored.facts, chunks: stored.chunks, ...(cached ? { cached: true } : {}) });
    return 'pulled';
  }

  async function pull({ householdId, holdingId, requestId }) {
    if (!enabled()) throw coded('FSS_HANDOFF_DISABLED', 'FSS handoff is disabled.', 503);
    if (!referenceCache) throw new TypeError('The pull needs the reference cache.');
    const handoff = await repository.byRequestId(requestId);
    if (!handoff || handoff.state !== 'matched' || !handoff.versionId || handoff.householdId !== householdId || handoff.holdingId !== holdingId) return 'skipped';
    const first = await stillAllowed({ householdId, holdingId });
    if (!first) return drop('holding_or_consent_gone');
    if (!handoff.fssHandoffId) { await repository.recordOutcome({ requestId, outcome: 'no_handoff_id' }); return 'no_handoff_id'; }

    const factsKey = packCacheKey('facts', handoff.versionId);
    // Cache hit: the version's facts and pages are cached and fresh (another holding of the same version pulled them): no pack fetch, no lease. Only
    // the consent re-check and the link remain, and they are the same transaction as after a pack read (see finishLink), so this never weakens the gate.
    const hit = await freshCachedPack(handoff.versionId);
    if (hit) return finishLink({ householdId, holdingId, requestId, productId: hit.productId, versionId: handoff.versionId, stored: hit.stored, cached: true });
    const owner = `fp-${randomUUID()}`;
    if (!await referenceCache.acquireLease({ key: factsKey, owner })) {
      // Another worker holds this version's lease (all holdings of one version pull together). The holder may have finished meanwhile: use its rows.
      const late = await freshCachedPack(handoff.versionId);
      if (late) return finishLink({ householdId, holdingId, requestId, productId: late.productId, versionId: handoff.versionId, stored: late.stored, cached: true });
      // Contention is not a failure: the worker puts the job back after a short wait WITHOUT counting an attempt (`reschedule`), so it never dead-letters.
      onEvent({ type: 'fss.pull_busy' });
      throw Object.assign(coded('FSS_PULL_BUSY', 'The pack is being pulled by another worker.', 503), { retryable: true, reschedule: { delayMs: FSS_PULL_BUSY_DELAY_MS + Math.floor(Math.random() * FSS_PULL_BUSY_DELAY_MS) } });
    }
    try {
      let pack;
      try {
        pack = (await packs().read('handoff.pack', { handoffId: handoff.fssHandoffId })).data;
      } catch (error) {
        if (!(error instanceof ReferenceDataError)) throw error;
        if (error.code === 'REFERENCE_DATA_NOT_FOUND') {
          await repository.recordOutcome({ requestId, outcome: 'pack_not_available' });
          onEvent({ type: 'fss.pull_failed', outcome: 'pack_not_available', retryable: false });
          // A gate no longer holds: the holding's link goes (so a later refill of the same version's cache by another holding cannot bring this
          // holding's rows back through it), the public rows cached for this version go (facts and pages), and collate runs again so the
          // ida_wording rows written from them drop. Re-collate whenever this holding had a link or a cache row went (another holding's 404 may
          // have removed the shared rows already). Nothing to re-collate for a first pull that 404s (no link, nothing cached).
          const unlinked = await repository.unlink({ householdId, holdingId });
          const removed = [await referenceCache.remove(factsKey), await referenceCache.remove(packCacheKey('pages', handoff.versionId))];
          if (unlinked || removed.some(Boolean)) await onPulled({ holding: first });
          return 'pack_not_available';
        }
        if (error.code === 'REFERENCE_DATA_NOT_MODIFIED') return 'not_modified';
        const outcome = error.code === 'REFERENCE_DATA_CONFLICT' ? 'handoff_not_matched' : String(error.code).toLowerCase().replace(/^reference_data_/, '').slice(0, 59);
        await repository.recordOutcome({ requestId, outcome });
        onEvent({ type: 'fss.pull_failed', outcome, retryable: error.retryable === true });
        if (error.retryable) throw error;
        return 'failed_pull';
      }
      if (pack.version.versionId !== handoff.versionId) {
        await repository.recordOutcome({ requestId, outcome: 'version_mismatch' });
        onEvent({ type: 'fss.pull_failed', outcome: 'version_mismatch', retryable: false });
        return 'version_mismatch';
      }
      // Public data first (keyed by version, never by household; nothing here is consent-bound), so the household lock below is held only for the
      // consent re-check and the link, not for these writes.
      const factsBody = { versionId: pack.version.versionId, uinRaw: null, wordingVersion: pack.version.wordingVersion, versionSynthetic: false, coverage: {}, facts: pack.facts, nextCursor: null };
      await referenceCache.put({ key: factsKey, etag: null, body: factsBody, signature: signatureFor(factsBody), ttlMs: EXPORT_TTL_MS });
      const pagesBody = {
        packVersion: pack.packVersion, product: pack.product, version: pack.version,
        documents: pack.documents.map(({ sourcePages, ...rest }) => ({ ...rest, pages: sourcePages.map(({ text, ...page }) => page) })),
        chunks: chunkExport(pack.documents, { onTruncated: ({ kept, dropped }) => onEvent({ type: 'fss.pack_chunks_truncated', chunks: kept, count: dropped }) }),
      };
      await referenceCache.put({ key: packCacheKey('pages', handoff.versionId), etag: null, body: pagesBody, signature: signatureFor(pagesBody), ttlMs: EXPORT_TTL_MS });
      return await finishLink({ householdId, holdingId, requestId, productId: pack.product.productId, versionId: pack.version.versionId, stored: { facts: pack.facts.length, chunks: pagesBody.chunks.length } });
    } finally {
      await referenceCache.releaseLease({ key: factsKey, owner }).catch(() => {});
    }
  }

  /**
   * Chat sync point (ADR 0037 addendum, 2026-11-24): a wording question on a holding whose insurer terms are not attached yet. Never calls FSS
   * from the request: it only uses the existing outbox jobs, so the breaker, the consent re-check and the dedupe stay in the job path.
   *   'ready'    the holding is linked to an FSS version (its pack is readable now).
   *   'pending'  a handoff is open, or matched with its pull job queued or running now. Chat never queues a pull itself: the pull job's attempt
   *              cap, the redrive cap (FSS_PULL_REDRIVE_MAX) and its backoff stay the only paths that call FSS again.
   *   'queued'   no handoff existed: one is queued now (onlyIfNone), as the confirm step would have done; send() re-checks eligibility.
   *   'final'    the latest handoff ended without a match, or matched with no pull in flight: the redrive backoff owns it; chat never bypasses it.
   *   'off'      handoff disabled, or the holding or its document's consent is gone.
   */
  async function expedite({ householdId, holdingId }) {
    if (!enabled()) return 'off';
    const holding = await stillAllowed({ householdId, holdingId });
    if (!holding) return 'off';
    const link = await repository.linkFor(holdingId);
    if (link && link.householdId === householdId && link.versionId) return 'ready';
    const handoff = await repository.forHolding(holdingId);
    if (handoff && handoff.householdId !== householdId) return 'off';
    if (!handoff) {
      // Same eligibility as the backfill: the owner confirmed the plan and the holding is past insurer_pending; otherwise nothing to send.
      if (!holding.policyProfileId || ['uploaded', 'insurer_pending'].includes(holding.status)) return 'off';
      const document = await holdingRepository.holdingDocument({ householdId, documentId: holding.documentId });
      const { queued } = await queueForHolding({ holding, consentGrantId: document?.consentGrantId ?? null, onlyIfNone: true });
      onEvent({ type: 'fss.chat_expedite', outcome: queued ? 'queued' : 'exists' });
      // A parallel turn or the backfill inserted it first: the handoff is open either way.
      return queued ? 'queued' : 'pending';
    }
    if (['queued', 'accepted', 'working'].includes(handoff.state)) return 'pending';
    if (handoff.state === 'matched' && typeof jobQueue.liveByDedupeKey === 'function' && await jobQueue.liveByDedupeKey(`fss-pull:${handoff.requestId}`)) return 'pending';
    return 'final';
  }

  return Object.freeze({ enabled, queueForHolding, send, receiveNotice, poll, pull, expedite });
}
