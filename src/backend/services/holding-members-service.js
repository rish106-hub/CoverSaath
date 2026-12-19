import { createHash } from 'node:crypto';
import { extractInsuredMembers } from '../../features/policy-members/index.js';
import { createStoredPagesReader } from './readable-document.js';

// Holding members service (chat-quality plan T1.3): after a policy is read, the insured members and the conditions its schedule lists
// land in the sealed holding_members store, so chat and the setup steps read one owner-scoped store instead of re-reading documents.
// It reads the holding's own document and every document linked to it through the shared stored-pages reader, which returns pages only
// while each succeeded reading job still has a current exact reading grant. Deterministic code only: no model, no provider, no new OCR run.
//
// Consent is checked twice on purpose: the reader gates the read, and the repository's replaceRead checks the same grant again inside its
// committing transaction under the household lock. A revocation between the two therefore writes nothing (invariant 2).
// Nothing here logs a printed name or a condition: events carry a code or a count only.
// FOR LEGAL REVIEW: storing family members' names and listed conditions, children included.

// A log code, not a thrown error: the failure line must never carry an error message, which could echo a printed name.
export const HOLDING_MEMBERS_REFRESH_FAILED = 'HOLDING_MEMBERS_REFRESH_FAILED';
// Only the "nothing was written, and that is expected" outcomes are skips. INVALID_REQUEST is not one: the rows are capped below to
// what the store accepts, so a refusal now means a real defect and is reported as holding_members.document_rejected instead of hidden.
const REFRESH_SKIPS = new Set(['CONSENT_REQUIRED', 'DOCUMENT_NOT_FOUND', 'HOLDING_NOT_FOUND']);

// The store accepts at most 20 listed items of at most 200 characters each, and a schedule cell can be a whole paragraph. The items are
// capped here so a long cell is stored cut short instead of failing the whole refresh.
const MAX_CONDITION_ITEMS = 20;
const MAX_CONDITION_TEXT = 200;
const cappedItems = items => items.map(item => String(item).slice(0, MAX_CONDITION_TEXT)).filter(item => item.length > 0).slice(0, MAX_CONDITION_ITEMS);

// Annexure detail (an ICD code and its description) rides inside the same sealed listing; it is capped to what the store accepts.
const MAX_DETAIL_CODE = 8;
const MAX_DETAIL_TEXT = 160;
function listedReading(member) {
  const details = (member.listedConditionsDetails ?? []).slice(0, MAX_CONDITION_ITEMS)
    .map(detail => ({ code: String(detail.code).slice(0, MAX_DETAIL_CODE), text: String(detail.text ?? '').slice(0, MAX_DETAIL_TEXT) }));
  return { ids: cappedItems(member.listedConditions), raw: cappedItems(member.listedConditionsRaw), ...(details.length ? { details } : {}) };
}

// The store accepts at most 50 rows of one reading and a printed name of at most 200 characters. A row is cut to fit instead of failing
// the whole document: a long name is truncated (its first 200 characters still identify the person) and rows past the cap are dropped.
const MAX_MEMBERS_PER_DOCUMENT = 50;
const MAX_PRINTED_NAME = 200;
export function capReadMembers(members) {
  return members.slice(0, MAX_MEMBERS_PER_DOCUMENT).map(member => ({ ...member, printedName: member.printedName.slice(0, MAX_PRINTED_NAME) }));
}

// The extractor's row keys are positions (page:block:row), so two documents of one holding can print different people under the same key.
// The store is unique on (holding, row key); a digest of the document id keeps each document's rows apart and the key short and stable.
const documentRowKey = (documentId, rowKey) => `${createHash('sha256').update(documentId).digest('hex').slice(0, 16)}:${rowKey}`;

export function createHoldingMembersService({ holdingRepository, memberRepository, ocr, onEvent = () => {}, clock = () => new Date() }) {
  if (!holdingRepository || !memberRepository || !ocr) throw new TypeError('holdingRepository, memberRepository and ocr are required.');
  const readStoredPages = createStoredPagesReader({ ocr, clock });
  const emit = event => { try { onEvent(event); } catch { /* observability never breaks the pipeline */ } };

  // The reading grant of the job that holds the pages. When the pages come from jobs under different grants, one grant cannot stand for
  // all of them, and a revocation of either must erase its rows: nothing is written (fail closed).
  async function readingGrantOf(documentId) {
    const grants = new Set((await ocr.getJobsHoldingPages(documentId)).map(job => job.authorization?.consentGrantId ?? null));
    return grants.size === 1 && !grants.has(null) ? [...grants][0] : null;
  }

  return Object.freeze({
    /** Re-reads the holding's documents and stores their insured members. Resolves { status, documents, written, removed, skipped }. */
    async refresh({ householdId, holdingId }) {
      const holding = await holdingRepository.getHolding({ householdId, holdingId });
      if (!holding) return Object.freeze({ status: 'skipped', documents: 0, written: 0, removed: 0, skipped: 1 });
      const linked = await holdingRepository.linkedDocuments({ householdId, holdingId });
      const documentIds = [...new Set([holding.documentId, ...linked.map(item => item.documentId)].filter(Boolean))];
      const readable = await holdingRepository.readableDocuments({ householdId, documentIds });
      let written = 0;
      let removed = 0;
      let skipped = 0;
      let documents = 0;
      const now = clock();
      for (const documentId of documentIds) {
        if (!readable.has(documentId)) { skipped += 1; continue; }
        const stored = await readStoredPages({ id: documentId, householdId });
        // A page without blocks would look like "no members here" and delete rows a complete reading found, so only complete readings count.
        if (!stored?.complete) { skipped += 1; continue; }
        const consentGrantId = await readingGrantOf(documentId);
        if (!consentGrantId) { skipped += 1; continue; }
        const found = extractInsuredMembers(stored.pages.map(page => ({ page: page.page, blocks: page.blocks })), { now });
        const members = capReadMembers(found.members.map(member => ({
          rowKey: documentRowKey(documentId, member.rowKey),
          printedName: member.printedName,
          relationPrinted: member.relation,
          listedConditions: member.listedConditions.length || member.listedConditionsRaw.length ? listedReading(member) : null,
          insuredSince: member.insuredSince,
          ageBand: member.ageBand ?? null,
          page: member.page,
          blockIndex: member.blockIndex,
        })));
        try {
          const result = await memberRepository.replaceRead({ householdId, holdingId, documentId, consentGrantId, members });
          documents += 1;
          written += result.rows.length;
          removed += result.removed;
        } catch (error) {
          // Consent withdrawn (or the document or holding gone) between the page read and the commit: nothing was written.
          if (REFRESH_SKIPS.has(error?.code)) { skipped += 1; continue; }
          // The store refused this document's rows. One odd document must not stop the others; the event carries the code only, never the message.
          if (error?.code === 'INVALID_REQUEST') {
            emit({ type: 'holding_members.document_rejected', code: 'INVALID_REQUEST' });
            skipped += 1;
            continue;
          }
          throw error;
        }
      }
      emit({ type: 'holding_members.refreshed', count: written, removed, skipped });
      return Object.freeze({ status: 'refreshed', documents, written, removed, skipped });
    },

    /**
     * refresh for the collate step: never throws, and a failure is one log event carrying HOLDING_MEMBERS_REFRESH_FAILED only.
     * The outcome is stored on the holding (migration 079) so the setup steps can tell "no one was found" from "not read yet".
     * Why 'skipped' when no document was read: a refresh that read nothing (consent withdrawn, no complete reading) found no members
     * because it could not look, which is not the same as a schedule that lists nobody.
     */
    async refreshSafely(scope) {
      let result;
      try {
        const refreshed = await this.refresh(scope);
        result = refreshed.status === 'refreshed' && refreshed.documents === 0 ? Object.freeze({ ...refreshed, status: 'skipped' }) : refreshed;
      } catch {
        emit({ type: 'holding_members.refresh_failed', code: HOLDING_MEMBERS_REFRESH_FAILED });
        result = Object.freeze({ status: 'failed', documents: 0, written: 0, removed: 0, skipped: 0 });
      }
      // One retry: a lost marker leaves the setup people step waiting, so a transient write error gets a second try before it is swallowed.
      const marker = { householdId: scope?.householdId, holdingId: scope?.holdingId, outcome: result.status };
      try {
        try {
          await holdingRepository.recordMembersRefresh(marker);
        } catch {
          await holdingRepository.recordMembersRefresh(marker);
        }
      } catch {
        // The marker is an aid for the setup view; losing it must never fail collate. The log carries the fixed code only.
        emit({ type: 'holding_members.marker_failed', code: HOLDING_MEMBERS_REFRESH_FAILED });
      }
      return result;
    },
  });
}
