import { findScopedGrant, requireScopedGrant } from '../repositories/holdings-common.js';
import { CHAT_CONSENT_PURPOSE, CHAT_SCOPE, EMBED_SCOPE, chatScopeFor } from '../../contracts/data-purpose-registry.js';

// Provider-call consent for chat and embedding (audit F1, invariant 2). The grant is resolved SERVER SIDE (the request never names it):
// the acting adult's newest active grant with purpose coverage_reconstruction whose scope names household / derive / insurance_question
// and exactly the recipient the call goes to (the routed chat provider, voyage for embeddings; one grant scope per provider). No grant: nothing is sent.
// `require` re-checks the same grant right before dispatch; the commit paths (ChatRepository.appendExchange, MemoryChunkRepository.replace)
// re-check it again inside their transaction. Consent and notice wording is DRAFT and FOR LEGAL REVIEW.
export const PROVIDER_SCOPES = Object.freeze({ chat: CHAT_SCOPE, embed: EMBED_SCOPE });

// A worker acts for no adult, and what it sends comes from the owner's documents: only a grant of a current owner counts.
// Same start and end rule as HouseholdRepository.listActiveRoles.
const CURRENT_OWNER = `role.role = 'owner' AND role.status = 'active'
  AND (role.starts_at IS NULL OR julianday(role.starts_at) <= julianday(?))
  AND (role.ends_at IS NULL OR julianday(role.ends_at) > julianday(?))`;

export function createProviderConsent({ database, clock = () => new Date() }) {
  if (!database) throw new TypeError('A database is required.');
  // Chat consent is per provider (recipient = the routed provider, Gemini, anthropic, openai, deepseek or kimi); no provider means the legacy anthropic scope.
  const scopeOf = (kind, provider) => {
    if (kind === 'chat' && provider !== undefined && provider !== null) return chatScopeFor(provider);
    const scope = PROVIDER_SCOPES[kind]; if (!scope) throw new TypeError('Unknown provider consent kind.'); return scope;
  };
  return Object.freeze({
    /** Resolves the grant id for `kind` ('chat' | 'embed'), or null. `adultId` null (a worker) accepts only a grant of a current household owner. */
    async resolve({ householdId, adultId = null, kind, provider = null }) {
      const now = clock().toISOString();
      const find = subjectAdultId => findScopedGrant(database, { householdId, purpose: CHAT_CONSENT_PURPOSE, subjectAdultId, scope: scopeOf(kind, provider), now });
      if (adultId !== null) return find(adultId);
      const owners = await database.many(`SELECT role.adult_user_id FROM household_roles AS role
        WHERE role.household_id = ? AND ${CURRENT_OWNER} ORDER BY role.created_at, role.id`, [householdId, now, now]);
      for (const owner of owners) {
        const grantId = await find(owner.adult_user_id);
        if (grantId) return grantId;
      }
      return null;
    },
    /** Throws CONSENT_REQUIRED (403) unless the grant is current and exact for `kind`. */
    async require({ householdId, adultId = null, grantId, kind, provider = null }) {
      const now = clock().toISOString();
      const check = (id, subjectAdultId) => requireScopedGrant(database, { householdId, grantId: id, purpose: CHAT_CONSENT_PURPOSE, subjectAdultId, scope: scopeOf(kind, provider), now });
      if (adultId !== null) return void await check(grantId, adultId);
      const owned = typeof grantId === 'string' && grantId ? await database.one(`SELECT grant_record.subject_adult_id FROM consent_grants AS grant_record
        JOIN household_roles AS role ON role.household_id = grant_record.household_id AND role.adult_user_id = grant_record.subject_adult_id
        WHERE grant_record.id = ? AND grant_record.household_id = ? AND ${CURRENT_OWNER}`, [grantId, householdId, now, now]) : null;
      // Without an owner's grant there is no id to check, which answers CONSENT_REQUIRED. A null subject alone would accept any adult.
      await check(owned ? grantId : null, owned?.subject_adult_id ?? null);
    },
  });
}
