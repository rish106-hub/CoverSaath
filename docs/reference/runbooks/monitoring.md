# Runbook: monitoring health check

Scope: an operator or scheduler running `scripts/ops/health-check.mjs` against a CoverSaath API and its PostgreSQL database. Synthetic data only. Issue: CS #207. It complements the Prometheus rules in [alerts.md](alerts.md); it needs no scraper and adds no HTTP route.

**Delivery is pending owner setup.** The script only checks and exits with a code. The scheduled workflow `.github/workflows/health-check.yml` now runs it every 15 minutes, but it skips with a notice until the owner adds the secret in "Alert delivery" below. Until then, nobody is alerted.

## Run it

```bash
DATABASE_URL=postgres://... ORCHESTRATION_PROJECT_BUDGET_USD=20 \
  node scripts/ops/health-check.mjs --base https://<api-host> \
  [--timeout 5000] [--max-queue 50] [--max-age 900] [--max-failed 5] [--spend-limit 0.8] [--budget-usd 20]
```

`DATABASE_URL` should be a read-capable role. The script only sends `SELECT` statements and reads counts and timestamps: no sealed (`enc1.`) column, no document text, no household field. It prints one JSON line and sets the exit code. Keep the connection string in the scheduler's secret store, never in a crontab line, a dashboard or a repository.

| Flag | Default | Meaning |
| --- | --- | --- |
| `--base` | required | API origin. The script calls `GET /api/v1/health`. |
| `--timeout` | 5000 ms | Health probe limit. Each database query has a fixed 10 s limit. |
| `--max-queue` | 50 | Breach when more than this many jobs are due in `job_queue`. |
| `--max-age` | 900 s | Breach when the oldest due job has waited longer. |
| `--max-failed` | 5 | Breach when more than this many jobs went `dead` in the last hour. |
| `--spend-limit` | 0.8 | Breach when today's model spend reaches this fraction of the budget. |
| `--budget-usd` | `ORCHESTRATION_PROJECT_BUDGET_USD` | Budget the fraction is measured against. |

The defaults are first guesses with no measured traffic behind them (no capacity numbers exist). Tune them after the first hosted week.

## Exit codes and JSON

Exit `0`: every check ran and no threshold was breached. Exit `1`: at least one breach. Exit `2`: a check could not run, so health is unknown (fail closed: treat it as an alert). Exit `2` wins over `1` when both occur, and the JSON still lists the breaches found.

```json
{"at":"...","status":"ok|breach|check_error","breaches":["QUEUE_DEPTH"],"errors":[{"check":"queue","code":"DATABASE_ERROR"}],"checks":{"health":{},"queue":{},"failedJobs":{},"modelSpend":{}}}
```

### Breach codes (exit 1)

| Code | Meaning | First steps |
| --- | --- | --- |
| `HEALTH_DOWN` | `/api/v1/health` did not answer 200 within `--timeout` (non-200, refused, timed out). The API is down or unreachable. | Check the Fly app and recent deploy (`fly-deploy.md`); roll back a bad release. A 403 means a Host or origin guard change, not an outage of the process. |
| `QUEUE_DEPTH` | More than `--max-queue` jobs are due: `queued` with `run_after` reached, or `running` with an expired lease. | Check that workers are running and not failing; look at `document_work_queue_depth` and logs. |
| `QUEUE_AGE` | The oldest due job has waited longer than `--max-age`. Workers are stuck or down even if the queue is short. | Same as above; a lease that expired with no reclaim means no worker is alive. |
| `FAILED_JOBS` | More than `--max-failed` jobs were dead-lettered (`status = 'dead'`) in the last hour. This is the error-rate proxy; `app_events` is not used because it holds no plain error counter without a sealed payload. | Find `last_error_code` values (codes only) and the matching `worker_event` log lines. A provider outage or a new document shape are common causes. |
| `PROVIDER_QUOTA` | A model provider answered HTTP 429 (quota or balance) at least once in the last hour; chat shows the can't-answer-right-now reply. | Check the provider balance and quota; `provider_calls.status = 'provider_http_429'` rows show when it started. Only chat calls write provider_calls rows, so structuring and OCR 429s are not counted; one 429 in the hour breaches, even if a retry recovered. |
| `MODEL_SPEND` | Reserved plus settled model spend created today (UTC) reached `--spend-limit` of the budget. | Check `model_calls_total` and `model_cost_micro_usd_total` (`alerts.md`). The budget is a hard stop at 100%. Raising it is a paid-service change: ask the owner first. |

### Check-error codes (exit 2)

| Code | Meaning |
| --- | --- |
| `DATABASE_ERROR` | A query failed (database down, bad credentials, missing table). The driver text is never printed. |
| `QUERY_TIMEOUT` | A query ran longer than 10 s. |
| `BUDGET_NOT_CONFIGURED` | Neither `--budget-usd` nor `ORCHESTRATION_PROJECT_BUDGET_USD` is set, so spend cannot be judged. |
| `DATABASE_NOT_CONFIGURED` | `DATABASE_URL` is missing or invalid. |
| `USAGE_INVALID` | A flag is unknown or has a bad value; stderr names the flag. |

## Tables and columns read

| Table | Columns | Source |
| --- | --- | --- |
| `job_queue` | `status`, `run_after`, `lease_expires_at`, `finished_at` | `034_job_queue.sql` |
| `model_budget_reservations` | `state`, `amount_micro_usd`, `actual_micro_usd`, `created_at` | `023_runtime_limits.sql` |

Health comes from `GET /api/v1/health` (`src/server/routes/v1-backend-routes.js`, a liveness answer with no database access). Database readiness is `GET /api/v1/ready`; this script does not call it because `ready` answers 503 for a missing scanner, which belongs to a separate alert.

## Alert delivery

Chosen route: a GitHub Actions scheduled run. No new paid service and no new dependency.

How an alert reaches the owner: the workflow `Health check` (`.github/workflows/health-check.yml`) runs the script every 15 minutes. Any exit code other than 0 (breach `1`, check could not run `2`) fails the job, and GitHub sends a notification for the failed scheduled run. Exit `2` fails too, so "unknown" is an alert, as required above.

Who gets the notification (verify in GitHub's docs, not proven here): GitHub sends scheduled-run failures to the user who last edited the cron line in the workflow file (or who last enabled the workflow), not to the repository owner as such. Whoever that is must keep Actions notifications on: GitHub Settings, Notifications, Actions, "Send notifications for failed workflows only" (e-mail and/or web). Check the cron-editing account after any later change to the file.

### Set up (owner)

1. **Read-only database role.** No SELECT-only role exists. `db-roles.md` defines only `knowvia_runtime` (read and write on application tables) and `knowvia_migrator`, and that cutover has not been applied to Supabase. OWNER TO CONFIRM: create a dedicated role limited to `SELECT` on `job_queue` and `model_budget_reservations` (the only tables read, see "Tables and columns read"), and no other privilege. Trap: every table has row level security on, so a new role with no policy sees **zero rows**. The script then reports 0 pending, 0 failed, 0 spend and exits 0, a false "healthy". The role needs a policy for those two tables (db-roles.md, "Adding a table later", describes the same effect), and the owner should confirm the numbers match a count run as the admin. Never put the `postgres` admin URL or the migrator URL into GitHub.
2. **Add the secret.** Repository, Settings, Secrets and variables, Actions, new repository secret `HEALTH_DATABASE_URL` = that role's pooler URL (same style as `DATABASE_URL` in `db-roles.md`). Type it into GitHub only; never into chat or a file. The workflow sets `DATABASE_SSL_CA_PATH` to `docker/supabase-ca.crt` in the checkout, as `fly.toml` does for the API.
3. **Add two repository variables** (not secrets; both new names, introduced by this workflow): `HEALTH_API_BASE` = the API origin (the script's `--base`; OWNER TO CONFIRM the public host, none is recorded in this repository) and `ORCHESTRATION_PROJECT_BUDGET_USD` = the same cap the API enforces. With the secret set and either variable missing, the run fails with an `::error::` on purpose: a half-configured check must not look healthy. With the secret empty, the run succeeds and prints a `::notice::` that it was skipped.
4. **Test that an alert arrives (CS #207 done-when).** Set `HEALTH_API_BASE` to an unreachable URL, run the workflow by hand (Actions, Health check, Run workflow), and expect a failed run (`HEALTH_DOWN`, exit 1) and a notification. Then put the real value back and run it again to see green.

### Limits to know

- Schedules run only from the default branch, so nothing fires until this workflow is merged to `main`.
- GitHub may delay or drop scheduled runs under load. The 15 minute interval is a target, not a guarantee. If the workflow itself stops, nobody is told: check the Actions tab now and then.
- GitHub disables scheduled workflows after 60 days with no repository activity. Re-enable it in the Actions tab.

### Pause or stop

Actions tab, Health check, "..." menu, Disable workflow. Enable it the same way. Removing the `HEALTH_DATABASE_URL` secret also stops the checks (runs skip with a notice).

## Other delivery options (not chosen)

The workflow above covers the owner's need. These stay as alternatives.

1. **Cron or a Fly scheduled machine**: run the command every 5 minutes; on a non-zero exit, send the JSON line to e-mail or chat. Needs a place for `DATABASE_URL` and a mail or webhook secret.
2. **Uptime service** (heartbeat or keyword monitor): call the script from a small runner and ping the service only on exit 0, so a silent runner also alerts.
3. **E-mail only**: a scheduler that mails the JSON line on exit 1 or 2.

Whichever is chosen: alert on exit `2` as well as `1`, and alert when the scheduler itself stops running.

## Tests

```bash
REQUIRE_POSTGRES=1 TEST_DATABASE_URL=postgres://... node --test tests/ops-health-check.test.mjs
```
