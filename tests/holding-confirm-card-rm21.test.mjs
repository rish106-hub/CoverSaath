import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { postgresTestOptions } from './support/pg.mjs';
import { startApp, scenario, fixture } from './support/read-back-harness.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { REGISTRY_CACHE_KEY, cardUinFor } from '../src/backend/services/holding-product-service.js';
import { signatureFor } from '../src/backend/services/reference-data-port.js';
import { insurerSlugFor } from '../src/contracts/insurer-slugs.js';

// RM2.1: the setup confirm card item carries the registry UIN and the insurer slug, and nothing else. Real services and real
// detection over a synthetic registry served by a local reference stub (no network, no provider). Synthetic data only.
// Mode: HOLDINGS_ENABLED and REFERENCE_DATA_ENABLED on; the app reads the registry snapshot that importRegistry() stores.
const opts = postgresTestOptions();
const UIN_RAW = 'SYNTH-UIN-0001';
const UIN = 'SYNTHUIN0001'; // profileUin(UIN_RAW): upper case, separators removed
const BROCHURE = ['ACME HEALTH INSURANCE COMPANY LIMITED', 'Shield Plus Policy Schedule', 'Room rent limit applies as per the policy wording.'];
const KEYS = ['candidateId', 'insurerName', 'productName', 'uin', 'insurerSlug'];

const registryFor = (canonicalName, uinRaw = UIN_RAW) => ({
  insurers: [{ id: 'ins-acme', canonicalName, aliases: ['Acme Health'] }],
  products: [{ productId: 'prod-shield', insurerId: 'ins-acme', productName: 'Acme Health Shield Plus', uinRaw }],
});

function referenceStub(registry) {
  const productRow = p => ({ product_id: p.productId, insurer_id: p.insurerId, product_name: p.productName, line_of_business: 'health', uin_raw: p.uinRaw, verification_status: 'synthetic_test' });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (body, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/v1/insurers') return send({ data: registry.insurers.map(i => ({ id: i.id, canonical_name: i.canonicalName ?? '', aliases: i.aliases })), next_cursor: null });
    if (url.pathname === '/v1/products') return send({ data: registry.products.map(productRow), next_cursor: null });
    const byId = /^\/v1\/products\/([^/]+)$/.exec(url.pathname);
    if (byId) { const p = registry.products.find(item => item.productId === byId[1]); return p ? send(productRow(p)) : send({ error: { code: 'not_found' } }, 404); }
    return send({ error: { code: 'not_found' } }, 404);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

async function world(t, { canonicalName = 'Acme Health Insurance Company Limited', importRegistry = true, uinRaw = UIN_RAW } = {}) {
  const stub = await referenceStub(registryFor(canonicalName, uinRaw));
  t.after(() => new Promise(resolve => stub.server.close(resolve)));
  fixture.pages = [BROCHURE.map(text => ({ text, tag: 'paragraph' })), [{ text: 'Schedule of benefits', tag: 'paragraph' }]];
  const env = { HOLDINGS_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', REFERENCE_DATA_BASE_URL: `http://127.0.0.1:${stub.port}`, REFERENCE_DATA_API_KEY: 'test-key-not-real' };
  const app = await startApp(t, { env });
  const s = await scenario(app, { name: 'Card' });
  const foreign = await scenario(app, { name: 'Other' });
  const holdingId = `hold-${randomUUID()}`;
  const at = new Date().toISOString();
  await app.database.run("DELETE FROM job_queue WHERE kind = 'holding.detect_insurer'");
  await app.database.run('DELETE FROM policy_holdings WHERE document_id = ?', [s.documentId]);
  await app.database.run('INSERT INTO policy_holdings (id, household_id, document_id, kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [holdingId, s.householdId, s.documentId, 'retail_health', 'uploaded', at, at]);
  const services = createBackendServices(app.database, { env });
  // The reference client rejects an insurer without a name, so a nameless insurer is seeded straight into the snapshot the app reads.
  if (importRegistry && (canonicalName === '' || uinRaw !== UIN_RAW)) {
    const body = registryFor(canonicalName, uinRaw);
    await services.referenceCache.put({ key: REGISTRY_CACHE_KEY, body, signature: signatureFor(body), ttlMs: 60_000 });
  } else if (importRegistry) await services.holdingProducts.importRegistry();
  const setup = (token = s.token) => app.call(`/api/v1/holdings/${holdingId}/setup`, { token });
  return { app, s, foreign, holdingId, services, setup };
}
const candidateRows = async w => {
  return (await w.services.holdingProducts.candidates({ holding: { id: w.holdingId, householdId: w.s.householdId }, document: { id: w.s.documentId, householdId: w.s.householdId, sourceVersion: '1' }, withCardFields: true })).candidates;
};

test('a: candidate and setup item carry the registry UIN and the derived insurer slug', opts, async t => {
  const w = await world(t);
  const rows = await candidateRows(w);
  assert.equal(rows[0].uin, UIN);
  assert.equal(rows[0].insurerSlug, 'acme-health-insurance-company-limited');
  const view = (await w.setup()).data;
  assert.equal(view.step, 'confirm_policy');
  assert.equal(view.items[0].uin, UIN);
  assert.equal(view.items[0].insurerSlug, 'acme-health-insurance-company-limited');
});

test('a2: the product-candidates route body stays free of the UIN', opts, async t => {
  const w = await world(t);
  const read = await w.app.call(`/api/v1/holdings/${w.holdingId}/product-candidates`, { token: w.s.token });
  assert.equal(read.status, 200);
  assert.equal(JSON.stringify(read.data).includes('SYNTH'), false);
  assert.equal(Object.hasOwn(read.data.candidates[0], 'insurerSlug'), false);
});

test('b: an insurer without a canonical name gives a null slug, the UIN stays, status 200', opts, async t => {
  const w = await world(t, { canonicalName: '' });
  const response = await w.setup();
  assert.equal(response.status, 200);
  assert.equal(response.data.items.length, 1);
  assert.equal(response.data.items[0].insurerSlug, null);
  assert.equal(response.data.items[0].uin, UIN);
});

test('c: insurerSlugFor table', () => {
  const table = [
    ['HDFC ERGO General Insurance Co. Ltd.', 'hdfc-ergo-general-insurance-co-ltd'],
    ['  Star  Health & Allied ', 'star-health-allied'],
    ['Bajaj Allianz', 'bajaj-allianz'],
    ['Café Santé 保险 Ltd', 'cafe-sante-ltd'],
    ['a'.repeat(59) + ' b', 'a'.repeat(59)],
    ['', null], [null, null], [42, null], [undefined, null], ['保险', null], ['---', null],
  ];
  for (const [input, expected] of table) {
    const slug = insurerSlugFor(input);
    assert.equal(slug, expected, String(input));
    if (slug !== null) {
      assert.match(slug, /^[a-z0-9]+(-[a-z0-9]+)*$/);
      assert.ok(slug.length <= 60);
    }
  }
});

test('d: another household cannot read the setup view and gets no UIN', opts, async t => {
  const w = await world(t);
  const foreign = await w.setup(w.foreign.token);
  assert.ok([403, 404].includes(foreign.status), String(foreign.status));
  assert.equal(JSON.stringify(foreign.data).includes(UIN), false);
});

test('e and h: the confirm_policy view holds exactly the five item keys, no members, no sealed profile value', opts, async t => {
  const w = await world(t);
  // The owner's own sealed statement for this document: a name and a policy number that must never reach the card.
  await w.services.policyProfiles.confirm({
    householdId: w.s.householdId, documentId: w.s.documentId, adultUserId: w.s.adultId, idempotencyKey: `seed-${randomUUID()}`,
    statement: Object.freeze({ uin: UIN, insurerName: 'Ravi Verma', policyName: 'SYNTH-POL-77', expectedVersion: 0 }),
  });
  const view = (await w.setup()).data;
  assert.equal(view.step, 'confirm_policy');
  assert.deepEqual(Object.keys(view.items[0]), KEYS);
  const text = JSON.stringify(view);
  for (const secret of ['Ravi Verma', 'SYNTH-POL-77', 'Card household']) assert.equal(text.includes(secret), false, secret);
  assert.deepEqual(view.members, []);
  assert.equal(Object.hasOwn(view, 'householdMembers'), false);
});

test('f: confirm stays server-side; a client uin or insurerSlug is refused and the stored UIN is the registry one', opts, async t => {
  const w = await world(t);
  const post = body => w.app.call(`/api/v1/holdings/${w.holdingId}/confirm-product`, { method: 'POST', token: w.s.token, body, headers: { 'Idempotency-Key': `c-${randomUUID()}` } });
  for (const extra of [{ uin: 'X' }, { insurerSlug: 'x' }]) {
    const refused = await post({ candidateId: 'prod-shield', expectedVersion: 0, ...extra });
    assert.equal(refused.status, 400);
    assert.equal(refused.data.error.code, 'HOLDING_PRODUCT_INVALID');
  }
  assert.equal((await post({ candidateId: 'prod-shield', expectedVersion: 0 })).status, 200);
  const profile = await w.app.database.one('SELECT uin FROM policy_profiles WHERE household_id = ?', [w.s.householdId]);
  assert.equal(profile.uin, UIN);
});

test('g: no registry snapshot or no candidate gives an empty items list', opts, async t => {
  const noRegistry = await world(t, { importRegistry: false });
  assert.deepEqual((await noRegistry.setup()).data.items, []);
});

test('T1: the card uin is null, never an empty string, when the registry holds none or an invalid one', () => {
  // Raw registry value -> card value. Separators and case are normalised exactly as confirmProduct stores them; anything that
  // still fails ^[A-Z0-9]{8,24}$ afterwards is dropped whole, never trimmed or cut to fit.
  const table = [
    [undefined, null], [null, null], ['', null], ['   ', null], [42, null],
    ['AB12CD34EF', 'AB12CD34EF'], ['SYNTH-UIN-0001', 'SYNTHUIN0001'],
    ['AB12CD3', null], ['ABCDEFG', null], ['A'.repeat(24), 'A'.repeat(24)], ['A'.repeat(25), null],
    ['AB12CD34EF!', null], ['AB12#CD34EF', null], ['AB12CD34\u00e9', null],
  ];
  for (const [raw, expected] of table) {
    const uin = cardUinFor(raw);
    assert.equal(uin, expected, JSON.stringify(raw));
    if (uin !== null) assert.match(uin, /^[A-Z0-9]{8,24}$/);
  }
});

test('T1: a registry product with no UIN gives uin null in the setup item, never an empty string', opts, async t => {
  const w = await world(t, { uinRaw: '' });
  const response = await w.setup();
  assert.equal(response.status, 200);
  const item = response.data.items[0];
  assert.equal(item.uin, null);
  assert.deepEqual(Object.keys(item), KEYS);
  assert.equal(JSON.stringify(response.data).includes('"uin":""'), false);
});

test('T1: a registry product with an invalid UIN gives uin null in the setup item', opts, async t => {
  const w = await world(t, { uinRaw: 'AB12' });
  assert.equal((await w.setup()).data.items[0].uin, null);
});
