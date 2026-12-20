// Tests for scripts/ops/health-check.mjs (CS #207): green path, every breach code, fail-closed check errors, SELECT-only SQL.
// Synthetic identifiers only. The health endpoint is a stub (a function or a local loopback server); the database is a real
// migrated PostgreSQL clone, so the queries are proven against the actual schema.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { DEFAULTS, QUERIES, parseOptions, runHealthCheck } from '../scripts/ops/health-check.mjs';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { parameterAt, parameterScope, seedParameterWorld } from './support/parameter-fixtures.mjs';

const pg = postgresTestOptions();
const SCRIPT = fileURLToPath(new URL('../scripts/ops/health-check.mjs', import.meta.url));
const NOW = new Date();
const okFetch = async () => ({ status: 200 });
const options = (extra = []) => parseOptions(['--base', 'https://api.example.test', '--budget-usd', '10', ...extra]);

const enqueueDue = (db, id, { status = 'queued', minutesLate = 1 } = {}) => db.run(
  `INSERT INTO job_queue (id, kind, household_id, status, run_after) VALUES (?, 'ocr.document', 'household-ops', ?, CAST(? AS timestamptz))`,
  [id, status, new Date(NOW.getTime() - minutesLate * 60_000).toISOString()]);
const insertDead = (db, id) => db.run(
  `INSERT INTO job_queue (id, kind, household_id, status, attempts, max_attempts, last_error_code, finished_at)
   VALUES (?, 'ocr.document', 'household-ops', 'dead', 5, 5, 'OCR_FAILED', now())`, [id]);
async function spend(db, scope, amountMicroUsd, state = 'settled') {
  await db.run('INSERT INTO model_budget_scopes (scope) VALUES (?) ON CONFLICT (scope) DO NOTHING', [scope]);
  await db.run(
    `INSERT INTO model_budget_reservations (id, scope, amount_micro_usd, state, actual_micro_usd, settled_at)
     VALUES (?, ?, CAST(? AS bigint), ?, CASE WHEN ? = 'settled' THEN CAST(? AS bigint) END, CASE WHEN ? = 'settled' THEN now() END)`,
    [`reservation-${scope}-${amountMicroUsd}`, scope, String(amountMicroUsd), state, state, String(amountMicroUsd), state]);
}
// A structuring job needs the parameter world, a run and an uploaded document (FK and start guards in migration 010).
async function seedStructuringWorld(db, services) {
  await seedParameterWorld(db);
  await services.coverageParameters.initializeRunParameters({ workflowRunId: 'run-parameters', registryVersion: 'policy-parameters/v1', ...parameterScope(), updatedBy: 'test' });
  await db.prepare(`INSERT INTO document_uploads (id, household_id, case_id, uploaded_by_adult_id, consent_grant_id, document_kind,
    original_filename, storage_path, content_sha256, mime_type, byte_size, malware_status, encryption_status, lifecycle_state, uploaded_at, source_version)
    VALUES (?, ?, 'case-parameters', 'adult-parameters', 'consent-parameters', 'policy_schedule', 'fixture.pdf', 'fixture/ops-health', ?,
    'application/pdf', 100, 'clean', 'encrypted_local', 'active', ?, 'version-1')`).run('document-ops-health', 'household-parameters', '7'.repeat(64), parameterAt);
}
// Jobs start as running (the guard rejects any other start) and are then finished; finish one attempt before inserting the next.
async function finishedJob(db, { attempt, errorCode, finishedAt }) {
  const id = `job-ops-${attempt}`;
  await db.prepare(`INSERT INTO policy_structuring_jobs
    (id, household_id, case_id, workflow_run_id, document_id, source_version, pipeline_version, status, attempt, consent_grant_id,
     started_at, updated_at, finished_at, erased_at, erasure_reason_code)
    VALUES (?, 'household-parameters', 'case-parameters', 'run-parameters', 'document-ops-health', 'version-1', 'policy-structuring/v2', 'running', ?,
      'consent-parameters', ?, ?, NULL, NULL, NULL)`).run(id, attempt, parameterAt, parameterAt);
  await db.prepare(`UPDATE policy_structuring_jobs SET status = 'failed', error_code = ?, finished_at = ? WHERE id = ?`).run(errorCode, finishedAt, id);
}
const run = (db, extra = [], fetchImpl = okFetch) => runHealthCheck({ options: options(extra), database: db, fetchImpl, clock: () => NOW });

test('green path: healthy API, empty queue, low spend exits 0', pg, async t => {
  const { db } = await freshDatabase(t);
  await spend(db, 'chat.green.day', 1_000_000);
  const { exitCode, report } = await run(db);
  assert.equal(exitCode, 0);
  assert.equal(report.status, 'ok');
  assert.deepEqual(report.breaches, []);
  assert.equal(report.checks.queue.pending, 0);
  assert.equal(report.checks.modelSpend.fraction, 0.1);
  assert.equal(report.checks.structuringBudget.budgetStoppedLastHour, 0);
  assert.equal(report.checks.providerQuota.quotaLastHour, 0);
});

// #701: a provider 429 (dead balance or quota) in the last hour breaches PROVIDER_QUOTA; older 429s and other failures do not.
test('a provider HTTP 429 in the last hour breaches PROVIDER_QUOTA; older 429s and a 5xx do not', pg, async t => {
  const { db } = await freshDatabase(t);
  const minutesAgo = minutes => new Date(NOW.getTime() - minutes * 60_000).toISOString();
  const providerCall = (id, status, createdAt) => db.run(
    `INSERT INTO provider_calls (id, purpose, provider, model, redaction_report_json, status, created_at) VALUES (?, 'chat_answer', 'gemini', 'gemini-3-flash', '{}', ?, ?)`,
    [id, status, createdAt]);
  await providerCall('provider-call-old-429', 'provider_http_429', minutesAgo(180));
  await providerCall('provider-call-recent-5xx', 'provider_http_5xx', minutesAgo(5));
  const quiet = await run(db);
  assert.equal(quiet.exitCode, 0);
  assert.equal(quiet.report.checks.providerQuota.quotaLastHour, 0);
  await providerCall('provider-call-recent-429', 'provider_http_429', minutesAgo(5));
  const limited = await run(db);
  assert.equal(limited.exitCode, 1);
  assert.deepEqual(limited.report.breaches, ['PROVIDER_QUOTA']);
  assert.equal(limited.report.checks.providerQuota.quotaLastHour, 1);
});

test('a structuring job stopped by the run budget in the last hour breaches STRUCTURING_BUDGET_STOP; older or other codes do not', pg, async t => {
  const { db, services } = await freshDatabase(t, { clock: () => new Date(parameterAt) });
  await seedStructuringWorld(db, services);
  const minutesAgo = minutes => new Date(NOW.getTime() - minutes * 60_000).toISOString();
  await finishedJob(db, { attempt: 1, errorCode: 'STRUCTURING_BUDGET_REFUSED', finishedAt: minutesAgo(180) });
  await finishedJob(db, { attempt: 2, errorCode: 'STRUCTURING_EVIDENCE_INSUFFICIENT', finishedAt: minutesAgo(10) });
  const quiet = await run(db);
  assert.equal(quiet.exitCode, 0);
  assert.equal(quiet.report.checks.structuringBudget.budgetStoppedLastHour, 0);
  await finishedJob(db, { attempt: 3, errorCode: 'STRUCTURING_BUDGET_REFUSED', finishedAt: minutesAgo(5) });
  const stopped = await run(db);
  assert.equal(stopped.exitCode, 1);
  assert.deepEqual(stopped.report.breaches, ['STRUCTURING_BUDGET_STOP']);
  assert.equal(stopped.report.checks.structuringBudget.budgetStoppedLastHour, 1);
});

test('health probe: non-200, unreachable and slow answers breach HEALTH_DOWN', pg, async t => {
  const { db } = await freshDatabase(t);
  for (const fetchImpl of [async () => ({ status: 503 }), async () => { throw new TypeError('connect refused'); },
    (_url, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))]) {
    const { exitCode, report } = await run(db, ['--timeout', '50'], fetchImpl);
    assert.equal(exitCode, 1);
    assert.deepEqual(report.breaches, ['HEALTH_DOWN']);
  }
});

test('queue depth over --max-queue breaches QUEUE_DEPTH only', pg, async t => {
  const { db } = await freshDatabase(t);
  for (let index = 0; index < 3; index += 1) await enqueueDue(db, `job-depth-${index}`);
  const { exitCode, report } = await run(db, ['--max-queue', '2']);
  assert.equal(exitCode, 1);
  assert.deepEqual(report.breaches, ['QUEUE_DEPTH']);
  assert.equal(report.checks.queue.pending, 3);
});

test('oldest due job over --max-age breaches QUEUE_AGE; a not-yet-due job does not count', pg, async t => {
  const { db } = await freshDatabase(t);
  await enqueueDue(db, 'job-old', { minutesLate: 30 });
  await db.run(`INSERT INTO job_queue (id, kind, household_id, run_after) VALUES ('job-future', 'ocr.document', 'household-ops', CAST(? AS timestamptz))`,
    [new Date(NOW.getTime() + 3600_000).toISOString()]);
  const { exitCode, report } = await run(db, ['--max-age', '900']);
  assert.equal(exitCode, 1);
  assert.deepEqual(report.breaches, ['QUEUE_AGE']);
  assert.equal(report.checks.queue.pending, 1);
  assert.ok(report.checks.queue.oldestAgeSeconds >= 1790);
});

test('running job with an expired lease counts as stuck', pg, async t => {
  const { db } = await freshDatabase(t);
  await db.run(
    `INSERT INTO job_queue (id, kind, household_id, status, locked_by, lease_expires_at, attempts)
     VALUES ('job-stuck', 'ocr.document', 'household-ops', 'running', 'worker-1', CAST(? AS timestamptz), 1)`,
    [new Date(NOW.getTime() - 3600_000).toISOString()]);
  const { exitCode, report } = await run(db, ['--max-age', '900']);
  assert.equal(exitCode, 1);
  assert.deepEqual(report.breaches, ['QUEUE_AGE']);
});

test('dead jobs in the last hour over --max-failed breach FAILED_JOBS; old ones do not count', pg, async t => {
  const { db } = await freshDatabase(t);
  await db.run(
    `INSERT INTO job_queue (id, kind, household_id, status, attempts, max_attempts, finished_at)
     VALUES ('job-dead-old', 'ocr.document', 'household-ops', 'dead', 5, 5, now() - interval '3 hours')`);
  for (const id of ['job-dead-1', 'job-dead-2']) await insertDead(db, id);
  assert.equal((await run(db, ['--max-failed', '2'])).exitCode, 0);
  const { exitCode, report } = await run(db, ['--max-failed', '1']);
  assert.equal(exitCode, 1);
  assert.deepEqual(report.breaches, ['FAILED_JOBS']);
  assert.equal(report.checks.failedJobs.failedLastHour, 2);
});

test('model spend today at or over --spend-limit of budget breaches MODEL_SPEND; reserved money counts, yesterday does not', pg, async t => {
  const { db } = await freshDatabase(t);
  await spend(db, 'chat.a.day', 5_000_000);
  await spend(db, 'chat.b.day', 3_000_000, 'reserved');
  await db.run(`INSERT INTO model_budget_reservations (id, scope, amount_micro_usd, state, actual_micro_usd, created_at, settled_at)
                VALUES ('reservation-yesterday', 'chat.a.day', 9000000, 'settled', 9000000, now() - interval '2 days', now() - interval '2 days')`);
  const { exitCode, report } = await run(db, ['--spend-limit', '0.8']);
  assert.equal(exitCode, 1);
  assert.deepEqual(report.breaches, ['MODEL_SPEND']);
  assert.equal(report.checks.modelSpend.spentUsd, 8);
  assert.equal((await run(db, ['--spend-limit', '0.9'])).exitCode, 0);
});

test('several breaches are all reported with exit 1', pg, async t => {
  const { db } = await freshDatabase(t);
  await enqueueDue(db, 'job-multi', { minutesLate: 60 });
  const { exitCode, report } = await run(db, ['--max-queue', '0', '--max-age', '60'], async () => ({ status: 500 }));
  assert.equal(exitCode, 1);
  assert.deepEqual(report.breaches, ['HEALTH_DOWN', 'QUEUE_DEPTH', 'QUEUE_AGE']);
});

test('database error fails closed with exit 2 and a closed-set code, never the driver text', pg, async t => {
  const { db } = await freshDatabase(t);
  const broken = { one: async () => { throw Object.assign(new Error('password authentication failed for postgres://user:secret@host'), { code: '28P01' }); } };
  const { exitCode, report } = await runHealthCheck({ options: options(), database: broken, fetchImpl: okFetch, clock: () => NOW });
  assert.equal(exitCode, 2);
  assert.equal(report.status, 'check_error');
  assert.deepEqual(report.errors.map(entry => entry.code), ['DATABASE_ERROR', 'DATABASE_ERROR', 'DATABASE_ERROR', 'DATABASE_ERROR', 'DATABASE_ERROR']);
  assert.ok(!JSON.stringify(report).includes('secret'));
  // A missing table is a check error too, not a silent pass.
  await db.run('DROP TABLE model_budget_reservations CASCADE');
  const missing = await run(db);
  assert.equal(missing.exitCode, 2);
  assert.deepEqual(missing.report.errors, [{ check: 'modelSpend', code: 'DATABASE_ERROR' }]);
});

test('no budget configured fails closed with exit 2', pg, async t => {
  const { db } = await freshDatabase(t);
  const noBudget = parseOptions(['--base', 'https://api.example.test'], {});
  const { exitCode, report } = await runHealthCheck({ options: noBudget, database: db, fetchImpl: okFetch, clock: () => NOW });
  assert.equal(exitCode, 2);
  assert.deepEqual(report.errors, [{ check: 'modelSpend', code: 'BUDGET_NOT_CONFIGURED' }]);
});

test('every statement is a single SELECT on counts and timestamps: no write, no sealed or document column', () => {
  const forbidden = /\b(insert|update|delete|drop|alter|create|truncate|grant|copy|call|do|set)\b|enc1|payload|document_id|household_id|dedupe|consent|text|bytes/i;
  for (const [name, sql] of Object.entries(QUERIES)) {
    assert.match(sql.trim(), /^SELECT\b/i, name);
    assert.ok(!sql.includes(';'), `${name}: one statement only`);
    assert.doesNotMatch(sql, forbidden, name);
  }
});

test('the executed SQL is only the exported SELECT statements', pg, async t => {
  const { db } = await freshDatabase(t);
  const sent = [];
  const recording = { one: async (sql, params) => { sent.push(sql); return db.one(sql, params); } };
  await runHealthCheck({ options: options(), database: recording, fetchImpl: okFetch, clock: () => NOW });
  assert.deepEqual(sent.sort(), Object.values(QUERIES).sort());
});

test('option parsing: defaults, bad values and a missing base are rejected', () => {
  const parsed = parseOptions(['--base', 'https://api.example.test'], { ORCHESTRATION_PROJECT_BUDGET_USD: '25' });
  assert.equal(parsed.maxQueue, DEFAULTS.maxQueue);
  assert.equal(parsed.spendLimit, DEFAULTS.spendLimit);
  assert.equal(parsed.budgetUsd, 25);
  for (const argv of [[], ['--base', 'ftp://x'], ['--base', 'not a url'], ['--base', 'https://x.test', '--max-queue', '-1'],
    ['--base', 'https://x.test', '--spend-limit', '2'], ['--base', 'https://x.test', '--bogus', '1']]) {
    assert.throws(() => parseOptions(argv), Error, JSON.stringify(argv));
  }
});

function execute(env, args) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', chunk => { out += chunk; });
    child.stderr.on('data', chunk => { err += chunk; });
    child.on('close', code => resolve({ code, err, lines: out.trim().split('\n') }));
  });
}

test('command line: prints one JSON line, exit 0 when healthy and 2 for a bad database or arguments', pg, async t => {
  const { handle } = await freshDatabase(t);
  const server = http.createServer((req, res) => { res.statusCode = req.url === '/api/v1/health' ? 200 : 404; res.end('{}'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const args = ['--base', base, '--budget-usd', '10'];

  const healthy = await execute({ DATABASE_URL: handle.url }, args);
  assert.equal(healthy.code, 0, `${healthy.lines.join('\n')} ${healthy.err}`);
  assert.equal(healthy.lines.length, 1);
  assert.equal(JSON.parse(healthy.lines[0]).status, 'ok');

  const down = await execute({ DATABASE_URL: handle.url }, ['--base', 'http://127.0.0.1:9', '--budget-usd', '10', '--timeout', '500']);
  assert.equal(down.code, 1);
  assert.deepEqual(JSON.parse(down.lines[0]).breaches, ['HEALTH_DOWN']);

  const noDatabase = await execute({}, args);
  assert.equal(noDatabase.code, 2);
  assert.equal(JSON.parse(noDatabase.lines[0]).errors[0].code, 'DATABASE_NOT_CONFIGURED');

  const unreachableDatabase = await execute({ DATABASE_URL: 'postgres://nobody@127.0.0.1:9/none' }, args);
  assert.equal(unreachableDatabase.code, 2);

  const badArgs = await execute({ DATABASE_URL: handle.url }, ['--max-queue', '5']);
  assert.equal(badArgs.code, 2);
});
