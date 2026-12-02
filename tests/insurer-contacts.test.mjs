import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { createInsurerContacts, INSURER_CONTACTS_TTL_MS } from '../src/backend/services/insurer-contacts.js';
import { signatureFor } from '../src/backend/services/reference-data-port.js';
import { SERVICE_ENDPOINTS } from '../src/integrations/index.js';
import { NetworkHospitalRepository } from '../src/backend/repositories/network-hospital-repository.js';

// Insurer contacts (HCM M3): fetch through the insurance-data client, cache 7 days, fail soft. Offline stubs, synthetic values only.
// The countByInsurer test needs PostgreSQL (TEST_DATABASE_URL).

const ENV_ON = { REFERENCE_DATA_ENABLED: 'true' };
const GOOD = { id: 'c1', kind: 'phone', value: '1800-000-0001', purpose: 'claims', documents: 3, source: null };
const GOOD_EMAIL = { id: 'c2', kind: 'email', value: 'claims@example.test', purpose: 'claims', documents: 1, source: null };
const BAD_PHONE = { id: 'c3', kind: 'phone', value: '98765 43210', purpose: 'claims', documents: 1, source: null };

function fakeCache(initial = {}) {
  const rows = new Map(Object.entries(initial));
  const puts = [];
  return {
    rows, puts,
    get: async key => rows.get(key) ?? null,
    put: async entry => { puts.push(entry); const row = { key: entry.key, body: entry.body, signature: entry.signature, status: 'fresh', staleAfter: new Date(Date.now() + entry.ttlMs) }; rows.set(entry.key, row); return row; },
  };
}
const stubClient = (body, { throws = false } = {}) => {
  const calls = [];
  return { calls, read: async (endpoint, params) => { calls.push({ endpoint, params }); if (throws) throw new Error('boom'); return { data: body, etag: null }; } };
};
const silent = { warn: () => {} };
const body = data => ({ insurerId: 'Ins-A', data });

test('miss fetches, filters invalid contacts, and writes the entry with a 7 day ttl and signature', async () => {
  const referenceCache = fakeCache();
  const client = stubClient(body([GOOD, GOOD_EMAIL, BAD_PHONE]));
  const contacts = await createInsurerContacts({ referenceCache, client, env: ENV_ON }).contactsFor('Ins-A');
  assert.deepEqual(contacts.map(c => c.id), ['c1', 'c2']);
  assert.deepEqual(client.calls, [{ endpoint: 'insurers.contacts', params: { insurerId: 'Ins-A' } }]);
  assert.equal(referenceCache.puts.length, 1);
  const [put] = referenceCache.puts;
  assert.equal(put.key, 'insurer-contacts:ins-a');
  assert.equal(put.ttlMs, 7 * 24 * 60 * 60 * 1000);
  assert.equal(put.ttlMs, INSURER_CONTACTS_TTL_MS);
  assert.equal(put.signature, signatureFor(put.body));
});

test('second call inside the ttl is served from the cache without a second client call', async () => {
  const referenceCache = fakeCache();
  const client = stubClient(body([GOOD]));
  const service = createInsurerContacts({ referenceCache, client, env: ENV_ON });
  await service.contactsFor('Ins-A');
  const again = await service.contactsFor('INS-a');
  assert.deepEqual(again.map(c => c.id), ['c1']);
  assert.equal(client.calls.length, 1);
});

test('cache key is the lowercase insurer id', async () => {
  const referenceCache = fakeCache();
  await createInsurerContacts({ referenceCache, client: stubClient(body([GOOD])), env: ENV_ON }).contactsFor('MiXeD-Id');
  assert.deepEqual([...referenceCache.rows.keys()], ['insurer-contacts:mixed-id']);
});

test('a cached row whose signature no longer matches is not trusted and is refetched', async () => {
  const tampered = body([GOOD]);
  const referenceCache = fakeCache({ 'insurer-contacts:ins-a': { key: 'insurer-contacts:ins-a', body: tampered, signature: 'not-the-signature', status: 'fresh', staleAfter: new Date(Date.now() + 1e9) } });
  const client = stubClient(body([GOOD_EMAIL]));
  const contacts = await createInsurerContacts({ referenceCache, client, env: ENV_ON }).contactsFor('Ins-A');
  assert.deepEqual(contacts.map(c => c.id), ['c2']);
  assert.equal(client.calls.length, 1);
});

test('client failure resolves to an empty list and never throws', async () => {
  const referenceCache = fakeCache();
  const contacts = await createInsurerContacts({ referenceCache, client: stubClient(null, { throws: true }), env: ENV_ON, logger: silent }).contactsFor('Ins-A');
  assert.deepEqual(contacts, []);
  assert.equal(referenceCache.puts.length, 0);
});

test('reference data off with no cache gives an empty list and makes no client call', async () => {
  const client = stubClient(body([GOOD]));
  const contacts = await createInsurerContacts({ referenceCache: fakeCache(), client, env: {} }).contactsFor('Ins-A');
  assert.deepEqual(contacts, []);
  assert.equal(client.calls.length, 0);
});

test('reference data off serves a stale but signed cached entry, filtered', async () => {
  const stale = body([GOOD, BAD_PHONE]);
  const referenceCache = fakeCache({ 'insurer-contacts:ins-a': { key: 'insurer-contacts:ins-a', body: stale, signature: signatureFor(stale), status: 'stale', staleAfter: new Date(0) } });
  const client = stubClient(body([]));
  const contacts = await createInsurerContacts({ referenceCache, client, env: {} }).contactsFor('Ins-A');
  assert.deepEqual(contacts.map(c => c.id), ['c1']);
  assert.equal(client.calls.length, 0);
});

test('a bad or unknown insurer id gives an empty list without cache or client use', async () => {
  const referenceCache = fakeCache();
  const client = stubClient(body([GOOD]));
  const service = createInsurerContacts({ referenceCache, client, env: ENV_ON });
  for (const bad of [undefined, null, '', '   ', 42, 'has space', '../x', 'a'.repeat(101)]) assert.deepEqual(await service.contactsFor(bad), []);
  assert.equal(client.calls.length, 0);
  assert.equal(referenceCache.rows.size, 0);
});

test('the endpoint is registered with the contacts path', () => {
  assert.ok(SERVICE_ENDPOINTS['insurers.contacts']);
  assert.deepEqual(SERVICE_ENDPOINTS['insurers.contacts'].request({ insurerId: 'ins-a' }), { path: '/v1/insurers/ins-a/contacts', query: {} });
});

test('parseInsurerContacts drops rejected contacts, ignores unknown fields and counts documents as an integer or 0', () => {
  const parsed = SERVICE_ENDPOINTS['insurers.contacts'].parse({
    insurer_id: 'ins-a', surprise: 'ignored',
    data: [
      { ...GOOD, verification: 'verified', extra: 'ignored' },
      { ...GOOD_EMAIL, id: 'c9', verification: 'rejected' },
      { ...GOOD_EMAIL, documents: 'many' },
    ],
  });
  assert.deepEqual(Object.keys(parsed).sort(), ['data', 'insurerId']);
  assert.deepEqual(parsed.data.map(c => c.id), ['c1', 'c2']);
  assert.deepEqual(Object.keys(parsed.data[0]).sort(), ['documents', 'id', 'kind', 'purpose', 'source', 'value']);
  assert.equal(parsed.data[0].documents, 3);
  assert.equal(parsed.data[1].documents, 0);
});

test('countByInsurer counts listed cashless hospitals for the insurer plus all-insurer rows and rejects a bad id', postgresTestOptions(), async t => {
  const { db } = await freshDatabase(t);
  const repo = new NetworkHospitalRepository(db);
  const row = (id, extra) => ({ id, insurerId: null, tpaId: null, name: `Fictional Hospital ${id}`, address: '1 Fictional Road', city: 'Fictional City', pincode: '990001', lat: null, lng: null, cashless: true, sourceRef: 'synthetic_test', validFrom: null, validTo: null, ...extra });
  await repo.upsertMany([
    row('a1', { insurerId: 'ins-a' }), row('a2', { insurerId: 'ins-a' }), row('a-not-cashless', { insurerId: 'ins-a', cashless: false }),
    row('a-expired', { insurerId: 'ins-a', validTo: '2000-01-01' }), row('b1', { insurerId: 'ins-b' }), row('any1'),
  ]);
  assert.equal(await repo.countByInsurer({ insurerId: 'ins-a' }), 3);
  assert.equal(await repo.countByInsurer({ insurerId: 'ins-b' }), 2);
  assert.equal(await repo.countByInsurer({ insurerId: 'ins-none' }), 1);
  for (const bad of [undefined, '', 5, 'x'.repeat(101)]) await assert.rejects(() => repo.countByInsurer({ insurerId: bad }), { code: 'HOSPITAL_REQUEST_INVALID' });
});

// ---- Memory sync (spec G3, step B3): a failed fetch serves the signed stale cache instead of nothing, and still logs the failure. ----
const capturingLogger = () => { const lines = []; return { lines, warn: line => lines.push(String(line)) }; };
const CONTACT_VALUES = [GOOD.value, GOOD_EMAIL.value, BAD_PHONE.value, '98765', '43210'];

test('stale signed cache plus reference data on plus a failing client: the filtered stale contacts, failure still logged, no contact value in the log', async () => {
  const stale = body([GOOD, BAD_PHONE, GOOD_EMAIL]);
  const referenceCache = fakeCache({ 'insurer-contacts:ins-a': { key: 'insurer-contacts:ins-a', body: stale, signature: signatureFor(stale), status: 'stale', staleAfter: new Date(0) } });
  const client = stubClient(null, { throws: true });
  const logger = capturingLogger();
  const contacts = await createInsurerContacts({ referenceCache, client, env: ENV_ON, logger }).contactsFor('Ins-A');
  assert.deepEqual(contacts.map(c => c.id), ['c1', 'c2'], 'stale contacts, invalid ones filtered');
  assert.equal(client.calls.length, 1, 'the fetch was tried');
  assert.equal(referenceCache.puts.length, 0, 'nothing written on failure');
  assert.equal(logger.lines.length, 1);
  assert.deepEqual(JSON.parse(logger.lines[0]), { event: 'insurer_contacts_fetch_failed', insurerId: 'Ins-A' });
  for (const line of logger.lines) for (const value of CONTACT_VALUES) assert.equal(line.includes(value), false, `${value} must not be logged`);
});

test('failing client with a stale row whose signature is wrong: empty list, failure logged, nothing served from the tampered row', async () => {
  const tampered = body([GOOD]);
  const referenceCache = fakeCache({ 'insurer-contacts:ins-a': { key: 'insurer-contacts:ins-a', body: tampered, signature: 'not-the-signature', status: 'stale', staleAfter: new Date(0) } });
  const logger = capturingLogger();
  const contacts = await createInsurerContacts({ referenceCache, client: stubClient(null, { throws: true }), env: ENV_ON, logger }).contactsFor('Ins-A');
  assert.deepEqual(contacts, []);
  assert.equal(logger.lines.length, 1);
  assert.match(logger.lines[0], /insurer_contacts_fetch_failed/);
  assert.equal(logger.lines[0].includes(GOOD.value), false);
});

test('failing client with no cached row: empty list and the failure is logged (unchanged)', async () => {
  const logger = capturingLogger();
  const contacts = await createInsurerContacts({ referenceCache: fakeCache(), client: stubClient(null, { throws: true }), env: ENV_ON, logger }).contactsFor('Ins-A');
  assert.deepEqual(contacts, []);
  assert.equal(logger.lines.length, 1);
});

test('a fresh signed row is still served without a client call (the fallback does not change the happy path)', async () => {
  const fresh = body([GOOD]);
  const referenceCache = fakeCache({ 'insurer-contacts:ins-a': { key: 'insurer-contacts:ins-a', body: fresh, signature: signatureFor(fresh), status: 'fresh', staleAfter: new Date(Date.now() + 1e9) } });
  const client = stubClient(null, { throws: true });
  const logger = capturingLogger();
  assert.deepEqual((await createInsurerContacts({ referenceCache, client, env: ENV_ON, logger }).contactsFor('Ins-A')).map(c => c.id), ['c1']);
  assert.equal(client.calls.length, 0);
  assert.equal(logger.lines.length, 0);
});

test('FSS contact source follows the producer shape: null or { document_sha256, page } (openapi InsurerContact)', () => {
  const sha = 'a'.repeat(64);
  const parsed = SERVICE_ENDPOINTS['insurers.contacts'].parse({ insurer_id: 'ins_1', data: [{ ...GOOD, verification: 'extracted_unverified', source: { document_sha256: sha, page: 3 } }, { ...GOOD_EMAIL, verification: 'verified', source: null }] });
  assert.deepEqual(parsed.data.map(item => item.source), [{ documentSha256: sha, page: 3 }, null]);
  assert.throws(() => SERVICE_ENDPOINTS['insurers.contacts'].parse({ insurer_id: 'ins_1', data: [{ ...GOOD, source: { document_sha256: 'not-a-sha', page: 1 } }] }));
  assert.throws(() => SERVICE_ENDPOINTS['insurers.contacts'].parse({ insurer_id: 'ins_1', data: [{ ...GOOD, source: 'free text' }] }));
});
