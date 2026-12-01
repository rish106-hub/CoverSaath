# Runbook: local PostgreSQL

Scope: a developer's machine. Synthetic data only. Decisions: [ADR 0004](../adr/0004-postgresql-runtime.md). The runtime still uses SQLite until Section 3 slice S3.2 lands (exec plan (deleted 2026-11-11)); today PostgreSQL serves the PostgreSQL tests.

The test suite only requires `TEST_DATABASE_URL`, plus the `vector` extension (pgvector) in that server. **Default: Option B (Podman)**, the same pinned `pgvector/pgvector:0.8.6-pg17` image CI uses. Do not run both options on port 54329.

> **Option A cannot load pgvector today (checked 2026-11-23).** Homebrew `pgvector` 0.8.7_1 ships builds for `postgresql@18` and `@19` only, not `@17`. On Option A the vector tests fail with `could not access file "$libdir/vector"`. Use Option A only if you build pgvector from source against `/opt/homebrew/opt/postgresql@17/bin/pg_config`.

## Option A: Homebrew PostgreSQL (no pgvector, see above)

Facts: PostgreSQL 17 from Homebrew (`postgresql@17`), one project-local cluster in `.local/postgres` (git-ignored), port 54329, loopback only, `C` locale. No background service is installed, nothing starts at login.

## Install (once)

```bash
brew install postgresql@17
```

The binaries are keg-only: use `/opt/homebrew/opt/postgresql@17/bin/…` (or add that directory to `PATH`).

## Create the cluster (once)

```bash
/opt/homebrew/opt/postgresql@17/bin/initdb -D .local/postgres -U coversaath --auth=trust --encoding=UTF8 --locale=C
```

`--auth=trust` is acceptable only because the server listens on loopback and a Unix socket, and holds synthetic data. Never reuse this cluster for real data.

## Start and stop

```bash
LC_ALL=C.UTF-8 /opt/homebrew/opt/postgresql@17/bin/pg_ctl -D .local/postgres -l .local/postgres.log -o "-p 54329 -k /tmp -c listen_addresses=localhost" start
```

```bash
/opt/homebrew/opt/postgresql@17/bin/pg_ctl -D .local/postgres stop -m fast
```

Without `LC_ALL`, macOS start-up fails with `FATAL: postmaster became multithreaded during startup` (logged in `.local/postgres.log`).

## Check

```bash
/opt/homebrew/opt/postgresql@17/bin/psql -h localhost -p 54329 -U coversaath -d postgres -Atc "select version()"
```

Every database must have collation `C` (ADR 0004 D4):

```bash
/opt/homebrew/opt/postgresql@17/bin/psql -h localhost -p 54329 -U coversaath -d postgres -Atc "select datname, datcollate from pg_database"
```

## Option B: Podman (default)

Podman is the supported container alternative to Docker. It still needs a Linux VM on macOS.

Create and start the VM once:

```bash
podman machine init
podman machine start
```

Start the same PostgreSQL 17 image and settings used by CI:

```bash
podman run --name coversaath-postgres-test --rm -d \
  -e POSTGRES_USER=coversaath \
  -e POSTGRES_DB=postgres \
  -e POSTGRES_HOST_AUTH_METHOD=trust \
  -e 'POSTGRES_INITDB_ARGS=--encoding=UTF8 --locale=C' \
  -p 127.0.0.1:54329:5432 \
  docker.io/pgvector/pgvector:0.8.6-pg17@sha256:cf134a767f474095eeba57e0117be8e568e011a63f33fbf252f14c9b760f8e6f
```

Check and stop it:

```bash
podman exec coversaath-postgres-test pg_isready -U coversaath
podman stop coversaath-postgres-test
```

The container uses trust authentication only on the forwarded loopback port and holds synthetic test data. The `--rm` container has no persistent volume.

## Run the PostgreSQL tests

Set `TEST_DATABASE_URL=postgres://coversaath@localhost:54329/postgres` in your shell (the URL has no password; still keep real credentials out of shell history). Then:

```bash
REQUIRE_POSTGRES=1 npm run check
```

Last verified on Option B, 2026-11-23: 3097 tests, 3048 pass, 0 fail, 16 skipped, exit 0.

Without `TEST_DATABASE_URL` the PostgreSQL tests are skipped with a visible reason. CI runs them against a pinned `pgvector/pgvector:0.8.6-pg17` service container with `REQUIRE_POSTGRES=1`, where a missing database is a failure.

Tests create one template database per migration set (`coversaath_tpl_…`) and one throwaway database per test, and drop the throwaway ones.

The migration loader reads only `src/backend/database/postgres/migrations/` and directories inside it. Runner tests write scratch migration sets under its gitignored `test-scratch/` subdirectory and remove them; the loader reads only top-level regular files, so a scratch set never joins the real one. Nothing outside the repository's migration directory can be loaded, and no optional directory has to exist.

## Reset

Stops the server and deletes every local PostgreSQL database. Synthetic data only.

```bash
/opt/homebrew/opt/postgresql@17/bin/pg_ctl -D .local/postgres stop -m fast
```

```bash
rm -rf .local/postgres .local/postgres.log
```

Then create the cluster and start it again (above).

## Not covered

Production, TLS, runtime and migration roles, backups and restore drills (S3.3), connection pooling limits under load (no workload numbers exist).

## pgvector (migration 053, ADR 0031)

Migration 053 runs `CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions`, so the test PostgreSQL needs the pgvector extension files. Homebrew: `brew install pgvector` (builds for the installed `postgresql@17`). Container: use an image that ships pgvector (the start command above and the CI service image both use `pgvector/pgvector:0.8.6-pg17`, pinned by digest), not the stock `postgres:17.11`. Supabase allows the extension on the `extensions` schema.
