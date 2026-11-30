// Owner PDF view (ADR 0044): the stored, sanitised bytes of one of the caller's own policy documents, so the app can open
// the PDF beside a chat answer and highlight the quoted text. It exists as its own service so the gates that decide whether
// bytes may leave the server (flag, lifecycle, current version, exact reading grant, stored bytes) sit in one place that a
// security review can read top to bottom.
//
// The route has already checked the session, the document's household, the owner role and the source_pack field; this
// service applies the rest, in ADR order: flag, lifecycle, version, reading grant. The grant rule is the shared
// documentReadState helper, the same copy read-facts and passages use. No provider, no model, nothing stored, nothing logged:
// the bytes are decrypted in memory and returned to the server, which writes them and drops them.

import { documentReadState } from './readable-document.js';
import { createSharedWindowLimiter } from './shared-window-limiter.js';

// On only when exactly "true". Anything else, including "TRUE" or "1", is off, so a typo never opens the route.
export const documentViewEnabled = (env = process.env) => env.DOCUMENT_VIEW_ENABLED === 'true';

// The closed set of reasons a client may be told for a 409. Any other state is a 404 (no existence oracle).
const UNAVAILABLE_REASONS = new Set(['reading_permission_expired', 'reading_permission_withdrawn', 'not_read']);

// Opening a document decrypts a whole PDF in memory on a small shared host, so one adult is held to 30 views a minute, shared by
// every API machine through `limitStore` (ADR 0014 D9). The route-wide client limit counts requests, not decrypted bytes.
const VIEWS_PER_MINUTE = 30;
const PDF_MIME_TYPE = 'application/pdf';

const coded = (code, message, statusCode, extra = {}) => Object.assign(new Error(message), { code, statusCode, ...extra });
const documentNotFound = () => coded('DOCUMENT_NOT_FOUND', 'Document not found.', 404);

export function createDocumentViewService({ services, storage, env = process.env, clock = () => Date.now(), limitStore = null, viewsPerMinute = VIEWS_PER_MINUTE }) {
  const limiter = createSharedWindowLimiter({ limit: viewsPerMinute, store: limitStore, clock });
  // Only the 429 becomes the coded view error. A limiter database failure stays a 503 and fails closed (ADR 0014 D11).
  const throttle = async adultId => {
    try { await limiter.check(`document-view:${adultId}`); } catch (error) {
      if (error?.status === 429) throw coded('DOCUMENT_VIEW_RATE_LIMITED', 'Too many document views. Wait a moment and try again.', 429);
      throw error;
    }
  };

  // A document with a newer active version in its chain is superseded. Versions are household-wide. A version that cannot be
  // read as a positive integer fails closed (the bytes are not served) rather than letting comparison order decide.
  async function isCurrentVersion(record) {
    if (record.logicalDocumentId == null) return () => true;
    const latest = await services.documents.latestActiveVersions(record.householdId, [record.logicalDocumentId]);
    const newest = latest.get(record.logicalDocumentId);
    const valid = version => Number.isSafeInteger(version) && version > 0;
    return document => valid(document.version) && valid(newest) && document.version >= newest;
  }

  return Object.freeze({
    /**
     * @param record  the caller's own document row, already tenant- and owner-checked by the route
     * @param principal  the signed-in caller; the view limit is per adult
     * @param headOnly  a HEAD request: every gate runs, but the blob is never read
     * @returns { bytes: Uint8Array } the decrypted sanitised PDF, or { bytes: null, byteSize } for a HEAD request
     */
    async view({ record, principal, headOnly = false }) {
      if (!documentViewEnabled(env)) throw coded('DOCUMENT_VIEW_DISABLED', 'Opening documents is disabled.', 503);
      if (!storage) throw coded('DOCUMENT_STORAGE_NOT_CONFIGURED', 'Document storage is not configured.', 503);
      await throttle(principal.adultId);
      if (record.lifecycleState !== 'active') throw documentNotFound();
      // The route serves application/pdf with nosniff, so an owner's JPEG or PNG would reach the app as a broken PDF. A non-PDF is
      // answered exactly like an unknown id (no existence oracle), before the grant check and before any storage read.
      if (record.mimeType !== PDF_MIME_TYPE) throw documentNotFound();
      const state = await documentReadState({
        document: record, ocr: services.ocr, consents: services.consents, isCurrent: await isCurrentVersion(record), now: clock(),
      });
      if (state.reason === 'superseded') throw documentNotFound();
      if (state.reason) {
        if (!UNAVAILABLE_REASONS.has(state.reason)) throw documentNotFound();
        throw coded('DOCUMENT_VIEW_UNAVAILABLE', 'This document cannot be opened right now.', 409, { reason: state.reason });
      }
      if (headOnly) return { bytes: null, byteSize: record.byteSize };
      try {
        return { bytes: await storage.read({ documentId: record.id, storageKey: record.storageKey }) };
      } catch (error) {
        // The blob is deleted in the same transaction that withdraws a document, so a missing blob is a deleted document.
        if (error?.code === 'STORAGE_OBJECT_MISSING' || error?.code === 'INVALID_STORAGE_KEY') throw documentNotFound();
        if (error?.code === 'STORAGE_UNAVAILABLE') throw coded('DOCUMENT_STORAGE_UNAVAILABLE', 'Document storage is temporarily unavailable.', 503);
        throw error;
      }
    },
  });
}
