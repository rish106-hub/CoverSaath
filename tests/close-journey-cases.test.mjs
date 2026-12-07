// Proves closeOpenCases closes only closable open cases through the transition route with each case's own revision (#511).
import test from 'node:test';
import assert from 'node:assert/strict';
import { closeOpenCases } from '../scripts/live-run/close-journey-cases.mjs';

const householdId = 'hh-1';

// Fake API: records every request; the list answers `cases` with `listStatus`, transitions answer `transitionStatus`.
function fakeApi({ cases = [], listStatus = 200, transitionStatus = 200 } = {}) {
  const requests = [];
  const call = async (path, options = {}) => {
    requests.push({ path, method: options.method ?? 'GET', body: options.body });
    if (!options.method) return { status: listStatus, data: listStatus === 200 ? { cases, truncated: false } : null };
    return { status: transitionStatus, data: null };
  };
  return { call, requests, posts: () => requests.filter(r => r.method === 'POST') };
}

test('T1 closes created and ready cases with their own revision, leaves the closed one', async () => {
  const api = fakeApi({ cases: [
    { id: 'c-created', status: 'created', updatedAt: 'r1' },
    { id: 'c-ready', status: 'ready', updatedAt: 'r2' },
    { id: 'c-closed', status: 'closed', updatedAt: 'r3' },
  ] });
  const result = await closeOpenCases({ householdId, call: api.call });
  assert.deepEqual(result.closed.map(c => c.id), ['c-created', 'c-ready']);
  assert.equal(api.posts().length, 2);
  assert.deepEqual(api.posts()[0].body, { toStatus: 'closed', expectedRevision: 'r1' });
  assert.deepEqual(api.posts()[1].body, { toStatus: 'closed', expectedRevision: 'r2' });
  assert.equal(api.posts().some(p => p.path.includes('c-closed')), false);
});

test('T2 a processing case is skipped, not posted, not failed', async () => {
  const api = fakeApi({ cases: [{ id: 'c-proc', status: 'processing', updatedAt: 'r1' }] });
  const result = await closeOpenCases({ householdId, call: api.call });
  assert.deepEqual(result.skipped, [{ id: 'c-proc', status: 'processing' }]);
  assert.equal(api.posts().length, 0);
  assert.deepEqual(result.failed, []);
});

test('T3 a 409 from the transition route is reported as failed', async () => {
  const api = fakeApi({ cases: [{ id: 'c-1', status: 'created', updatedAt: 'r1' }], transitionStatus: 409 });
  const result = await closeOpenCases({ householdId, call: api.call });
  assert.deepEqual(result.failed, [{ id: 'c-1', status: 409 }]);
  assert.deepEqual(result.closed, []);
});

test('T4 a 401 on the list is reported as failed and nothing is posted', async () => {
  const api = fakeApi({ listStatus: 401 });
  const result = await closeOpenCases({ householdId, call: api.call });
  assert.deepEqual(result.failed, [{ id: null, status: 401 }]);
  assert.equal(api.posts().length, 0);
});

test('T5 a revoked case is not touched', async () => {
  const api = fakeApi({ cases: [{ id: 'c-revoked', status: 'revoked', updatedAt: 'r1' }] });
  const result = await closeOpenCases({ householdId, call: api.call });
  assert.equal(api.posts().length, 0);
  assert.deepEqual([result.closed, result.skipped, result.failed], [[], [], []]);
});

test('T6 lists through the exact household cases path with limit 100', async () => {
  const api = fakeApi();
  await closeOpenCases({ householdId, call: api.call });
  assert.equal(api.requests[0].path, '/api/v1/households/hh-1/cases?limit=100');
});
