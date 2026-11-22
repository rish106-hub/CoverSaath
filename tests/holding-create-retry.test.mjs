import test from 'node:test';
import assert from 'node:assert/strict';
import { postgresTestOptions } from './support/pg.mjs';
import { startApp, scenario, fixture } from './support/read-back-harness.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { createJobWorker } from '../src/backend/services/job-worker.js';
import { JobQueueRepository } from '../src/backend/repositories/job-queue-repository.js';
import { buildJobHandlers } from '../src/server/worker.js';
import { HOLDING_CREATE_JOB_KIND } from '../src/contracts/holdings.js';

// Holding creation after OCR must not strand the document (pipeline reliability F2): a failure after the OCR pages are stored queues a
// bounded, idempotent holding.create job; a retry succeeds without a second holding; spent attempts leave a coded failure the holdings list
// shows. A trigger stands in for the database failure. Synthetic data only. Needs TEST_DATABASE_URL.

const opts = postgresTestOptions();
const ON = { POLICY_FACTS_ENABLED: 'true', HOLDINGS_ENABLED: 'true' };
const page = lines => lines.map(text => ({ text, tag: 'paragraph' }));
const n = async (app, sql, params = []) => Number((await app.database.one(sql, params)).n);

async function failingWorld(t) {
  fixture.pages = [page(['Sum Insured: Rs. 5,00,000/-']), page(['Schedule of benefits'])];
  const app = await startApp(t, { env: ON });
  await app.database.run(`CREATE FUNCTION fail_holding_insert() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic outage'; END $$`);
  await app.database.run('CREATE TRIGGER fail_holding_insert BEFORE INSERT ON policy_holdings FOR EACH ROW EXECUTE FUNCTION fail_holding_insert()');
  const s = await scenario(app, { name: 'Retry' });
  const skew = { ms: 0 };
  const services = createBackendServices(app.database, { env: { ...app.env, ...ON }, clock: () => new Date(Date.now() + skew.ms) });
  const queue = new JobQueueRepository(app.database);
  const worker = createJobWorker({ queue, handlers: { [HOLDING_CREATE_JOB_KIND]: buildJobHandlers(services, ON)[HOLDING_CREATE_JOB_KIND] }, workerId: 'test-worker', leaseMs: 60_000, heartbeatMs: 20_000 });
  const issues = async () => (await app.call(`/api/v1/households/${s.householdId}/holdings`, { token: s.token })).data.creation_issues;
  const runCreateJobs = async () => {
    await app.database.run(`UPDATE job_queue SET run_after = now() - interval '1 minute' WHERE kind = ? AND status = 'queued'`, [HOLDING_CREATE_JOB_KIND]);
    const outcomes = [];
    for (let i = 0; i < 10; i += 1) { const out = await worker.runOnce(); if (!out) break; outcomes.push(out.outcome); }
    return outcomes;
  };
  return { app, s, services, skew, issues, runCreateJobs, heal: () => app.database.run('DROP TRIGGER fail_holding_insert ON policy_holdings') };
}

test('holding creation fails after OCR: the document is retried, one holding results, a duplicate delivery adds none', opts, async t => {
  const { app, s, issues, runCreateJobs, heal } = await failingWorld(t);
  assert.equal(await n(app, 'SELECT count(*) AS n FROM policy_holdings WHERE household_id = ?', [s.householdId]), 0, 'creation failed');
  assert.equal(await n(app, 'SELECT count(*) AS n FROM ocr_jobs'), 1, 'the OCR result stands');
  const job = await app.database.one('SELECT * FROM job_queue WHERE kind = ?', [HOLDING_CREATE_JOB_KIND]);
  assert.ok(job, 'a holding.create job was queued');
  assert.deepEqual([job.household_id, job.document_id, job.max_attempts, job.status], [s.householdId, s.documentId, 3, 'queued']);
  assert.deepEqual(await issues(), [{ document_id: s.documentId, state: 'retrying', code: null }]);

  assert.deepEqual(await runCreateJobs(), ['retry'], 'first attempt fails, requeued with backoff');
  await heal();
  assert.deepEqual(await runCreateJobs(), ['succeeded']);
  assert.equal(await n(app, 'SELECT count(*) AS n FROM policy_holdings WHERE household_id = ? AND document_id = ?', [s.householdId, s.documentId]), 1);
  assert.equal(await n(app, "SELECT count(*) AS n FROM job_queue WHERE kind = 'holding.detect_insurer' AND document_id = ?", [s.documentId]), 1);
  assert.deepEqual(await issues(), [], 'no issue once the holding exists');

  // A duplicate delivery of the same job creates no second holding and no second detect job.
  await app.database.run(`INSERT INTO job_queue (id, kind, household_id, document_id, payload_json, max_attempts, run_after, created_at, updated_at)
    VALUES ('job-dup', ?, ?, ?, '{}', 3, now() - interval '1 minute', now(), now())`, [HOLDING_CREATE_JOB_KIND, s.householdId, s.documentId]);
  assert.deepEqual(await runCreateJobs(), ['succeeded']);
  assert.equal(await n(app, 'SELECT count(*) AS n FROM policy_holdings WHERE household_id = ?', [s.householdId]), 1);
  assert.equal(await n(app, "SELECT count(*) AS n FROM job_queue WHERE kind = 'holding.detect_insurer' AND document_id = ?", [s.documentId]), 1);
});

test('holding creation keeps failing: attempts are bounded and the end state is a coded failure the app can show', opts, async t => {
  const { app, s, issues, runCreateJobs } = await failingWorld(t);
  assert.deepEqual(await runCreateJobs(), ['retry']);
  assert.deepEqual(await runCreateJobs(), ['retry']);
  assert.deepEqual(await runCreateJobs(), ['dead']);
  assert.deepEqual(await runCreateJobs(), [], 'no fourth attempt');
  const job = await app.database.one('SELECT status, attempts, last_error_code FROM job_queue WHERE kind = ?', [HOLDING_CREATE_JOB_KIND]);
  assert.deepEqual([job.status, Number(job.attempts), job.last_error_code], ['dead', 3, 'HOLDING_CREATE_FAILED']);
  assert.deepEqual(await issues(), [{ document_id: s.documentId, state: 'failed', code: 'HOLDING_CREATE_FAILED' }]);
  // Another household sees nothing of it.
  const other = await scenario(app, { name: 'Other' });
  const view = (await app.call(`/api/v1/households/${other.householdId}/holdings`, { token: other.token })).data;
  assert.ok(!JSON.stringify(view.creation_issues).includes(s.documentId));
  assert.equal((await app.call(`/api/v1/households/${s.householdId}/holdings`, { token: other.token })).status, 404);
});

test('ensureHolding guard, called directly: a grant revoked by raw SQL (job kept) means no holding and no further retry', opts, async t => {
  const { app, s, issues, runCreateJobs } = await failingWorld(t);
  assert.deepEqual(await runCreateJobs(), ['retry']);
  // Revoked directly (the job is kept) to prove the handler re-checks consent itself before it commits.
  await app.database.run(`UPDATE consent_grants SET revoked_at = ? WHERE id = (SELECT consent_grant_id FROM document_uploads WHERE id = ?)`, [new Date().toISOString(), s.documentId]);
  await app.database.run('DROP TRIGGER fail_holding_insert ON policy_holdings');
  assert.deepEqual(await runCreateJobs(), ['succeeded'], 'ends quietly: nothing to retry');
  assert.equal(await n(app, 'SELECT count(*) AS n FROM policy_holdings WHERE household_id = ?', [s.householdId]), 0);
  assert.equal(await n(app, "SELECT count(*) AS n FROM job_queue WHERE kind = 'holding.detect_insurer' AND document_id = ?", [s.documentId]), 0);
  assert.deepEqual(await runCreateJobs(), [], 'no further attempt');
  assert.deepEqual(await issues(), []);
});

test('expired consent grant: neither the OCR hook nor the retry job creates a holding', opts, async t => {
  const { app, s, services, skew, issues, runCreateJobs, heal } = await failingWorld(t);
  assert.deepEqual(await runCreateJobs(), ['retry']);
  await heal();
  const grantId = (await app.database.one('SELECT consent_grant_id FROM document_uploads WHERE id = ?', [s.documentId])).consent_grant_id;
  await app.database.run('UPDATE consent_grants SET expires_at = ? WHERE id = ?', [new Date(Date.now() + 3_600_000).toISOString(), grantId]);
  skew.ms = 2 * 3_600_000; // the service clock moves past the expiry
  const hook = { householdId: s.householdId, documentId: s.documentId, documentKind: (await app.database.one('SELECT document_kind FROM document_uploads WHERE id = ?', [s.documentId])).document_kind, consentGrantId: grantId };
  await services.ocr.afterComplete(hook); // hook path
  assert.equal(await n(app, 'SELECT count(*) AS n FROM policy_holdings WHERE household_id = ?', [s.householdId]), 0);
  assert.deepEqual(await runCreateJobs(), ['succeeded'], 'retry path: ends without another attempt');
  assert.equal(await n(app, 'SELECT count(*) AS n FROM policy_holdings WHERE household_id = ?', [s.householdId]), 0);
  assert.equal(await n(app, "SELECT count(*) AS n FROM job_queue WHERE kind = 'holding.detect_insurer' AND document_id = ?", [s.documentId]), 0);
  assert.deepEqual(await runCreateJobs(), []);
  assert.deepEqual(await issues(), []);
  // Control: with the clock before the expiry the same call creates the holding.
  skew.ms = 0;
  await services.ocr.afterComplete(hook);
  assert.equal(await n(app, 'SELECT count(*) AS n FROM policy_holdings WHERE household_id = ?', [s.householdId]), 1);
});

test('consents.revoke (real path, erasure and lifecycle; not the ensureHolding guard) after a failed hook: no holding, no detect job, a re-delivered job ends cleanly', opts, async t => {
  const { app, s, services, issues, runCreateJobs, heal } = await failingWorld(t);
  assert.deepEqual(await runCreateJobs(), ['retry']);
  await heal();
  const grantId = (await app.database.one('SELECT consent_grant_id FROM document_uploads WHERE id = ?', [s.documentId])).consent_grant_id;
  await services.consents.revoke({ grantId, revokedByAdultId: s.adultId, reason: 'user_request' });
  assert.equal(await n(app, 'SELECT count(*) AS n FROM job_queue WHERE kind = ? AND household_id = ?', [HOLDING_CREATE_JOB_KIND, s.householdId]), 0, 'revocation erased the queued job');
  await app.database.run(`INSERT INTO job_queue (id, kind, household_id, document_id, payload_json, max_attempts, run_after, created_at, updated_at)
    VALUES ('job-late', ?, ?, ?, '{}', 3, now() - interval '1 minute', now(), now())`, [HOLDING_CREATE_JOB_KIND, s.householdId, s.documentId]);
  assert.deepEqual(await runCreateJobs(), ['succeeded']);
  assert.equal(await n(app, 'SELECT count(*) AS n FROM policy_holdings WHERE household_id = ?', [s.householdId]), 0);
  assert.equal(await n(app, "SELECT count(*) AS n FROM job_queue WHERE kind = 'holding.detect_insurer' AND household_id = ?", [s.householdId]), 0);
  assert.deepEqual(await issues(), []);
});

test('grant of another household: the guard skips, no holding, no detect job, warning carries code only', opts, async t => {
  const { app, s, heal } = await failingWorld(t);
  await heal();
  const warns = [];
  const guarded = createBackendServices(app.database, { env: { ...app.env, ...ON }, onWarn: w => warns.push(w) });
  const other = await scenario(app, { name: 'Other' });
  const otherGrant = (await app.database.one('SELECT consent_grant_id FROM document_uploads WHERE id = ?', [other.documentId])).consent_grant_id;
  // The upload's own grant cannot be moved to another household (document_uploads_household_refs_immutable trigger), so the
  // cross-household case reaches the guard as a passed OCR provider grant.
  assert.equal(await guarded.ensureHoldingForDocument({ householdId: s.householdId, documentId: s.documentId, consentGrantId: otherGrant }), null);
  assert.equal(await n(app, 'SELECT count(*) AS n FROM policy_holdings WHERE household_id = ?', [s.householdId]), 0);
  assert.equal(await n(app, "SELECT count(*) AS n FROM job_queue WHERE kind = 'holding.detect_insurer' AND document_id = ?", [s.documentId]), 0);
  assert.deepEqual(warns, [{ event: 'holding_consent_inactive', code: 'HOLDING_CONSENT_INACTIVE' }], 'exactly event and code, no ids');
});

test('OCR provider grant revoked while the upload grant is active: no holding', opts, async t => {
  const { app, s, heal } = await failingWorld(t);
  await heal();
  const warns = [];
  const guarded = createBackendServices(app.database, { env: { ...app.env, ...ON }, onWarn: w => warns.push(w) });
  const uploadGrant = (await app.database.one('SELECT consent_grant_id FROM document_uploads WHERE id = ?', [s.documentId])).consent_grant_id;
  const row = await app.database.one('SELECT * FROM consent_grants WHERE id = ?', [uploadGrant]);
  const ocrGrant = 'grant-ocr-revoked';
  await app.database.run(`INSERT INTO consent_grants (id, household_id, subject_adult_id, granted_to_actor, purpose, notice_version, evidence_method, granted_at, revoked_at, created_at)
    VALUES (?, ?, ?, ?, 'document_processing', ?, ?, ?, ?, ?)`, [ocrGrant, row.household_id, row.subject_adult_id, row.granted_to_actor, row.notice_version, row.evidence_method, row.granted_at, row.granted_at, row.created_at]);
  assert.equal(await guarded.ensureHoldingForDocument({ householdId: s.householdId, documentId: s.documentId, consentGrantId: ocrGrant }), null);
  assert.equal(await n(app, 'SELECT count(*) AS n FROM policy_holdings WHERE household_id = ?', [s.householdId]), 0);
  assert.deepEqual(warns, [{ event: 'holding_consent_inactive', code: 'HOLDING_CONSENT_INACTIVE' }]);
  // Control: the upload grant alone (no OCR grant passed) creates the holding.
  assert.ok(await guarded.ensureHoldingForDocument({ householdId: s.householdId, documentId: s.documentId }));
});
