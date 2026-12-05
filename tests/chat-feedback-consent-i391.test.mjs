import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createApiServer } from '../src/server/create-server.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { ANALYTICS_CONSENT_SCOPE } from '../src/contracts/analytics-events.js';
import { CHAT_NPS_AFTER_ANSWERS } from '../src/contracts/chat.js';

// Issue #391 (gate G7): thumbs feedback and NPS state exist only while the household holds an active analytics grant, the check runs under
// the household lock, and withdrawing the analytics grant erases both stores for that household. Real HTTP server, real chat turns on synthetic
// households, the model off. Needs PostgreSQL (TEST_DATABASE_URL). No live provider call.

const opts = postgresTestOptions();
const ENV = { HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', CHAT_FEEDBACK_ENABLED: 'true', ANALYTICS_ENABLED: 'true', ANALYTICS_DISTINCT_ID_SALT: 'test-analytics-salt-not-a-secret', KNOWVIA_BOOTSTRAP_TOKEN: 'coversaath-test-bootstrap-token-0391' };
const ANSWERED = 'what is the room rent limit?';
const OTHER_QUESTION = 'What is the initial waiting period on my policy?';

async function world(t, { consentA = true } = {}) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  const b = await seedWorld(handle.pool, 'b');
  const services = createBackendServices(db, { env: ENV });
  await insert(handle.pool, 'consent_grants', { id: 'cr-a', household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  const grantAnalytics = async (key, household, adult) => {
    await insert(handle.pool, 'consent_grants', { id: `an-${key}`, household_id: household, subject_adult_id: adult, purpose: 'analytics' });
    await insert(handle.pool, 'consent_scopes', { id: `an-${key}-scope`, consent_grant_id: `an-${key}`, resource_type: ANALYTICS_CONSENT_SCOPE.resourceType, action: ANALYTICS_CONSENT_SCOPE.action, data_category: ANALYTICS_CONSENT_SCOPE.dataCategory, recipient: ANALYTICS_CONSENT_SCOPE.recipient });
  };
  if (consentA) await grantAnalytics('a', a.household, a.adult);
  await grantAnalytics('b', b.household, b.adult);
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  await services.memoryFacts.insertFact({
    householdId: a.household, holdingId: holding.id, factKey: 'room_rent_limit', tier: 'ida_wording', status: 'reviewed_reference', value: { value: { amountMinor: 500_000 }, alternatives: [] }, consentGrantId: 'cr-a',
    provenance: { sourceDocumentId: a.document }, referenceRef: { refId: 'ref-1', cacheKey: 'cache-1', version: '1', quote: 'as published' },
  });
  const token = {};
  for (const [key, adult] of [['owner', a.adult], ['other', b.adult]]) token[key] = (await services.auth.issueSession({ adultUserId: adult })).token;
  const server = createApiServer({ database: db, env: ENV, backendServices: services });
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
  const ask = async ({ who = 'owner', household = a.household, holdingId = holding.id, message = ANSWERED } = {}) => {
    const created = await call('/api/v1/chat/threads', { method: 'POST', body: { household_id: household, ...(holdingId ? { holding_id: holdingId } : {}) }, who });
    assert.equal(created.status, 201, created.text);
    const turn = await call(`/api/v1/chat/threads/${created.data.thread.id}/turns`, { method: 'POST', body: { message }, who });
    assert.equal(turn.status, 200, turn.text);
    return JSON.parse(/^event: answer\ndata: (.*)$/m.exec(turn.text)[1]);
  };
  const put = (turnId, body, who = 'owner') => call(`/api/v1/chat/turns/${turnId}/feedback`, { method: 'PUT', body, who });
  const feedbackRows = household => db.many('SELECT * FROM chat_turn_feedback WHERE household_id = ?', [household]);
  const promptRows = household => db.many('SELECT * FROM chat_nps_prompts WHERE household_id = ?', [household]);
  const revoke = (grantId, adult) => services.consents.revoke({ grantId, revokedByAdultId: adult, reason: 'synthetic' });
  return { ...fresh, a, b, services, call, ask, put, feedbackRows, promptRows, revoke, grantAnalytics };
}

const code = result => result.data?.error?.code ?? result.data?.code;

test('E1: feedback with an active analytics grant is 200 and stores one row', opts, async t => {
  const w = await world(t);
  const { turn_id: turnId } = await w.ask();
  const result = await w.put(turnId, { value: 'up' });
  assert.equal(result.status, 200, result.text);
  assert.equal((await w.feedbackRows(w.a.household)).length, 1);
});

test('E2: feedback without an analytics grant is 403 CONSENT_REQUIRED and stores no row', opts, async t => {
  const w = await world(t, { consentA: false });
  const { turn_id: turnId } = await w.ask();
  const result = await w.put(turnId, { value: 'down', reasons: ['too_long'] });
  assert.equal(result.status, 403, result.text);
  assert.equal(code(result), 'CONSENT_REQUIRED', result.text);
  assert.equal((await w.feedbackRows(w.a.household)).length, 0);
});

test('E3: feedback after the analytics grant was revoked is 403 and stores no row', opts, async t => {
  const w = await world(t);
  const { turn_id: turnId } = await w.ask();
  await w.revoke('an-a', w.a.adult);
  const result = await w.put(turnId, { value: 'up' });
  assert.equal(result.status, 403, result.text);
  assert.equal(code(result), 'CONSENT_REQUIRED', result.text);
  assert.equal((await w.feedbackRows(w.a.household)).length, 0);
});

test('E4: revoking the analytics grant erases feedback and NPS rows of that household only', opts, async t => {
  const w = await world(t);
  const a = await w.ask();
  const b = await w.ask({ who: 'other', household: w.b.household, holdingId: null, message: OTHER_QUESTION });
  assert.equal((await w.put(a.turn_id, { value: 'up' })).status, 200);
  assert.equal((await w.put(b.turn_id, { value: 'up' }, 'other')).status, 200);
  for (const [household, adult] of [[w.a.household, w.a.adult], [w.b.household, w.b.adult]]) {
    await w.services.chatRepository.noteAnsweredTurn({ householdId: household, adultId: adult, mayShow: true });
  }
  assert.equal((await w.promptRows(w.a.household)).length, 1);
  await w.revoke('an-a', w.a.adult);
  assert.equal((await w.feedbackRows(w.a.household)).length, 0);
  assert.equal((await w.promptRows(w.a.household)).length, 0);
  assert.equal((await w.feedbackRows(w.b.household)).length, 1, 'the other household keeps its feedback');
  assert.equal((await w.promptRows(w.b.household)).length, 1, 'the other household keeps its prompt row');
});

test('E5: revoking a non-analytics grant leaves feedback and NPS rows', opts, async t => {
  const w = await world(t);
  // A thread with no holding: threads of a holding are erased with that holding's own coverage grant, which is not what this row proves.
  const { turn_id: turnId } = await w.ask({ holdingId: null, message: OTHER_QUESTION });
  assert.equal((await w.put(turnId, { value: 'up' })).status, 200);
  await w.services.chatRepository.noteAnsweredTurn({ householdId: w.a.household, adultId: w.a.adult, mayShow: true });
  await w.revoke('cr-a', w.a.adult);
  assert.equal((await w.feedbackRows(w.a.household)).length, 1);
  assert.equal((await w.promptRows(w.a.household)).length, 1);
});

test('E6: answered turns without an analytics grant write no NPS prompt row', opts, async t => {
  const w = await world(t, { consentA: false });
  for (let i = 0; i < 3; i += 1) assert.equal((await w.ask()).nps_due, false);
  assert.equal((await w.promptRows(w.a.household)).length, 0);
});

test('E7: with an analytics grant the third answered turn is nps_due true, once', opts, async t => {
  const w = await world(t);
  const flags = [];
  for (let i = 0; i < 4; i += 1) flags.push((await w.ask()).nps_due);
  assert.deepEqual(flags, [false, false, true, false]);
});

test('E8: closeNps by an adult who lost the owner role is 409 CHAT_NPS_NOT_DUE and changes nothing', opts, async t => {
  const w = await world(t);
  await insert(w.handle.pool, 'adult_users', { id: 'adult-a-second' });
  await insert(w.handle.pool, 'household_roles', { id: 'role-a-second', household_id: w.a.household, adult_user_id: 'adult-a-second', role: 'owner', status: 'active' });
  const repo = w.services.chatRepository;
  for (let i = 0; i < 3; i += 1) await repo.noteAnsweredTurn({ householdId: w.a.household, adultId: 'adult-a-second', mayShow: true });
  await w.handle.pool.query("UPDATE household_roles SET role = 'member' WHERE id = 'role-a-second'");
  await assert.rejects(() => repo.closeNps({ adultId: 'adult-a-second', how: 'dismissed' }), error => error.code === 'CHAT_NPS_NOT_DUE' && error.statusCode === 409);
  const [row] = await w.db.many("SELECT closed_how FROM chat_nps_prompts WHERE adult_id = 'adult-a-second'");
  assert.equal(row.closed_how, null);
});

test('E9: closeNps after the analytics grant was revoked is 409 CHAT_NPS_NOT_DUE', opts, async t => {
  const w = await world(t);
  for (let i = 0; i < 3; i += 1) await w.ask();
  await w.revoke('an-a', w.a.adult);
  const result = await w.call('/api/v1/chat/nps', { method: 'POST', body: { dismissed: true } });
  assert.equal(result.status, 409, result.text);
  assert.equal(code(result), 'CHAT_NPS_NOT_DUE', result.text);
});

test('E10: feedback on a turn erased between the pre-read and the transaction is 404, not 500', opts, async t => {
  const w = await world(t);
  const { turn_id: turnId } = await w.ask();
  const repo = w.services.chatRepository;
  const realDatabase = repo.database;
  let erased = false;
  // The first read of the turn (the pre-read that finds the household for the lock) is followed by an erasure, as a concurrent household erasure would do.
  repo.database = new Proxy(realDatabase, {
    get(target, property) {
      if (property !== 'one') return Reflect.get(target, property);
      return async (sql, params) => {
        const row = await target.one(sql, params);
        if (!erased && /FROM chat_turns WHERE id = \?/.test(sql)) {
          erased = true;
          await target.run('DELETE FROM chat_turns WHERE id = ?', [turnId]);
        }
        return row;
      };
    },
  });
  t.after(() => { repo.database = realDatabase; });
  await assert.rejects(() => repo.setFeedback({ turnId, adultId: w.a.adult, value: 'up' }), error => error.code === 'CHAT_TURN_NOT_FOUND' && error.statusCode === 404);
  assert.equal((await w.feedbackRows(w.a.household)).length, 0);
});

// Runs `beforeFirst` once, right before the first call to any of the named methods on the repository's database handle.
function hookDatabase(t, repo, methods, beforeFirst) {
  const realDatabase = repo.database;
  let fired = false;
  repo.database = new Proxy(realDatabase, {
    get(target, property) {
      const original = Reflect.get(target, property);
      if (!methods.includes(property)) return original;
      return async (...args) => {
        if (!fired) { fired = true; await beforeFirst(); }
        return original.apply(target, args);
      };
    },
  });
  t.after(() => { repo.database = realDatabase; });
}

test('E11: an analytics revoke committing before the NPS write leaves no prompt row and answers due false', opts, async t => {
  const w = await world(t);
  const repo = w.services.chatRepository;
  // Base code has no transaction here, so its first database call is the INSERT; fixed code opens a transaction first.
  hookDatabase(t, repo, ['transaction', 'run'], () => w.revoke('an-a', w.a.adult));
  const result = await repo.noteAnsweredTurn({ householdId: w.a.household, adultId: w.a.adult, mayShow: true });
  assert.equal(result.due, false);
  assert.equal((await w.promptRows(w.a.household)).length, 0);
});

test('E12: closeNps with an expired analytics grant is 403 CONSENT_REQUIRED and the prompt stays open', opts, async t => {
  const w = await world(t);
  const repo = w.services.chatRepository;
  for (let i = 0; i < CHAT_NPS_AFTER_ANSWERS; i += 1) await repo.noteAnsweredTurn({ householdId: w.a.household, adultId: w.a.adult, mayShow: true });
  await w.handle.pool.query("UPDATE consent_grants SET expires_at = '2000-01-01T00:00:00.000Z' WHERE id = 'an-a'");
  await assert.rejects(() => repo.closeNps({ adultId: w.a.adult, how: 'dismissed' }), error => error.code === 'CONSENT_REQUIRED' && error.statusCode === 403);
  const [row] = await w.promptRows(w.a.household);
  assert.ok(row.shown_at);
  assert.equal(row.closed_how, null);
});

test('E13: an analytics revoke between the household pre-read and the transaction makes feedback 403 and stores no row', opts, async t => {
  const w = await world(t);
  const { turn_id: turnId } = await w.ask();
  const repo = w.services.chatRepository;
  hookDatabase(t, repo, ['transaction'], () => w.revoke('an-a', w.a.adult));
  await assert.rejects(() => repo.setFeedback({ turnId, adultId: w.a.adult, value: 'up' }), error => error.code === 'CONSENT_REQUIRED' && error.statusCode === 403);
  assert.equal((await w.feedbackRows(w.a.household)).length, 0);
});

test('E14: with a live analytics grant the counter grows per answered turn and the threshold call is due', opts, async t => {
  const w = await world(t);
  const repo = w.services.chatRepository;
  const flags = [];
  for (let i = 0; i < CHAT_NPS_AFTER_ANSWERS; i += 1) flags.push((await repo.noteAnsweredTurn({ householdId: w.a.household, adultId: w.a.adult, mayShow: true })).due);
  const [row] = await w.promptRows(w.a.household);
  assert.equal(row.answered_count, CHAT_NPS_AFTER_ANSWERS);
  assert.equal(flags.at(-1), true);
  assert.deepEqual(flags.slice(0, -1).filter(Boolean), []);
});
