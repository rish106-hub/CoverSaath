# ADR 0044: Owner-only PDF view route and quote highlight in the owner's own PDF

- Status: Proposed (2026-11-30). Amends ADR 0012 D9 (read-back routes) for one new route. Builds on ADR 0013 (encryption, RLS, DB document bytes), ADR 0035 (sanitised PDF bytes), ADR 0036 (unchecked insurer facts), ADR 0039 (insurer tier) and ADR 0043 (AWS hosting).
- Needs an independent read-only review before merge (AI.md: security and data change).
- FOR LEGAL REVIEW: every user-facing label on the viewer and the quote card, and the notice that the highlighted text is "found by matching", not a confirmed term.
- Plan: `docs/exec-plans/active/chat-quality-hdfc-2026-11-30.md` stage S4.

## Context

The owner (2026-11-30) wants every chat quote to be tappable: the tap opens the person's own policy PDF in a right-side panel, on the cited page, with the quoted text highlighted. Owner decision: an owner-only PDF route plus a pdf.js viewer in the app that text-matches the quote on the cited page; scanned PDFs fall back to the page plus a highlighted quote card; no OCR coordinate storage this run.

ADR 0012 D9 today says, word for word: "no route serves raw OCR text or PDF bytes, but `GET /api/v1/cases/{caseId}/read-facts` returns bounded, labelled values from the caller's own read documents." The route below serves PDF bytes, so D9 must be amended.

Facts this ADR rests on (read from code on 2026-11-30):

- Document bytes are stored encrypted (CSD1 envelope, AAD = document id) in `document_blobs` (migration 020), read through the byte storage `read({ documentId, storageKey })` (`src/features/input/encrypted-database-storage.js:46`). A trigger deletes the blob in the same transaction in which the document enters `deletion_requested` or `deleted`, which covers consent revocation and erasure.
- The stored bytes are the sanitised copy (ADR 0035): JavaScript, open actions, embedded files, forms and link actions are removed before storage. The original upload is never stored.
- `create-server.js` (around line 412) answers JSON, text and SSE results only. There is no binary result today.
- The read-back gate is `readableDocuments` in `policy-evidence-service.js` (the per-document check shared by read-facts and passages) and `createStoredPagesReader` in `src/backend/services/readable-document.js` (latest OCR job succeeded, every page-holding job is `sarvam`, and every such job's stored grant passes `OcrRepository.getReadyDocument` now).
- Chat answer-card sources today carry `id, factIds, tier, status, page, clause, quote` and no document id (`src/backend/services/chat-answer-card.js:55,66`).
- Insurer-tier (`ida_wording`) quotes come from the FSS UIN pack page text cached in `reference_cache` (`handoff.pack.pages.<versionId>`). The pack evidence `document_id` is an FSS id, not a CoverSaath `document_uploads` row. The insurer's PDF is not in `document_blobs`. Only a wording PDF that the person uploaded and linked to the holding (`holding_documents`, migration 065, kind `wording`) is.

## Decision

1. **One new route: `GET /api/v1/documents/{documentId}/pdf`.** Gates, in this order; the first failure answers:
   1. Session principal required (existing bearer auth).
   2. Document lookup through `requireOwnedDocument` (v1-backend-routes.js:265). A missing document, a foreign household's document and a non-member all answer the same 404 `DOCUMENT_NOT_FOUND`.
   3. Owner only: the acting adult must hold the active `owner` role of the document's household. Otherwise 404 `DOCUMENT_NOT_FOUND`, the same body as a missing document. This keeps D9's open cross-adult item closed: the route is not opened to members until member invites are designed.
   4. The case's `source_pack` field access (`responses.requireCaseField`, READ_FIELDS.sourcePack). Otherwise 403 `FIELD_ACCESS_REQUIRED`, the same as read-facts.
   5. Flag `DOCUMENT_VIEW_ENABLED`, on only when exactly `true`. Otherwise 503 `DOCUMENT_VIEW_DISABLED`. The flag is checked in the service, like `readbackEnabled(env)`.
   6. Lifecycle: the document must be `active` and the latest version of its chain. Otherwise 404 `DOCUMENT_NOT_FOUND`.
   7. Reading grant, re-checked on every request, never taken from a cache or the job row: the same per-document check as read-facts: the body of `readableDocuments` (`policy-evidence-service.js:580-606`) moves unchanged into one exported helper in `readable-document.js` that both routes call, so there is one copy of the rule. `reading_permission_expired`, `reading_permission_withdrawn` and `not_read` answer 409 `DOCUMENT_VIEW_UNAVAILABLE` with a closed `reason` of those three values. The bytes are not sent.
2. **Response.** `200`, body = the stored, sanitised PDF bytes, decrypted in memory, never written to disk or logged. Headers, all fixed by code:
   - `Content-Type: application/pdf`
   - `Content-Disposition: inline; filename="policy.pdf"` (a fixed name: the uploaded file name is never echoed)
   - `Cache-Control: no-store`, plus `Pragma: no-cache`
   - `X-Content-Type-Options: nosniff`
   - `Content-Security-Policy: sandbox; default-src 'none'` (if a browser ever renders it directly, no script runs)
   - `Referrer-Policy: no-referrer`
   - `Cross-Origin-Resource-Policy: same-origin`
   - No `ETag` and no `Last-Modified`.

   Size is bounded by the upload limit (`MAX_DOCUMENT_BYTES`). Each GET is one database read of at most that size.
3. **A binary result kind in `create-server.js`.** A route may return `{ status, bytes: Uint8Array, contentType, headers }`. The server writes the fixed headers above and `Content-Length`, and nothing else. Only this route uses it.
4. **Logging and events.** The path is logged only as its template (`/api/v1/documents/:id/pdf`). `pdf` joins `KNOWN_ROUTE_SEGMENTS` and `GET /api/v1/documents/:id/pdf` joins `JOURNEY_EVENTS` as `document_view` (src/server/http/event-context.js). Nothing about the bytes, page or quote is logged. No audit event is added this run (a view changes no data; an audit trail of views is follow-up work if the owner wants it).
5. **No third party.** The BFF fetches the bytes server-side with the session token and passes them through to the same-origin app with the same headers. The app renders them with a bundled pdf.js (`pdfjs-dist`, worker served from the app's own origin, matching the existing CSP `worker-src 'self' blob:`). No CDN, viewer service or analytics sees the bytes. The bytes are held in memory in the tab only and dropped when the panel closes.
6. **Highlight by text match, client side.** The app loads the cited page's text layer and finds the quote with one deterministic matcher, `src/lib/pdf-quote-match.ts` in the frontend repo:
   - Both sides are normalised: Unicode NFKC, ligatures (fi, fl, ff, ffi, ffl) unfolded, soft hyphen removed, a hyphen at a line end joined, curly quotes and dashes folded to ASCII, table cell separators (`|`) dropped, whitespace collapsed, lower case.
   - The search order is the cited page first, then the pages one before and one after, then the whole document.
   - Matching is exact on the normalised text first. Table quotes (label cell and value cell joined) fall back to a match on the ordered token sequence within one text-layer line group.
   - No fuzzy score decides a highlight. Either the normalised tokens are all found in order, or there is no highlight.
   - Found: the matched text-layer spans are highlighted and scrolled into view. Not found, or no text layer (a scanned PDF): the viewer opens the cited page and shows a quote card above it, with the exact quote highlighted in the card and the label "Quote from page N".
7. **Which sources can open a PDF.** The answer-card source gains an optional `view` object `{ documentId, page }`. The server sets it ONLY for a document of the caller's own household that passes the readable check at answer time:
   - `own_pdf` sources: the schedule or any uploaded document the quote was read from.
   - `ida_wording` sources: set only when the holding has a linked, readable `wording` document (`holding_documents`) whose stored page text contains the normalised quote. The server checks the cited page first, then the whole document. The view then points at that document and the page where the quote was found.
   - Otherwise `view` is null, and the app shows the quote card with "From the insurer's wording, page N" and no PDF.

   The frontend never builds a PDF URL from any other id, so an FSS document id can never reach the route. The route's own gates still apply on every open.
8. **D9 amended, narrowly.** D9's "no route serves PDF bytes" now reads: no route serves raw OCR text, and the only route that serves PDF bytes is the owner-only view route of ADR 0044, which returns the owner's own stored, sanitised file. D9's data-minimisation rules (identity fields hidden, quote caps) are deliberately not applied to this route: the file is the owner's own document, and they uploaded it. Read-facts and passages are unchanged.

## Threat model

| Threat | Control |
|---|---|
| Another household's PDF by guessing an id | `requireOwnedDocument` and the owner-role check; same 404 for missing, foreign and non-owner (no existence oracle) |
| A household member (non-owner) reads the owner's PDF | Owner role required (gate 3); member access waits for a member-invite ADR |
| Viewing after revoking the reading consent | Grant re-checked per request (gate 7); revocation also deletes the blob by trigger (migration 020), so the bytes are gone |
| Stale bytes in a browser, proxy or Caddy cache | `Cache-Control: no-store`, no validators; the BFF sets the same headers |
| Active content in the PDF | Bytes are the ADR 0035 sanitised copy; response CSP `sandbox`; pdf.js renders with `isEvalSupported: false` and scripting off |
| MIME confusion or download of an HTML payload | Fixed `Content-Type`, `nosniff` |
| File name leaks a person's name | Fixed `filename="policy.pdf"` |
| Bytes or quotes in logs | Template-only route logging; no body logging in the API or the BFF (BFF test asserts it) |
| Third-party exposure | pdf.js bundled and served same-origin; no CDN; CSP unchanged except what pdf.js needs from `'self'` |
| Large-file abuse | Existing per-client rate limit and the upload size cap; one read per request |
| Insurer FSS ids reaching the route | `view` is set by server code only for own-household documents (D7) |

## Task split

- [ ] T4.1 Route, service, binary result kind, shared read-state helper, registries | server routes, backend services | `src/server/routes/v1-backend-routes.js`, `src/server/create-server.js`, `src/backend/services/document-view-service.js` (new), `src/backend/services/readable-document.js`, `src/backend/services/policy-evidence-service.js`, `src/server/http/event-context.js`, `src/contracts/error-codes.js`, `docs/adr/0012-ui-journey-bff-and-intake-blocks.md`, `.env.example`, `tests/document-view-api.test.mjs` (new) | Sonnet
- [ ] T3.5 Source `view` on answer-card sources (own PDF; linked wording by text match) | chat | `src/backend/services/source-view.js` (new), `src/backend/services/chat-v1-service.js`, `src/contracts/answer-card.js` | Sonnet
- [ ] T5.1 BFF PDF proxy and document-view adapters (real and mock) | frontend BFF | `src/app/api/app/documents/[id]/pdf/route.ts` (new), `src/adapters/document-view.ts` (new), `src/adapters/mock/document-view.ts` (new) | Sonnet
- [ ] T5.3 Quote matcher and right-side PDF panel | frontend | `src/lib/pdf-quote-match.ts` (new), `src/components/chat/PdfPanel.tsx` (new), `src/components/chat/ChatView.tsx`, `package.json` | Sonnet
- [ ] R2 Independent security review of T4.1 and T5.1 | review | read only | Opus

Full task contracts: the plan, stages S3 to S5.

## Erasure

No new store. The route reads `document_blobs` and existing grant rows only. Revocation, document deletion, household erasure and member erasure paths are unchanged, and each already removes the blob (migration 020 trigger) or the grant that gate 7 checks. A test proves that a revoked grant gives 409 and that a deleted document gives 404 with the bytes gone.

## Options considered

1. **Chosen: owner-only bytes route plus client-side pdf.js text match.** No new store. Works for digital PDFs, and has a clear fallback for scanned PDFs.
2. **Rejected for this run: store OCR block coordinates and render highlight boxes from them.** Sarvam output today drops coordinates (`ocr-blocks.js:3`, `doc-ai-transport.js`). Keeping them would mean a migration, a new sealed derived store with its erasure path, and a re-OCR (paid) of every document. The owner chose no coordinate storage this run. It stays a follow-up if the measured highlight rate falls below 90%.
3. **Rejected: an iframe with the browser's built-in viewer (`#page=N`).** It cannot highlight a quote reliably, behaves differently on iOS Safari and Android Chrome, and would need `frame-src 'self'` plus serving the bytes to a navigable URL. That works against `no-store` and `nosniff`.
4. **Rejected for this run: serve the insurer's public wording PDF from FSS so that insurer quotes can be highlighted.** It is a cross-host data flow (FSS host S3 to the API host), it raises a rights question about re-serving insurer files, and it needs an FSS contract change. Insurer quotes keep the quote card unless the person uploaded the wording themselves (D7). This is recorded as an open question in the plan (section 7).

## Consequences

- A person can see exactly where an answer comes from in their own document. For digital PDFs this happens without any new stored data.
- Insurer-wording answers highlight only when the wording PDF was uploaded by the person. For a schedule-only household (the common case), most waiting-period and exclusion answers will show a quote card, not a PDF. The plan measures this split in S0 and reports it.
- One new dependency in the frontend repo (`pdfjs-dist`). The measured need: text-layer search and highlight, which the browser viewer cannot do. No new backend dependency.
- The API gains one binary result path. It is reviewed as part of this change.
- Rollback: set `DOCUMENT_VIEW_ENABLED` to anything but `true`. The route answers 503, the app hides the "Open in PDF" action and shows quote cards only. No migration to revert.

## Addendum 2026-11-30 (T4.1b/T4.1c)

Facts as built, from the S4 review. The text above is unchanged.

- **View limit.** One adult may open 30 documents per minute. The key is `document-view:<adultId>`, shared across API machines through the limit store (ADR 0014 D9). A limit store error fails closed with 503.
- **Event storage.** Migration 078 lets `app_events` hold `document_view` rows. A row carries the route template and the adult only: no document id and no household id.
- **Response policy.** The route sends `Content-Security-Policy: sandbox; default-src 'none'; frame-ancestors 'none'`.
- **PDF only.** The route serves documents whose stored mime type is exactly `application/pdf`. Any other type (for example a JPEG or PNG upload) answers 404 `DOCUMENT_NOT_FOUND`, identical to an unknown id, with no storage read, for GET and HEAD.
- **Rollback.** Migration 078 is append-only and an older build ignores `document_view` rows. Setting `DOCUMENT_VIEW_ENABLED` to anything but `true` still turns the route off with 503.
