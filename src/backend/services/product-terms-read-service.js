// Product terms read job (TPR S1, W3 B3): reads one public product wording document per FSS pack version with the rule reader and two model readers,
// anchors and agrees the rows, and stores them in product_term_reads. Why: policy terms come from the insurer's own wording once per product, not per chat;
// off unless PRODUCT_TERMS_READ_ENABLED is exactly true, capped by its own daily budget, under the triggering household's consent.
import { createHash } from 'node:crypto';
import { TERM_CATALOGUE_VERSION } from '../../contracts/policy-terms.js';
import { PRODUCT_TERMS_READ_A_TASK, PRODUCT_TERMS_READ_B_TASK } from '../../features/ai-analysis/gateway-contract.js';
import { agree } from '../../features/policy-record/product-read/agree.js';
import { checkRow } from '../../features/policy-record/product-read/anchor-check.js';
import { chunksFor, fragmentPages, readModelTerms, stripInstructionLines } from '../../features/policy-record/product-read/model-form.js';
import { readRuleTerms } from '../../features/policy-record/product-read/rule-reader.js';
import { ReferenceDataError } from '../../integrations/index.js';
import { packCacheKey, signatureFor } from './reference-data-port.js';

// Product terms read job (TPR S1, W3 B3). Each insurer product wording (one FSS version, one document sha) is read ONCE into the closed term catalogue
// (product_term_reads, through ProductTermRepository). It exists so that later builders can answer "what does this product say about term X" from a stored
// machine read, while no machine row can ever give a Yes or No by itself: the readers only propose, code checks every row, and the owner tick stays the guard.
//
//   queueFor  the hook after a pack pull (backend-services onPulled): one outbox job `product_terms_read` per document sha of the holding's linked version
//             that has no run marker. Identifiers only (holdingId, versionId, documentSha). Flag off, no link, or no cached pages enqueue nothing.
//   run       JOB ONLY: re-reads the pack through the triggering holding's matched handoff, strips-and-quarantines instruction lines, runs the rule reader and,
//             when the chat gateway is on and the triggering household's chat grant allows a provider, the two model readers; then agreement and one W2 write
//             per read group. A terminal outcome (stored, quarantined, already_read) writes a marker in reference_cache (90 days) so a repeated pull never re-pays.
//
// The pure readers (strip, rule, fragments, plan, readModel, check, agree) arrive through the `pipeline` port, which defaults to PRODUCT_READ_PIPELINE (the B2
// readers); a test may inject a stub. This file owns orchestration only.
// Page text is PUBLIC insurer wording. No household, holding, member or UIN value goes into a model input, a job payload or a stored row.
// Consent: the household's chat grant (adultId null, a worker has no principal) is resolved before each dispatch and re-checked for every provider used just
// before model rows are written. Nothing here logs page text, quotes or tokens: events hold the event name and the outcome.

export const PRODUCT_TERMS_READ_JOB_KIND = 'product_terms_read';
export const PRODUCT_TERMS_READ_MAX_ATTEMPTS = 3;
export const PRODUCT_READ_LIMITS = Object.freeze({ maxInputBytes: 48_000, maxOutputTokens: 8_192, timeoutMs: 120_000, maxConcurrentCalls: 2, queueTimeoutMs: 30_000 });

// The production readers behind the pipeline port (TPR S1, W3 B2). The adapter only maps the port to the B2 exports; `fragments` hands the reader just the
// page number and text so no other pack field reaches a model input. It answers { fragments, dropped } (a stub may answer the fragments array alone).
export const PRODUCT_READ_PIPELINE = Object.freeze({
  strip: stripInstructionLines,
  rule: readRuleTerms,
  fragments: pages => fragmentPages(pages.map(page => ({ pageNumber: page.pageNumber, text: page.text }))),
  plan: chunksFor,
  readModel: readModelTerms,
  check: checkRow,
  agree,
});

const MARKER_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const DEFAULT_DAILY_BUDGET_USD = 1;
// WHY: a typo such as 100 for 1.00 must not lift the daily cap by two orders of magnitude.
const MAX_DAILY_BUDGET_USD = 10;
// WHY: when the gateway cannot report a reservation the pre-flight must not assume the call is free.
const FALLBACK_WORST_RESERVATION_USD = 0.5;
const SHA256 = /^[0-9a-f]{64}$/;
const VERSION_ID = /^[A-Za-z0-9_.:-]{1,100}$/;
const HOLDING_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const REASON = /^[a-z0-9_]{1,64}$/;
const MODEL_READERS = Object.freeze([
  { reader: 'model_a', task: PRODUCT_TERMS_READ_A_TASK },
  { reader: 'model_b', task: PRODUCT_TERMS_READ_B_TASK },
]);
const CONSENT_STOP = 'CONSENT_REQUIRED';
// A stop code from the gateway that ends the model path with no more spending (the digest's FATAL_BUDGET plus a busy gateway).
const BUDGET_STOPS = new Set(['budget_refused', 'budget_not_configured', 'reservation_limit', 'reservation_exceeded', 'gateway_busy']);

const sha256Hex = text => createHash('sha256').update(text, 'utf8').digest('hex');

export const productTermsReadEnabled = (env = process.env) => env?.PRODUCT_TERMS_READ_ENABLED === 'true';

/** PRODUCT_TERMS_DAILY_BUDGET_USD: a number above 0 (at most 10), else 1.00. The owner confirms the number before any flag flip. */
export function productTermsDailyBudgetUsd(env = process.env) {
  const value = Number(env?.PRODUCT_TERMS_DAILY_BUDGET_USD);
  return Number.isFinite(value) && value > 0 ? Math.min(value, MAX_DAILY_BUDGET_USD) : DEFAULT_DAILY_BUDGET_USD;
}

export const productTermsReadDedupeKey = ({ versionId, documentSha }) => `ptr.${sha256Hex(`${versionId}\n${documentSha}\n${TERM_CATALOGUE_VERSION}`)}`;
export const productTermsReadMarkerKey = ({ versionId, documentSha }) => `ptr-run/${sha256Hex(`${versionId}|${documentSha}|${TERM_CATALOGUE_VERSION}`).slice(0, 40)}`;

const payloadInvalid = () => Object.assign(new Error('The job is not a valid product terms read job.'), { code: 'JOB_PAYLOAD_INVALID', retryable: false });
const emptyCounts = () => ({ rows: { rule: 0, model_a: 0, model_b: 0 }, groups: 0, dropped: {}, stripped: 0, calls: 0, costUsd: 0, writeConflicts: 0 });
const sameSet = (left, right) => left.size === right.size && [...left].every(item => right.has(item));
const strictSubset = (left, right) => left.size < right.size && [...left].every(item => right.has(item));

// Drops arrive as { reason: n }, ['reason'] or [{ reason }] depending on the reader; only closed snake_case reasons are counted.
function addDropped(counts, dropped, amount = 1) {
  const bump = (reason, n) => {
    if (typeof reason === 'string' && REASON.test(reason) && Number.isInteger(n) && n > 0) counts.dropped[reason] = (counts.dropped[reason] ?? 0) + n;
  };
  if (Array.isArray(dropped)) {
    for (const item of dropped) bump(typeof item === 'string' ? item : item?.reason, amount);
  } else if (dropped && typeof dropped === 'object') {
    for (const [reason, n] of Object.entries(dropped)) bump(reason, n);
  }
}

export function createProductTermsReadService({
  env = process.env, fssHandoffs, referenceCache, jobQueue, repository, readPack, gateway = null, providerConsent, pipeline = PRODUCT_READ_PIPELINE, budgetLeftUsd = null, onEvent = () => {},
} = {}) {
  if (!fssHandoffs || !referenceCache || !jobQueue || !repository || !providerConsent || typeof readPack !== 'function') {
    throw new TypeError('createProductTermsReadService needs the handoff repository, the reference cache, the job queue, the term repository, the consent reader and a pack reader.');
  }
  if (typeof repository.transaction !== 'function') throw new TypeError('The term repository must offer transaction(fn): the groups of one document are written together.');
  const enabled = () => productTermsReadEnabled(env);
  const emit = (type, outcome) => { try { onEvent({ type, outcome }); } catch { /* telemetry must not affect a job */ } };

  const authorizerFor = householdId => async provider => {
    const grantId = await providerConsent.resolve({ householdId, adultId: null, kind: 'chat', provider });
    if (!grantId) return null;
    try {
      await providerConsent.require({ householdId, adultId: null, grantId, kind: 'chat', provider });
    } catch (error) {
      if (error?.code === CONSENT_STOP) return null;
      throw error;
    }
    return { grantId, provider };
  };

  // What is left of today's product budget (USD), never more than the cap. `budgetLeftUsd` (the composition root's day scope) is optional: without it the whole cap counts.
  async function budgetLeft() {
    const cap = productTermsDailyBudgetUsd(env);
    if (typeof budgetLeftUsd !== 'function') return cap;
    const left = Number(await budgetLeftUsd());
    return Number.isFinite(left) ? Math.min(cap, Math.max(0, left)) : cap;
  }

  async function readMarker(key) {
    const row = await referenceCache.get(key);
    return row?.fresh === true ? row : null;
  }
  async function writeMarker(key, outcome, counts) {
    const body = { outcome, counts };
    await referenceCache.put({ key, etag: null, body, signature: signatureFor(body), ttlMs: MARKER_TTL_MS });
  }

  /** The hook after a pack pull. Never calls FSS and never reads a model: it only reads ids and the cached page index, then enqueues. */
  async function queueFor({ holding }) {
    const skipped = outcome => { emit('product_terms_read.skipped', outcome); return { outcome, queued: 0 }; };
    // WHY: flag off must change nothing, not even a log line per pull.
    if (!enabled()) return { outcome: 'disabled', queued: 0 };
    const link = await fssHandoffs.linkFor(holding.id);
    if (!link || link.householdId !== holding.householdId || !link.versionId) return skipped('no_link');
    const pages = await referenceCache.get(packCacheKey('pages', link.versionId));
    const documents = pages?.fresh === true && pages.body?.version?.versionId === link.versionId && Array.isArray(pages.body.documents) ? pages.body.documents : null;
    const shas = documents ? [...new Set(documents.map(document => document?.sha256).filter(sha => typeof sha === 'string' && SHA256.test(sha)))] : [];
    if (shas.length === 0) return skipped('no_pages');
    let queued = 0;
    for (const documentSha of shas) {
      if (await readMarker(productTermsReadMarkerKey({ versionId: link.versionId, documentSha }))) continue;
      // WHY: the dedupe key covers a queued or running job only, and the marker above a finished one. A dead-lettered job (all attempts used) has neither, so
      // every pull would pay for it again: it counts as done for as long as a marker would.
      const dedupeKey = productTermsReadDedupeKey({ versionId: link.versionId, documentSha });
      if (typeof jobQueue.deadSince === 'function' && await jobQueue.deadSince(dedupeKey, new Date(Date.now() - MARKER_TTL_MS).toISOString())) continue;
      await jobQueue.enqueue({
        kind: PRODUCT_TERMS_READ_JOB_KIND, householdId: holding.householdId, documentId: null,
        payload: { holdingId: holding.id, versionId: link.versionId, documentSha },
        dedupeKey, maxAttempts: PRODUCT_TERMS_READ_MAX_ATTEMPTS,
      });
      queued += 1;
    }
    if (queued === 0) return skipped('already_read');
    emit('product_terms_read.queued', 'queued');
    return { outcome: 'queued', queued };
  }

  /** The job body. Resolves { outcome, counts }; throws only to retry (a retryable pack error) or on a broken pipeline. */
  async function run({ job, signal } = {}) {
    const householdId = job?.householdId;
    const { holdingId, versionId, documentSha } = job?.payload ?? {};
    if (typeof householdId !== 'string' || householdId.length === 0 || !HOLDING_ID.test(String(holdingId)) || !VERSION_ID.test(String(versionId)) || !SHA256.test(String(documentSha))) throw payloadInvalid();
    const counts = emptyCounts();
    const markerKey = productTermsReadMarkerKey({ versionId, documentSha });
    const finish = async (outcome, { marker = false } = {}) => {
      if (marker) await writeMarker(markerKey, outcome, counts);
      if (outcome !== 'disabled') emit(outcome === 'stored' ? 'product_terms_read.stored' : outcome === 'quarantined' ? 'product_terms_read.quarantined' : 'product_terms_read.skipped', outcome);
      return { outcome, counts };
    };

    if (!enabled()) return finish('disabled');
    if (!pipeline) throw new TypeError('The product terms read pipeline is not configured.');
    if (await readMarker(markerKey)) return finish('already_read');

    // Snapshot before any model call. A current model_a or model_b read of this document is the done signal even when no marker exists (marker expired or never written).
    // `truncated` means the read set was too big to list: it is NOT proof of a prior read, and nothing is written this run.
    const snapshot = await repository.productTermsFor({ fssVersionId: versionId, currentDocumentSha256s: [documentSha] });
    const truncated = snapshot.truncated === true;
    const existingReaders = termKey => new Set((snapshot.terms ?? []).find(term => term.termKey === termKey)?.reads
      ?.filter(read => read.documentSha256 === documentSha).map(read => read.reader) ?? []);
    if (!truncated && (snapshot.terms ?? []).some(term => (term.reads ?? []).some(read => read.documentSha256 === documentSha && (read.reader === 'model_a' || read.reader === 'model_b')))) {
      return finish('already_read', { marker: true });
    }

    const link = await fssHandoffs.linkFor(holdingId);
    if (!link || link.householdId !== householdId || link.versionId !== versionId) return finish('link_gone');
    const handoff = await fssHandoffs.forHolding(holdingId);
    if (!handoff || handoff.state !== 'matched' || handoff.householdId !== householdId || handoff.versionId !== versionId || !handoff.fssHandoffId) return finish('no_handoff');

    let pack;
    try {
      pack = await readPack(handoff.fssHandoffId);
    } catch (error) {
      if (!(error instanceof ReferenceDataError)) throw error;
      // A retryable error goes back to the queue for backoff. A 404 (the gate no longer holds) and any other permanent answer end the run with 0 writes.
      if (error.code !== 'REFERENCE_DATA_NOT_FOUND' && error.retryable === true) throw error;
      return finish('pack_not_available');
    }
    if (pack?.version?.versionId !== versionId) return finish('version_mismatch');
    // WHY: nothing but text of the fresh pack's own documents may reach product_term_reads (W2 review).
    const document = (pack.documents ?? []).find(candidate => candidate?.sha256 === documentSha);
    if (!document) return finish('document_missing');

    // Any instruction-shaped line quarantines the whole document: a clean-looking remainder of a poisoned page is not trusted either.
    const pages = document.sourcePages ?? [];
    for (const page of pages) counts.stripped += Number((await pipeline.strip(page.text))?.stripped) || 0;
    if (counts.stripped > 0) return finish('quarantined', { marker: true });

    const ruleRows = [];
    const modelRows = { model_a: [], model_b: [] };
    const checkAll = async (candidates, bucket) => {
      for (const candidate of candidates ?? []) {
        const checked = await pipeline.check(candidate, { document, fssVersionId: versionId });
        if (checked?.row) { bucket.push(checked.row); continue; }
        addDropped(counts, [checked?.reason ?? 'check_failed']);
      }
    };
    const rule = await pipeline.rule({ pack, documentSha256: documentSha });
    addDropped(counts, rule?.dropped);
    await checkAll(rule?.candidates, ruleRows);

    // Model path: only when the chat gateway is on and the triggering household's grant allows at least one routed provider.
    const authorize = authorizerFor(householdId);
    let modelsOn = false;
    if (gateway?.enabled === true && typeof gateway.candidates === 'function') {
      for (const { provider } of gateway.candidates(PRODUCT_TERMS_READ_A_TASK) ?? []) {
        if (await authorize(provider)) { modelsOn = true; break; }
      }
    }
    // `degraded` is the outcome of a run whose model rows were not kept: the rule rows are still written, and no marker is set, so a later run can try again.
    let degraded = modelsOn ? null : 'models_unavailable';
    // WHY: a truncated read set writes nothing, so a model call would be paid for rows that are thrown away. The run keeps its outcome (stored, no marker).
    if (truncated) modelsOn = false;
    const providersUsed = new Set();

    let fragments = [];
    if (modelsOn) {
      const split = await pipeline.fragments(pages);
      fragments = Array.isArray(split) ? split : split?.fragments ?? [];
      if (!Array.isArray(split)) addDropped(counts, split?.dropped);
      const worstOf = task => {
        const value = Number(gateway.worstReservationUsd?.(task));
        return Number.isFinite(value) ? value : FALLBACK_WORST_RESERVATION_USD;
      };
      // WHY: plan('model_b') already holds both key-list passes of every window (chunks b<k>.1 and b<k>.2), so each planned chunk is one call.
      // The plan is compared with what is left of today's budget, so a document is not started when a stop would throw its paid model_a rows away.
      const planned = (await pipeline.plan('model_a', fragments)).length + (await pipeline.plan('model_b', fragments)).length;
      if (planned * Math.max(worstOf(PRODUCT_TERMS_READ_A_TASK), worstOf(PRODUCT_TERMS_READ_B_TASK)) > await budgetLeft()) {
        // The free rule rows are still written below; no call is made and no marker is set.
        degraded = 'over_budget';
        modelsOn = false;
      }
    }

    if (modelsOn) {
      let stopCode = null;
      const call = async (task, input) => {
        let result;
        try {
          result = await gateway.callRouted({ task, input, householdId, signal, authorize });
        } catch (error) {
          // WHY: latch only a code that ends the model path. A provider failure a reader tolerates must not hide a later budget or consent stop.
          if (stopOutcome(error?.code)) stopCode ??= error.code;
          counts.calls += 1;
          counts.costUsd += Number(error?.failedUsage?.costUsd) || 0;
          throw error;
        }
        // The gateway answers a typed "no consent" as an unknown result with calls 0 (as well as by throwing): both end the model path.
        if (result?.metadata?.calls === 0 && result.metadata.unavailableReason === 'consent_required') { stopCode ??= CONSENT_STOP; return result; }
        if (result?.metadata?.calls > 0) {
          counts.calls += 1;
          counts.costUsd += (Number(result.metadata.costUsd) || 0) + (Number(result.failedUsage?.costUsd) || 0);
          if (typeof result.metadata.provider === 'string') providersUsed.add(result.metadata.provider);
        }
        return result;
      };
      const stopOutcome = code => (code === CONSENT_STOP ? 'consent_revoked' : BUDGET_STOPS.has(code) ? 'budget_refused' : null);

      for (const { reader } of MODEL_READERS) {
        let read = null;
        try {
          read = await pipeline.readModel({ reader, fragments, call, signal });
        } catch (error) {
          // A budget or consent stop ends the model path; any other failure is retried by the queue.
          if (!stopOutcome(stopCode) && !stopOutcome(error?.code)) throw error;
        }
        const stopped = typeof read?.stopped === 'string' ? read.stopped : null;
        degraded = stopOutcome(stopCode) ?? stopOutcome(stopped);
        if (degraded) break;
        // WHY: the reader returns a provider failure, an abort or an input limit as `stopped` instead of throwing. Such a read is half done: it must not be stored
        // or marked. Nothing is written yet, so the queue retries the whole document.
        if (stopped) throw Object.assign(new Error('The model read stopped before the document was read.'), { code: 'PRODUCT_TERMS_READ_INCOMPLETE', retryable: true });
        addDropped(counts, read?.dropped);
        await checkAll(read?.candidates, modelRows[reader]);
      }

      // Consent can be withdrawn while the readers run: re-check every provider that answered before any model row is written.
      if (!degraded) {
        for (const provider of providersUsed) {
          if (!(await authorize(provider))) { degraded = 'consent_revoked'; break; }
        }
      }
    }
    // WHY: dropped BEFORE agreement. A rule row agreed with model rows carries agree_count 2 or 3, and W2 refuses a group whose agree_count does not match its rows.
    if (degraded) { modelRows.model_a = []; modelRows.model_b = []; }
    counts.rows = { rule: ruleRows.length, model_a: modelRows.model_a.length, model_b: modelRows.model_b.length };

    const allRows = [...ruleRows, ...modelRows.model_a, ...modelRows.model_b];
    const agreed = allRows.length > 0 ? await pipeline.agree(allRows, { fssVersionId: versionId, documentSha256: documentSha }) : { groups: [], stats: null };
    addDropped(counts, agreed?.stats?.dropped);

    // Write rule (W3 spec 10): per read group, existing readers E (the snapshot) against the new readers N.
    //   E empty            -> recordReads        E strictly inside N -> replaceReads (a rule-only run, then a models-on run)
    //   E equals N         -> recordReads (a repeat is fine)         anything else -> keep E, count a conflict
    // WHY: one transaction for the whole document. A failure half way rolls every group back, so a retry never meets model rows of a half-written read
    // (which would answer already_read and mark the document done). A group refused as changed is a savepoint inside it and costs only that group.
    const batch = `ptr-${job.id ?? 'run'}`.slice(0, 100);
    await repository.transaction(async () => {
      for (const group of agreed?.groups ?? []) {
        counts.groups += 1;
        if (truncated) { counts.writeConflicts += 1; continue; }
        const existing = existingReaders(group.termKey);
        const incoming = new Set(group.rows.map(row => row.reader));
        try {
          if (existing.size === 0 || sameSet(existing, incoming)) await repository.recordReads({ rows: group.rows, batch });
          else if (strictSubset(existing, incoming)) await repository.replaceReads({ rows: group.rows, batch });
          else counts.writeConflicts += 1;
        } catch (error) {
          if (error?.code !== 'PRODUCT_TERMS_INVALID') throw error;
          if (error.reason === 'group_changed' || error.reason === 'late_reader') { counts.writeConflicts += 1; continue; }
          // Any other refusal means a reader built a row the catalogue does not accept: retrying cannot change that.
          throw Object.assign(error, { retryable: false });
        }
      }
    });

    if (degraded) return finish(degraded);
    // A truncated read set wrote nothing: no marker, so the document is read again when the set is readable.
    return finish('stored', { marker: !truncated });
  }

  return Object.freeze({ enabled, queueFor, run });
}
