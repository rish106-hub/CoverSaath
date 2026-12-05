import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { at, insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createApiServer } from '../src/server/create-server.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { ANALYTICS_CONSENT_SCOPE } from '../src/contracts/analytics-events.js';
import { eraseMemoryForHousehold } from '../src/backend/repositories/memory-erasure.js';

// S5b: PUT /api/v1/chat/turns/{id}/feedback (migration 081, flag CHAT_FEEDBACK_ENABLED). Real HTTP server and real chat turns on the synthetic
// household; the model is off, so the answer comes from code. Needs PostgreSQL (TEST_DATABASE_URL). No live provider call.

const opts = postgresTestOptions();
const SALT = 'test-analytics-salt-not-a-secret';
const ENV = { HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', CHAT_FEEDBACK_ENABLED: 'true', ANALYTICS_ENABLED: 'true', ANALYTICS_DISTINCT_ID_SALT: SALT, KNOWVIA_BOOTSTRAP_TOKEN: 'coversaath-test-bootstrap-token-0023' };
const QUESTION = 'What is the initial waiting period on my policy?';

async function world(t, { env = ENV, consent = true } = {}) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  const b = await seedWorld(handle.pool, 'b');
  const services = createBackendServices(db, { env });
  // A second adult of household a who is a member, not the owner.
  await insert(handle.pool, 'adult_users', { id: 'adult-a-member' });
  await insert(handle.pool, 'household_roles', { id: 'role-a-member', household_id: a.household, adult_user_id: 'adult-a-member', role: 'member', status: 'active' });
  if (consent) {
    await insert(handle.pool, 'consent_grants', { id: 'an-a', household_id: a.household, subject_adult_id: a.adult, purpose: 'analytics' });
    await insert(handle.pool, 'consent_scopes', { id: 'an-a-scope', consent_grant_id: 'an-a', resource_type: ANALYTICS_CONSENT_SCOPE.resourceType, action: ANALYTICS_CONSENT_SCOPE.action, data_category: ANALYTICS_CONSENT_SCOPE.dataCategory, recipient: ANALYTICS_CONSENT_SCOPE.recipient });
  }
  const token = {};
  for (const [key, adult] of [['owner', a.adult], ['member', 'adult-a-member'], ['other', b.adult]]) token[key] = (await services.auth.issueSession({ adultUserId: adult })).token;
  const server = createApiServer({ database: db, env, backendServices: services });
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
  // One real turn; resolves the stored assistant turn id (from the SSE answer event).
  const ask = async (household = a.household) => {
    const created = await call('/api/v1/chat/threads', { method: 'POST', body: { household_id: household } });
    assert.equal(created.status, 201, created.text);
    const turn = await call(`/api/v1/chat/threads/${created.data.thread.id}/turns`, { method: 'POST', body: { message: QUESTION } });
    assert.equal(turn.status, 200, turn.text);
    const answer = JSON.parse(/^event: answer\ndata: (.*)$/m.exec(turn.text)[1]);
    return { threadId: created.data.thread.id, turnId: answer.turn_id, answer };
  };
  const put = (turnId, body, who = 'owner') => call(`/api/v1/chat/turns/${turnId}/feedback`, { method: 'PUT', body, who });
  const rows = () => db.many('SELECT * FROM chat_turn_feedback ORDER BY turn_id');
  // The analytics track is fire-and-forget after the response, so wait for the outbox to settle.
  const outbox = async (expected, event = 'answer_feedback') => {
    for (let i = 0; i < 40; i += 1) {
      const found = await db.many('SELECT * FROM analytics_outbox WHERE event = ? ORDER BY created_at', [event]);
      if (found.length >= expected) return found;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return db.many('SELECT * FROM analytics_outbox WHERE event = ? ORDER BY created_at', [event]);
  };
  return { ...fresh, a, b, services, call, ask, put, rows, outbox, token };
}

test('thumbs up on an assistant turn stores one row; the same body again is a replay that changes nothing and sends no second event', opts, async t => {
  const w = await world(t);
  const { turnId } = await w.ask();
  const first = await w.put(turnId, { value: 'up' });
  assert.equal(first.status, 200, first.text);
  assert.equal(first.data.changed, true);
  assert.deepEqual([first.data.feedback.turn_id, first.data.feedback.value, first.data.feedback.reasons], [turnId, 'up', []]);
  const stored = await w.rows();
  assert.equal(stored.length, 1);
  const events = await w.outbox(1);
  assert.equal(events.length, 1);
  // Owner decision: the event carries the closed value plus the turn's stored verdict and fallback kind, nothing else.
  const turn = await w.db.one('SELECT verdict, fallback_kind FROM chat_turns WHERE id = ?', [turnId]);
  assert.deepEqual(JSON.parse(events[0].properties_json), { value: 'up', verdict: turn.verdict, fallback: turn.fallback_kind });
  const replay = await w.put(turnId, { value: 'up' });
  assert.equal(replay.status, 200);
  assert.equal(replay.data.changed, false);
  assert.deepEqual(await w.rows(), stored, 'the row and its updated_at are unchanged');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal((await w.outbox(1)).length, 1, 'no second answer_feedback row');
});

test('thumbs up then down with reasons sorted stores the new value; each change is one event', opts, async t => {
  const w = await world(t);
  const { turnId } = await w.ask();
  assert.equal((await w.put(turnId, { value: 'up' })).data.changed, true);
  const flipped = await w.put(turnId, { value: 'down', reasons: ['not_clear', 'wrong_answer', 'not_clear'] });
  assert.equal(flipped.status, 200, flipped.text);
  assert.equal(flipped.data.changed, true);
  assert.deepEqual(flipped.data.feedback.reasons, ['not_clear', 'wrong_answer'], 'reasons sorted and de-duplicated');
  const [row] = await w.rows();
  assert.deepEqual([row.value, row.reasons], ['down', ['not_clear', 'wrong_answer']]);
  assert.equal((await w.put(turnId, { value: 'down', reasons: ['wrong_answer', 'not_clear'] })).data.changed, false, 'the same reasons in another order is a replay');
  assert.equal((await w.outbox(2)).length, 2);
});

test('analytics off or no salt: the feedback is stored and the call is 200, but no outbox row exists', opts, async t => {
  for (const [env, consent] of [[{ ...ENV, ANALYTICS_ENABLED: 'false' }, true], [{ ...ENV, ANALYTICS_DISTINCT_ID_SALT: '' }, true]]) {
    const w = await world(t, { env, consent });
    const { turnId } = await w.ask();
    const result = await w.put(turnId, { value: 'down', reasons: ['too_long'] });
    assert.equal(result.status, 200, result.text);
    assert.equal((await w.rows()).length, 1);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal((await w.db.many('SELECT id FROM analytics_outbox')).length, 0);
  }
});

test('no analytics consent (#391): the feedback is refused with 403 CONSENT_REQUIRED, nothing is stored and no outbox row exists', opts, async t => {
  const w = await world(t, { consent: false });
  const { turnId } = await w.ask();
  const result = await w.put(turnId, { value: 'down', reasons: ['too_long'] });
  assert.equal(result.status, 403, result.text);
  assert.equal(result.data.error.code, 'CONSENT_REQUIRED');
  assert.equal((await w.rows()).length, 0);
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal((await w.db.many('SELECT id FROM analytics_outbox')).length, 0);
});

test('404 CHAT_TURN_NOT_FOUND is the same body for a user turn, a missing id, another household and a non-owner member', opts, async t => {
  const w = await world(t);
  const { turnId, threadId } = await w.ask();
  const userTurn = (await w.db.one("SELECT id FROM chat_turns WHERE thread_id = ? AND role = 'user'", [threadId])).id;
  const other = await w.ask(w.a.household);
  const attempts = [
    await w.put(userTurn, { value: 'up' }), await w.put('turn-does-not-exist', { value: 'up' }), await w.put(turnId, { value: 'up' }, 'other'), await w.put(other.turnId, { value: 'up' }, 'member'),
    await w.put('bad id with spaces', { value: 'up' }),
  ];
  for (const attempt of attempts) {
    assert.equal(attempt.status, 404, attempt.text);
    assert.equal(attempt.data.error.code, 'CHAT_TURN_NOT_FOUND');
  }
  assert.equal(new Set(attempts.slice(0, 4).map(attempt => attempt.text)).size, 1, 'byte-equal bodies: nothing tells which case it was');
  assert.equal((await w.rows()).length, 0, 'no row after any rejected call');
});

test('400 CHAT_REQUEST_INVALID for a bad value, reasons with up, 4 reasons, an unknown reason, free text keys and non-array reasons; the input is never echoed', opts, async t => {
  const w = await world(t);
  const { turnId } = await w.ask();
  const bodies = [
    { value: 'meh' }, { value: 'up', reasons: ['not_clear'] }, { value: 'down', reasons: ['wrong_answer', 'not_clear', 'did_not_answer', 'too_long'] },
    { value: 'down', reasons: ['because I said so'] }, { value: 'down', comment: 'my phone number is 9999999999' }, { value: 'down', text: 'free text' },
    { value: 'down', reasons: 'not_clear' }, { value: 'down', reasons: [1] }, {}, { reasons: ['not_clear'] },
  ];
  for (const body of bodies) {
    const result = await w.put(turnId, body);
    assert.equal(result.status, 400, JSON.stringify(body));
    assert.equal(result.data.error.code, 'CHAT_REQUEST_INVALID');
    for (const needle of ['meh', 'because I said so', '9999999999', 'free text']) assert.ok(!result.text.includes(needle), `echoed ${needle}`);
  }
  // A body that is not an object at all is refused by the shared body reader before the service.
  assert.equal((await w.put(turnId, [])).status, 400);
  assert.equal((await w.rows()).length, 0);
});

test('rate limit: the 31st call in a minute is 429 CHAT_FEEDBACK_RATE_LIMITED', opts, async t => {
  const w = await world(t);
  const { turnId } = await w.ask();
  for (let i = 0; i < 30; i += 1) assert.equal((await w.put(turnId, { value: i % 2 ? 'up' : 'down' })).status, 200, `call ${i + 1}`);
  const limited = await w.put(turnId, { value: 'up' });
  assert.equal(limited.status, 429, limited.text);
  assert.equal(limited.data.error.code, 'CHAT_FEEDBACK_RATE_LIMITED');
});

test('flag unset, TRUE, 1 or false answers 503 CHAT_FEEDBACK_DISABLED; MEMORY_DISABLED comes first', opts, async t => {
  for (const value of [undefined, 'TRUE', '1', 'false']) {
    const env = { ...ENV }; delete env.CHAT_FEEDBACK_ENABLED; if (value !== undefined) env.CHAT_FEEDBACK_ENABLED = value;
    const w = await world(t, { env });
    const { turnId } = await w.ask();
    const result = await w.put(turnId, { value: 'up' });
    assert.equal(result.status, 503, `${value}`);
    assert.equal(result.data.error.code, 'CHAT_FEEDBACK_DISABLED');
    assert.equal((await w.rows()).length, 0);
    assert.equal((await w.db.many('SELECT id FROM chat_turns WHERE role = ?', ['assistant'])).length, 1, 'the turn route is unchanged');
  }
  const off = await world(t, { env: { ...ENV, MEMORY_ENABLED: 'false' } });
  const result = await off.put('turn-any', { value: 'up' });
  assert.equal(result.data.error.code, 'MEMORY_DISABLED');
});

test('erasure: household memory erasure and thread deletion remove the feedback rows (cascade)', opts, async t => {
  const w = await world(t);
  const first = await w.ask();
  const second = await w.ask();
  await w.put(first.turnId, { value: 'up' });
  await w.put(second.turnId, { value: 'down', reasons: ['not_clear'] });
  assert.equal((await w.rows()).length, 2);
  // Thread deletion (as every erasure path does it) takes the turn and, by cascade, its feedback.
  await w.db.run('DELETE FROM chat_threads WHERE id = ?', [first.threadId]);
  assert.deepEqual((await w.rows()).map(row => row.turn_id), [second.turnId]);
  await eraseMemoryForHousehold(w.db, { householdId: w.a.household });
  assert.equal((await w.rows()).length, 0);
});

test('feedback never stores or logs free text: the table has no text column beyond ids, the two enums and timestamps', opts, async t => {
  const { db } = await world(t);
  const columns = (await db.many("SELECT column_name FROM information_schema.columns WHERE table_name = 'chat_turn_feedback' ORDER BY column_name")).map(row => row.column_name);
  assert.deepEqual(columns, ['adult_id', 'created_at', 'household_id', 'reasons', 'turn_id', 'updated_at', 'value']);
  void at;
});
