# T0 local backend runbook

Purpose: run a throwaway local CoverSaath (API on port 8797, database `knowvia_t0`) for the Knowvia T0 journey harness. Synthetic data only. Never use port 8787, database `coversaath_dev`, a non-loopback host or a live Razorpay key; `init-env.mjs` refuses all four.

Every command is copied from the file cited beside it. Run from the repository root. Secrets are never printed; `init-env.mjs` prints key names only.

## Step 1: start PostgreSQL (pgvector)

- Purpose: a local PostgreSQL 17 with the `vector` extension on loopback port 54329.
- Inputs: podman installed. Source: `docs/reference/runbooks/local-postgres.md`, "Option B: Podman".
- Actions:

```bash
podman machine init
podman machine start
```

```bash
podman run --name coversaath-postgres-test --rm -d \
  -e POSTGRES_USER=coversaath \
  -e POSTGRES_DB=postgres \
  -e POSTGRES_HOST_AUTH_METHOD=trust \
  -e 'POSTGRES_INITDB_ARGS=--encoding=UTF8 --locale=C' \
  -p 127.0.0.1:54329:5432 \
  docker.io/pgvector/pgvector:0.8.6-pg17@sha256:cf134a767f474095eeba57e0117be8e568e011a63f33fbf252f14c9b760f8e6f
```

- Outputs: a running container `coversaath-postgres-test`.
- Exit check: `podman exec coversaath-postgres-test pg_isready -U coversaath` answers "accepting connections".
- Failure: the machine init/start lines fail if the VM already exists (ignore); port 54329 in use means another PostgreSQL runs there (the local-postgres runbook says never run both options).

## Step 2: create the database

- Purpose: an empty `knowvia_t0` with collation `C` (every database here must use `C`, same runbook, "Check").
- Inputs: step 1 running.
- Actions (the C collation flags follow the runbook's `--locale=C` init setting; `template0` is needed to change collation):

```bash
podman exec coversaath-postgres-test createdb -U coversaath -T template0 --encoding=UTF8 --locale=C knowvia_t0
```

- Outputs: database `knowvia_t0`.
- Exit check: `podman exec coversaath-postgres-test psql -U coversaath -d postgres -Atc "select datname, datcollate from pg_database"` lists `knowvia_t0|C`.
- Failure: "already exists" means a previous run; use Step 10 (reset) first.

## Step 3: write the env file

- Purpose: build `.local/t0/backend.env` (git-ignored by `.local/` in `.gitignore`) with fresh tokens and encryption keys, test issuer, flags from the demo-journey block of `.env.example`, chat model and Razorpay test mode.
- Inputs: optional `--keys-from <path>`: a dotenv file holding provider keys (`SARVAM_`, `GEMINI_`, `LLM_`, `MODEL_`, `VOYAGE_`, `RAZORPAY_` names only; `RAZORPAY_KEY_ID` must start `rzp_test_`). Keep that file outside the repository.
- Actions:

```bash
node scripts/t0/init-env.mjs [--out .local/t0/backend.env] [--keys-from <path>]
```

- Outputs: the env file with mode 0600; stdout lists each key name with `set`, `generated`, `copied` or `empty`.
- Exit: 0 on success.
- Failure: exit 1 with `T0_ENV_REFUSED: <reason>` when the out file exists (delete it deliberately), the database is `coversaath_dev`, the port is 8787, the host is not loopback, or the Razorpay key is live. Keys left `empty` (for example `SARVAM_API_KEY`) leave that feature unavailable; rerun after removing the file.

## Step 4: migrate

- Purpose: apply the PostgreSQL migrations to `knowvia_t0` and validate the schema.
- Inputs: step 3 env file. Source: `scripts/database.mjs` header and `package.json` script `db:init`, which differs only by reading `.env.local`.
- Actions:

```bash
node --env-file=.local/t0/backend.env scripts/database.mjs
```

- Outputs: JSON with `applied` and the schema check.
- Exit: 0 when `valid` is true.
- Failure: `DATABASE_URL is required` (env file path wrong); `Database initialisation failed (<code>)` (database not reachable or missing: redo steps 1 and 2).

## Step 5: start clamd

- Purpose: `DOCUMENT_SCAN_MODE=clamd` is set; without clamd uploads stay pending and no holding is created.
- Inputs: ClamAV installed and configured per `docs/reference/runbooks/clamav.md`, "Local (Homebrew)" (`brew install clamav`, copy and edit the sample configs, then `freshclam`).
- Actions:

```bash
clamd --foreground
```

- Outputs: clamd listening on 127.0.0.1:3310.
- Exit check: the API logs no `document_scanner_unreachable` at startup.
- Failure: that log line means clamd is not answering `PING`.

## Step 6: start the API

- Purpose: serve the API on port 8797 with the T0 env. Source: `package.json` script `dev` (`node --env-file-if-exists=.env.local --watch src/server/server.js`), with the T0 env file in place of `.env.local`.
- Actions:

```bash
node --env-file=.local/t0/backend.env src/server/server.js
```

- Outputs: API on http://127.0.0.1:8797.
- Exit check: the server start log line, and a request to port 8797 answers.
- Failure: a config error on startup names the missing or invalid setting; fix it in the env file or rerun steps 3 and 4.

## Step 7: start the job worker

- Purpose: detect insurer, reference import, parse, collate and memorise. Without it holdings stay in their first status (`docs/reference/runbooks/demo-journey.md` section 1). Source: `package.json` script `worker`.
- Actions (separate terminal):

```bash
node --env-file=.local/t0/backend.env src/server/worker.js
```

- Exit check: log line `worker.started` with a non-empty `kinds` list.
- Failure: empty `kinds` means the flags are not exactly `true` in the env file.

## Step 8: start the FSS stand-in server

- Purpose: serve the insurer wording pack the journey needs. Source: header of `scripts/live-run/fss-v08-server.mjs`.
- Inputs: `FSS_V08_DIR` (pack directory), `FSS_LOCAL_API_KEY`, and `FSS_NOTICE_SECRET`. `init-env.mjs` generated both in the env file (`FSS_NOTICE_SECRET` is the same name on the backend and the stand-in, so one value serves both) and set `FSS_HANDOFF_ENABLED=true`; nothing is set by hand. Load them in the FSS terminal as shown in the failure note below. `FSS_NOTICE_URL` points to the T0 API. Pass the port as the last argument; it must match `REFERENCE_DATA_BASE_URL` in the env file (`http://127.0.0.1:3000` from `.env.example`).
- Actions:

```bash
FSS_V08_DIR=<dir with pack.json, pack-entries.json> FSS_LOCAL_API_KEY="$FSS_LOCAL_API_KEY" \
FSS_NOTICE_URL=http://127.0.0.1:8797/api/v1/fss/notices FSS_NOTICE_SECRET="$FSS_NOTICE_SECRET" \
node scripts/live-run/fss-v08-server.mjs 3000
```

- Exit check: the server logs its port; unset `FSS_V08_DIR` exits 2 with a message.
- Failure: none expected for the key: `init-env.mjs` generated one value and wrote it as both `REFERENCE_DATA_API_KEY` and `FSS_LOCAL_API_KEY` in the env file, so nothing is set by hand. `REFERENCE_DATA_ALLOWED_BASE_URLS=http://127.0.0.1:3000` is written too, because the handoff client refuses a base URL missing from that list. Read the key locally (for example `set -a; . .local/t0/backend.env; set +a` in the FSS terminal only) and never paste it into logs.

## Step 9: premise check

- Purpose: prove the stack works with one journey, no model calls and no smoke questions. Source: usage header of `scripts/live-run/journey-v08.mjs`.
- Inputs: the bootstrap token from the env file (read it locally; never paste it into logs) and the synthetic schedule `.local/live-run/pdfs/t0-parents-schedule.pdf`.
- Actions:

```bash
LIVE_RUN_BASE=http://127.0.0.1:8797 LIVE_RUN_BOOTSTRAP_TOKEN=… JOURNEY_STATE=.local/t0/j.json node scripts/live-run/journey-v08.mjs .local/live-run/pdfs/t0-parents-schedule.pdf --expect-uin SHAHLIP26048V032526 --no-model --no-smoke
```

- Outputs: statuses, timings and counts; state file `.local/t0/j.json`.
- Exit: 0 when the holding is ready for the expected UIN.
- Failure: exit 1 when no candidate matches the UIN; stuck statuses point to clamd (step 5), worker (step 7) or the FSS server (step 8).

## Step 10: stop and reset

- Purpose: leave no process or data behind. Stop only what you started.
- Actions: Ctrl-C the API, worker, clamd and FSS server terminals, then:

```bash
podman stop coversaath-postgres-test
```

- Outputs: the `--rm` container and its data are gone (no persistent volume, `local-postgres.md` Option B).
- Reset only the database and env: delete `.local/t0/backend.env` and `.local/t0/j.json`, then repeat from step 1 (or `podman exec coversaath-postgres-test dropdb -U coversaath knowvia_t0` while the container runs).
- Failure: none expected; if port 8797 stays busy, find the process you started and stop it by its pid.
