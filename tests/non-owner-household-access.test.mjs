import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { setupLiveCase, startLiveServer } from './support/live-analysis-scenario.mjs';
import { startApp, scenario, uploadDocument, grantReading } from './support/read-back-harness.mjs';
import { createApiServer } from '../src/server/server.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { createProviderConsent } from '../src/backend/services/provider-consent.js';
import { CHAT_CONSENT_PURPOSE, EMBED_SCOPE, chatScopeFor } from '../src/contracts/data-purpose-registry.js';

// The household routes and the worker consent check that act on the owner's documents answer the household owner only
// (for an OCR refresh, also the adult who uploaded the document). Another adult of the household gets the answer a
// foreign household gets. Real application and PostgreSQL, provider stubs only, synthetic data only.

const opts = postgresTestOptions();
const PAST = '2020-01-01T00:00:00.000Z';
const FUTURE = '2999-01-01T00:00:00.000Z';

async function addMember(services, householdId, role = 'member') {
  const adult = await services.households.createAdult({ displayName: 'Member synthetic adult' });
  const row = await services.households.addMember({ householdId, adultUserId: adult.id, displayName: 'Member synthetic adult' });
  await services.households.addRole({ householdId, adultUserId: adult.id, role });
  return { adultId: adult.id, memberId: row.id, token: (await services.auth.issueSession({ adultUserId: adult.id })).token };
}

// Household a (owner, plus one non-owner adult) with one holding, and an unrelated household b.
async function holdingWorld(t, env = { HOLDINGS_ENABLED: 'true' }) {
  const fresh = await freshDatabase(t);
  const a = await seedWorld(fresh.handle.pool, 'a');
  const b = await seedWorld(fresh.handle.pool, 'b');
  const holding = await fresh.services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  const tokenOf = async adultUserId => (await fresh.services.auth.issueSession({ adultUserId })).token;
  const server = createApiServer({ database: fresh.db, env: { KNOWVIA_BOOTSTRAP_TOKEN: 'coversaath-test-bootstrap-token-0021', ...env } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const get = async (path, token) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    return { status: response.status, data: await response.json() };
  };
  return {
    get, a, holding, owner: await tokenOf(a.adult), foreign: await tokenOf(b.adult),
    member: (await addMember(fresh.services, a.household)).token, operator: (await addMember(fresh.services, a.household, 'operator')).token,
  };
}

test('holdings: the list and the detail answer the owner only', opts, async t => {
  const w = await holdingWorld(t);
  const list = `/api/v1/households/${w.a.household}/holdings`;
  for (const path of [list, `${list}/${w.holding.id}`]) {
    const foreign = await w.get(path, w.foreign);
    assert.equal(foreign.status, 404);
    for (const token of [w.member, w.operator]) assert.deepEqual(await w.get(path, token), foreign, path);
  }
  const own = await w.get(list, w.owner);
  assert.equal(own.status, 200, JSON.stringify(own.data));
  assert.deepEqual(own.data.holdings.map(item => item.id), [w.holding.id]);
  assert.deepEqual(own.data.creation_issues, []);
  assert.equal((await w.get(`${list}/${w.holding.id}`, w.owner)).data.id, w.holding.id);
});

test('hospitals: the route answers the owner only, and stays 503 while holdings are off', opts, async t => {
  const w = await holdingWorld(t);
  const path = `/api/v1/holdings/${w.holding.id}/hospitals?pincode=990001`;
  const foreign = await w.get(path, w.foreign);
  assert.equal(foreign.status, 404);
  assert.equal(foreign.data.error.code, 'HOLDING_NOT_FOUND');
  for (const token of [w.member, w.operator]) assert.deepEqual(await w.get(path, token), foreign);
  const own = await w.get(path, w.owner);
  assert.equal(own.status, 200, JSON.stringify(own.data));
  assert.deepEqual(own.data, { hospitals: [], reason: 'insurer_unknown' });

  const off = await holdingWorld(t, {});
  for (const token of [off.member, off.owner]) {
    const res = await off.get(`/api/v1/holdings/${off.holding.id}/hospitals?pincode=990001`, token);
    assert.equal(res.status, 503);
    assert.equal(res.data.error.code, 'HOLDINGS_DISABLED');
  }
});

test('live analysis: only the owner starts a live run; fixture mode is unchanged', opts, async t => {
  const modelRequests = [];
  const app = await startLiveServer(t, { modelRequests });
  const s = await setupLiveCase(app);
  const member = await addMember(createBackendServices(app.database), s.householdId);
  const start = (body, idempotencyKey) => app.call(`/api/v1/cases/${s.caseId}/analysis-runs`, {
    method: 'POST', token: member.token, idempotencyKey, body: { consentGrantId: s.coverageConsentId, ...body },
  });
  const refused = await start({ executionMode: 'live', modelPermission: true }, 'member-live-0001');
  assert.equal(refused.status, 404, refused.raw);
  assert.equal(refused.data.error.code, 'CASE_NOT_FOUND');
  assert.equal(modelRequests.length, 0, 'nothing reached the model');
  assert.equal(Number((await app.database.one('SELECT count(*) AS n FROM workflow_runs')).n), 0, 'no run was stored');

  const fixtureRun = await start({ executionMode: 'fixture' }, 'member-fixture-0001');
  assert.equal(fixtureRun.status, 202, fixtureRun.raw);
  assert.equal(modelRequests.length, 0);

  const own = await s.startLiveRun();
  assert.equal(own.status, 202, own.raw);
  assert.ok(modelRequests.length > 0, 'the owner run reached the stub model');
});

test('worker consent: only a grant of a current owner lets a worker send', opts, async t => {
  const { db, handle, services } = await freshDatabase(t);
  const { household, adult: owner } = await seedWorld(handle.pool, 'a');
  const member = (await addMember(services, household)).adultId;
  const consent = createProviderConsent({ database: db });
  const scope = chatScopeFor('gemini');
  const grant = async (id, adultId, grantedAt) => {
    await insert(handle.pool, 'consent_grants', { id, household_id: household, subject_adult_id: adultId, purpose: CHAT_CONSENT_PURPOSE, granted_at: grantedAt });
    await insert(handle.pool, 'consent_scopes', { id: `scope-${id}`, consent_grant_id: id, resource_type: scope.resourceType, action: scope.action, data_category: scope.dataCategory, recipient: scope.recipient });
  };
  const ask = { householdId: household, kind: 'chat', provider: 'gemini' };
  const refused = grantId => assert.rejects(consent.require({ ...ask, grantId }), { code: 'CONSENT_REQUIRED', statusCode: 403 });

  await grant('grant-member', member, '2026-03-01T00:00:00.000Z');
  assert.equal(await consent.resolve(ask), null, 'a non-owner grant is not found');
  await refused('grant-member');
  await refused(null);

  // The older owner grant is found behind the newer grant of the other adult.
  await grant('grant-owner', owner, '2026-02-01T00:00:00.000Z');
  assert.equal(await consent.resolve(ask), 'grant-owner');
  await consent.require({ ...ask, grantId: 'grant-owner' });
  await refused('grant-member');

  // With an adult named, that adult's own grant counts, as before.
  assert.equal(await consent.resolve({ ...ask, adultId: member }), 'grant-member');
  await consent.require({ ...ask, adultId: member, grantId: 'grant-member' });

  // An owner role that is over, not started or revoked is not an owner role; a role with a later end still is.
  for (const [column, value, live] of [['ends_at', PAST, false], ['ends_at', FUTURE, true], ['starts_at', FUTURE, false], ['starts_at', PAST, true], ['status', 'revoked', false]]) {
    await handle.pool.query(`UPDATE household_roles SET ${column} = $1 WHERE household_id = $2 AND adult_user_id = $3`, [value, household, owner]);
    assert.equal(await consent.resolve(ask), live ? 'grant-owner' : null, `${column} ${value}`);
    if (live) await consent.require({ ...ask, grantId: 'grant-owner' }); else await refused('grant-owner');
  }
});

test('OCR refresh: only the owner or the adult who uploaded the document', opts, async t => {
  const app = await startApp(t);
  const owner = await scenario(app, { read: false });
  const services = createBackendServices(app.database);
  const member = await addMember(services, owner.householdId);
  const other = await addMember(services, owner.householdId, 'operator');
  const begin = async (s, documentId) => {
    const consentGrantId = await grantReading(app, s, documentId);
    const started = await app.call(`/api/v1/documents/${documentId}/ocr-jobs`, { method: 'POST', token: s.token, body: { consentGrantId } });
    assert.equal(started.status, 202, JSON.stringify(started.data));
    const jobId = started.data.job.id;
    return { jobId, refresh: token => app.call(`/api/v1/ocr-jobs/${jobId}/refresh`, { method: 'POST', token, body: { consentGrantId } }) };
  };
  const stateOf = jobId => app.database.one('SELECT status, updated_at FROM ocr_jobs WHERE id = ?', [jobId]);
  const assertRefused = async (job, token) => {
    const before = [app.providerCalls.length, await stateOf(job.jobId)];
    const res = await job.refresh(token);
    assert.equal(res.status, 404, JSON.stringify(res.data));
    assert.equal(res.data.error.code, 'DOCUMENT_NOT_FOUND');
    assert.deepEqual([app.providerCalls.length, await stateOf(job.jobId)], before, 'no provider call and no job change');
  };

  const ownerJob = await begin(owner, owner.documentId);
  await assertRefused(ownerJob, member.token);
  assert.equal((await ownerJob.refresh(owner.token)).data?.job?.status, 'succeeded');
  // A finished job is refused too: its answer describes the document.
  await assertRefused(ownerJob, member.token);

  // The member uploads into a case of their own.
  const opened = await app.call('/api/v1/cases', { method: 'POST', token: member.token, body: { householdId: owner.householdId, subjectMemberId: member.memberId, triggerType: 'planned_care' } });
  assert.equal(opened.status, 201, JSON.stringify(opened.data));
  const processing = await app.call('/api/v1/consents', {
    method: 'POST', token: member.token,
    body: { householdId: owner.householdId, subjectAdultId: member.adultId, purpose: 'document_processing',
      scopes: [{ resourceType: 'document', action: 'collect', dataCategory: 'insurance_document' }] },
  });
  assert.equal(processing.status, 201, JSON.stringify(processing.data));
  const uploader = { token: member.token, householdId: owner.householdId, adultId: member.adultId, caseId: opened.data.id, processingGrantId: processing.data.id };
  const memberJob = await begin(uploader, await uploadDocument(app, uploader));
  await assertRefused(memberJob, other.token);
  assert.equal((await memberJob.refresh(member.token)).data?.job?.status, 'succeeded', 'the uploader finishes their own reading');
  assert.equal((await memberJob.refresh(owner.token)).data?.job?.status, 'succeeded', 'the owner sees the finished job');
});

test('stored passages: the save itself accepts only an embedding grant of a current owner', opts, async t => {
  const { handle, services } = await freshDatabase(t);
  const a = await seedWorld(handle.pool, 'a');
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  const member = (await addMember(services, a.household)).adultId;
  for (const [id, adultId] of [['embed-owner', a.adult], ['embed-member', member]]) {
    await insert(handle.pool, 'consent_grants', { id, household_id: a.household, subject_adult_id: adultId, purpose: CHAT_CONSENT_PURPOSE });
    await insert(handle.pool, 'consent_scopes', { id: `scope-${id}`, consent_grant_id: id, resource_type: EMBED_SCOPE.resourceType, action: EMBED_SCOPE.action, data_category: EMBED_SCOPE.dataCategory, recipient: EMBED_SCOPE.recipient });
  }
  const passage = (sourceRef, sha) => ({ scope: 'own_pdf', sourceRef, contentSha256: sha.repeat(64), text: 'Synthetic passage.', embedding: Array(1024).fill(0.5), tokenCount: 3 });
  const save = (embedGrantId, item) => services.memoryChunks.replace({ householdId: a.household, holdingId: holding.id, consentGrantId: a.consent, embedGrantId, scopes: ['own_pdf'], desired: [item], chunks: [item], embeddingModel: 'synthetic' });
  const refs = async () => (await services.memoryChunks.stored({ householdId: a.household, holdingId: holding.id })).map(row => row.sourceRef);
  const refused = { code: 'CONSENT_REQUIRED', statusCode: 403 };

  await assert.rejects(save('embed-member', passage('page-1', 'a')), refused);
  assert.deepEqual(await refs(), []);
  assert.deepEqual({ ...await save('embed-owner', passage('page-1', 'a')) }, { written: 1, removed: 0 });
  // A refused save neither adds the new passage nor removes the stored one.
  await assert.rejects(save('embed-member', passage('page-2', 'b')), refused);
  const setRole = (startsAt, endsAt) => handle.pool.query("UPDATE household_roles SET starts_at = $1, ends_at = $2 WHERE household_id = $3 AND adult_user_id = $4 AND role = 'owner'", [startsAt, endsAt, a.household, a.adult]);
  for (const [startsAt, endsAt] of [[PAST, PAST], [FUTURE, null]]) {
    await setRole(startsAt, endsAt);
    await assert.rejects(save('embed-owner', passage('page-2', 'b')), refused);
    assert.deepEqual(await refs(), ['page-1']);
  }
  await setRole(PAST, FUTURE);
  assert.deepEqual({ ...await save('embed-owner', passage('page-2', 'b')) }, { written: 1, removed: 1 });
  assert.deepEqual(await refs(), ['page-2']);
});

test('run status: a live run and its tasks answer the owner only; a fixture run is unchanged', opts, async t => {
  const app = await startLiveServer(t);
  const s = await setupLiveCase(app);
  const member = await addMember(createBackendServices(app.database), s.householdId);
  // The owner lets the member read this case's analysis summary, so only the run's mode can refuse them.
  const shared = await app.call('/api/v1/consents', {
    method: 'POST', token: s.token,
    body: { householdId: s.householdId, subjectAdultId: s.ownerId, purpose: 'coverage_reconstruction',
      scopes: [{ resourceType: 'case', resourceId: s.caseId, action: 'read', dataCategory: 'analysis_summary', recipient: member.adultId }] },
  });
  assert.equal(shared.status, 201, shared.raw);
  const fixtureRun = await app.call(`/api/v1/cases/${s.caseId}/analysis-runs`, { method: 'POST', token: s.token, idempotencyKey: `fixture-${s.caseId}`, body: { consentGrantId: s.coverageConsentId, executionMode: 'fixture' } });
  assert.equal(fixtureRun.status, 202, fixtureRun.raw);
  const liveRun = await s.startLiveRun();
  assert.equal(liveRun.status, 202, liveRun.raw);
  const pathsOf = run => [`/api/v1/jobs/${run.data.id}`, `/api/v1/tasks/${run.data.tasks[0].id}`];
  const open = [];
  for (const path of pathsOf(liveRun)) {
    const res = await app.call(path, { token: member.token });
    if (res.status !== 404 || res.data.error?.code !== 'CASE_NOT_FOUND') open.push(`${path}: ${res.status}`);
    assert.equal((await app.call(path, { token: s.token })).status, 200, path);
  }
  assert.deepEqual(open, []);
  for (const path of pathsOf(fixtureRun)) for (const token of [member.token, s.token]) assert.equal((await app.call(path, { token })).status, 200, path);
});
