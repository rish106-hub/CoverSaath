# Runbook: monitoring health check

Scope: an operator or scheduler running `scripts/ops/health-check.mjs` against a CoverSaath API and its PostgreSQL database. Synthetic data only. Issue: CS #207. It complements the Prometheus rules in [alerts.md](alerts.md); it needs no scraper and adds no HTTP route.

**Delivery is pending owner setup.** The script only checks and exits with a code. Nothing runs it on a schedule and nothing sends a message today. Until the owner wires a scheduler (see "Delivery options"), nobody is alerted.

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

## Delivery options (pending owner)

Pick one and set it up; none is configured today.

1. **Cron or a Fly scheduled machine**: run the command every 5 minutes; on a non-zero exit, send the JSON line to e-mail or chat. Needs a place for `DATABASE_URL` and a mail or webhook secret.
2. **Uptime service** (heartbeat or keyword monitor): call the script from a small runner and ping the service only on exit 0, so a silent runner also alerts.
3. **E-mail only**: a scheduler that mails the JSON line on exit 1 or 2.

Whichever is chosen: alert on exit `2` as well as `1`, and alert when the scheduler itself stops running.

## Tests

```bash
REQUIRE_POSTGRES=1 TEST_DATABASE_URL=postgres://... node --test tests/ops-health-check.test.mjs
```
