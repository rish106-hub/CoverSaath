import test from 'node:test';
import assert from 'node:assert/strict';
import { postgresTestOptions } from './support/pg.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { scenarioBody } from './support/household-api-harness.mjs';
import { fixture, table, startApp, scenario, uploadDocument, grantReading, readDocument } from './support/read-back-harness.mjs';

// A non-owner adult must not be shown text from a document the owner uploaded, even into a case that adult opened.
// Real application, real upload and OCR routes, local Sarvam stub, PostgreSQL. Synthetic data only, no model call.

const pgOptions = postgresTestOptions();
const MARK = '7,431';
fixture.pages = [[{ text: 'Room rent', tag: 'section-title' }, { text: `The room rent for a private room is limited to Rs ${MARK} per day.`, tag: 'paragraph' }], [{ text: 'Policy Schedule', tag: 'section-title' }, { text: table([['Room Rent', `Rs ${MARK} per day`]]), tag: 'table' }, { text: "Synthetic second page.", tag: "paragraph" }]];

async function world(t, { ownerCase = false, roles = [['member']] } = {}) {
  const app = await startApp(t, { env: { CHAT_ENABLED: 'true' } });
  const owner = await scenario(app, { read: false });
  const services = createBackendServices(app.database);
  const adult = await services.households.createAdult({ displayName: 'Member synthetic adult' });
  const row = await services.households.addMember({ householdId: owner.householdId, adultUserId: adult.id, displayName: 'Member synthetic adult' });
  // No route creates a non-owner role today, so the role is written through the repository.
  for (const [role, status] of roles) await services.households.addRole({ householdId: owner.householdId, adultUserId: adult.id, role, status });
  const token = (await services.auth.issueSession({ adultUserId: adult.id })).token;

  const opened = await app.call('/api/v1/cases', { method: 'POST', token, body: { householdId: owner.householdId, subjectMemberId: row.id, triggerType: 'planned_care' } });
  assert.equal(opened.status, 201, JSON.stringify(opened.data));
  const caseId = opened.data.id;
  const consent = await app.call('/api/v1/consents', {
    method: 'POST', token,
    body: { householdId: owner.householdId, subjectAdultId: adult.id, purpose: 'document_processing',
      scopes: [{ resourceType: 'case', resourceId: caseId, action: 'read', dataCategory: 'source_pack_metadata', recipient: adult.id }] },
  });
  assert.equal(consent.status, 201, JSON.stringify(consent.data));

  // The owner uploads into the member's case, then reads the document with the owner's own reading grant.
  const target = ownerCase ? owner.caseId : caseId;
  const documentId = await uploadDocument(app, { ...owner, caseId: target });
  const readingGrantId = await grantReading(app, owner, documentId);
  await readDocument(app, owner, documentId, readingGrantId);
  return { app, owner, member: { token, adultId: adult.id }, caseId, documentId, readingGrantId };
}

const chat = (w, token) => w.app.call(`/api/v1/households/${w.owner.householdId}/chat`, { method: 'POST', token, body: { message: 'What is the room rent limit?' } });
const assertHidden = (res, label) => assert.ok(!JSON.stringify(res.data).includes(MARK), `${label} ${res.status}: ${JSON.stringify(res.data)}`);

test('chat v0 does not show a non-owner member the owner document text', pgOptions, async t => {
  const w = await world(t);
  const res = await chat(w, w.member.token);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assertHidden(res, 'chat');
});

test('read-facts does not show a non-owner member the owner document text', pgOptions, async t => {
  const w = await world(t);
  const res = await w.app.call(`/api/v1/cases/${w.caseId}/read-facts`, { token: w.member.token });
  assert.equal(res.status, 404, JSON.stringify(res.data));
  assertHidden(res, 'read-facts');
});

test('passages does not show a non-owner member the owner document text', pgOptions, async t => {
  const w = await world(t);
  const res = await w.app.call(`/api/v1/cases/${w.caseId}/passages?q=room%20rent`, { token: w.member.token });
  assert.equal(res.status, 404, JSON.stringify(res.data));
  assertHidden(res, 'passages');
});

test('control: the owner PDF route refuses the member', pgOptions, async t => {
  const w = await world(t);
  const res = await fetch(`${w.app.base}/api/v1/documents/${w.documentId}/pdf`, { headers: { Authorization: `Bearer ${w.member.token}` } });
  assert.equal(res.status, 404);
});

test('control: after the owner revokes the reading grant, chat shows nothing from the document', pgOptions, async t => {
  const w = await world(t);
  const revoked = await w.app.call(`/api/v1/consents/${w.readingGrantId}/revoke`, { method: 'POST', token: w.owner.token, body: {} });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.data));
  const res = await chat(w, w.member.token);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assertHidden(res, 'chat after revocation');
});

test("control: a document in the owner's own case is not reachable by the member", pgOptions, async t => {
  const w = await world(t, { ownerCase: true });
  const res = await chat(w, w.member.token);
  assert.equal(res.status, 200, JSON.stringify(res.data));
  assertHidden(res, 'chat');
  for (const path of ['read-facts', 'passages?q=room%20rent']) {
    const refused = await w.app.call(`/api/v1/cases/${w.owner.caseId}/${path}`, { token: w.member.token });
    assert.ok(refused.status >= 400 && refused.status < 500, `${path} ${refused.status}`);
    assertHidden(refused, path);
  }
});

test('control: the owner still gets the text on all three routes for their own case', pgOptions, async t => {
  const w = await world(t, { ownerCase: true });
  for (const res of [await chat(w, w.owner.token),
    await w.app.call(`/api/v1/cases/${w.owner.caseId}/read-facts`, { token: w.owner.token }),
    await w.app.call(`/api/v1/cases/${w.owner.caseId}/passages?q=room%20rent`, { token: w.owner.token })]) {
    assert.equal(res.status, 200, JSON.stringify(res.data));
    assert.ok(JSON.stringify(res.data).includes(MARK), JSON.stringify(res.data));
  }
});

for (const [label, roles] of [['an operator', [['operator']]], ['a member whose owner role is revoked', [['member'], ['owner', 'revoked']]]]) {
  test(`${label} gets no owner document text on any of the three routes`, pgOptions, async t => {
    const w = await world(t, { roles });
    const talk = await chat(w, w.member.token);
    assert.equal(talk.status, 200, JSON.stringify(talk.data));
    assertHidden(talk, 'chat');
    for (const path of ['read-facts', 'passages?q=room%20rent']) {
      const res = await w.app.call(`/api/v1/cases/${w.caseId}/${path}`, { token: w.member.token });
      assert.equal(res.status, 404, JSON.stringify(res.data));
      assertHidden(res, path);
    }
  });
}

// The other routes that serve or send a case's document text. The owner gate answers before the service looks anything up,
// so the error code shows whether it ran: without it each call reaches the service and fails there, or succeeds.
const otherRoutes = (w, caseId, documentId) => [
  ['ask a question', 'CASE_NOT_FOUND', { path: `/api/v1/cases/${caseId}/questions`, method: 'POST', body: { question: 'What is the room rent limit?', consentGrantId: 'synthetic-grant' }, headers: { 'Idempotency-Key': 'synthetic-key-0001' } }],
  ['stored answer', 'CASE_NOT_FOUND', { path: `/api/v1/cases/${caseId}/questions/synthetic-answer` }],
  ['decision catalogue', 'CASE_NOT_FOUND', { path: `/api/v1/cases/${caseId}/decision-catalogue?answerId=synthetic-answer` }],
  ['coverage preview', 'CASE_NOT_FOUND', { path: `/api/v1/households/${w.owner.householdId}/coverage-preview`, method: 'POST', body: scenarioBody([{ caseId, answerId: 'synthetic-answer' }]) }],
  ['structuring result', 'DOCUMENT_NOT_FOUND', { path: `/api/v1/documents/${documentId}/structuring-runs?workflowRunId=synthetic-run` }],
  ['structuring start', 'DOCUMENT_NOT_FOUND', { path: `/api/v1/documents/${documentId}/structuring-runs`, method: 'POST', body: { workflowRunId: 'synthetic-run', consentGrantId: 'synthetic-grant' } }],
];
const send = (w, token, { path, method, body, headers }) => w.app.call(path, { method, body, headers, token });

test('a non-owner is refused on every other route that serves document text', pgOptions, async t => {
  const w = await world(t);
  const open = [];
  for (const [label, code, request] of otherRoutes(w, w.caseId, w.documentId)) {
    const res = await send(w, w.member.token, request);
    if (res.status !== 404 || res.data?.error?.code !== code) open.push(`${label}: ${res.status} ${res.data?.error?.code}`);
    assertHidden(res, label);
  }
  assert.deepEqual(open, []);
});

test('control: the owner passes that gate on their own case', pgOptions, async t => {
  const w = await world(t, { ownerCase: true });
  for (const [label, code, request] of otherRoutes(w, w.owner.caseId, w.documentId)) {
    const res = await send(w, w.owner.token, request);
    assert.notEqual(res.data?.error?.code, code, `${label}: ${JSON.stringify(res.data)}`);
  }
});
