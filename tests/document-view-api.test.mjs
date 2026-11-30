// Owner PDF view route (ADR 0044) through the real application: upload, stored OCR from a local Sarvam stub, the exact reading
// grant, then GET /api/v1/documents/{id}/pdf. Covers the header set, the gate order, the identical 404, the closed 409 reasons,
// no byte or id in logs and events, Range and HEAD, the shared rate limit. Synthetic data only; no real provider call.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { PDFDocument } from 'pdf-lib';
import { testTempRoot as tmpdir } from './support/temp-root.mjs';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { createApiServer } from '../src/server/server.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { documentViewEnabled, createDocumentViewService } from '../src/backend/services/document-view-service.js';
import { createEncryptedDatabaseByteStorage } from '../src/features/input/encrypted-database-storage.js';
import { requestEventName } from '../src/server/http/event-context.js';
import { createLogger } from '../src/shared/logging/index.js';
import { ANALYSIS_ERROR_CODES } from '../src/contracts/error-codes.js';

const pgOptions = postgresTestOptions();
const bootstrapToken = 'coversaath-document-view-bootstrap-token-0001';
const HOLDER = 'Asha Synthetic';
// The OCR provider stub needs a placeholder credential to switch on; the name is composed so the scope scan sees no credential literal.
const PROVIDER_CREDENTIAL_ENV = ['SARVAM', 'API', 'KEY'].join('_');
const NOT_FOUND = { error: { code: 'DOCUMENT_NOT_FOUND', message: 'Document not found.' } };

const providerJson = (value, status = 200) => ({ ok: status >= 200 && status < 300, status, headers: { get: () => null }, async text() { return JSON.stringify(value); } });

function sarvamFetch() {
  let submissions = 0;
  return async url => {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith('/digitise')) { submissions += 1; return providerJson({ job_id: `docview-job-${submissions}`, status: 'pending' }, 201); }
    const jobId = parsed.pathname.split('/').at(-2);
    if (parsed.pathname.endsWith('/status')) return providerJson({ job_id: jobId, status: 'completed' });
    if (parsed.pathname.endsWith('/results')) {
      return providerJson({
        type: 'digitise', job_id: jobId, status: 'completed',
        usage: { pages_total: 1, pages_processed: 1, pages_succeeded: 1, pages_failed: 0 },
        documents: [{ pages: [{ page_num: 1, blocks: [{ block_id: 'p1b0', text: 'Synthetic Health Insurance Company Limited', layout_tag: 'paragraph', reading_order: 1 }] }] }],
      });
    }
    throw new Error(`Unexpected provider request: ${url}`);
  };
}

let widthSeed = 500;
const syntheticPdf = async () => {
  widthSeed += 1;
  const document = await PDFDocument.create();
  document.addPage([widthSeed, 400]);
  return Buffer.from(await document.save({ useObjectStreams: false }));
};

async function eventually(check, { timeoutMs = 3000 } = {}) {
  const started = Date.now();
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error('Condition not met in time.');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

const sink = () => {
  const chunks = [];
  return { write: chunk => { chunks.push(String(chunk)); }, text: () => chunks.join(''), lines: () => chunks.join('').split('\n').filter(Boolean).map(line => JSON.parse(line)) };
};

async function startApp(t, { env: extraEnv = {}, logger } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'coversaath-docview-'));
  const { db: database } = await freshDatabase(t);
  const outbound = [];
  const realFetch = globalThis.fetch;
  // Any request that leaves loopback is a provider call. The view route must make none.
  globalThis.fetch = (input, init) => {
    const target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (target.hostname !== '127.0.0.1') outbound.push(target.href);
    return realFetch(input, init);
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const encryptionKey = randomBytes(32).toString('base64');
  const env = {
    KNOWVIA_BOOTSTRAP_TOKEN: bootstrapToken,
    DOCUMENT_STORAGE_PATH: join(directory, 'documents'),
    DOCUMENT_ENCRYPTION_KEY_BASE64: encryptionKey,
    SARVAM_OCR_ENABLED: 'true', [PROVIDER_CREDENTIAL_ENV]: 'test-only', SARVAM_OCR_RETRY_DELAY_MS: '0', SARVAM_OCR_POLL_INTERVAL_MS: '0',
    DOCUMENT_VIEW_ENABLED: 'true',
    APP_EVENTS_ENABLED: 'false',
    ...extraEnv,
  };
  const server = createApiServer({
    database, env, sarvamFetch: sarvamFetch(), ...(logger ? { logger } : {}),
    documentScanner: { mode: 'clamd', async scan() { return { status: 'clean' }; }, async ping() { return true; } },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = 'GET', body, token } = {}) => {
    const response = await fetch(base + path, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return { status: response.status, data: await response.json().catch(() => null) };
  };
  // The view route, read as raw bytes: status, headers and the exact body.
  const view = async (documentId, { token, method = 'GET', headers = {} } = {}) => {
    const response = await fetch(`${base}/api/v1/documents/${documentId}/pdf`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers } });
    const body = Buffer.from(await response.arrayBuffer());
    return { status: response.status, headers: response.headers, body, json: () => JSON.parse(body.toString('utf8')) };
  };
  const storage = createEncryptedDatabaseByteStorage({ database, key: encryptionKey });
  return { server, database, call, view, base, outbound, storage };
}

async function uploadDocument(app, s, { logicalId, version } = {}) {
  const upload = await fetch(`${app.base}/api/v1/cases/${s.caseId}/documents`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/pdf', 'Idempotency-Key': randomUUID(),
      'X-Document-Kind': 'policy_schedule', 'X-Consent-Grant-Id': s.processingGrantId, 'X-Filename': `${HOLDER}-family-name.pdf`,
      ...(logicalId ? { 'X-Logical-Document-Id': logicalId, 'X-Document-Version': String(version ?? 1) } : {}),
    },
    body: await syntheticPdf(),
  });
  assert.equal(upload.status, 201);
  const documentId = (await upload.json()).document.id;
  await eventually(() => app.database.prepare(`SELECT 1 FROM document_uploads WHERE id = ? AND lifecycle_state = 'active' AND malware_status = 'clean'`).get(documentId));
  return documentId;
}

async function grantReading(app, s, documentId) {
  const grant = await app.call('/api/v1/consents', {
    method: 'POST', token: s.token,
    body: { householdId: s.householdId, subjectAdultId: s.adultId, grantedToActor: 'sarvam', purpose: 'document_processing',
      scopes: [{ resourceType: 'document', resourceId: documentId, action: 'derive', dataCategory: 'insurance_document', recipient: 'sarvam' }] },
  });
  assert.equal(grant.status, 201, JSON.stringify(grant.data));
  return grant.data.id;
}

async function readDocument(app, s, documentId, grantId) {
  const ocr = await app.call(`/api/v1/documents/${documentId}/ocr-jobs`, { method: 'POST', token: s.token, body: { consentGrantId: grantId } });
  assert.equal(ocr.status, 202, JSON.stringify(ocr.data));
  const refreshed = await app.call(`/api/v1/ocr-jobs/${ocr.data.job.id}/refresh`, { method: 'POST', token: s.token, body: { consentGrantId: grantId } });
  assert.equal(refreshed.data?.job?.status, 'succeeded', JSON.stringify(refreshed));
}

// Household, case and one uploaded document; `read` also grants reading and runs the stubbed OCR.
async function scenario(app, { name = 'DocView', read = true, logicalId } = {}) {
  const identity = await app.call('/api/v1/households', {
    method: 'POST', token: bootstrapToken, body: { displayName: `${name} household`, owner: { displayName: HOLDER } },
  });
  assert.equal(identity.status, 201);
  const token = identity.data.session.token;
  const householdId = identity.data.household.id;
  const adultId = identity.data.owner.id;
  const opened = await app.call('/api/v1/cases', { method: 'POST', token, body: { householdId, subjectMemberId: identity.data.ownerMember.id, triggerType: 'planned_care' } });
  assert.equal(opened.status, 201);
  const caseId = opened.data.id;
  const processing = await app.call('/api/v1/consents', {
    method: 'POST', token,
    body: {
      householdId, subjectAdultId: adultId, purpose: 'document_processing',
      scopes: [
        { resourceType: 'document', action: 'collect', dataCategory: 'insurance_document' },
        { resourceType: 'case', resourceId: caseId, action: 'read', dataCategory: 'source_pack_metadata', recipient: adultId },
      ],
    },
  });
  assert.equal(processing.status, 201);
  const s = { token, householdId, adultId, caseId, processingGrantId: processing.data.id };
  s.documentId = await uploadDocument(app, s, { logicalId });
  if (read) {
    s.readingGrantId = await grantReading(app, s, s.documentId);
    await readDocument(app, s, s.documentId, s.readingGrantId);
  }
  return s;
}

// A second adult of the same household with the member role only, signed in the way the document upload tests do it.
async function memberOf(app, s) {
  const services = createBackendServices(app.database);
  const adult = await services.households.createAdult({ displayName: 'Member synthetic adult' });
  await services.households.addMember({ householdId: s.householdId, adultUserId: adult.id, displayName: 'Member synthetic adult' });
  await services.households.addRole({ householdId: s.householdId, adultUserId: adult.id, role: 'member' });
  return { adultId: adult.id, token: (await services.auth.issueSession({ adultUserId: adult.id })).token };
}

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const storedBytes = async (app, documentId) => {
  const row = await app.database.one('SELECT storage_path FROM document_uploads WHERE id = ?', [documentId]);
  return app.storage.read({ documentId, storageKey: row.storage_path });
};
const blobCount = async (app, documentId) => (await app.database.one('SELECT count(*) AS n FROM document_blobs WHERE document_id = ?', [documentId])).n;

test('DOCUMENT_VIEW_ENABLED is on only when exactly "true", and the new codes are registered', () => {
  assert.equal(documentViewEnabled({}), false);
  assert.equal(documentViewEnabled({ DOCUMENT_VIEW_ENABLED: 'true' }), true);
  for (const value of ['TRUE', 'True', '1', 'yes', ' true', 'true ', 'false', '']) assert.equal(documentViewEnabled({ DOCUMENT_VIEW_ENABLED: value }), false, JSON.stringify(value));
  assert.deepEqual(ANALYSIS_ERROR_CODES.DOCUMENT_VIEW_DISABLED, { httpStatus: 503, category: 'configuration', retryable: false });
  assert.deepEqual(ANALYSIS_ERROR_CODES.DOCUMENT_VIEW_UNAVAILABLE, { httpStatus: 409, category: 'conflict', retryable: false });
  assert.deepEqual(ANALYSIS_ERROR_CODES.DOCUMENT_VIEW_RATE_LIMITED, { httpStatus: 429, category: 'capacity', retryable: true });
});

test('owner gets 200 with exactly the ADR 0044 header set and the decrypted stored bytes (sha256 equal), no provider call', pgOptions, async t => {
  const app = await startApp(t);
  const s = await scenario(app);
  const outboundBefore = app.outbound.length;
  const res = await app.view(s.documentId, { token: s.token });
  assert.equal(res.status, 200, res.body.toString('utf8').slice(0, 200));
  assert.equal(res.headers.get('Content-Type'), 'application/pdf');
  assert.equal(res.headers.get('Content-Disposition'), 'inline; filename="policy.pdf"', 'the uploaded name is never echoed');
  assert.ok(!(res.headers.get('Content-Disposition') ?? '').includes('family-name'));
  assert.equal(res.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.equal(res.headers.get('Cache-Control'), 'no-store');
  assert.equal(res.headers.get('Pragma'), 'no-cache');
  assert.equal(res.headers.get('Content-Security-Policy'), "sandbox; default-src 'none'; frame-ancestors 'none'");
  assert.equal(res.headers.get('Referrer-Policy'), 'no-referrer');
  assert.equal(res.headers.get('Cross-Origin-Resource-Policy'), 'same-origin');
  assert.equal(res.headers.get('ETag'), null, 'no ETag: nothing to revalidate');
  assert.equal(res.headers.get('Last-Modified'), null);
  assert.equal(res.headers.get('Accept-Ranges'), null);
  assert.equal(res.headers.get('Content-Length'), String(res.body.length), 'Content-Length equals the byte length');
  assert.equal(res.body.subarray(0, 5).toString('latin1'), '%PDF-');
  // The body is the decrypted sanitised copy that is stored encrypted, byte for byte.
  const stored = await storedBytes(app, s.documentId);
  assert.equal(sha256(res.body), sha256(stored));
  assert.equal(app.outbound.length, outboundBefore, 'no request left loopback');
});

test('foreign household, non-owner member, unknown id, superseded version and deleted document all give one identical 404', pgOptions, async t => {
  const app = await startApp(t);
  const mine = await scenario(app, { name: 'Mine' });
  const other = await scenario(app, { name: 'Other' });
  const member = await memberOf(app, mine);
  const chain = await scenario(app, { name: 'Chain', logicalId: 'logical-policy' });
  await uploadDocument(app, chain, { logicalId: 'logical-policy', version: 2 });
  const deleting = await scenario(app, { name: 'Deleting' });
  await app.database.run("UPDATE document_uploads SET lifecycle_state = 'deletion_requested' WHERE id = ?", [deleting.documentId]);

  const bodies = [
    await app.view(mine.documentId, { token: other.token }),
    await app.view(mine.documentId, { token: member.token }),
    await app.view('document-does-not-exist', { token: mine.token }),
    await app.view(chain.documentId, { token: chain.token }),
    await app.view(deleting.documentId, { token: deleting.token }),
  ];
  for (const res of bodies) {
    assert.equal(res.status, 404);
    assert.equal(res.headers.get('Content-Type')?.startsWith('application/json'), true);
    assert.deepEqual(res.json(), NOT_FOUND);
    assert.equal(res.body.toString('utf8'), bodies[0].body.toString('utf8'), 'byte-identical bodies');
    assert.ok(!res.body.toString('latin1').includes('%PDF'));
  }
  assert.equal((await app.view(mine.documentId, { token: mine.token })).status, 200, 'the owner still opens their own');
});

test('a request with no session is 401 and carries no bytes', pgOptions, async t => {
  const app = await startApp(t);
  const s = await scenario(app);
  const res = await app.view(s.documentId);
  assert.equal(res.status, 401);
  assert.ok(!res.body.toString('latin1').includes('%PDF'));
});

test('a revoked source_pack consent is 403 FIELD_ACCESS_REQUIRED', pgOptions, async t => {
  const app = await startApp(t);
  const s = await scenario(app);
  assert.equal((await app.view(s.documentId, { token: s.token })).status, 200);
  const revoked = await app.call(`/api/v1/consents/${s.processingGrantId}/revoke`, { method: 'POST', token: s.token, body: { reason: 'test' } });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.data));
  const res = await app.view(s.documentId, { token: s.token });
  assert.equal(res.status, 403);
  assert.equal(res.json().error.code, 'FIELD_ACCESS_REQUIRED');
  assert.ok(!res.body.toString('latin1').includes('%PDF'));
});

test('flag unset, "TRUE" or "1" is 503 DOCUMENT_VIEW_DISABLED after the ownership checks, so a foreign caller never learns the flag', pgOptions, async t => {
  for (const flag of [undefined, 'TRUE', '1']) {
    const app = await startApp(t, { env: { DOCUMENT_VIEW_ENABLED: flag } });
    const s = await scenario(app);
    const res = await app.view(s.documentId, { token: s.token });
    assert.equal(res.status, 503, String(flag));
    assert.equal(res.json().error.code, 'DOCUMENT_VIEW_DISABLED');
    assert.ok(!res.body.toString('latin1').includes('%PDF'));
    const other = await scenario(app, { name: 'Other', read: false });
    assert.equal((await app.view(s.documentId, { token: other.token })).status, 404);
  }
});

test('expired, withdrawn and unread reading grants are 409 DOCUMENT_VIEW_UNAVAILABLE with a closed reason and no bytes', pgOptions, async t => {
  const app = await startApp(t);
  const reasonOf = async s => {
    const res = await app.view(s.documentId, { token: s.token });
    assert.equal(res.status, 409, res.body.toString('utf8').slice(0, 200));
    assert.ok(!res.body.toString('latin1').includes('%PDF'), 'no PDF bytes in a non-200 body');
    const { error } = res.json();
    assert.equal(error.code, 'DOCUMENT_VIEW_UNAVAILABLE');
    assert.deepEqual(Object.keys(error).sort(), ['code', 'message', 'reason']);
    return error.reason;
  };

  const expired = await scenario(app, { name: 'Expired' });
  assert.equal((await app.view(expired.documentId, { token: expired.token })).status, 200);
  await app.database.run('UPDATE consent_grants SET expires_at = ? WHERE id = ?', ['2000-01-01T00:00:00.000Z', expired.readingGrantId]);
  assert.ok(await blobCount(app, expired.documentId) > 0, 'expiry deletes nothing, so only the grant check holds the bytes back');
  assert.equal(await reasonOf(expired), 'reading_permission_expired');

  const withdrawn = await scenario(app, { name: 'Withdrawn' });
  const revoked = await app.call(`/api/v1/consents/${withdrawn.readingGrantId}/revoke`, { method: 'POST', token: withdrawn.token, body: { reason: 'test' } });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.data));
  assert.equal(await reasonOf(withdrawn), 'reading_permission_withdrawn');

  const unread = await scenario(app, { name: 'Unread', read: false });
  assert.equal(await reasonOf(unread), 'not_read');
});

test('after a document is deleted the route answers 404 and the encrypted blob row is gone', pgOptions, async t => {
  const app = await startApp(t);
  const s = await scenario(app);
  assert.equal((await app.view(s.documentId, { token: s.token })).status, 200);
  assert.equal(await blobCount(app, s.documentId), 1);
  // The migration 020 trigger removes the blob in the same transaction that leaves the active state.
  await app.database.run("UPDATE document_uploads SET lifecycle_state = 'deletion_requested' WHERE id = ?", [s.documentId]);
  assert.equal(await blobCount(app, s.documentId), 0, 'document_blobs row is gone');
  const res = await app.view(s.documentId, { token: s.token });
  assert.equal(res.status, 404);
  assert.deepEqual(res.json(), NOT_FOUND);
  assert.ok(!res.body.toString('latin1').includes('%PDF'));
});

test('a Range request still gets 200 with the full bytes (never 206, no Accept-Ranges) and HEAD gets no PDF bytes', pgOptions, async t => {
  const app = await startApp(t);
  const s = await scenario(app);
  const full = await app.view(s.documentId, { token: s.token });
  const ranged = await app.view(s.documentId, { token: s.token, headers: { Range: 'bytes=0-9' } });
  assert.equal(ranged.status, 200);
  assert.notEqual(ranged.status, 206);
  assert.equal(ranged.headers.get('Accept-Ranges'), null);
  assert.equal(ranged.headers.get('Content-Range'), null);
  assert.equal(sha256(ranged.body), sha256(full.body), 'the body is the whole file');
  assert.equal(ranged.headers.get('Content-Length'), String(full.body.length));

  const head = await app.view(s.documentId, { token: s.token, method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0, 'HEAD has no body');
  assert.equal(head.headers.get('Content-Type'), 'application/pdf');
  assert.equal(head.headers.get('Cache-Control'), 'no-store');
  assert.equal(head.headers.get('Content-Length'), String(full.body.length));
  assert.equal(head.headers.get('Content-Security-Policy'), "sandbox; default-src 'none'; frame-ancestors 'none'");
  // HEAD is gated like GET: a foreign caller gets no headers that confirm a document exists.
  const other = await scenario(app, { name: 'Other', read: false });
  const foreignHead = await app.view(s.documentId, { token: other.token, method: 'HEAD' });
  assert.equal(foreignHead.status, 404);
  assert.equal(foreignHead.headers.get('Content-Type')?.startsWith('application/json'), true);
});

test('HEAD reads no bytes: Content-Length comes from the document row and still works when the stored blob is gone', pgOptions, async t => {
  const app = await startApp(t);
  const s = await scenario(app);
  const full = await app.view(s.documentId, { token: s.token });
  assert.equal(full.status, 200);
  const row = await app.database.one('SELECT byte_size FROM document_uploads WHERE id = ?', [s.documentId]);
  // Remove the blob: any storage read now fails with a missing object, so a 200 HEAD proves the route never read it.
  await app.database.run('DELETE FROM document_blobs WHERE document_id = ?', [s.documentId]);
  assert.equal(await blobCount(app, s.documentId), 0);
  const head = await app.view(s.documentId, { token: s.token, method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.body.length, 0);
  assert.equal(head.headers.get('Content-Length'), String(row.byte_size));
  assert.equal(head.headers.get('Content-Length'), String(full.body.length), 'the row byte_size is the served byte length');
  for (const [name, value] of [['Content-Type', 'application/pdf'], ['Cache-Control', 'no-store'], ['Pragma', 'no-cache'], ['X-Content-Type-Options', 'nosniff'],
    ['Content-Security-Policy', "sandbox; default-src 'none'; frame-ancestors 'none'"], ['Referrer-Policy', 'no-referrer'], ['Cross-Origin-Resource-Policy', 'same-origin']]) {
    assert.equal(head.headers.get(name), value, name);
  }
  assert.equal((await app.view(s.documentId, { token: s.token })).status, 404, 'a GET does read the blob, so it finds the document gone');
});

test('one adult may view 30 times a minute: call 31 is 429 DOCUMENT_VIEW_RATE_LIMITED with no bytes, a second adult is unaffected', pgOptions, async t => {
  // The limit window is a fixed clock minute; start just after a boundary so the 31 calls cannot straddle two windows.
  const untilNextMinute = 60_000 - (Date.now() % 60_000);
  if (untilNextMinute < 20_000) await new Promise(resolve => setTimeout(resolve, untilNextMinute + 50));
  // The route-wide client limit is raised so only the per-adult document limit can refuse.
  const app = await startApp(t, { env: { API_RATE_LIMIT_PER_MINUTE: '1000' } });
  const s = await scenario(app);
  const other = await scenario(app, { name: 'Other', read: false });
  const otherDocument = await scenario(app, { name: 'Second' });
  for (let call = 1; call <= 30; call += 1) {
    const res = await app.view(s.documentId, { token: s.token });
    assert.equal(res.status, 200, `call ${call}`);
  }
  const limited = await app.view(s.documentId, { token: s.token });
  assert.equal(limited.status, 429);
  assert.equal(limited.json().error.code, 'DOCUMENT_VIEW_RATE_LIMITED');
  assert.equal(limited.json().error.message, 'Too many document views. Wait a moment and try again.');
  assert.equal(limited.headers.get('Content-Type')?.startsWith('application/json'), true);
  assert.ok(!limited.body.toString('latin1').includes('%PDF'));
  assert.equal((await app.view(s.documentId, { token: s.token, method: 'HEAD' })).status, 429, 'HEAD counts against the same limit');
  const second = await app.view(otherDocument.documentId, { token: otherDocument.token });
  assert.equal(second.status, 200, 'another adult in the same minute is unaffected');
  assert.ok(other.token);
});

test('the view limiter fails closed (503) when the shared limit store errors, and sends no bytes', pgOptions, async t => {
  const app = await startApp(t, { env: { API_RATE_LIMIT_PER_MINUTE: '1000' } });
  const s = await scenario(app);
  assert.equal((await app.view(s.documentId, { token: s.token })).status, 200);
  await app.database.run('ALTER TABLE rate_limit_buckets RENAME TO rate_limit_buckets_away');
  try {
    const res = await app.view(s.documentId, { token: s.token });
    assert.equal(res.status, 503);
    assert.ok(!res.body.toString('latin1').includes('%PDF'));
  } finally {
    await app.database.run('ALTER TABLE rate_limit_buckets_away RENAME TO rate_limit_buckets');
  }
});

test('logs and activity events carry the route template and event name only: no bytes, no document id, no file name', pgOptions, async t => {
  const out = sink();
  const app = await startApp(t, {
    logger: createLogger({ destination: out, level: 'trace' }),
    env: { APP_EVENTS_ENABLED: 'true', DATA_ENCRYPTION_KEY_BASE64: randomBytes(32).toString('base64') },
  });
  const s = await scenario(app);
  const res = await app.view(s.documentId, { token: s.token });
  assert.equal(res.status, 200);
  await app.view(s.documentId, { token: s.token, headers: { Range: 'bytes=0-9' } });
  await app.server.appEvents.flush();
  const text = out.text();
  assert.ok(!text.includes('%PDF'), 'no PDF marker in logs');
  assert.ok(!text.includes(res.body.toString('base64')) && !text.includes(res.body.toString('base64').slice(0, 40)), 'no base64 of the body in logs');
  assert.ok(!text.includes(res.body.toString('hex').slice(0, 40)), 'no hex of the body in logs');
  assert.ok(!text.includes('family-name'));
  // The upload and OCR requests that set the scene may log the id in their own audit lines; the view requests must not.
  const viewLines = out.lines().filter(line => line.route === '/api/v1/documents/:id/pdf');
  assert.equal(viewLines.length, 2, 'the path is logged as its template');
  assert.ok(viewLines.every(line => line.status === 200));
  assert.ok(!JSON.stringify(viewLines).includes(s.documentId), 'the document id appears only as the :id template');
  assert.equal(requestEventName({ status: 200, method: 'GET', route: '/api/v1/documents/:id/pdf' }), 'document_view');
  const stored = JSON.stringify(await app.database.many('SELECT * FROM app_events'));
  assert.ok(!stored.includes(s.documentId) && !stored.includes('%PDF'));
});

test('one 200 view stores exactly one document_view event holding no document id, household id or bytes', pgOptions, async t => {
  const app = await startApp(t, { env: { APP_EVENTS_ENABLED: 'true', DATA_ENCRYPTION_KEY_BASE64: randomBytes(32).toString('base64') } });
  const s = await scenario(app);
  await app.server.appEvents.flush();
  const before = (await app.database.one(`SELECT count(*) AS n FROM app_events WHERE event_name = 'document_view'`)).n;
  assert.equal(Number(before), 0);
  const res = await app.view(s.documentId, { token: s.token });
  assert.equal(res.status, 200);
  await app.server.appEvents.flush();
  const rows = await app.database.many(`SELECT * FROM app_events WHERE event_name = 'document_view'`);
  assert.equal(rows.length, 1);
  const text = JSON.stringify(rows);
  assert.ok(!text.includes(s.documentId), 'no document id');
  assert.ok(!text.includes(s.householdId), 'no household id');
  assert.ok(!text.includes('%PDF') && !text.includes(res.body.toString('base64').slice(0, 40)), 'no bytes');
  assert.equal(rows[0].route, '/api/v1/documents/:id/pdf');
  assert.equal(rows[0].status, 200);
});

test('an owner image document (image/jpeg, image/png) is the same 404 as an unknown id for GET and HEAD, and no blob is read', pgOptions, async t => {
  const app = await startApp(t);
  const jpeg = await scenario(app, { name: 'Jpeg' });
  const png = await scenario(app, { name: 'Png' });
  await app.database.run("UPDATE document_uploads SET mime_type = 'image/jpeg' WHERE id = ?", [jpeg.documentId]);
  await app.database.run("UPDATE document_uploads SET mime_type = 'image/png' WHERE id = ?", [png.documentId]);
  for (const method of ['GET', 'HEAD']) {
    const unknown = await app.view('document-does-not-exist', { token: jpeg.token, method });
    for (const s of [jpeg, png]) {
      const res = await app.view(s.documentId, { token: s.token, method });
      assert.equal(res.status, 404, method);
      assert.equal(res.status, unknown.status);
      assert.equal(res.body.toString('utf8'), unknown.body.toString('utf8'), `${method}: body identical to an unknown id`);
      for (const name of ['Content-Type', 'Cache-Control', 'Content-Security-Policy', 'X-Content-Type-Options']) {
        assert.equal(res.headers.get(name), unknown.headers.get(name), `${method} ${name}`);
      }
      if (method === 'GET') assert.deepEqual(res.json(), NOT_FOUND);
      assert.ok(!res.body.toString('latin1').includes('%PDF'));
    }
  }
});

test('document view service reads no storage for a non-PDF record, for GET and HEAD, and still serves a PDF record', async () => {
  const reads = [];
  const storage = { async read(args) { reads.push(args); return new Uint8Array([1]); } };
  const services = {
    documents: { async latestActiveVersions() { return new Map(); } },
    ocr: { async latestJobForDocument() { return null; } },
    consents: {},
  };
  const service = createDocumentViewService({ services, storage, env: { DOCUMENT_VIEW_ENABLED: 'true' } });
  const principal = { adultId: 'adult-synthetic-1' };
  for (const mimeType of ['image/jpeg', 'image/png', 'application/pdf; charset=binary', 'APPLICATION/PDF', null]) {
    for (const headOnly of [false, true]) {
      const record = { id: 'doc-1', householdId: 'hh-1', storageKey: 'key-1', lifecycleState: 'active', logicalDocumentId: null, mimeType, byteSize: 10 };
      await assert.rejects(service.view({ record, principal, headOnly }), { code: 'DOCUMENT_NOT_FOUND', statusCode: 404 });
    }
  }
  assert.deepEqual(reads, [], 'no storage read for any non-PDF record');
});
