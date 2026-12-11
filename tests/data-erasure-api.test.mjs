// S3 routes: erasure and export over HTTP. Authorisation, confirmation, cross-household denial, export scope, retention sweep.
import test from 'node:test';
import assert from 'node:assert/strict';
import { postgresTestOptions } from './support/pg.mjs';
import { startApp, household, ask } from './support/household-api-harness.mjs';
import { createRetentionService } from '../src/backend/services/retention-service.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { encryptExistingRows } from '../src/backend/security/column-backfill.js';

const opts = postgresTestOptions();
const caseCount = async (app, who) => (await app.call(`/api/v1/households/${who.householdId}/cases`, { token: who.token })).data.cases.length;
const grantCaseRead = (app, who) => app.call('/api/v1/consents', { method: 'POST', token: who.token, body: { householdId: who.householdId, subjectAdultId: who.adultId, purpose: 'coverage_reconstruction',
  scopes: [{ resourceType: 'case', resourceId: who.caseId, action: 'read', dataCategory: 'case_summary', recipient: who.adultId }] } });
const erase = (app, path, token, confirm) => app.call(path, { method: 'POST', token, body: confirm === undefined ? {} : { confirm } });

test('erasure routes: confirmation, ownership, role and cross-household denial', opts, async t => {
  const app = await startApp(t);
  const a = await household(app, { name: 'Alpha' });
  const b = await household(app, { name: 'Bravo' });
  await ask(app, a);
  // Viewer in household A.
  const services = createBackendServices(app.database);
  const viewer = await services.households.createAdult({ displayName: 'Viewer Synthetic' });
  await services.households.addRole({ householdId: a.householdId, adultUserId: viewer.id, role: 'viewer' });
  const viewerSession = (await services.auth.issueSession({ adultUserId: viewer.id })).token;

  // No credential, wrong confirmation, foreign household.
  assert.equal((await app.call(`/api/v1/households/${a.householdId}/erasure`, { method: 'POST', body: { confirm: a.householdId } })).status, 401);
  const noConfirm = await erase(app, `/api/v1/households/${a.householdId}/erasure`, a.token);
  assert.equal(noConfirm.status, 400);
  assert.equal(noConfirm.data.error.code, 'ERASURE_CONFIRMATION_REQUIRED');
  assert.equal((await erase(app, `/api/v1/households/${a.householdId}/erasure`, a.token, 'wrong')).status, 400);
  for (const [path, id] of [[`/api/v1/households/${a.householdId}/erasure`, a.householdId], [`/api/v1/cases/${a.caseId}/erasure`, a.caseId], [`/api/v1/households/${a.householdId}/members/${a.memberId}/erasure`, a.memberId]]) {
    const foreign = await erase(app, path, b.token, id);
    assert.equal(foreign.status, 404, path);
    assert.ok(foreign.data.error.code, 'a coded error');
    assert.ok(!JSON.stringify(foreign.data).includes(a.householdId), 'a foreign caller never sees the id');
    const readOnly = await erase(app, path, viewerSession, id);
    assert.ok([403, 404].includes(readOnly.status), `viewer ${path} ${readOnly.status}`);
  }
  // Nothing was erased by the refusals.
  assert.equal(await caseCount(app, a), 1);

  // Owner erases the case: gone from reads and lists, documents removed, household stays.
  const erased = await erase(app, `/api/v1/cases/${a.caseId}/erasure`, a.token, a.caseId);
  assert.equal(erased.status, 200, JSON.stringify(erased.data));
  assert.equal(erased.data.status, 'erased');
  assert.equal(erased.data.documents.pending, 0);
  assert.equal(await caseCount(app, a), 0);
  assert.equal((await app.call(`/api/v1/cases/${a.caseId}/erasure`, { method: 'POST', token: a.token, body: { confirm: a.caseId } })).status, 404);
  assert.equal((await app.call(`/api/v1/documents/${a.documentIds[0]}`, { token: a.token })).status, 404 );
  const listed = await app.call(`/api/v1/households/${a.householdId}/cases`, { token: a.token });
  assert.deepEqual(listed.data.cases, []);
  assert.equal(Number((await app.database.one('SELECT count(*) AS n FROM document_blobs WHERE household_id = ?', [a.householdId])).n), 0);
  // B untouched.
  assert.equal(await caseCount(app, b), 1);

  // Owner erases the household: the session dies, a second call is 404, B still works.
  const household404 = await erase(app, `/api/v1/households/${a.householdId}/erasure`, a.token, a.householdId);
  assert.equal(household404.status, 200, JSON.stringify(household404.data));
  assert.equal((await app.call(`/api/v1/households/${a.householdId}`, { token: a.token })).status, 401);
  assert.equal((await app.call(`/api/v1/households/${b.householdId}`, { token: b.token })).status, 200);
  const left = await app.database.many("SELECT action FROM audit_events WHERE household_id = ? AND action LIKE '%erased%'", [a.householdId]);
  assert.ok(left.length >= 2);
});

test('member erasure over HTTP and the old delete route keep working', opts, async t => {
  const app = await startApp(t);
  const a = await household(app, { name: 'Alpha', documents: 1 });
  const kid = await app.call(`/api/v1/households/${a.householdId}/members`, { method: 'POST', token: a.token, body: { displayName: 'Kid Synthetic', memberKind: 'dependent', ageBand: '6-12' } });
  assert.equal(kid.status, 201);
  const owner = await erase(app, `/api/v1/households/${a.householdId}/members/${a.memberId}/erasure`, a.token, a.memberId);
  assert.equal(owner.status, 409);
  assert.equal(owner.data.error.code, 'MEMBER_PROTECTED');
  const gone = await erase(app, `/api/v1/households/${a.householdId}/members/${kid.data.id}/erasure`, a.token, kid.data.id);
  assert.equal(gone.status, 200, JSON.stringify(gone.data));
  const members = await app.call(`/api/v1/households/${a.householdId}/members`, { token: a.token });
  assert.equal(members.data.members.length, 1);
  assert.ok(!JSON.stringify(gone.data).includes('Kid'));
});

test('export: own household only, no bytes or text, counts-only audit; foreign ids are 404', opts, async t => {
  const app = await startApp(t);
  const a = await household(app, { name: 'Alpha' });
  const b = await household(app, { name: 'Bravo' });
  const put = await app.call(`/api/v1/cases/${a.caseId}/profile-answers`, { method: 'PUT', token: a.token, body: { answers: { city: 'Pune' } } });
  assert.equal(put.status, 200, JSON.stringify(put.data));
  const exported = await app.call(`/api/v1/households/${a.householdId}/export`, { token: a.token });
  assert.equal(exported.status, 200, JSON.stringify(exported.data));
  const text = JSON.stringify(exported.data);
  assert.equal(exported.data.household.id, a.householdId);
  assert.ok(exported.data.profileAnswers.some(answer => answer.fieldKey === 'city'), 'the stated answer is exported');
  assert.ok(exported.data.documents.length === 1 && exported.data.manifest.excluded.length > 0);
  assert.ok(!text.includes(b.householdId) && !text.includes(b.adultId) && !text.includes(b.caseId));
  assert.ok(!/token_sha256|storage_path|SYNTHETIC TEST DATA|subject_sha256/.test(text), 'no credentials, storage paths or document text');
  assert.equal((await app.call(`/api/v1/households/${a.householdId}/export`, { token: b.token })).status, 404);
  assert.equal((await app.call(`/api/v1/cases/${a.caseId}/export`, { token: b.token })).status, 404);
  assert.equal((await app.call(`/api/v1/households/${a.householdId}/members/${a.memberId}/export`, { token: b.token })).status, 404);
  assert.equal((await app.call(`/api/v1/households/${a.householdId}/export`)).status, 401);
  await grantCaseRead(app, a);
  const caseExport = await app.call(`/api/v1/cases/${a.caseId}/export`, { token: a.token });
  assert.equal(caseExport.status, 200, JSON.stringify(caseExport.data));
  assert.equal(caseExport.data.case.id, a.caseId);
  const memberExport = await app.call(`/api/v1/households/${a.householdId}/members/${a.memberId}/export`, { token: a.token });
  assert.equal(memberExport.status, 200, JSON.stringify(memberExport.data));
  const audit = await app.database.many("SELECT event_payload_json FROM audit_events WHERE action = 'data_export.generated'");
  assert.equal(audit.length, 3);
  for (const row of audit) for (const value of Object.values(JSON.parse(row.event_payload_json))) assert.equal(typeof value, 'number');
  // After erasure the export is gone with the household.
  await erase(app, `/api/v1/households/${a.householdId}/erasure`, a.token, a.householdId);
  assert.equal((await app.call(`/api/v1/households/${a.householdId}/export`, { token: a.token })).status, 401);
});

test('retention sweep: dry run by default changes nothing; apply erases only what is due and configured', opts, async t => {
  const app = await startApp(t);
  const a = await household(app, { name: 'Alpha', documents: 1 });
  const b = await household(app, { name: 'Bravo', documents: 1 });
  const services = createBackendServices(app.database);
  // Close A's case a year and a day ago.
  const old = new Date(Date.now() - 366 * 86_400_000).toISOString();
  await app.database.run(`UPDATE service_cases SET status = 'closed', closed_at = ?, updated_at = ? WHERE id = ?`, [old, old, a.caseId]);
  const sweepWith = retention => createRetentionService({ database: app.database, erasure: services.erasure, appEvents: services.appEvents, userData: services.userDataRepository, documents: services.documents, retention });
  const none = { closedCaseDays: null, inactiveHouseholdDays: null, expiredSessionDays: null, deletedDocumentTombstoneDays: null, erasureLedgerDays: null };

  const unscheduled = await sweepWith(none).sweep({ apply: true });
  assert.equal(unscheduled.rules.closedCases.scheduled, false);
  assert.equal(await caseCount(app, a), 1);

  const dry = await sweepWith({ ...none, closedCaseDays: 365 }).sweep();
  assert.equal(dry.dryRun, true);
  assert.equal(dry.rules.closedCases.candidates, 1);
  assert.equal(dry.rules.closedCases.applied, 0);
  assert.equal(await caseCount(app, a), 1);

  const applied = await sweepWith({ ...none, closedCaseDays: 365 }).sweep({ apply: true });
  assert.equal(applied.rules.closedCases.applied, 1);
  assert.equal(await caseCount(app, a), 0);
  assert.equal(await caseCount(app, b), 1);
  const rerun = await sweepWith({ ...none, closedCaseDays: 365 }).sweep({ apply: true });
  assert.equal(rerun.rules.closedCases.candidates, 0);
  assert.ok(!JSON.stringify(applied).includes(a.caseId), 'sweep reports counts only');
  const events = await app.database.many("SELECT actor_type, actor_id FROM audit_events WHERE action = 'case.erased'");
  assert.deepEqual(events.map(e => [e.actor_type, e.actor_id]), [['system', 'retention-sweep']]);

  // Inactive household rule. Activity (audit events, sessions) happened just now, so nothing is due at the real clock; with the
  // sweep's clock three days ahead and a one-day period, both households are inactive.
  const ahead = () => new Date(Date.now() + 3 * 86_400_000);
  const sweepAt = (clock, retention) => createRetentionService({ database: app.database, erasure: services.erasure, appEvents: services.appEvents, userData: services.userDataRepository, documents: services.documents, retention, clock });
  const notDue = await sweepAt(() => new Date(), { ...none, inactiveHouseholdDays: 1 }).sweep();
  assert.equal(notDue.rules.inactiveHouseholds.candidates, 0, 'recent activity keeps a household');
  const dryInactive = await sweepAt(ahead, { ...none, inactiveHouseholdDays: 1 }).sweep();
  assert.equal(dryInactive.rules.inactiveHouseholds.candidates, 2);
  assert.equal(dryInactive.rules.inactiveHouseholds.applied, 0);
  assert.equal((await app.call(`/api/v1/households/${b.householdId}`, { token: b.token })).status, 200, 'a dry run erases nothing');
  const appliedInactive = await sweepAt(ahead, { ...none, inactiveHouseholdDays: 1 }).sweep({ apply: true });
  assert.equal(appliedInactive.rules.inactiveHouseholds.applied, 2);
  assert.equal((await app.call(`/api/v1/households/${b.householdId}`, { token: b.token })).status, 401);
  assert.equal(Number((await app.database.one(`SELECT count(*) AS n FROM retention_records WHERE resource_type = 'household'`)).n), 2);
  const again = await sweepAt(ahead, { ...none, inactiveHouseholdDays: 1 }).sweep();
  assert.equal(again.rules.inactiveHouseholds.candidates, 0, 'erased households are not candidates again');
});

test('retention sweep: paymentRecords is always scheduled, reports a dry run, and deletes only orders past their retention end, by the database clock (migration 093)', opts, async t => {
  const app = await startApp(t);
  const a = await household(app, { name: 'Alpha' });
  const b = await household(app, { name: 'Bravo' });
  const services = createBackendServices(app.database);
  const none = { closedCaseDays: null, inactiveHouseholdDays: null, expiredSessionDays: null, deletedDocumentTombstoneDays: null, erasureLedgerDays: null };
  const sweep = (clock = () => new Date()) => createRetentionService({ database: app.database, erasure: services.erasure, appEvents: services.appEvents, userData: services.userDataRepository, documents: services.documents, retention: none, clock });
  const order = (who, id) => app.database.run(
    `INSERT INTO policy_slot_payments (id, household_id, adult_id, provider, order_id, amount_paise, currency, status, created_at, superseded_at)
     VALUES (?, ?, ?, 'razorpay', ?, 19900, 'INR', 'created', '2026-11-01T00:00:00.000Z', '2026-11-02T00:00:00.000Z')`, [id, who.householdId, who.adultId, `order_TEST${id}`]);
  await order(a, 'sp-sweep-a');
  await order(b, 'sp-sweep-b');
  // Household a is erased through the real path: its unpaid order is kept 30 days. Household b's live order has no retain_until.
  assert.equal((await erase(app, `/api/v1/households/${a.householdId}/erasure`, a.token, a.householdId)).status, 200);
  const retained = await app.database.one("SELECT retain_until FROM policy_slot_payments WHERE id = 'sp-sweep-a'");
  assert.ok(retained.retain_until, 'erasure stamps retain_until');

  const now = await sweep().sweep({ apply: true });
  assert.equal(now.rules.paymentRecords.scheduled, true, 'not period-configurable, so always scheduled');
  assert.equal(Number(now.rules.paymentRecords.candidates), 0);
  assert.equal(now.rules.paymentRecords.applied, 0);

  // Sweep clock 31 days ahead: the sweep decides from the database clock, so it runs without error and deletes nothing early.
  const ahead = () => new Date(Date.now() + 31 * 86_400_000);
  const dry = await sweep(ahead).sweep();
  assert.equal(dry.dryRun, true);
  assert.equal(Number(dry.rules.paymentRecords.candidates), 0, 'a skewed application clock creates no candidates');
  const skewed = await sweep(ahead).sweep({ apply: true });
  assert.equal(skewed.rules.paymentRecords.applied, 0);
  assert.equal(Number((await app.database.one("SELECT count(*) AS n FROM policy_slot_payments WHERE id = 'sp-sweep-a'")).n), 1, 'nothing is deleted early');
  // Once the retention end has really passed (owner bypass for setup only: the database stamps erased_at itself), the sweep deletes it.
  await app.database.transaction(async () => {  // one transaction: a failure rolls back, so the trigger is never left disabled
    await app.database.run('ALTER TABLE policy_slot_payments DISABLE TRIGGER policy_slot_payments_retention_update');
    await app.database.run("UPDATE policy_slot_payments SET erased_at = '2020-01-01T00:00:00.000Z', retain_until = '2020-01-31T00:00:00.000Z' WHERE id = 'sp-sweep-a'");
    await app.database.run('ALTER TABLE policy_slot_payments ENABLE TRIGGER policy_slot_payments_retention_update');
  });
  const due = await sweep().sweep();
  assert.equal(Number(due.rules.paymentRecords.candidates), 1);
  assert.equal(Number((await app.database.one("SELECT count(*) AS n FROM policy_slot_payments WHERE id = 'sp-sweep-a'")).n), 1, 'a dry run deletes nothing');
  assert.equal((await sweep().sweep({ apply: true })).rules.paymentRecords.applied, 1);
  assert.equal(Number((await app.database.one("SELECT count(*) AS n FROM policy_slot_payments WHERE id = 'sp-sweep-a'")).n), 0);
  assert.equal(Number((await app.database.one("SELECT count(*) AS n FROM policy_slot_payments WHERE id = 'sp-sweep-b'")).n), 1);
});

test('a member-role adult cannot erase a member whose case someone else opened; the owner can', opts, async t => {
  const app = await startApp(t);
  const a = await household(app, { name: 'Alpha' });
  const services = createBackendServices(app.database);
  const kid = await app.call(`/api/v1/households/${a.householdId}/members`, { method: 'POST', token: a.token, body: { displayName: 'Kid Synthetic', memberKind: 'dependent' } });
  assert.equal(kid.status, 201);
  const kidCase = await app.call('/api/v1/cases', { method: 'POST', token: a.token, body: { householdId: a.householdId, subjectMemberId: kid.data.id, triggerType: 'planned_care' } });
  assert.equal(kidCase.status, 201, JSON.stringify(kidCase.data));
  const helper = await services.households.createAdult({ displayName: 'Helper Synthetic' });
  await services.households.addRole({ householdId: a.householdId, adultUserId: helper.id, role: 'member' });
  const helperToken = (await services.auth.issueSession({ adultUserId: helper.id })).token;

  const denied = await erase(app, `/api/v1/households/${a.householdId}/members/${kid.data.id}/erasure`, helperToken, kid.data.id);
  assert.equal(denied.status, 403, JSON.stringify(denied.data));
  assert.equal(denied.data.error.code, 'ERASURE_FORBIDDEN');
  // Nothing was erased: the member is listed, the owner's two cases and the documents are intact.
  const members = await app.call(`/api/v1/households/${a.householdId}/members`, { token: a.token });
  assert.ok(members.data.members.some(member => member.id === kid.data.id));
  assert.equal(await caseCount(app, a), 2);
  assert.equal(Number((await app.database.one('SELECT count(*) AS n FROM retention_records WHERE household_id = ?', [a.householdId])).n), 0);
  assert.equal(Number((await app.database.one('SELECT count(*) AS n FROM document_blobs WHERE household_id = ?', [a.householdId])).n), 1);

  const allowed = await erase(app, `/api/v1/households/${a.householdId}/members/${kid.data.id}/erasure`, a.token, kid.data.id);
  assert.equal(allowed.status, 200, JSON.stringify(allowed.data));
  assert.equal(await caseCount(app, a), 1);
});

test('the column backfill never seals the erased-member marker, so an erased member stays hidden', opts, async t => {
  const app = await startApp(t);
  const a = await household(app, { name: 'Alpha' });
  const kid = await app.call(`/api/v1/households/${a.householdId}/members`, { method: 'POST', token: a.token, body: { displayName: 'Kid Synthetic', memberKind: 'dependent' } });
  // A scrubbed member that must stay (something still refers to it) holds the plain marker; put a member in that state.
  await app.database.run("UPDATE household_members SET display_name = '[erased]' WHERE id = ?", [kid.data.id]);
  const services = createBackendServices(app.database);
  const before = await app.database.one('SELECT display_name FROM household_members WHERE id = ?', [kid.data.id]);
  assert.equal(before.display_name, '[erased]');
  await encryptExistingRows({ database: app.database, crypto: services.columnCrypto, rotate: true });
  const after = await app.database.one('SELECT display_name FROM household_members WHERE id = ?', [kid.data.id]);
  assert.equal(after.display_name, '[erased]', 'the marker is still plain text after a sealing and rotation run');
  const members = await app.call(`/api/v1/households/${a.householdId}/members`, { token: a.token });
  assert.ok(!members.data.members.some(member => member.id === kid.data.id));
  const patched = await app.call(`/api/v1/households/${a.householdId}/members/${kid.data.id}`, { method: 'PATCH', token: a.token, body: { displayName: 'Revived Synthetic' } });
  assert.equal(patched.status, 404, 'an erased member cannot be updated or revived');
});

test('an erasure over the case cap is refused before anything changes, never reported as done', opts, async t => {
  const app = await startApp(t);
  const a = await household(app, { name: 'Alpha' });
  const kid = await app.call(`/api/v1/households/${a.householdId}/members`, { method: 'POST', token: a.token, body: { displayName: 'Kid Synthetic', memberKind: 'dependent' } });
  for (let index = 0; index < 2; index += 1) {
    const opened = await app.call('/api/v1/cases', { method: 'POST', token: a.token, body: { householdId: a.householdId, subjectMemberId: kid.data.id, triggerType: 'planned_care' } });
    assert.equal(opened.status, 201, JSON.stringify(opened.data));
  }
  const services = createBackendServices(app.database);
  services.erasure.maxCases = 1;
  const actor = { type: 'adult_user', id: a.adultId };
  const reason = 'data_subject_request';
  const grantsBefore = Number((await app.database.one('SELECT count(*) AS n FROM consent_grants WHERE household_id = ? AND revoked_at IS NULL', [a.householdId])).n);
  await assert.rejects(services.erasure.eraseHousehold({ householdId: a.householdId, actor, reason }), { code: 'ERASURE_TOO_LARGE' });
  await assert.rejects(services.erasure.eraseMember({ householdId: a.householdId, memberId: kid.data.id, actor, reason, mayEraseOthersCases: true }), { code: 'ERASURE_TOO_LARGE' });
  // Nothing was revoked, scrubbed or recorded as erased by the refusals.
  assert.equal(Number((await app.database.one('SELECT count(*) AS n FROM consent_grants WHERE household_id = ? AND revoked_at IS NULL', [a.householdId])).n), grantsBefore);
  assert.equal(Number((await app.database.one('SELECT count(*) AS n FROM retention_records WHERE household_id = ?', [a.householdId])).n), 0);
  assert.equal(await caseCount(app, a), 3);
  const members = await app.call(`/api/v1/households/${a.householdId}/members`, { token: a.token });
  assert.ok(members.data.members.some(member => member.id === kid.data.id));
});

test('export never carries free-text reasons, even from audit rows written before reasons were restricted', opts, async t => {
  const app = await startApp(t);
  const a = await household(app, { name: 'Alpha' });
  const services = createBackendServices(app.database);
  await services.audit.append({ householdId: a.householdId, actorType: 'adult_user', actorId: 'adult-legacy', action: 'consent.revoked', resourceType: 'consent_grant', resourceId: 'consent-legacy', payload: { reason: 'my brother Rohan has a hospital bill', note: 'free text with spaces' } });
  const revoke = await app.call(`/api/v1/consents/${a.questionGrantId}/revoke`, { method: 'POST', token: a.token, body: { reason: 'private reason about my divorce' } });
  assert.equal(revoke.status, 200, JSON.stringify(revoke.data));
  const exported = await app.call(`/api/v1/households/${a.householdId}/export`, { token: a.token });
  const text = JSON.stringify(exported.data);
  assert.ok(!/Rohan|hospital bill|divorce|free text/.test(text));
  const revoked = exported.data.audit.filter(event => event.action === 'consent.revoked');
  assert.equal(revoked.length, 2);
  for (const event of revoked) assert.ok(!('note' in event.payload) && (event.payload.reason === undefined || event.payload.reason === 'other'));
  assert.ok(!(await app.database.many('SELECT event_payload_json FROM audit_events')).some(row => /divorce/.test(row.event_payload_json)), 'the free text reached the audit trail');
});
