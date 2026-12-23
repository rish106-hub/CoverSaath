// Loads, for each held policy, the inputs of its typed record for the comparison card shadow run (CARD-D1, issue #814).
//
// Why it exists: the record shadow loads no insurer wording (productTerms is always null there). The card needs each holding's product terms, and
// the FSS link lookup filters by holding only, so this module is where household ownership of the link is enforced before any term is read.
//
// Invariant: a failing product-term step gives `productTerms: null` for that holding only (an empty cell later), never a failed card. A failing
// facts or members read throws, and the caller reports `inputs_failed`.
import { packCacheKey } from './reference-data-port.js';
import { openedMemoryFact } from './memory-fact-rows.js';

const SHA256 = /^[0-9a-f]{64}$/;

export function createCardInputs({ memoryFacts, holdingMemberRepository, fssHandoffs, referenceCache, productTerms } = {}) {
  // Product terms are public product data; ownership rests on the household-scoped holding ids the caller passes, the read grant the caller checked,
  // and the household check on the link below.
  async function productTermsOf({ householdId, holdingId }) {
    try {
      const link = await fssHandoffs.linkFor(holdingId);
      if (!link || link.householdId !== householdId || typeof link.versionId !== 'string' || link.versionId === '') return null;
      const pages = await referenceCache.get(packCacheKey('pages', link.versionId));
      const documents = pages?.fresh === true && pages.body?.version?.versionId === link.versionId && Array.isArray(pages.body.documents) ? pages.body.documents : null;
      if (documents === null) return null;
      const shas = [...new Set(documents.map(document => document?.sha256).filter(sha => typeof sha === 'string' && SHA256.test(sha)))];
      if (shas.length === 0) return null;
      const read = await productTerms.productTermsFor({ fssVersionId: link.versionId, currentDocumentSha256s: shas });
      return read !== null && typeof read === 'object' ? read : null;
    } catch {
      return null;
    }
  }

  async function load({ householdId, adultId, holdingIds } = {}) {
    const loaded = [];
    for (const holdingId of holdingIds) {
      const { facts } = await memoryFacts.listCurrent({ householdId, adultId, holdingId });
      const { members } = await holdingMemberRepository.list({ householdId, adultId, holdingId });
      loaded.push({ holding: { id: holdingId }, memoryFacts: facts.map(openedMemoryFact), members, productTerms: await productTermsOf({ householdId, holdingId }) });
    }
    return loaded;
  }

  return Object.freeze({ load });
}
