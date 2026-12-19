import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createApiServer } from '../src/server/create-server.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { HoldingMemberRepository } from '../src/backend/repositories/holding-member-repository.js';
import { displayNameCase, waitDurationText } from '../src/features/holding-setup/index.js';
import { readySummary } from '../src/backend/services/holding-setup-service.js';

// Setup display text (ONB-BE T2): waiting periods in plain years, printed ALL CAPS names in title case, and setup events without the
// holding id. The pure rows need no database; the setup row walks the real HTTP path and needs PostgreSQL (TEST_DATABASE_URL).
// Synthetic names only.

const opts = postgresTestOptions();
const ENV = { HOLDINGS_ENABLED: 'true', KNOWVIA_BOOTSTRAP_TOKEN: 'coversaath-test-bootstrap-token-0022' };
const NOW = new Date('2026-12-01T00:00:00Z');

test('waiting-period duration text: whole years and months in words, everything else in days, bad input is null', () => {
  const table = [
    [0, '0 days'], [1, '1 day'], [30, '30 days'], [364, '364 days'], [365, '1 year'], [730, '2 years'], [910, '2 years 6 months'],
    [1095, '3 years'], [1096, '1096 days'], [1460, '4 years'], [395, '1 year 1 month'], [null, null], [-1, null], [2.5, null], [undefined, null], ['1095', null],
  ];
  for (const [days, expected] of table) assert.equal(waitDurationText(days), expected, `days=${String(days)}`);
});

test('name casing: printed ALL CAPS becomes title case; mixed case, lower case and typed names stay as they are', () => {
  const table = [
    ['ASHA TESTER', 'Asha Tester'], ['R. K. TESTER', 'R. K. Tester'], ["D'SOUZA TESTER", "D'Souza Tester"], ['ANNE-MARIE TESTER', 'Anne-Marie Tester'],
    ['Ravi Tester', 'Ravi Tester'], ['ravi tester', 'ravi tester'], ['', ''], [null, ''], [undefined, ''], ['1234', '1234'],
  ];
  for (const [name, expected] of table) assert.equal(displayNameCase(name), expected, `name=${String(name)}`);
});

const reading = (rowKey, printedName, relationPrinted, extra = {}) => ({
  rowKey, printedName, relationPrinted, listedConditions: null, insuredSince: null, page: 1, blockIndex: Number(rowKey.slice(1)), ...extra,
});
const SCHEDULE = [
  reading('r1', 'RAVI TESTER', 'self'),
  reading('r2', 'SUNITA TESTER', 'mother', { listedConditions: { ids: ['diabetes'], raw: ['Diabetes Mellitus'] } }),
];

async function world(t, { pedValue = { days: 1095 }, startIso = '2025-04-01' } = {}) {
  const fresh = await freshDatabase(t);
  const { handle, db } = fresh;
  const pool = handle.pool;
  const events = [];
  const services = createBackendServices(db, { env: ENV, clock: () => NOW, onWarn: event => events.push(event) });
  const a = await seedWorld(pool, 'a');
  await insert(pool, 'consent_grants', { id: 'pi-a', household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(pool, 'consent_scopes', { id: 'scope-pi-a', consent_grant_id: 'pi-a', resource_type: 'profile_field', action: 'collect', data_category: 'health_or_policy_content', recipient: null });
  await services.app.updateMember({ adultId: a.adult }, a.household, a.member, { displayName: 'Ravi Tester' });
  const token = (await services.auth.issueSession({ adultUserId: a.adult })).token;
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await new HoldingMemberRepository(db, { households: services.households, columnCrypto: services.columnCrypto })
    .replaceRead({ householdId: a.household, holdingId: holding.id, documentId: a.document, consentGrantId: a.consent, members: SCHEDULE });
  await pool.query("UPDATE policy_holdings SET status = 'parsed', members_refresh_outcome = 'refreshed', members_refreshed_at = now() WHERE id = $1", [holding.id]);
  const holdingProducts = {
    enabled: () => true,
    async candidates() { return { holdingId: holding.id, profileVersion: 0, candidates: [{ candidateId: 'cand-1', insurerName: 'Synthetic Insurer', productName: 'Synthetic Plan', uin: 'SYNTHUIN1', insurerSlug: 'synthetic-insurer', rank: 1 }] }; },
    async confirmProduct() {
      await insert(pool, 'policy_profiles', { id: 'profile-a', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported', confirmation_source: 'user_statement', confirmed_at: NOW.toISOString(), confirmed_by_adult_id: a.adult });
      await services.policyHoldings.link({ householdId: a.household, adultId: a.adult, holdingId: holding.id, policyProfileId: 'profile-a' });
      return { replay: false };
    },
  };
  const wording = (await services.consents.grant({ householdId: a.household, subjectAdultId: a.adult, purpose: 'coverage_reconstruction',
    scopes: [{ resourceType: 'case', resourceId: a.case, action: 'derive', dataCategory: 'insurance_document' }] })).id;
  await services.memoryFacts.insertFact({
    householdId: a.household, holdingId: holding.id, factKey: 'waiting_ped', tier: 'ida_wording', status: 'extracted_unverified', value: { value: pedValue, alternatives: [] },
    consentGrantId: wording, provenance: { sourceDocumentId: a.document }, referenceRef: { refId: 'ref-ped', cacheKey: 'cache-1', version: '1', quote: 'synthetic wording quote' },
  });
  await services.memoryFacts.insertFact({
    householdId: a.household, adultId: a.adult, holdingId: holding.id, factKey: 'start_date', tier: 'user_declaration', status: 'user_confirmed', value: { value: { iso: startIso }, alternatives: [] },
    consentGrantId: 'pi-a', captureMethod: 'typed',
  });
  const server = createApiServer({ database: db, env: ENV, backendServices: { ...services, holdingProducts } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = 'GET', body } = {}) => {
    const response = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, data: await response.json() };
  };
  const path = `/api/v1/holdings/${holding.id}/setup`;
  return { pool, services, a, holding, events, get: () => call(path), post: body => call(`${path}/answers`, { method: 'POST', body }) };
}

test('setup: a printed ALL CAPS dependent shows in title case on every card and is stored in title case; events carry no holding id', opts, async t => {
  const w = await world(t);
  let view = (await w.get()).data;
  const post = async (step, answers) => {
    const posted = await w.post({ step, answers, inputKind: 'tap', ifMatch: view.revision });
    assert.equal(posted.status, 200, JSON.stringify(posted.data));
    view = posted.data;
  };
  await post('confirm_policy', { choice: 'confirm', candidateId: view.items[0].candidateId });
  assert.equal(view.step, 'confirm_people');
  assert.deepEqual(view.items.map(item => item.displayName).sort(), ['Ravi Tester', 'Sunita Tester']);
  const rowOf = name => view.items.find(item => item.displayName === name).rowId;
  await post('confirm_people', { members: [
    { rowId: rowOf('Ravi Tester'), action: 'confirm', relationToOwner: 'self' },
    { rowId: rowOf('Sunita Tester'), action: 'confirm', relationToOwner: 'mother' },
  ] });
  assert.equal(view.step, 'declared_conditions');
  assert.ok(view.items.some(item => item.displayName === 'Sunita Tester'), JSON.stringify(view.items));
  await post('declared_conditions', { members: view.items.map(item => ({ rowId: item.rowId, keptListed: item.listed.map(listed => listed.conditionId), added: ['none'] })) });
  assert.equal(view.step, 'ready');
  const lines = view.summary.detailLines;
  assert.ok(lines.includes('Mother (Sunita Tester) - Diabetes - listed in your policy - waiting period for existing conditions: 3 years, covered from 31 Mar 2028'), lines.join('\n'));
  assert.equal(/PED|SUNITA/.test(JSON.stringify(view.summary)), false, JSON.stringify(view.summary));
  const stored = (await w.services.app.listMembers({ adultId: w.a.adult }, w.a.household)).members.map(member => member.displayName);
  assert.ok(stored.includes('Sunita Tester'), stored.join(','));
  assert.equal(stored.includes('SUNITA TESTER'), false);
  const setupEvents = w.events.filter(event => event.event === 'holding_setup.answered' || event.event === 'holding_setup.rejected');
  assert.ok(setupEvents.length > 0, 'the setup events are logged');
  for (const event of setupEvents) assert.equal('holdingId' in event, false, JSON.stringify(event));
});

// #737 rows B9-B12: the printed unit reaches the setup summary, and its date is counted on the calendar.
const readyState = () => ({
  members: [{ state: 'confirmed', memberId: 'm-mother', rowId: 'row-mother', relationToOwner: 'mother', displayName: 'Sunita Tester', insuredSince: null }],
  declarations: [{ memberId: 'm-mother', conditionId: 'diabetes', conditionLabel: '', listed: true, declaredToInsurer: null, declarationId: 'd-1', disputedListed: false }],
});
const summaryLine = ({ waitingPed, disputed = false }) => {
  const state = readyState();
  state.declarations[0].disputedListed = disputed;
  const summary = readySummary({ state, waitingPed, coverStart: { date: '2026-06-17', factId: 'f-start', status: 'extracted_unverified' }, today: '2026-12-19' });
  return JSON.stringify(summary);
};

test('B9-B11: setup summary words the printed unit with the calendar date; no unit keeps today\'s text and date; a dispute words the unit', () => {
  const printed = summaryLine({ waitingPed: { days: 1095, original: [{ amount: 3, unit: 'year' }], factId: 'f-ped', status: 'extracted_unverified' } });
  assert.match(printed, /waiting period for existing conditions: 3 years, covered from 17 Jun 2029/);
  const legacy = summaryLine({ waitingPed: { days: 1095, factId: 'f-ped', status: 'extracted_unverified' } });
  assert.match(legacy, /waiting period for existing conditions: 3 years, covered from 16 Jun 2029/);
  const disputed = summaryLine({ disputed: true, waitingPed: { days: 1095, original: [{ amount: 36, unit: 'month' }], factId: 'f-ped', status: 'extracted_unverified' } });
  assert.match(disputed, /if the insurer has it on record, waiting period for existing conditions: 36 months/);
  assert.match(disputed, /"coveredFrom":null/);
});

test('B12: a stored waiting_ped with its printed unit gives the calendar date in the setup summary', opts, async t => {
  const w = await world(t, { pedValue: { days: 1095, original: [{ amount: 3, unit: 'year' }] }, startIso: '2026-06-17' });
  let view = (await w.get()).data;
  const post = async (step, answers) => {
    const posted = await w.post({ step, answers, inputKind: 'tap', ifMatch: view.revision });
    assert.equal(posted.status, 200, JSON.stringify(posted.data));
    view = posted.data;
  };
  await post('confirm_policy', { choice: 'confirm', candidateId: view.items[0].candidateId });
  const rowOf = name => view.items.find(item => item.displayName === name).rowId;
  await post('confirm_people', { members: [
    { rowId: rowOf('Ravi Tester'), action: 'confirm', relationToOwner: 'self' },
    { rowId: rowOf('Sunita Tester'), action: 'confirm', relationToOwner: 'mother' },
  ] });
  await post('declared_conditions', { members: view.items.map(item => ({ rowId: item.rowId, keptListed: item.listed.map(listed => listed.conditionId), added: ['none'] })) });
  assert.equal(view.step, 'ready');
  assert.ok(view.summary.detailLines.includes('Mother (Sunita Tester) - Diabetes - listed in your policy - waiting period for existing conditions: 3 years, covered from 17 Jun 2029'), view.summary.detailLines.join('\n'));
});
