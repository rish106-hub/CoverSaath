import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { HoldingPipelineRepository } from '../src/backend/repositories/holding-pipeline-repository.js';
import { resolvedConfirmedFacts } from '../src/backend/services/memory-service.js';
import { buildPolicyRecord } from '../src/features/policy-record/build-record.js';
import { CLAIM_INPUT_FACT_KEYS, HOLDING_RECORD_FACT_KEYS, POLICY_FACT_KEY_NAMES } from '../src/contracts/policy-facts.js';
import { POLICY_DIGEST_JOB_KIND } from '../src/backend/services/policy-digest-service.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';

// Policy record scopes through the real collate service on PostgreSQL (TPR S2, W4 rows K2, S1-S14, C1-C6 and the must-not-change rows M2, M3,
// M6-M10). Own readings are seeded as policy_facts plus fact_evidence exactly as the extractor leaves them; collate runs through
// createBackendServices(...).holdings.collate. Synthetic values only; no provider, no network. Needs TEST_DATABASE_URL.

const opts = postgresTestOptions();
const ON = { HOLDINGS_ENABLED: 'true', POLICY_RECORD_ENABLED: 'true' };
const OFF = { HOLDINGS_ENABLED: 'true' };
const VERSION = 'ver_record_1';

const BASE = Object.freeze([
  ['sum_insured', '', { amountMinor: 50_000_000 }],
  ['copay_percent', '', { bp: 1000 }],
  ['sub_limit', 'cataract', { amountMinor: 4_000_000 }],
  ['sub_limit', 'cardiac', { amountMinor: 10_000_000 }],
  ['waiting_specific', 'hernia', { days: 730 }],
  ['ncb_tier', 'year_2', { bp: 1000 }],
  ['member_age', 'member_1', { n: 41 }],
  ['member_age', 'member_2', { n: 38 }],
]);
const SCOPED_KEEP = ['sub_limit/cardiac', 'sub_limit/cataract', 'waiting_specific/hernia', 'ncb_tier/year_2'];

const bandOf = amountMinor => {
  const rupees = amountMinor / 100;
  return rupees < 10_000 ? 'lt_10k' : rupees < 50_000 ? '10k_50k' : rupees < 100_000 ? '50k_1l' : rupees < 500_000 ? '1l_5l' : '5l_10l';
};
const QUOTE = {
  sum_insured: 'Sum Insured: Rs. 5,00,000/-', copay_percent: 'Co-payment of 10% applies on every claim.', sub_limit: 'Sub-limit applies to this procedure.',
  waiting_specific: 'Specific waiting period applies to this procedure.', ncb_tier: 'Bonus applies after claim free years.', member_age: 'Age of insured person.',
};

async function world(t, { env = OFF, referenceFacts, digest = false } = {}) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  a.coverageGrant = 'cr-a';
  a.profileGrant = 'pi-a';
  await insert(handle.pool, 'consent_grants', { id: a.coverageGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  await insert(handle.pool, 'consent_grants', { id: a.profileGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  // The facts and their evidence rest on page 1 of source version '1', the document's own version (the seed page is page 2 of 'version-1').
  await insert(handle.pool, 'source_pages', { id: 'page-a-v1', document_upload_id: a.document, ocr_job_id: a.ocr, page_number: 1, source_version: '1' });
  const modelGateway = { enabled: true, candidates: () => [{ provider: 'anthropic', model: 'stub-model' }], async callRouted() { throw new Error('no model call in this test'); } };
  const servicesFor = extra => createBackendServices(db, {
    env: { ...(digest ? { POLICY_DIGEST_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true' } : {}), ...extra }, ...(referenceFacts ? { referenceFacts } : {}), ...(digest ? { modelGateway } : {}),
  });
  const services = servicesFor(env);
  const repository = new HoldingPipelineRepository(db, { columnCrypto: services.columnCrypto });
  const holdingRow = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'parsed' WHERE id = $1", [holdingRow.id]);
  if (digest) {
    await services.fssHandoffs.link({ householdId: a.household, holdingId: holdingRow.id, productId: 'prod_record', versionId: VERSION, matchedBy: 'uin', confidence: 'high' });
    const body = {
      packVersion: 'f'.repeat(64), product: { productId: 'prod_record' }, version: { versionId: VERSION },
      documents: [{ documentId: 'doc_ver1', sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }],
      chunks: [{ id: 'doc_ver1:p1:c0', documentId: 'doc_ver1', pageNumber: 1, text: 'Room rent is capped per day and ICU charges follow the room category.' }],
    };
    await services.referenceCache.put({ key: packCacheKey('pages', VERSION), body, signature: signatureFor(body) });
  }
  const ids = { policyFactOf: new Map() };
  const seedOwn = async (factKey, scopeKey, value, { ordinal = 0, id = null } = {}) => {
    const factId = id ?? `pf-${factKey}-${scopeKey || 'base'}-${ordinal}`;
    const seal = (column, text) => services.columnCrypto.seal('policy_facts', column, factId, text);
    const shape = ({
      sum_insured: { value_type: 'money', currency: 'INR', amount_band: bandOf(value.amountMinor) },
      sub_limit: { value_type: 'money', currency: 'INR', amount_band: bandOf(value.amountMinor) },
      waiting_specific: { value_type: 'duration', value_duration_days: value.days },
      copay_percent: { value_type: 'percent', value_percent_bp: value.bp },
      ncb_tier: { value_type: 'percent', value_percent_bp: value.bp },
      member_age: { value_type: 'number' },
    })[factKey];
    await insert(handle.pool, 'policy_facts', {
      id: factId, household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', fact_type: factKey, scope_key: scopeKey, ordinal, value_enum: null, ...shape,
      ...(shape.value_type === 'percent' ? {} : { value_enc: seal('value_enc', JSON.stringify(value)) }),
    });
    await insert(handle.pool, 'fact_evidence', {
      id: `fev-${factId}`, fact_id: factId, household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', page: 1,
      quote_enc: services.columnCrypto.seal('fact_evidence', 'quote_enc', `fev-${factId}`, QUOTE[factKey]),
    });
    ids.policyFactOf.set(`${factKey}/${scopeKey}`, factId);
    return factId;
  };
  const seedSchedule = async (rows = BASE) => { for (const [factKey, scopeKey, value] of rows) await seedOwn(factKey, scopeKey, value); };
  const collate = (extra = env) => servicesFor(extra).holdings.collate({ householdId: a.household, holdingId: holdingRow.id });
  // The holding status is settled by the memorise step that follows every collate (unresolved conflicts never block it).
  const settle = (extra = env) => servicesFor(extra).holdings.memorise({ householdId: a.household, holdingId: holdingRow.id });
  const holding = () => repository.getHolding({ householdId: a.household, holdingId: holdingRow.id });
  const memory = () => repository.currentMemory({ householdId: a.household, holdingId: holdingRow.id });
  const slotOf = row => `${row.factKey}/${row.scopeKey}`;
  const declare = (factKey, scopeKey, value) => services.memoryFacts.insertFact({
    householdId: a.household, adultId: a.adult, holdingId: holdingRow.id, factKey, scopeKey, tier: 'user_declaration', status: 'user_confirmed', value: { value, alternatives: [] }, captureMethod: 'typed', consentGrantId: a.profileGrant,
  });
  const insurerRow = (scopeKey, amountMinor) => services.memoryFacts.insertFact({
    householdId: a.household, holdingId: holdingRow.id, factKey: 'sub_limit', scopeKey, tier: 'ida_wording', status: 'reviewed_reference', value: { value: { amountMinor }, alternatives: [] }, consentGrantId: a.coverageGrant,
    provenance: { sourceDocumentId: a.document }, referenceRef: { k: 1 },
  });
  const conflictsAll = () => db.many('SELECT * FROM memory_conflicts ORDER BY created_at, id');
  return { ...fresh, a, services, servicesFor, repository, holdingRow, seedOwn, seedSchedule, collate, settle, holding, memory, slotOf, declare, insurerRow, conflictsAll, ids };
}

const stored = rows => rows.map(row => `${row.factKey}/${row.scopeKey}`).sort();
const own = rows => rows.filter(row => row.tier === 'own_pdf');

test('S1: with the flag unset only unscoped readings are stored, as before', opts, async t => {
  const w = await world(t);
  await w.seedSchedule();
  const result = await w.collate();
  const rows = await w.memory();
  assert.deepEqual(stored(rows), ['copay_percent/', 'sum_insured/']);
  for (const row of rows) { assert.equal(row.tier, 'own_pdf'); assert.equal(row.status, 'extracted_unverified'); }
  assert.deepEqual(rows.find(row => row.factKey === 'sum_insured').value, { amountMinor: 50_000_000 });
  assert.deepEqual(rows.find(row => row.factKey === 'copay_percent').value, { bp: 1000 });
  assert.equal('scopesDropped' in result, false);
});

test('S2: only the exact string true switches the record on', opts, async t => {
  for (const value of ['false', 'TRUE', '1', ' true']) {
    const w = await world(t, { env: { ...OFF, POLICY_RECORD_ENABLED: value } });
    await w.seedSchedule();
    const result = await w.collate();
    assert.deepEqual(stored(await w.memory()), ['copay_percent/', 'sum_insured/'], JSON.stringify(value));
    assert.equal('scopesDropped' in result, false, JSON.stringify(value));
  }
});

test('S3: off, on, off keeps every unscoped reading and only adds the four scoped ones', opts, async t => {
  const w = await world(t);
  await w.seedSchedule();
  await w.collate(OFF);
  const first = Object.fromEntries((await w.memory()).map(row => [w.slotOf(row), row]));
  const second = await w.collate(ON);
  assert.equal(second.retired, 0);
  const afterOn = await w.memory();
  assert.deepEqual(stored(afterOn), ['copay_percent/', 'sum_insured/', ...SCOPED_KEEP].sort());
  for (const slot of ['sum_insured/', 'copay_percent/']) {
    const kept = afterOn.find(row => w.slotOf(row) === slot);
    assert.equal(kept.id, first[slot].id, `${slot} keeps its identity`);
    assert.deepEqual(kept.value, first[slot].value);
  }
  const third = await w.collate(OFF);
  assert.deepEqual([third.written, third.retired, third.conflictsOpened, third.conflictsClosed], [0, 0, 0, 0]);
  assert.deepEqual((await w.memory()).map(row => row.id).sort(), afterOn.map(row => row.id).sort());
});

test('S4: with the flag on the four scoped readings are stored and member_age never is', opts, async t => {
  const w = await world(t, { env: ON });
  await w.seedSchedule();
  const result = await w.collate();
  const rows = await w.memory();
  assert.deepEqual(stored(rows), ['copay_percent/', 'sum_insured/', ...SCOPED_KEEP].sort());
  for (const row of rows) { assert.equal(row.tier, 'own_pdf'); assert.equal(row.status, 'extracted_unverified'); }
  const valueOf = slot => rows.find(row => w.slotOf(row) === slot).value;
  assert.deepEqual(valueOf('sub_limit/cataract'), { amountMinor: 4_000_000 });
  assert.deepEqual(valueOf('sub_limit/cardiac'), { amountMinor: 10_000_000 });
  assert.deepEqual(valueOf('waiting_specific/hernia'), { days: 730 });
  assert.deepEqual(valueOf('ncb_tier/year_2'), { bp: 1000 });
  assert.equal(rows.some(row => row.factKey === 'member_age'), false);
  assert.equal(result.scopesDropped, 2);
});

test('S5: scopes outside the closed list are dropped and counted', opts, async t => {
  const w = await world(t, { env: ON });
  await w.seedSchedule([...BASE, ['waiting_specific', 'diabetes', { days: 90 }], ['sub_limit', 'xyz_procedure', { amountMinor: 1_000_000 }], ['member_age', 'member_77', { n: 30 }], ['sum_insured', 'foo', { amountMinor: 100 }]]);
  const result = await w.collate();
  assert.deepEqual(stored(await w.memory()), ['copay_percent/', 'sum_insured/', ...SCOPED_KEEP].sort());
  assert.equal(result.scopesDropped, 6);
});

test('S6: the record built from the stored readings carries the scoped term keys and no member age', opts, async t => {
  const w = await world(t, { env: ON });
  await w.seedSchedule();
  await w.collate();
  const holding = await w.holding();
  const members = [{ id: 'hm-1', memberId: 'mem-1', state: 'confirmed', source: 'read', relationPrinted: 'self', relationToOwner: 'self', insuredSince: null, ageBand: '31-45', page: 1 }];
  const record = buildPolicyRecord({ holding, memoryFacts: await w.memory(), members });
  const termOf = (factKey, scopeKey) => record.schedule.find(item => item.factKey === factKey && item.scopeKey === scopeKey)?.termKey;
  assert.equal(termOf('sub_limit', 'cataract'), 'sublimit.ophthalmic');
  assert.equal(termOf('sub_limit', 'cardiac'), 'sublimit.cardiac');
  assert.equal(termOf('waiting_specific', 'hernia'), 'wait.specific.hernia');
  assert.equal(termOf('ncb_tier', 'year_2'), 'cover.bonus');
  assert.equal(record.schedule.some(item => item.factKey === 'member_age'), false);
  assert.equal(record.members[0].ageBand, '31-45');
  assert.equal(record.counts.scopesDropped, 0, 'member_age was dropped before it was stored');
});

test('S7: the record unscoped entries equal the chat fact list of the holding', opts, async t => {
  const w = await world(t, { env: ON });
  await w.seedSchedule();
  await w.declare('sum_insured', '', { amountMinor: 50_000_000 });
  await w.collate();
  const rows = await w.memory();
  const record = buildPolicyRecord({ holding: await w.holding(), memoryFacts: rows });
  const view = list => list.map(item => JSON.stringify([item.factKey, item.status, item.value, item.sourceTier])).sort();
  const chat = resolvedConfirmedFacts(rows, { includeUnverified: true });
  const recordStated = record.schedule.filter(item => item.scopeKey === '' && ['extracted_unverified', 'user_confirmed', 'reviewed_reference'].includes(item.status));
  assert.deepEqual(view(recordStated), view(chat));
  assert.ok(chat.length >= 2);
});

test('S8: two own readings of one scoped slot make one conflicting stored reading and no conflict record', opts, async t => {
  const w = await world(t, { env: ON });
  await w.seedOwn('sub_limit', 'cataract', { amountMinor: 4_000_000 }, { ordinal: 0 });
  await w.seedOwn('sub_limit', 'cataract', { amountMinor: 5_000_000 }, { ordinal: 1 });
  const before = (await w.holding()).status;
  await w.collate();
  const rows = (await w.memory()).filter(row => row.factKey === 'sub_limit');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].scopeKey, 'cataract');
  assert.equal(rows[0].status, 'conflicting');
  assert.deepEqual(rows[0].alternatives.map(item => item.amountMinor).sort(), [4_000_000, 5_000_000]);
  assert.equal((await w.conflictsAll()).length, 0);
  assert.notEqual((await w.holding()).status, 'conflicts');
  assert.equal(before, 'parsed');
});

test('S9: two scopes of one key never compare', opts, async t => {
  const w = await world(t, { env: ON });
  await w.seedOwn('sub_limit', 'cataract', { amountMinor: 4_000_000 });
  await w.seedOwn('sub_limit', 'cardiac', { amountMinor: 10_000_000 });
  await w.collate();
  const rows = await w.memory();
  assert.deepEqual(stored(rows), ['sub_limit/cardiac', 'sub_limit/cataract']);
  assert.equal(rows.every(row => row.status === 'extracted_unverified'), true);
  assert.equal((await w.conflictsAll()).length, 0);
});

test('S10: collating the same schedule again changes nothing', opts, async t => {
  const w = await world(t, { env: ON });
  await w.seedSchedule();
  await w.collate();
  const before = (await w.memory()).map(row => row.id).sort();
  const again = await w.collate();
  assert.deepEqual([again.written, again.retired, again.conflictsOpened, again.conflictsClosed], [0, 0, 0, 0]);
  assert.deepEqual((await w.memory()).map(row => row.id).sort(), before);
});

test('S11: a superseded scoped reading stops being current and nothing else moves', opts, async t => {
  const w = await world(t, { env: ON });
  await w.seedSchedule();
  await w.collate();
  const before = Object.fromEntries((await w.memory()).map(row => [w.slotOf(row), row.id]));
  await w.handle.pool.query('UPDATE policy_facts SET superseded_by_fact_id = $1 WHERE id = $2', [w.ids.policyFactOf.get('sum_insured/'), w.ids.policyFactOf.get('waiting_specific/hernia')]);
  await w.collate();
  const after = Object.fromEntries((await w.memory()).map(row => [w.slotOf(row), row.id]));
  assert.equal('waiting_specific/hernia' in after, false);
  for (const [slot, id] of Object.entries(before)) if (slot !== 'waiting_specific/hernia') assert.equal(after[slot], id, slot);
});

test('S12 and M9: claim answers and listed disputes are never retired, rewritten or shown as facts', opts, async t => {
  for (const env of [ON, OFF]) {
    const w = await world(t, { env });
    await w.seedSchedule();
    const claim = (await w.declare('claim_priority', 'claim', { value: 'cashless' })).fact;
    const listed = (await w.declare('listed_condition_disputed', 'listed', { text: 'synthetic' })).fact;
    await w.collate();
    await w.handle.pool.query('UPDATE policy_facts SET superseded_by_fact_id = $1 WHERE id = $2', [w.ids.policyFactOf.get('sum_insured/'), w.ids.policyFactOf.get('copay_percent/')]);
    await w.collate();
    const rows = await w.memory();
    for (const fact of [claim, listed]) assert.equal(rows.some(row => row.id === fact.id && row.scopeKey === fact.scopeKey), true, `${fact.factKey} stays current`);
    const view = await w.services.holdings.facts({ holding: await w.holding() });
    assert.equal(view.facts.some(item => ['claim_priority', 'listed_condition_disputed'].includes(item.factKey)), false);
    assert.equal(view.unknownKeys.includes('claim_priority'), false);
  }
});

// The views a person or chat reads, scrubbed of ids and timestamps so two fresh worlds compare.
const plain = value => JSON.parse(JSON.stringify(value, (key, item) => (item instanceof Map ? Object.fromEntries(item) : item)));
const scrub = value => JSON.parse(JSON.stringify(plain(value))
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '<uuid>')
  .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z/g, '<ts>'));

async function viewsOf(w) {
  const holding = await w.holding();
  const householdId = w.a.household;
  const holdings = [holding];
  return scrub({
    facts: await w.services.holdings.facts({ holding }),
    summaries: await w.services.holdings.summaries({ householdId, holdings }),
    coverProfileInputs: await w.services.holdings.coverProfileInputs({ householdId, holdings, factKeys: POLICY_FACT_KEY_NAMES }),
    renewalDates: await w.services.holdings.renewalDates({ householdId, holdings }),
    conflicts: await w.services.holdings.conflicts({ holding }),
    pending: await w.repository.listConflicts({ householdId, holdingId: holding.id, pendingOnly: true }),
    pendingCount: await w.repository.openConflictCount({ householdId, holdingId: holding.id }),
    status: holding.status,
    chatFacts: resolvedConfirmedFacts(await w.memory(), { includeUnverified: true }),
  });
}

async function viewsAfterCollate(t, env) {
  const w = await world(t, { env });
  await w.seedSchedule();
  await w.declare('sum_insured', '', { amountMinor: 40_000_000 });
  await w.collate();
  await w.settle();
  if (env.POLICY_RECORD_ENABLED === 'true') {
    // Scoped conflicts as the store can hold them: written straight after the collate (no collate path opens one in W4).
    for (const [scopeKey, insurerAmount] of [['cataract', 5_000_000], ['cardiac', 15_000_000]]) {
      const ownRow = (await w.memory()).find(row => row.factKey === 'sub_limit' && row.scopeKey === scopeKey);
      const insurer = (await w.insurerRow(scopeKey, insurerAmount)).fact;
      await w.services.memoryFacts.openConflict({ householdId: w.a.household, holdingId: w.holdingRow.id, factKey: 'sub_limit', scopeKey, candidateFactIds: [ownRow.id, insurer.id], reason: 'own_vs_insurer' });
    }
    assert.equal((await w.conflictsAll()).filter(item => item.scope_key !== '').length, 2);
  }
  return viewsOf(w);
}

test('S13: every view and the holding status are identical with the flag on or off', opts, async t => {
  const off = await viewsAfterCollate(t, OFF);
  const on = await viewsAfterCollate(t, ON);
  assert.deepEqual(on, off);
  assert.equal(off.pendingCount, 1, 'the unscoped own-versus-declaration conflict is there in both runs');
  assert.equal(off.status, 'conflicts');
});

test('M7: switching the flag on queues no new digest build (the digest input and its fingerprint are unchanged)', opts, async t => {
  const w = await world(t, { env: OFF, digest: true });
  await w.seedSchedule();
  await w.collate(OFF);
  const jobs = () => w.db.many('SELECT payload_json FROM job_queue WHERE kind = ? ORDER BY created_at', [POLICY_DIGEST_JOB_KIND]);
  const before = (await jobs()).map(job => JSON.parse(job.payload_json).fp);
  assert.equal(before.length, 1, 'the flag-off collate queued one digest build');
  await w.collate(ON);
  assert.equal((await w.memory()).length, 6, 'the flag-on collate stored the scoped readings');
  assert.deepEqual((await jobs()).map(job => JSON.parse(job.payload_json).fp), before);
});

test('S14: collate reports scopesDropped only with the flag on', opts, async t => {
  const off = await world(t, { env: OFF });
  await off.seedSchedule();
  const offResult = await off.collate();
  assert.deepEqual(Object.keys(offResult).sort(), ['conflictsClosed', 'conflictsOpened', 'kept', 'openConflicts', 'retired', 'status', 'written']);
  const on = await world(t, { env: ON });
  await on.seedSchedule();
  const onResult = await on.collate();
  assert.deepEqual(Object.keys(onResult).sort(), ['conflictsClosed', 'conflictsOpened', 'kept', 'openConflicts', 'retired', 'scopesDropped', 'status', 'written']);
});

// Scoped conflicts are written straight to the store after a flag-on collate (spec section 6): the rows below build that state.
async function scopedConflicts(w, scopes) {
  const out = {};
  for (const [scopeKey, insurerAmount] of scopes) {
    const ownRow = (await w.memory()).find(row => row.factKey === 'sub_limit' && row.scopeKey === scopeKey);
    const insurer = (await w.insurerRow(scopeKey, insurerAmount)).fact;
    out[scopeKey] = await w.services.memoryFacts.openConflict({
      householdId: w.a.household, holdingId: w.holdingRow.id, factKey: 'sub_limit', scopeKey, candidateFactIds: [ownRow.id, insurer.id], reason: 'own_vs_insurer',
    });
  }
  return out;
}
const hiddenViews = async w => {
  const holding = await w.holding();
  return scrub({
    status: holding.status, conflicts: await w.services.holdings.conflicts({ holding }), facts: await w.services.holdings.facts({ holding }),
    pending: await w.repository.listConflicts({ householdId: w.a.household, holdingId: holding.id, pendingOnly: true }),
    count: await w.repository.openConflictCount({ householdId: w.a.household, holdingId: holding.id }),
  });
};

test('C1: a scoped conflict is stored and hidden from every view and count', opts, async t => {
  const w = await world(t, { env: ON });
  await w.seedSchedule();
  await w.collate();
  const before = await hiddenViews(w);
  const { cataract } = await scopedConflicts(w, [['cataract', 5_000_000]]);
  assert.equal(cataract.scopeKey, 'cataract');
  const stored = await w.conflictsAll();
  assert.deepEqual(stored.map(item => [item.fact_key, item.scope_key, item.resolution]), [['sub_limit', 'cataract', 'pending']]);
  assert.deepEqual(await hiddenViews(w), before);
});

test('C2: two scopes of one key hold a pending conflict at the same time', opts, async t => {
  const w = await world(t, { env: ON });
  await w.seedSchedule();
  await w.collate();
  const before = await hiddenViews(w);
  await scopedConflicts(w, [['cataract', 5_000_000], ['cardiac', 15_000_000]]);
  const pending = (await w.conflictsAll()).filter(item => item.resolution === 'pending');
  assert.deepEqual(pending.map(item => item.scope_key).sort(), ['cardiac', 'cataract']);
  assert.deepEqual(await hiddenViews(w), before);
});

test('C3: a flag-off collate leaves scoped conflicts pending and unchanged', opts, async t => {
  const w = await world(t, { env: ON });
  await w.seedSchedule();
  await w.collate();
  await scopedConflicts(w, [['cataract', 5_000_000], ['cardiac', 15_000_000]]);
  const before = (await w.conflictsAll()).map(item => [item.id, item.resolution, item.resolved_at]);
  const result = await w.collate(OFF);
  assert.deepEqual([result.conflictsOpened, result.conflictsClosed], [0, 0]);
  assert.deepEqual((await w.conflictsAll()).map(item => [item.id, item.resolution, item.resolved_at]), before);
});

test('C4: a flag-on collate closes scoped conflicts by rule and opens none', opts, async t => {
  const w = await world(t, { env: ON });
  await w.seedSchedule();
  await w.collate();
  await scopedConflicts(w, [['cataract', 5_000_000], ['cardiac', 15_000_000]]);
  const result = await w.collate(ON);
  assert.equal(result.conflictsOpened, 0);
  assert.equal(result.conflictsClosed, 2);
  const all = await w.conflictsAll();
  assert.equal(all.length, 2);
  assert.deepEqual(all.map(item => [item.resolution, item.resolved_by]), [['dismissed', 'rule'], ['dismissed', 'rule']]);
});

test('C5: the owner cannot resolve a scoped conflict (not found) and nothing is written', opts, async t => {
  const w = await world(t, { env: ON });
  await w.seedSchedule();
  await w.collate();
  const { cardiac } = await scopedConflicts(w, [['cataract', 5_000_000], ['cardiac', 15_000_000]]);
  const rowsBefore = (await w.db.one('SELECT count(*) AS n FROM household_memory_facts')).n;
  await assert.rejects(
    w.services.holdings.resolveConflict({ holding: await w.holding(), conflictId: cardiac.id, adultId: w.a.adult, body: { chosenFactId: cardiac.candidateFactIds[0] } }),
    error => { assert.equal(error.code, 'MEMORY_CONFLICT_NOT_FOUND'); assert.equal(error.statusCode, 404); return true; },
  );
  assert.equal((await w.db.one('SELECT count(*) AS n FROM household_memory_facts')).n, rowsBefore);
  assert.equal((await w.conflictsAll()).every(item => item.resolution === 'pending'), true);
});

test('C6: an unscoped conflict still opens, shows, resolves at scope empty and settles the status', opts, async t => {
  const w = await world(t, { env: OFF });
  await w.seedSchedule();
  await w.declare('sum_insured', '', { amountMinor: 40_000_000 });
  await w.collate();
  await w.settle();
  assert.equal((await w.holding()).status, 'conflicts');
  const shown = await w.services.holdings.conflicts({ holding: await w.holding() });
  assert.equal(shown.conflicts.length, 1);
  assert.equal((await w.repository.listConflicts({ householdId: w.a.household, holdingId: w.holdingRow.id, pendingOnly: true })).length, 1);
  const ownRow = (await w.memory()).find(row => row.factKey === 'sum_insured' && row.tier === 'own_pdf');
  const resolved = await w.services.holdings.resolveConflict({ holding: await w.holding(), conflictId: shown.conflicts[0].id, adultId: w.a.adult, body: { chosenFactId: ownRow.id } });
  assert.equal(resolved.status, 'user_confirmed');
  const resolving = (await w.memory()).find(row => row.id === resolved.resolvingFactId);
  assert.equal(resolving.scopeKey, '');
  assert.equal(resolving.captureMethod, 'conflict_resolution');
  assert.equal((await w.holding()).status, 'ready');
});

test('K2 and M6: the not-yet-known list never names the four holding record keys, flag off and on', opts, async t => {
  for (const env of [OFF, ON]) {
    const w = await world(t, { env });
    await w.seedSchedule();
    await w.collate();
    const view = await w.services.holdings.facts({ holding: await w.holding() });
    const present = new Set(view.facts.map(item => item.factKey));
    const expected = POLICY_FACT_KEY_NAMES.filter(key => !present.has(key) && !CLAIM_INPUT_FACT_KEYS.includes(key) && !HOLDING_RECORD_FACT_KEYS.includes(key));
    assert.deepEqual(view.unknownKeys, expected);
    for (const key of HOLDING_RECORD_FACT_KEYS) assert.equal(view.unknownKeys.includes(key), false, key);
  }
});

test('M2: an unscoped reading is stored once per key at scope empty, flag off and on', opts, async t => {
  for (const env of [OFF, ON]) {
    const w = await world(t, { env });
    await w.seedSchedule();
    await w.collate();
    const unscoped = own(await w.memory()).filter(row => row.scopeKey === '');
    assert.deepEqual(unscoped.map(row => row.factKey).sort(), ['copay_percent', 'sum_insured']);
  }
});

test('M3: an own reading equal to a reviewed insurer value is reviewed_reference and a different one opens a conflict', opts, async t => {
  const reference = bp => ({ async forHolding() { return [{ factKey: 'copay_percent', refId: 'ref-syn-copay', origin: 'reference', value: { bp }, quote: 'A co-payment applies to every claim.', cacheKey: 'product:SYN', version: 'v1' }]; } });
  const agree = await world(t, { env: OFF, referenceFacts: reference(1000) });
  await agree.seedSchedule();
  await agree.collate();
  await agree.settle();
  const agreed = (await agree.memory()).filter(row => row.factKey === 'copay_percent');
  assert.deepEqual(agreed.map(row => [row.tier, row.status]).sort(), [['ida_wording', 'reviewed_reference'], ['own_pdf', 'extracted_unverified']]);
  assert.equal((await agree.holding()).status, 'ready');
  const differ = await world(t, { env: OFF, referenceFacts: reference(2000) });
  await differ.seedSchedule();
  await differ.collate();
  await differ.settle();
  const conflicts = await differ.conflictsAll();
  assert.deepEqual(conflicts.map(item => [item.fact_key, item.scope_key, item.reason, item.resolution]), [['copay_percent', '', 'own_vs_insurer', 'pending']]);
  assert.equal((await differ.holding()).status, 'conflicts');
});

test('M8: with the flag off the stored fact count (the parse_completed number) counts scope empty rows only', opts, async t => {
  const w = await world(t, { env: OFF });
  await w.seedSchedule();
  await w.collate();
  assert.equal((await w.memory()).length, 2);
});

test('M10: collate makes no network or model call', opts, async t => {
  const w = await world(t, { env: ON });
  await w.seedSchedule();
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = () => { calls += 1; throw new Error('network is not allowed'); };
  try { await w.collate(); } finally { globalThis.fetch = original; }
  assert.equal(calls, 0);
});
