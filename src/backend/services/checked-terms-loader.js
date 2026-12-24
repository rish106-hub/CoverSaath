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
import { valuesIn } from '../../features/policy-facts/normalisers.js';
import { quoteHoldsValue } from '../../features/insurance-rules/quote-holds-value.js';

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
]);
const OWN_TIERS = new Set(['own_pdf', 'user_declaration']);
const SHA256 = /^[0-9a-f]{64}$/;
// The key of a fact-shaped value that its registry type reads.
const VALUE_KEY_BY_TYPE = Object.freeze({ money: 'amountMinor', duration: 'days', percent: 'bp', bool: 'value' });
const NEGATION = /\b(?:not|no|nor|never|neither|without|cannot|excluding|excluded|exclusions?|excludes|except|unless|nil)\b|n['’]t\b/i;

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
    throw new Error('LINKED_PAGES_UNUSABLE');
  }
  const shas = [...new Set(pages.body.documents.map(document => document?.sha256).filter(sha => typeof sha === 'string' && SHA256.test(sha)))];
  if (shas.length === 0) throw new Error('LINKED_PAGES_UNUSABLE');
  const read = await productTerms.productTermsFor({ fssVersionId: link.versionId, currentDocumentSha256s: shas });
  if (read === null || typeof read !== 'object') throw new Error('PRODUCT_TERMS_UNUSABLE');
  return read;
}

const isFilled = text => typeof text === 'string' && text.trim() !== '';

const hasCitation = citation => typeof citation?.documentSha256 === 'string' && SHA256.test(citation.documentSha256)
  && Number.isInteger(citation.pageNumber) && citation.pageNumber >= 1 && isFilled(citation.quote);

const quoteTextOf = ({ quote, quote2 }) => (isFilled(quote2) ? `${quote} … ${quote2}` : quote);

// The stored value must be what the quote says. For numbers, one candidate reading of the quote has to print exactly one value, this one.
function quoteBacks(type, value, text) {
  if (type === 'bool') return NEGATION.test(text) === (value.value === false);
  if (type !== 'duration' && type !== 'money' && type !== 'percent') return false;
  const expected = equalityKey(type, value);
  // WHY the second candidate: insurers repeat a number in words, "36 (Thirty six) months", which only parses without the brackets.
  return [text, text.replace(/\([^()]*\)/g, ' ')].some(candidate => {
    const found = new Set(valuesIn(type, candidate).map(entry => equalityKey(type, entry)));
    return found.size === 1 && found.has(expected) && (type !== 'duration' || quoteHoldsValue(type, value, candidate));
  });
}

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
    || ownRows.some(row => (FACT_KEY_TO_TERM_FAMILY[row.factKey] === family && !sameTerm(row)) || row.factKey === 'addons_opted')
    || (term.reads ?? []).some(entry => entry.documentSha256 !== term.citation.documentSha256 && entry.status !== 'not_stated')
    || (read.standardClauses ?? []).some(clause => REGULATOR_RELATED_KEYS[clause.termKey]?.includes(term.termKey))
    || !quoteBacks(type, term.value, quoteTextOf(term.citation));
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

  async function load({ householdId, holdingIds, mayReadFacts } = {}) {
    const products = new Map();
    if (!checkedTermsEnabled(env) || mayReadFacts !== true) return products;
    for (const holdingId of holdingIds ?? []) {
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
