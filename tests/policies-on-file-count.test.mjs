import test from 'node:test';
import assert from 'node:assert/strict';
import { postgresTestOptions } from './support/pg.mjs';
import { startApp, scenario, fixture, uploadDocument, grantReading, readDocument } from './support/read-back-harness.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { HoldingPipelineRepository } from '../src/backend/repositories/holding-pipeline-repository.js';

// #844: how many policies a household has on file, read or not. Chat says "the only policy on file" from this count, so it must see a policy in any
// state and a policy document that has no holding yet, and never another household's. Synthetic data only. Needs TEST_DATABASE_URL.

const opts = postgresTestOptions();
const ON = { POLICY_FACTS_ENABLED: 'true', HOLDINGS_ENABLED: 'true' };
const page = lines => lines.map(text => ({ text, tag: 'paragraph' }));
const SCHEDULE = [page(['Acme Health Insurance Company Limited', 'Sum Insured: Rs. 5,00,000/-']), page(['Schedule of benefits'])];

async function world(t) {
  fixture.pages = SCHEDULE;
  const app = await startApp(t, { env: ON });
  const s = await scenario(app, { name: 'Count' });
  const services = createBackendServices(app.database, { env: { ...app.env, ...ON } });
  const repository = new HoldingPipelineRepository(app.database, { columnCrypto: services.columnCrypto });
  const count = async (householdId = s.householdId) => { const { holdings, documents } = await repository.policiesOnFile({ householdId }); return { holdings, documents }; };
  const unread = async (householdId = s.householdId) => (await repository.policiesOnFile({ householdId })).unread;
  const holdings = async () => (await app.call(`/api/v1/households/${s.householdId}/holdings`, { token: s.token })).data.holdings;
  return { app, s, count, unread, holdings };
}

test('one policy, then a second document: uploaded, read, and linked as wording', opts, async t => {
  const { app, s, count, holdings } = await world(t);
  assert.deepEqual(await count(), { holdings: 1, documents: 0 });
  const second = await uploadDocument(app, s, { kind: 'policy_wording' });
  assert.deepEqual(await count(), { holdings: 1, documents: 1 }, 'uploaded, not read: no holding yet');
  await readDocument(app, s, second, await grantReading(app, s, second));
  assert.deepEqual(await count(), { holdings: 2, documents: 0 }, 'read: a holding of its own');
  const first = (await holdings()).find(item => item.documentId === s.documentId);
  const linked = await app.call(`/api/v1/holdings/${first.id}/documents`, { method: 'POST', token: s.token, body: { documentId: second, kind: 'wording' } });
  assert.equal(linked.status, 200);
  assert.deepEqual(await count(), { holdings: 1, documents: 0 }, 'linked as the wording of the first: one policy');
});

test('every holding state counts, and only the read states count as read', opts, async t => {
  const { app, s, count, unread } = await world(t);
  for (const status of ['uploaded', 'insurer_pending', 'product_reported', 'parsed', 'conflicts', 'ready']) {
    await app.database.run('UPDATE policy_holdings SET status = ? WHERE household_id = ?', [status, s.householdId]);
    assert.deepEqual(await count(), { holdings: 1, documents: 0 }, status);
    assert.equal(await unread(), ['parsed', 'conflicts', 'ready'].includes(status) ? 0 : 1, status);
    assert.equal(await unread('household-that-does-not-exist'), 0);
  }
});

test('another household is never counted, in either direction', opts, async t => {
  const { app, s, count } = await world(t);
  const other = await scenario(app, { name: 'Other' });
  await uploadDocument(app, other, { kind: 'policy_wording' });
  assert.deepEqual(await count(), { holdings: 1, documents: 0 });
  assert.deepEqual(await count(other.householdId), { holdings: 1, documents: 1 });
  assert.deepEqual(await count('household-that-does-not-exist'), { holdings: 0, documents: 0 });
  assert.notEqual(s.householdId, other.householdId);
});

test('a document waiting for its scan counts; a refused or deleted one and a non-policy document do not', opts, async t => {
  const { app, s, count } = await world(t);
  const second = await uploadDocument(app, s, { kind: 'policy_wording' });
  const set = (column, value) => app.database.run(`UPDATE document_uploads SET ${column} = ? WHERE id = ?`, [value, second]);
  await set('lifecycle_state', 'quarantined');
  await set('malware_status', 'pending');
  assert.equal((await count()).documents, 1, 'waiting for the scan');
  await set('malware_status', 'blocked');
  assert.equal((await count()).documents, 0, 'refused by the scan');
  await set('malware_status', 'clean');
  await set('lifecycle_state', 'active');
  await set('document_kind', 'medical_record');
  assert.equal((await count()).documents, 0, 'not a policy document');
  await set('document_kind', 'policy_schedule');
  assert.equal((await count()).documents, 1);
  await set('lifecycle_state', 'deletion_requested');
  assert.equal((await count()).documents, 0, 'deleted by the owner');
});
