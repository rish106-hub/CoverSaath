# Runbook: local load test results (issue #205)

Scope: one measured local run of the API, plus a Fly sizing recommendation **derived from local numbers, not from production**. Synthetic data only. Nothing here was run against Fly, Supabase or any shared host; the load script refuses any non-loopback base. No scale claim is made beyond the rows below.

**Read this first: the run was taken on a heavily contended machine.** Load average was 48 / 35 / 21 (1, 5, 15 minute) when the run started and 41 / 52 / 35 when it ended, on an 8-core machine, with browser, lighthouse, vitest and a VM (krunkit) running from other work. The server process averaged 2 to 9 percent CPU in every row, so the server was waiting for CPU time and for the database, not saturating a core. Treat every latency and rps number below as a pessimistic, noisy floor. The ordering between scenarios is informative; the absolute values and the 1 / 10 / 50 scaling are not. Re-run on an idle machine (command below) before using any number for a decision.

## Run conditions

| Item | Value |
| --- | --- |
| Date | 2026-11-25, run started 11:38:40 UTC |
| Machine | Apple M1 (8 cores), 8 GB RAM, macOS (Darwin 27.2.0), Node v26.13.1 |
| Server | `node src/server/server.js` (not `npm run dev`, to avoid `--watch` and `.env.local`), one process, `127.0.0.1:8787` |
| Database | PostgreSQL 17 with pgvector on `localhost:54330`, fresh database `load205`, `npm run db:init` applied 66 migrations. The server's pool is `max: 10` (`src/backend/database/postgres/pool.js`). The database server may run inside the krunkit VM; its CPU was not measured. |
| Server config | `MEMORY_ENABLED=true` (needed by the chat routes), `RATE_LIMIT_BACKEND` left at the code default (database), `API_RATE_LIMIT_PER_MINUTE=100000` and `MAX_ACTIVE_SESSIONS=100000` (defaults are 600 and 100), throwaway bootstrap and encryption keys generated in the shell. Document scanning disabled. |
| Providers | `SARVAM_OCR_ENABLED`, `POLICY_EVIDENCE_ENABLED`, `POLICY_STRUCTURING_ENABLED`, `CHAT_DIGEST_ENABLED`, `CHAT_ROUTER_ENABLED` all unset. The chat answer was `answer_source: deterministic`, `retrieval_mode: facts_only`. The server log of the run holds only `http_request`, `audit_event`, `server_listening` and `document_scanning_disabled` events: no provider call. |
| Load generator | `scripts/load/load-test.mjs`, same machine, closed loop, 30 s per row, 20 warm-up requests per scenario, one household with one owner session. Chat uses one thread per virtual user. |

## Scenarios

| Scenario | Request | What it exercises |
| --- | --- | --- |
| health | `GET /api/v1/health` | HTTP stack only; skips the shared (database) rate limit |
| household_read | `GET /api/v1/households/{id}` with a bearer session | session lookup, ownership check, database reads, shared rate limit write |
| chat | `POST /api/v1/chat/threads/{id}/turns` ("What is my waiting period?") | deterministic answer, SSE stream, turn and trace writes. The household has no policy facts, so the answer is the fixed "not confirmed yet" path; a household with facts and clauses does more work and was not measured. |

## Results

Error rate counts transport errors, non-2xx answers and SSE `error` events. Every row had 0 errors and only `200` statuses (no `429`, no `503`).

| Scenario | Concurrency | Requests | rps | Error % | p50 ms | p95 ms | p99 ms | Server CPU avg / peak % | Server peak RSS MB |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| health | 1 | 4676 | 155.84 | 0 | 1.23 | 26.33 | 112.5 | 9.44 / 22.9 | 64.58 |
| health | 10 | 2559 | 85.18 | 0 | 33.33 | 452.23 | 1302.64 | 4.53 / 13.8 | 37.95 |
| health | 50 | 5259 | 173.48 | 0 | 233.13 | 785.98 | 1199.49 | 9.2 / 22.7 | 61.09 |
| household_read | 1 | 74 | 2.43 | 0 | 284.3 | 1070.4 | 1594.28 | 1.56 / 3.5 | 33.98 |
| household_read | 10 | 144 | 4.7 | 0 | 1814.8 | 4744.49 | 6066.94 | 2.47 / 5.9 | 36.38 |
| household_read | 50 | 259 | 8.08 | 0 | 5017.04 | 9419.61 | 11135.07 | 3.78 / 24 | 62.86 |
| chat | 1 | 145 | 4.82 | 0 | 164.38 | 448.17 | 1188.59 | 5.7 / 15.6 | 61.84 |
| chat | 10 | 185 | 6.06 | 0 | 1588.16 | 2963.17 | 3341.89 | 6.26 / 10.2 | 49.03 |
| chat | 50 | 260 | 8.04 | 0 | 6042.55 | 8366.62 | 8607.58 | 8.28 / 25.4 | 65.98 |

## Bottleneck notes

- **Rate limit caps real traffic far below these numbers.** The limiter key is the client address (`clientRateKey` in `src/shared/http/security.js`), 600 requests per minute by default (`API_RATE_LIMIT_PER_MINUTE`), shared through PostgreSQL, and it fails closed (503) if the database errors. The BFF calls this API server-side, so unless `TRUST_FLY_CLIENT_IP` yields distinct end-user addresses, all users behind one BFF share one key, about 10 requests per second for everything except `/health`. This run raised the limit to 100000 so that 429s did not hide the server's own limits. It was not measured at the default, so no number is claimed for the capped case.
- **The shared rate limit is a database write on every non-health request.** `health` skips it and was the only scenario that went above 150 rps. `household_read` and `chat` reached 4.7 to 8 rps at concurrency 10 and 50, and their server CPU stayed under 10 percent average. That points at database round trips (the limiter write, session lookup and reads) rather than application CPU, but the database side was not instrumented, and the host contention above is a competing explanation. Not proven.
- **Pool size 10.** Latency for `household_read` and `chat` rose from concurrency 1 to 10 to 50 (for example household_read p50 284 ms, 1815 ms, 5017 ms) and rps barely moved: requests queue. That fits a 10-connection pool or a database-side limit, but with the host contended the knee cannot be placed at a specific concurrency.
- **Memory.** Server RSS peaked at 66 MB. That says nothing about production: local scanning was disabled, and production runs clamd, which needs roughly 1.2 GB (see `fly.toml`).
- **Not measured:** uploads, scan, OCR, structuring, the worker, a household with real facts and clauses, cross-region latency (database in Sydney, machines in Singapore, so every query crosses regions per `fly.toml`), clamd memory, database CPU.

## Fly sizing recommendation (derived from local numbers, not prod)

The local data is too contended to pick between `shared-cpu-1x` and `shared-cpu-2x` on its own. What the evidence supports:

- **Keep `shared-cpu-2x` with 3 GB for now.** Do not go smaller. The memory size is set by clamd, which this run did not exercise, and the server used well under one core on every row, so there is no local evidence that 2x CPU is the limit and none that 1x is enough. Downsizing needs a measurement on a staging machine with clamd running.
- **Keep 2 machines minimum** (`min_machines_running = 2`, already in `fly.toml`). The rate limit, budget and evidence claim are shared through PostgreSQL, so a second machine adds capacity without changing limits. Autoscaling is not configured and this run gives no basis for thresholds.
- **Autoscale thresholds: reuse the existing proxy limits, `soft_limit = 40` and `hard_limit = 80` concurrent requests per machine.** The measured rows show queueing already at concurrency 10 for database-backed routes on this host, so 40 concurrent requests on one machine is likely already beyond the comfortable range for `household_read` and `chat` if the production database is as slow per round trip as the local one was under load. Treat that as a hypothesis to test, not a result.
- **Check first:** the database is the likelier first limit (pool of 10 per machine, one limiter write per request, cross-region round trips). Raise the pool or the per-request round trips before adding machines. A pool of 10 on each of 2 machines is 20 connections against Supabase.
- **Next measurement:** run the commands below on an idle machine, then repeat against a staging Fly app and staging database (owner approval needed) before turning any number here into a capacity claim.

## Reproduce

```bash
# 1. Local PostgreSQL with pgvector on 54330 (docs/runbooks/local-postgres.md). Create a fresh database, for example load205.
# 2. Start the server with throwaway local secrets generated in the shell (do not use .env files):
export DATABASE_URL=postgres://coversaath@localhost:54330/load205
export KNOWVIA_BOOTSTRAP_TOKEN=$(openssl rand -hex 24)
export DOCUMENT_ENCRYPTION_KEY_BASE64=$(openssl rand -base64 32) DATA_ENCRYPTION_KEY_BASE64=$(openssl rand -base64 32)
export HOST=127.0.0.1 PORT=8787 MEMORY_ENABLED=true API_RATE_LIMIT_PER_MINUTE=100000 MAX_ACTIVE_SESSIONS=100000
node scripts/database.mjs && node src/server/server.js &
# 3. Run the load test (the token stays in the environment, never in a flag):
LOAD_BOOTSTRAP_TOKEN=$KNOWVIA_BOOTSTRAP_TOKEN node scripts/load/load-test.mjs --concurrency 1,10,50 --duration 30 --server-pid <server pid>
```

Add `--json` for machine-readable output. Check `uptime` before and after and record it next to the numbers.
