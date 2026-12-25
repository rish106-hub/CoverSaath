// Serves a reviewed insurer term only when its document is one of the documents in the holding's linked wording pack (#839).
//
// Why it exists: a reviewed row is keyed by wording version alone, so a term read from another document of that version would reach chat and
// claim inputs as if it were printed in the person's own pack. product-term-repository.js holds the same rule for the product terms.
//
// Invariant: when the match is not proven (no fresh pages of this version, or no usable hash on either side) the term is not used.
import { packCacheKey } from './reference-data-port.js';

const SHA256 = /^[0-9a-f]{64}$/;
const isSha = value => typeof value === 'string' && SHA256.test(value);

/** The document hashes of a cached pages entry, or null when the entry cannot prove which documents the version's pack holds. */
export function packDocumentShas(pages, versionId) {
  if (pages?.fresh !== true || pages.body?.version?.versionId !== versionId || !Array.isArray(pages.body.documents)) return null;
  const shas = [...new Set(pages.body.documents.map(document => document?.sha256).filter(isSha))];
  return shas.length > 0 ? shas : null;
}

export function createPackMatchedReviewedTerms({ reviewedTerms, referenceCache }) {
  for (const [name, dependency] of Object.entries({ reviewedTerms, referenceCache })) {
    if (!dependency) throw new TypeError(`${name} is required.`);
  }

  // Port errors are not caught: both callers already catch them and keep the base facts.
  async function listCurrent({ versionId }) {
    const shas = packDocumentShas(await referenceCache.get(packCacheKey('pages', versionId)), versionId);
    if (!shas) return [];
    const rows = await reviewedTerms.listCurrent({ versionId });
    return rows.filter(row => isSha(row.document_sha256) && shas.includes(row.document_sha256));
  }

  return Object.freeze({ listCurrent });
}
