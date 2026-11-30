// Source view resolver (ADR 0044 D7): turns a chat answer source into the `{ documentId, page }` pointer the app uses to open the
// caller's own policy PDF at the right page, or null when it cannot be shown. It exists so that the tenant and consent rules for
// "may this source open a document" live in one reviewed place instead of inside the chat turn.
//
// Rules, all fail-closed (any error, missing record or unreadable document gives null, never a throw):
//  - Own-PDF sources: the document must belong to the caller's household, be an active PDF, and be readable now through the same
//    documentReadState gate the owner PDF route uses (current version, exact reading grant re-checked on every call).
//  - Insurer-tier sources: the quote is searched in the stored page text of the documents linked to the caller's holdings as
//    `wording`, cited page first, then every page. Found gives that document and page; not found gives null. A pack or FSS id is
//    never produced, because candidates come only from holdingPipelineRepository.linkedDocuments of the caller's own holdings.
// Stored page text is used only for matching and is never returned.

import { documentReadState } from './readable-document.js';

const PDF_MIME_TYPE = 'application/pdf';
// A very short quote ("Yes", "30 days") would match almost any page and point the person at the wrong place.
const MIN_QUOTE_CHARACTERS = 12;
const MAX_HOLDINGS = 10;

// Letters and digits only, lower case, single spaces: OCR line breaks, quote marks and dash styles never decide a match.
const normaliseForMatch = text => String(text ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const isPage = page => Number.isInteger(page) && page >= 1;

export function createSourceViewResolver({ ocr, consents, documents, holdingPipelineRepository, clock = () => Date.now() }) {
  // The same current-version rule as document-view-service.js: a version that cannot be read fails closed.
  async function isCurrentVersion(record) {
    if (record.logicalDocumentId == null) return () => true;
    const latest = await documents.latestActiveVersions(record.householdId, [record.logicalDocumentId]);
    const newest = latest.get(record.logicalDocumentId);
    const valid = version => Number.isSafeInteger(version) && version > 0;
    return document => valid(document.version) && valid(newest) && document.version >= newest;
  }

  // The stored pages of one of the household's own PDFs, only while it may be read now; null otherwise.
  // Within one turn, `memo` (a Map the turn owns) keeps the first read per document: one turn can cite the same PDF from several sources, and each
  // read re-checks the grant and decrypts every OCR page. A memo lives only as long as the turn, so a revoked grant is never remembered across turns.
  function readablePages(householdId, documentId, memo = null) {
    if (!memo) return readPagesNow(householdId, documentId);
    const key = `${householdId}|${documentId}`;
    if (!memo.has(key)) memo.set(key, readPagesNow(householdId, documentId));
    return memo.get(key);
  }

  async function readPagesNow(householdId, documentId) {
    try {
      const record = await documents.getDocument(documentId);
      if (!record || record.householdId !== householdId || record.lifecycleState !== 'active' || record.mimeType !== PDF_MIME_TYPE) return null;
      const state = await documentReadState({
        document: record, ocr, consents, isCurrent: await isCurrentVersion(record), now: Number(clock()), householdId,
      });
      return state.stored?.pages ?? null;
    } catch { return null; }
  }

  const pageText = page => normaliseForMatch((page.blocks ?? []).map(block => block.text).join(' '));

  const resolver = memo => Object.freeze({
    /** @returns {Promise<{documentId: string, page: number} | null>} */
    async ownDocument({ householdId, documentId, page }) {
      if (!householdId || typeof documentId !== 'string' || !documentId || !isPage(page)) return null;
      const pages = await readablePages(householdId, documentId, memo);
      return pages?.some(stored => stored.page === page) ? { documentId, page } : null;
    },

    /** @returns {Promise<{documentId: string, page: number} | null>} */
    async insurerQuote({ householdId, holdingIds, quote, page = null }) {
      const needle = normaliseForMatch(String(quote ?? '').replace(/(?:\.{3}|…)/g, ' '));
      if (!householdId || needle.length < MIN_QUOTE_CHARACTERS) return null;
      try {
        for (const holdingId of [...new Set(holdingIds ?? [])].slice(0, MAX_HOLDINGS)) {
          const linked = await holdingPipelineRepository.linkedDocuments({ householdId, holdingId });
          for (const { documentId } of linked.filter(item => item.kind === 'wording')) {
            const pages = await readablePages(householdId, documentId, memo);
            if (!pages) continue;
            const ordered = [...pages.filter(stored => stored.page === page), ...pages.filter(stored => stored.page !== page)];
            const found = ordered.find(stored => pageText(stored).includes(needle));
            if (found) return { documentId, page: found.page };
          }
        }
      } catch { /* a lookup failure leaves the card a plain quote card */ }
      return null;
    },
  });

  // forTurn() gives a resolver whose page reads are remembered for one chat turn (S8); the plain resolver reads fresh every call.
  return Object.freeze({ ...resolver(null), forTurn: () => resolver(new Map()) });
}
