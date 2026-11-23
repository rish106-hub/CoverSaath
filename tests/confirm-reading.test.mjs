import test from 'node:test';
import assert from 'node:assert/strict';
import { postgresTestOptions } from './support/pg.mjs';
import { startApp, scenario, fixture, bootstrapToken } from './support/read-back-harness.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { createJobWorker } from '../src/backend/services/job-worker.js';
import { JobQueueRepository } from '../src/backend/repositories/job-queue-repository.js';
import { buildJobHandlers } from '../src/server/worker.js';
import { resolvedConfirmedFacts } from '../src/backend/services/memory-service.js';
import { planProcedure, procedureInputFacts } from '../src/features/insurance-rules/procedure-planning.js';
import { resolveSlot } from '../src/features/insurance-rules/collate.js';

// Issues 217 and 218 (ADR 0032 amendment): the owner confirms a printed reading of a personal value or a product term. The server copies
// the value of the cited reading into a user_declaration row (reading_confirm, citing that one row, user_confirmed); the client sends no
// value. An insurer (ida_wording) reading needs a quote.
// Synthetic data only. Needs TEST_DATABASE_URL (REQUIRE_POSTGRES=1 turns a skip into a failure).

const opts = postgresTestOptions();
const ON = { POLICY_FACTS_ENABLED: 'true', HOLDINGS_ENABLED: 'true' };
const SCHEDULE = ['Sum Insured: Rs. 5,00,000/-', 'Policy Period: 01/01/2026 to 31/12/2026', 'Pre-existing Diseases Waiting Period: 36 months'];
const page = lines => lines.map(text => ({ text, tag: 'paragraph' }));
const count = async (app, sql, params = []) => Number((await app.database.one(sql, params)).n);

async function world(t) {
  fixture.pages = [page(SCHEDULE), page(['Schedule of benefits'])];
  const app = await startApp(t, { env: ON });
  const s = await scenario(app, { name: 'Confirm' });
  const services = createBackendServices(app.database, { env: ON });
  const at = new Date().toISOString();
  s.holdingId = `hold-${s.documentId}`.slice(0, 100);
  await app.database.run("DELETE FROM job_queue WHERE kind = 'holding.detect_insurer'");
  await app.database.run('DELETE FROM policy_holdings WHERE document_id = ?', [s.documentId]);
  await app.database.run(`INSERT INTO policy_holdings (id, household_id, document_id, kind, status, created_at, updated_at)
    VALUES (?, ?, ?, 'retail_health', 'product_reported', ?, ?)`, [s.holdingId, s.householdId, s.documentId, at, at]);
  const worker = createJobWorker({ queue: new JobQueueRepository(app.database), handlers: buildJobHandlers(services, ON), workerId: 'confirm-worker', leaseMs: 60_000, heartbeatMs: 20_000 });
  await services.holdings.startPipeline({ householdId: s.householdId, holdingId: s.holdingId });
  for (let n = 0; n < 50 && await worker.runOnce(); n += 1);
  const rows = () => services.holdingPipelineRepository.currentMemory({ householdId: s.householdId, holdingId: s.holdingId });
  const own = async key => (await rows()).find(row => row.factKey === key && row.tier === 'own_pdf');
  const confirm = (factId, { token = s.token, body, holdingId = s.holdingId } = {}) => app.call(`/api/v1/holdings/${holdingId}/facts/${factId}/confirm`, { method: 'POST', token, ...(body === undefined ? {} : { body }) });
  const declarations = () => count(app, "SELECT count(*) AS n FROM household_memory_facts WHERE household_id = ? AND source_tier = 'user_declaration'", [s.householdId]);
  return { app, s, services, rows, own, confirm, declarations };
}

test('confirm: copies the reading into a user_declaration (reading_confirm), refuses a client value, is idempotent, resolveSlot serves user_confirmed', opts, async t => {
  const { app, s, rows, own, confirm, declarations } = await world(t);
  const sum = await own('sum_insured');
  assert.equal(sum.status, 'extracted_unverified');
  assert.equal(await declarations(), 0);

  // A value in the body is refused; nothing is written.
  const refused = await confirm(sum.id, { body: { value: { amountMinor: 1 } } });
  assert.equal(refused.status, 400, JSON.stringify(refused.data));
  assert.equal(refused.data.error.code, 'MEMORY_CONFIRM_BODY_INVALID');
  assert.equal(await declarations(), 0);

  // No body at all works; the value is the reading's own.
  const first = await confirm(sum.id);
  assert.equal(first.status, 200, JSON.stringify(first.data));
  assert.deepEqual([first.data.status, first.data.factKey, first.data.replay], ['user_confirmed', 'sum_insured', false]);
  const declaration = (await rows()).find(row => row.id === first.data.factId);
  assert.deepEqual([declaration.tier, declaration.status, declaration.captureMethod], ['user_declaration', 'user_confirmed', 'reading_confirm']);
  assert.deepEqual(declaration.value, sum.value);
  const raw = await app.database.one('SELECT * FROM household_memory_facts WHERE id = ?', [declaration.id]);
  assert.equal(raw.declared_by_adult_id, s.adultId);
  assert.equal(raw.consent_grant_id, sum.consentGrantId);
  assert.match(raw.value_enc, /^enc2\./, 'the value is sealed');
  assert.deepEqual(raw.resolves_fact_ids, [sum.id], 'the declaration cites the one reading it confirms');
  assert.equal((await rows()).find(row => row.id === sum.id)?.status, 'extracted_unverified', 'the machine reading stays');

  // Repeat: same row, no second one (empty JSON object this time).
  const again = await confirm(sum.id, { body: {} });
  assert.equal(again.status, 200);
  assert.deepEqual([again.data.factId, again.data.replay], [first.data.factId, true]);
  assert.equal(await declarations(), 1);

  // resolveSlot (through the served facts) now gives user_confirmed for the slot, and the facts route agrees.
  const served = resolvedConfirmedFacts(await rows()).find(item => item.factKey === 'sum_insured');
  assert.deepEqual([served.status, served.sourceTier, served.sourceIds[0]], ['user_confirmed', 'user_declaration', first.data.factId]);
  const facts = await app.call(`/api/v1/holdings/${s.holdingId}/facts`, { token: s.token });
  assert.equal(facts.data.facts.find(item => item.factKey === 'sum_insured').status, 'user_confirmed');
});

test('confirm: ownership and refusals (foreign household, non-owner member, unknown fact, declaration row)', opts, async t => {
  const { app, s, services, rows, own, confirm, declarations } = await world(t);
  const sum = await own('sum_insured');
  const foreign = await app.call('/api/v1/households', { method: 'POST', token: bootstrapToken, body: { displayName: 'Foreign household', owner: { displayName: 'Other Synthetic' } } });
  const member = await services.households.createAdult({ displayName: 'Member Synthetic' });
  await services.households.addRole({ householdId: s.householdId, adultUserId: member.id, role: 'member' });
  const memberToken = (await services.auth.issueSession({ adultUserId: member.id })).token;
  // Same coded refusal as every sibling route (a non-owner never learns the holding exists).
  for (const token of [foreign.data.session.token, memberToken]) {
    const outcome = await confirm(sum.id, { token });
    assert.deepEqual([outcome.status, outcome.data.error.code], [404, 'HOLDING_NOT_FOUND']);
  }
  assert.equal((await app.call(`/api/v1/holdings/${s.holdingId}/facts/${sum.id}/confirm`, { method: 'POST' })).status, 401);
  assert.equal(await declarations(), 0, 'no foreign write');

  const missing = await confirm('hmf-does-not-exist');
  assert.deepEqual([missing.status, missing.data.error.code], [404, 'MEMORY_FACT_NOT_FOUND']);
  assert.equal(await declarations(), 0);

  const done = await confirm(sum.id);
  const onDeclaration = await confirm(done.data.factId);
  assert.deepEqual([onDeclaration.status, onDeclaration.data.error.code], [409, 'MEMORY_CONFIRM_NOT_ALLOWED']);
  assert.equal((await rows()).filter(row => row.tier === 'user_declaration').length, 1);
});

for (const how of ['revoke', 'document', 'household']) {
  test(`confirm: the declaration is erased by ${how === 'revoke' ? 'consent revocation' : how === 'document' ? 'document deletion' : 'household erasure'}`, opts, async t => {
    const { app, s, services, own, confirm, declarations } = await world(t);
    const sum = await own('sum_insured');
    assert.equal((await confirm(sum.id)).status, 200);
    assert.equal(await declarations(), 1);
    if (how === 'revoke') await services.consents.revoke({ grantId: sum.consentGrantId, revokedByAdultId: s.adultId, reason: 'user_request' });
    if (how === 'document') assert.ok([200, 202].includes((await app.call(`/api/v1/documents/${s.documentId}`, { method: 'DELETE', token: s.token })).status));
    if (how === 'household') assert.equal((await app.call(`/api/v1/households/${s.householdId}/erasure`, { method: 'POST', token: s.token, body: { confirm: s.householdId } })).status, 200);
    assert.equal(await declarations(), 0, how);
    assert.equal(await count(app, 'SELECT count(*) AS n FROM household_memory_facts WHERE household_id = ?', [s.householdId]), 0, how);
  });
}

test('confirm to plan: a confirmed policy period and sum insured reach procedureInputFacts and planProcedure', opts, async t => {
  const { rows, own, confirm } = await world(t);
  const served = async () => resolvedConfirmedFacts(await rows(), { includeUnverified: true });
  const inputs = async () => Object.fromEntries(procedureInputFacts(await served()).map(item => [item.factKey, { id: item.sourceIds[0], status: item.status, value: item.value }]));
  assert.deepEqual(await inputs(), {}, 'unconfirmed readings never reach planning (ADR 0036 D6)');
  const period = await own('policy_period');
  const sum = await own('sum_insured');
  assert.ok(period && sum);
  assert.equal((await confirm(period.id)).status, 200);
  assert.equal((await confirm(sum.id)).status, 200);
  const facts = await inputs();
  assert.deepEqual(Object.keys(facts).sort(), ['policy_period', 'sum_insured']);
  assert.ok(Object.values(facts).every(item => item.status === 'user_confirmed'));
  const plan = planProcedure({ facts, procedure: { estimatedCostMinor: 60_000_000, plannedDate: '2026-06-01' } });
  const check = plan.checks.find(item => item.id === 'sum_insured');
  assert.equal(check.status, 'attention');
  assert.equal(check.values.overMinor, 10_000_000);
  assert.ok(plan.factIds.includes(facts.sum_insured.id));
});

test('confirm a product term: an own-PDF waiting period becomes user_confirmed and the planner dates it (issue 218)', opts, async t => {
  const { app, rows, own, confirm, declarations } = await world(t);
  const served = async () => resolvedConfirmedFacts(await rows(), { includeUnverified: true });
  const inputs = async () => Object.fromEntries(procedureInputFacts(await served()).map(item => [item.factKey, { id: item.sourceIds[0], status: item.status, value: item.value }]));
  const ped = await own('waiting_ped');
  assert.equal(ped.factClass, 'product_term');
  const done = await confirm(ped.id);
  assert.equal(done.status, 200, JSON.stringify(done.data));
  const raw = await app.database.one('SELECT fact_class, capture_method, resolves_fact_ids FROM household_memory_facts WHERE id = ?', [done.data.factId]);
  assert.deepEqual([raw.fact_class, raw.capture_method, raw.resolves_fact_ids], ['product_term', 'reading_confirm', [ped.id]]);
  assert.equal((await confirm(ped.id)).data.replay, true);
  assert.equal(await declarations(), 1);

  // Waiting dates need the policy start: before it is confirmed the check is unknown, after it the planner gives a date.
  let plan = planProcedure({ facts: await inputs(), procedure: { plannedDate: '2026-06-01' } });
  assert.equal(plan.checks.find(item => item.id === 'waiting:waiting_ped').status, 'unknown');
  assert.equal((await confirm((await own('policy_period')).id)).status, 200);
  plan = planProcedure({ facts: await inputs(), procedure: { plannedDate: '2026-06-01' } });
  const check = plan.checks.find(item => item.id === 'waiting:waiting_ped');
  assert.equal(check.status, 'info', 'the PED waiting period is information, not a verdict');
  assert.equal(check.values.policyStart, '2026-01-01');
  assert.ok(check.values.daysShort > 0);
  assert.ok(check.factIds.includes(done.data.factId));
});

test('confirm an insurer reading: needs a quote; one with a quote is confirmed and cited', opts, async t => {
  const { app, s, services, own, confirm, declarations } = await world(t);
  const grant = (await services.consents.grant({ householdId: s.householdId, subjectAdultId: s.adultId, purpose: 'coverage_reconstruction',
    scopes: [{ resourceType: 'case', resourceId: s.caseId, action: 'derive', dataCategory: 'insurance_document' }] })).id;
  const ida = async (factKey, referenceRef) => (await services.memoryFacts.insertFact({
    householdId: s.householdId, holdingId: s.holdingId, factKey, tier: 'ida_wording', status: 'extracted_unverified', value: { value: { days: 30 }, alternatives: [] },
    consentGrantId: grant, provenance: { sourceDocumentId: s.documentId }, referenceRef,
  })).fact.id;
  const quoted = await ida('waiting_initial', { refId: 'ref-1', cacheKey: 'cache-1', version: '1', quote: 'a waiting period of 30 days from the first policy start' });
  const bare = await ida('waiting_specific', { refId: 'ref-2', cacheKey: 'cache-1', version: '1' });
  const refused = await confirm(bare);
  assert.deepEqual([refused.status, refused.data.error?.code], [409, 'MEMORY_CONFIRM_NOT_ALLOWED']);
  assert.equal(await declarations(), 0);
  const done = await confirm(quoted);
  assert.equal(done.status, 200, JSON.stringify(done.data));
  const raw = await app.database.one('SELECT capture_method, resolves_fact_ids FROM household_memory_facts WHERE id = ?', [done.data.factId]);
  assert.deepEqual([raw.capture_method, raw.resolves_fact_ids], ['reading_confirm', [quoted]]);
});

test('memory facts: a reading_confirm declaration must cite exactly one row', opts, async t => {
  const { s, services, own } = await world(t);
  const ped = await own('waiting_ped');
  const base = { householdId: s.householdId, holdingId: s.holdingId, factKey: 'waiting_ped', tier: 'user_declaration', status: 'user_confirmed', value: { value: { days: 1095 }, alternatives: [] },
    consentGrantId: ped.consentGrantId, adultId: s.adultId, captureMethod: 'reading_confirm' };
  for (const resolvesFactIds of [[], [ped.id, ped.id]]) await assert.rejects(services.memoryFacts.insertFact({ ...base, resolvesFactIds }));
  await assert.rejects(services.memoryFacts.insertFact({ ...base, captureMethod: 'typed', resolvesFactIds: [] }), error => error.code === 'MEMORY_KEY_NOT_DECLARABLE');
});

test('collate: a reading_confirm covers the row it cites; a later reading with another value makes the slot conflicting again', () => {
  const own = { id: 'own-1', status: 'extracted_unverified', value: { days: 1095 } };
  const declaration = { id: 'dec-1', status: 'user_confirmed', value: { days: 1095 }, captureMethod: 'reading_confirm', resolvesFactIds: ['own-1'] };
  assert.equal(resolveSlot({ factKey: 'waiting_ped', own, declaration }).status, 'user_confirmed');
  const later = { id: 'ida-2', status: 'reviewed_reference', value: { days: 730 } };
  assert.equal(resolveSlot({ factKey: 'waiting_ped', own, ida: later, declaration }).status, 'conflicting');
  assert.equal(resolveSlot({ factKey: 'waiting_ped', own, ida: { ...later, value: { days: 1095 } }, declaration }).status, 'user_confirmed');
  // An unchecked insurer reading never reopens the slot (ADR 0036).
  assert.equal(resolveSlot({ factKey: 'waiting_ped', own, ida: { ...later, status: 'extracted_unverified' }, declaration }).status, 'user_confirmed');
});

// ---- planner: sum insured vs estimate (pure) -------------------------------------------------------------------------------------
const si = amountMinor => ({ sum_insured: { id: 'f-si', status: 'user_confirmed', value: { amountMinor, currency: 'INR' } } });
const siCheck = (facts, procedure) => planProcedure({ facts, procedure }).checks.find(item => item.id === 'sum_insured');

test('planner: sum insured check is ok within, attention above (by how much), unknown without an estimate', () => {
  const within = siCheck(si(50_000_000), { estimatedCostMinor: 50_000_000 });
  assert.deepEqual([within.status, within.values.overMinor], ['ok', 0]);
  const above = siCheck(si(50_000_000), { estimatedCostMinor: 50_000_001 });
  assert.deepEqual([above.status, above.values.overMinor], ['attention', 1]);
  assert.match(siCheck(si(50_000_000), { estimatedCostMinor: 60_000_000 }).detail, /above the sum insured INR 5,00,000 by INR 1,00,000/);
  const unknown = planProcedure({ facts: si(50_000_000), procedure: {} });
  assert.equal(unknown.checks.find(item => item.id === 'sum_insured').status, 'unknown');
  assert.ok(unknown.missingInputs.includes('estimated_cost'));
  assert.equal(siCheck({}, { estimatedCostMinor: 1 }), undefined, 'no sum insured on record, no check');
  assert.equal(siCheck({ sum_insured: { id: 'x', status: 'user_confirmed', value: { amountMinor: -1 } } }, { estimatedCostMinor: 1 }), undefined);
});

test('planner: an unconfirmed sum insured never reaches the check (D6 filter unchanged)', () => {
  const rows = [{ factKey: 'sum_insured', status: 'extracted_unverified', sourceTier: 'own_pdf', sourceIds: ['x'], value: { amountMinor: 1 } }];
  assert.deepEqual(procedureInputFacts(rows), []);
});
