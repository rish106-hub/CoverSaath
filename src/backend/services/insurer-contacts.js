// Insurer contacts for the household cover memory: the verified helplines and e-mails FSS holds for one insurer.
// Why it exists: Priya asks "whom do I call for a claim" and the answer must be a number from public insurer documents,
// never model text. Reads go through the reference_cache (7 days, signed) so a page load costs no FSS call and no model
// call. Every failure is soft: the memory simply shows no contact rather than failing the whole view.
import { createInsuranceDataClient, referenceDataEnabled } from '../../integrations/index.js';
import { isValidContact } from '../../features/chat-answer-guard/index.js';
import { isReferenceFresh } from '../repositories/reference-cache-repository.js';
import { signatureFor } from './reference-data-port.js';

export const INSURER_CONTACTS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// Same shape the insurance-data client accepts for an insurer id; checked here so a bad id never reaches a cache key.
const INSURER_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,99}$/;

const validContactsOf = body => (Array.isArray(body?.data) ? body.data.filter(isValidContact) : []);

export function createInsurerContacts({ referenceCache, client = null, env = process.env, logger = console }) {
  if (!referenceCache) throw new TypeError('createInsurerContacts needs referenceCache.');
  let built = client;

  async function contactsFor(insurerId) {
    if (typeof insurerId !== 'string' || !INSURER_ID.test(insurerId.trim())) return [];
    const normalizedId = insurerId.trim();
    // Hoisted so the catch can still serve a signed stale row when the reference fetch fails.
    let row = null;
    let intact = false;
    try {
      const key = `insurer-contacts:${normalizedId.toLowerCase()}`;
      row = await referenceCache.get(key);
      intact = Boolean(row) && row.signature === signatureFor(row.body);
      if (intact && isReferenceFresh(row)) return validContactsOf(row.body);
      // Reference data off: serve what the cache still holds (stale but signed) instead of nothing.
      if (!referenceDataEnabled(env)) return intact ? validContactsOf(row.body) : [];
      built ??= createInsuranceDataClient({ env });
      const { data: body } = await built.read('insurers.contacts', { insurerId: normalizedId });
      await referenceCache.put({ key, body, signature: signatureFor(body), ttlMs: INSURER_CONTACTS_TTL_MS });
      return validContactsOf(body);
    } catch {
      // Log the insurer id only: never contact values.
      logger?.warn?.(JSON.stringify({ event: 'insurer_contacts_fetch_failed', insurerId: normalizedId }));
      return intact ? validContactsOf(row.body) : [];
    }
  }

  return Object.freeze({ contactsFor });
}

/**
 * The insurer contacts of one holding, for the chat "Depends" contact card (design dep-contact), with the plan name the owner confirmed (the
 * e-mail draft subject). `uin` is always null: the UIN is never read. Household scoped: every read takes the caller's householdId. The insurer is resolved only from the holding's confirmed UIN
 * (insurerOf: confirmed UIN -> signed registry -> insurerId); without a known insurer nothing is fetched. Returns null when the holding, the insurer or
 * every contact is missing. Never throws on a missing link; a repository error propagates and the caller treats it as "no card".
 *   holdingRepository: { getHolding, confirmedNames } (HoldingPipelineRepository)
 *   insurerOf:         holding -> insurerId | null (network-hospital-service.js insurerOfHolding)
 *   insurerContacts:   { contactsFor } (createInsurerContacts above)
 */
export function createHoldingContactLookup({ holdingRepository, insurerOf, insurerContacts }) {
  for (const [name, dep] of Object.entries({ holdingRepository, insurerOf, insurerContacts })) if (!dep) throw new TypeError(`createHoldingContactLookup needs ${name}.`);

  async function forHolding({ householdId, holdingId }) {
    const holding = await holdingRepository.getHolding({ householdId, holdingId });
    if (!holding) return null;
    const insurerId = await insurerOf(holding);
    if (typeof insurerId !== 'string' || insurerId.length === 0) return null;
    const contacts = await insurerContacts.contactsFor(insurerId);
    if (!Array.isArray(contacts) || contacts.length === 0) return null;
    const names = await holdingRepository.confirmedNames({ householdId, holdings: [holding] });
    // No UIN: chat never shows one (REGISTRY_ID_ANSWER), so it is never read here.
    return { contacts, planName: names.get(holding.id)?.productName ?? null, uin: null };
  }

  return Object.freeze({ forHolding });
}
