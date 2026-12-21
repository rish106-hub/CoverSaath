// Stubbed end-to-end slot purchase: one household goes through upload, 402, order, payment, verify,
// a second upload, a duplicate webhook, household erasure and a replayed webhook, all over HTTP against real PostgreSQL and the in-memory
// Razorpay stub (no network, no live key). It exists so the pieces proven one by one in the payment suites are also proven to work together.
// The journey ends at erasure and replay: CoverSaath has no money-back path. Synthetic data only (secrets containing "not-real"). Needs PostgreSQL.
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

test('e2e: a household buys a policy slot, uploads a second policy, and its payment record is kept, detached, after erasure', opts, async t => {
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

  // 2. A slot is a confirmed holding, and uploads not yet confirmed count against the free slot: the first and second uploads pass
  // (one policy may still be confirmed from them), the third is refused until a slot is paid for.
  const first = await upload(syntheticPdf('first'));
  assert.equal(first.status, 201, first.text);
  // The scan runs in the background; an upload only counts against the slot once it is active.
  const settled = async expected => {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const row = await db.one("SELECT count(*) AS n FROM document_uploads WHERE household_id = ? AND document_kind = 'policy_schedule' AND lifecycle_state = 'active'", [householdId]);
      if (Number(row.n) >= expected) return;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.fail(`${expected} schedule(s) never became active`);
  };
  await settled(1);
  const second = await upload(syntheticPdf('second'));
  assert.equal(second.status, 201, second.text);
  await settled(2);
  const refused = await upload(syntheticPdf('third'));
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
  const third = await upload(syntheticPdf('third'));
  assert.equal(third.status, 201, third.text);
  await settled(3);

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

  // 4b. Razorpay refunds the payment (a dashboard refund, never ours): the fact is recorded, the order is refunded, and the slot is gone, so a
  // further schedule is refused again. The three schedules already uploaded stay (nothing is deleted by a refund).
  const refundHook = stub.signedRefundWebhook('refund.processed', { orderId: order.json.orderId, paymentId: paid.paymentId, refundId: 'rfnd_TESTe2e01', amountPaise: AMOUNT });
  const refundDelivery = await send('POST', '/api/v1/payments/razorpay/webhook', { raw: refundHook.rawBody, headers: refundHook.headers });
  assert.equal(refundDelivery.status, 200);
  assert.deepEqual(refundDelivery.json, { result: 'applied' });
  const refundedRow = await db.one('SELECT status, status_rank, refunded_paise FROM policy_slot_payments WHERE household_id = ?', [householdId]);
  assert.equal(refundedRow.status, 'refunded');
  assert.equal(Number(refundedRow.status_rank), 2);
  assert.equal(Number(refundedRow.refunded_paise), AMOUNT);
  const afterRefund = await upload(syntheticPdf('fourth'));
  assert.equal(afterRefund.status, 402);
  assert.equal(afterRefund.json.error.code, 'PAYMENT_REQUIRED');

  // 5. Household erasure keeps the payment record (migration 093): detached from the adult, stamped, with a retention date.
  const eventsBefore = await countRows('payment_events', householdId);
  const erased = await send('POST', `/api/v1/households/${householdId}/erasure`, { token, json: { confirm: householdId } });
  assert.ok([200, 202].includes(erased.status), erased.text);
  assert.equal(await countRows('payment_events', householdId), eventsBefore);
  assert.equal(await countRows('policy_slot_payments', householdId), 1);
  const kept = await db.one('SELECT adult_id, erased_at, retain_until FROM policy_slot_payments WHERE household_id = ?', [householdId]);
  assert.equal(kept.adult_id, null);
  assert.ok(kept.erased_at);
  assert.ok(kept.retain_until);

  // 6. The replayed body is still a duplicate: the retained fact dedupes it, so no orphan is created.
  const replayed = await deliver();
  assert.equal(replayed.status, 200);
  assert.deepEqual(replayed.json, { result: 'duplicate' });
  assert.equal(await countRows('payment_events', householdId), eventsBefore);
});
