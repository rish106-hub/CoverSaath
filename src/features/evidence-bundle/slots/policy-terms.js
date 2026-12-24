// The policy_terms slot: what the holding's product wording says for each asked term, cited to the page it is printed on.
import { validateTermValue } from '../../../contracts/policy-terms.js';
import { citationOf, factValueOf, gapOf, itemOf } from '../item.js';

const SLOT = 'policy_terms';
const SOURCE_BY_TRUST = { reviewed: 'reviewed_term', extracted_unverified: 'term_read' };
// Key of a fact-shaped value -> the registry type that reads it. Order matters only for startIso/endIso against iso.
const TYPE_BY_KEY = [
  ['amountMinor', 'money'], ['days', 'duration'], ['bp', 'percent'], ['n', 'number'], ['iso', 'date'], ['startIso', 'date_range'],
  ['text', 'text'],
];

const termValueOf = value => {
  if (value === null || typeof value !== 'object') return null;
  if (validateTermValue(value).ok) return { ...value };
  // WHY: a term-shaped value that failed validation must not be re-read by its "n" as a plain count: the unit would be lost.
  if (Object.hasOwn(value, 'kind')) return null;
  if (typeof value.value === 'boolean') return factValueOf('bool', value);
  if (typeof value.value === 'string') return factValueOf('enum', value);
  const match = TYPE_BY_KEY.find(([key]) => Object.hasOwn(value, key));
  return match ? factValueOf(match[1], value) : null;
};

const strings = list => (Array.isArray(list) ? list.filter(entry => typeof entry === 'string') : []);

const termOutcome = (holdingId, term) => {
  const gap = reason => ({ gap: gapOf(SLOT, holdingId, term.termKey, reason) });
  if (term.status === 'not_stated') return gap('not_printed');
  if (term.trust === 'conflicting') return gap('conflicting');
  if (term.trust === 'unknown' || term.status === 'unclear' || !Object.hasOwn(SOURCE_BY_TRUST, term.trust)) return gap('unreadable');
  const status = term.status ?? null;
  const value = termValueOf(term.value);
  if (value === null || (value.kind === 'none' && status === null)) return gap('unreadable');
  const provenance = citationOf(term.citation?.pageNumber, term.citation?.quote);
  if (provenance === null) return gap('uncited');
  return {
    item: itemOf({
      slot: SLOT, sourceKind: SOURCE_BY_TRUST[term.trust], holdingId, key: term.termKey, status, value,
      conditions: strings(term.conditions),
      exceptions: [...strings(term.exceptions), ...(typeof term.scopeNote === 'string' ? [term.scopeNote] : [])],
      provenance, trust: term.trust,
    }),
  };
};

const productGapReason = product => {
  if (product?.failed) return product.failed;
  if (!product || product.linked === false) return 'no_wording';
  return product.truncated === true ? 'truncated' : null;
};

export function policyTermsSlot({ ask, holdings }) {
  if (ask.termKeys.length === 0) return { items: [], gaps: [gapOf(SLOT, null, null, 'not_on_topic')] };
  const items = [];
  const gaps = [];
  for (const { holdingId, product } of holdings) {
    const reason = productGapReason(product);
    if (reason !== null) {
      gaps.push(gapOf(SLOT, holdingId, null, reason));
      continue;
    }
    for (const termKey of ask.termKeys) {
      const terms = (product.terms ?? []).filter(term => term.termKey === termKey);
      if (terms.length === 0) gaps.push(gapOf(SLOT, holdingId, termKey, 'not_printed'));
      for (const term of terms) {
        const outcome = termOutcome(holdingId, term);
        if (outcome.item) items.push(outcome.item);
        else gaps.push(outcome.gap);
      }
    }
  }
  return { items, gaps };
}
