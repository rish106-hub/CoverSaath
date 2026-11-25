import { clearsRelevanceFloor, contentTerms, isExclusionText, isNoisyWindow, relevanceRank } from '../../features/insurance-rules/clause-answer.js';
import { containsContactValue, containsIdentifier } from '../../features/chat-answer-guard/index.js';
import { insurerPackWindows, readInsurerPack } from './policy-evidence-service.js';
import { signatureFor } from './reference-data-port.js';

// Insurer wording for chat v1 (ADR 0039 D9): lines of the cached FSS pack pages of the version a holding is linked to (holding_fss_links), for a
// question the person's own documents did not answer. Read only, deterministic, no model, nothing stored, never embedded and never put into
// memory_chunks (migration 053 keeps own_pdf only). Every line is the RAW cached pack text (a quote cut from it is exact against the pack), kept
// only when it clears the question's relevance floor and holds no contact value, identifier or identity label (the passages route's filters).
// `mode: 'ranked'` (chat model input) skips the floor and ranks every pack window by IDF-weighted question-term overlap; each item then carries `floor` (does it clear the floor).
// The caller labels it by tier ("From the insurer's wording, not checked", FOR LEGAL REVIEW) and never calls it the household's own document.
//
// Scope: household and holding. The link must be of this household, the holding must exist in it, and its document must still be readable
// (current document_processing grant); a revoked household has no holding, no link and no cached facts left to read through.

const MAX_HOLDINGS = 5;
const LINE_MAX = 600;
// Lines that clear the floor are collected (up to this many per pack) and ranked, so the best lines win, not the first ones printed.
const CANDIDATES_MAX = 60;
// Ranked mode: per-pack window terms and document frequencies, cached by version and the body's own signature, so a rewritten or backfilled
// pack under the same packVersion is re-read (small, oldest dropped first).
const RANK_CACHE_MAX = 16;
const rankCache = new Map();
function rankedPack(key, body) {
  const cached = rankCache.get(key);
  if (cached) return cached;
  const match = line => line.length >= 20 && line.length <= LINE_MAX && !isNoisyWindow(line) && !containsContactValue(line) && !containsIdentifier(line);
  const windows = insurerPackWindows({ body, match, limit: 5000 }).map(hit => ({ hit, terms: new Set(contentTerms(hit.line)) }));
  const df = new Map();
  let total = 0;
  for (const { terms } of windows) { total += terms.size; for (const term of terms) df.set(term, (df.get(term) ?? 0) + 1); }
  const entry = { windows, df, N: windows.length, avg: windows.length > 0 && total > 0 ? total / windows.length : 1 };
  if (rankCache.size >= RANK_CACHE_MAX) rankCache.delete(rankCache.keys().next().value);
  rankCache.set(key, entry);
  return entry;
}

/** Dedupe key for a quote line: case, whitespace, hyphen spacing ("Add-on", "Add- on") and punctuation are ignored, and so is the page. */
export const lineDedupeKey = line => String(line).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

export function createInsurerWording({ fssHandoffs, referenceCache, holdingRepository }) {
  for (const [name, dependency] of Object.entries({ fssHandoffs, referenceCache, holdingRepository })) if (!dependency) throw new TypeError(`${name} is required.`);

  return Object.freeze({
    /** True when at least one of the holdings is linked to an FSS version whose pack is cached and readable now (the chat sync point waits on this). */
    async readyFor({ householdId, holdingIds }) {
      if (typeof householdId !== 'string' || !Array.isArray(holdingIds)) return false;
      for (const holdingId of holdingIds.slice(0, MAX_HOLDINGS)) {
        const link = await fssHandoffs.linkFor(holdingId);
        if (!link || link.householdId !== householdId || !link.versionId) continue;
        if (await readInsurerPack({ referenceCache, versionId: link.versionId })) return true;
      }
      return false;
    },
    /** [{ chunkId, versionId, holdingId, page, line }] for the question, at most `limit`, best effort. Never throws for a missing link, pack or line. */
    async linesFor({ householdId, holdingIds, question, limit = 2, mode = 'floor' }) {
      const found = [];
      const candidates = [];
      const ranked = mode === 'ranked';
      const queryTerms = ranked ? [...new Set(contentTerms(typeof question === 'string' ? question : ''))] : [];
      if (typeof householdId !== 'string' || !Array.isArray(holdingIds) || typeof question !== 'string' || !(limit > 0)) return found;
      for (const holdingId of holdingIds.slice(0, MAX_HOLDINGS)) {
        const link = await fssHandoffs.linkFor(holdingId);
        if (!link || link.householdId !== householdId || !link.versionId) continue;
        const holding = await holdingRepository.getHolding({ householdId, holdingId });
        if (!holding?.documentId) continue;
        const readable = await holdingRepository.readableDocuments({ householdId, documentIds: [holding.documentId] });
        if (!readable.has(holding.documentId)) continue;
        const body = await readInsurerPack({ referenceCache, versionId: link.versionId });
        if (!body) continue;
        if (ranked) {
          const pack = rankedPack(`${link.versionId}|${signatureFor(body)}`, body);
          for (const { hit, terms } of pack.windows) {
            let sum = 0;
            for (const term of queryTerms) if (terms.has(term)) { const df = pack.df.get(term) ?? 0; sum += Math.log(1 + (pack.N - df + 0.5) / (df + 0.5)); }
            const score = sum / (0.25 + 0.75 * terms.size / pack.avg);
            if (score > 0) candidates.push({ hit, versionId: link.versionId, holdingId, order: candidates.length, score });
          }
          continue;
        }
        // A candidate is a sentence window (hard-wrapped PDF lines re-joined), never table, heading or template residue (G3).
        const match = line => line.length >= 20 && line.length <= LINE_MAX && !isNoisyWindow(line) && clearsRelevanceFloor(question, line) && !containsContactValue(line) && !containsIdentifier(line);
        for (const hit of insurerPackWindows({ body, match, limit: CANDIDATES_MAX })) candidates.push({ hit, versionId: link.versionId, holdingId, order: candidates.length, rank: relevanceRank(question, hit.line) });
      }
      if (ranked) {
        candidates.sort((a, b) => b.score - a.score || a.order - b.order);
        const seenRanked = new Set();
        for (const { hit, versionId, holdingId, score } of candidates) {
          if (found.length >= limit) break;
          const key = lineDedupeKey(hit.line);
          if (seenRanked.has(key)) continue;
          seenRanked.add(key);
          found.push({ chunkId: hit.chunkId, versionId, holdingId, page: hit.page, line: hit.line, excluded: isExclusionText(hit.line), floor: clearsRelevanceFloor(question, hit.line), score });
        }
        return found;
      }
      // Ranked across every linked pack: the best lines win, not the first holding's or the first ones printed.
      candidates.sort((a, b) => b.rank.matched - a.rank.matched || a.rank.firstHit - b.rank.firstHit || a.order - b.order);
      const seen = new Set();
      const unique = candidates.filter(({ hit }) => { const key = lineDedupeKey(hit.line); if (seen.has(key)) return false; seen.add(key); return true; });
      const view = ({ hit, versionId, holdingId }) => ({ chunkId: hit.chunkId, versionId, holdingId, page: hit.page, line: hit.line, excluded: isExclusionText(hit.line) });
      for (const candidate of unique) { if (found.length >= limit) break; found.push(view(candidate)); }
      // G9: one benefit line and one exclusion line that carry the question's terms equally say opposite things. Both are kept (the best of each kind),
      // so the answer never silently picks one side; the caller words the conflict.
      if (found.length >= 2 && unique.length > found.length) {
        const kinds = new Set(found.map(item => item.excluded));
        if (kinds.size === 1) {
          const top = unique[0].rank.matched;
          const other = unique.find(candidate => isExclusionText(candidate.hit.line) !== found[0].excluded && candidate.rank.matched >= top);
          if (other) found[found.length - 1] = view(other);
        }
      }
      return found;
    },
  });
}
