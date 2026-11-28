// Stubbed end-to-end slot purchase (ADR 0042 D6, D7, D10; Amendment A8): one household goes through upload, 402, order, payment, verify,
// a second upload, a duplicate webhook, household erasure and a replayed webhook, all over HTTP against real PostgreSQL and the in-memory
// Razorpay stub (no network, no live key). It exists so the pieces proven one by one in the payment suites are also proven to work together.
// The journey ends at erasure and replay: CoverSaath has no money-back path (ADR 0042 Amendment A8). Synthetic data only (secrets containing "not-real"). Needs PostgreSQL.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { testTempRoot as tmpdir } from './support/temp-root.mjs';
import { createRazorpayStub } from './support/razorpay-stub.mjs';
import { createApiServer } from '../src/server/server.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { createRazorpayClient } from '../src/integrations/index.js';

const opts = postgresTestOptions();
const KEY_SECRET = 'stub-secret-not-real';
const WEBHOOK_SECRET = 'stub-webhook-not-real';
const BOOTSTRAP_TOKEN = 'coversaath-payment-e2e-bootstrap-token-0001';
// Built from parts at runtime so no committed line looks like a real key id.
const TEST_KEY_ID = ['rzp', 'test', 'SYNTH1'].join('_');
const AMOUNT = 19900;

// A tiny synthetic PDF; `marker` makes each document's bytes (and so its hash) unique, so the second upload is a new policy.
function syntheticPdf(marker = randomUUID()) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >>'];
  let body = `%PDF-1.7\n% synthetic ${marker}\n`;
  const offsets = [];
  objects.forEach((object, index) => {
    offsets.push(Buffer.byteLength(body));
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xref = Buffer.byteLength(body);
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body, 'latin1');
}

async function startApp(t) {
  const { db, handle } = await freshDatabase(t);
  const directory = mkdtempSync(join(tmpdir(), 'coversaath-payment-e2e-'));
  const serviceEnv = {
    KNOWVIA_BOOTSTRAP_TOKEN: BOOTSTRAP_TOKEN, PAYMENTS_ENABLED: 'true', RAZORPAY_KEY_ID: TEST_KEY_ID, RAZORPAY_KEY_SECRET: KEY_SECRET, RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
  };
  const stub = createRazorpayStub({ keySecret: KEY_SECRET, webhookSecret: WEBHOOK_SECRET });
  const razorpayClient = createRazorpayClient({ env: serviceEnv, fetchImpl: stub.fetchImpl });
  const services = createBackendServices(db, { env: serviceEnv, razorpayClient });
  const appEnv = {
    KNOWVIA_BOOTSTRAP_TOKEN: BOOTSTRAP_TOKEN, DOCUMENT_STORAGE_PATH: join(directory, 'documents'), DOCUMENT_STORAGE_BACKEND: 'filesystem',
    DOCUMENT_ENCRYPTION_KEY_BASE64: randomBytes(32).toString('base64'), PUBLIC_HOSTS: 'pay.example.invalid',
  };
  const server = createApiServer({
    database: db, env: appEnv, backendServices: services,
    documentScanner: { mode: 'clamd', async scan() { return { status: 'clean' }; }, async ping() { return true; } },
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  const port = server.address().port;
  // node:http with a raw Buffer body, so the signed webhook bytes and the PDF bytes go out exactly as built.
  const send = (method, path, { token = null, json = null, raw = null, headers = {} } = {}) => new Promise((resolve, reject) => {
    const payload = raw ?? (json === null ? null : JSON.stringify(json));
    const request = http.request({
      host: '127.0.0.1', port, method, path,
      headers: { ...(json !== null ? { 'content-type': 'application/json' } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let body = null;
        try { body = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: response.statusCode, json: body, text });
      });
    });
    request.on('error', reject);
    if (payload) request.write(payload);
    request.end();
  });
  return { db, stub, handle, send };
}

test('e2e: a household buys a policy slot, uploads a second policy, and leaves no payment row after erasure', opts, async t => {
  const app = await startApp(t);
  const { send, stub, db } = app;
  const countRows = async (table, householdId) => Number((await db.one(`SELECT count(*) AS n FROM ${table} WHERE household_id = ?`, [householdId])).n);

  // 1. Create a household, a case and the document consent.
  const identity = await send('POST', '/api/v1/households', { token: BOOTSTRAP_TOKEN, json: { displayName: 'e2e household', owner: { displayName: 'e2e owner' } } });
  assert.equal(identity.status, 201);
  const token = identity.json.session.token;
  const householdId = identity.json.household.id;
  const adultId = identity.json.owner.id;
  const created = await send('POST', '/api/v1/cases', { token, json: { householdId, subjectMemberId: identity.json.ownerMember.id, triggerType: 'planned_care' } });
  assert.equal(created.status, 201);
  const caseId = created.json.id;
  const grant = await send('POST', '/api/v1/consents', {
    token,
    json: {
      householdId, subjectAdultId: adultId, purpose: 'document_processing',
      scopes: [
        { resourceType: 'document', action: 'collect', dataCategory: 'insurance_document' },
        { resourceType: 'case', resourceId: caseId, action: 'read', dataCategory: 'source_pack_metadata', recipient: adultId },
      ],
    },
  });
  assert.equal(grant.status, 201);
  const upload = bytes => send('POST', `/api/v1/cases/${caseId}/documents`, {
    token, raw: bytes,
    headers: {
      'content-type': 'application/pdf', 'idempotency-key': randomUUID(), 'x-document-kind': 'policy_schedule',
      'x-consent-grant-id': grant.json.id, 'x-filename': encodeURIComponent('synthetic-policy.pdf'),
    },
  });
  const slots = `/api/v1/households/${householdId}/policy-slots`;

  // 2. The first schedule upload passes (the free slot); the second is refused until a slot is paid for.
  const first = await upload(syntheticPdf('first'));
  assert.equal(first.status, 201, first.text);
  // The scan runs in the background; a schedule only fills the free slot once it is active.
  const settled = async () => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const row = await db.one("SELECT count(*) AS n FROM document_uploads WHERE household_id = ? AND document_kind = 'policy_schedule' AND lifecycle_state = 'active'", [householdId]);
      if (Number(row.n) >= 1) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail('the first schedule never became active');
  };
  await settled();
  const refused = await upload(syntheticPdf('second'));
  assert.equal(refused.status, 402);
  assert.equal(refused.json.error.code, 'PAYMENT_REQUIRED');

  // 3. Create an order, pay through the stub, verify; the second upload now passes.
  const order = await send('POST', `${slots}/orders`, { token });
  assert.equal(order.status, 201);
  assert.equal(order.json.amountPaise, AMOUNT);
  const paid = stub.pay(order.json.orderId);
  const verified = await send('POST', `${slots}/verify`, { token, json: { orderId: order.json.orderId, paymentId: paid.paymentId, signature: paid.signature } });
  assert.equal(verified.status, 200);
  assert.equal(verified.json.paid, true);
  assert.equal(verified.json.status, 'paid');
  const second = await upload(syntheticPdf('second'));
  assert.equal(second.status, 201, second.text);

  // 4. The same webhook delivered twice: the repeat answers duplicate.
  const hook = stub.signedWebhook('payment.captured', {
    payment: { entity: { id: paid.paymentId, entity: 'payment', amount: AMOUNT, currency: 'INR', status: 'captured', order_id: order.json.orderId } },
  });
  const deliver = () => send('POST', '/api/v1/payments/razorpay/webhook', { raw: hook.rawBody, headers: hook.headers });
  assert.equal((await deliver()).status, 200);
  const repeated = await deliver();
  assert.equal(repeated.status, 200);
  assert.deepEqual(repeated.json, { result: 'duplicate' });
  assert.ok(await countRows('payment_events', householdId) >= 1);
  assert.equal(await countRows('policy_slot_payments', householdId), 1);

  // 5. Household erasure leaves no payment row for the household.
  const erased = await send('POST', `/api/v1/households/${householdId}/erasure`, { token, json: { confirm: householdId } });
  assert.ok([200, 202].includes(erased.status), erased.text);
  assert.equal(await countRows('payment_events', householdId), 0);
  assert.equal(await countRows('policy_slot_payments', householdId), 0);

  // 6. The replayed body no longer matches an order: it is kept as an orphan with no household link.
  const replayed = await deliver();
  assert.equal(replayed.status, 200);
  assert.deepEqual(replayed.json, { result: 'orphan' });
  assert.equal(await countRows('payment_events', householdId), 0);
  // Nothing of the erased household survives as an orphan except the one replayed webhook step 6 just created (same provider event id).
  const orphans = await db.many('SELECT provider_event_id, order_id, payment_id FROM payment_events WHERE household_id IS NULL');
  const touching = orphans.filter(row => row.order_id === order.json.orderId || row.payment_id === paid.paymentId);
  assert.deepEqual(touching.map(row => row.provider_event_id), [hook.headers['x-razorpay-event-id']]);
});
