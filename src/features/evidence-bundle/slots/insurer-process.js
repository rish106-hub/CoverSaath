// The insurer_process slot: how to claim with the insurer. It holds the asked process facts and, when a claim route was computed,
// the printed lines behind each reason and the route that follows from them.
import { BUNDLE_PROCESS_FACT_KEYS } from '../../../contracts/evidence-bundle.js';
import { citationOf, cutText, factEntries, gapOf, itemOf } from '../item.js';

const SLOT = 'insurer_process';
const SOURCE_BY_TIER = { own_pdf: 'own_schedule', ida_wording: 'insurer_wording' };
const TRUST = 'extracted_unverified';

const reasonEntries = (claimRoute, holdingIds) => {
  const items = [];
  const gaps = [];
  for (const reason of claimRoute.result.reasons) {
    const key = `reason.${reason.code.toLowerCase()}`;
    const before = items.length + gaps.length;
    for (const ref of reason.refs) {
      const row = claimRoute.wording.find(candidate => candidate.ref === ref);
      if (!row || !holdingIds.includes(row.holdingId)) continue;
      const provenance = citationOf(row.page, row.text);
      if (provenance === null) continue;
      if (!Object.hasOwn(SOURCE_BY_TIER, row.tier)) {
        gaps.push(gapOf(SLOT, row.holdingId, key, 'uncited'));
        continue;
      }
      items.push(itemOf({
        slot: SLOT, sourceKind: SOURCE_BY_TIER[row.tier], holdingId: row.holdingId, key, value: { kind: 'text', text: cutText(reason.code) },
        provenance, trust: TRUST,
      }));
    }
    if (items.length + gaps.length === before) gaps.push(gapOf(SLOT, null, key, 'uncited'));
  }
  return { items, gaps };
};

// computedFrom holds positions in this producer's own item list; the caller turns them into bundle ids.
const routeEntries = (route, reasonCount, holdingIds) => {
  if (route.kind === 'ask_first') return { items: [], gaps: [gapOf(SLOT, null, 'route', 'not_declared')] };
  if (reasonCount === 0) return { items: [], gaps: [gapOf(SLOT, null, 'route', 'uncited')] };
  // WHY the whole route is dropped: a route shown with one of its policies missing would send the person to claim in the wrong order.
  if (!route.coverIds.every(coverId => holdingIds.includes(coverId))) return { items: [], gaps: [gapOf(SLOT, null, 'route', 'uncited')] };
  const computedFrom = Array.from({ length: reasonCount }, (_, index) => index);
  const legs = route.coverIds
    .map((coverId, index) => ({ holdingId: coverId, conditions: [`leg ${index + 1} of ${route.coverIds.length}`] }));
  const items = (legs.length > 0 ? legs : [{ holdingId: null, conditions: [] }]).map(leg => itemOf({
    slot: SLOT, sourceKind: 'computed', holdingId: leg.holdingId, key: 'route', value: { kind: 'text', text: route.kind },
    conditions: leg.conditions, provenance: { computedFrom, rule: `claim_route:${route.kind}` }, trust: TRUST,
  }));
  return { items, gaps: [] };
};

export function insurerProcessSlot({ ask, holdings, claimRoute }) {
  const keys = ask.factKeys.filter(key => BUNDLE_PROCESS_FACT_KEYS.includes(key));
  if (keys.length === 0 && !claimRoute) return { items: [], gaps: [gapOf(SLOT, null, null, 'not_on_topic')] };
  const facts = keys.length > 0 ? factEntries(SLOT, keys, ask, holdings) : { items: [], gaps: [] };
  if (!claimRoute) return facts;
  const holdingIds = holdings.map(holding => holding.holdingId);
  const reasons = reasonEntries(claimRoute, holdingIds);
  const route = routeEntries(claimRoute.result.route, reasons.items.length, holdingIds);
  // Route positions count from the first reason item, which sits after the fact items.
  const shifted = route.items.map(item => ({
    ...item, provenance: { ...item.provenance, computedFrom: item.provenance.computedFrom.map(index => index + facts.items.length) },
  }));
  return { items: [...facts.items, ...reasons.items, ...shifted], gaps: [...facts.gaps, ...reasons.gaps, ...route.gaps] };
}
