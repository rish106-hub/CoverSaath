import test from 'node:test';
import assert from 'node:assert/strict';
import { handleHoldingFactsRoute } from '../src/server/routes/holding-facts-routes.js';
import { sanitizeAnalyticsEvent } from '../src/contracts/analytics-events.js';

// reading_confirmed analytics (ADR 0033): confirming a printed reading reports its fact class only, never the key, id or value, and a
// replay or a refused confirm reports nothing. Synthetic stubs; no database.

function world({ result = { factId: 'decl-1', factKey: 'sum_insured', status: 'user_confirmed', replay: false }, refuse = null, owner = true } = {}) {
  const events = [];
  const services = {
    holdings: {
      enabled: () => true,
      confirmReading: async () => { if (refuse) throw refuse; return result; },
    },
    holdingPipelineRepository: {
      householdOfHolding: async () => 'household-1',
      getHolding: async () => ({ id: 'holding-1', householdId: 'household-1' }),
    },
    households: { listActiveRoles: async () => (owner ? [{ role: 'owner' }] : [{ role: 'member' }]) },
    analytics: { track: async event => { events.push(event); return true; } },
  };
  const call = () => handleHoldingFactsRoute({
    req: { method: 'POST', headers: {} },
    url: new URL('http://127.0.0.1/api/v1/holdings/holding-1/facts/fact-own-1/confirm'),
    principal: { adultId: 'adult-1' },
    services,
  });
  return { call, events };
}

test('a confirmed personal value reports reading_confirmed with its fact class only', async () => {
  const { call, events } = world();
  const response = await call();
  assert.equal(response.status, 200);
  assert.deepEqual(events, [{ householdId: 'household-1', event: 'reading_confirmed', properties: { fact_class: 'personal_value' } }]);
  assert.deepEqual(sanitizeAnalyticsEvent(events[0].event, events[0].properties).properties, { fact_class: 'personal_value' });
  assert.doesNotMatch(JSON.stringify(events), /sum_insured|fact-own-1|decl-1|adult-1/);
});

test('a confirmed product term reports product_term', async () => {
  const { call, events } = world({ result: { factId: 'decl-2', factKey: 'room_rent_limit', status: 'user_confirmed', replay: false } });
  await call();
  assert.deepEqual(events.map(event => event.properties), [{ fact_class: 'product_term' }]);
});

test('a replay, a refused confirm or a non-owner reports nothing', async () => {
  const replay = world({ result: { factId: 'decl-1', factKey: 'sum_insured', status: 'user_confirmed', replay: true } });
  assert.equal((await replay.call()).status, 200);
  assert.equal(replay.events.length, 0);

  const refused = world({ refuse: Object.assign(new Error('gone'), { code: 'MEMORY_FACT_NOT_FOUND', statusCode: 404 }) });
  await assert.rejects(refused.call(), { code: 'MEMORY_FACT_NOT_FOUND' });
  assert.equal(refused.events.length, 0);

  const member = world({ owner: false });
  await assert.rejects(member.call(), { code: 'HOLDING_NOT_FOUND' });
  assert.equal(member.events.length, 0);
});

test('the allowlist refuses any other fact class or key for reading_confirmed', () => {
  assert.throws(() => sanitizeAnalyticsEvent('reading_confirmed', { fact_class: 'household_declaration' }));
  assert.throws(() => sanitizeAnalyticsEvent('reading_confirmed', { fact_class: 'personal_value', fact_key: 'sum_insured' }));
});
