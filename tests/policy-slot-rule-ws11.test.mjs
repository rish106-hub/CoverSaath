// WS11 policy slot rule: a slot is an active CONFIRMED holding, and the paid-slot gate runs at upload (schedule and wording) and at
// confirm. Unit rows (S1-S4) run on stubs; database rows (R1-R11) run over HTTP against real PostgreSQL and skip without
// TEST_DATABASE_URL, like the holding and payment suites they copy from. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { PDFDocument } from 'pdf-lib';
import { postgresTestOptions } from './support/pg.mjs';
import { startApp, scenario, eventually, fixture, grantReading, readDocument } from './support/read-back-harness.mjs';
import { createRazorpayStub } from './support/razorpay-stub.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { createRazorpayClient } from '../src/integrations/index.js';
import { buildJobHandlers } from '../src/server/worker.js';
import { createPolicySlotService } from '../src/backend/services/policy-slot-service.js';
import { householdLock } from '../src/backend/database/postgres/locks.js';
import { checkSetupAnswer } from '../src/features/holding-setup/index.js';

const opts = postgresTestOptions();
const KEY_SECRET = 'stub-secret-not-real';
const WEBHOOK_SECRET = 'stub-webhook-not-real';
const TEST_KEY_ID = ['rzp', 'test', 'SYNTH1'].join('_');
const PAYMENT_ENV = { PAYMENTS_ENABLED: 'true', RAZORPAY_KEY_ID: TEST_KEY_ID, RAZORPAY_KEY_SECRET: KEY_SECRET, RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET };

// ---- unit rows (stub repository and database) ------------------------------------------------------------------------------------

function slotService({ confirmed = 0, unconfirmed = 0, paid = 0, held = false, enabled = true, database = null } = {}) {
  const calls = { confirmedCount: [] };
  const repository = {
    counts: async () => ({ paid, used: confirmed }),
    confirmedCount: async (_household, excludeHoldingId) => { calls.confirmedCount.push(excludeHoldingId); return confirmed; },
    unconfirmedCount: async () => unconfirmed,
    hasSchedule: async () => held,
  };
  const env = { ...PAYMENT_ENV, PAYMENTS_ENABLED: enabled ? 'true' : 'no' };
  const service = createPolicySlotService({ repository, access: { requireHousehold: async () => undefined }, env, database });
  return { service, calls };
}
const upload = service => service.assertCanAddSchedule({ householdId: 'h1', contentSha256: 'a'.repeat(64) });
const refusedWithPrice = { code: 'PAYMENT_REQUIRED', statusCode: 402, pricePaise: 19900 };

test('S1 upload gate: confirmed holdings plus unconfirmed uploads against 1 free slot (+ paid slots)', async () => {
  await upload(slotService({ confirmed: 0, unconfirmed: 0 }).service);
  await upload(slotService({ confirmed: 0, unconfirmed: 1 }).service);
  await assert.rejects(upload(slotService({ confirmed: 0, unconfirmed: 2 }).service), refusedWithPrice);
  await assert.rejects(upload(slotService({ confirmed: 1, unconfirmed: 0 }).service), refusedWithPrice);
  await upload(slotService({ confirmed: 1, unconfirmed: 0, paid: 1 }).service);
  await upload(slotService({ confirmed: 5, unconfirmed: 5, enabled: false }).service);
  await upload(slotService({ confirmed: 5, unconfirmed: 5, held: true }).service);
});

test('S2 confirm gate: the holding being confirmed is excluded; a second confirmed policy needs a paid slot', async () => {
  const free = slotService({ confirmed: 0 });
  await free.service.assertCanConfirm({ householdId: 'h1', holdingId: 'hold-1' });
  assert.deepEqual(free.calls.confirmedCount, ['hold-1']);
  await assert.rejects(slotService({ confirmed: 1 }).service.assertCanConfirm({ householdId: 'h1', holdingId: 'hold-2' }), refusedWithPrice);
  await slotService({ confirmed: 1, paid: 1 }).service.assertCanConfirm({ householdId: 'h1', holdingId: 'hold-2' });
  await slotService({ confirmed: 3, enabled: false }).service.assertCanConfirm({ householdId: 'h1', holdingId: 'hold-2' });
});

test('S3 confirmInSlot: one transaction under the household lock; the write does not run when the gate refuses', async () => {
  const transactions = [];
  const database = { transaction: async (fn, options) => { transactions.push(options); return fn(); } };
  const ok = slotService({ confirmed: 0, database });
  let ran = 0;
  assert.equal(await ok.service.confirmInSlot({ householdId: 'h1', holdingId: 'hold-1' }, async () => { ran += 1; return 'linked'; }), 'linked');
  assert.equal(ran, 1);
  assert.deepEqual(transactions, [{ locks: [householdLock('h1')] }]);

  const full = slotService({ confirmed: 1, database });
  await assert.rejects(full.service.confirmInSlot({ householdId: 'h1', holdingId: 'hold-2' }, async () => { ran += 1; }), refusedWithPrice);
  assert.equal(ran, 1);

  // Payments off: no gate and no transaction needed.
  const off = slotService({ confirmed: 9, enabled: false });
  assert.equal(await off.service.confirmInSlot({ householdId: 'h1', holdingId: 'hold-3' }, async () => 'linked'), 'linked');
  await assert.rejects(slotService({ confirmed: 0 }).service.confirmInSlot({ householdId: 'h1', holdingId: 'hold-4' }, async () => 'x'), TypeError);
});

test('S4 setup answer for confirm_policy: not_listed and something_else are accepted as not_listed; anything else is refused', () => {
  const state = { profileConfirmed: false };
  const check = answers => checkSetupAnswer(state, { step: 'confirm_policy', answers, inputKind: 'tap', ifMatch: 0 });
  for (const choice of ['not_listed', 'something_else']) {
    const result = check({ choice });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.answers, { choice: 'not_listed' });
  }
  const bogus = check({ choice: 'bogus' });
  assert.equal(bogus.ok, false);
  assert.equal(bogus.reason, 'choice_invalid');
  const withCandidate = check({ choice: 'not_listed', candidateId: 'cand-1' });
  assert.equal(withCandidate.ok, false);
  assert.equal(withCandidate.reason, 'candidate_invalid');
  assert.equal(check({ choice: 'confirm' }).ok, true);
});

// ---- database rows ---------------------------------------------------------------------------------------------------------------

const UIN = 'ACMHLIP25001V012526';
const SHA = 'b'.repeat(64);
const registry = {
  insurers: [{ id: 'ins-acme', canonicalName: 'Acme Health Insurance Company Limited', aliases: ['Acme Health'] }],
  products: [{ productId: 'prod-shield', insurerId: 'ins-acme', productName: 'Acme Health Shield Plus', uinRaw: UIN }],
};

// A local reference registry stub (copied in shape from tests/holding-product.test.mjs): only what confirm-product reads.
function referenceStub() {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (body, status = 200) => { res.writeHead(status, { 'content-type': 'application/json', etag: '"stub-etag"' }); res.end(JSON.stringify(body)); };
    const productRow = p => ({ product_id: p.productId, insurer_id: p.insurerId, product_name: p.productName, line_of_business: 'health', uin_raw: p.uinRaw, verification_status: 'synthetic_test' });
    if (url.pathname === '/v1/insurers') return send({ data: registry.insurers.map(i => ({ id: i.id, canonical_name: i.canonicalName, aliases: i.aliases })), next_cursor: null });
    if (url.pathname === '/v1/products') return send({ data: registry.products.map(productRow), next_cursor: null });
    const byId = /^\/v1\/products\/([^/]+)$/.exec(url.pathname);
    if (byId) { const p = registry.products.find(item => item.productId === byId[1]); return p ? send(productRow(p)) : send({ error: { code: 'not_found' } }, 404); }
    if (url.pathname === `/v1/products/by-uin/${UIN}/export`) {
      return send({
        export_version: SHA,
        product: { product_id: 'prod-shield', product_name: 'Acme Health Shield Plus', insurer_id: 'ins-acme', insurer_name: 'Acme Health Insurance Company Limited', line_of_business: 'health' },
        documents: [],
      });
    }
    return send({ error: { code: 'not_found' } }, 404);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

// One household with payments on (Razorpay stub), holdings on and the registry imported, and a first uploaded policy (an unconfirmed holding).
async function slotWorld(t, { onWarn } = {}) {
  const reference = await referenceStub();
  t.after(() => new Promise(resolve => reference.server.close(resolve)));
  const stub = createRazorpayStub({ keySecret: KEY_SECRET, webhookSecret: WEBHOOK_SECRET });
  const env = {
    HOLDINGS_ENABLED: 'true', POLICY_FACTS_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true',
    REFERENCE_DATA_BASE_URL: `http://127.0.0.1:${reference.port}`, REFERENCE_DATA_API_KEY: 'test-key-not-real', ...PAYMENT_ENV,
  };
  const razorpayClient = createRazorpayClient({ env, fetchImpl: stub.fetchImpl });
  const app = await startApp(t, { env, services: (database, serviceEnv) => createBackendServices(database, { env: serviceEnv, razorpayClient, ...(onWarn ? { onWarn } : {}) }) });
  const s = await scenario(app, { name: 'Slots' });
  const handlers = buildJobHandlers(createBackendServices(app.database, { env: app.env, razorpayClient }), app.env);
  await handlers['reference.import']({ job: { kind: 'reference.import', householdId: s.householdId, payload: { scope: 'registry' } } });
  // Confirm reads the document's first pages (a printed UIN outranks the pick), so a holding to be confirmed needs a read document.
  const holdingFor = async documentId => {
    if (documentId !== s.documentId) await readDocument(app, s, documentId, await grantReading(app, s, documentId));
    const at = new Date().toISOString();
    const holdingId = `hold-${randomUUID()}`;
    await app.database.run('DELETE FROM policy_holdings WHERE document_id = ?', [documentId]);
    await app.database.run('INSERT INTO policy_holdings (id, household_id, document_id, kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [holdingId, s.householdId, documentId, 'retail_health', 'uploaded', at, at]);
    return holdingId;
  };
  const firstHoldingId = await holdingFor(s.documentId);
  const confirm = holdingId => app.call(`/api/v1/holdings/${holdingId}/confirm-product`, {
    method: 'POST', token: s.token, body: { candidateId: 'prod-shield', expectedVersion: 0 }, headers: { 'Idempotency-Key': `confirm-${randomUUID()}` },
  });
  const slots = () => app.call(`/api/v1/households/${s.householdId}/policy-slots`, { token: s.token });
  // A new document through the real upload route (and so the gate); returns { status, documentId }.
  const uploadDocumentKind = kind => uploadViaHarness(app, s, kind);
  const payForSlot = async () => {
    const order = await app.call(`/api/v1/households/${s.householdId}/policy-slots/orders`, { method: 'POST', token: s.token });
    assert.equal(order.status, 201, JSON.stringify(order.data));
    const paid = stub.pay(order.data.orderId);
    const verified = await app.call(`/api/v1/households/${s.householdId}/policy-slots/verify`, {
      method: 'POST', token: s.token, body: { orderId: order.data.orderId, paymentId: paid.paymentId, signature: paid.signature },
    });
    assert.equal(verified.status, 200, JSON.stringify(verified.data));
  };
  return { app, s, holdingFor, firstHoldingId, confirm, slots, uploadDocumentKind, payForSlot };
}

// The harness uploader asserts 201; the gate rows need the raw status, so this posts a fresh synthetic PDF and reports it.
let pdfSeed = 9000;
async function uploadViaHarness(app, s, kind) {
  pdfSeed += 1;
  // Two pages, like the harness uploader: the stubbed OCR answers with two pages and rejects a document of any other length.
  const document = await PDFDocument.create();
  document.addPage([300 + pdfSeed, 400]);
  document.addPage([301 + pdfSeed, 401]);
  const body = Buffer.from(await document.save({ useObjectStreams: false }));
  const response = await fetch(`${app.base}/api/v1/cases/${s.caseId}/documents`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${s.token}`, 'Content-Type': 'application/pdf', 'Idempotency-Key': randomUUID(),
      'X-Document-Kind': kind, 'X-Consent-Grant-Id': s.processingGrantId, 'X-Filename': 'synthetic-policy.pdf',
    },
    body,
  });
  const json = await response.json().catch(() => null);
  if (response.status === 201) {
    await eventually(() => app.database.prepare("SELECT 1 FROM document_uploads WHERE id = ? AND lifecycle_state = 'active' AND malware_status = 'clean'").get(json.document.id));
  }
  return { status: response.status, json, documentId: json?.document?.id ?? null };
}

test('R1 one unconfirmed holding does not use the free slot', opts, async t => {
  const w = await slotWorld(t);
  const view = await w.slots();
  assert.equal(view.status, 200);
  assert.equal(view.data.used, 0);
  assert.equal(view.data.canAdd, true);
});

test('R3 a confirmed policy holds the slot until its document is deleted', opts, async t => {
  const w = await slotWorld(t);
  assert.equal((await w.confirm(w.firstHoldingId)).status, 200);
  assert.equal((await w.slots()).data.used, 1);
  assert.equal((await w.uploadDocumentKind('policy_schedule')).status, 402);
  const removed = await w.app.call(`/api/v1/documents/${w.s.documentId}`, { method: 'DELETE', token: w.s.token });
  assert.equal(removed.status, 202, JSON.stringify(removed.data));
  // Erasure of the document (and so of its holding) finishes in the background; the slot frees when it does.
  await eventually(async () => (await w.slots()).data.used === 0, { timeoutMs: 8000 });
  assert.equal((await w.uploadDocumentKind('policy_schedule')).status, 201);
});

test('R4 two unconfirmed holdings: the first confirm takes the free slot, the second needs payment', opts, async t => {
  const w = await slotWorld(t);
  const second = await w.uploadDocumentKind('policy_schedule');
  assert.equal(second.status, 201, JSON.stringify(second.json));
  const secondHoldingId = await w.holdingFor(second.documentId);
  assert.equal((await w.confirm(w.firstHoldingId)).status, 200);
  const refused = await w.confirm(secondHoldingId);
  assert.equal(refused.status, 402);
  assert.equal(refused.data.error.code, 'PAYMENT_REQUIRED');
  const row = await w.app.database.one('SELECT policy_profile_id FROM policy_holdings WHERE id = ?', [secondHoldingId]);
  assert.equal(row.policy_profile_id, null);
  const profile = await w.app.database.one('SELECT count(*) AS n FROM policy_profiles WHERE document_id = ?', [second.documentId]);
  assert.equal(Number(profile.n), 0);
});

test('R5 a wording upload after the first policy is confirmed needs a slot', opts, async t => {
  const w = await slotWorld(t);
  assert.equal((await w.confirm(w.firstHoldingId)).status, 200);
  const refused = await w.uploadDocumentKind('policy_wording');
  assert.equal(refused.status, 402);
  assert.equal(refused.json.error.code, 'PAYMENT_REQUIRED');
});

test('R6 a paid slot lets the second confirm through', opts, async t => {
  const w = await slotWorld(t);
  const second = await w.uploadDocumentKind('policy_schedule');
  assert.equal(second.status, 201);
  const secondHoldingId = await w.holdingFor(second.documentId);
  assert.equal((await w.confirm(w.firstHoldingId)).status, 200);
  assert.equal((await w.confirm(secondHoldingId)).status, 402);
  await w.payForSlot();
  assert.equal((await w.confirm(secondHoldingId)).status, 200);
});

test('R7 "not listed" on the policy step is accepted and writes no profile', opts, async t => {
  const w = await slotWorld(t);
  const before = await w.app.database.one('SELECT count(*) AS n FROM policy_profiles WHERE household_id = ?', [w.s.householdId]);
  const answered = await w.app.call(`/api/v1/holdings/${w.firstHoldingId}/setup/answers`, {
    method: 'POST', token: w.s.token, body: { step: 'confirm_policy', answers: { choice: 'not_listed' }, inputKind: 'tap', ifMatch: 0 },
  });
  assert.equal(answered.status, 200, JSON.stringify(answered.data));
  assert.equal(answered.data.step, 'confirm_policy');
  const after = await w.app.database.one('SELECT count(*) AS n FROM policy_profiles WHERE household_id = ?', [w.s.householdId]);
  assert.equal(Number(after.n), Number(before.n));
  const holding = await w.app.database.one('SELECT policy_profile_id FROM policy_holdings WHERE id = ?', [w.firstHoldingId]);
  assert.equal(holding.policy_profile_id, null);
});

test('R8 two concurrent confirms with one free slot: exactly one succeeds', opts, async t => {
  const w = await slotWorld(t);
  const second = await w.uploadDocumentKind('policy_schedule');
  assert.equal(second.status, 201);
  const secondHoldingId = await w.holdingFor(second.documentId);
  const results = await Promise.all([w.confirm(w.firstHoldingId), w.confirm(secondHoldingId)]);
  assert.deepEqual(results.map(result => result.status).sort(), [200, 402], JSON.stringify(results.map(result => result.data)));
  const confirmed = await w.app.database.one('SELECT count(*) AS n FROM policy_holdings WHERE household_id = ? AND policy_profile_id IS NOT NULL', [w.s.householdId]);
  assert.equal(Number(confirmed.n), 1);
});

test('R9 a third upload while two policy documents are unconfirmed needs payment', opts, async t => {
  const w = await slotWorld(t);
  assert.equal((await w.uploadDocumentKind('policy_schedule')).status, 201);
  const third = await w.uploadDocumentKind('policy_schedule');
  assert.equal(third.status, 402);
  assert.equal(third.json.error.code, 'PAYMENT_REQUIRED');
});

test('R10 the wording of the first policy, uploaded before the confirm, passes', opts, async t => {
  const w = await slotWorld(t);
  const wording = await w.uploadDocumentKind('policy_wording');
  assert.equal(wording.status, 201, JSON.stringify(wording.json));
});

// WS3 (B-F01) meets WS11: a printed UIN that differs from the picked product normally still confirms (as conflicting), but the slot
// gate runs before that write, so a refused confirm must leave no profile and must not count a mismatch event.
test('R11 a printed-UIN mismatch confirm with no free slot needs payment, writes no profile and counts no mismatch', opts, async t => {
  const events = [];
  const w = await slotWorld(t, { onWarn: event => events.push(event) });
  // The first document was read with the default text (no printed UIN), so its confirm takes the free slot.
  // Only the second document prints a UIN that differs from the picked product's.
  const printedElsewhere = 'ACMHLIP25001V022627';
  const defaultPages = fixture.pages;
  fixture.pages = [[{ text: 'Acme Health Insurance Company Limited', tag: 'paragraph' }, { text: `UIN: ${printedElsewhere}`, tag: 'paragraph' }], [{ text: 'Schedule of benefits', tag: 'paragraph' }]];
  t.after(() => { fixture.pages = defaultPages; });
  const second = await w.uploadDocumentKind('policy_schedule');
  assert.equal(second.status, 201, JSON.stringify(second.json));
  const secondHoldingId = await w.holdingFor(second.documentId);
  assert.equal((await w.confirm(w.firstHoldingId)).status, 200);
  const refused = await w.confirm(secondHoldingId);
  assert.equal(refused.status, 402, JSON.stringify(refused.data));
  assert.equal(refused.data.error.code, 'PAYMENT_REQUIRED');
  const profile = await w.app.database.one('SELECT count(*) AS n FROM policy_profiles WHERE document_id = ?', [second.documentId]);
  assert.equal(Number(profile.n), 0);
  assert.equal(events.filter(event => event.type === 'identity.printed_vs_confirmed_mismatch').length, 0);
  const row = await w.app.database.one('SELECT policy_profile_id FROM policy_holdings WHERE id = ?', [secondHoldingId]);
  assert.equal(row.policy_profile_id, null);
});
