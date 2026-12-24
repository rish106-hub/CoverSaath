// Tests for src/backend/services/chat-bundle-shadow.js: flag gating, the closed event shape, no content in the event, and that no
// input can make it throw. All data is synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CHAT_BUNDLE_SHADOW_VERSION, bundleShadowEnabled, runBundleShadow } from '../src/backend/services/chat-bundle-shadow.js';
import { createCheckedTermsLoader } from '../src/backend/services/checked-terms-loader.js';
import { createLogger, serviceEventLevel } from '../src/shared/logging/index.js';
import { BUNDLE_SHADOW_REASONS } from '../src/shared/logging/logger.js';
import { BUNDLE_EMPTY_REASONS, BUNDLE_FAILED_REASONS } from '../src/contracts/evidence-bundle.js';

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

// A loader over synthetic ports: one reviewed waiting-period term for the first holding.
const loadProducts = async env => createCheckedTermsLoader({
  env,
  fssHandoffs: { async linkFor() { return { householdId: 'house-1', versionId: 'synthetic-version-1', confidence: 'high' }; } },
  referenceCache: { async get() { return { fresh: true, body: { version: { versionId: 'synthetic-version-1' }, documents: [{ sha256: 'a'.repeat(64) }] } }; } },
  productTerms: {
    async productTermsFor() {
      return { truncated: false, standardClauses: [], terms: [{
        termKey: 'wait.ped', source: 'reviewed', trust: 'reviewed', plainAnswer: true, status: null, value: { days: 1095 }, conditions: [], exceptions: [], scopeNote: null,
        citation: { documentSha256: 'a'.repeat(64), pageNumber: 7, quote: 'Pre-existing diseases are covered after 36 months of cover', quote2: null },
        reviewed: { factKey: 'waiting_ped' }, reads: [],
      }] };
    },
  },
  holdingRepository: { async currentMemory() { return []; } },
}).load({ householdId: 'house-1', holdingIds: ['holding-sentinel-a'], mayReadFacts: true });

const PED_ASK = { factKeys: ['sum_insured', 'waiting_ped'] };
const untimed = ([event]) => ({ ...event, ms: 0 });

test('E1 a run without products reports the same event as one with an empty map', () => {
  assert.deepEqual(untimed(run(PED_ASK)), untimed(run({ ...PED_ASK, products: new Map() })));
  assert.equal(run(PED_ASK)[0].policyTerms, 'empty:no_wording');
});

test('E2 a loaded product fills the policy terms slot and adds one cited item', async () => {
  const [before] = run(PED_ASK);
  const [after] = run({ ...PED_ASK, products: await loadProducts({ CHAT_CHECKED_TERMS_ENABLED: 'true' }) });
  assert.deepEqual([after.code, after.policyTerms, after.cited], ['built', 'ok:1', before.cited + 1]);
});

test('E3 a loader with its flag off leaves the event unchanged', async () => {
  assert.deepEqual(untimed(run({ ...PED_ASK, products: await loadProducts({}) })), untimed(run(PED_ASK)));
});

// The same split and call as the server's service event sink, so the assertion covers the line an operator reads.
const logged = event => {
  const lines = [];
  const logger = createLogger({ env: {}, destination: { write: line => lines.push(line) } });
  const { event: name, ...fields } = event;
  logger.log(serviceEventLevel(name, fields), name, fields);
  assert.equal(lines.length, 1);
  return JSON.parse(lines[0]);
};

test('L1 every field of a real shadow payload survives the logger', async () => {
  const [built] = run();
  const [loaded] = run({ ...PED_ASK, products: await loadProducts({ CHAT_CHECKED_TERMS_ENABLED: 'true' }) });
  const [invalid] = run({ intent: 'What is my cover?' });
  for (const event of [built, loaded, invalid]) {
    const line = logged(event);
    for (const [key, value] of Object.entries(event)) assert.deepEqual(line[key], value, key);
    assert.equal(line.droppedFields, undefined);
  }
});

test('L2 an out-of-shape value in any field is logged as null', () => {
  const [event] = run();
  const hostile = [
    'Asha Sharma', 'Asha', 'holding-sentinel-a', 'ok:Asha', 'ok:0', 'ok:201', 'ok:1 Asha', 'ok:1\nAsha', 'empty:Asha', 'empty:timeout',
    'failed:not_printed', 'chat-bundle-shadow/v1 Asha', -1, 1.5, 1e9, { name: 'Asha' }, ['ok:1'],
  ];
  for (const key of KEYS.filter(name => name !== 'event')) {
    for (const value of hostile) assert.equal(logged({ ...event, [key]: value })[key], null, `${key} ${JSON.stringify(value)}`);
  }
});

test('L3 every closed slot state is kept and the pinned reason lists match the contract', () => {
  const [event] = run();
  const states = [
    ...BUNDLE_EMPTY_REASONS.map(reason => `empty:${reason}`), ...BUNDLE_FAILED_REASONS.map(reason => `failed:${reason}`),
    'ok:1', 'ok:200', 'not_configured', 'not_built',
  ];
  for (const state of states) assert.equal(logged({ ...event, policyTerms: state }).policyTerms, state);
  assert.deepEqual(BUNDLE_SHADOW_REASONS, { empty: [...BUNDLE_EMPTY_REASONS], failed: [...BUNDLE_FAILED_REASONS] });
});

test('L4 the coverage fields stay dropped for every other event', () => {
  const [event] = run();
  const line = logged({ ...event, event: 'chat_answer_repaired' });
  assert.equal(line.code, event.code);
  for (const key of KEYS.filter(name => !['event', 'code'].includes(name))) assert.ok(!(key in line), key);
  assert.equal(line.droppedFields, 15);
});

test('L5 a malformed event name is logged as invalid_event_name and never throws', () => {
  for (const name of [Object.create(null), { toString: () => 'chat_bundle_shadow' }, ['chat_bundle_shadow'], null, undefined]) {
    const lines = [];
    createLogger({ env: {}, destination: { write: line => lines.push(line) } }).info(name, { items: 1 });
    const line = JSON.parse(lines[0]);
    assert.deepEqual([line.event, line.items, line.droppedFields], ['invalid_event_name', undefined, 1]);
  }
});
