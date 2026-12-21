import { createHash } from 'node:crypto';
import { createInsuranceDataClient, referenceDataEnabled, ReferenceDataError } from '../../integrations/index.js';
import { createImportedReferenceClient, referenceImportMode } from './reference-data-import.js';
import { detectInsurerMatches, printedUinsIn, DETECTION_PAGES } from '../../features/insurer-detection/index.js';
import { printedUinRelation, uinKey } from '../../features/policy-identification/index.js';
import { flattenBlock } from '../../features/ai-analysis/eval-extractor.js';
import { createStoredPagesReader } from './readable-document.js';
import { cacheKeyFor, signatureFor } from './reference-data-port.js';
import { holdingsEnabled } from './holdings-flag.js';
import { insurerSlugFor } from '../../contracts/insurer-slugs.js';

// Holding product service (S-A3). Off unless HOLDINGS_ENABLED is exactly "true".
//
//   candidates()      local detection: pages 1 to 3 of the stored OCR text against the cached public registry names. Returns at most
//                     three { candidateId, insurerName, productName, rank }. The text is read through the shared consent gate and
//                     never leaves this process. The UIN is returned only with `withCardFields` (setup confirm card, RM2.1).
//   confirmProduct()  the owner picks a candidate. The server resolves the product and its UIN from the registry and writes the
//                     insurer and plan to policy_profiles as the owner's own statement (state 'reported'), then links
//                     the holding and queues a reference import. The response carries the holding id, status and profile version.
//                     It compares the UIN printed on the document with the picked product's UIN: a printed UIN that differs stores the
//                     UIN as conflicting and reports no names, so no insurer wording is fetched.
//   importRegistry()  job: pages the registry listing into reference_cache ('registry/snapshot-v1').
//   importReference() job: fetches the export for one confirmed UIN into reference_cache. The job carries identifiers only; the UIN
//                     is read from the household's own policy_profiles row. reference_cache never gets a household column.
// UIN rule: the UIN stays in backend rows and in calls to the reference service. The only response that shows it is the setup confirm card
// (public registry value, display only; confirmProduct never reads a UIN from a request).

export { holdingsEnabled };
export const REFERENCE_IMPORT_JOB_KIND = 'reference.import';
export const DETECT_INSURER_JOB_KIND = 'holding.detect_insurer';
export const REGISTRY_CACHE_KEY = 'registry/snapshot-v1';
export const REGISTRY_TTL_MS = 24 * 60 * 60 * 1000;
export const EXPORT_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_REGISTRY_PAGES = 50;
const MAX_REGISTRY_PRODUCTS = 5000;
const CHUNK_CHARS = 1200;
/** Bump when chunking rules change: a cached export built by an older chunker is stale and is pulled again. */
export const CHUNKER_VERSION = 3;
export const MAX_CHUNKS = 3000;
const sha256 = value => createHash('sha256').update(value, 'utf8').digest('hex');

const coded = (code, message, statusCode, extra = {}) => Object.assign(new Error(message), { code, statusCode, ...extra });
const notFound = () => coded('HOLDING_NOT_FOUND', 'Holding was not found.', 404);

/** Queue dedupe key: sha256 hex (64 characters) of kind, scope, identifier and version. One live job per tuple. */
export const referenceImportDedupeKey = ({ scope, identifier, version = 'v1' }) => sha256(`${REFERENCE_IMPORT_JOB_KIND}\u0000${scope}\u0000${identifier}\u0000${version}`);

/** The export key in reference_cache: a digest of the UIN, so the key shape is fixed and carries nothing else. */
export const exportCacheKey = uin => cacheKeyFor('products.exportByUin', { uin });

// UINs on policy documents are letters and digits only; registry rows may carry separators.
const profileUin = value => (typeof value === 'string' ? value.toUpperCase().replace(/[\s/._-]/g, '') : '');

// The confirm card shows the same normalised UIN that confirmProduct stores, or null. Why null and not '': the app schema reads
// ^[A-Z0-9]{8,24}$ or null, and an empty string would fail it. A value that fails the pattern after normalisation is dropped whole,
// never trimmed or cut to fit, so the card can never show a UIN the registry did not hold.
const CARD_UIN = /^[A-Z0-9]{8,24}$/;
export const cardUinFor = value => {
  const uin = profileUin(value);
  return CARD_UIN.test(uin) ? uin : null;
};

// No cut after an abbreviation or numbering label ("Rs. 5,00,000", "No. 3", "Sec. 4"), after a list label at line or clause start ("e.", "4.", "iv."),
// or after a colon that ends a short heading ("Section 3: Exclusions", at most 4 words since line start).
const LIST_LABEL = String.raw`(?:^|[.;:]\s|\()(?:[a-zA-Z]|[ivxlIVXL]{1,4}|\d{1,2})`;
const SENTENCE_END = new RegExp(
  String.raw`(?:(?<!\b(?:Rs|No|Nos|Sr|Sec|Cl|Dr|viz|approx|e\.g|i\.e|etc|vs|Ltd|Pvt|Co|Art|Para|Reg|Fig))(?<!${LIST_LABEL})[.;]|(?<!${LIST_LABEL})(?<!^(?:\S+\s+){0,3}\S+):)\s+(?=[A-Z(\d])`,
  'gm',
);

/** Contiguous slices of one paragraph, each at most CHUNK_CHARS: cut at a sentence end past a third of the window, else at whitespace, else hard. */
function splitParagraph(paragraph) {
  const parts = [];
  let start = 0;
  while (start < paragraph.length) {
    if (paragraph.length - start <= CHUNK_CHARS) { parts.push(paragraph.slice(start)); break; }
    const window = paragraph.slice(start, start + CHUNK_CHARS);
    let end = 0;
    for (const m of window.matchAll(SENTENCE_END)) {
      const stop = m.index + m[0].length;
      if (stop > CHUNK_CHARS / 3) end = stop;
    }
    if (end === 0) {
      const ws = [...window.matchAll(/\s+/g)].at(-1);
      if (ws && ws.index + ws[0].length > 0 && ws.index > 0) end = ws.index + ws[0].length;
    }
    if (end === 0) end = CHUNK_CHARS;
    parts.push(paragraph.slice(start, start + end));
    start += end;
  }
  return parts;
}

/**
 * Deterministic chunks of the exported pages (no model, no embedding): paragraphs packed up to CHUNK_CHARS.
 * Chunks past MAX_CHUNKS are dropped to bound the cached body; `onTruncated({ kept, dropped })` fires once so the loss is never silent.
 */
export function chunkExport(documents, { onTruncated } = {}) {
  const chunks = [];
  let dropped = 0;
  for (const document of documents) {
    for (const page of document.sourcePages) {
      let current = '';
      let index = 0;
      const flush = () => {
        if (current.trim() && chunks.length < MAX_CHUNKS) {
          chunks.push({ id: `${document.documentId}:p${page.pageNumber}:c${index}`, documentId: document.documentId, pageNumber: page.pageNumber, text: current.trim() });
          index += 1;
        } else if (current.trim()) {
          dropped += 1;
        }
        current = '';
      };
      for (const paragraph of page.text.split(/\n{2,}|\r\n{2,}/)) {
        for (const part of splitParagraph(paragraph)) {
          if (current.length + part.length + 1 > CHUNK_CHARS) flush();
          current += `${current ? '\n' : ''}${part}`;
        }
      }
      flush();
    }
  }
  if (dropped > 0 && onTruncated) onTruncated({ kept: chunks.length, dropped });
  return chunks;
}

export function createHoldingProductService({
  repository, policyHoldings, policyProfiles, referenceCache, jobQueue, ocr, pipeline = null, env = process.env, clock = () => new Date(), client = null, onEvent = () => {},
  // A function returning the policy slot service: it is built after this service, hence a getter. Null = no slot gate.
  slots = null,
}) {
  for (const [name, dep] of Object.entries({ repository, policyHoldings, policyProfiles, referenceCache, jobQueue, ocr })) {
    if (!dep) throw new TypeError(`createHoldingProductService needs ${name}.`);
  }
  const enabled = () => holdingsEnabled(env);
  const requireEnabled = () => { if (!enabled()) throw coded('HOLDINGS_DISABLED', 'Holdings are disabled.', 503); };
  const readStoredPages = createStoredPagesReader({ ocr, clock });
  let built = client;
  // Import mode (no service URL): jobs read the rows an owner_approved import wrote (pipeline stage 5), never the network.
  const reference = () => {
    built ??= referenceImportMode(env) ? createImportedReferenceClient({ referenceCache }) : createInsuranceDataClient({ env });
    return built;
  };

  // A stale but validly signed snapshot is still served: a stale product list beats no list. It also queues one deduped refresh so
  // products FSS imported since the snapshot become detection candidates. A refresh problem never fails the caller.
  async function readRegistry(householdId) {
    const row = await referenceCache.get(REGISTRY_CACHE_KEY);
    if (!row || row.signature !== signatureFor(row.body)) return null;
    if (row.fresh === false) {
      try {
        await enqueueRegistryRefresh(householdId);
      } catch {
        // Swallowed on purpose: the stale body below is the answer; the next read queues the refresh again.
      }
    }
    return row.body;
  }

  async function enqueueRegistryRefresh(householdId) {
    if (!referenceDataEnabled(env)) return;
    await jobQueue.enqueue({
      kind: REFERENCE_IMPORT_JOB_KIND, householdId, payload: { scope: 'registry' },
      dedupeKey: referenceImportDedupeKey({ scope: 'registry', identifier: 'snapshot-v1' }),
    });
    // The network hospital directory refreshes on the same trigger (S-C2). One live job at a time.
    await jobQueue.enqueue({
      kind: REFERENCE_IMPORT_JOB_KIND, householdId, payload: { scope: 'hospitals' },
      dedupeKey: referenceImportDedupeKey({ scope: 'hospitals', identifier: 'directory-v1' }),
    });
  }

  // First pages only, flattened to text. Null when the text may not be read now.
  async function firstPagesText(document) {
    const stored = await readStoredPages(document);
    if (!stored) return null;
    let text = '';
    for (const page of stored.pages) {
      if (page.page > DETECTION_PAGES) continue;
      for (const block of page.blocks ?? []) text += `${flattenBlock(block)}\n`;
    }
    return text;
  }

  // uploaded -> insurer_pending only; later statuses stay (the flow never moves backwards). The repository audits the change.
  async function markInsurerPending({ householdId, adultId, holdingId }) {
    if ((await repository.get(holdingId))?.status !== 'uploaded') return;
    await policyHoldings.setStatus({ householdId, adultId, holdingId, status: 'insurer_pending' });
  }

  async function detect({ householdId, document }) {
    const text = await firstPagesText(document);
    if (text === null) throw coded('HOLDING_DOCUMENT_NOT_READABLE', 'The document text is not available yet.', 409);
    const registry = await readRegistry(householdId);
    if (!registry) {
      await enqueueRegistryRefresh(householdId);
      throw coded('HOLDING_REGISTRY_UNAVAILABLE', 'The product list is not ready yet. Try again shortly.', 503, { retryable: true });
    }
    const { candidates, printedUins } = detectInsurerMatches({ text, registry });
    return { candidates: candidates.map(({ uinMatched, ...rest }) => Object.freeze(rest)), matches: candidates, printedUins, registry };
  }

  return Object.freeze({
    enabled,

    /**
     * Owner read: up to three candidates for the holding's document.
     * `withCardFields` (RM2.1, setup confirm card only) adds the public registry `uin` (same normalisation confirmProduct uses) and
     * `insurerSlug` to each row. It is off for the product-candidates route, whose body stays free of any UIN.
     */
    async candidates({ holding, document, adultUserId = null, withCardFields = false }) {
      requireEnabled();
      const { candidates: found, matches, printedUins, registry } = await detect({ householdId: holding.householdId, document });
      const products = new Map((registry.products ?? []).map(product => [product.productId, product]));
      const insurers = new Map((registry.insurers ?? []).map(insurer => [insurer.id, insurer]));
      const candidates = withCardFields
        ? matches.map(match => {
          const product = products.get(match.candidateId);
          const { uinMatched, ...candidate } = match;
          return Object.freeze({
            ...candidate, uin: cardUinFor(product?.uinRaw), insurerSlug: insurerSlugFor(insurers.get(product?.insurerId)?.canonicalName),
            uinMatched, printedUin: uinMatched ? (uinKey(product?.uinRaw) || null) : (printedUins[0] ?? null), matchBasis: uinMatched ? 'uin' : 'name',
          });
        })
        : found;
      if (candidates.length > 0) await markInsurerPending({ householdId: holding.householdId, adultId: adultUserId, holdingId: holding.id });
      const profile = await policyProfiles.get({ householdId: holding.householdId, documentId: document.id, sourceVersion: document.sourceVersion });
      return { holdingId: holding.id, profileVersion: profile?.version ?? 0, candidates };
    },

    /**
     * Owner read: products whose name (with the insurer's name and aliases) contains every word of a typed name fragment, from the
     * cached registry snapshot. No call leaves this process, nothing is stored and the fragment is never logged. At most 8, only
     * products that can be confirmed (they carry a UIN), in the candidate shape so confirm-product accepts the pick. No UIN returned.
     */
    async searchProducts({ holding, q }) {
      requireEnabled();
      const fragment = typeof q === 'string' ? q.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim() : '';
      if (fragment.length < 2 || fragment.length > 80 || fragment.split(' ').length > 8) {
        throw coded('HOLDING_PRODUCT_SEARCH_INVALID', 'Type 2 to 80 characters of the product name.', 400);
      }
      const registry = await readRegistry(holding.householdId);
      if (!registry) {
        await enqueueRegistryRefresh(holding.householdId);
        throw coded('HOLDING_REGISTRY_UNAVAILABLE', 'The product list is not ready yet. Try again shortly.', 503, { retryable: true });
      }
      const words = fragment.split(' ');
      const insurers = new Map((registry.insurers ?? []).map(item => [item.id, item]));
      const matches = [];
      for (const product of registry.products ?? []) {
        if (!product.uinRaw || typeof product.productName !== 'string') continue;
        const insurer = insurers.get(product.insurerId);
        if (!insurer) continue;
        const name = product.productName.toLowerCase();
        const haystack = `${name} ${String(insurer.canonicalName ?? '').toLowerCase()} ${(insurer.aliases ?? []).join(' ').toLowerCase()}`;
        if (!words.every(word => haystack.includes(word))) continue;
        // Name starts with the fragment, then more words found in the product name itself, then the shorter name.
        const score = [name.startsWith(fragment) ? 0 : 1, -words.filter(word => name.includes(word)).length, name.length];
        matches.push({ product, insurer, score });
      }
      matches.sort((a, b) => a.score[0] - b.score[0] || a.score[1] - b.score[1] || a.score[2] - b.score[2] || (a.product.productId < b.product.productId ? -1 : 1));
      return {
        holdingId: holding.id,
        candidates: matches.slice(0, 8).map((item, index) => ({
          candidateId: item.product.productId, insurerName: item.insurer.canonicalName, productName: item.product.productName, rank: index + 1,
        })),
      };
    },

    /** Job: the same detection for a queued holding. Only the status moves; no candidate is stored. Returns the candidate count. */
    async runDetection({ householdId, documentId, holdingId }) {
      requireEnabled();
      const { candidates } = await detect({ householdId, document: { id: documentId, householdId } });
      if (candidates.length > 0) await markInsurerPending({ householdId, adultId: null, holdingId });
      return { candidates: candidates.length };
    },

    /** Owner statement: pick one candidate. `body` is { candidateId, expectedVersion }; nothing else is accepted. */
    async confirmProduct({ holding, document, adultUserId, body, idempotencyKey }) {
      requireEnabled();
      if (body === null || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['candidateId', 'expectedVersion'].includes(key))) {
        throw coded('HOLDING_PRODUCT_INVALID', 'Send candidateId and expectedVersion.', 400);
      }
      const { candidateId } = body;
      if (typeof candidateId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/.test(candidateId)) throw coded('HOLDING_PRODUCT_INVALID', 'candidateId is invalid.', 400);
      // Required, so a retry of the same request carries the same statement and replays (the profile digest includes it).
      if (!Number.isInteger(body.expectedVersion) || body.expectedVersion < 0 || body.expectedVersion > 1_000_000) {
        throw coded('HOLDING_PRODUCT_INVALID', 'expectedVersion must be a whole number.', 400);
      }
      if (!referenceDataEnabled(env)) throw coded('REFERENCE_DATA_NOT_CONFIGURED', 'Reference data is not configured.', 503);
      // Server-side resolution: the product, its insurer and its UIN come from the registry, never from the request.
      let resolved;
      try {
        const product = (await reference().read('products.get', { productId: candidateId })).data;
        // The insurer name comes from the cached registry snapshot (FSS has no name-search route). No snapshot yet: ask again later.
        const registry = await readRegistry(holding.householdId);
        if (!registry) {
          await enqueueRegistryRefresh(holding.householdId);
          throw coded('HOLDING_REGISTRY_UNAVAILABLE', 'The product list is not ready yet. Try again shortly.', 503, { retryable: true });
        }
        const insurer = registry.insurers.find(item => item.id === product.insurerId);
        // The stored UIN is the one the confirm card showed (cardUinFor); one that fails the pattern is as good as missing.
        const uin = cardUinFor(product.uinRaw);
        if (!insurer || !uin) throw coded('HOLDING_PRODUCT_NOT_FOUND', 'That product was not found.', 404);
        resolved = { productName: product.productName, insurerName: insurer.canonicalName, uin };
      } catch (error) {
        if (error?.code === 'HOLDING_REGISTRY_UNAVAILABLE') throw error;
        if (error instanceof ReferenceDataError) {
          throw error.code === 'REFERENCE_DATA_NOT_FOUND' ? coded('HOLDING_PRODUCT_NOT_FOUND', 'That product was not found.', 404) : coded('HOLDING_REGISTRY_UNAVAILABLE', 'The product list is not ready yet. Try again shortly.', 503, { retryable: true });
        }
        throw error;
      }
      const sourceVersion = document.sourceVersion;
      const { expectedVersion } = body;
      // A UIN printed on the owner's own document outranks a registry pick: a different printed UIN means the pick is a guess.
      const text = await firstPagesText(document);
      if (text === null) throw coded('HOLDING_DOCUMENT_NOT_READABLE', 'The document text is not available yet.', 409);
      const relation = printedUinRelation(printedUinsIn(text), resolved.uin);
      const uinConflict = relation === 'different';
      let outcome;
      await slots?.()?.assertCanConfirm({ householdId: holding.householdId, holdingId: holding.id });
      try {
        outcome = await policyProfiles.confirm(uinConflict
          ? { householdId: holding.householdId, documentId: document.id, adultUserId, idempotencyKey, statement: Object.freeze({ expectedVersion }), uinConflict: true, basis: 'none' }
          : {
            householdId: holding.householdId, documentId: document.id, adultUserId, idempotencyKey, basis: relation === 'equal' ? 'uin' : 'name',
            statement: Object.freeze({ uin: resolved.uin, insurerName: resolved.insurerName, ...(resolved.productName ? { policyName: resolved.productName } : {}), expectedVersion }),
          });
      } catch (error) {
        if (error?.code === 'POLICY_PROFILE_INVALID_UIN') throw coded('HOLDING_PRODUCT_UNSUPPORTED', 'That product cannot be confirmed.', 422);
        throw error;
      }
      // Counted after the write, once per real confirm: a replay of the same key is not a new mismatch.
      if (uinConflict && !outcome.replay) onEvent({ type: 'identity.printed_vs_confirmed_mismatch', count: 1 });
      const profile = await policyProfiles.get({ householdId: holding.householdId, documentId: document.id, sourceVersion });
      const linkHolding = () => policyHoldings.link({ householdId: holding.householdId, adultId: adultUserId, holdingId: holding.id, policyProfileId: profile.id });
      const slotService = slots?.();
      if (slotService) await slotService.confirmInSlot({ householdId: holding.householdId, holdingId: holding.id }, linkHolding);
      else await linkHolding();
      if (['uploaded', 'insurer_pending'].includes((await repository.get(holding.id))?.status)) {
        await policyHoldings.setStatus({ householdId: holding.householdId, adultId: adultUserId, holdingId: holding.id, status: 'product_reported' });
      }
      // Identifiers only: the job reads the UIN from the profile row, so no UIN, name or text is queued.
      // A conflicting UIN is never fetched: no reference import for it.
      if (!uinConflict) {
        await jobQueue.enqueue({
          kind: REFERENCE_IMPORT_JOB_KIND, householdId: holding.householdId, documentId: document.id, payload: { scope: 'product', policyProfileId: profile.id },
          dedupeKey: referenceImportDedupeKey({ scope: 'product', identifier: profile.id, version: String(outcome.version) }),
        });
      }
      // Collate pipeline (A4): parse_own_pdf and fetch_reference, deduped by (holding, step, input). Only after the product is confirmed.
      if (pipeline) await pipeline.startPipeline({ householdId: holding.householdId, holdingId: holding.id });
      return { holdingId: holding.id, status: 'product_reported', profileVersion: outcome.version, replay: outcome.replay };
    },

    /** Job: rebuild the public registry snapshot. Idempotent: the same listing writes the same body. */
    async importRegistry() {
      requireEnabled();
      if (!referenceDataEnabled(env)) throw coded('REFERENCE_DATA_DISABLED', 'Reference data is disabled.', 503, { retryable: false });
      const insurers = [];
      const products = [];
      for (const [endpoint, target, field] of [['registry.insurers', insurers, 'insurers'], ['registry.products', products, 'products']]) {
        let cursor;
        for (let page = 0; page < MAX_REGISTRY_PAGES; page += 1) {
          const { data } = await reference().read(endpoint, cursor === undefined ? {} : { cursor });
          target.push(...data[field]);
          cursor = data.nextCursor ?? undefined;
          if (cursor === undefined || target.length >= MAX_REGISTRY_PRODUCTS) break;
        }
      }
      const body = {
        insurers: insurers.map(item => ({ id: item.id, canonicalName: item.canonicalName, aliases: item.aliases })),
        products: products.slice(0, MAX_REGISTRY_PRODUCTS).map(item => ({ productId: item.productId, insurerId: item.insurerId, productName: item.productName, uinRaw: item.uinRaw })),
      };
      await referenceCache.put({ key: REGISTRY_CACHE_KEY, etag: null, body, signature: signatureFor(body), ttlMs: REGISTRY_TTL_MS });
      return { insurers: body.insurers.length, products: body.products.length };
    },

    /** Job: fetch the export for the UIN of one of the household's profiles into reference_cache. A fresh copy is a no-op. */
    async importReference({ householdId, policyProfileId }) {
      requireEnabled();
      if (!referenceDataEnabled(env)) throw coded('REFERENCE_DATA_DISABLED', 'Reference data is disabled.', 503, { retryable: false });
      const uin = await repository.profileUin({ householdId, policyProfileId });
      if (!uin) return { stored: false, reason: 'no_uin' };
      const key = exportCacheKey(uin);
      const existing = await referenceCache.get(key);
      if (existing?.fresh && existing.signature === signatureFor(existing.body) && existing.body?.chunkerVersion === CHUNKER_VERSION) return { stored: false, reason: 'fresh' };
      const owner = `ri-${sha256(`${policyProfileId}${Date.now()}`).slice(0, 32)}`;
      if (!await referenceCache.acquireLease({ key, owner })) return { stored: false, reason: 'leased' };
      try {
        let result;
        try {
          result = await reference().read('products.exportByUin', { uin });
        } catch (error) {
          if (error instanceof ReferenceDataError && error.code === 'REFERENCE_DATA_NOT_FOUND') return { stored: false, reason: 'not_available' };
          throw error;
        }
        const { exportVersion, product, documents } = result.data;
        const body = {
          exportVersion,
          chunkerVersion: CHUNKER_VERSION,
          product,
          documents: documents.map(({ sourcePages, ...rest }) => ({ ...rest, pages: sourcePages.map(({ text, ...page }) => page) })),
          chunks: chunkExport(documents, { onTruncated: ({ kept, dropped }) => onEvent({ type: 'reference.chunks_truncated', chunks: kept, count: dropped }) }),
        };
        await referenceCache.put({ key, etag: result.etag, body, signature: signatureFor(body), ttlMs: EXPORT_TTL_MS });
        return { stored: true, chunks: body.chunks.length, exportVersion };
      } finally {
        await referenceCache.releaseLease({ key, owner }).catch(() => {});
      }
    },
  });
}
