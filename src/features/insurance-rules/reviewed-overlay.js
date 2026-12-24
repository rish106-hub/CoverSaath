// Read-time overlay of owner-reviewed insurer terms onto the facts chat serves for one holding (FS1 T4).
// Why it exists: the owner reviews insurer product terms once (reviewed_product_terms) and chat should serve them as reviewed facts, so code can
// give a Yes or No. The overlay is pure (no database, no clock) and never invents authority: a reviewed fact never overrides a value the person
// confirmed, an open conflict, or a differing value read from the person's own schedule (A.3 merge rules).
//
// Merge per fact key:
//   open conflict on the key, or any user_confirmed fact on it   keep the existing facts; reviewed term not served
//   own-PDF fact with an equal value (fact-equality)            replaced by the reviewed fact
//   own-PDF fact with a different value                         own kept; reviewed term not served (no conflict is opened here)
//   unchecked insurer fact (ida_wording, extracted_unverified)  replaced by the reviewed fact
//   an already reviewed fact (collate)                          kept
//   no fact                                                     reviewed fact added
// A reviewed row with a scope note is never served, whatever facts exist (#839).
import { getPolicyFactKey } from '../../contracts/policy-facts.js';
import { equalityKey } from '../policy-facts/fact-equality.js';
import { valuesIn } from '../policy-facts/normalisers.js';

/** Provenance prefix of a reviewed-term source id. The answer guard (C9) accepts a reviewed input with this prefix only when a card source cites it. */
export const REVIEWED_SOURCE_PREFIX = 'rs:';

export const isReviewedTermSourceId = id => typeof id === 'string' && id.startsWith(REVIEWED_SOURCE_PREFIX);

const parsedValue = value => {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
};

// A reviewed duration imported with days only has lost its printed unit ("3 years"), and calendar dates need it (#737). Take it back from the row's own
// printed quote, but only when exactly one distinct spelling of the same number of days is there; never change the days.
function withPrintedUnit(entry, value, quote) {
  if (entry.type !== 'duration' || Array.isArray(value.original)) return value;
  const spellings = new Map();
  for (const found of valuesIn('duration', quote)) {
    if (found.days === value.days) spellings.set(JSON.stringify(found.original), found.original);
  }
  return spellings.size === 1 ? { ...value, original: [...spellings.values()][0] } : value;
}

// Blank text is no note, as in checked-terms-loader.js. Any other value that is not text is unreadable and counts as a note.
const hasScopeNote = row => (typeof row.scope_note === 'string' ? row.scope_note.trim() !== '' : row.scope_note != null);

function reviewedFactOf(row, holdingId) {
  const entry = getPolicyFactKey(row.fact_key);
  let value = parsedValue(row.value_json);
  // Only insurer product terms are reviewed here; a personal value (sum insured, dates) is the person's own and is never served from a product table.
  if (entry?.factClass !== 'product_term' || !value || typeof value !== 'object' || equalityKey(entry.type, value) === null) return null;
  const sourceId = `${REVIEWED_SOURCE_PREFIX}${row.id}`;
  const quote = typeof row.quote === 'string' ? row.quote : '';
  if (!quote) return null;
  value = withPrintedUnit(entry, value, quote);
  const fact = { factKey: row.fact_key, entry, status: 'reviewed_reference', value, sourceIds: [sourceId], sourceTier: 'ida_wording', checkWithInsurer: false, holdingId };
  const place = { documentId: null, page: Number.isInteger(row.page_number) ? row.page_number : null, quote: row.quote2 ? `${quote} … ${row.quote2}` : quote };
  return { fact, sourceId, place };
}

/**
 * @param {{ facts: object[], reviewed: object[], holdingId: string, conflictKeys?: Set<string>|string[] }} input
 *   facts: every fact gathered so far (all holdings); only this holding's facts are merged.
 *   reviewed: reviewed_product_terms rows of the holding's linked FSS version.
 * @returns {{ facts: object[], places: Map<string, object> }} the merged facts and the places of the reviewed facts served.
 */
export function overlayReviewedTerms({ facts, reviewed, holdingId, conflictKeys = new Set() }) {
  const blocked = new Set(conflictKeys);
  const merged = [...facts];
  const places = new Map();
  for (const row of Array.isArray(reviewed) ? reviewed : []) {
    if (row?.headline !== true || row.superseded_at != null || blocked.has(row.fact_key)) continue;
    // The note can hold a limit (an accident exemption, credit for earlier cover) and no answer built from these facts prints it, so the term is not served without it.
    if (hasScopeNote(row)) continue;
    const built = reviewedFactOf(row, holdingId);
    if (!built) continue;
    const existing = merged.filter(fact => fact.holdingId === holdingId && fact.factKey === row.fact_key);
    // A conflicting reading is an unresolved dispute even when no conflict row is open: code does not pick a side.
    if (existing.some(fact => fact.status === 'user_confirmed' || fact.status === 'reviewed_reference' || fact.status === 'conflicting')) continue;
    const entryType = built.fact.entry.type;
    const ownKept = existing.some(fact => fact.sourceTier !== 'ida_wording' && equalityKey(entryType, fact.value) !== equalityKey(entryType, built.fact.value));
    const ownEqualOrNull = existing.some(fact => fact.sourceTier !== 'ida_wording' && equalityKey(entryType, fact.value) === null);
    if (ownKept || ownEqualOrNull) continue;
    // Every remaining existing fact is an equal own-PDF reading or an unchecked insurer reading: the reviewed fact takes its place.
    let placed = false;
    const next = [];
    for (const fact of merged) {
      if (!existing.includes(fact)) next.push(fact);
      else if (!placed) { next.push(built.fact); placed = true; }
    }
    if (!placed) next.push(built.fact);
    merged.length = 0;
    merged.push(...next);
    places.set(built.sourceId, built.place);
  }
  return { facts: merged, places };
}
