// Tests for src/backend/services/chat-bundle-shadow.js: flag gating, the closed event shape, no content in the event, and that no
// input can make it throw. All data is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CHAT_BUNDLE_SHADOW_VERSION, bundleShadowEnabled, runBundleShadow } from '../src/backend/services/chat-bundle-shadow.js';
import { serviceEventLevel } from '../src/shared/logging/index.js';

const KEYS = [
  'event', 'version', 'code', 'holdings', 'items', 'cited', 'gaps', 'policyTerms', 'scheduleFacts', 'household', 'insurerProcess',
  'irdaiRules', 'computed', 'verdicts', 'hospitalNetwork', 'insurerRatios', 'ms',
];
const ENV = { CHAT_BUNDLE_SHADOW_ENABLED: 'true' };
const fact = holdingId => ({
  holdingId, factKey: 'sum_insured', scopeKey: '', status: 'extracted_unverified', value: { amountMinor: 987654321 }, alternatives: [],
  sourceIds: ['source-sentinel'], sourceTier: 'own_pdf',
});
const context = (overrides = {}) => ({
  holdingIds: ['holding-sentinel-a', 'holding-sentinel-b'],
  facts: [fact('holding-sentinel-a')],
  places: new Map([['source-sentinel', { page: 3, quote: 'quote-sentinel' }]]),
  documents: [{ holdingId: 'holding-sentinel-a', documentId: 'document-sentinel', own: true }],
  ...overrides,
});
const run = (overrides = {}) => {
  const events = [];
  const returned = runBundleShadow({
    env: ENV, mayReadFacts: true, intent: 'coverage_check', factKeys: ['sum_insured'], context: context(),
    onEvent: event => events.push(event), ...overrides,
  });
  assert.equal(returned, undefined);
  return events;
};

test('only the exact value true switches it on', () => {
  for (const env of [undefined, {}, { CHAT_BUNDLE_SHADOW_ENABLED: 'false' }, { CHAT_BUNDLE_SHADOW_ENABLED: 'TRUE' }]) {
    assert.equal(bundleShadowEnabled(env), false);
    assert.deepEqual(run({ env }), []);
  }
  assert.equal(bundleShadowEnabled(ENV), true);
  assert.equal(run().length, 1);
});

test('no read grant or no holding means no work and no event', () => {
  for (const mayReadFacts of [false, undefined, 'true']) assert.deepEqual(run({ mayReadFacts }), []);
  assert.deepEqual(run({ context: context({ holdingIds: [] }) }), []);
  assert.deepEqual(run({ context: undefined }), []);
});

test('the event has a closed key list, flat scalars and no content', () => {
  const [event] = run();
  assert.deepEqual(Object.keys(event), KEYS);
  for (const value of Object.values(event)) assert.ok(['string', 'number'].includes(typeof value));
  assert.deepEqual([event.version, event.code, event.holdings, event.items, event.cited], [CHAT_BUNDLE_SHADOW_VERSION, 'built', 2, 1, 1]);
  assert.deepEqual([event.scheduleFacts, event.household, event.policyTerms], ['ok:1', 'not_configured', 'empty:not_on_topic']);
  const text = JSON.stringify(event);
  for (const secret of ['sentinel', 'sum_insured', '987654321', 'coverage_check', 'eb:']) assert.ok(!text.includes(secret), secret);
});

test('facts of one holding are never counted for another', () => {
  const [event] = run({ context: context({ holdingIds: ['holding-sentinel-b'] }) });
  assert.deepEqual([event.items, event.scheduleFacts], [0, 'empty:no_document']);
});

test('a contract break reports invalid and hostile context reports error, both without throwing', () => {
  const [invalid] = run({ intent: 'What is my cover?' });
  assert.deepEqual([invalid.code, invalid.holdings, invalid.items, invalid.scheduleFacts], ['invalid', 2, 0, 'not_built']);
  const throwing = context();
  Object.defineProperty(throwing, 'facts', { get() { throw new Error('boom'); } });
  for (const hostile of [context({ facts: null }), context({ documents: null }), throwing]) {
    const [event] = run({ context: hostile });
    assert.deepEqual([event.code, event.items, event.gaps, event.verdicts], ['error', 0, 0, 'not_built']);
  }
  assert.doesNotThrow(() => runBundleShadow(null));
  assert.doesNotThrow(() => runBundleShadow());
});

test('a throwing listener is swallowed and the input is left unchanged', () => {
  const given = context();
  const before = structuredClone(given);
  assert.doesNotThrow(() => run({ context: given, onEvent: () => { throw new Error('listener'); } }));
  assert.deepEqual(given, before);
  assert.ok(!Object.isFrozen(given.facts[0].value) && !Object.isFrozen(given.places.get('source-sentinel')));
});

test('the event is logged at info level', () => {
  assert.equal(serviceEventLevel('chat_bundle_shadow'), 'info');
});
