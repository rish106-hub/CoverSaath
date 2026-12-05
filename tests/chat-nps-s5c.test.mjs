import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createApiServer } from '../src/server/create-server.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { ANALYTICS_CONSENT_SCOPE } from '../src/contracts/analytics-events.js';

// S5c: answer_shown, the backend-owned nps_due on the SSE answer event, and POST /api/v1/chat/nps (migration 082, flag CHAT_FEEDBACK_ENABLED). Real HTTP server and
// real chat turns on the synthetic household, with the model off, so a stored-fact question is an answered turn and a decline or a miss is not. The NPS
// score must reach no table but analytics_outbox. Needs PostgreSQL (TEST_DATABASE_URL). No live provider call.

const opts = postgresTestOptions();
const SALT = 'test-analytics-salt-not-a-secret';
const ENV = { HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', CHAT_FEEDBACK_ENABLED: 'true', ANALYTICS_ENABLED: 'true', ANALYTICS_DISTINCT_ID_SALT: SALT, KNOWVIA_BOOTSTRAP_TOKEN: 'coversaath-test-bootstrap-token-0024' };
const ANSWERED = 'what is the room rent limit?';
const DECLINED = 'Will my claim be approved?';
const OFF_TOPIC = 'What is the capital of France?';

async function world(t, { env = ENV, consent = true } = {}) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  const services = createBackendServices(db, { env });
  await insert(handle.pool, 'adult_users', { id: 'adult-a-member' });
  await insert(handle.pool, 'household_roles', { id: 'role-a-member', household_id: a.household, adult_user_id: 'adult-a-member', role: 'member', status: 'active' });
  await insert(handle.pool, 'consent_grants', { id: 'cr-a', household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  const grantAnalytics = async () => {
    await insert(handle.pool, 'consent_grants', { id: 'an-a', household_id: a.household, subject_adult_id: a.adult, purpose: 'analytics' });
    await insert(handle.pool, 'consent_scopes', { id: 'an-a-scope', consent_grant_id: 'an-a', resource_type: ANALYTICS_CONSENT_SCOPE.resourceType, action: ANALYTICS_CONSENT_SCOPE.action, data_category: ANALYTICS_CONSENT_SCOPE.dataCategory, recipient: ANALYTICS_CONSENT_SCOPE.recipient });
  };
  if (consent) await grantAnalytics();
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  await services.memoryFacts.insertFact({
    householdId: a.household, holdingId: holding.id, factKey: 'room_rent_limit', tier: 'ida_wording', status: 'reviewed_reference', value: { value: { amountMinor: 500_000 }, alternatives: [] }, consentGrantId: 'cr-a',
    provenance: { sourceDocumentId: a.document }, referenceRef: { refId: 'ref-1', cacheKey: 'cache-1', version: '1', quote: 'as published' },
  });
  const token = {};
  for (const [key, adult] of [['owner', a.adult], ['member', 'adult-a-member']]) token[key] = (await services.auth.issueSession({ adultUserId: adult })).token;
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
  const ask = async (message = ANSWERED, who = 'owner') => {
    const created = await call('/api/v1/chat/threads', { method: 'POST', body: { household_id: a.household, holding_id: holding.id }, who });
    assert.equal(created.status, 201, created.text);
    const turn = await call(`/api/v1/chat/threads/${created.data.thread.id}/turns`, { method: 'POST', body: { message }, who });
    assert.equal(turn.status, 200, turn.text);
    return JSON.parse(/^event: answer\ndata: (.*)$/m.exec(turn.text)[1]);
  };
  const nps = (body, who = 'owner') => call('/api/v1/chat/nps', { method: 'POST', body, who });
  const prompts = () => db.many('SELECT * FROM chat_nps_prompts ORDER BY adult_id');
  const outbox = async (event, expected) => {
    for (let i = 0; i < 40; i += 1) {
      const found = await db.many('SELECT * FROM analytics_outbox WHERE event = ? ORDER BY created_at', [event]);
      if (found.length >= expected) return found;
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    return db.many('SELECT * FROM analytics_outbox WHERE event = ? ORDER BY created_at', [event]);
  };
  // Counts every NPS state query, so a flag-off, non-owner or not-answered turn can be proven to run none.
  const npsQueries = { count: 0 };
  const original = services.chatRepository.noteAnsweredTurn.bind(services.chatRepository);
  services.chatRepository.noteAnsweredTurn = async args => { npsQueries.count += 1; return original(args); };
  return { ...fresh, a, services, call, ask, nps, prompts, outbox, npsQueries, grantAnalytics };
}

test('nps_due is false, false, true on the 3rd answered question and false on the 4th', opts, async t => {
  const w = await world(t);
  const flags = [];
  for (let i = 0; i < 4; i += 1) flags.push((await w.ask()).nps_due);
  assert.deepEqual(flags, [false, false, true, false]);
  const [row] = await w.prompts();
  assert.equal(row.answered_count, 4);
  assert.ok(row.shown_at);
});

test('two concurrent 3rd answered turns give exactly one nps_due true', opts, async t => {
  const w = await world(t);
  await w.ask(); await w.ask();
  const [first, second] = await Promise.all([w.ask(), w.ask()]);
  assert.deepEqual([first.nps_due, second.nps_due].sort(), [false, true]);
});

test('declined and not-found turns do not count toward nps_due', opts, async t => {
  const w = await world(t);
  const flags = [];
  for (const message of [DECLINED, OFF_TOPIC, DECLINED]) flags.push((await w.ask(message)).nps_due);
  for (let i = 0; i < 2; i += 1) flags.push((await w.ask()).nps_due);
  assert.deepEqual(flags, [false, false, false, false, false]);
  assert.equal((await w.prompts())[0].answered_count, 2);
  assert.equal(w.npsQueries.count, 2, 'no NPS query ran for the declined turns');
});

test('without analytics consent no prompt row is written and nps_due stays false; after the grant three more answered turns make it true (#391)', opts, async t => {
  const w = await world(t, { consent: false });
  const flags = [];
  for (let i = 0; i < 3; i += 1) flags.push((await w.ask()).nps_due);
  assert.deepEqual(flags, [false, false, false]);
  assert.deepEqual(await w.prompts(), [], 'no counter grows without consent');
  await w.grantAnalytics();
  const after = [];
  for (let i = 0; i < 3; i += 1) after.push((await w.ask()).nps_due);
  assert.deepEqual(after, [false, false, true], 'answers asked before the grant do not count');
});

test('a non-owner member never gets nps_due true, has no prompt row and runs no NPS query', opts, async t => {
  const w = await world(t);
  for (let i = 0; i < 4; i += 1) assert.equal((await w.ask(ANSWERED, 'member')).nps_due, false);
  assert.equal((await w.prompts()).length, 0);
  assert.equal(w.npsQueries.count, 0);
});

test('flag off (unset, false, TRUE): no nps_due key, no prompt row, no answer_shown row, no NPS query', opts, async t => {
  for (const flag of [undefined, 'false', 'TRUE']) {
    const env = { ...ENV }; delete env.CHAT_FEEDBACK_ENABLED; if (flag !== undefined) env.CHAT_FEEDBACK_ENABLED = flag;
    const w = await world(t, { env });
    for (let i = 0; i < 4; i += 1) assert.ok(!('nps_due' in await w.ask()), `no nps_due key with ${flag}`);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal((await w.prompts()).length, 0);
    assert.equal((await w.db.many("SELECT id FROM analytics_outbox WHERE event = 'answer_shown'")).length, 0);
    assert.equal(w.npsQueries.count, 0);
    assert.equal((await w.nps({ score: 9 })).data.error.code, 'CHAT_FEEDBACK_DISABLED');
  }
});

test('answer_shown outbox row per stored turn carries exactly verdict, fallback and source equal to the stored turn', opts, async t => {
  const w = await world(t);
  for (const message of [ANSWERED, DECLINED, OFF_TOPIC]) await w.ask(message);
  const rows = await w.outbox('answer_shown', 3);
  assert.equal(rows.length, 3);
  const stored = await w.db.many("SELECT verdict, fallback_kind, answer_source FROM chat_turns WHERE role = 'assistant' ORDER BY created_at, turn_index");
  const sent = rows.map(row => JSON.parse(row.properties_json));
  for (const props of sent) assert.deepEqual(Object.keys(props).sort(), ['fallback', 'source', 'verdict']);
  const key = props => `${props.verdict}|${props.fallback}|${props.source}`;
  assert.deepEqual(sent.map(key).sort(), stored.map(row => `${row.verdict}|${row.fallback_kind}|${row.answer_source}`).sort());
});

test('answer_shown is not emitted without analytics consent or with analytics off', opts, async t => {
  for (const [env, consent] of [[ENV, false], [{ ...ENV, ANALYTICS_ENABLED: 'false' }, true]]) {
    const w = await world(t, { env, consent });
    await w.ask();
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal((await w.db.many('SELECT id FROM analytics_outbox')).length, 0);
  }
});

test('nps route: score 9 after due is 200 with one nps_answered row, and the same again sends no second row; the score is stored nowhere else', opts, async t => {
  const w = await world(t);
  for (let i = 0; i < 3; i += 1) await w.ask();
  const first = await w.nps({ score: 9 });
  assert.deepEqual([first.status, first.data], [200, { nps: { closed: 'answered' } }]);
  const rows = await w.outbox('nps_answered', 1);
  assert.equal(rows.length, 1);
  assert.deepEqual(JSON.parse(rows[0].properties_json), { score: 9 });
  assert.equal((await w.nps({ score: 9 })).status, 200);
  assert.equal((await w.nps({ score: 3 })).status, 200, 'the other number is the same outcome: a replay');
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal((await w.outbox('nps_answered', 1)).length, 1);
  // The score is in no table but analytics_outbox: no column is named for it, and no row of another table carries a score key.
  const scoreColumns = await w.db.many("SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name ILIKE '%score%'");
  assert.deepEqual(scoreColumns.filter(row => !['coverage_parameter_records', 'human_reviews', 'evidence_facts'].includes(row.table_name) && row.table_name !== 'analytics_outbox'), [], 'no score column in a table added for NPS');
  assert.ok(!scoreColumns.some(row => row.table_name === 'chat_nps_prompts'));
  const tables = (await w.db.many("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'")).map(row => row.name).filter(name => name !== 'analytics_outbox');
  for (const name of tables) assert.equal(Number((await w.db.one(`SELECT count(*) AS n FROM ${name} AS r WHERE row_to_json(r)::text ~ '"score":'`)).n), 0, name);
});

test('nps route: dismissed after an answer is 409 CHAT_NPS_CLOSED; before due is 409 CHAT_NPS_NOT_DUE; a dismissal sends nps_dismissed once', opts, async t => {
  const w = await world(t);
  const early = await w.nps({ score: 9 });
  assert.deepEqual([early.status, early.data.error.code], [409, 'CHAT_NPS_NOT_DUE']);
  for (let i = 0; i < 3; i += 1) await w.ask();
  assert.equal((await w.nps({ dismissed: true })).data.nps.closed, 'dismissed');
  assert.equal((await w.nps({ dismissed: true })).status, 200);
  const closed = await w.nps({ score: 9 });
  assert.deepEqual([closed.status, closed.data.error.code], [409, 'CHAT_NPS_CLOSED']);
  assert.equal((await w.outbox('nps_dismissed', 1)).length, 1);
  assert.equal((await w.db.many("SELECT id FROM analytics_outbox WHERE event = 'nps_answered'")).length, 0);
});

test('nps route: a non-owner member changes no prompt state', opts, async t => {
  const w = await world(t);
  for (let i = 0; i < 3; i += 1) await w.ask();
  const before = await w.prompts();
  const result = await w.nps({ score: 9 }, 'member');
  assert.deepEqual([result.status, result.data.error.code], [409, 'CHAT_NPS_NOT_DUE']);
  assert.deepEqual(await w.prompts(), before);
});

test('nps route: 400 CHAT_REQUEST_INVALID for score 11, 9.5, score with dismissed, a comment key, dismissed false and an empty body; nothing is emitted without consent', opts, async t => {
  const w = await world(t);
  for (let i = 0; i < 3; i += 1) await w.ask();
  for (const body of [{ score: 11 }, { score: 9.5 }, { score: -1 }, { score: '9' }, { score: 9, dismissed: true }, { comment: 'x' }, { dismissed: false }, {}]) {
    const result = await w.nps(body);
    assert.deepEqual([result.status, result.data.error.code], [400, 'CHAT_REQUEST_INVALID'], JSON.stringify(body));
  }
  assert.equal((await w.prompts())[0].closed_how, null);
  const noConsent = await world(t, { consent: false });
  for (let i = 0; i < 3; i += 1) await noConsent.ask();
  assert.deepEqual(await noConsent.prompts(), [], 'no prompt row without consent');
  assert.equal((await noConsent.nps({ score: 9 })).data.error.code, 'CHAT_NPS_NOT_DUE');
  assert.equal((await noConsent.db.many('SELECT id FROM analytics_outbox')).length, 0);
});

test('nps route: the 11th call in a minute is 429 CHAT_FEEDBACK_RATE_LIMITED', opts, async t => {
  const w = await world(t);
  for (let i = 0; i < 10; i += 1) assert.equal((await w.nps({ score: 11 })).status, 400);
  const limited = await w.nps({ score: 9 });
  assert.deepEqual([limited.status, limited.data.error.code], [429, 'CHAT_FEEDBACK_RATE_LIMITED']);
});

test('erasure: household erasure deletes the prompt row, and deleting the adult cascades', opts, async t => {
  const w = await world(t);
  for (let i = 0; i < 3; i += 1) await w.ask();
  assert.equal((await w.prompts()).length, 1);
  // A second owner adult with a prompt row of their own: deleting the adult takes the row (ON DELETE CASCADE).
  await insert(w.handle.pool, 'adult_users', { id: 'adult-a-extra' });
  await insert(w.handle.pool, 'household_roles', { id: 'role-a-extra', household_id: w.a.household, adult_user_id: 'adult-a-extra', role: 'owner', status: 'active' });
  await w.handle.pool.query("INSERT INTO chat_nps_prompts (adult_id, household_id, answered_count, created_at, updated_at) VALUES ('adult-a-extra', $1, 1, now()::text, now()::text)", [w.a.household]);
  await w.handle.pool.query("DELETE FROM household_roles WHERE id = 'role-a-extra'");
  await w.handle.pool.query("DELETE FROM adult_users WHERE id = 'adult-a-extra'");
  assert.deepEqual((await w.prompts()).map(row => row.adult_id), [w.a.adult]);
  const result = await w.services.erasure.eraseHousehold({ householdId: w.a.household, actor: { type: 'adult_user', id: w.a.adult }, reason: 'data_subject_request' });
  assert.ok(result);
  assert.equal((await w.prompts()).length, 0);
});
