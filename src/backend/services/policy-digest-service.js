import { createHash } from 'node:crypto';
import { getPolicyFactKey } from '../../contracts/policy-facts.js';
import { containsContactValue, containsIdentifier } from '../../features/chat-answer-guard/index.js';
import { POLICY_DIGEST_BUILD_TASK, POLICY_DIGEST_PROMPT_VERSION } from '../../features/ai-analysis/gateway-contract.js';
import { gateText, gateTextForHousehold, sealModelInput } from '../../features/ai-analysis/privacy-evidence-gate.js';
import { looksLikeSchedule } from '../../features/policy-evidence/index.js';
import {
  DIGEST_GROUPS, DIGEST_PERSONAL_VALUE_KEYS, DIGEST_SECTIONS, groupForFactKey, mergeDropped, planCalls, openConflictLine, renderDigest, routePages, routeText, validateLines, withLineIds,
} from '../../features/policy-digest/index.js';
import { PROVIDER_ERROR_CLASSES } from '../../features/ai-analysis/provider-error-class.js';
import { holdsIdentityLabel, readInsurerPack } from './policy-evidence-service.js';
import { signatureFor } from './reference-data-port.js';

// Policy digest build job (W2 spec B1, B3, B5, B7, B8). One sealed digest per holding, built by ONE model from the household's own parse and the insurer's
// cached pack. The model proposes lines; code routes pages, gates every text, verifies every quote against the UNGATED source, decides conflicts and writes the
// markdown. The job carries identifiers only (holdingId, fingerprint prefix). Nothing here logs page text, statements, quotes or tokens: events hold codes and counts.
// Reader-facing wording lives in features/policy-digest (FOR LEGAL REVIEW). Consent: the household's chat grant (adultId null, a worker has no principal) is resolved
// and re-checked before every dispatch and again, for every provider used, inside the household lock at commit.

export const POLICY_DIGEST_JOB_KIND = 'holding.policy_digest';
export const POLICY_DIGEST_MAX_ATTEMPTS = 3;
const READY_STATUSES = Object.freeze(['parsed', 'conflicts', 'ready']);
const HEARTBEAT_MS = 20_000;
// Fallback worst-case cost of ONE digest call, used only when the gateway cannot report its reservation. Normally the worst call is the gateway's own
// reservation (48 KB in, POLICY_DIGEST_MAX_OUTPUT_TOKENS out at the dearest routed rate). The build guard compares ACTUAL spend (failed calls' real
// usage included) plus this against the cap, so a failed call whose reservation stays held in the ledger cannot starve the build.
const FALLBACK_WORST_CALL_USD = 0.08;
const COOLDOWN_MS = 6 * 3_600_000;
const MIN_CALL_GROUPS = 3;
const MIN_GROUPS_TO_STORE = 5;
const OWN_WINDOWS_PER_GROUP = 14;
const OWN_FACTS_PER_GROUP = 20;
const WINDOW_CHARS = 350;
const FACT_QUOTE_CHARS = 500;
const DOC_ID = /^[A-Za-z0-9_.-]{1,100}$/;
const FACT_ID = /^[A-Za-z0-9_.-]{1,100}$/;
const FP_PREFIX = /^[0-9a-f]{32}$/;
const HOLDING_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
// Data minimisation (B3): own text about premiums, the policy or proposal number, people, dates of birth, nominees or addresses is never sent.
const OWN_NEVER_SENT = /\b(?:premium|policy\s*(?:no|number|num)|proposal|nominee|date\s+of\s+birth|d\.?o\.?b|member\s+name|insured\s+name|proposer|address|due\s+date|agent\s+code|uin|self|spouse|son|daughter|father|mother|age[ds]?\s*\d+|years?\s+old|declared|disclosed)\b/i;
const FATAL_BUDGET = new Set(['budget_refused', 'budget_not_configured', 'reservation_limit', 'reservation_exceeded']);
// Why a build group failed (stored in build stats as a key, logged as a code). Closed set: no message text.
export const GROUP_FAILURE_CODES = Object.freeze(['provider_failure', 'budget_refused', 'invalid_output', 'input_rejected', 'call_cap']);
const GATE_REFUSALS = new Set(['RESTRICTED_EVIDENCE', 'EVIDENCE_SOURCE_LIMIT', 'PRIVACY_GATE_MALFORMED']);

const sha256 = text => createHash('sha256').update(text, 'utf8').digest('hex');
const coded = (code, message, retryable = true) => Object.assign(new Error(message), { code, retryable });
const permanent = (code, message) => coded(code, message, false);

export const policyDigestEnabled = (env = process.env) => env.POLICY_DIGEST_ENABLED === 'true';

/** POLICY_DIGEST_BUILD_MAX_USD: default 0.60, clamped to max(0.05, worstCallUsd) .. 2.00 (B7): a cap below one worst call could never start a call. */
export function digestBuildMaxUsd(env = process.env, worstCallUsd = 0) {
  const floor = Math.max(0.05, Number.isFinite(worstCallUsd) ? worstCallUsd : 0);
  const raw = env.POLICY_DIGEST_BUILD_MAX_USD;
  if (raw === undefined || String(raw).trim() === '') return Math.max(floor, 0.6);
  const value = Number(raw);
  if (!Number.isFinite(value)) return Math.max(floor, 0.6);
  return Math.min(Math.max(2, floor), Math.max(floor, value));
}

const sentencesOf = text => String(text).split(/(?<=[.!?])\s+|\n+/).map(part => part.trim()).filter(Boolean);
function windowsOf(text) {
  const out = [];
  let current = '';
  for (const sentence of sentencesOf(text)) {
    if (current && current.length + 1 + sentence.length > WINDOW_CHARS) { out.push(current); current = ''; }
    current = current ? `${current} ${sentence}` : sentence;
  }
  if (current) out.push(current);
  return out;
}
const labelOf = key => {
  const text = (getPolicyFactKey(key)?.label ?? String(key).replace(/_/g, ' ')).replace(/[^A-Za-z ,'/()-]/g, '').trim().slice(0, 79);
  return /^[A-Za-z]/.test(text) ? text : 'Policy term';
};
const countJson = value => JSON.stringify(value);

export function createPolicyDigestService({
  database, repository, holdingRepository, fssHandoffs, referenceCache, jobQueue, clauses = null, gateway, providerConsent, loadKnownIdentifiers,
  env = process.env, clock = () => new Date(), onEvent = () => {}, heartbeatRetryMs = 1_500,
}) {
  for (const [name, value] of Object.entries({ database, repository, holdingRepository, fssHandoffs, referenceCache, jobQueue, providerConsent, loadKnownIdentifiers })) {
    if (!value) throw new TypeError(`createPolicyDigestService needs ${name}.`);
  }
  const emit = event => { try { onEvent(Object.freeze(event)); } catch { /* observability must not stop work */ } };
  const enabled = () => policyDigestEnabled(env) && Boolean(gateway?.enabled) && typeof gateway?.callRouted === 'function';
  const modelIdNow = () => String(gateway?.candidates?.(POLICY_DIGEST_BUILD_TASK)?.[0]?.model ?? 'unrouted').slice(0, 120) || 'unrouted';

  // The current inputs of one holding, or { skip: <code> } when it cannot be built now. Reads only; no provider, no write.
  async function assemble({ householdId, holdingId }) {
    const holding = await holdingRepository.getHolding({ householdId, holdingId });
    if (!holding) return { skip: 'holding_gone' };
    if (!READY_STATUSES.includes(holding.status)) return { skip: 'not_parsed' };
    if (!holding.documentId) return { skip: 'no_document' };
    const link = await fssHandoffs.linkFor(holdingId);
    if (!link || link.householdId !== householdId || !link.versionId) return { skip: 'no_link' };
    const body = await readInsurerPack({ referenceCache, versionId: link.versionId });
    if (!body) return { skip: 'no_pack' };
    const linked = await holdingRepository.linkedDocuments({ householdId, holdingId });
    const wanted = [...new Set([holding.documentId, ...linked.map(item => item.documentId)])];
    const readable = await holdingRepository.readableDocuments({ householdId, documentIds: wanted });
    if (!readable.has(holding.documentId)) return { skip: 'not_readable' };
    const docIds = wanted.filter(id => readable.has(id)).sort();
    const docRows = await database.many(`SELECT id, case_id, content_sha256, consent_grant_id FROM document_uploads WHERE household_id = ? AND id = ANY(CAST(? AS text[])) ORDER BY id`, [householdId, docIds]);
    if (docRows.length !== docIds.length) return { skip: 'not_readable' };

    const own = Object.fromEntries(DIGEST_GROUPS.map(group => [group, { windows: [], facts: [] }]));
    const facts = [];
    const memory = await holdingRepository.currentMemory({ householdId, holdingId });
    const candidates = memory.filter(row => row.scopeKey === '' && row.tier === 'own_pdf' && ['extracted_unverified', 'conflicting'].includes(row.status)
      && (row.factClass === 'product_term' || (row.factClass === 'personal_value' && DIGEST_PERSONAL_VALUE_KEYS.includes(row.factKey))) && groupForFactKey(row.factKey));
    const places = candidates.length > 0 ? await holdingRepository.ownFactSources({ householdId, rows: candidates }) : new Map();
    for (const row of candidates) {
      const place = places.get(row.id);
      const quote = typeof place?.quote === 'string' ? place.quote.trim() : '';
      if (!quote || !Number.isSafeInteger(place.page) || place.page < 1 || !FACT_ID.test(row.id)) continue;
      if (containsContactValue(quote) || containsIdentifier(quote) || holdsIdentityLabel(quote) || looksLikeSchedule('', quote) || OWN_NEVER_SENT.test(quote)) continue;
      const group = groupForFactKey(row.factKey);
      if (own[group].facts.length >= OWN_FACTS_PER_GROUP) continue;
      const fact = { ref: `of:${row.id}`, label: labelOf(row.factKey), quote, page: place.page, documentId: place.documentId ?? null, group };
      own[group].facts.push(fact);
      facts.push(fact);
    }
    const windows = [];
    if (clauses) {
      const byCase = new Map();
      for (const row of docRows) if (row.case_id) byCase.set(row.case_id, [...(byCase.get(row.case_id) ?? []), row.id]);
      for (const [caseId, documentIds] of byCase) {
        const listed = await clauses.listClauses({ householdId, caseId, documentIds: documentIds.slice(0, 20) });
        for (const clause of listed) {
          if (!docIds.includes(clause.documentId) || !Number.isSafeInteger(clause.page) || clause.page < 1) continue;
          if (looksLikeSchedule(clause.sectionPath?.[0] ?? '', clause.text) || holdsIdentityLabel(clause.text)) continue;
          const clauseKey = sha256(String(clause.clauseId)).slice(0, 24);
          windowsOf(clause.text).forEach((text, index) => {
            if (looksLikeSchedule('', text) || holdsIdentityLabel(text) || containsIdentifier(text) || containsContactValue(text) || OWN_NEVER_SENT.test(text)) return;
            const groups = routeText(text);
            if (groups.length === 0) return;
            const entry = { ref: `op:${clauseKey}:${index}`, page: clause.page, text, documentId: clause.documentId };
            windows.push(entry);
            for (const group of groups) if (own[group].windows.length < OWN_WINDOWS_PER_GROUP) own[group].windows.push(entry);
          });
        }
      }
    }
    const packSignature = signatureFor(body);
    const modelId = modelIdNow();
    const ownInputSha = sha256(countJson({
      facts: facts.map(item => [item.ref, item.page, sha256(item.quote)]).sort((a, b) => (a[0] < b[0] ? -1 : 1)),
      windows: windows.map(item => [item.ref, item.page, sha256(item.text)]),
    }));
    const fp = sha256([link.versionId, packSignature, docRows.map(row => `${row.id}:${row.content_sha256}`).sort().join(','), ownInputSha, POLICY_DIGEST_PROMPT_VERSION, modelId].join('\n'));
    return {
      holding, link, body, packSignature, versionId: link.versionId, docIds, ownGrantIds: [...new Set(docRows.map(row => row.consent_grant_id).filter(Boolean))].sort(),
      own, ownInputSha, fp, modelId,
    };
  }

  // B1: queues a build when the holding is ready (own parse, link, pack) and no ready or partial row already rests on these exact inputs.
  async function queueIfStale({ householdId, holdingId }) {
    if (!enabled()) return { queued: false, reason: 'disabled' };
    if (typeof householdId !== 'string' || typeof holdingId !== 'string' || !HOLDING_ID.test(holdingId)) return { queued: false, reason: 'invalid' };
    const inputs = await assemble({ householdId, holdingId });
    if (inputs.skip) return { queued: false, reason: inputs.skip };
    const existing = await repository.getFingerprint({ householdId, holdingId });
    if (existing && existing.sourceFingerprint === inputs.fp && ['ready', 'partial'].includes(existing.status)) return { queued: false, reason: 'current' };
    const short = inputs.fp.slice(0, 32);
    const dedupeKey = `policy-digest:${sha256(holdingId).slice(0, 24)}:${short}`;
    // Retry cooldown (6 h): a failed row with these inputs, or a dead job under this key, is not retried at every collate. A partial row with the same inputs is
    // deliberately not rebuilt either (it waits for a source change).
    const since = new Date(clock().getTime() - COOLDOWN_MS).toISOString();
    if (existing && existing.sourceFingerprint === inputs.fp && existing.status === 'failed') {
      const failedRow = await repository.getDigest({ householdId, holdingId });
      if (failedRow && failedRow.updatedAt >= since) return { queued: false, reason: 'cooldown' };
    }
    if (await jobQueue.deadSince(dedupeKey, since)) return { queued: false, reason: 'cooldown' };
    const { job, created } = await jobQueue.enqueue({
      kind: POLICY_DIGEST_JOB_KIND, householdId, documentId: inputs.holding.documentId, consentGrantId: null, payload: { holdingId, fp: short },
      dedupeKey, maxAttempts: POLICY_DIGEST_MAX_ATTEMPTS,
    });
    emit({ type: 'policy_digest.queued', created });
    return { queued: created, reason: created ? 'queued' : 'in_flight', jobId: job.id };
  }

  // Heartbeat bookkeeping for one running job (B1 lease): before every model call and every 20 s. A refused heartbeat or an abort stops the build.
  function leaseFor({ job, signal }) {
    const controller = new AbortController();
    let lostFlag = false;
    const lose = () => { lostFlag = true; controller.abort(); };
    // `selfLost`: this service decided the lease was lost (a refused or twice-failed heartbeat); the worker's own signal did not abort.
    let selfLost = false;
    if (signal) { if (signal.aborted) lose(); else signal.addEventListener('abort', lose, { once: true }); }
    const attempt = () => jobQueue.heartbeat({ id: job.id, workerId: job.lockedBy, attempt: job.attempt });
    const beat = async () => {
      if (lostFlag) return false;
      let held = false;
      try { held = await attempt(); } catch {
        // One transient error (a pool or lock wait) is retried once after a short pause; two in a row are not a confirmed lease.
        emit({ type: 'policy_digest.heartbeat', outcome: 'error' });
        await new Promise(resolve => { const timer = setTimeout(resolve, heartbeatRetryMs); timer.unref?.(); });
        try { held = await attempt(); } catch { held = false; emit({ type: 'policy_digest.heartbeat', outcome: 'error' }); }
      }
      if (!held) {
        if (!lostFlag) { selfLost = !signal?.aborted; emit({ type: 'policy_digest.heartbeat', outcome: 'refused' }); }
        lose();
      }
      return held;
    };
    const timer = setInterval(() => { void beat(); }, HEARTBEAT_MS);
    timer.unref?.();
    return { beat, lost: () => lostFlag, selfLost: () => selfLost, signal: controller.signal, stop: () => clearInterval(timer) };
  }

  const authorizerFor = householdId => async provider => {
    const grantId = await providerConsent.resolve({ householdId, adultId: null, kind: 'chat', provider });
    if (!grantId) return null;
    await providerConsent.require({ householdId, adultId: null, grantId, kind: 'chat', provider });
    return { grantId, provider };
  };

  // Re-checks every input and consent inside the household lock, then writes. false = nothing stored.
  async function commit({ householdId, holdingId, inputs, grants, row, lease, onlyIfNoServed = false }) {
    return fssHandoffs.withHousehold(householdId, async () => {
      const current = await assemble({ householdId, holdingId });
      if (current.skip || current.fp !== inputs.fp || current.versionId !== inputs.versionId) return false;
      for (const [provider, grantIds] of grants) {
        for (const grantId of grantIds) {
          try { await providerConsent.require({ householdId, adultId: null, grantId, kind: 'chat', provider }); } catch (error) {
            if (error?.code === 'CONSENT_REQUIRED') return false;
            throw error;
          }
        }
      }
      if (onlyIfNoServed) {
        const served = await repository.getFingerprint({ householdId, holdingId });
        if (served && served.status !== 'failed') return false;
      }
      if (!(await lease.beat())) return false;
      await repository.upsertDigest({
        householdId, holdingId, sourceFingerprint: inputs.fp, fssVersionId: inputs.versionId, packSignature: inputs.packSignature,
        ownDocumentIds: inputs.docIds, ownConsentGrantIds: [...new Set([...inputs.ownGrantIds, ...[...grants.values()].flatMap(set => [...set])])], promptVersion: POLICY_DIGEST_PROMPT_VERSION, now: clock().toISOString(), ...row,
      });
      return true;
    });
  }

  async function openConflictLines({ householdId, holdingId }) {
    const conflicts = await holdingRepository.listConflicts({ householdId, holdingId, pendingOnly: true });
    return conflicts.map(item => openConflictLine(labelOf(item.factKey)));
  }

  async function build({ job, householdId, holdingId, inputs, lease }) {
    const worstCall = (() => { const w = Number(gateway.worstReservationUsd?.(POLICY_DIGEST_BUILD_TASK)); return Number.isFinite(w) && w > 0 ? w : FALLBACK_WORST_CALL_USD; })();
    const maxUsd = digestBuildMaxUsd(env, worstCall);
    const stats = { calls: 0, tokens_in: 0, tokens_out: 0, usd_micro: 0, dropped: {}, unrouted_pages: 0, dropped_pages: 0, clipped_pages: 0, overflow_calls: 0, groups_ok: 0, groups_failed: 0, lines_dropped: 0 };
    const authorize = authorizerFor(householdId);
    let known;
    const loader = () => (known ??= loadKnownIdentifiers(householdId));
    // `ownDocumentText` is true for text drawn from the holding's own document: the gate refuses it while a holding has no printed member (A-F1).
    const gate = async (text, maxBytes = 64_000, ownDocumentText = false) => {
      try { return await gateTextForHousehold(text, { householdId, loadKnownIdentifiers: loader, maxBytes, documentText: ownDocumentText, holdingId }); } catch (error) {
        if (GATE_REFUSALS.has(error?.code)) return null;
        throw error;
      }
    };

    // Insurer pages: one text per (document, page); routed on the ungated text, gated before it can be sent. A page the gate refuses is left out.
    const shaOf = new Map();
    for (const document of Array.isArray(inputs.body.documents) ? inputs.body.documents : []) {
      // The pack cache names the page hash pageSha256; the FSS export cache names it contentSha256 (schemas.js parseExportPage).
      for (const page of Array.isArray(document.pages) ? document.pages : []) shaOf.set(`${document.documentId}|${page.pageNumber}`, page.pageSha256 ?? page.contentSha256);
    }
    const pageTexts = new Map();
    for (const chunk of inputs.body.chunks) {
      if (typeof chunk?.text !== 'string' || !Number.isSafeInteger(chunk.pageNumber) || chunk.pageNumber < 1 || !DOC_ID.test(String(chunk.documentId))) continue;
      const key = `${chunk.documentId}|${chunk.pageNumber}`;
      pageTexts.set(key, pageTexts.has(key) ? `${pageTexts.get(key)}\n${chunk.text}` : chunk.text);
    }
    const pages = [...pageTexts.entries()].map(([key, text]) => {
      const [documentId, number] = [key.slice(0, key.lastIndexOf('|')), Number(key.slice(key.lastIndexOf('|') + 1))];
      return { documentId, pageNumber: number, text, pageSha256: shaOf.get(key) };
    });
    const routed = routePages(pages);
    stats.unrouted_pages = routed.stats.unrouted_pages;
    stats.dropped_pages = routed.stats.dropped_pages;
    const alias = new Map();
    for (const documentId of [...new Set(pages.map(page => page.documentId))].sort()) alias.set(documentId, `d${alias.size}`);
    const records = new Map(); // payload ref -> { source, text (ungated), page, documentId, versionId, realRef, rehydrate, gated }
    const gatedPage = new Map();
    const routedGated = Object.fromEntries(DIGEST_GROUPS.map(group => [group, []]));
    for (const group of DIGEST_GROUPS) {
      for (const page of routed.byGroup[group]) {
        const key = `${page.documentId}|${page.pageNumber}`;
        if (!gatedPage.has(key)) {
          const result = await gate(page.text);
          if (!result) { gatedPage.set(key, null); stats.dropped_pages += 1; } else {
            const ref = `ip:${alias.get(page.documentId)}:${page.pageNumber}`;
            records.set(ref, { source: 'insurer_wording', text: page.text, page: page.pageNumber, documentId: page.documentId, versionId: inputs.versionId, realRef: `ip:${page.documentId}:${page.pageNumber}`, rehydrate: result.rehydrate, gated: result.gated });
            gatedPage.set(key, { ref, text: result.gated.text, documentId: alias.get(page.documentId), pageNumber: page.pageNumber });
          }
        }
        const entry = gatedPage.get(key);
        if (entry) routedGated[group].push({ documentId: entry.documentId, pageNumber: entry.pageNumber, text: entry.text });
      }
    }
    // Own windows and facts: every one passes the gate; one the gate refuses is left out.
    const ownGated = {};
    const ownKeep = new Map();
    for (const group of DIGEST_GROUPS) {
      ownGated[group] = { windows: [], facts: [] };
      for (const item of inputs.own[group].windows) {
        if (!ownKeep.has(item.ref)) {
          const result = await gate(item.text, 64_000, true);
          ownKeep.set(item.ref, result ? { text: result.gated.text } : null);
          if (result) records.set(item.ref, { source: 'own_pdf', text: item.text, page: item.page, documentId: item.documentId, versionId: null, realRef: item.ref, rehydrate: result.rehydrate, gated: result.gated });
        }
        if (ownKeep.get(item.ref)) ownGated[group].windows.push({ ref: item.ref, page: item.page, text: ownKeep.get(item.ref).text });
      }
      for (const item of inputs.own[group].facts) {
        if (!ownKeep.has(item.ref)) {
          const result = await gate(item.quote.slice(0, FACT_QUOTE_CHARS), 64_000, true);
          ownKeep.set(item.ref, result ? { text: result.gated.text } : null);
          if (result) records.set(item.ref, { source: 'own_pdf', text: item.quote, page: item.page, documentId: item.documentId, versionId: null, realRef: item.ref, rehydrate: result.rehydrate, gated: result.gated, label: item.label });
        }
        if (ownKeep.get(item.ref)) ownGated[group].facts.push({ ref: item.ref, label: item.label, value: ownKeep.get(item.ref).text, page: item.page });
      }
    }

    const plan = planCalls({ routed: routedGated, own: ownGated });
    stats.clipped_pages = plan.stats.clipped_pages;
    stats.overflow_calls = plan.stats.overflow_calls;
    // A group that lost calls to the 24-call cap is failed (its sections read "Not built").
    const failedGroups = new Set();
    const groupFailures = {};
    if (plan.stats.overflow_calls > 0) {
      for (const group of DIGEST_GROUPS) {
        const alone = planCalls({ routed: { [group]: routedGated[group] }, own: { [group]: ownGated[group] } });
        const inFull = plan.calls.filter(call => call.group === group).length;
        if (alone.calls.length + alone.stats.overflow_calls > inFull) { failedGroups.add(group); groupFailures[group.toLowerCase()] = 'call_cap'; }
      }
    }

    const seen = new Set();
    const grants = new Map();
    const lines = [];
    const modelIds = [];
    let stopped = false;
    let revoked = false;

    const sealed = spec => {
      const pagesOut = [];
      for (const page of spec.pages) {
        const record = records.get(page.ref);
        if (!record) continue;
        let gated = record.gated;
        if (gated.text !== page.text) {
          try { gated = gateText(page.text, { knownIdentifiers: [], regate: true, maxBytes: 64_000 }); } catch { continue; }
        }
        pagesOut.push({ ref: page.ref, source: record.source, page: record.page, text: gated });
      }
      const factsOut = spec.own_facts.map(fact => ({ ref: fact.ref, label: fact.label, value: records.get(fact.ref).gated, page: fact.page ?? null }));
      if (pagesOut.length + factsOut.length === 0) return null;
      return sealModelInput(POLICY_DIGEST_BUILD_TASK, { payload: { group: spec.group, sections: spec.sections, pages: pagesOut, own_facts: factsOut } });
    };

    const accept = (spec, output) => {
      const sources = new Map();
      for (const entry of [...spec.pages, ...spec.own_facts]) {
        const record = records.get(entry.ref);
        if (record) sources.set(entry.ref, { source: record.source, text: record.text, page: record.page, documentId: record.documentId, versionId: record.versionId });
      }
      const restored = (Array.isArray(output?.lines) ? output.lines : []).map(line => {
        const record = records.get(line?.ref);
        return record && line && typeof line === 'object' ? { ...line, quote: record.rehydrate(line.quote), statement: record.rehydrate(line.statement) } : line;
      });
      const { kept, dropped } = validateLines(restored, { sections: spec.sections, sources }, { seen });
      mergeDropped(stats.dropped, dropped);
      return kept.map(line => ({ ...line, sourceRef: records.get(line.ref).realRef }));
    };

    // Real usage that failed calls reported (the gateway settled them at it): counted so the budget guard and the build stats see it.
    const addUsage = used => {
      if (!used || typeof used !== 'object') return;
      if (Number.isFinite(used.costUsd) && used.costUsd > 0) stats.usd_micro += Math.round(used.costUsd * 1_000_000);
      if (Number.isInteger(used.inputTokens) && used.inputTokens > 0) stats.tokens_in += used.inputTokens;
      if (Number.isInteger(used.outputTokens) && used.outputTokens > 0) stats.tokens_out += used.outputTokens;
    };

    // A failed dispatch carries one code from GROUP_FAILURE_CODES; the group's first failure is stored in the build stats.
    const failed = code => ({ ok: false, lines: [], code });
    // One dispatch. { ok, lines, code? } ; throws only to stop the whole build (lease lost, consent withdrawn).
    async function runCall(spec, canSplit) {
      if (lease.lost()) throw Object.assign(new Error('lease lost'), { stopBuild: 'lease_lost' });
      if (stopped) return failed('budget_refused');
      if (stats.usd_micro / 1_000_000 + worstCall > maxUsd + 1e-9) { stopped = true; return failed('budget_refused'); }
      const input = sealed(spec);
      if (!input) return failed('input_rejected');
      if (!(await lease.beat())) throw Object.assign(new Error('lease lost'), { stopBuild: 'lease_lost' });
      stats.calls += 1;
      let result;
      try {
        result = await gateway.callRouted({ task: POLICY_DIGEST_BUILD_TASK, input, householdId, signal: lease.signal, authorize });
      } catch (error) {
        addUsage(error?.failedUsage);
        if (lease.lost()) throw Object.assign(new Error('lease lost'), { stopBuild: 'lease_lost' });
        if (error?.code === 'CONSENT_REQUIRED') throw Object.assign(new Error('consent withdrawn'), { stopBuild: 'consent_revoked' });
        if (FATAL_BUDGET.has(error?.code)) { stopped = true; return failed('budget_refused'); }
        if (error?.code === 'gateway_busy') { stopped = true; return failed('provider_failure'); }
        if (error?.code === 'aborted') throw Object.assign(new Error('lease lost'), { stopBuild: 'lease_lost' });
        emit({ type: 'policy_digest.call_failed', error_class: PROVIDER_ERROR_CLASSES.includes(error?.errorClass) ? error.errorClass : 'unknown' });
        return canSplit ? splitRetry(spec, 'provider_failure') : failed('provider_failure');
      }
      if (!result || result.metadata?.calls === 0) {
        const reason = result?.metadata?.unavailableReason;
        if (reason === 'consent_required') throw Object.assign(new Error('consent withdrawn'), { stopBuild: 'consent_revoked' });
        return failed('provider_failure');
      }
      addUsage(result.failedUsage);
      stats.tokens_in += Number(result.metadata.inputTokens) || 0;
      stats.tokens_out += Number(result.metadata.outputTokens) || 0;
      stats.usd_micro += Math.round((Number(result.metadata.costUsd) || 0) * 1_000_000);
      if (typeof result.metadata.model === 'string') modelIds.push(result.metadata.model);
      if (result.authorization?.grantId && result.authorization?.provider) grants.set(result.authorization.provider, new Set([...(grants.get(result.authorization.provider) ?? []), result.authorization.grantId]));
      if (result.output?.status !== 'extracted_unverified' && result.output?.status !== 'unknown') return canSplit ? splitRetry(spec, 'invalid_output') : failed('invalid_output');
      // Lines the schema stage dropped (over-long quote or statement, bad label or status) are counted; a call that dropped more lines than it kept is not ok
      // (it is split once; a half that still drops more than it keeps leaves the group not ok).
      const schemaDropped = Number.isInteger(result.output?.lines_dropped) ? result.output.lines_dropped : 0;
      stats.lines_dropped += schemaDropped;
      if (schemaDropped > (Array.isArray(result.output?.lines) ? result.output.lines.length : 0)) return canSplit ? splitRetry(spec, 'invalid_output') : failed('invalid_output');
      return { ok: true, lines: accept(spec, result.output) };
    }

    // One level only: halves of the call's pages and facts. Both halves must succeed.
    async function splitRetry(spec, code) {
      const entries = [...spec.pages.map(page => ({ page })), ...spec.own_facts.map(fact => ({ fact }))];
      if (entries.length < 2) return failed(code);
      const middle = Math.ceil(entries.length / 2);
      const half = part => ({ group: spec.group, sections: spec.sections, pages: part.filter(item => item.page).map(item => item.page), own_facts: part.filter(item => item.fact).map(item => item.fact) });
      const first = await runCall(half(entries.slice(0, middle)), false);
      const second = first.ok ? await runCall(half(entries.slice(middle)), false) : { ok: false, lines: [] };
      const ok = first.ok && second.ok;
      return { ok, lines: [...first.lines, ...second.lines], ...(ok ? {} : { code: first.code ?? second.code ?? code }) };
    }

    const groupLines = new Map();
    const okGroups = new Set();
    const callOk = new Set();
    for (const group of DIGEST_GROUPS) {
      const specs = plan.calls.filter(call => call.group === group);
      let ok = !failedGroups.has(group);
      const collected = [];
      for (const spec of specs) {
        if (!ok) break;
        let outcome;
        try { outcome = await runCall(spec, true); } catch (error) {
          if (error?.stopBuild === 'consent_revoked') revoked = true;
          if (error?.stopBuild) return { stop: error.stopBuild };
          throw error;
        }
        if (!outcome.ok) { ok = false; groupFailures[group.toLowerCase()] = GROUP_FAILURE_CODES.includes(outcome.code) ? outcome.code : 'provider_failure'; }
        collected.push(...outcome.lines);
      }
      if (ok && specs.length > 0) callOk.add(group);
      if (ok) { okGroups.add(group); groupLines.set(group, collected); stats.groups_ok += 1; } else {
        stats.groups_failed += 1;
        // One coded operational line per failed group (fixed shape): never a message, a page or an identifier.
        emit({ type: 'policy_digest.group_failed', group, code: groupFailures[group.toLowerCase()] ?? 'provider_failure' });
      }
    }
    // Stored as { gN: { code: 1 } }: build stats hold counts only, so a failure code is a key with a count of 1 (lowercase key, closed code set).
    stats.group_failures = Object.fromEntries(DIGEST_GROUPS.filter(group => !okGroups.has(group)).map(group => [group.toLowerCase(), { [groupFailures[group.toLowerCase()] ?? 'provider_failure']: 1 }]));
    if (revoked) return { stop: 'consent_revoked' };

    const sectionsBuilt = DIGEST_SECTIONS.filter(section => okGroups.has(section.group)).map(section => section.key);
    for (const group of DIGEST_GROUPS) lines.push(...(groupLines.get(group) ?? []));
    return { stats, okGroups, callOk, sectionsBuilt, lines, grants, modelIds };
  }

  // A loss the worker signalled returns (the worker marks the lease lost). A loss this service detected itself must NOT end as a success: it throws a
  // retryable error (the fenced fail() is a no-op when the lease truly is gone), so the job is retried instead of silently completing.
  const lostOutcome = lease => {
    if (lease.selfLost()) throw coded('DIGEST_LEASE_LOST', 'The digest job lost its lease.', true);
    return 'lease_lost';
  };

  // The job. Resolves an outcome code (for tests and events); throws a coded error to retry or dead-letter.
  async function handle({ job, signal } = {}) {
    const householdId = job?.householdId;
    const holdingId = job?.payload?.holdingId;
    const shortFp = job?.payload?.fp;
    if (job?.kind !== POLICY_DIGEST_JOB_KIND || typeof householdId !== 'string' || typeof holdingId !== 'string' || !HOLDING_ID.test(holdingId) || !FP_PREFIX.test(String(shortFp))) {
      throw permanent('JOB_PAYLOAD_INVALID', 'The job is not a policy digest job.');
    }
    if (!enabled()) return 'disabled';
    if (signal?.aborted) return 'lease_lost';
    const inputs = await assemble({ householdId, holdingId });
    if (inputs.skip) return 'skipped';
    if (inputs.fp.slice(0, 32) !== shortFp) { emit({ type: 'policy_digest.superseded' }); return 'superseded'; }
    const existing = await repository.getFingerprint({ householdId, holdingId });
    if (existing && existing.sourceFingerprint === inputs.fp && ['ready', 'partial'].includes(existing.status)) return 'noop';
    // B5: a chat grant for at least one ready provider, resolved before anything is built. None: complete, store nothing.
    const providers = gateway.candidates?.(POLICY_DIGEST_BUILD_TASK);
    if (Array.isArray(providers)) {
      if (providers.length === 0) return 'no_provider';
      let any = false;
      for (const { provider } of providers) if (await providerConsent.resolve({ householdId, adultId: null, kind: 'chat', provider })) { any = true; break; }
      if (!any) { emit({ type: 'policy_digest.no_consent' }); return 'no_consent'; }
    }
    const lease = leaseFor({ job, signal });
    let built;
    try { built = await build({ job, householdId, holdingId, inputs, lease }); } finally { lease.stop(); }
    if (built.stop === 'lease_lost') { emit({ type: 'policy_digest.lease_lost' }); return lostOutcome(lease); }
    if (built.stop === 'consent_revoked') { emit({ type: 'policy_digest.consent_revoked' }); return 'consent_revoked'; }
    const { stats, okGroups, callOk, sectionsBuilt, lines, grants, modelIds } = built;
    const modelId = modelIds[0] ?? inputs.modelId;
    const modelGrant = [...([...grants.values()][0] ?? [])][0] ?? null;
    const base = { modelConsentGrantId: modelGrant, modelId };
    const last = Number(job.attempt) >= Number(job.maxAttempts);

    if (okGroups.size < MIN_GROUPS_TO_STORE || callOk.size < MIN_CALL_GROUPS) {
      // Fewer than 5 groups: nothing served is replaced. After the last attempt a failed row records the counts (only when no served digest exists).
      if (last) await commit({ householdId, holdingId, inputs, grants, lease, onlyIfNoServed: true, row: { ...base, status: 'failed', sectionsBuilt: [], lineIds: [], buildStats: stats } });
      emit({ type: 'policy_digest.incomplete', groups_ok: stats.groups_ok, last });
      throw coded('DIGEST_BUILD_INCOMPLETE', 'The digest could not be built.', true);
    }

    const withIds = withLineIds(holdingId, lines);
    const openConflicts = await openConflictLines({ householdId, holdingId });
    const rendered = renderDigest({ lines: withIds, sectionsBuilt, openConflicts });
    const status = okGroups.size === DIGEST_GROUPS.length ? 'ready' : 'partial';
    if (!(await lease.beat())) return lostOutcome(lease);
    const stored = await commit({
      householdId, holdingId, inputs, grants, lease,
      row: { ...base, status, digestMd: rendered.markdown, lineIndex: rendered.lineIndex, sectionsBuilt, lineIds: [...new Set(rendered.lineIndex.map(item => item.id))], buildStats: stats },
    });
    emit({ type: stored ? 'policy_digest.stored' : 'policy_digest.not_stored', status, calls: stats.calls });
    if (!stored && lease.selfLost()) return lostOutcome(lease);
    return stored ? status : 'not_stored';
  }

  return Object.freeze({ enabled, queueIfStale, handle, assemble });
}
