// B23 analytics erasure queue (migration 089): household erasure and withdrawal of the analytics grant queue a provider-side deletion,
// the drain walks pending -> person_set -> requested, and the PostHog eraser sends the documented request. Synthetic data only;
// no live PostHog call: the eraser is a stub and the HTTP and SDK clients are local fakes.
import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { at, insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { AnalyticsErasureRepository } from '../src/backend/repositories/analytics-erasure-repository.js';
import { distinctIdHash } from '../src/backend/repositories/analytics-outbox-repository.js';
import { ANALYTICS_CONSENT_SCOPE } from '../src/contracts/analytics-events.js';
import { createPosthogEraser } from '../src/integrations/index.js';
import { startAnalyticsErasureDrain } from '../src/server/worker.js';

const opts = postgresTestOptions();
const SALT = 'test-analytics-salt-not-a-secret';
const ENV = { ANALYTICS_ENABLED: 'true', ANALYTICS_DISTINCT_ID_SALT: SALT };
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

async function world(t, env = ENV) {
  const fresh = await freshDatabase(t);
  const a = await seedWorld(fresh.handle.pool, 'a');
  const b = await seedWorld(fresh.handle.pool, 'b');
  const services = createBackendServices(fresh.db, { env });
  return { ...fresh, a, b, services };
}
async function grantAnalytics(pool, w, { id = `an-${w.household}`, revoked = false } = {}) {
  await insert(pool, 'consent_grants', { id, household_id: w.household, subject_adult_id: w.adult, purpose: 'analytics', ...(revoked ? { revoked_at: at } : {}) });
  await insert(pool, 'consent_scopes', {
    id: `${id}-scope`, consent_grant_id: id, resource_type: ANALYTICS_CONSENT_SCOPE.resourceType, action: ANALYTICS_CONSENT_SCOPE.action,
    data_category: ANALYTICS_CONSENT_SCOPE.dataCategory, recipient: ANALYTICS_CONSENT_SCOPE.recipient,
  });
}
const erase = (services, w) => services.erasure.eraseHousehold({ householdId: w.household, actor: { type: 'adult_user', id: w.adult }, reason: 'data_subject_request' });
const requests = db => db.many('SELECT * FROM analytics_erasure_requests ORDER BY id');

// A clock the test moves by hand, so the 10 minute, 1 hour and 30 day rules are exercised without waiting.
function movingClock(start = new Date('2026-12-01T00:00:00.000Z')) {
  let now = start.getTime();
  const clock = () => new Date(now);
  clock.advance = ms => { now += ms; };
  return clock;
}
const stubEraser = ({ personsFound = 1, failIdentify = false, failDelete = false } = {}) => {
  const calls = { identify: [], bulkDelete: [] };
  return {
    calls,
    async identify(hash) { calls.identify.push(hash); if (failIdentify) throw new Error('down'); },
    async bulkDelete(hash) { calls.bulkDelete.push(hash); if (failDelete) throw new Error('down'); return { personsFound }; },
  };
};

test('P1 erasing a household that held an analytics grant (active or revoked) queues one pending row; one that never did queues none', opts, async t => {
  const { services, a, b, handle, db } = await world(t);
  const c = await seedWorld(handle.pool, 'c');
  await grantAnalytics(handle.pool, a);
  await grantAnalytics(handle.pool, b, { revoked: true });
  await erase(services, a);
  let rows = await requests(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].state, 'pending');
  assert.equal(rows[0].distinct_id_hash, distinctIdHash(a.household, SALT));
  assert.equal(rows[0].attempts, 0);
  await erase(services, b);
  rows = await requests(db);
  assert.deepEqual(rows.map(row => row.distinct_id_hash).sort(), [distinctIdHash(a.household, SALT), distinctIdHash(b.household, SALT)].sort());
  await erase(services, c);
  assert.equal((await requests(db)).length, 2, 'a household that never held an analytics grant queues nothing');
});

test('P1b the queue holds no household id column and no event content', opts, async t => {
  const { db } = await world(t);
  const columns = (await db.many(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'analytics_erasure_requests' ORDER BY column_name`)).map(row => row.column_name);
  assert.deepEqual(columns, ['attempts', 'created_at', 'distinct_id_hash', 'id', 'next_attempt_at', 'state', 'updated_at']);
});

test('P2 revoking the analytics grant queues one row; erasing the household afterwards leaves it at one (idempotent)', opts, async t => {
  const { services, a, b, handle, db } = await world(t);
  await grantAnalytics(handle.pool, a);
  await grantAnalytics(handle.pool, b);
  await services.consents.revoke({ grantId: `an-${a.household}`, revokedByAdultId: a.adult });
  assert.equal((await requests(db)).length, 1);
  assert.equal((await requests(db))[0].distinct_id_hash, distinctIdHash(a.household, SALT));
  await erase(services, a);
  assert.equal((await requests(db)).length, 1, 'the erasure enqueue is a no-op while the request is open');
  // Revoking a grant of another purpose queues nothing.
  await services.consents.revoke({ grantId: b.consent, revokedByAdultId: b.adult });
  assert.equal((await requests(db)).length, 1);
});

test('P2b erasing a household whose analytics grant is still active queues exactly one row (the internal revoke and the erasure hook share one)', opts, async t => {
  const { services, a, handle, db } = await world(t);
  await grantAnalytics(handle.pool, a);
  await erase(services, a);
  assert.equal((await requests(db)).length, 1);
});

test('P3 an erasure that fails after the enqueue rolls the queue row back with it', opts, async t => {
  const { services, a, handle, db } = await world(t);
  await grantAnalytics(handle.pool, a, { revoked: true });
  const queue = services.erasure.analyticsErasure;
  assert.ok(queue);
  const enqueue = queue.enqueue.bind(queue);
  queue.enqueue = async args => { await enqueue(args); throw new Error('boom'); };
  await assert.rejects(erase(services, a), /boom/);
  assert.equal((await requests(db)).length, 0);
  assert.equal((await db.one('SELECT status FROM households WHERE id = ?', [a.household])).status, 'active');
});

test('P4 drain: identify once -> person_set (next try in 10 minutes), bulk delete once -> requested', opts, async t => {
  const { db } = await world(t);
  const clock = movingClock();
  const queue = new AnalyticsErasureRepository(db, { clock, salt: SALT });
  assert.equal(await queue.enqueue({ householdId: 'household-x' }), true);
  const hash = distinctIdHash('household-x', SALT);
  const eraser = stubEraser();
  assert.deepEqual({ ...await queue.drain({ eraser }) }, { identified: 1, requested: 0, retried: 0, gave_up: 0, purged: 0 });
  assert.deepEqual(eraser.calls, { identify: [hash], bulkDelete: [] });
  assert.equal((await requests(db))[0].state, 'person_set');
  // Not due yet: nothing is called.
  assert.deepEqual({ ...await queue.drain({ eraser }) }, { identified: 0, requested: 0, retried: 0, gave_up: 0, purged: 0 });
  clock.advance(10 * MINUTE + 1000);
  assert.deepEqual({ ...await queue.drain({ eraser }) }, { identified: 0, requested: 1, retried: 0, gave_up: 0, purged: 0 });
  assert.deepEqual(eraser.calls, { identify: [hash], bulkDelete: [hash] });
  assert.equal((await requests(db))[0].state, 'requested');
  // A finished request never runs again and frees the hash for a later request.
  clock.advance(HOUR);
  await queue.drain({ eraser });
  assert.equal(eraser.calls.identify.length, 1);
  assert.equal(await queue.enqueue({ householdId: 'household-x' }), true);
});

test('P4b a delete that finds no person is retried hourly and given up at the 48th attempt', opts, async t => {
  const { db } = await world(t);
  const clock = movingClock();
  const queue = new AnalyticsErasureRepository(db, { clock, salt: SALT });
  await queue.enqueue({ householdId: 'household-x' });
  const eraser = stubEraser({ personsFound: 0 });
  await queue.drain({ eraser });
  clock.advance(11 * MINUTE);
  for (let attempt = 1; attempt <= 47; attempt += 1) {
    assert.deepEqual({ ...await queue.drain({ eraser }) }, { identified: 0, requested: 0, retried: 1, gave_up: 0, purged: 0 }, `attempt ${attempt}`);
    assert.deepEqual({ ...await queue.drain({ eraser }) }, { identified: 0, requested: 0, retried: 0, gave_up: 0, purged: 0 }, 'not due again within the hour');
    clock.advance(HOUR + 1000);
  }
  assert.equal((await requests(db))[0].attempts, 47);
  assert.deepEqual({ ...await queue.drain({ eraser }) }, { identified: 0, requested: 0, retried: 0, gave_up: 1, purged: 0 });
  const [row] = await requests(db);
  assert.equal(row.state, 'gave_up');
  assert.equal(row.attempts, 48);
  assert.equal(eraser.calls.bulkDelete.length, 48);
});

test('P4c a failing identify or delete counts an attempt and retries in an hour; a gave_up row is purged after 30 days', opts, async t => {
  const { db } = await world(t);
  const clock = movingClock();
  const queue = new AnalyticsErasureRepository(db, { clock, salt: SALT });
  await queue.enqueue({ householdId: 'household-x' });
  assert.deepEqual({ ...await queue.drain({ eraser: stubEraser({ failIdentify: true }) }) }, { identified: 0, requested: 0, retried: 1, gave_up: 0, purged: 0 });
  assert.equal((await requests(db))[0].state, 'pending');
  clock.advance(HOUR + 1000);
  await queue.drain({ eraser: stubEraser() });
  clock.advance(11 * MINUTE);
  assert.equal((await queue.drain({ eraser: stubEraser({ failDelete: true }) })).retried, 1);
  await db.run(`UPDATE analytics_erasure_requests SET state = 'gave_up', attempts = 48, updated_at = ?`, [clock().toISOString()]);
  clock.advance(29 * DAY);
  assert.equal((await queue.drain({ eraser: stubEraser() })).purged, 0);
  clock.advance(2 * DAY);
  assert.equal((await queue.drain({ eraser: stubEraser() })).purged, 1);
  assert.equal((await requests(db)).length, 0);
});

test('P4d without an eraser nothing is read or changed', opts, async t => {
  const { db } = await world(t);
  const queue = new AnalyticsErasureRepository(db, { salt: SALT });
  await queue.enqueue({ householdId: 'household-x' });
  assert.deepEqual({ ...await queue.drain({ eraser: null }) }, { identified: 0, requested: 0, retried: 0, gave_up: 0, purged: 0 });
  assert.equal((await requests(db))[0].state, 'pending');
});

test('P6 a salt shorter than 16 characters queues nothing, on withdrawal and on erasure', opts, async t => {
  const { services, a, b, handle, db } = await world(t, { ANALYTICS_ENABLED: 'true', ANALYTICS_DISTINCT_ID_SALT: 'too-short' });
  await grantAnalytics(handle.pool, a);
  await grantAnalytics(handle.pool, b);
  await services.consents.revoke({ grantId: `an-${a.household}`, revokedByAdultId: a.adult });
  await erase(services, b);
  assert.equal((await requests(db)).length, 0);
});

test('the queue runs while ANALYTICS_ENABLED is off (erasure must not depend on collection)', opts, async t => {
  const { services, a, handle, db } = await world(t, { ANALYTICS_DISTINCT_ID_SALT: SALT });
  await grantAnalytics(handle.pool, a);
  await erase(services, a);
  assert.equal((await requests(db)).length, 1);
  const eraser = stubEraser();
  assert.equal((await services.analytics.drainErasures({ eraser })).identified, 1);
  assert.equal((await services.analytics.drainErasures({ eraser: null })).skipped, true);
});

const FULL_ENV = Object.freeze({
  POSTHOG_API_KEY: 'phc_test_not_a_secret', POSTHOG_HOST: 'https://eu.i.posthog.com',
  POSTHOG_PERSONAL_API_KEY: 'phx_test_not_a_secret', POSTHOG_PROJECT_ID: '12345', POSTHOG_PRIVATE_API_HOST: 'https://eu.posthog.com',
});

test('P5 createPosthogEraser is null unless every setting is present and the private host is exactly the EU or US app host', () => {
  const clientFactory = () => ({ captureImmediate: async () => {}, shutdown: async () => {} });
  assert.ok(createPosthogEraser({ env: FULL_ENV, clientFactory }));
  assert.ok(createPosthogEraser({ env: { ...FULL_ENV, POSTHOG_PRIVATE_API_HOST: 'https://us.posthog.com' }, clientFactory }));
  for (const key of Object.keys(FULL_ENV)) {
    const env = { ...FULL_ENV }; delete env[key];
    assert.equal(createPosthogEraser({ env, clientFactory }), null, `missing ${key}`);
  }
  for (const host of ['https://eu.i.posthog.com', 'https://eu.posthog.com/', 'http://eu.posthog.com', 'https://evil.example', 'https://eu.posthog.com.evil.example', '']) {
    assert.equal(createPosthogEraser({ env: { ...FULL_ENV, POSTHOG_PRIVATE_API_HOST: host }, clientFactory }), null, host);
  }
  for (const id of ['abc', '12 34', '1234567890123', '']) assert.equal(createPosthogEraser({ env: { ...FULL_ENV, POSTHOG_PROJECT_ID: id }, clientFactory }), null, id);
});

test('P4e the eraser identifies with a $set capture and bulk deletes with the documented request', async () => {
  const hash = 'a'.repeat(64);
  const captured = [];
  const fetched = [];
  const clientFactory = () => ({ captureImmediate: async input => { captured.push(input); }, shutdown: async () => {} });
  const fetchImpl = async (url, init) => { fetched.push({ url, init }); return { status: 202, json: async () => ({ persons_found: 1 }) }; };
  const eraser = createPosthogEraser({ env: FULL_ENV, fetchImpl, clientFactory });
  await eraser.identify(hash);
  assert.deepEqual(captured, [{ distinctId: hash, event: '$set', properties: { $set: { erasure_requested: true } }, disableGeoip: true }]);
  assert.deepEqual(await eraser.bulkDelete(hash), { personsFound: 1 });
  assert.equal(fetched.length, 1);
  assert.equal(fetched[0].url, 'https://eu.posthog.com/api/projects/12345/persons/bulk_delete/');
  assert.equal(fetched[0].init.method, 'POST');
  assert.equal(fetched[0].init.headers.Authorization, 'Bearer phx_test_not_a_secret');
  assert.equal(fetched[0].init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(fetched[0].init.body), { distinct_ids: [hash], delete_events: true });
  assert.ok(fetched[0].init.signal, 'a timeout signal is set');
  await assert.rejects(eraser.identify('not-a-hash'), { code: 'POSTHOG_INPUT_INVALID' });
  await assert.rejects(eraser.bulkDelete('not-a-hash'), { code: 'POSTHOG_INPUT_INVALID' });
});

test('P4f anything but a 202, a network error or a client error is a coded failure that leaks no body or key', async () => {
  const hash = 'b'.repeat(64);
  const clientFactory = () => ({ captureImmediate: async () => { throw new Error('phc_test_not_a_secret exploded'); }, shutdown: async () => {} });
  for (const fetchImpl of [
    async () => ({ status: 200, json: async () => ({ persons_found: 1 }) }),
    async () => ({ status: 401, json: async () => ({ detail: 'phx_test_not_a_secret rejected' }) }),
    async () => { throw new Error('socket phx_test_not_a_secret'); },
  ]) {
    const eraser = createPosthogEraser({ env: FULL_ENV, fetchImpl, clientFactory });
    await assert.rejects(eraser.bulkDelete(hash), error => error.code === 'POSTHOG_DELETE_FAILED' && !/phx_|phc_|detail/.test(error.message));
    await assert.rejects(eraser.identify(hash), error => error.code === 'POSTHOG_SEND_FAILED' && !/phx_|phc_/.test(error.message));
  }
  const eraser = createPosthogEraser({ env: FULL_ENV, clientFactory, fetchImpl: async () => ({ status: 202, json: async () => ({}) }) });
  assert.deepEqual(await eraser.bulkDelete(hash), { personsFound: 0 });
});

test('off switch: with any of the three private-API settings missing there is no eraser and no drain timer', () => {
  const clientFactory = () => ({ captureImmediate: async () => {}, shutdown: async () => {} });
  for (const key of ['POSTHOG_PERSONAL_API_KEY', 'POSTHOG_PROJECT_ID', 'POSTHOG_PRIVATE_API_HOST']) {
    const env = { ...FULL_ENV }; delete env[key];
    assert.equal(createPosthogEraser({ env, clientFactory }), null, key);
    assert.equal(startAnalyticsErasureDrain({ services: {}, env }), null, `${key}: no timer`);
  }
});

test('worker: no timer without an eraser; one tick logs counts only; a failing drain logs a code only', async () => {
  assert.equal(startAnalyticsErasureDrain({ services: {}, env: {}, eraser: null }), null);
  assert.throws(() => startAnalyticsErasureDrain({ services: {}, env: { ANALYTICS_ERASURE_DRAIN_MS: '59999' }, eraser: {} }), /ANALYTICS_ERASURE_DRAIN_MS/);
  const logs = [];
  const eraser = { close: async () => {} };
  let outcome = { identified: 2, requested: 0, retried: 0, gave_up: 0, purged: 0 };
  const drain = startAnalyticsErasureDrain({ services: { analytics: { drainErasures: async () => { if (outcome instanceof Error) throw outcome; return outcome; } } }, env: {}, eraser, log: entry => logs.push(entry) });
  await drain.tick();
  outcome = new Error('secret detail');
  await drain.tick();
  await drain.stop();
  assert.deepEqual(logs, [{ type: 'analytics.erasure_drained', identified: 2, requested: 0, retried: 0, gave_up: 0, purged: 0 }, { type: 'analytics.erasure_drain_failed', code: 'ANALYTICS_ERASURE_DRAIN_FAILED' }]);
});
