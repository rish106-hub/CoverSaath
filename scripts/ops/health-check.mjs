// Read-only health check for the owner's monitoring (CS #207, docs/STATE.md).
// Why it exists: the owner must hear about an outage, an error spike, a stuck job queue or model overspend before users do.
// Why a script and not a route: a new HTTP route would add an auth surface; this runs from cron or an uptime service and only
// issues SELECT statements. It reads counts and timestamps only: no enc1 column, no document text, no household field.
//
// Usage:
//   DATABASE_URL=postgres://... node scripts/ops/health-check.mjs --base https://api.example.test \
//     [--timeout 5000] [--max-queue 50] [--max-age 900] [--max-failed 5] [--spend-limit 0.8] [--budget-usd 20]
// --budget-usd defaults to ORCHESTRATION_PROJECT_BUDGET_USD (the same cap the API enforces). Prints one JSON line.
// Exit 0 = ok, 1 = at least one threshold breached (coded reasons), 2 = a check could not run (fail closed: unknown is not healthy).
import { pathToFileURL } from 'node:url';
import { createPostgresPool, postgresPoolOptionsFromEnv } from '../../src/backend/database/postgres/index.js';
import { createDatabase } from '../../src/backend/database/postgres/db.js';

export const DEFAULTS = Object.freeze({
  timeoutMs: 5000, // health probe
  databaseTimeoutMs: 10_000, // each database query; fixed, so a short --timeout cannot turn a slow query into a false breach
  maxQueue: 50, // due jobs waiting in job_queue
  maxAgeSeconds: 900, // oldest due job waiting longer than 15 minutes means workers are stuck or down
  maxFailed: 5, // dead-lettered jobs in the last hour, the error-rate proxy
  spendLimit: 0.8, // fraction of the budget; matches the CoverSaathModelBudgetHigh alert in alerts.md
});

// Every statement this script may send. tests/ops-health-check.test.mjs asserts each one is a SELECT and names no sealed column.
export const QUERIES = Object.freeze({
  // Due work: queued and past run_after, or running with an expired lease (worker crashed, nobody reclaimed it yet).
  queue: `SELECT COUNT(*) AS pending_count,
            MIN(CASE WHEN status = 'queued' THEN run_after ELSE lease_expires_at END) AS oldest_due_at
          FROM job_queue
          WHERE (status = 'queued' AND run_after <= CAST(? AS timestamptz))
             OR (status = 'running' AND lease_expires_at < CAST(? AS timestamptz))`,
  failed: `SELECT COUNT(*) AS failed_count FROM job_queue WHERE status = 'dead' AND finished_at >= CAST(? AS timestamptz)`,
  // Reserved reservations count at their reserved amount (money that may still be spent); settled ones at actual cost.
  spend: `SELECT CAST(COALESCE(SUM(CASE WHEN state = 'settled' THEN actual_micro_usd ELSE amount_micro_usd END), 0) AS bigint) AS spent_micro_usd
          FROM model_budget_reservations
          WHERE state IN ('reserved', 'settled') AND created_at >= CAST(? AS timestamptz)`,
  // Structuring jobs our own run budget stopped (#742). finished_at is ISO text (migration 010), so it is compared with an ISO string.
  structuringBudget: `SELECT COUNT(*) AS refused_count FROM policy_structuring_jobs WHERE error_code = 'STRUCTURING_BUDGET_REFUSED' AND finished_at >= ?`,
  // Provider 429s (#701): a dead model balance or quota. created_at is ISO text (migration 056).
  providerQuota: `SELECT COUNT(*) AS quota_count FROM provider_calls WHERE status = 'provider_http_429' AND created_at >= ?`,
});

class UsageError extends Error {}

const FLAGS = { '--base': 'base', '--timeout': 'timeoutMs', '--max-queue': 'maxQueue', '--max-age': 'maxAgeSeconds', '--max-failed': 'maxFailed', '--spend-limit': 'spendLimit', '--budget-usd': 'budgetUsd' };

export function parseOptions(argv, env = {}) {
  const options = { ...DEFAULTS, base: null, budgetUsd: null };
  for (let index = 0; index < argv.length; index += 2) {
    const key = FLAGS[argv[index]];
    const raw = argv[index + 1];
    if (!key || raw === undefined) throw new UsageError(`Unknown or incomplete option ${argv[index]}.`);
    if (key === 'base') {
      let url;
      try { url = new URL(raw); } catch { throw new UsageError('--base must be an http(s) URL.'); }
      if (!['http:', 'https:'].includes(url.protocol)) throw new UsageError('--base must be an http(s) URL.');
      options.base = url;
    } else {
      const value = Number(raw);
      // A zero threshold is valid for counts and ages ("alert on any"); timeout, spend limit and budget must be positive.
      const zeroAllowed = ['maxQueue', 'maxAgeSeconds', 'maxFailed'].includes(key);
      if (!Number.isFinite(value) || value < 0 || (value === 0 && !zeroAllowed)) throw new UsageError(`${argv[index]} must be a ${zeroAllowed ? 'non-negative' : 'positive'} number.`);
      options[key] = value;
    }
  }
  if (!options.base) throw new UsageError('--base is required.');
  if (options.spendLimit > 1) throw new UsageError('--spend-limit is a fraction between 0 and 1.');
  if (options.budgetUsd === null && env.ORCHESTRATION_PROJECT_BUDGET_USD) {
    const fromEnv = Number(env.ORCHESTRATION_PROJECT_BUDGET_USD);
    if (Number.isFinite(fromEnv) && fromEnv > 0) options.budgetUsd = fromEnv;
  }
  return options;
}

function withTimeout(promise, ms, code) {
  let timer;
  const limit = new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error(code), { code })), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

async function checkHealth({ options, fetchImpl }) {
  const url = new URL('/api/v1/health', options.base);
  const started = Date.now();
  // A ref'd timer (not AbortSignal.timeout, whose timer is unref'd) so a hung probe cannot let the process exit silently.
  const controller = new AbortController();
  // Bounded to 1 s..2 min so a mistyped --timeout cannot hang the probe for hours (CodeQL js/resource-exhaustion).
  const timeoutMs = Math.min(Math.max(Number(options.timeoutMs) || 5000, 1000), 120_000);
  const timer = setTimeout(() => controller.abort(Object.assign(new Error('health probe timeout'), { name: 'TimeoutError' })), timeoutMs);
  try {
    const response = await fetchImpl(url, { signal: controller.signal, redirect: 'error' });
    const elapsedMs = Date.now() - started;
    if (response.status !== 200) return { breach: 'HEALTH_DOWN', detail: { status: response.status, elapsedMs } };
    return { detail: { status: 200, elapsedMs } };
  } catch (error) {
    return { breach: 'HEALTH_DOWN', detail: { status: null, reason: error?.name === 'TimeoutError' ? 'timeout' : 'unreachable' } };
  } finally {
    clearTimeout(timer);
  }
}

async function checkQueue({ database, options, now }) {
  const at = now.toISOString();
  const row = await withTimeout(database.one(QUERIES.queue, [at, at]), options.databaseTimeoutMs, 'QUERY_TIMEOUT');
  const pending = Number(row.pending_count);
  const ageSeconds = row.oldest_due_at ? Math.max(0, Math.floor((now.getTime() - new Date(row.oldest_due_at).getTime()) / 1000)) : 0;
  const breaches = [];
  if (pending > options.maxQueue) breaches.push('QUEUE_DEPTH');
  if (ageSeconds > options.maxAgeSeconds) breaches.push('QUEUE_AGE');
  return { breaches, detail: { pending, oldestAgeSeconds: ageSeconds } };
}

async function checkFailed({ database, options, now }) {
  const since = new Date(now.getTime() - 3600_000).toISOString();
  const row = await withTimeout(database.one(QUERIES.failed, [since]), options.databaseTimeoutMs, 'QUERY_TIMEOUT');
  const failed = Number(row.failed_count);
  return { breaches: failed > options.maxFailed ? ['FAILED_JOBS'] : [], detail: { failedLastHour: failed } };
}

async function checkSpend({ database, options, now }) {
  if (!options.budgetUsd) throw Object.assign(new Error('budget missing'), { code: 'BUDGET_NOT_CONFIGURED' });
  const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())).toISOString();
  const row = await withTimeout(database.one(QUERIES.spend, [dayStart]), options.databaseTimeoutMs, 'QUERY_TIMEOUT');
  const spentUsd = Number(row.spent_micro_usd) / 1e6;
  const fraction = spentUsd / options.budgetUsd;
  return { breaches: fraction >= options.spendLimit ? ['MODEL_SPEND'] : [], detail: { spentUsd: Number(spentUsd.toFixed(6)), budgetUsd: options.budgetUsd, fraction: Number(fraction.toFixed(4)) } };
}

async function checkStructuringBudget({ database, options, now }) {
  const since = new Date(now.getTime() - 3600_000).toISOString();
  const row = await withTimeout(database.one(QUERIES.structuringBudget, [since]), options.databaseTimeoutMs, 'QUERY_TIMEOUT');
  const budgetStopped = Number(row.refused_count);
  return { breaches: budgetStopped > 0 ? ['STRUCTURING_BUDGET_STOP'] : [], detail: { budgetStoppedLastHour: budgetStopped } };
}

async function checkProviderQuota({ database, options, now }) {
  const since = new Date(now.getTime() - 3600_000).toISOString();
  const row = await withTimeout(database.one(QUERIES.providerQuota, [since]), options.databaseTimeoutMs, 'QUERY_TIMEOUT');
  const quotaHits = Number(row.quota_count);
  return { breaches: quotaHits > 0 ? ['PROVIDER_QUOTA'] : [], detail: { quotaLastHour: quotaHits } };
}

/**
 * Runs every check and returns { exitCode, report }. `database` needs `one(sql, params)`; `fetchImpl` is fetch-compatible.
 * Each check is isolated so one failure still reports the others; any check that cannot run makes the exit code 2.
 */
export async function runHealthCheck({ options, database, fetchImpl = fetch, clock = () => new Date() }) {
  const now = clock();
  const report = { at: now.toISOString(), status: 'ok', breaches: [], errors: [], checks: {} };
  const context = { database, options, now, fetchImpl };
  const health = await checkHealth(context);
  report.checks.health = health.detail;
  if (health.breach) report.breaches.push(health.breach);
  for (const [name, run] of [['queue', checkQueue], ['failedJobs', checkFailed], ['modelSpend', checkSpend], ['structuringBudget', checkStructuringBudget], ['providerQuota', checkProviderQuota]]) {
    try {
      const result = await run(context);
      report.checks[name] = result.detail;
      report.breaches.push(...result.breaches);
    } catch (error) {
      // Only a closed set of codes is reported: a driver message can echo the connection string.
      const code = error?.code === 'BUDGET_NOT_CONFIGURED' || error?.code === 'QUERY_TIMEOUT' ? error.code : 'DATABASE_ERROR';
      report.errors.push({ check: name, code });
    }
  }
  report.status = report.errors.length ? 'check_error' : report.breaches.length ? 'breach' : 'ok';
  return { exitCode: report.errors.length ? 2 : report.breaches.length ? 1 : 0, report };
}

async function main() {
  let pool;
  try {
    const options = parseOptions(process.argv.slice(2), process.env);
    let database;
    try {
      pool = createPostgresPool(postgresPoolOptionsFromEnv(process.env));
      database = createDatabase(pool);
    } catch {
      process.stdout.write(`${JSON.stringify({ status: 'check_error', breaches: [], errors: [{ check: 'database', code: 'DATABASE_NOT_CONFIGURED' }] })}\n`);
      return 2;
    }
    const { exitCode, report } = await runHealthCheck({ options, database });
    process.stdout.write(`${JSON.stringify(report)}\n`);
    return exitCode;
  } catch (error) {
    const code = error instanceof UsageError ? 'USAGE_INVALID' : 'UNEXPECTED_ERROR';
    process.stdout.write(`${JSON.stringify({ status: 'check_error', breaches: [], errors: [{ check: 'startup', code }] })}\n`);
    if (error instanceof UsageError) process.stderr.write(`${error.message}\n`);
    return 2;
  } finally {
    await pool?.end().catch(() => {});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
