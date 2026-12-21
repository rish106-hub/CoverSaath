import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { postgresTestOptions } from './support/pg.mjs';
import { startApp, scenario, fixture } from './support/read-back-harness.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { buildJobHandlers } from '../src/server/worker.js';
import { printedUinRelation } from '../src/features/policy-identification/index.js';
import { detectInsurerMatches, detectInsurerCandidates, printedUinsIn } from '../src/features/insurer-detection/index.js';

// B-F01: confirm compares the UIN printed on the owner's document with the picked product's UIN. Everything is invented ("Xyz Health").
const opts = postgresTestOptions();
const V08 = 'XYZHLIP26058V082526';
const V06 = 'XYZHLIP26058V062324'; // printed on the document, not in the registry
const OTHER = 'XYZHLIP25002V012526';

const registry = {
  insurers: [{ id: 'ins-xyz', canonicalName: 'Xyz Health Insurance Company Limited', aliases: [] }],
  products: [
    { productId: 'prod-v08', insurerId: 'ins-xyz', productName: 'Xyz Family Shield', uinRaw: V08 },
    { productId: 'prod-other', insurerId: 'ins-xyz', productName: 'Xyz Basic Care', uinRaw: OTHER },
  ],
};
const textWith = printed => `Xyz Health Insurance Company Limited\nXyz Family Shield\n${printed ? `UIN: ${printed}` : 'Schedule of benefits'}`;

// ---- pure rows ----------------------------------------------------------------------------------------------------------------

test('P1-P4: printedUinRelation compares normalised UINs', () => {
  assert.equal(printedUinRelation([V08], V08), 'equal');
  assert.equal(printedUinRelation([V06], V08), 'different');
  assert.equal(printedUinRelation([], V08), 'absent');
  assert.equal(printedUinRelation(['xyzhlip26058v082526'], 'XYZ/HLIP-26058V082526'), 'equal');
});

test('P5-P7: detection carries printed UINs and uinMatched; the plain wrapper keeps its four keys', () => {
  const mismatch = detectInsurerMatches({ text: textWith(V06), registry });
  assert.equal(mismatch.candidates[0].candidateId, 'prod-v08');
  assert.equal(mismatch.candidates[0].uinMatched, false);
  assert.deepEqual(mismatch.printedUins, [V06]);
  const match = detectInsurerMatches({ text: textWith(V08), registry });
  assert.equal(match.candidates[0].candidateId, 'prod-v08');
  assert.ok(match.candidates.every(candidate => candidate.uinMatched === true));
  for (const item of detectInsurerCandidates({ text: textWith(V06), registry })) {
    assert.deepEqual(Object.keys(item).sort(), ['candidateId', 'insurerName', 'productName', 'rank']);
  }
});

// ---- database rows ------------------------------------------------------------------------------------------------------------

function referenceStub() {
  const productRow = p => ({ product_id: p.productId, insurer_id: p.insurerId, product_name: p.productName, line_of_business: 'health', uin_raw: p.uinRaw, verification_status: 'synthetic_test' });
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const send = (body, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (url.pathname === '/v1/insurers') return send({ data: registry.insurers.map(i => ({ id: i.id, canonical_name: i.canonicalName, aliases: i.aliases })), next_cursor: null });
    if (url.pathname === '/v1/products') return send({ data: registry.products.map(productRow), next_cursor: null });
    const byId = /^\/v1\/products\/([^/]+)$/.exec(url.pathname);
    if (byId) { const p = registry.products.find(item => item.productId === byId[1]); return p ? send(productRow(p)) : send({ error: { code: 'not_found' } }, 404); }
    return send({ error: { code: 'not_found' } }, 404);
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port })));
}

async function world(t, printed, { filler = false } = {}) {
  const stub = await referenceStub();
  t.after(() => new Promise(resolve => stub.server.close(resolve)));
  // `filler` pushes the printed UIN past the 60_000-character detection bound.
  const lines = filler ? [...textWith(null).split('\n').slice(0, 2), 'filler '.repeat(9000), `UIN: ${printed}`] : textWith(printed).split('\n');
  fixture.pages = [lines.map(text => ({ text, tag: 'paragraph' })), [{ text: 'Schedule of benefits', tag: 'paragraph' }]];
  const env = {
    HOLDINGS_ENABLED: 'true', POLICY_FACTS_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true',
    REFERENCE_DATA_BASE_URL: `http://127.0.0.1:${stub.port}`, REFERENCE_DATA_API_KEY: 'test-key-not-real',
  };
  const events = [];
  const app = await startApp(t, { env, services: (database, serviceEnv) => createBackendServices(database, { env: serviceEnv, onWarn: event => events.push(event) }) });
  const s = await scenario(app, { name: 'Holding' });
  const holdingId = `hold-${randomUUID()}`;
  const at = new Date().toISOString();
  await app.database.run("DELETE FROM job_queue WHERE kind = 'holding.detect_insurer'");
  await app.database.run('DELETE FROM policy_holdings WHERE document_id = ?', [s.documentId]);
  await app.database.run('INSERT INTO policy_holdings (id, household_id, document_id, kind, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [holdingId, s.householdId, s.documentId, 'retail_health', 'uploaded', at, at]);
  const services = createBackendServices(app.database, { env });
  const handlers = buildJobHandlers(services, env);
  await handlers['reference.import']({ job: { kind: 'reference.import', householdId: s.householdId, payload: { scope: 'registry' } } });
  const confirm = (candidateId, expectedVersion, key = `confirm-${randomUUID()}`) => app.call(`/api/v1/holdings/${holdingId}/confirm-product`, {
    method: 'POST', token: s.token, body: { candidateId, expectedVersion }, headers: { 'Idempotency-Key': key },
  });
  const profile = () => app.database.one('SELECT * FROM policy_profiles WHERE household_id = ?', [s.householdId]);
  const productImports = () => app.database.many("SELECT id FROM job_queue WHERE kind = 'reference.import' AND payload_json LIKE '%product%'");
  const audit = async () => JSON.parse((await app.database.one("SELECT event_payload_json FROM audit_events WHERE action = 'policy_profile.confirmed' ORDER BY occurred_at DESC LIMIT 1")).event_payload_json);
  const cardRows = async withCardFields => {
    const document = await app.database.one('SELECT id, source_version FROM document_uploads WHERE id = ?', [s.documentId]);
    const read = await services.holdingProducts.candidates({ holding: { id: holdingId, householdId: s.householdId }, document: { id: document.id, householdId: s.householdId, sourceVersion: document.source_version }, adultUserId: s.adultId, withCardFields });
    return read.candidates;
  };
  const pipelineJobs = () => app.database.many("SELECT kind FROM job_queue WHERE kind LIKE 'holding.%' AND kind <> 'holding.detect_insurer' ORDER BY kind");
  return { app, s, holdingId, events, cardRows, pipelineJobs, confirm, profile, productImports, audit };
}
const mismatchEvents = events => events.filter(event => event.type === 'identity.printed_vs_confirmed_mismatch');

test('D1: a different printed UIN is stored as conflicting, with no names and no reference import', opts, async t => {
  const w = await world(t, V06);
  const result = await w.confirm('prod-v08', 0);
  assert.equal(result.status, 200);
  const row = await w.profile();
  assert.equal(row.uin, null);
  assert.equal(row.uin_state, 'conflicting');
  assert.notEqual(row.insurer_state, 'reported');
  assert.notEqual(row.policy_name_state, 'reported');
  assert.equal((await w.productImports()).length, 0);
  assert.deepEqual(await w.audit(), { fields: [], version: 1, basis: 'none' });
  // T3: the holding still moves on and the pipeline starts (it cannot fetch wording: no names were reported).
  assert.equal((await w.app.database.one('SELECT status FROM policy_holdings WHERE id = ?', [w.holdingId])).status, 'product_reported');
  assert.deepEqual((await w.pipelineJobs()).map(job => job.kind), ['holding.fetch_reference', 'holding.parse_own_pdf']);
  assert.deepEqual(mismatchEvents(w.events), [{ type: 'identity.printed_vs_confirmed_mismatch', count: 1 }]);
});

test('D2: the printed UIN equals the pick: reported, one import, basis uin, no mismatch event', opts, async t => {
  const w = await world(t, V08);
  assert.equal((await w.confirm('prod-v08', 0)).status, 200);
  const row = await w.profile();
  assert.deepEqual([row.uin, row.uin_state, row.insurer_state, row.policy_name_state], [V08, 'reported', 'reported', 'reported']);
  assert.equal((await w.productImports()).length, 1);
  assert.equal((await w.audit()).basis, 'uin');
  assert.equal(mismatchEvents(w.events).length, 0);
});

test('D3: no UIN printed: reported by name, import queued, basis name', opts, async t => {
  const w = await world(t, null);
  assert.equal((await w.confirm('prod-v08', 0)).status, 200);
  assert.equal((await w.profile()).uin_state, 'reported');
  assert.equal((await w.productImports()).length, 1);
  assert.equal((await w.audit()).basis, 'name');
});

test('D4: a later pick that disagrees with the printed UIN never overwrites a reported profile', opts, async t => {
  const w = await world(t, V08);
  assert.equal((await w.confirm('prod-v08', 0)).status, 200);
  const before = await w.profile();
  const second = await w.confirm('prod-other', 1);
  assert.equal(second.status, 409);
  assert.equal(second.data.error.code, 'POLICY_PROFILE_CONFLICTING_FACTS');
  const after = await w.profile();
  assert.deepEqual([after.uin, after.uin_state, after.version], [before.uin, before.uin_state, before.version]);
});

test('D5: reading candidates alone writes no profile and queues no product import', opts, async t => {
  const w = await world(t, V06);
  const read = await w.app.call(`/api/v1/holdings/${w.holdingId}/product-candidates`, { token: w.s.token });
  assert.equal(read.status, 200);
  assert.equal(await w.profile() ?? null, null);
  assert.equal((await w.productImports()).length, 0);
});

test('T1: card fields appear only with withCardFields and carry the printed UIN and basis', opts, async t => {
  const matched = await world(t, V08);
  for (const row of await matched.cardRows(false)) for (const key of ['uinMatched', 'printedUin', 'matchBasis']) assert.equal(Object.hasOwn(row, key), false);
  const [top] = await matched.cardRows(true);
  assert.deepEqual([top.uinMatched, top.printedUin, top.matchBasis], [true, V08, 'uin']);
});

test('T1b: a name-only match shows the printed UIN that differs', opts, async t => {
  const w = await world(t, V06);
  const [top] = await w.cardRows(true);
  assert.deepEqual([top.candidateId, top.uinMatched, top.printedUin, top.matchBasis], ['prod-v08', false, V06, 'name']);
});

test('T2: the same confirm sent twice replays and counts one mismatch', opts, async t => {
  const w = await world(t, V06);
  const key = `confirm-${randomUUID()}`;
  assert.equal((await w.confirm('prod-v08', 0, key)).data.replay, false);
  const second = await w.confirm('prod-v08', 0, key);
  assert.equal(second.status, 200);
  assert.equal(second.data.replay, true);
  assert.equal(mismatchEvents(w.events).length, 1);
});

test('T4: a UIN printed past the detection bound is ignored by card and confirm alike', opts, async t => {
  const w = await world(t, V06, { filler: true });
  const [top] = await w.cardRows(true);
  assert.deepEqual([top.printedUin, top.matchBasis], [null, 'name']);
  assert.equal((await w.confirm('prod-v08', 0)).status, 200);
  assert.equal((await w.profile()).uin_state, 'reported');
  assert.equal(mismatchEvents(w.events).length, 0);
});

test('T5: printedUinsIn ignores a UIN past the bound and dedups by normalised key', () => {
  assert.deepEqual(printedUinsIn(`${'filler '.repeat(9000)} UIN: ${V06}`), []);
  assert.deepEqual(printedUinsIn(`UIN: ${V06} again ${V06.toLowerCase()}`), [V06]);
});
