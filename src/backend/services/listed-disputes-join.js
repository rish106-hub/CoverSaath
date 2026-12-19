// Joins the listed-condition dispute rows (memory facts, key listed_condition_disputed, scope 'listed') to the printed schedule labels that
// the chat member answer, the household cover memory and the memory document print. It exists in the service layer because the join needs
// both features (holding setup owns the dispute encoding, policy members own the printed-label reader) and features never import each other.
// Why a label is matched by parsing: chat prints the raw schedule label ("Diabetes Mellitus") while setup keys conditions by id ("diabetes").
import { listedItemKey, parseListedConditions } from '../../features/policy-members/index.js';
import { DISPUTE_FACT_KEY, DISPUTE_SCOPE_KEY, disputedIdsOf } from '../../features/holding-setup/index.js';

/**
 * Current dispute facts to Map memberId -> { ids: Set, factId }. Only rows of the dispute key under the fixed scope 'listed' and of the user tier
 * count; `holdingId` narrows to one holding, because a dispute on one policy says nothing about another policy's schedule.
 */
export function disputesByMember(facts, { holdingId = null } = {}) {
  const found = new Map();
  for (const fact of Array.isArray(facts) ? facts : []) {
    if (fact?.factKey !== DISPUTE_FACT_KEY || fact.scopeKey !== DISPUTE_SCOPE_KEY || fact.tier !== 'user_declaration' || fact.supersededAt || typeof fact.memberId !== 'string') continue;
    if (holdingId !== null && fact.holdingId !== holdingId) continue;
    const ids = disputedIdsOf(fact);
    if (ids.size === 0) continue;
    const merged = found.get(fact.memberId);
    if (merged) { for (const id of ids) merged.ids.add(id); } else found.set(fact.memberId, { ids, factId: fact.id });
  }
  return found;
}

/**
 * True when the printed schedule label names a condition the person disputes: its own `other:<words>` key is disputed, or (stored rows from
 * before #504) a condition id it parses to is, where a bare 'other' covers every unknown label.
 */
export function isDisputedLabel(label, ids) {
  if (!ids || ids.size === 0 || typeof label !== 'string') return false;
  return ids.has(listedItemKey(label)) || parseListedConditions(label).ids.some(id => ids.has(id));
}
