// Tests for src/backend/services/checked-terms-loader.js, one test per row of docs/build/evals/EB-A3.md. Item and gap checks go through
// createCheckedTermsLoader, the real ProductTermRepository and then buildEvidenceBundle. Synthetic data only: no real policy text, no UIN.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { CHECKED_TERM_KEYS, checkedTermsEnabled, createCheckedTermsLoader } from '../src/backend/services/checked-terms-loader.js';
import { quoteStatesValue } from '../src/backend/services/checked-term-quote.js';
import { ProductTermRepository } from '../src/backend/repositories/product-term-repository.js';
import { bundleAskOf, buildEvidenceBundle } from '../src/features/evidence-bundle/index.js';
import { getPolicyFactKey } from '../src/contracts/policy-facts.js';
import { TERM_CATALOGUE_VERSION, isTermKey, termKeyFor } from '../src/contracts/policy-terms.js';

const ENV = { CHAT_CHECKED_TERMS_ENABLED: 'true' };
const HOUSEHOLD = 'house-1';
const HOLDING = 'hold-1';
const VERSION = 'synthetic-version-1';
const hex = character => character.repeat(64);
const AT = '2026-12-22T10:00:00.000Z';
const BASE_QUOTE = 'Pre-existing diseases are covered after 36 months of cover';

const reviewed = (overrides = {}) => ({
  id: 'rpt-1', fss_version_id: VERSION, document_sha256: hex('a'), fact_key: 'waiting_ped', value_json: { days: 1095 }, headline: true, conditions: [], exceptions: [],
  scope_note: null, page_number: 7, page_sha256: hex('b'), quote: BASE_QUOTE, quote2: null, review_hash: hex('c'), reviewed_by: 'owner', reviewed_at: AT,
  import_batch: 'synthetic-review-batch', superseded_at: null, created_at: AT, ...overrides,
});
const machine = (overrides = {}) => ({
  id: 'ptr-1', fss_version_id: VERSION, document_sha256: hex('a'), term_key: 'wait.ped', status: 'covered_after_wait', trust: 'extracted_unverified', reader: 'rule', agree_count: 1,
  guard_flags: [], value_json: { kind: 'months', n: 36, unit: 'months', per: null }, headline: false, conditions: [], exceptions: [], scope_note: null, page_number: 3,
  page_sha256: hex('b'), quote: 'synthetic machine quote of a waiting period', quote2: null, char_start: 10, char_end: 53, catalogue_version: TERM_CATALOGUE_VERSION,
  created_at: AT, ...overrides,
});
const own = (factKey, value, overrides = {}) => ({ factKey, scopeKey: '', tier: 'own_pdf', status: 'extracted_unverified', value, ...overrides });

const pagesEntry = ({ versionId = VERSION, shas = [hex('a')], fresh = true } = {}) => ({ fresh, body: { version: { versionId }, documents: shas.map(sha256 => ({ sha256 })) } });
const linkTo = (overrides = {}) => ({ householdId: HOUSEHOLD, versionId: VERSION, confidence: 'high', ...overrides });

// The real read model over planted rows, so trust is computed from the same shape production serves.
const productTermsOver = ({ reviewedRows = [], machineRows = [] } = {}) => new ProductTermRepository(
  { async many() { return machineRows; }, async one() { return { total: 0 }; }, async run() { throw new Error('the loader must not write'); } },
  { reviewedTerms: { async listCurrent() { return reviewedRows; } }, reviewedKeyMap: CHECKED_TERM_KEYS },
);

function harness({ reviewedRows = [reviewed()], machineRows = [], ownRows = [], link = linkTo(), pages = pagesEntry(), productTerms, env = ENV, ports = {} } = {}) {
  const calls = { link: [], pages: [], terms: [], own: [] };
  const terms = productTerms ?? productTermsOver({ reviewedRows, machineRows });
  const loader = createCheckedTermsLoader({
    env,
    fssHandoffs: { async linkFor(holdingId) { calls.link.push(holdingId); return ports.link ? ports.link(holdingId) : link; } },
    referenceCache: { async get(key) { calls.pages.push(key); return ports.pages ? ports.pages(key, calls.pages.length) : pages; } },
    productTerms: { async productTermsFor(args) { calls.terms.push(args); return ports.terms ? ports.terms(args, calls.terms.length) : terms.productTermsFor(args); } },
    holdingRepository: { async currentMemory(args) { calls.own.push(args); return ports.own ? ports.own(args) : ownRows; } },
  });
  const load = (args = {}) => loader.load({ householdId: HOUSEHOLD, holdingIds: [HOLDING], mayReadFacts: true, ...args });
  return { loader, load, calls };
}

// Product and policy_terms slot of one planted case.
async function served(planted, factKeys = ['waiting_ped']) {
  const product = (await harness(planted).load()).get(HOLDING);
  const bundle = buildEvidenceBundle({
    ask: bundleAskOf({ intent: 'coverage_check', factKeys }),
    holdings: [{ holdingId: HOLDING, hasDocument: true, facts: [], places: new Map(), product }],
  });
  return { product, items: bundle.slots.policy_terms.items, gaps: bundle.gaps.filter(gap => gap.slot === 'policy_terms') };
}
const only = async (planted, factKeys) => {
  const { items } = await served(planted, factKeys);
  assert.equal(items.length, 1);
  return items[0];
};
const dependsOnly = async (planted, factKeys, label) => assert.equal((await only(planted, factKeys)).trust, 'extracted_unverified', label);
const gapOnly = async (planted, reason, label) => {
  const { items, gaps } = await served(planted);
  assert.deepEqual([items.length, gaps.map(gap => gap.reason)], [0, [reason]], label);
};

test('A1 the base row is a firm item with its page and quote', async () => {
  const item = await only({});
  assert.deepEqual([item.trust, item.sourceKind, item.key], ['reviewed', 'reviewed_term', 'wait.ped']);
  assert.deepEqual([item.value.kind, item.value.n], ['days', 1095]);
  assert.deepEqual(item.provenance, { page: 7, quote: BASE_QUOTE });
});

test('A2 own schedule printing the same value keeps it firm', async () => {
  assert.equal((await only({ ownRows: [own('waiting_ped', { days: 1095 })] })).trust, 'reviewed');
});

test('A3 a number repeated in words is still backed', async () => {
  assert.equal((await only({ reviewedRows: [reviewed({ quote: 'Pre-existing diseases are covered after 36 (Thirty six) months of cover' })] })).trust, 'reviewed');
});

test('A4 a machine row is Depends only, from a term read', async () => {
  const item = await only({ reviewedRows: [], machineRows: [machine()] });
  assert.deepEqual([item.trust, item.sourceKind], ['extracted_unverified', 'term_read']);
});

test('A5 a number in quote2 backs the value and the item quotes both', async () => {
  const item = await only({ reviewedRows: [reviewed({ quote: 'Pre-existing diseases have a waiting period', quote2: '36 months of continuous coverage' })] });
  assert.equal(item.trust, 'reviewed');
  assert.equal(item.provenance.quote, 'Pre-existing diseases have a waiting period … 36 months of continuous coverage');
});

test('A6 a yes value with no negation word is firm', async () => {
  const rows = [reviewed({ fact_key: 'day_care_covered', value_json: { value: true }, quote: 'All day care treatments are covered' })];
  const item = await only({ reviewedRows: rows }, ['day_care_covered']);
  assert.deepEqual([item.trust, item.value], ['reviewed', { kind: 'bool', v: true }]);
});

test('A7 a co-pay percent is firm', async () => {
  const rows = [reviewed({ fact_key: 'copay_percent', value_json: { bp: 2000 }, quote: 'A co-payment of 20% applies' })];
  const item = await only({ reviewedRows: rows }, ['copay_percent']);
  assert.deepEqual([item.trust, item.value.kind, item.value.n], ['reviewed', 'percent', 2000]);
});

test('A8 a room rent amount is firm', async () => {
  const rows = [reviewed({ fact_key: 'room_rent_limit', value_json: { amountMinor: 500000 }, quote: 'Room rent up to Rs. 5,000 per day' })];
  const item = await only({ reviewedRows: rows }, ['room_rent_limit']);
  assert.deepEqual([item.trust, item.value.kind, item.value.n], ['reviewed', 'amount', 500000]);
});

test('B1 a row that is not a headline is Depends only and keeps its condition', async () => {
  const item = await only({ reviewedRows: [reviewed({ headline: false, conditions: ['Only when declared at purchase'] })] });
  assert.deepEqual([item.trust, item.conditions], ['extracted_unverified', ['Only when declared at purchase']]);
});

test('B2 a scope note is Depends only and kept', async () => {
  const item = await only({ reviewedRows: [reviewed({ scope_note: 'Silver plan only' })] });
  assert.deepEqual([item.trust, item.exceptions], ['extracted_unverified', ['Silver plan only']]);
});

test('B3 an own schedule with another value is a conflict', async () => {
  await gapOnly({ ownRows: [own('waiting_ped', { days: 730 })] }, 'conflicting');
});

test('B4 an own row in conflict is a conflict', async () => {
  await gapOnly({ ownRows: [own('waiting_ped', { days: 1095 }, { status: 'conflicting' })] }, 'conflicting');
});

test('B5 a user declaration with another value is a conflict', async () => {
  await gapOnly({ ownRows: [own('waiting_ped', { days: 730 }, { tier: 'user_declaration', status: 'user_confirmed' })] }, 'conflicting');
});

test('B6 another scope of the same family in the own papers is Depends only', async () => {
  const planted = {
    reviewedRows: [reviewed({ fact_key: 'waiting_specific', value_json: { days: 730 }, quote: 'Listed diseases are covered after 24 months' })],
    ownRows: [own('waiting_specific', { days: 365 }, { scopeKey: 'cataract' })],
  };
  await dependsOnly(planted, ['waiting_specific']);
});

test('B7 an own add-on row is Depends only', async () => {
  await dependsOnly({ ownRows: [own('addons_opted', { text: 'Synthetic add-on' })] });
});

test('B8 an own room rent text beside a reviewed room rent limit is Depends only', async () => {
  const planted = {
    reviewedRows: [reviewed({ fact_key: 'room_rent_limit', value_json: { amountMinor: 500000 }, quote: 'Room rent up to Rs. 5,000 per day' })],
    ownRows: [own('room_rent_text', { text: 'Single private room' })],
  };
  await dependsOnly(planted, ['room_rent_limit']);
});

test('B9 a period the quote does not print is Depends only', async () => {
  for (const [days, quote] of [[36, 'Covered after 36 months'], [24, 'Notify us within 24 hours'], [180, 'Covered after 36 (Thirty six) months']]) {
    await dependsOnly({ reviewedRows: [reviewed({ value_json: { days }, quote })] }, ['waiting_ped'], quote);
  }
});

test('B10 a rupee value beside a share of the sum insured is Depends only', async () => {
  const rows = [reviewed({ fact_key: 'room_rent_limit', value_json: { amountMinor: 100 }, quote: 'Room rent up to 1% of the Sum Insured' })];
  await dependsOnly({ reviewedRows: rows }, ['room_rent_limit']);
});

test('B11 a quote with two different periods is Depends only', async () => {
  await dependsOnly({ reviewedRows: [reviewed({ quote: 'Covered after 36 months, or after 24 months on renewal' })] });
});

test('B12 a yes or no value against the wording is Depends only', async () => {
  for (const [value, quote] of [[true, 'Maternity expenses are not covered'], [false, 'Maternity expenses are covered']]) {
    const rows = [reviewed({ fact_key: 'maternity_covered', value_json: { value }, quote })];
    await dependsOnly({ reviewedRows: rows }, ['maternity_covered'], quote);
  }
});

test('B13 a machine read from another current document is Depends only', async () => {
  await dependsOnly({ machineRows: [machine({ document_sha256: hex('d') })], pages: pagesEntry({ shas: [hex('a'), hex('d')] }) });
});

test('B14 a standard exclusion on a related cover is Depends only', async () => {
  const planted = {
    reviewedRows: [reviewed({ fact_key: 'maternity_covered', value_json: { value: true }, quote: 'Maternity expenses are covered' })],
    machineRows: [machine({ term_key: 'excl.18', status: 'not_covered', trust: 'regulator_standard', reader: 'irdai_match', headline: true, value_json: { kind: 'none', n: null, unit: 'none', per: null } })],
  };
  await dependsOnly(planted, ['maternity_covered']);
});

test('B15 a stray amount on a percent row never becomes an amount', async () => {
  const rows = [reviewed({ fact_key: 'copay_percent', value_json: { bp: 2000, amountMinor: 500000, currency: 'INR' }, quote: 'A co-payment of 20% applies' })];
  const item = await only({ reviewedRows: rows }, ['copay_percent']);
  assert.deepEqual([item.value.kind, item.value.n], ['percent', 2000]);
});

test('B16 a zero or a value that does not fit its type is unreadable', async () => {
  await gapOnly({ reviewedRows: [reviewed({ value_json: { days: 0 }, quote: 'Covered after 0 months of cover' })] }, 'unreadable', 'zero days');
  await gapOnly({ reviewedRows: [reviewed({ value_json: { days: 'x' } })] }, 'unreadable', 'days x');
  const rows = [reviewed({ fact_key: 'room_rent_limit', value_json: { amountMinor: 0 }, quote: 'Room rent up to Rs. 0 per day' })];
  const { items, gaps } = await served({ reviewedRows: rows }, ['room_rent_limit']);
  assert.deepEqual([items.length, gaps.map(gap => gap.reason)], [0, ['unreadable']]);
});

test('B17 an incomplete citation gives no item', async () => {
  for (const [name, overrides] of [['blank quote', { quote: '   ', quote2: '36 months of cover' }], ['page 0', { page_number: 0 }]]) {
    const { items } = await served({ reviewedRows: [reviewed(overrides)] });
    assert.equal(items.length, 0, name);
  }
  // The repository hides a row of a non-current sha, so a malformed sha is planted on the read model itself.
  const read = await productTermsOver({ reviewedRows: [reviewed()] }).productTermsFor({ fssVersionId: VERSION, currentDocumentSha256s: [hex('a')] });
  read.terms[0].citation.documentSha256 = 'not-a-sha';
  const { items } = await served({ productTerms: { async productTermsFor() { return read; } } });
  assert.equal(items.length, 0, 'bad sha');
});

test('B18 a machine row claiming to be reviewed gives no item', async () => {
  const { items } = await served({ reviewedRows: [], machineRows: [machine({ trust: 'reviewed' })] });
  assert.equal(items.length, 0);
});

test('B19 a conflicting machine row is a conflict', async () => {
  await gapOnly({ reviewedRows: [], machineRows: [machine({ trust: 'conflicting' })] }, 'conflicting');
});

test('B20 an unknown own row or an insurer wording row does not block', async () => {
  for (const row of [own('waiting_ped', { days: 730 }, { status: 'unknown' }), own('waiting_ped', { days: 730 }, { tier: 'ida_wording' })]) {
    assert.equal((await only({ ownRows: [row] })).trust, 'reviewed', row.tier);
  }
});

const QUOTES = JSON.parse(readFileSync(new URL('./fixtures/checked-term-quotes.json', import.meta.url), 'utf8'));
const NO_VALUE = { kind: 'none', n: null, unit: 'none', per: null };
const maternity = (overrides = {}) => reviewed({ fact_key: 'maternity_covered', value_json: { value: true }, quote: 'Maternity expenses are covered', ...overrides });
const trustOfMaternity = async planted => (await only({ reviewedRows: [maternity()], ...planted }, ['maternity_covered'])).trust;

test('F1 no quote that does not state its value is backed', () => {
  assert.equal(QUOTES.length, 235);
  assert.deepEqual(QUOTES.filter(row => !row.stated && quoteStatesValue(row)).map(row => row.id), []);
});

test('F2 ordinary wording is still backed', () => {
  const backed = new Set(QUOTES.filter(row => row.stated && quoteStatesValue(row)).map(row => row.id));
  assert.ok(backed.size >= 42, `${backed.size} backed`);
  for (let n = 24; n <= 35; n += 1) assert.ok(backed.has(`r0${n}`), `r0${n}`);
});

test('F3 an exclusion printed in the own papers lowers the related cover', async () => {
  assert.equal(await trustOfMaternity({ ownRows: [own('clause_exclusion', { value: true }, { scopeKey: 'excl18' })] }), 'extracted_unverified');
  assert.equal(await trustOfMaternity({ ownRows: [own('clause_exclusion', { value: true }, { scopeKey: 'excl05' })] }), 'reviewed', 'unrelated exclusion');
});

test('F4 a machine read of the same page set that says not covered lowers the term', async () => {
  const machineRows = [machine({ term_key: 'cover.maternity', status: 'not_covered', value_json: NO_VALUE })];
  assert.equal(await trustOfMaternity({ machineRows }), 'extracted_unverified');
});

test('F5 a machine-read exclusion lowers the related cover', async () => {
  const machineRows = [machine({ term_key: 'excl.18', status: 'not_covered', value_json: NO_VALUE })];
  assert.equal(await trustOfMaternity({ machineRows }), 'extracted_unverified');
});

test('F6 the same maternity row alone is firm', async () => {
  assert.equal(await trustOfMaternity({}), 'reviewed');
});

test('F7 each narrowing column alone gives Depends only', async () => {
  await dependsOnly({ reviewedRows: [reviewed({ headline: false })] }, undefined, 'headline');
  await dependsOnly({ reviewedRows: [reviewed({ conditions: ['synthetic condition'] })] }, undefined, 'condition');
  await dependsOnly({ reviewedRows: [reviewed({ exceptions: ['synthetic exception'] })] }, undefined, 'exception');
});

test('F8 a read of another document lowers the term only when it states it', async () => {
  const pages = pagesEntry({ shas: [hex('a'), hex('d')] });
  await dependsOnly({ pages, machineRows: [machine({ document_sha256: hex('d') })] });
  const silent = machine({ document_sha256: hex('d'), status: 'not_stated', value_json: NO_VALUE });
  assert.equal((await only({ pages, machineRows: [silent] })).trust, 'reviewed');
});

test('F9 only a related standard exclusion lowers a cover', async () => {
  const clause = termKey => machine({ term_key: termKey, status: 'not_covered', trust: 'regulator_standard', reader: 'irdai_match', headline: true, value_json: NO_VALUE });
  assert.equal(await trustOfMaternity({ machineRows: [clause('excl.05')] }), 'reviewed');
  assert.equal(await trustOfMaternity({ machineRows: [clause('excl.18')] }), 'extracted_unverified');
});

test('F10 malformed arguments load nothing and do not throw', async () => {
  const { loader, load, calls } = harness();
  for (const products of [await loader.load(null), await loader.load(), await load({ holdingIds: 5 })]) assert.equal(products.size, 0);
  assert.deepEqual(calls, { link: [], pages: [], terms: [], own: [] });
});

test('F11 an unusable document list or terms read fails its own holding only', async () => {
  const good = pagesEntry();
  const bad = documents => ({ fresh: true, body: { version: { versionId: VERSION }, documents } });
  const cases = [
    ['documents not a list', { pages: (_key, call) => (call === 1 ? bad('x') : good) }],
    ['no valid sha', { pages: (_key, call) => (call === 1 ? bad([{ sha256: 'x' }]) : good) }],
    ['terms not an object', { terms: (args, call) => (call === 1 ? null : productTermsOver({ reviewedRows: [reviewed()] }).productTermsFor(args)) }],
  ];
  for (const [name, ports] of cases) {
    const products = await harness({ ports }).load({ holdingIds: [HOLDING, 'hold-2'] });
    assert.deepEqual(products.get(HOLDING), { failed: 'source_error' }, name);
    assert.equal(products.get('hold-2').terms[0].trust, 'reviewed', name);
  }
});

test('F12 a quote of known words that says something else is not backed', () => {
  const days = { days: 1095 };
  for (const [factKey, type, value, quote] of [
    ['waiting_ped', 'duration', days, 'Waiting period: pre-existing diseases are covered for the first 36 months'],
    ['waiting_ped', 'duration', days, 'Pre-existing diseases 36 months'],
    ['ambulance_limit', 'money', { amountMinor: 200000 }, 'Ambulance charges up to Rs. 2,000 per policy'],
    ['maternity_covered', 'bool', { value: false }, 'Maternity expenses are included and delivery is not covered'],
  ]) assert.equal(quoteStatesValue({ factKey, type, value, quote }), false, quote);
});

test('C1 a link of another household reads nothing further', async () => {
  const { load, calls } = harness({ link: linkTo({ householdId: 'house-2' }) });
  assert.equal((await load()).get(HOLDING), null);
  assert.deepEqual([calls.pages.length, calls.terms.length, calls.own.length], [0, 0, 0]);
});

test('C2 a medium confidence link gives no product', async () => {
  assert.equal((await harness({ link: linkTo({ confidence: 'medium' }) }).load()).get(HOLDING), null);
});

test('C6 a stale or wrong-version pages entry is a source error', async () => {
  for (const pages of [pagesEntry({ fresh: false }), pagesEntry({ versionId: 'synthetic-version-2' })]) {
    const { product, gaps } = await served({ pages });
    assert.deepEqual(product, { failed: 'source_error' });
    assert.deepEqual(gaps.map(gap => gap.reason), ['source_error']);
  }
});

test('C7 a reviewed key outside the map is absent', async () => {
  const product = (await harness({ reviewedRows: [reviewed({ fact_key: 'clause_ayush', value_json: { value: true } })] }).load()).get(HOLDING);
  assert.deepEqual([product.terms, product.hidden.unmappedReviewed], [[], 1]);
});

test('D1 only the exact value true switches it on', async () => {
  for (const env of [undefined, {}, ...['false', 'TRUE', '1'].map(flag => ({ CHAT_CHECKED_TERMS_ENABLED: flag }))]) {
    assert.equal(checkedTermsEnabled(env), false);
    const { load, calls } = harness({ env: env ?? null });
    assert.equal((await load()).size, 0);
    assert.deepEqual(Object.values(calls).flat(), []);
  }
  assert.equal(checkedTermsEnabled(ENV), true);
});

test('D2 without the read grant nothing is read', async () => {
  for (const mayReadFacts of [false, undefined, 'true']) {
    const { load, calls } = harness();
    assert.equal((await load({ mayReadFacts })).size, 0);
    assert.deepEqual(Object.values(calls).flat(), []);
  }
});

test('D3 a throwing port fails its own holding only', async () => {
  const fail = () => { throw new Error('synthetic'); };
  const ports = {
    link: { link: holdingId => (holdingId === 'hold-2' ? fail() : linkTo()) },
    pages: { pages: (key, call) => (call === 2 ? fail() : pagesEntry()) },
    terms: { terms: (args, call) => (call === 2 ? fail() : productTermsOver({ reviewedRows: [reviewed()] }).productTermsFor(args)) },
    own: { own: ({ holdingId }) => (holdingId === 'hold-2' ? fail() : []) },
  };
  for (const [name, broken] of Object.entries(ports)) {
    const products = await harness({ ports: broken }).load({ holdingIds: [HOLDING, 'hold-2'] });
    assert.deepEqual(products.get('hold-2'), { failed: 'source_error' }, name);
    assert.equal(products.get(HOLDING).terms[0].trust, 'reviewed', name);
  }
});

test('D5 without a reviewed term the own facts are not read', async () => {
  const { load, calls } = harness({ reviewedRows: [], machineRows: [machine()] });
  await load();
  assert.equal(calls.own.length, 0);
});

test('D6 own facts are read for the caller household and holding, add-ons included', async () => {
  const { load, calls } = harness();
  await load();
  assert.equal(calls.own.length, 1);
  const [{ householdId, holdingId, factKeys }] = calls.own;
  assert.deepEqual([householdId, holdingId], [HOUSEHOLD, HOLDING]);
  for (const factKey of ['addons_opted', 'room_rent_text', 'clause_restoration', 'waiting_ped']) assert.ok(factKeys.includes(factKey), factKey);
});

test('D7 input rows are left unchanged', async () => {
  const read = await productTermsOver({ reviewedRows: [reviewed({ value_json: { days: 1095, original: ['36 months'] }, quote2: 'synthetic second line' })] })
    .productTermsFor({ fssVersionId: VERSION, currentDocumentSha256s: [hex('a')] });
  const ownRows = [own('waiting_ped', { days: 1095 })];
  const before = structuredClone({ read, ownRows });
  await harness({ productTerms: { async productTermsFor() { return read; } }, ownRows }).load();
  assert.deepEqual({ read, ownRows }, before);
});

test('E5 every checked key is a product term fact that states its mapped term', () => {
  const entries = Object.entries(CHECKED_TERM_KEYS);
  assert.equal(entries.length, 20);
  assert.ok(Object.isFrozen(CHECKED_TERM_KEYS));
  for (const [factKey, termKey] of entries) {
    assert.equal(getPolicyFactKey(factKey)?.factClass, 'product_term', factKey);
    assert.ok(isTermKey(termKey), termKey);
    assert.equal(termKeyFor(factKey, '')?.termKey, termKey, factKey);
  }
  assert.equal(new Set(Object.values(CHECKED_TERM_KEYS)).size, entries.length);
});

// ---- PostgreSQL ------------------------------------------------------------------------------------------------------------------

const opts = postgresTestOptions();
const insertReviewed = (db, row) => {
  const columns = Object.keys(row);
  const placeholders = columns.map(column => (column === 'value_json' ? 'CAST(? AS jsonb)' : column === 'conditions' || column === 'exceptions' ? 'CAST(? AS text[])' : '?'));
  return db.run(`INSERT INTO reviewed_product_terms (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`,
    columns.map(column => (column === 'value_json' ? JSON.stringify(row[column]) : row[column])));
};
const factKeysServed = async db => {
  const { load } = harness({ productTerms: new ProductTermRepository(db, { reviewedKeyMap: CHECKED_TERM_KEYS }) });
  return (await load()).get(HOLDING).terms.map(term => term.reviewed.factKey);
};
// One current row that must be served, so an empty result cannot pass for an absent row.
const absentBeside = async (t, overrides) => {
  const { db } = await freshDatabase(t);
  await insertReviewed(db, reviewed());
  await insertReviewed(db, reviewed({ id: 'rpt-2', fact_key: 'waiting_initial', review_hash: hex('d'), ...overrides }));
  assert.deepEqual(await factKeysServed(db), ['waiting_ped']);
};

test('C3 a row of another product version is absent', opts, async t => absentBeside(t, { fss_version_id: 'synthetic-version-2' }));

test('C4 a superseded row is absent', opts, async t => absentBeside(t, { superseded_at: AT }));

test('C5 a row of a document that is no longer current is absent', opts, async t => absentBeside(t, { document_sha256: hex('f') }));

test('D4 a reviewed term costs one read of each port and four term queries', opts, async t => {
  const { db } = await freshDatabase(t);
  await insertReviewed(db, reviewed());
  let queries = 0;
  const counted = Object.fromEntries(['many', 'one', 'run'].map(method => [method, (...args) => { queries += 1; return db[method](...args); }]));
  const { load, calls } = harness({ productTerms: new ProductTermRepository(counted, { reviewedKeyMap: CHECKED_TERM_KEYS }) });
  assert.equal((await load()).get(HOLDING).terms[0].trust, 'reviewed');
  assert.deepEqual([calls.link.length, calls.pages.length, calls.terms.length, calls.own.length, queries], [1, 1, 1, 1, 4]);
});
