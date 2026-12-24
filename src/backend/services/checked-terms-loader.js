// Loads the checked insurer terms of each held product for the evidence bundle (EB-A3, issue #839).
//
// Why it exists: a person checked these terms on the printed page, but the stored row alone does not show that it applies to this household.
// Trust rule: a term stays `reviewed` (firm) only when its citation is complete, its value is backed by the quote, nothing narrows its scope
// and nothing the household's own papers print disagrees or adds to it. Any doubt lowers the trust, never raises it.
//
// Invariant: read side only. No write, no model call, no change to any input object, and `load` never throws.
import { packCacheKey } from './reference-data-port.js';
import { getPolicyFactKey } from '../../contracts/policy-facts.js';
import { FACT_KEY_TO_TERM_FAMILY, MACHINE_TRUST, REGULATOR_RELATED_KEYS, termFamilyOf, termKeyFor } from '../../contracts/policy-terms.js';
import { equalityKey, sameFactValue } from '../../features/policy-facts/fact-equality.js';
import { quoteStatesValue } from './checked-term-quote.js';

export const checkedTermsEnabled = env => env?.CHAT_CHECKED_TERMS_ENABLED === 'true';

// WHY so few: only facts that state a whole term by themselves. Side facts (proportional deduction, non-network cashless, bonus steps),
// free-text twins and the deductible (a personal value) would misstate the term if shown as it.
export const CHECKED_TERM_KEYS = Object.freeze({
  day_care_covered: 'cover.daycare',
  maternity_covered: 'cover.maternity',
  ambulance_limit: 'cover.ambulance',
  mental_health_covered: 'cover.mental_illness',
  pre_hospitalisation_days: 'cover.pre_hosp',
  post_hospitalisation_days: 'cover.post_hosp',
  restoration_available: 'cover.restoration',
  waiting_ped: 'wait.ped',
  waiting_initial: 'wait.initial',
  waiting_maternity: 'wait.maternity',
  waiting_specific: 'wait.specific',
  room_rent_limit: 'limit.room_rent',
  icu_limit: 'limit.icu',
  copay_percent: 'share.copay',
  copay_zone_percent: 'share.copay_zone',
  free_look_period: 'admin.free_look',
  grace_period: 'admin.grace',
  claim_intimation_window: 'admin.claim_intimation',
  claim_submission_deadline: 'admin.reimbursement_window',
  portability_allowed: 'admin.portability',
});

const CHECKED_FAMILIES = new Set(Object.values(CHECKED_TERM_KEYS).map(termFamilyOf));
const OWN_FACT_KEYS = Object.freeze([
  ...Object.keys(FACT_KEY_TO_TERM_FAMILY).filter(factKey => CHECKED_FAMILIES.has(FACT_KEY_TO_TERM_FAMILY[factKey])),
  'addons_opted',
  'clause_exclusion',
]);
const OWN_TIERS = new Set(['own_pdf', 'user_declaration']);
const SHA256 = /^[0-9a-f]{64}$/;
// The key of a fact-shaped value that its registry type reads.
const VALUE_KEY_BY_TYPE = Object.freeze({ money: 'amountMinor', duration: 'days', percent: 'bp', bool: 'value' });
/**
 * The product terms of one holding through its insurer-wording link, or null when there is no usable link. Throws when the link is usable
 * but the wording behind it cannot be trusted, so a caller can tell "nothing to show" from "could not read".
 */
export async function linkedProductTerms({ fssHandoffs, referenceCache, productTerms, householdId, holdingId, confidence = null }) {
  const link = await fssHandoffs.linkFor(holdingId);
  // WHY: the link lookup filters by holding only, so household ownership is enforced here, before anything else is read.
  if (!link || link.householdId !== householdId || typeof link.versionId !== 'string' || link.versionId === '') return null;
  if (confidence !== null && link.confidence !== confidence) return null;
  const pages = await referenceCache.get(packCacheKey('pages', link.versionId));
  if (!pages) return null;
  if (pages.fresh !== true || pages.body?.version?.versionId !== link.versionId || !Array.isArray(pages.body.documents)) {
    throw new Error('The linked wording pages cannot be trusted.');
  }
  const shas = [...new Set(pages.body.documents.map(document => document?.sha256).filter(sha => typeof sha === 'string' && SHA256.test(sha)))];
  if (shas.length === 0) throw new Error('The linked wording pages cannot be trusted.');
  const read = await productTerms.productTermsFor({ fssVersionId: link.versionId, currentDocumentSha256s: shas });
  if (read === null || typeof read !== 'object') throw new Error('The product terms could not be read.');
  return read;
}

const isFilled = text => typeof text === 'string' && text.trim() !== '';

const hasCitation = citation => typeof citation?.documentSha256 === 'string' && SHA256.test(citation.documentSha256)
  && Number.isInteger(citation.pageNumber) && citation.pageNumber >= 1 && isFilled(citation.quote);

const quoteTextOf = ({ quote, quote2 }) => (isFilled(quote2) ? `${quote} … ${quote2}` : quote);

const relatedTo = (otherTermKey, termKey) => REGULATOR_RELATED_KEYS[otherTermKey]?.includes(termKey) === true;

function trustOfReviewed({ term, type, read, ownRows }) {
  const { factKey } = term.reviewed;
  const zero = (type === 'duration' && term.value?.days === 0) || (type === 'money' && term.value?.amountMinor === 0);
  if (!Object.hasOwn(CHECKED_TERM_KEYS, factKey) || CHECKED_TERM_KEYS[factKey] !== term.termKey || equalityKey(type, term.value) === null || zero) {
    return 'unknown';
  }
  if (!hasCitation(term.citation)) return 'unknown';

  const family = FACT_KEY_TO_TERM_FAMILY[factKey];
  const sameTerm = row => row.factKey === factKey && termKeyFor(row.factKey, row.scopeKey)?.termKey === term.termKey;
  if (ownRows.some(row => sameTerm(row) && (row.status === 'conflicting' || !sameFactValue(type, row.value, term.value)))) return 'conflicting';

  const narrowed = term.plainAnswer !== true
    || term.conditions?.length > 0 || term.exceptions?.length > 0 || isFilled(term.scopeNote)
    // Another key or scope of the same family, or an add-on, can change what this term means for this household.
    || ownRows.some(row => (FACT_KEY_TO_TERM_FAMILY[row.factKey] === family && !sameTerm(row)) || row.factKey === 'addons_opted'
      || relatedTo(termKeyFor(row.factKey, row.scopeKey)?.termKey, term.termKey))
    || (term.reads ?? []).some(entry => (entry.documentSha256 !== term.citation.documentSha256 && entry.status !== 'not_stated') || entry.status === 'not_covered')
    || (read.standardClauses ?? []).some(clause => relatedTo(clause.termKey, term.termKey))
    // An exclusion read elsewhere in the wording may take this cover away.
    || read.terms.some(other => other !== term && other.status === 'not_covered' && relatedTo(other.termKey, term.termKey))
    || !quoteStatesValue({ factKey, type, value: term.value, quote: quoteTextOf(term.citation) });
  return narrowed ? 'extracted_unverified' : 'reviewed';
}

function checkedTermOf(term, read, ownRows) {
  if (term.source !== 'reviewed') {
    // A machine read is never firm, whatever it claims.
    return { ...term, trust: MACHINE_TRUST.includes(term.trust) ? term.trust : 'unknown' };
  }
  const type = getPolicyFactKey(term.reviewed.factKey)?.type;
  const trust = trustOfReviewed({ term, type, read, ownRows });
  const valueKey = VALUE_KEY_BY_TYPE[type];
  // WHY only the type's own key: a stray amountMinor on a percent row would otherwise be shown as an amount.
  const value = valueKey && term.value && Object.hasOwn(term.value, valueKey) ? { [valueKey]: term.value[valueKey] } : term.value;
  const citation = term.citation && { ...term.citation, quote: quoteTextOf(term.citation) };
  return { ...term, trust, value, citation };
}

export function createCheckedTermsLoader({ env, fssHandoffs, referenceCache, productTerms, holdingRepository } = {}) {
  async function productOf({ householdId, holdingId }) {
    // WHY 'high': a weaker product match may be another product's wording.
    const read = await linkedProductTerms({ fssHandoffs, referenceCache, productTerms, householdId, holdingId, confidence: 'high' });
    if (read === null) return null;
    const hasReviewed = read.terms.some(term => term.source === 'reviewed');
    const rows = hasReviewed ? await holdingRepository.currentMemory({ householdId, holdingId, factKeys: OWN_FACT_KEYS }) : [];
    // Insurer wording rows and unreadable rows say nothing about what this household's own papers print.
    const ownRows = rows.filter(row => OWN_TIERS.has(row.tier) && row.status !== 'unknown');
    return { ...read, terms: read.terms.map(term => checkedTermOf(term, read, ownRows)) };
  }

  async function load(args) {
    const { householdId, holdingIds, mayReadFacts } = args ?? {};
    const products = new Map();
    if (!checkedTermsEnabled(env) || mayReadFacts !== true || !Array.isArray(holdingIds)) return products;
    for (const holdingId of holdingIds) {
      try {
        products.set(holdingId, await productOf({ householdId, holdingId }));
      } catch {
        products.set(holdingId, { failed: 'source_error' });
      }
    }
    return products;
  }

  return Object.freeze({ load });
}
