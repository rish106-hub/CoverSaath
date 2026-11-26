import { contentTerms } from '../../features/insurance-rules/clause-answer.js';
import { DIGEST_SECTIONS, groupForFactKey, scoreGroup, sectionsOfGroup } from '../../features/policy-digest/index.js';

// Chat read path of the policy digest (ADR 0040, W2 spec D3, S7). Reads the sealed line index of a holding's digest and picks the few lines a question
// needs. Deterministic: no model, no provider, nothing stored, nothing written. The digest is a derived store (erased with the household, the document,
// the grants and the holding, memory-erasure.js); this file only reads it.
//
// A digest is served only when ALL of these hold, else readFor answers null and chat takes today's path (the "extreme case" fallback):
//   - the adult may read holding facts (owner; audit F7) and the holding is of this household;
//   - the row is ready or partial (a failed row has no text; a queued or running build with no row is simply "no digest");
//   - the stored FSS version equals the version the holding is linked to now (an unlink, relink or new version hides the row);
//   - the holding's own document and every own document the digest was built from are readable now (current document_processing grant).

export const DIGEST_MAX_SECTIONS = 3;
export const DIGEST_MAX_LINES = 10;
export const DIGEST_MAX_BYTES = 6000;
const MAX_HOLDINGS = 5;
// A free-text question names a section when at least this many (one hit is enough; the line scorer below keeps weak matches out) of its group's lexicon stems appear in it.
const TERM_HITS = 1;

// The intents the chat router and classifier emit (CHAT_INTENTS) and the digest sections that can answer each. An intent that names no section
// (coverage_question, document_help, general, unknown) relies on the question's fact keys and its terms.
export const INTENT_SECTIONS = Object.freeze({
  coverage_question: [],
  waiting_period: ['waiting'],
  sub_limit: ['sublimits', 'room_icu'],
  procedure_planning: ['room_icu', 'sublimits', 'copay', 'waiting', 'exclusions', 'pre_post'],
  claim_process: ['claims'],
  premium_due: ['renewal'],
  document_help: [],
  general: [],
  unknown: [],
});

const byteLength = text => Buffer.byteLength(text, 'utf8');

export function createDigestRetrieval({ repository, fssHandoffs, holdingRepository, chatRepository }) {
  for (const [name, dependency] of Object.entries({ repository, fssHandoffs, holdingRepository, chatRepository })) if (!dependency) throw new TypeError(`${name} is required.`);

  // One holding's digest check, in a fixed order so the reported state is the first reason the digest is not shown. Shared by readFor (chat, lines only)
  // and readForMemory (cover memory, lines and reason).
  async function inspect({ householdId, holdingId }) {
    const result = (state, fssVersionId, builtAt = null, lines = []) => ({ state, fssVersionId, builtAt, lines });
    // A holding that is not in this household (or was erased with its document) has no state to report: the caller omits it.
    const holding = await holdingRepository.getHolding({ householdId, holdingId });
    if (!holding) return null;
    const link = await fssHandoffs.linkFor(holdingId);
    if (!link || link.householdId !== householdId || !link.versionId) return result('no_reference', null);
    const fssVersionId = link.versionId;
    if (!holding.documentId) return result('document_unreadable', fssVersionId);
    const digest = await repository.getDigest({ householdId, holdingId });
    if (!digest || digest.householdId !== householdId || digest.holdingId !== holdingId) return result('not_built', fssVersionId);
    if (digest.status === 'failed') return result('build_failed', fssVersionId);
    if (!['ready', 'partial'].includes(digest.status) || !Array.isArray(digest.lineIndex)) return result('not_built', fssVersionId);
    if (digest.fssVersionId !== link.versionId) return result('stale_reference', fssVersionId);
    const documentIds = [...new Set([holding.documentId, ...digest.ownDocumentIds])];
    const readable = await holdingRepository.readableDocuments({ householdId, documentIds });
    if (documentIds.some(id => !readable.has(id))) return result('document_unreadable', fssVersionId);
    // An own line must point at a document this digest read from (all readable here); one that names any other document is never served.
    const own = new Set(documentIds);
    const lines = [];
    for (const line of digest.lineIndex) {
      if (!line || typeof line.id !== 'string' || line.status !== 'extracted_unverified') continue;
      if (line.source === 'own_pdf' && line.documentId && !own.has(line.documentId)) continue;
      lines.push({ ...line, holdingId });
    }
    return result(lines.length > 0 ? 'served' : 'no_lines', fssVersionId, digest.builtAt ?? null, lines);
  }

  return Object.freeze({
    /**
     * The servable digest lines of the holdings, or null. `adultId` is the asking adult: only a reader of holding facts gets a digest.
     * `maxHoldings` caps how many holdings are read (chat keeps 5; the household cover memory passes 20).
     * Resolves { lines } with every line of every servable holding (each carries its holdingId), or null when none is servable.
     */
    async readFor({ householdId, adultId, holdingIds, maxHoldings = MAX_HOLDINGS }) {
      if (typeof householdId !== 'string' || typeof adultId !== 'string' || !Array.isArray(holdingIds) || holdingIds.length === 0) return null;
      if (!(await chatRepository.mayReadHoldingFacts({ householdId, adultId }))) return null;
      const lines = [];
      for (const holdingId of holdingIds.slice(0, maxHoldings)) {
        const inspected = await inspect({ householdId, holdingId });
        if (inspected?.state === 'served') lines.push(...inspected.lines);
      }
      return lines.length > 0 ? Object.freeze({ lines }) : null;
    },

    /**
     * Same lines as readFor, plus why each holding's digest is or is not shown (the household cover memory tells the owner the reason).
     * Resolves { lines, byHolding: { [holdingId]: { state, fssVersionId, builtAt } } }; an adult who may not read holding facts gets no lines and no states.
     * state is one of no_reference, document_unreadable, not_built, build_failed, stale_reference, no_lines, served; builtAt is set only for served and no_lines.
     */
    async readForMemory({ householdId, adultId, holdingIds, maxHoldings = MAX_HOLDINGS }) {
      if (typeof householdId !== 'string' || typeof adultId !== 'string' || !Array.isArray(holdingIds) || holdingIds.length === 0) return Object.freeze({ lines: [], byHolding: {} });
      if (!(await chatRepository.mayReadHoldingFacts({ householdId, adultId }))) return Object.freeze({ lines: [], byHolding: {} });
      const lines = [];
      const byHolding = {};
      for (const holdingId of holdingIds.slice(0, maxHoldings)) {
        const inspected = await inspect({ householdId, holdingId });
        if (!inspected) continue;
        byHolding[holdingId] = { state: inspected.state, fssVersionId: inspected.fssVersionId, builtAt: inspected.builtAt };
        if (inspected.state === 'served') lines.push(...inspected.lines);
      }
      return Object.freeze({ lines, byHolding });
    },
  });
}

// Same scorer as the insurer's ranked mode (insurer-wording-service.js): IDF-weighted overlap of the question's content terms with the line's terms,
// length-normalised against the average. Document frequencies come from the lines of the digest itself.
function scorer(lines, question) {
  const queryTerms = [...new Set(contentTerms(question))];
  const termSets = new Map(lines.map(line => [line, new Set(contentTerms(`${line.statement} ${line.quote}`))]));
  const df = new Map();
  let total = 0;
  for (const terms of termSets.values()) { total += terms.size; for (const term of terms) df.set(term, (df.get(term) ?? 0) + 1); }
  const N = lines.length;
  const avg = N > 0 && total > 0 ? total / N : 1;
  return line => {
    const terms = termSets.get(line);
    let sum = 0;
    for (const term of queryTerms) if (terms.has(term)) { const count = df.get(term) ?? 0; sum += Math.log(1 + (N - count + 0.5) / (count + 0.5)); }
    return sum / (0.25 + 0.75 * terms.size / avg);
  };
}

/** The section keys a question can be answered from, in priority order (intent table, then the question's fact keys, then its lexicon hits). */
export function candidateSections({ intent, factKeys = [], question }) {
  const out = [...(INTENT_SECTIONS[intent] ?? [])];
  const add = key => { if (!out.includes(key)) out.push(key); };
  for (const key of factKeys) { const group = groupForFactKey(key); if (group) for (const entry of sectionsOfGroup(group)) add(entry.key); }
  const groups = [...new Set(DIGEST_SECTIONS.map(entry => entry.group))]
    .map(group => ({ group, hits: scoreGroup(question, group) })).filter(item => item.hits >= TERM_HITS).sort((a, b) => b.hits - a.hits);
  for (const { group } of groups) for (const entry of sectionsOfGroup(group)) add(entry.key);
  return out;
}

/**
 * The digest lines to send with a question: at most 3 sections, 10 lines and 6,000 bytes (statement plus quote). A section with no line that scores
 * above 0 drops out; with every selected section empty or not built the result is [] and chat falls back. Best score first, own lines before insurer
 * lines on a tie, then the digest's own order. When no candidate section scores, every section is ranked by its best line instead.
 */
export function selectDigestLines({ digest, question, intent, factKeys = [] }) {
  const lines = digest?.lines ?? [];
  if (lines.length === 0 || typeof question !== 'string' || question === '') return [];
  const score = scorer(lines, question);
  const scored = lines.map((line, order) => ({ line, order, score: score(line) }));
  const rankSections = keys => keys
    .map((key, rank) => ({ key, rank, best: Math.max(0, ...scored.filter(item => item.line.section === key).map(item => item.score)) }))
    .filter(item => item.best > 0)
    .sort((a, b) => b.best - a.best || a.rank - b.rank)
    .slice(0, DIGEST_MAX_SECTIONS).map(item => item.key);
  let sections = rankSections(candidateSections({ intent, factKeys, question }));
  // No candidate section, or none scoring: rank every section by its best line (a line must still score above 0).
  if (sections.length === 0) sections = rankSections([...new Set(lines.map(line => line.section))]);
  const pool = scored.filter(item => sections.includes(item.line.section) && item.score > 0)
    .sort((a, b) => b.score - a.score || (a.line.source === 'own_pdf' ? 0 : 1) - (b.line.source === 'own_pdf' ? 0 : 1) || a.order - b.order);
  const out = [];
  let bytes = 0;
  for (const { line } of pool) {
    if (out.length >= DIGEST_MAX_LINES) break;
    const size = byteLength(line.statement) + byteLength(line.quote);
    if (bytes + size > DIGEST_MAX_BYTES) break;
    bytes += size;
    out.push(line);
  }
  return out;
}
