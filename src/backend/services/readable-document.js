// The stored OCR pages of a document, only while every succeeded OCR job that holds its pages still has a current exact reading
// grant (the same gate as the read-back routes). Null when the text may not be read now. Shared by the policy profile (ADR 0024)
// and the policy facts (ADR 0025) services so both apply the identical gate. No model and no provider call.
/**
 * The per-document read-back rule, in one place: may the stored text of this document be shown to its owner right now?
 * Used by the read-back routes (read-facts, passages) through readableDocuments, and by the owner PDF view (ADR 0044 gate 7),
 * so the consent rule has exactly one copy. A document is readable only if it is current and every succeeded sarvam job whose
 * stored pages would be returned still holds a current exact reading grant, re-checked here on every call (never trusted
 * from the job row). No model call, nothing stored.
 *
 * Returns { reason } (superseded, not_read, reading_permission_expired or reading_permission_withdrawn) or { stored }.
 * `isCurrent` is the household's version check; `now` is epoch milliseconds.
 */
export async function documentReadState({ document, ocr, consents, isCurrent, now, householdId = document.householdId }) {
  if (!isCurrent(document)) return { reason: 'superseded' };
  // Why a reading grant no longer passes: past its expiry (and not revoked) or withdrawn (revoked, erased or not matching).
  const withdrawnReason = async grantId => {
    const grant = grantId ? await consents.get(grantId) : null;
    const expired = grant && !grant.revoked_at && grant.expires_at != null && !(Date.parse(grant.expires_at) > now);
    return expired ? 'reading_permission_expired' : 'reading_permission_withdrawn';
  };
  const latest = await ocr.getLatestJobForDocument(document.id);
  if (latest?.status === 'cancelled' && latest.errorCode === 'CONSENT_REVOKED') return { reason: 'reading_permission_withdrawn' };
  if (latest?.status !== 'succeeded') return { reason: 'not_read' };
  // Every succeeded job whose stored pages could be returned must still hold a current exact grant to sarvam.
  const holders = await ocr.getJobsHoldingPages(document.id);
  if (!holders.length) return { reason: latest.authorization?.consentGrantId ? 'not_read' : 'reading_permission_withdrawn' };
  if (holders.some(job => job.provider !== 'sarvam')) return { reason: 'not_read' };
  for (const job of holders) {
    const authorization = job.authorization;
    const ready = authorization?.consentGrantId && authorization.requestedByAdultId
      ? await ocr.getReadyDocument(document.id, new Date(now).toISOString(), {
        consentGrantId: authorization.consentGrantId, requestedByAdultId: authorization.requestedByAdultId, recipient: 'sarvam',
      })
      : null;
    if (!ready) return { reason: await withdrawnReason(authorization?.consentGrantId) };
  }
  let stored;
  try { stored = await ocr.getDocumentBlockPages({ documentId: document.id, householdId }); } catch (error) {
    if (['OCR_PAGES_UNAVAILABLE', 'OCR_PAGES_INCOMPLETE'].includes(String(error?.code))) return { reason: 'not_read' };
    throw error;
  }
  if (!stored.complete) return { reason: 'not_read' };
  return { stored };
}

export function createStoredPagesReader({ ocr, clock = () => new Date() }) {
  return async function readStoredPages(document) {
    const latest = await ocr.getLatestJobForDocument(document.id);
    if (latest?.status !== 'succeeded') return null;
    const holders = await ocr.getJobsHoldingPages(document.id);
    if (!holders.length || holders.some(job => job.provider !== 'sarvam')) return null;
    const at = clock().toISOString();
    for (const job of holders) {
      const authorization = job.authorization;
      const ready = authorization?.consentGrantId && authorization.requestedByAdultId
        ? await ocr.getReadyDocument(document.id, at, { consentGrantId: authorization.consentGrantId, requestedByAdultId: authorization.requestedByAdultId, recipient: 'sarvam' })
        : null;
      if (!ready) return null;
    }
    try {
      return await ocr.getDocumentBlockPages({ documentId: document.id, householdId: document.householdId });
    } catch (error) {
      if (['OCR_PAGES_UNAVAILABLE', 'OCR_PAGES_INCOMPLETE', 'DOCUMENT_NOT_FOUND'].includes(String(error?.code))) return null;
      throw error;
    }
  };
}
