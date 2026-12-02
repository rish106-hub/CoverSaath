# Handoff 2026-12-01 -> next session (S6 real-PDF run, then 5 Dec work)

One file for the next agent. Read this, then `AGENTS.md`, `docs/STATE.md`, `docs/PLAN.md`. Board tracker: issue #372. Run issue: #313.

## 0. Hard rules (owner, binding)

- The owner's real policy PDF is never read into chat, copied into the repo, tests, fixtures or a local DB. The final E2E runs only on production, uploaded by the owner through the app.
- Never read or print `.env*`, `.local/`, secrets or production rows. Production checks are aggregate counts only.
- Gemini budget: $3 hard cap, about $0.25 used since the refill. Probe first, cap $0.25 per paid run, no paid run without pinned evals and a stub-proven response shape.
- No local dev/app/FSS server, no e2e. `node --test` and stubs only. Rerun only failed tests plus files that pin the change.
- Deletions go through a PR. No worktrees in the main folder. Builders never `git stash`.
- Landing page is frozen.
- Self-merge on green CI `verify` only. Opus review for consent, AI, money or migration changes.
- Reports show before -> now. Caveman style for talk, normal English in code and PRs.
- PR bodies need 7 headings: What changed, Change set, Files affected, Logic behind the change, Approaches considered, Tests, Feedback.

## 1. Production state (end of 2026-12-01)

| Item | Value |
|---|---|
| Backend on AWS (`ssh coversaath-syd`) | `80e84bd` (#371 merged), smoke 4/4 pass |
| Frontend | `4eb241f` on AWS and Vercel |
| Migrations | latest 082 (080-082 applied on prod 2026-12-02) |
| Chat model | `gemini-3.6-flash` (GEMINI_MODEL, LLM_MODEL, GEMINI_CLASSIFY_MODEL in `/etc/coversaath/secrets.env`; backup `secrets.env.before-model-3.6-20261201`). 2.5-flash = 404; 3.8 slow (timeouts) and rejects `minimal` |
| Flags on | CHAT_ENABLED, CHAT_MODEL_ENABLED, CHAT_ROUTER_ENABLED, DOCUMENT_READBACK_ENABLED, HOLDINGS_ENABLED, MEMORY_ENABLED, POLICY_FACTS_ENABLED, SARVAM_OCR_ENABLED, PAYMENTS_ENABLED, REFERENCE_DATA_ENABLED; CHAT_DAILY_BUDGET_USD=1.15 |
| Flags off | POLICY_EVIDENCE, POLICY_STRUCTURING, POLICY_DIGEST, POLICY_DOC_PROSE, CHAT_DIGEST, CHAT_MEMORY_FIRST, CHAT_QUESTION_BANK, CHAT_STAGE_EVENTS, DOCUMENT_VIEW (no FE consumer), SETUP_OTHER_CONDITIONS |
| FSS handoffs | 18/18 matched |
| Restore drill | passed, 8 s |
| CI | 4 test shards + static + verify, 21 min -> 6 min |

## 2. Done 2026-12-01

| Item | Before | Now |
|---|---|---|
| Chat accuracy, same 15 V08 items | M3c 4 correct; M4 2 correct, 7 timeouts | M5 7 correct, 0 timeouts, p50 3.8 s, p95 7.4 s, $0.041 |
| Insurer contact in chat (#362 -> PR #364, FE #145) | number shown nowhere | guarded `show_contact` action with fixed labels, deployed |
| Chat declines (#360 -> PR #365) | round 1 declined 23 real policy questions | whole-question shapes + `POLICY_CUE_WIDE` exemption, deployed |
| Setup grant scope (PR #363) | - | deployed |
| CI sharding (PR #366) | 21 min | 6 min |
| Repo cleanup (PR #370) | 126 stale docs, AI.md separate | merged; frozen reference in `docs/reference/`, AGENTS.md + STATE.md + PLAN.md |
| Cover profile route T4 (PR #371) | - | `GET /api/v1/households/{id}/cover-profile` live; tests 187 -> 200, 0 fail |
| Board | 13 cards in Today/In progress/Blocked | 2 in Today (#313, #372); the rest closed on owner request, remaining work in #372 |
| Status post | - | #353 comment 2026-12-01 |

## 3. Next: S6 real-PDF run (#313), exact plan

Before snapshot (taken 2026-12-01T11:39, prod aggregate counts):

| Table | Count |
|---|---|
| document_uploads | 43 |
| policy_holdings | 19 |
| holding_members | 33 |
| member_declarations | 0 |
| fss_handoffs | 18 |
| ocr_jobs | 22 |
| chat_turns | 3924 |

Counts may move before the run (real users). Take a fresh before snapshot right before the owner uploads.

Steps:
1. Check prod is healthy: `ssh coversaath-syd 'sudo /opt/coversaath/smoke.sh'` -> "Smoke test passed".
2. Fresh before snapshot (aggregate only):
   ```sh
   ssh coversaath-syd 'U=$(sudo docker exec coversaath-db printenv POSTGRES_USER); sudo docker exec coversaath-db psql -U "$U" -d coversaath_aws -Atc "select '"'"'uploads'"'"',count(*) from document_uploads union all select '"'"'holdings'"'"',count(*) from policy_holdings union all select '"'"'holding_members'"'"',count(*) from holding_members union all select '"'"'member_declarations'"'"',count(*) from member_declarations union all select '"'"'fss_handoffs'"'"',count(*) from fss_handoffs union all select '"'"'ocr_jobs'"'"',count(*) from ocr_jobs union all select '"'"'chat_turns'"'"',count(*) from chat_turns"'
   ```
   Also note the time (UTC) as T0.
3. Owner does, in https://13-236-62-19.sslip.io: sign in, consent, upload the policy PDF, walk setup, then asks these 10 questions: sum insured; who is covered; room rent limit; pre-existing disease waiting period; maternity; co-payment; renewal date; cataract; claims helpline; cancer cover.
4. After snapshot: same query as step 2. Plus, since T0, aggregate only:
   - `select status, count(*) from ocr_jobs where created_at >= '<T0>' group by 1`
   - `select state, count(*) from fss_handoffs where created_at >= '<T0>' group by 1`
   - `select purpose, model, status, count(*), sum(cost_paise) from provider_calls where created_at >= '<T0>' group by 1,2,3`
   - `select matched_by, count(*) from holding_fss_links group by 1`
   Check the column exists before using it (`\d <table>`); `created_at` is text in `provider_calls`.
5. The owner judges each of the 10 answers right/wrong in the app (the agent never sees the policy). Record a 10-row table: question, owner verdict, answer source if visible (deterministic/model), latency feel.
6. Report before -> now table plus the 10-row verdict table on #313. Close #313 if 10/10 or file each wrong answer as a checklist item in #372.

Pass: upload reaches a ready holding, OCR job ok, FSS handoff matched, no provider 4xx/timeouts, every answer shown with a citation or a clear fixed reply, no false decline. Fail: any of those -> file the item with the aggregate evidence, no fix without reproducing on synthetic data first.

## 4. Left for 5 Dec (tracker #372)

Code:
1. #313 S6 run (above).
2. #338 chat accuracy: false declines q046, q100, gr002, x014; wrong answers q089, q135, g17, n137. Measure on current main first (eval harness below), reproduce, then fix.
3. FE consumer for the cover profile route (#371); remaining T-tasks from #353.
4. #369 FE mocks drift: 11 breaks-render, 16 cosmetic (audit was in a scratch file; redo with a fresh grep of `tests/fixtures/fe-contract/` vs FE mocks).
5. #196 prod verify FSS UIN pack -> policy.md -> chat answers; FE#130 flat redesign Phase 1; #192 daily gate.

Owner-only (blocked): coversaath-private-archive#11 Razorpay live mode; CoverSaath-Frontend#83 checkout UI; #291 Payments P9; CoverSaath-Frontend#85 QA pass; #208 M1 gate; CoverSaath-Frontend#87 M2 gate.

Optional owner calls: push local tag `pre-cleanup-2026-12` (points at `47cfdfa`).

## 5. How-to (copy, do not retype from memory)

- Backend deploy: `ssh coversaath-syd 'sudo systemctl start db-backup.service'`, then `git archive --format=tar.gz origin/main | ssh coversaath-syd 'sudo mkdir -p /opt/coversaath/src && sudo tar -xzf - -C /opt/coversaath/src'`, then `ssh coversaath-syd 'cd /opt/coversaath/src && sudo docker build -q -t coversaath-api . && sudo /opt/coversaath/start.sh; sleep 8; sudo /opt/coversaath/smoke.sh'`. Wait for main CI green first.
- FE deploy (from a scratch clone of CoverSaath-Frontend): `git archive origin/main | ssh coversaath-syd 'sudo rm -rf /opt/coversaath/web && sudo mkdir -p /opt/coversaath/web && sudo tar -xzf - -C /opt/coversaath/web'`, then on host `sudo docker build -f frontend.Dockerfile -t coversaath-web web && sudo /opt/coversaath/frontend.sh`. Vercel auto-deploys FE main.
- Paid eval (15 items, ~$0.04): on the host, `sudo docker run --rm --network host --entrypoint node -v "$HOME/v08:/app/scripts/live-run" -w /app -e LIVE_RUN_BASE=http://127.0.0.1:8080 -e JOURNEY_STATE=/app/scripts/live-run/state.json coversaath-api scripts/live-run/eval-v08.mjs --arm model --split scripts/live-run/split-v2.json --ids q043,q046,q057,q088,q089,q095,q100,q128,q135,q140,g17,n050,n137,gr002,x014 --out scripts/live-run/<name>.jsonl`, then `sudo chown ec2-user ~/v08/<name>.jsonl`. Check the script's usage header first. One provider probe before.
- Prod secrets/env edits: the auto-mode classifier blocks them; give the owner a `!` command to run.
- CI note: `dependency-review` always fails with GitHub "Forbidden" (repo setting); not a gate.

## 6. Observations

- Model choice drove accuracy more than code: same code, 3.8 -> 3.6 took 2 -> 7 correct and removed all timeouts. Check `provider_calls.model` and latency before blaming code.
- Remaining errors split: 4 false declines (router/decline shapes too wide or policy cue missing) and 4 wrong answers (retrieval or facts). One schema reject left.
- Decline patterns need whole-question shapes plus must-not-decline rows reusing every trigger word.
- "Same result, fewer queries" refactors hid a cache bug; only an exact query-count assert caught it.
- The owner merges fast, sometimes before `verify` ends; always confirm main CI green before deploying.
- `docs/STATE.md` lagged prod (it said 3.8); this file and STATE.md were corrected on 2026-12-01.

## 7. Mistakes made (and the fix/lesson)

| # | Mistake | Effect | Fix / lesson |
|---|---|---|---|
| 1 | Builders stopped on stale pins and fixtures (I358 fixtures, I360 pins, T4 intake test:99, T4 tripwire) | lost rounds | contracts must list every test that pins the touched behaviour |
| 2 | #362 batch lookup eval allowed `<= 1` queries | cache bug shipped to review, null holding | pin exact counts (`== 1`) and two distinct items |
| 3 | #360 round 1 decline regexes too broad | 23 real policy questions declined | whole-question anchored shapes + must-not-decline corpus |
| 4 | FE grievance rows showed "Call your insurer" label; mailto not encoded | wrong label | fixed labels FE-side, `encodeURIComponent`, unique keys |
| 5 | Blamed code for M4 regression before checking model latency | time lost | latency probe showed 3.8 slow; switched to 3.6 |
| 6 | Tried to edit prod env myself | auto-mode denied | give owner a `!` command |
| 7 | Restore drill first run used a non-root glob on a 700 dir | drill failed once | run as `sudo sh -c` |
| 8 | T4 builder ran `git stash` / popped an unrelated stash | README.md left unmerged, commits blocked | owner-approved restore; builders never stash |
| 9 | Cleanup PR first deleted runbooks cited by migration 030 and the health-check workflow | review FIX-FIRST | restored under `docs/reference/`; grep citations before deleting |
| 10 | Waited on #365 CI when owner wanted deploy | owner said STOP | follow owner's explicit order; still check main CI before deploy |
| 11 | Dispatch prompts with wrong header format | dispatch-guard rejected | headers `TASK:`, `EVALS:`, `BRANCH:`, `FILES:` as plain lines |
| 12 | Board cleanup: closed numbers 11, 83, 85, 87, 130 against the backend repo, but those cards live in the FE / archive repos | stray comments on 5 old merged backend PRs | comments deleted, right issues closed; always read `content.repository` from the board item before acting |
