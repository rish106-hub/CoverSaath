# ADR 0048: Reviewed product terms

Status: accepted, 2026-12-05. Wording that a person sees (labels, reasons) is FOR LEGAL REVIEW and is not final.
Design: `fs1-design.md` (section 3.1 and the main-thread pins P1, P2 and P4).

## Context

The reference service (FSS) pack leaves many insurer terms unchecked, so chat answers Depends where the printed wording is clear. The owner reads the
wording, checks each quote against its page and wants to import only those approved terms, before the 2026-12-07 launch.

## Decision

1. **A global table, `reviewed_product_terms` (migration 084).** One row per reviewed fact, keyed by FSS version id and the wording document sha. It
   has no household, case, holding or consent column and no UIN column. The values are public product terms with no person link, so they are not
   sealed. It is registered as global data (`data-lifecycle.js`) with purpose `reference_data`.
2. **Append-only.** A trigger refuses every UPDATE except stamping `superseded_at` once on a current row. A partial unique index allows one current row
   per (version, fact key). A headline row must have no conditions and no exceptions, and `reviewed_by` is always `owner`.
3. **Locked down.** RLS is on, and `anon` and `authenticated` hold no grant.
4. **Owner importer and read-time overlay.** A separate owner importer (T3) writes rows through `ReviewedTermsRepository`. Chat reads current headline
   rows at answer time and overlays them (route O5, pin P1); no per-household copy is written and no collate job runs. Both are separate tasks.

## Consequences

- A reviewed fact exists only after the owner approved it and the importer checked its quote; nothing edits it in place.
- A changed review is a new row: the repository supersedes the current row and inserts the new one in one transaction.
- Holdings and Facts screens do not show reviewed terms at launch (accepted).
- Rows are public product terms; they are not erased with a household.

## Rollback

Turn the reader flag off (T4): chat replies are unchanged. To withdraw a batch, call `retireBatch(batch)`, which stamps `superseded_at` on that batch's
current rows. A synthetic-only project may drop the table (see the migration header).
