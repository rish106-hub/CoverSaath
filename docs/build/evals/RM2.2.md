# RM2.2 evals - Setup view job rows; step 3 waits for reading (roadmap 2026-12, 2026-12-01)

Diff base: `git log -1 --format=%H -- docs/build/evals/RM2.2.md`.
Test env: `REQUIRE_POSTGRES=1 TEST_DATABASE_URL=postgres://coversaath@localhost:54329/postgres`.
Spec: roadmap row RM2.2 (quoted by the coordinator). Items marked "(pinned by evals)" are not in the spec.

## Why
After "yes, this is my policy" the PDF read and the insurer wording fetch run. Today `buildView` for `confirm_people` falls back to
`householdMembers` while nothing is read, so a user can see a member list before the PDF is read. The app also has no status to show.
Member refresh outcome is only a log event (`holding-members-service.js:97,106`) and collate sets holding status before the refresh
(`holdings-service.js:249-258`), so status alone cannot tell "nobody read" from "not written yet". A stored marker fixes that.

## Design (pinned)
1. `holding-setup-service.js` reads holding status and `referenceOutcome` (existing columns) into view field `jobs: { reading, wording }`
   (an OBJECT, not an array). Each value is one of the closed set `queued|running|done|failed|off`. No other key, no error text, no ids, no timestamps.
   Frozen `SETUP_JOB_STATES` list exported from `src/contracts/holding-setup.js` (pinned by evals).
2. `buildView` (`:209-211`) returns a `reading` state instead of the household-member fallback while `jobs.reading` is not `done`:
   `view.reading` is the same state string, `members: []`, no `householdMembers`, no printed names (field name pinned by evals).
3. Fallback rule once reading is `done` (spec): the `householdMembers` fallback applies only when the refresh marker says `refreshed` with zero rows,
   or `failed` (with its reason shown). `skipped` (FSS off or no pack) also gives the fallback (pinned by evals).
4. Migration `src/backend/database/postgres/migrations/079_holding_members_refresh_marker.sql` adds two non-sensitive columns to `policy_holdings`:
   `members_refreshed_at` (timestamptz, null) and `members_refresh_outcome` (text, null, CHECK in `refreshed`, `failed`, `skipped`). Down path: drop both columns.
   Written by `refreshSafely` (`holding-members-service.js:100-108`) through the holding repository. Collate still never fails on a refresh error.
5. Fence: no new table; no FSS call from the request; migration is applied per environment only with owner go (never run on production by the builder).

## Owned files
- `src/backend/database/postgres/migrations/079_holding_members_refresh_marker.sql` (new)
- `src/backend/services/holding-setup-service.js` (only `buildView` and the `jobs` read)
- `src/backend/services/holding-members-service.js` (only `refreshSafely`)
- the holding repository file that updates `policy_holdings` (one new write method)
- `src/contracts/holding-setup.js` (only `SETUP_JOB_STATES`)
- `schema-expectations.js` (found with `grep -rl schema-expectations src tests`; add the two columns)
- `tests/postgres-catalog-parity.test.mjs`, `tests/column-audit.test.mjs` (both columns classified non-sensitive), `tests/rls-coverage.test.mjs` (no change expected: table already has RLS)
- `tests/holding-setup-jobs-rm22.test.mjs` (new)
- existing tests that expect `householdMembers` before the read: `tests/holding-setup-routes.test.mjs`, `tests/holding-setup-machine.test.mjs` (update to the rule, never weaken other asserts)

## Checks
1. New test file `tests/holding-setup-jobs-rm22.test.mjs`, synthetic data only, covers:
   (a) happy: reading `done`, marker `refreshed` with rows -> `jobs` has `reading: 'done'`, `wording: 'done'`, `members` lists the confirmed rows, no fallback.
   (b) reading `running` (and `queued`) -> `view.reading` set, `members: []`, no `householdMembers`, no synthetic name ("Ravi Verma", "Asha Verma") anywhere in the serialised body.
   (c) marker `refreshed` with zero member rows -> fallback `householdMembers` IS shown.
   (d) marker `failed` -> fallback shown with its reason; marker `skipped` (FSS off) and no pack -> fallback shown.
   (e) loop over every value of `SETUP_JOB_STATES` for `jobs.reading` and `jobs.wording`: response state is always in the set; `jobs` is an object with exactly keys `reading` and `wording`.
   (f) wording `failed` with reading `done` -> people step still opens.
   (g) answer to `confirm_people` while reading `running` -> coded `SETUP_STEP_INVALID`; row count before equals after.
   (h) ownership: another adult's token on this holding -> 403/404 as in existing routes; body has no `jobs`.
   (i) `refreshSafely` writes the marker: outcome `refreshed`, `failed` (stub throws), `skipped`; a thrown refresh error never fails collate; CHECK rejects `'other'` on a direct SQL insert/update.
   (j) migration up then down: apply 079, columns exist; run the down path, columns gone, existing rows intact; re-apply works.
2. Red on diff base: 1a-1j (columns and field absent). Green on branch.
3. Regression, one run: `grep -rlE "holding-members-service|holding-setup-service|holding-setup" tests | xargs node --test`, plus `tests/holding-setup-routes.test.mjs`, `tests/tenant-isolation-matrix.test.mjs`, `tests/postgres-catalog-parity.test.mjs`, `tests/column-audit.test.mjs`, `tests/rls-coverage.test.mjs`; 0 fail, 0 skipped beyond clamd.
4. `npm run check:architecture` passes; `git diff --check` clean; diff lists only owned files; `git diff | grep -iE 'secret|password|api_key'` shows nothing new.
No npm test, no verify.sh, no server, no paid call, no background process left.
