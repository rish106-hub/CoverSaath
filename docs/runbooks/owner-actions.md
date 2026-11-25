# Runbook: owner actions for blocked cards

Scope: every card that waits on the owner (production access, paid plan, dashboards, a go decision). One section per card: why it is blocked, steps, how to verify, how to undo. Synthetic data only. Written 2026-11-25. Issues: CS = `rish106-hub/CoverSaath`, FE = `rish106-hub/CoverSaath-Frontend`.

Rules for this file:

- Every command is copied from a file in the repository. The source is named next to it. A step with no source says **OWNER TO CONFIRM**; nothing here is guessed.
- Nothing here has been run against production, Supabase or Fly by the agent that wrote it.
- Type connection strings and tokens into your own shell only. Never paste them into chat, an issue or a file (`docs/runbooks/secret-hygiene.md`).
- Any consent, privacy or legal wording you meet while checking is **FOR LEGAL REVIEW**, never final.

Order that unblocks most: #207 first (alerts watch the rest), then #195, #196, #206, then #235 once #196 no longer needs the test households, then the gates.

---

## CS #195: FSS hourly poll gives `matched` in prod

**Why blocked.** Needs read access to production logs and database. Redrive (api v56) and broad resolve (FSS v7 plus an FSS migration 029) are live; the card asks for proof that pending handoffs now reach `matched` and create `holding_fss_links`.

**Steps.**

1. Confirm the poll is on. The flag and the interval are named in `.env.example`: `FSS_HANDOFF_ENABLED` must be exactly `true` (it also needs `REFERENCE_DATA_ENABLED`), and `FSS_POLL_INTERVAL_MS` defaults to 3600000 (one hour; worker process). Check the values on prod: OWNER TO CONFIRM (no file records the command to list Fly environment variables; `fly secrets list -a knowvia-api` shows secret names only, and the flags may live in `fly.toml`).
2. Read logs after a poll: `~/.fly/bin/fly logs -a knowvia-api --no-tail` (source: `docs/runbooks/fly-deploy.md`, Verify). The FSS-side log command: OWNER TO CONFIRM (the FSS service is not in this repository).
3. Count handoffs by state. Read-only query, run against production by the owner (table and columns: `src/backend/database/postgres/migrations/068_fss_handoffs.sql`, `070_fss_handoff_pull_redrive.sql`):

   ```sql
   SELECT state, COUNT(*) AS handoffs, MAX(pull_attempts) AS max_pull_attempts
   FROM fss_handoffs GROUP BY state ORDER BY state;
   SELECT COUNT(*) AS links, matched_by, confidence FROM holding_fss_links GROUP BY matched_by, confidence;
   ```

   How to connect for a read-only query: OWNER TO CONFIRM (`docs/runbooks/db-roles.md` describes the runtime role; no read-only prod role exists yet, see #207).
4. Wrong wording version check: compare each matched row's `fss_version_id` with the version you expect for that product. The expected version list lives in the FSS repository: OWNER TO CONFIRM.

**Verify.** Counts per state written in the issue. No `queued`, `accepted` or `working` row that is older than a few hours without a reason. `last_outcome` of `pull_gave_up` means the redrive cap (72) was hit (source: `docs/adr/0037-fss-async-handoff.md`). Open reading: list the `last_outcome` codes of non-matched rows.

**Rollback.** Read-only card, nothing to undo. To stop the poll if it misbehaves: set `FSS_HANDOFF_ENABLED` off (flags are off unless exactly `true`; `.env.example`); the exact prod command is OWNER TO CONFIRM.

---

## CS #196: prod verify of FSS pack, policy.md, chat

**Why blocked.** Needs a matched synthetic holding in prod (so #195 first), an owner session token, and prod access.

**Steps.**

1. Pick one holding with a `holding_fss_links` row from step 3 of #195. Note its `holding_id` and household id.
2. Read the policy.md (memory document): `GET /api/v1/holdings/{id}/memory-document` returns markdown; add `?format=json` for sections (source: `src/server/routes/holding-memory-document-routes.js`). It needs `HOLDINGS_ENABLED` and `MEMORY_ENABLED` exactly `true`, otherwise 503. Check that insurer facts carry the label "From the insurer's wording, not checked" (ADR 0039; label and wording **FOR LEGAL REVIEW**).
3. Ask 3 chat questions on that holding, one new thread each: `POST /api/v1/chat/threads` body `{ household_id, holding_id }`, then `POST /api/v1/chat/threads/{id}/turns` body `{ message }` (source: `docs/runbooks/chat-and-memory.md`). Check each answer cites a source and the insurer tier is labelled; the wait-for-pack behaviour is in ADR 0037.
4. Spot-check 3 UIN version pins from the FSS migration 029: OWNER TO CONFIRM (migration 029 in this repository is `029_adult_contacts.sql`, unrelated; the pins live in the FSS repository).
5. Write pass or fail per step with evidence in the issue (ids and codes only, no document text).

**Verify.** The issue has a pass/fail line for each of the five items.

**Rollback.** Read-only except that chat turns are stored on the household. They go with household erasure (#235).

---

## CS #206: backups and recovery (Supabase PITR, restore drill, Fly rollback drill)

**Why blocked.** Point-in-time recovery needs the Supabase paid plan (a purchase), and drills need dashboard and Fly access. Whether PITR is on today is unknown (`docs/runbooks/incident-response.md`, open items: "Supabase backup and PITR on the current plan").

**Steps.**

1. **PITR on.** Supabase dashboard, project, Database, Backups: enable point-in-time recovery. Needs the paid plan and a paid add-on: OWNER TO CONFIRM the exact menu and price; no repository file gives the click path. Ask before buying (`AGENTS.md`: purchases need approval).
2. **Restore drill to a branch.** Restore into a new Supabase branch or a new project, never over production (`incident-response.md`: a restore destroys evidence and can resurrect erased data). The dashboard steps and the command are OWNER TO CONFIRM. Time it. A logical dump as a fallback: `pg_dump "$ADMIN_DATABASE_URL" -Fc -f <path outside the repo>` (source: `docs/runbooks/db-roles.md`, step 0). The restore command (`pg_restore`) has no source in the repository: OWNER TO CONFIRM. After a restore: re-run revocation erasure for any grant revoked after the restore point (`incident-response.md`).
3. **Fly rollback drill.** List releases: `fly releases -a knowvia-api`. Redeploy the previous image: `fly deploy --image <previous image reference> -a knowvia-api` (**OWNER APPROVAL REQUIRED**). Or stop a machine: `fly machine stop <id>` (all from `docs/runbooks/fly-deploy.md`, section Rollback). Roll back only to an image that has `DOCUMENT_STORAGE_BACKEND`. Prefer doing the drill on staging (`knowvia-api-staging`, same file, "Staging app plan"; staging does not exist yet).
4. Check `GET /api/v1/health` and `GET /api/v1/ready` afterwards (source: `fly-deploy.md`, Verify; `db-roles.md`, step 8).
5. Write both timings in the issue and update `docs/runbooks/fly-deploy.md` and `incident-response.md` with what you learned.

**Verify.** Restore branch opens, a row count of one table matches production at the chosen time; the Fly redeploy of the old image returns healthy; both durations written down.

**Rollback.** Drills on a branch or staging: delete the branch (the dashboard step is OWNER TO CONFIRM). Fly: redeploy the newer image with the same `fly deploy --image` command. Turning PITR off again is a dashboard step: OWNER TO CONFIRM.

---

## CS #207: monitoring and alerts (secret setup)

**Why blocked.** The scheduled workflow exists (`.github/workflows/health-check.yml`) but skips until the owner adds a database secret and two variables in GitHub. Only a repository admin can do this.

**Steps.** Follow `docs/runbooks/monitoring.md`, section "Alert delivery", steps 1 to 4:

1. Create a SELECT-only database role for the two tables read (OWNER TO CONFIRM: no such role exists; a new role with row level security and no policy sees zero rows and would report a false "healthy").
2. GitHub, Settings, Secrets and variables, Actions: secret `HEALTH_DATABASE_URL`; variables `HEALTH_API_BASE` and `ORCHESTRATION_PROJECT_BUDGET_USD`.
3. Turn on failed-workflow notifications for the account that last edited the workflow's cron line.
4. Test: point `HEALTH_API_BASE` at an unreachable URL, run the workflow by hand, expect a failed run and a notification; then restore the value.

**Verify.** A green run with the real values and a received failure notification from the test.

**Rollback.** Disable the workflow, or delete the `HEALTH_DATABASE_URL` secret (runs then skip with a notice). Drop the role in the database.

---

## CS #235: delete the 5 'Q500 synthetic 2026-11-23' households

**Why blocked.** The issue says it needs the owner's explicit go, and the re-run that uses these households must be finished first (see the chat quality issue).

**Two facts that change the plan.**

- The household name is a sealed column (`households.display_name`, `src/backend/security/column-backfill.js`), so SQL cannot find the households by the label "Q500 synthetic 2026-11-23". The ids must come from the run's own records: OWNER TO CONFIRM where the run saved them (the issue calls them h1 to h5, and mentions local run scratch files).
- A plain SQL `DELETE FROM households` is not a valid path: `audit_events` points at `households`, and derived stores would be skipped (`docs/architecture/data-lifecycle.md`). The issue itself says "through the normal erasure path". That path runs as one transaction per household. The household row stays as a content-free tombstone with status `closed`, by design.

**Steps.**

1. **Preview, read-only** (columns from `001_baseline_schema.sql`). Put the five ids from your run records in the list; stop if the result is not exactly 5 rows or any `created_at` is not 2026-11-23:

   ```sql
   SELECT id, status, created_at FROM households
   WHERE id IN ('<h1 id>', '<h2 id>', '<h3 id>', '<h4 id>', '<h5 id>');
   ```

   Also list which adults belong only to these households: erasure removes sessions and identities of adults who belong to no other household (`data-lifecycle.md`), so check none of the five owners is a real person's account.
2. **Erase each household by explicit id,** owner session token of that household in the Authorization header, body confirms the id (source: `src/server/routes/data-lifecycle-routes.js`; `docs/architecture/data-lifecycle.md`):

   ```
   POST /api/v1/households/<id>/erasure     body {"confirm": "<id>"}
   ```

   Do one household first, check it, then the other four. Whether the saved owner tokens are still valid (they may have expired): OWNER TO CONFIRM. If not, there is no operator route to erase a household; the choice (new owner session, or an operator step) is OWNER TO CONFIRM.
3. A response of 202 `erasure_pending_storage` means document bytes are removed by the worker after the transaction; wait and check again (`data-lifecycle.md`).
4. Delete the local run scratch files named in the issue (on the machine that ran it; none are in the repository).

**Verify.** Re-run the preview: `status = 'closed'`. A second erasure call with the same token answers 401 (the owner session is gone) (`data-lifecycle.md`).
**Rollback.** None. Erasure cannot be undone. That is why step 1 is a preview and why one household goes first. Everything involved is synthetic. Do not restore a backup over production to undo it (`incident-response.md`).

---

## FE #85: staging QA and cross-browser

**Why blocked.** Needs a staging deployment, real browsers (Safari, Firefox, mobile Safari) and the owner's `/qa` pass. No staging deployment is recorded in the frontend repository: OWNER TO CONFIRM the staging URL.

**Steps.** (Frontend repo, `Knowvia Frontend`.)

1. Production and previews: every PR gets a Vercel Preview deployment; production is `https://knowviafrontend.vercel.app` (source: `docs/deploy.md`). Use the Preview of the release branch as staging unless you have another URL: OWNER TO CONFIRM.
2. Automated check on the mock adapter, locally: `npx playwright install chromium` then `npx playwright test` (sources: `playwright.config.ts`, `.github/workflows/ci.yml`). It starts its own server on port 3201 and covers Chromium only.
3. Run `/qa` (the gstack skill) against the staging URL, then walk the main journey by hand in Safari, Chrome, Firefox and mobile Safari: `/` to `/signin` to `/welcome` to `/home` to `/emergency` (source: `docs/keyboard-walkthrough.md`). Record each bug as a GitHub issue with a P-level.
4. Fix bugs found (separate PRs).

**Verify.** 0 open P0 bugs; the browser list ticked in the issue.

**Rollback.** Nothing to undo. If a fix breaks things, Instant Rollback in the Vercel dashboard restores the previous deployment (source: `docs/deploy.md`).

---

## Gate checklists

Boxes are copied from the issues. Each needs evidence in the issue before it is ticked.

### CS #208: M1 gate, backend and model launch ready (deadline 29 Nov)

- [ ] Full prod end to end: sign-in, consent, upload, OCR, holding, FSS match, policy.md, chat, payment in test mode. Needs #195 and #196 done. The payment step: OWNER TO CONFIRM how test mode is switched on (not in this repository's runbooks).
- [ ] All tests and evals green: `npm run check` and `npm run eval:safety` on `main` (source: `AGENTS.md`), and real CI `verify` green.
- [ ] 0 unresolved CodeRabbit threads. **Conflict to decide:** your standing rule is that AI review bots never gate a merge and their comments are skipped (build lessons, 2026-11-25). OWNER TO CONFIRM whether to drop or keep this box.
- [ ] 0 high or critical security findings: CodeQL and `gitleaks git .` (source: `AI.md`). OWNER TO CONFIRM where code-scanning alerts are read.
- [ ] `docs/iterations/LATEST.md` and release notes updated (source: `AGENTS.md`: update it only when durable project state changes). Release notes location: OWNER TO CONFIRM.
- [ ] Tag the backend release. Command: OWNER TO CONFIRM (no tagging step in the runbooks).
- Also needed first: #206 (recovery proven) and #207 (alerts live).

### FE #87: M2 gate, website launch (deadline 5 Dec)

- [ ] Razorpay live switch, only if card O3 is done. The switch procedure is not in the frontend repository: OWNER TO CONFIRM. Payment wording shown to users is **FOR LEGAL REVIEW**.
- [ ] Production domains live: Vercel project settings (the production URL today is in `docs/deploy.md`). DNS steps: OWNER TO CONFIRM.
- [ ] Final end to end on production, after FE #85 has 0 open P0 bugs.
- [ ] Rollback plan ready: Vercel Instant Rollback (`docs/deploy.md`); backend rollback is the Fly steps in #206.
