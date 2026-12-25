import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { eraseMemoryForConsentGrant } from '../src/backend/repositories/memory-erasure.js';
import { HoldingMemberRepository } from '../src/backend/repositories/holding-member-repository.js';
import { NetworkHospitalRepository } from '../src/backend/repositories/network-hospital-repository.js';
import { ReviewedTermsRepository } from '../src/backend/repositories/reviewed-terms-repository.js';
import { ReferenceCacheRepository } from '../src/backend/repositories/reference-cache-repository.js';
import { createClaimInputsService, hospitalRefsOf } from '../src/backend/services/claim-inputs-service.js';
import { packCacheKey } from '../src/backend/services/reference-data-port.js';
import { SETUP_CONSENT_REQUEST } from '../src/contracts/holding-setup.js';
import { CLAIM_CATALOGUE_VERSION } from '../src/features/question-planner/index.js';

// The claim-input service (#501 T3) on PostgreSQL: the owner check, the fact pipeline (own reading, reviewed overlay under its flag), the
// directory fence, the stored cashless answer (sealed, consent-gated, erasable) and the group-tap fence after a kind change.
// Synthetic data only. Needs PostgreSQL (REQUIRE_POSTGRES=1 in CI).

const opts = postgresTestOptions();
const NOW = '2026-12-07T10:00:00.000Z';
const scope = SETUP_CONSENT_REQUEST.scopes[0];
const hex = character => character.repeat(64);
const HOSPITAL = { networkHospitalId: 'hosp-1', name: 'City General Hospital' };

async function world(t, { env = {}, grant = true } = {}) {
  const fullEnv = { HOLDINGS_ENABLED: 'true', ...env };
  const fresh = await freshDatabase(t, { clock: () => new Date(NOW) });
  const { db, handle } = fresh;
  // The services read the environment passed in, so a second world with another flag value is independent.
  const { createBackendServices } = await import('../src/backend/services/index.js');
  const services = createBackendServices(db, { env: fullEnv, clock: () => new Date(NOW) });
  const a = await seedWorld(handle.pool, 'a');
  a.coverageGrant = 'cr-a';
  await insert(handle.pool, 'consent_grants', { id: a.coverageGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  a.grant = 'pi-a';
  if (grant) {
    await insert(handle.pool, 'consent_grants', { id: a.grant, household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
    await insert(handle.pool, 'consent_scopes', { id: 'scope-pi-a', consent_grant_id: a.grant, resource_type: scope.resourceType, action: scope.action, data_category: scope.dataCategory, recipient: null });
  }
  const spouse = await services.householdApp.createMember({ householdId: a.household, actorAdultId: a.adult, displayName: 'Asha Synthetic', memberKind: 'dependent', relationship: 'spouse' });
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'group_health', policyId: a.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready', kind_source = 'owner' WHERE id = $1", [holding.id]);

  const store = new HoldingMemberRepository(db, { households: services.households, columnCrypto: services.columnCrypto });
  const people = [{ member: { id: a.member }, name: 'Ravi Synthetic', relation: 'self' }, { member: spouse, name: 'Asha Synthetic', relation: 'spouse' }];
  const read = await store.replaceRead({
    householdId: a.household, holdingId: holding.id, documentId: a.document, consentGrantId: a.consent,
    members: people.map((person, index) => ({ rowKey: `row-${index}`, printedName: person.name.toUpperCase(), relationPrinted: person.relation, listedConditions: null, insuredSince: null, page: 2, blockIndex: index })),
  });
  for (const [index, person] of people.entries()) {
    const row = read.rows.find(item => item.rowKey === `row-${index}`);
    await store.confirm({ householdId: a.household, adultId: a.adult, holdingId: holding.id, rowId: row.id, memberId: person.member.id, relationToOwner: person.relation, state: 'confirmed' });
  }
  const putFact = async (factKey, factClass, value) => {
    const id = `fact-${factKey}`;
    await insert(handle.pool, 'household_memory_facts', {
      id, household_id: a.household, holding_id: holding.id, fact_key: factKey, fact_class: factClass, source_tier: 'own_pdf', status: 'extracted_unverified',
      value_enc: services.columnCrypto.seal('household_memory_facts', 'value_enc', id, JSON.stringify({ value, alternatives: [] })),
      consent_grant_id: a.coverageGrant, source_document_id: a.document, source_page_id: a.page,
    });
  };
  await putFact('sum_insured', 'personal_value', { amountMinor: 50000000 });
  await putFact('start_date', 'personal_value', { iso: '2020-04-01' });
  const tap = (questionId, optionIds) => services.claimQuestions.answer({ holding, adultId: a.adult, body: { questionId, optionIds, catalogueVersion: CLAIM_CATALOGUE_VERSION } });
  const principal = { adultId: a.adult };
  const scenarioFor = (extra = {}, service = services.claimInputs) => service.scenarioFor({ householdId: a.household, principal, eventMemberId: spouse.id, hospital: HOSPITAL, asOf: '2026-12-07', ...extra });
  const record = (cashless, hospital = HOSPITAL, service = services.claimInputs) => service.recordCashlessHere({ householdId: a.household, adultId: a.adult, holdingId: holding.id, hospital, cashless });
  const withInsurer = () => createClaimInputsService({
    database: db, households: services.households, holdingRepository: services.holdingPipelineRepository, memoryFacts: services.memoryFacts, holdingMemberRepository: store,
    declarations: services.declarations, hospitalRepository: new NetworkHospitalRepository(db), insurerOf: async () => 'ins-1', clock: () => new Date(NOW),
  });
  const setKind = kind => services.policyHoldings.setKind({ householdId: a.household, adultId: a.adult, holdingId: holding.id, kind, consentGrantId: a.grant });
  const hospitalRow = (overrides = {}) => ({ id: 'hosp-1', insurerId: 'ins-1', name: 'City General Hospital', city: 'Testville', pincode: '560001', cashless: true, sourceRef: 'synthetic', ...overrides });
  const cashlessRows = () => db.many(`SELECT * FROM household_memory_facts WHERE household_id = ? AND fact_key = 'claim_cashless_here'`, [a.household]);
  return { ...fresh, services, a, spouse, holding, tap, principal, scenarioFor, record, withInsurer, setKind, hospitalRow, cashlessRows, putFact, store };
}

test('a foreign household, a missing household and a non-owner member all get the same 404', opts, async t => {
  const { a, handle, scenarioFor, record, services } = await world(t);
  const b = await seedWorld(handle.pool, 'b');
  await assert.rejects(scenarioFor({ householdId: b.household }), error => error.statusCode === 404 && error.code === 'HOLDING_NOT_FOUND');
  await assert.rejects(scenarioFor({ householdId: 'household-missing' }), error => error.statusCode === 404);
  await insert(handle.pool, 'adult_users', { id: 'adult-viewer' });
  await insert(handle.pool, 'household_roles', { id: 'role-viewer', household_id: a.household, adult_user_id: 'adult-viewer', role: 'viewer' });
  await assert.rejects(scenarioFor({ principal: { adultId: 'adult-viewer' } }), error => error.statusCode === 404 && error.code === 'HOLDING_NOT_FOUND');
  await assert.rejects(services.claimInputs.recordCashlessHere({ householdId: a.household, adultId: 'adult-viewer', holdingId: 'x', hospital: HOSPITAL, cashless: true }), error => error.statusCode === 404);
  await assert.rejects(record(true, HOSPITAL, { recordCashlessHere: args => services.claimInputs.recordCashlessHere({ ...args, householdId: b.household }) }), error => error.statusCode === 404);
  await assert.rejects(scenarioFor({ eventMemberId: 'member-nobody' }), error => error.statusCode === 404 && error.code === 'MEMBER_NOT_FOUND');
  await assert.rejects(scenarioFor({ asOf: 'tomorrow' }), error => error.statusCode === 400);
});

test('a group cover is ready once the owner has answered the taps and the cashless question; stored taps are read, nothing else', opts, async t => {
  const { scenarioFor, tap, record, holding, spouse } = await world(t);
  const before = await scenarioFor();
  assert.equal(before.ready, false);
  assert.equal(before.scenario, null);
  assert.deepEqual(before.missing.map(item => item.field).sort(), ['cashlessHere', 'siLeftInr']);
  await tap('claim.used_this_year', ['no']);
  await tap('claim.group.ped_day_one', ['no']);
  await tap('claim.group.ped_wait_band', ['months_24']);
  await tap('claim.priority', ['hassle']);
  await tap('claim.cash_comfort', ['inr_50000']);
  await tap('claim.group.exit', ['months_12']);
  const noHospital = await scenarioFor({ hospital: {} });
  assert.deepEqual(noHospital.missing.map(item => item.field), ['cashlessHere']);
  await record(true);
  const out = await scenarioFor();
  assert.equal(out.ready, true, JSON.stringify(out.missing));
  const [cover] = out.scenario.covers;
  assert.equal(cover.id, holding.id);
  assert.equal(cover.kind, 'group');
  assert.equal(cover.sumInsuredInr, 500000);
  assert.equal(cover.siLeftInr, 500000);
  assert.equal(cover.pedWaitMonths, 24);
  assert.equal(cover.coverStart, '2020-04-01');
  assert.equal(cover.cashlessHere, true);
  assert.deepEqual(out.scenario.household, { priority: 'hassle', cashComfortInr: 50000, groupExitWithinMonths: 12 });
  assert.deepEqual(out.scenario.members.map(member => member.id).sort(), [spouse.id, 'member-a'].sort());
});

test('an own-document reading wins over a group tap', opts, async t => {
  const { scenarioFor, tap, record, putFact, holding } = await world(t);
  await tap('claim.used_this_year', ['no']);
  await record(true);
  await putFact('copay_percent', 'product_term', { bp: 2000 });
  await putFact('room_rent_limit', 'product_term', { amountMinor: 400000 });
  const out = await scenarioFor();
  assert.equal(out.ready, true, JSON.stringify(out.missing));
  assert.equal(out.scenario.covers[0].copayPct, 20);
  assert.equal(out.scenario.covers[0].roomCapInrPerDay, 4000);
  assert.equal(out.provenance[`${holding.id}.copayPct`], 'own_pdf');
});

test('the stored cashless answer fills cashlessHere, is replaced by the same ref, and keeps ten newest first', opts, async t => {
  const { scenarioFor, tap, record, services, a, holding } = await world(t);
  await tap('claim.used_this_year', ['no']);
  assert.deepEqual(await record(false), { stored: true, count: 1 });
  const out = await scenarioFor();
  assert.equal(out.ready, true, JSON.stringify(out.missing));
  assert.equal(out.scenario.covers[0].cashlessHere, false);
  assert.equal(out.provenance[`${holding.id}.cashlessHere`], 'user_stated');
  await record(true);
  assert.equal((await scenarioFor()).scenario.covers[0].cashlessHere, true, 'the same hospital replaces the old answer');
  for (let i = 0; i < 12; i += 1) await record(i % 2 === 0, { name: `Hospital ${i}` });
  const { facts } = await services.memoryFacts.listCurrent({ householdId: a.household, adultId: a.adult, holdingId: holding.id, factKeys: ['claim_cashless_here'] });
  assert.equal(facts.length, 1);
  const list = JSON.parse(facts[0].value.text);
  assert.equal(list.length, 10);
  assert.equal(list[0].ref, 'name:hospital 11', 'newest first');
  assert.equal(list.some(item => item.ref === 'nh:hosp-1'), false, 'the oldest entries fell off the end');
});

test('a hospital name never appears in a plain column: the row is sealed and holds no clear ref', opts, async t => {
  const { record, cashlessRows } = await world(t);
  await record(true, { name: '  City   GENERAL Hospital ' });
  await record(false, { networkHospitalId: 'hosp-77' });
  // The second answer superseded the first: two rows, one current. Every row, superseded or not, is sealed with no clear ref.
  const rows = await cashlessRows();
  assert.equal(rows.length, 2);
  assert.equal(rows.filter(row => row.superseded_at === null).length, 1);
  for (const row of rows) {
    assert.match(row.value_enc, /^enc2[.]/);
    const clear = JSON.stringify(row).toLowerCase();
    for (const needle of ['city general', 'hosp-77', 'name:', 'nh:']) assert.equal(clear.includes(needle), false, needle);
    assert.equal(row.scope_key, 'claim');
    assert.equal(row.subject_member_id, null);
  }
  assert.deepEqual(hospitalRefsOf({ name: '  City   GENERAL Hospital ' }), ['name:city general hospital']);
  assert.deepEqual(hospitalRefsOf({ name: 'x'.repeat(200) }).map(ref => ref.length), [5 + 80]);
});

test('recording needs the acting adult\'s profile_intake grant and a valid hospital, cashless flag and holding', opts, async t => {
  const { record, services, a, handle, cashlessRows } = await world(t, { grant: false });
  await assert.rejects(record(true), error => error.statusCode === 403 && error.code === 'CONSENT_REQUIRED');
  assert.equal((await cashlessRows()).length, 0);
  await insert(handle.pool, 'consent_grants', { id: 'pi-late', household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-pi-late', consent_grant_id: 'pi-late', resource_type: scope.resourceType, action: scope.action, data_category: scope.dataCategory, recipient: null });
  await assert.rejects(record(true, {}), error => error.code === 'HOSPITAL_REQUEST_INVALID');
  await assert.rejects(record('yes'), error => error.statusCode === 400);
  await assert.rejects(services.claimInputs.recordCashlessHere({ householdId: a.household, adultId: a.adult, holdingId: 'holding-none', hospital: HOSPITAL, cashless: true }), error => error.code === 'HOLDING_NOT_FOUND');
  assert.deepEqual(await record(true), { stored: true, count: 1 });
});

test('revoking the grant removes the cashless list, so cashlessHere is missing again', opts, async t => {
  const { scenarioFor, tap, record, db, a, cashlessRows, holding } = await world(t);
  await tap('claim.used_this_year', ['no']);
  await record(true);
  assert.equal((await scenarioFor()).ready, true);
  await db.transaction(() => eraseMemoryForConsentGrant(db, { householdId: a.household, consentGrantId: a.grant }));
  assert.equal((await cashlessRows()).length, 0);
  // The erasure also returns the owner-set cover kind to its default (blocking on its own); put it back to see what the revoked rows left behind.
  assert.deepEqual((await scenarioFor()).missing, [{ coverId: holding.id, field: 'kind', questionId: 'claim.cover_kind' }]);
  await db.run("UPDATE policy_holdings SET kind_source = 'owner' WHERE id = ?", [holding.id]);
  const out = await scenarioFor();
  assert.equal(out.ready, false);
  assert.equal(out.missing.some(item => item.field === 'cashlessHere'), true);
});

test('with zero network_hospitals rows a retail cover leaves cashlessHere missing', opts, async t => {
  const { scenarioFor, tap, setKind, withInsurer, db } = await world(t);
  await setKind('retail_health');
  await tap('claim.used_this_year', ['no']);
  assert.equal(Number((await db.one('SELECT count(*) AS n FROM network_hospitals')).n), 0);
  const out = await scenarioFor({}, withInsurer());
  assert.equal(out.ready, false);
  assert.equal(out.missing.some(item => item.field === 'cashlessHere'), true);
});

test('the directory serves a retail cover only, never a group cover; a stated answer overrides it', opts, async t => {
  const { scenarioFor, tap, setKind, withInsurer, record, hospitalRow, handle, db, holding } = await world(t);
  await new NetworkHospitalRepository(db).upsertMany([hospitalRow()]);
  await tap('claim.used_this_year', ['no']);
  const service = withInsurer();
  const asGroup = await scenarioFor({}, service);
  assert.equal(asGroup.ready, false, 'group: the directory is not used');
  assert.equal(asGroup.missing.some(item => item.field === 'cashlessHere'), true);
  await setKind('retail_health');
  const asRetail = await scenarioFor({}, service);
  assert.equal(asRetail.ready, true, JSON.stringify(asRetail.missing));
  assert.equal(asRetail.scenario.covers[0].cashlessHere, true);
  assert.equal(asRetail.provenance[`${holding.id}.cashlessHere`], 'directory');
  await record(false, HOSPITAL, service);
  const stated = await scenarioFor({}, service);
  assert.equal(stated.scenario.covers[0].cashlessHere, false);
  assert.equal(stated.provenance[`${holding.id}.cashlessHere`], 'user_stated');
  // A directory row of another insurer, or one outside its listing window, is not used.
  await handle.pool.query("DELETE FROM household_memory_facts WHERE fact_key = 'claim_cashless_here'");
  await new NetworkHospitalRepository(db).upsertMany([hospitalRow({ insurerId: 'ins-other' })]);
  assert.equal((await scenarioFor({}, service)).ready, false);
  await new NetworkHospitalRepository(db).upsertMany([hospitalRow({ validTo: '2026-01-01' })]);
  assert.equal((await scenarioFor({}, service)).ready, false);
});

test('a retail holding with stale group rows gets the caveat path, never copay 0 or no room cap (M1)', opts, async t => {
  const { scenarioFor, tap, setKind, record, holding } = await world(t);
  await tap('claim.used_this_year', ['no']);
  await tap('claim.group.copay', ['no']);
  await tap('claim.group.room_limit', ['no']);
  await tap('claim.group.ped_day_one', ['yes']);
  await record(true);
  const asGroup = await scenarioFor();
  assert.equal(asGroup.ready, true);
  for (const field of ['copayPct', 'roomCapInrPerDay', 'pedWaitMonths']) assert.equal(asGroup.provenance[`${holding.id}.${field}`], 'user_stated', field);
  await setKind('retail_health');
  const asRetail = await scenarioFor();
  assert.equal(asRetail.ready, true, JSON.stringify(asRetail.missing));
  for (const field of ['copayPct', 'roomCapInrPerDay', 'pedWaitMonths']) {
    assert.equal(asRetail.provenance[`${holding.id}.${field}`], 'default', field);
    assert.equal(asRetail.unknown.some(item => item.field === field), true, field);
  }
});

test('with REVIEWED_TERMS_ENABLED on and a matching link a reviewed waiting_ped fills pedWaitMonths; with the flag off, or with a scope note on the row (#839), it does not', opts, async t => {
  for (const [flag, scopeNote, expected] of [['true', null, 36], ['true', 'Earlier continuous cover can shorten it.', 0], ['false', null, 0]]) {
    const w = await world(t, { env: { REVIEWED_TERMS_ENABLED: flag } });
    await w.services.fssHandoffs.link({ householdId: w.a.household, holdingId: w.holding.id, productId: 'prod_x', versionId: 'ver_x', matchedBy: 'uin', confidence: 'high' });
    await new ReviewedTermsRepository(w.db, { clock: () => new Date(NOW) }).importBatch({
      rows: [{
        id: 'rpt-1', fss_version_id: 'ver_x', document_sha256: hex('a'), fact_key: 'waiting_ped', value_json: { days: 1095 }, headline: true, conditions: [], exceptions: [], scope_note: scopeNote,
        page_number: 3, page_sha256: hex('b'), quote: 'synthetic quote for a waiting period of 36 months', quote2: null, review_hash: hex('c'), reviewed_by: 'owner', reviewed_at: NOW,
        import_batch: 'synthetic-batch', superseded_at: null, created_at: NOW,
      }], batch: 'synthetic-batch',
    });
    // #839: a reviewed term is used only when its document is in the linked wording pack.
    const linkPack = sha => new ReferenceCacheRepository(w.db).put({ key: packCacheKey('pages', 'ver_x'), body: { version: { versionId: 'ver_x' }, documents: [{ sha256: sha }] }, signature: 'synthetic-signature' });
    await linkPack(hex('a'));
    await w.tap('claim.used_this_year', ['no']);
    await w.record(true);
    const out = await w.scenarioFor();
    assert.equal(out.ready, true, JSON.stringify(out.missing));
    assert.equal(out.scenario.covers[0].pedWaitMonths, expected, `flag ${flag}, note ${scopeNote}`);
    assert.equal(out.provenance[`${w.holding.id}.pedWaitMonths`], expected === 36 ? 'reviewed' : 'default');
    assert.equal(out.scenario.covers[0].terms.some(term => term.topic === 'ped_wait'), expected === 36);
    // A zero that nobody stated is listed as unknown, never passed on as a known wait.
    assert.equal(out.unknown.some(item => item.field === 'pedWaitMonths' && item.reason === 'not_known'), expected === 0);
    if (flag === 'true' && scopeNote === null) {
      await linkPack(hex('b'));
      const otherDocument = await w.scenarioFor();
      const { createBackendServices } = await import('../src/backend/services/index.js');
      const flagOffServices = createBackendServices(w.db, { env: { HOLDINGS_ENABLED: 'true', REVIEWED_TERMS_ENABLED: 'false' }, clock: () => new Date(NOW), columnCrypto: w.services.columnCrypto });
      const flagOff = await w.scenarioFor({}, flagOffServices.claimInputs);
      assert.deepEqual(otherDocument, flagOff);
    }
  }
});

// #501/#503 R19c: chatAnswersFor, the read the chat claim-route port uses. Same owner check and rows as scenarioFor; synthetic data only.
const chatAnswers = (w, extra = {}) => w.services.claimInputs.chatAnswersFor({ householdId: w.a.household, principal: w.principal, asOf: '2026-12-07', ...extra });

test('chatAnswersFor: a viewer and another household\'s adult get the same 404; a bad asOf is a 400', opts, async t => {
  const w = await world(t);
  const b = await seedWorld(w.handle.pool, 'b');
  await insert(w.handle.pool, 'adult_users', { id: 'adult-viewer' });
  await insert(w.handle.pool, 'household_roles', { id: 'role-viewer', household_id: w.a.household, adult_user_id: 'adult-viewer', role: 'viewer' });
  await assert.rejects(chatAnswers(w, { principal: { adultId: 'adult-viewer' } }), error => error.statusCode === 404 && error.code === 'HOLDING_NOT_FOUND');
  await assert.rejects(chatAnswers(w, { principal: { adultId: b.adult } }), error => error.statusCode === 404 && error.code === 'HOLDING_NOT_FOUND');
  await assert.rejects(chatAnswers(w, { asOf: 'tomorrow' }), error => error.statusCode === 400);
});

test('chatAnswersFor: a household with no holdings gives empty answers', opts, async t => {
  const w = await world(t);
  const b = await seedWorld(w.handle.pool, 'b');
  const out = await w.services.claimInputs.chatAnswersFor({ householdId: b.household, principal: { adultId: b.adult }, asOf: '2026-12-07' });
  assert.deepEqual(out.covers, {});
  assert.equal(out.hospitalRef, null);
  assert.equal(out.hospitalName, null);
});

test('chatAnswersFor: one stored nh: ref is named from the directory; with no directory row it falls back to no cashless answer', opts, async t => {
  const w = await world(t);
  await w.tap('claim.used_this_year', ['no']);
  await w.tap('claim.priority', ['hassle']);
  await w.record(true);
  const unnamed = await chatAnswers(w);
  assert.equal(unnamed.hospitalRef, null, 'nh:hosp-1 has no directory row, so no name');
  assert.equal(unnamed.hospitalName, null);
  assert.equal(unnamed.covers[w.holding.id].kind, 'group_health', 'the stored holding kind; claim-route-inputs resolveKind maps it');
  assert.equal('cashlessHere' in unnamed.covers[w.holding.id], false, 'withoutCashless drops the unnamed answer');
  await new NetworkHospitalRepository(w.db).upsertMany([w.hospitalRow()]);
  const named = await chatAnswers(w);
  assert.equal(named.hospitalRef, 'nh:hosp-1');
  assert.equal(named.hospitalName, 'City General Hospital');
  assert.equal(named.covers[w.holding.id].cashlessHere, true);
  assert.equal(named.household.priority, 'hassle');
});

test('chatAnswersFor: the owner with one stored name: ref gets that ref and its name', opts, async t => {
  const w = await world(t);
  await w.tap('claim.used_this_year', ['no']);
  await w.record(false, { name: 'City Care Hospital' });
  const out = await chatAnswers(w);
  assert.equal(out.hospitalRef, 'name:city care hospital');
  assert.equal(out.hospitalName, 'city care hospital');
  assert.equal(out.covers[w.holding.id].cashlessHere, false);
});

// #534 m2 for the claim inputs (R24, as #550 did for the claim questions): the household answers are read by their own keys and each cover's
// answers per holding, and a cut-short read fails closed (no scenario, no stored answers for chat) instead of letting the engine default.
test('a truncated claim-answer read fails closed for scenarioFor and chatAnswersFor; the household and per-cover reads are separate', opts, async t => {
  const w = await world(t);
  await w.tap('claim.used_this_year', ['no']);
  await w.tap('claim.priority', ['hassle']);
  await w.record(true);
  const calls = [];
  const serviceWith = truncate => createClaimInputsService({
    database: w.db, households: w.services.households, holdingRepository: w.services.holdingPipelineRepository, holdingMemberRepository: w.store,
    declarations: w.services.declarations, hospitalRepository: new NetworkHospitalRepository(w.db), insurerOf: async () => null, clock: () => new Date(NOW),
    memoryFacts: {
      insertFact: input => w.services.memoryFacts.insertFact(input),
      listCurrent: async query => {
        const result = await w.services.memoryFacts.listCurrent(query);
        const claimRead = query.factKeys?.includes('claim_priority') || query.factKeys?.includes('claim_used_this_year');
        if (claimRead) calls.push({ holdingId: query.holdingId ?? null, household: query.factKeys.includes('claim_priority') });
        return claimRead && truncate(query) ? { ...result, truncated: true } : result;
      },
    },
  });
  const truncated = { code: 'CLAIM_INPUTS_TRUNCATED', statusCode: 503 };
  // The real read: one household read (no holding) and one read for the holding, never both kinds of key in one list.
  const whole = await w.scenarioFor({}, serviceWith(() => false));
  assert.equal(whole.ready, true, JSON.stringify(whole.missing));
  assert.equal(whole.scenario.household.priority, 'hassle');
  // The reads run in parallel, so compare them in a fixed order.
  const byKind = (a, b) => Number(b.household) - Number(a.household);
  assert.deepEqual([...calls].sort(byKind), [{ holdingId: null, household: true }, { holdingId: w.holding.id, household: false }]);
  // A cut-short household read, or a cut-short per-cover read: no scenario and no chat answers are built from it.
  for (const truncate of [query => query.factKeys.includes('claim_priority'), query => query.holdingId === w.holding.id]) {
    const service = serviceWith(truncate);
    await assert.rejects(w.scenarioFor({}, service), truncated);
    await assert.rejects(service.chatAnswersFor({ householdId: w.a.household, principal: w.principal, asOf: '2026-12-07' }), truncated);
  }
});

test('read caps: chatAnswersFor passes the scoped sub-limits of this household and holding only', opts, async t => {
  const { a, handle, services, principal, holding } = await world(t);
  const b = await seedWorld(handle.pool, 'b');
  await insert(handle.pool, 'consent_grants', { id: 'cr-b', household_id: b.household, subject_adult_id: b.adult, purpose: 'coverage_reconstruction' });
  const foreign = await services.policyHoldings.create({ householdId: b.household, adultId: b.adult, documentId: b.document, kind: 'group_health', policyId: b.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready', kind_source = 'owner' WHERE id = $1", [foreign.id]);
  const put = (id, owner, holdingId, consent, amountMinor) => insert(handle.pool, 'household_memory_facts', {
    id, household_id: owner.household, holding_id: holdingId, fact_key: 'sub_limit', scope_key: 'cataract', fact_class: 'product_term', source_tier: 'own_pdf', status: 'extracted_unverified',
    value_enc: services.columnCrypto.seal('household_memory_facts', 'value_enc', id, JSON.stringify({ value: { amountMinor }, alternatives: [] })),
    consent_grant_id: consent, source_document_id: owner.document, source_page_id: owner.page,
  });
  await put('cap-b', b, foreign.id, 'cr-b', 1111100);
  assert.equal('scopedSubLimits' in await services.claimInputs.chatAnswersFor({ householdId: a.household, principal, asOf: '2026-12-07' }), false);
  await put('cap-a', a, holding.id, a.coverageGrant, 4000000);
  const { scopedSubLimits } = await services.claimInputs.chatAnswersFor({ householdId: a.household, principal, asOf: '2026-12-07' });
  assert.deepEqual(scopedSubLimits.map(item => [item.holdingId, item.scopeKey, item.value.amountMinor]), [[holding.id, 'cataract', 4000000]]);
  await assert.rejects(services.claimInputs.chatAnswersFor({ householdId: b.household, principal, asOf: '2026-12-07' }), error => error.statusCode === 404);
});
