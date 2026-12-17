import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createApiServer } from '../src/server/create-server.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { createLogger } from '../src/shared/logging/logger.js';
import { eraseMemoryForHousehold } from '../src/backend/repositories/memory-erasure.js';

// B6: GET /api/v1/chat/threads/{id}/turns?after=... returns the creator's own stored assistant turns (recovery of a stalled stream).
// Real HTTP server and real chat turns on the synthetic household; the model is off, so answers come from code. Needs PostgreSQL.

const opts = postgresTestOptions();
const ENV = { HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', KNOWVIA_BOOTSTRAP_TOKEN: 'coversaath-test-bootstrap-token-0023' };
const QUESTION = 'What is the initial waiting period on my policy?';
const D4_KEYS = ['turn_id', 'status', 'intent', 'answer', 'answer_source', 'facts_used', 'sources', 'card', 'computed', 'open_conflicts', 'created_at', 'recovered'];

async function world(t, { env = ENV } = {}) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  const b = await seedWorld(handle.pool, 'b');
  const services = createBackendServices(db, { env });
  await insert(handle.pool, 'adult_users', { id: 'adult-a-member' });
  await insert(handle.pool, 'household_roles', { id: 'role-a-member', household_id: a.household, adult_user_id: 'adult-a-member', role: 'member', status: 'active' });
  const token = {};
  for (const [key, adult] of [['owner', a.adult], ['member', 'adult-a-member'], ['other', b.adult]]) token[key] = (await services.auth.issueSession({ adultUserId: adult })).token;
  const lines = [];
  const logger = createLogger({ destination: { write: chunk => { lines.push(String(chunk)); } } });
  const server = createApiServer({ database: db, env, backendServices: services, logger });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = 'GET', body, who = 'owner' } = {}) => {
    const response = await fetch(base + path, { method, headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), Authorization: `Bearer ${token[who]}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, data, text };
  };
  const thread = async (who = 'owner', household = a.household) => {
    const created = await call('/api/v1/chat/threads', { method: 'POST', body: { household_id: household }, who });
    assert.equal(created.status, 201, created.text);
    return created.data.thread.id;
  };
  const turn = async (threadId, message = QUESTION, who = 'owner') => {
    const result = await call(`/api/v1/chat/threads/${threadId}/turns`, { method: 'POST', body: { message }, who });
    assert.equal(result.status, 200, result.text);
    return { text: result.text, answer: JSON.parse(/^event: answer\ndata: (.*)$/m.exec(result.text)[1]) };
  };
  const stored = (threadId, after, who = 'owner') => call(`/api/v1/chat/threads/${threadId}/turns?${after}`, { who });
  return { ...fresh, a, b, services, call, thread, turn, stored, lines };
}

test('one turn: after=start returns it, matching the stream answer; after=<turn id> is pending', opts, async t => {
  const w = await world(t);
  const threadId = await w.thread();
  const { answer } = await w.turn(threadId);
  const first = await w.stored(threadId, 'after=start');
  assert.equal(first.status, 200, first.text);
  assert.equal(first.data.state, 'answered');
  assert.equal(first.data.turns.length, 1);
  const [recovered] = first.data.turns;
  assert.deepEqual(Object.keys(recovered), D4_KEYS);
  assert.equal(recovered.turn_id, answer.turn_id);
  assert.equal(recovered.answer, answer.answer);
  assert.equal(recovered.recovered, true);
  const after = await w.stored(threadId, `after=${answer.turn_id}`);
  assert.equal(after.status, 200, after.text);
  assert.deepEqual(after.data, { state: 'pending', turns: [] });
});

test('a fresh thread with no turn yet is pending', opts, async t => {
  const w = await world(t);
  const result = await w.stored(await w.thread(), 'after=start');
  assert.equal(result.status, 200, result.text);
  assert.deepEqual(result.data, { state: 'pending', turns: [] });
});

test('two turns come in index order; after=<first> returns only the second', opts, async t => {
  const w = await world(t);
  const threadId = await w.thread();
  const one = await w.turn(threadId);
  const two = await w.turn(threadId, 'What is the sum insured on my policy?');
  const all = await w.stored(threadId, 'after=start');
  assert.deepEqual(all.data.turns.map(row => row.turn_id), [one.answer.turn_id, two.answer.turn_id]);
  const rest = await w.stored(threadId, `after=${one.answer.turn_id}`);
  assert.deepEqual(rest.data.turns.map(row => row.turn_id), [two.answer.turn_id]);
});

test('foreign household, same-household member who did not create the thread, bad id shape and a missing thread answer one byte-identical 404', opts, async t => {
  const w = await world(t);
  const threadId = await w.thread();
  await w.turn(threadId);
  const missing = await w.stored('thread-does-not-exist', 'after=start');
  assert.equal(missing.status, 404, missing.text);
  assert.equal(missing.data.error.code, 'CHAT_THREAD_NOT_FOUND');
  const foreign = await w.stored(threadId, 'after=start', 'other');
  const member = await w.stored(threadId, 'after=start', 'member');
  const badShape = await w.call('/api/v1/chat/threads/bad%20id/turns?after=start');
  for (const attempt of [foreign, member, badShape]) {
    assert.equal(attempt.status, 404, attempt.text);
    assert.equal(attempt.text, missing.text, 'nothing tells which case it was');
  }
});

test('an unusable marker is 404 CHAT_TURN_NOT_FOUND: a user turn, an assistant turn of another thread, an unknown id', opts, async t => {
  const w = await world(t);
  const threadId = await w.thread();
  await w.turn(threadId);
  const otherThread = await w.thread();
  const elsewhere = await w.turn(otherThread);
  const userTurn = (await w.db.one("SELECT id FROM chat_turns WHERE thread_id = ? AND role = 'user'", [threadId])).id;
  for (const marker of [userTurn, elsewhere.answer.turn_id, 'turn-unknown']) {
    const result = await w.stored(threadId, `after=${marker}`);
    assert.equal(result.status, 404, result.text);
    assert.equal(result.data.error.code, 'CHAT_TURN_NOT_FOUND');
  }
});

test('a missing, empty, repeated or malformed after, or any other key, is 400 CHAT_REQUEST_INVALID and the value is never echoed', opts, async t => {
  const w = await world(t);
  const threadId = await w.thread();
  for (const query of ['', 'after=', 'after=start&after=start', 'after=a%20b', 'x=1&after=start', 'after=secretvalue%20here', 'x=secretvalue']) {
    const result = await w.stored(threadId, query);
    assert.equal(result.status, 400, `${query}: ${result.text}`);
    assert.equal(result.data.error.code, 'CHAT_REQUEST_INVALID');
    assert.ok(!result.text.includes('secretvalue'), 'value echoed');
  }
});

test('MEMORY_ENABLED unset answers 503 MEMORY_DISABLED', opts, async t => {
  const env = { ...ENV }; delete env.MEMORY_ENABLED;
  const w = await world(t, { env });
  const result = await w.stored('thread-any', 'after=start');
  assert.equal(result.status, 503, result.text);
  assert.equal(result.data.error.code, 'MEMORY_DISABLED');
});

test('after household erasure the thread is 404 CHAT_THREAD_NOT_FOUND', opts, async t => {
  const w = await world(t);
  const threadId = await w.thread();
  await w.turn(threadId);
  await eraseMemoryForHousehold(w.db, { householdId: w.a.household });
  const result = await w.stored(threadId, 'after=start');
  assert.equal(result.status, 404, result.text);
  assert.equal(result.data.error.code, 'CHAT_THREAD_NOT_FOUND');
});

test('six turns: after=start returns exactly five', opts, async t => {
  const w = await world(t);
  const threadId = await w.thread();
  for (let i = 0; i < 6; i += 1) await w.turn(threadId);
  const result = await w.stored(threadId, 'after=start');
  assert.equal(result.data.turns.length, 5);
});

test('the logged request line for the GET carries the route template and neither the query nor the turn id', opts, async t => {
  const w = await world(t);
  const threadId = await w.thread();
  const { answer } = await w.turn(threadId);
  w.lines.length = 0;
  const result = await w.stored(threadId, `after=${answer.turn_id}`);
  assert.equal(result.status, 200, result.text);
  await new Promise(resolve => setTimeout(resolve, 100));
  const logged = w.lines.map(line => JSON.parse(line)).filter(line => line.method === 'GET');
  assert.equal(logged.length, 1);
  assert.equal(logged[0].route, '/api/v1/chat/:x/:id/turns');
  const raw = w.lines.join('');
  assert.ok(!raw.includes('after'), 'query key logged');
  assert.ok(!raw.includes(answer.turn_id), 'turn id logged');
  assert.ok(!raw.includes(threadId), 'thread id logged');
});
