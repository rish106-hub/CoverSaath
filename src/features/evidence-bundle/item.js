// Shared item building for the evidence bundle slots: turns a held value and its printed place into a bundle item, or into a gap.
// It exists so every slot applies the same citation, trust and value rules. Pure: nothing here reads or writes outside its arguments.
import { isDeepStrictEqual } from 'node:util';
import { getPolicyFactKey } from '../../contracts/policy-facts.js';
import { termKeyFor, validateTermValue } from '../../contracts/policy-terms.js';

const QUOTE_LIMIT = 600;
const MAX_SCALAR_N = 1_000_000;

export const cutText = text => [...text.trim()].slice(0, QUOTE_LIMIT).join('');

export const gapOf = (slot, holdingId, key, reason) => ({ slot, holdingId, key, reason });

export const itemOf = ({
  slot, sourceKind, holdingId, key, scopeKey = '', status = null, value, conditions = [], exceptions = [], provenance, trust,
}) => ({
  slot, sourceKind, holdingId, memberId: null, key, scopeKey, status, value, conditions, exceptions, provenance, trust, basis: null,
});

/** A page citation, or null when either half is missing: an uncited value must never become an item. */
export const citationOf = (page, quote) => (Number.isInteger(page) && page >= 1 && typeof quote === 'string' && quote.trim() !== ''
  ? { page, quote: cutText(quote) }
  : null);

const scalar = (kind, n, unit) => ({ kind, n, unit, per: null });
const isScalarN = n => Number.isInteger(n) && n >= 0 && n <= MAX_SCALAR_N;
const isIsoDate = value => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
};
const termScalar = (kind, n, unit) => {
  const value = scalar(kind, n, unit);
  return validateTermValue(value).ok ? value : null;
};
const textOf = text => (typeof text === 'string' && text.trim() !== '' ? { kind: 'text', text: cutText(text) } : null);

const VALUE_BY_TYPE = {
  money: value => termScalar('amount', value.amountMinor, 'paise'),
  duration: value => termScalar('days', value.days, 'days'),
  percent: value => (isScalarN(value.bp) ? scalar('percent', value.bp, 'basis_points') : null),
  number: value => termScalar('count', value.n, 'count'),
  date: value => (isIsoDate(value.iso) ? { kind: 'date', iso: value.iso } : null),
  date_range: value => (isIsoDate(value.startIso) && isIsoDate(value.endIso) && value.startIso <= value.endIso
    ? { kind: 'date_range', startIso: value.startIso, endIso: value.endIso }
    : null),
  bool: value => (typeof value.value === 'boolean' ? { kind: 'bool', v: value.value } : null),
  enum: value => textOf(value.value),
  text: value => textOf(value.text),
};

/** The bundle value of a fact-shaped value of one registry type, or null when it does not fit. */
export const factValueOf = (type, value) => (value !== null && typeof value === 'object' && Object.hasOwn(VALUE_BY_TYPE, type)
  ? VALUE_BY_TYPE[type](value)
  : null);

const SOURCE_BY_PAIR = {
  'own_pdf/extracted_unverified': { sourceKind: 'own_schedule', trust: 'extracted_unverified' },
  'ida_wording/extracted_unverified': { sourceKind: 'insurer_wording', trust: 'extracted_unverified' },
  'ida_wording/reviewed_reference': { sourceKind: 'reviewed_term', trust: 'reviewed' },
  'user_declaration/user_confirmed': { sourceKind: 'household_record', trust: 'user_confirmed' },
};

const placeOf = (places, id) => {
  if (places instanceof Map) return places.get(id);
  return places !== null && typeof places === 'object' && Object.hasOwn(places, id) ? places[id] : undefined;
};

const factPlace = (fact, places) => {
  const ids = fact.sourceIds ?? [];
  if (fact.sourceTier === 'ida_wording' && fact.status === 'reviewed_reference') return placeOf(places, ids.at(-1));
  const first = placeOf(places, ids[0]);
  if (first || fact.sourceTier !== 'user_declaration') return first;
  // WHY: a corrected value must never be shown beside the printed line of another value, so a later line is used only when
  // the one value the machine read is exactly the value the user confirmed.
  const { alternatives } = fact;
  if (alternatives?.length !== 1 || !isDeepStrictEqual(alternatives[0], fact.value)) return undefined;
  return ids.slice(1).map(id => placeOf(places, id)).find(Boolean);
};

const isAsked = (fact, termKeys) => !fact.scopeKey || fact.factKey === 'ncb_tier'
  || termKeys.includes(termKeyFor(fact.factKey, fact.scopeKey)?.termKey);

const factOutcome = (slot, holding, fact) => {
  const gap = reason => ({ gap: gapOf(slot, holding.holdingId, fact.factKey, reason) });
  if (fact.status === 'unknown') return gap(holding.hasDocument === false ? 'no_document' : 'not_printed');
  if (fact.status === 'conflicting') return gap('conflicting');
  const pair = `${fact.sourceTier}/${fact.status}`;
  if (!Object.hasOwn(SOURCE_BY_PAIR, pair)) return gap('unreadable');
  const value = factValueOf(getPolicyFactKey(fact.factKey)?.type, fact.value);
  if (value === null) return gap('unreadable');
  const place = factPlace(fact, holding.places);
  const provenance = citationOf(place?.page, place?.quote);
  if (provenance === null) return gap('uncited');
  return {
    item: itemOf({
      slot, holdingId: holding.holdingId, key: fact.factKey, scopeKey: fact.scopeKey ?? '', value, provenance, ...SOURCE_BY_PAIR[pair],
    }),
  };
};

/** Items and gaps of the asked fact keys for one slot, across all holdings. */
export function factEntries(slot, keys, ask, holdings) {
  const items = [];
  const gaps = [];
  for (const holding of holdings) {
    const { facts, holdingId } = holding;
    if (!Array.isArray(facts)) {
      gaps.push(gapOf(slot, holdingId, null, facts?.failed ?? 'source_error'));
      continue;
    }
    for (const key of keys) {
      const matching = facts.filter(fact => fact.factKey === key && isAsked(fact, ask.termKeys));
      if (matching.length === 0) gaps.push(gapOf(slot, holdingId, key, holding.hasDocument === false ? 'no_document' : 'not_printed'));
      for (const fact of matching) {
        const outcome = factOutcome(slot, holding, fact);
        if (outcome.item) items.push(outcome.item);
        else gaps.push(outcome.gap);
      }
    }
  }
  return { items, gaps };
}
