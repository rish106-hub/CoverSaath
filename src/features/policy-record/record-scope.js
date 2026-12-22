// Policy record switch and the closed list of slot scopes the record may store (TPR S2, W4). Pure; no I/O.
// scope_key is a plain column (049:38), so only scopes from closed lists are stored: a bonus-year position (year_<n>), an exclusion
// code, or a product-term category or procedure word from policy-terms.js. Never free printed text, never a member id, name or position:
// member_age with any non-empty scope is refused (member ages come only from holding_members.ageBand).
import { termKeyFor } from '../../contracts/policy-terms.js';

export const policyRecordEnabled = (env = process.env) => env?.POLICY_RECORD_ENABLED === 'true';

const TERM_SCOPED = new Set(['sub_limit', 'waiting_specific', 'clause_exclusion']);
const ORDINAL_SCOPE = Object.freeze({ ncb_tier: /^year_(?:[1-9]|[1-4][0-9]|50)$/ });

/** May a reading of this slot be stored and carried into the record? '' always; otherwise only a closed scope. Never throws. */
export function isRecordScope(factKey, scopeKey) {
  if (scopeKey === '') return true;
  if (typeof factKey !== 'string' || typeof scopeKey !== 'string') return false;
  if (TERM_SCOPED.has(factKey)) return termKeyFor(factKey, scopeKey)?.termKey != null;
  return Object.hasOwn(ORDINAL_SCOPE, factKey) && ORDINAL_SCOPE[factKey].test(scopeKey);
}
