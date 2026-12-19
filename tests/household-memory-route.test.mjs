import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { createApiServer } from '../src/server/server.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { MemoryDocumentRepository } from '../src/backend/repositories/memory-document-repository.js';
import { createMemoryService } from '../src/backend/services/memory-service.js';
import { createHouseholdMemoryService } from '../src/backend/services/household-memory-service.js';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { at, hex } from './support/postgres-fixtures.mjs';
import { PolicyDigestRepository } from '../src/backend/repositories/policy-digest-repository.js';
import { HOUSEHOLD_MEMORY_SECTIONS, HOUSEHOLD_MEMORY_VERSION } from '../src/contracts/household-memory.js';
import { WITHDRAWN_TEXT } from '../src/features/household-memory/compose.js';

// Household Cover Memory route and service: one file across all holdings of a household, rendered on demand, nothing stored.
// Synthetic data only. Needs PostgreSQL (TEST_DATABASE_URL); REQUIRE_POSTGRES=1 makes a missing database an error instead of a skip.

const opts = postgresTestOptions();
const BOOT = 'coversaath-test-bootstrap-token-0018';
const POLICY_NUMBER = 'SYNTH-0000-5678-9012';
const PINCODE = '411001';
const PHONE = '9876543210';
const EMAIL = 'help.desk@example.invalid';
const NOTE = 'Quillberry-private-note';
const ON = { HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true' };

async function startApp(database, env) {
  const server = createApiServer({ database, env: { KNOWVIA_BOOTSTRAP_TOKEN: BOOT, ...env } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { token } = {}) => {
    const response = await fetch(base + path, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch { /* markdown */ }
    return { status: response.status, headers: response.headers, text, data };
  };
  return { call, stop: () => new Promise(resolve => server.close(resolve)) };
}

// Household A holds two policies (second one on its own document and its own document grant); household B holds one.
async function world(t, env = ON) {
  const fresh = await freshDatabase(t);
  const { handle, services, db } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  const b = await seedWorld(handle.pool, 'b');
  for (const w of [a, b]) {
    const key = w.household.split('-')[1];
    w.profileGrant = `pi-${key}`;
    w.coverageGrant = `cr-${key}`;
    await insert(handle.pool, 'consent_grants', { id: w.profileGrant, household_id: w.household, subject_adult_id: w.adult, purpose: 'profile_intake' });
    await insert(handle.pool, 'consent_grants', { id: w.coverageGrant, household_id: w.household, subject_adult_id: w.adult, purpose: 'coverage_reconstruction' });
    w.token = (await services.auth.issueSession({ adultUserId: w.adult })).token;
    w.holding = await services.policyHoldings.create({ householdId: w.household, adultId: w.adult, documentId: w.document, kind: 'retail_health', policyId: w.policy });
  }
  a.secondGrant = 'consent-a2';
  a.secondDocument = 'document-a2';
  await insert(handle.pool, 'consent_grants', { id: a.secondGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'document_processing' });
  await insert(handle.pool, 'document_uploads', { id: a.secondDocument, household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult, consent_grant_id: a.secondGrant });
  await insert(handle.pool, 'ocr_jobs', { id: 'ocr-a2', document_upload_id: a.secondDocument });
  a.secondPage = 'page-a2';
  await insert(handle.pool, 'source_pages', { id: a.secondPage, document_upload_id: a.secondDocument, ocr_job_id: 'ocr-a2' });
  a.secondHolding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.secondDocument, kind: 'top_up' });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready'");
  await insert(handle.pool, 'policy_members', { policy_id: a.policy, household_member_id: a.member });
  const app = await startApp(db, env);
  t.after(() => app.stop());
  return { ...fresh, services, app, a, b };
}

async function seedFacts(s) {
  const { services, handle, a } = s;
  const own = (holding, documentId, pageId, factKey, value) => services.memoryFacts.insertFact({
    householdId: a.household, holdingId: holding.id, policyId: holding === a.holding ? a.policy : null, consentGrantId: a.coverageGrant,
    provenance: { sourceDocumentId: documentId, sourcePageId: pageId }, factKey, tier: 'own_pdf', status: 'extracted_unverified', value: { value, alternatives: [] },
  });
  await own(a.holding, a.document, a.page, 'sum_insured', { amountMinor: 50_000_000 });
  await own(a.holding, a.document, a.page, 'waiting_ped', { days: 1095 });
  // A text reading that carries a phone number and an e-mail: the composer must drop the whole line.
  await own(a.holding, a.document, a.page, 'clause_exclusion', { text: `Cosmetic treatment is excluded. Call ${PHONE} or write to ${EMAIL}.` });
  await own(a.secondHolding, a.secondDocument, a.secondPage, 'sum_insured', { amountMinor: 30_000_000 });
  await handle.pool.query('UPDATE policies SET policy_number_masked = $1 WHERE id = $2', [services.columnCrypto.seal('policies', 'policy_number_masked', a.policy, POLICY_NUMBER), a.policy]);
  await services.declarations.create({ householdId: a.household, adultId: a.adult, memberId: a.member, kind: 'pre_existing_disease', label: 'hypertension', declaredOn: '2024-05-01', declaredToInsurer: true, holdingId: a.holding.id, consentGrantId: a.profileGrant });
  await services.premiums.recordPayment({ householdId: a.household, adultId: a.adult, holdingId: a.holding.id, amountPaise: 1_234_500, paidOn: '2026-01-15', channel: 'upi', consentGrantId: a.profileGrant });
  await services.userData.setPlace({ adultId: a.adult }, a.household, 'registered_address', {}, { address: { line1: 'Plot 1 Sample Road', city: 'Pune', state: 'Maharashtra', pincode: PINCODE, country: 'IN' } });
}

const path = household => `/api/v1/households/${household}/cover-memory`;
const noLeaks = text => {
  assert.equal(text.includes(POLICY_NUMBER), false);
  assert.equal(text.includes('SYNTH-0000'), false);
  // #536: the middle digits are checked as 8-digit runs with separators removed, never as a bare '5678', since a random UUID or timestamp in the
  // response holds '5678' about once in a thousand runs; an 8-digit run matches by chance about once in a billion.
  const digits = text.replace(/[\s.\-_/]/g, '');
  assert.equal(digits.includes('00005678'), false);
  assert.equal(digits.includes('56789012'), false);
  assert.equal(text.includes(PINCODE), false);
  assert.equal(text.includes(PHONE), false);
  assert.equal(text.includes(EMAIL), false);
  assert.equal(text.includes(NOTE), false);
};

test('#536: the leak check ignores a chance 5678 but still catches the policy number in any spacing', () => {
  noLeaks('id 1b2c5678-aaaa-4bbb-8ccc-0123456789ab at 2026-12-07T05:56:78Z; Policy number: XXXXXXXXXXXX9012');
  for (const leak of ['SYNTH-0000-5678-9012', '0000 5678 9012', '5678-9012', '5678 9012', '56789012', '0000.5678', 'ref 0000/5678'])
    assert.throws(() => noLeaks(leak), undefined, leak);
});

test('cover memory: owner gets markdown with 14 sections and JSON in the contract shape, both no-store, nothing sensitive leaks', opts, async t => {
  const s = await world(t);
  await seedFacts(s);
  for (const [factKey, value] of [['start_date', { iso: '2026-04-01' }], ['end_date', { iso: '2027-03-31' }], ['tpa_name', { text: 'Synthetic TPA Services' }]]) {
    await s.services.memoryFacts.insertFact({
      householdId: s.a.household, holdingId: s.a.holding.id, policyId: s.a.policy, consentGrantId: s.a.coverageGrant,
      provenance: { sourceDocumentId: s.a.document, sourcePageId: s.a.page }, factKey, tier: 'own_pdf', status: 'extracted_unverified', value: { value, alternatives: [] },
    });
  }
  const md = await s.app.call(path(s.a.household), { token: s.a.token });
  assert.equal(md.status, 200, md.text);
  assert.doesNotMatch(md.text, /Period:/);
  assert.match(md.text, /Start date: 2026-04-01 \(read from your policy schedule, not yet confirmed by you\)/);
  assert.match(md.text, /TPA: Synthetic TPA Services \(read from your policy schedule, not yet confirmed by you\)/);
  assert.match(md.text, /Renewal date: 2027-04-01/);
  assert.equal(md.headers.get('content-type'), 'text/markdown; charset=utf-8');
  assert.equal(md.headers.get('cache-control'), 'no-store');
  const headings = [...md.text.matchAll(/^## (.+)$/gm)].map(match => match[1]);
  assert.equal(headings.length, 14);
  assert.deepEqual(headings, HOUSEHOLD_MEMORY_SECTIONS.map(section => section.title));
  assert.match(md.text, /\[Policy A\] .*Sum insured: INR 5,00,000/);
  assert.match(md.text, /Policy number: X{12}9012/);
  assert.match(md.text, /Premium paid: INR 12,345 on 2026-01-15/);
  assert.match(md.text, /Declared condition: hypertension/);
  noLeaks(md.text);

  const asMarkdown = await s.app.call(`${path(s.a.household)}?format=markdown`, { token: s.a.token });
  assert.equal(asMarkdown.text, md.text);
  const json = await s.app.call(`${path(s.a.household)}?format=json`, { token: s.a.token });
  assert.equal(json.status, 200, json.text);
  assert.equal(json.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Object.keys(json.data).sort(), ['generated_at', 'sections', 'version']);
  assert.equal(json.data.version, HOUSEHOLD_MEMORY_VERSION);
  assert.ok(!Number.isNaN(Date.parse(json.data.generated_at)));
  assert.equal(json.data.sections.length, 14);
  for (const section of json.data.sections) assert.deepEqual(Object.keys(section).sort(), ['key', 'lines', 'markdown', 'title']);
  noLeaks(json.text);

  assert.equal((await s.app.call(`${path(s.a.household)}?format=xml`, { token: s.a.token })).data.error.code, 'INVALID_REQUEST');
  assert.equal((await s.app.call(path(s.a.household))).status, 401);
});

test('cover memory: a non-owner member, another household and a made-up id all answer the same 404', opts, async t => {
  const s = await world(t);
  await seedFacts(s);
  await insert(s.handle.pool, 'adult_users', { id: 'adult-a-member' });
  await insert(s.handle.pool, 'household_roles', { id: 'role-a-member', household_id: s.a.household, adult_user_id: 'adult-a-member', role: 'member' });
  const memberToken = (await s.services.auth.issueSession({ adultUserId: 'adult-a-member' })).token;
  const attempts = [
    await s.app.call(path(s.a.household), { token: memberToken }),
    await s.app.call(path(s.a.household), { token: s.b.token }),
    await s.app.call(path('no-such-household'), { token: s.a.token }),
  ];
  for (const attempt of attempts) {
    assert.equal(attempt.status, 404, attempt.text);
    assert.equal(attempt.data.error.code, 'HOLDING_NOT_FOUND');
    assert.equal(attempt.text.includes('Policy A'), false);
  }
  assert.deepEqual(new Set(attempts.map(attempt => attempt.text)).size, 1);
});

test('cover memory: off unless HOLDINGS_ENABLED and MEMORY_ENABLED are exactly true (503 coded)', opts, async t => {
  const s = await world(t, {});
  const noHoldings = await s.app.call(path(s.a.household), { token: s.a.token });
  assert.equal(noHoldings.status, 503);
  assert.equal(noHoldings.data.error.code, 'HOLDINGS_DISABLED');
  const holdingsOnly = await startApp(s.db, { HOLDINGS_ENABLED: 'true' });
  t.after(() => holdingsOnly.stop());
  const noMemory = await holdingsOnly.call(path(s.a.household), { token: s.a.token });
  assert.equal(noMemory.status, 503);
  assert.equal(noMemory.data.error.code, 'MEMORY_DISABLED');
  const garbage = await startApp(s.db, { HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'TRUE' });
  t.after(() => garbage.stop());
  assert.equal((await garbage.call(path(s.a.household), { token: s.a.token })).data.error.code, 'MEMORY_DISABLED');
});

test('cover memory: one withdrawn document grant hides that policy only, the other policy stays whole', opts, async t => {
  const s = await world(t);
  await seedFacts(s);
  const before = await s.app.call(path(s.a.household), { token: s.a.token });
  assert.equal(before.status, 200, before.text);
  assert.equal(before.text.includes(WITHDRAWN_TEXT), false);
  assert.match(before.text, /\[Policy B\] Insurer:/);
  await s.handle.pool.query('UPDATE consent_grants SET revoked_at = $1 WHERE id = $2', [new Date().toISOString(), s.a.secondGrant]);
  const after = await s.app.call(path(s.a.household), { token: s.a.token });
  assert.equal(after.status, 200, after.text);
  assert.match(after.text, new RegExp(`\\[Policy B\\] ${WITHDRAWN_TEXT}`));
  assert.equal(/\[Policy B\] Insurer:/.test(after.text), false);
  // Policy A keeps every line it had.
  const linesOfA = text => text.split('\n').filter(line => line.startsWith('- [Policy A]'));
  assert.deepEqual(linesOfA(after.text), linesOfA(before.text));
  assert.ok(linesOfA(after.text).length > 5);
  noLeaks(after.text);
});

// The insurer path (contacts, cashless count, nearby hospitals by the saved pincode, health-note conditions) with stubbed reference lookups:
// the route tests above have no confirmed insurer, so this is where those branches run.
test('cover memory service: insurer contacts, hospitals near the saved pincode and health-note conditions, no pincode or note leaks', opts, async t => {
  const s = await world(t);
  await seedFacts(s);
  const calls = { nearby: [], contacts: [] };
  const services = createBackendServices(s.db, { env: ON });
  const service = createHouseholdMemoryService({
    database: s.db, holdingRepository: services.holdingPipelineRepository, holdings: services.holdings, repository: new MemoryDocumentRepository(s.db, { columnCrypto: services.columnCrypto }),
    declarations: services.declarations, memoryFacts: services.memoryFacts, premiums: services.premiums, households: services.households,
    policyDigests: { readFor: async () => null },
    insurerContacts: { contactsFor: async insurerId => { calls.contacts.push(insurerId); return [{ id: 'k1', kind: 'phone', value: '1800-111-2222', purpose: 'claims', documents: 3 }]; } },
    networkHospitals: { insurerOf: async holding => (holding.id === s.a.holding.id ? 'ins-one' : null) },
    hospitalRepository: {
      countByInsurer: async () => 4200,
      byPincode: async ({ pincode, insurerId }) => { calls.nearby.push({ pincode, insurerId }); return Array.from({ length: 7 }, (_, index) => ({ id: `h${index}`, name: `Sample Hospital ${index}`, city: 'Pune', cashless: true })); },
    },
    personRecordRepository: { list: async () => ({ records: [{ type: 'health_context', memberId: s.a.member, data: { conditions: [{ condition: 'diabetes', note: NOTE }] } }, { type: 'member_note', memberId: s.a.member, data: { text: NOTE } }], withheld: [] }) },
    userDataRepository: services.userDataRepository, env: ON, clock: () => new Date('2026-11-26T10:00:00Z'),
  });
  const memory = await service.build({ householdId: s.a.household, adultId: s.a.adult });
  assert.deepEqual(calls.nearby, [{ pincode: PINCODE, insurerId: 'ins-one' }]);
  assert.deepEqual(calls.contacts, ['ins-one']);
  assert.match(memory.markdown, /Cashless network hospitals: 4200\. Near you: Sample Hospital 0 \(Pune\); .*Sample Hospital 4 \(Pune\)/);
  assert.equal(memory.markdown.includes('Sample Hospital 5'), false);
  assert.match(memory.markdown, /1800-111-2222/);
  assert.match(memory.markdown, /diabetes \(.*\) is in your health notes but not in Policy A's declared conditions/);
  noLeaks(memory.markdown);
  noLeaks(JSON.stringify(memory.sections));
  await assert.rejects(service.build({ householdId: s.a.household, adultId: s.b.adult }), error => error.statusCode === 404 && error.code === 'HOLDING_NOT_FOUND');
});

// ---- Memory sync (spec G1, G2, ages; steps B1 and B2) ----
// A service over the real repositories with only the digest reader replaced, so each case controls what the digest reader answers.
function serviceWith(s, policyDigests) {
  const services = createBackendServices(s.db, { env: ON });
  return createHouseholdMemoryService({
    database: s.db, holdingRepository: services.holdingPipelineRepository, holdings: services.holdings, repository: new MemoryDocumentRepository(s.db, { columnCrypto: services.columnCrypto }),
    declarations: services.declarations, memoryFacts: services.memoryFacts, premiums: services.premiums, households: services.households, policyDigests,
    insurerContacts: { contactsFor: async () => [] }, networkHospitals: { insurerOf: async () => null },
    hospitalRepository: { countByInsurer: async () => 0, byPincode: async () => [] },
    personRecordRepository: { list: async () => ({ records: [], withheld: [] }) },
    userDataRepository: services.userDataRepository, env: ON, clock: () => new Date('2026-11-26T10:00:00Z'),
  });
}
const SYNC_VERSION = 'ver_ms_1';
const lineOfDigest = (w, over) => ({ id: 'dl_00000000000000f1', section: 'exclusions', sub: 'other', topic: 'specific_exclusion', source: 'own_pdf', sourceRef: 'op:abc:0', documentId: w.document, versionId: null, page: 14,
  quote: 'Dental treatment is not covered under this policy.', statement: 'Dental treatment is not covered.', status: 'extracted_unverified', ...over });

test('cover memory sync: a stored age band reaches the file as "age band 31-45"', opts, async t => {
  const s = await world(t);
  await seedFacts(s);
  await s.handle.pool.query("UPDATE household_members SET age_band = '31-45' WHERE id = $1", [s.a.member]);
  const md = await s.app.call(path(s.a.household), { token: s.a.token });
  assert.equal(md.status, 200, md.text);
  assert.match(md.text, /age band 31-45/);
  assert.doesNotMatch(md.text, /age not stated.*\^member:member-a/);
  const none = await world(t);
  assert.doesNotMatch((await none.app.call(path(none.a.household), { token: none.a.token })).text, /age band/, 'no stored band, none shown');
});

test('cover memory sync: a readForMemory fake with a stale_reference holding shows the reason, the version and the digest day', opts, async t => {
  const s = await world(t);
  await seedFacts(s);
  let asked = null;
  const service = serviceWith(s, {
    readFor: async () => { throw new Error('readFor must not be used when readForMemory exists'); },
    readForMemory: async args => {
      asked = args;
      return {
        lines: [{ ...lineOfDigest(s.a), holdingId: s.a.holding.id }],
        byHolding: {
          [s.a.holding.id]: { state: 'served', fssVersionId: SYNC_VERSION, builtAt: new Date('2026-11-20T08:00:00Z') },
          [s.a.secondHolding.id]: { state: 'stale_reference', fssVersionId: 'ver_ms_2', builtAt: null },
        },
      };
    },
  });
  const memory = await service.build({ householdId: s.a.household, adultId: s.a.adult });
  assert.equal(asked.householdId, s.a.household);
  assert.equal(asked.adultId, s.a.adult);
  assert.deepEqual([...asked.holdingIds].sort(), [s.a.holding.id, s.a.secondHolding.id].sort());
  const sources = memory.sections.find(section => section.key === 'sources').markdown;
  assert.ok(sources.includes("[Policy B] Insurer wording summary: hidden, the insurer's published wording has a newer version than the one summarised."), sources);
  assert.match(sources, /\[Policy A\] .*Insurer reference version: ver_ms_1\. Digest built: 2026-11-20\./);
  assert.match(sources, /\[Policy B\] .*Insurer reference version: ver_ms_2\. Digest built: not stated\./);
  assert.doesNotMatch(sources, /\[Policy A\] Insurer wording summary/);
  // The service passes topic, source and quote on, so the own-document digest line keeps its own label.
  assert.match(memory.markdown, /Dental treatment is not covered\. \(read from your policy schedule, not yet confirmed by you\) \[own_pdf, p\.14\] \^digest:dl_00000000000000f1/);
});

test('cover memory sync: a digest reader with readFor only (no readForMemory) still builds, with no provenance', opts, async t => {
  const s = await world(t);
  await seedFacts(s);
  const service = serviceWith(s, { readFor: async () => ({ lines: [{ ...lineOfDigest(s.a), holdingId: s.a.holding.id }] }) });
  const memory = await service.build({ householdId: s.a.household, adultId: s.a.adult });
  assert.equal([...memory.markdown.matchAll(/^## (.+)$/gm)].length, 14);
  assert.match(memory.markdown, /\^digest:dl_00000000000000f1/);
  const sources = memory.sections.find(section => section.key === 'sources').markdown;
  assert.match(sources, /Insurer reference version: not stated\. Digest built: not stated\./);
  assert.doesNotMatch(sources, /Insurer wording summary/);
});

test('cover memory sync: a real served digest gives the linked version and "Digest built: YYYY-MM-DD"; an unlinked policy gives its reason', opts, async t => {
  const s = await world(t);
  await seedFacts(s);
  const { handle, services, a } = s;
  // No policy_profiles row: the link alone carries the version, and a fake sealed name would fail to open in the memory build.
  await services.fssHandoffs.link({ householdId: a.household, holdingId: a.holding.id, productId: 'prod_ms', versionId: SYNC_VERSION, matchedBy: 'uin', confidence: 'high' });
  const rows = [lineOfDigest(a)];
  await new PolicyDigestRepository(s.db).upsertDigest({
    householdId: a.household, holdingId: a.holding.id, status: 'ready', digestMd: '# Policy digest\n', lineIndex: rows, sourceFingerprint: hex('a'), fssVersionId: SYNC_VERSION, packSignature: hex('b'),
    ownDocumentIds: [a.document], ownConsentGrantIds: [a.consent], modelConsentGrantId: a.coverageGrant, promptVersion: 'policy-digest-v1', modelId: 'model-x',
    sectionsBuilt: ['exclusions'], lineIds: rows.map(row => row.id), buildStats: { calls: 1 }, now: '2026-11-24T10:00:00.000Z',
  });
  const md = await s.app.call(path(a.household), { token: a.token });
  assert.equal(md.status, 200, md.text);
  assert.match(md.text, /Digest built: \d{4}-\d{2}-\d{2}\./);
  assert.match(md.text, new RegExp(`\\[Policy A\\] .*Insurer reference version: ${SYNC_VERSION}\\. Digest built: 2026-11-24\\.`));
  assert.match(md.text, /\[own_pdf, p\.14\] \^digest:dl_00000000000000f1/);
  assert.ok(md.text.includes("[Policy B] Insurer wording summary: not available, this policy is not linked to the insurer's published wording."), md.text);
  noLeaks(md.text);
});

// F5: no embed call, and no consent lookup, when the gateway has no ready embed provider route. Stubs only; no database.
function embedStubs({ candidates, revoked = false }) {
  const calls = { gateway: 0, resolve: 0, require: 0 };
  const gateway = {
    enabled: true,
    ...(candidates === undefined ? {} : { candidates: () => candidates }),
    call: async () => { calls.gateway += 1; return { output: { status: 'ok', vectors: [[0.1, 0.2]] }, metadata: { inputTokens: 3, model: 'stub-embed' } }; },
  };
  const providerConsent = {
    resolve: async () => { calls.resolve += 1; return 'grant-1'; },
    require: async () => { calls.require += 1; if (revoked) { const error = new Error('revoked'); error.code = 'CONSENT_REQUIRED'; throw error; } },
  };
  const service = createMemoryService({
    holdingRepository: {}, chunks: {}, database: {}, gateway, providerConsent, loadKnownIdentifiers: async () => [],
    env: { MEMORY_ENABLED: 'true' },
  });
  return { service, calls };
}

test('embedQuery with no embed candidates returns null and makes no gateway or consent call', async () => {
  for (const candidates of [[]]) {
    const { service, calls } = embedStubs({ candidates });
    assert.equal(await service.embedQuery({ householdId: 'h1', adultId: 'a1', text: 'room rent limit' }), null);
    assert.deepEqual(calls, { gateway: 0, resolve: 0, require: 0 });
  }
});

test('embedQuery with a ready embed route still embeds after the grant and the privacy gate', async () => {
  const { service, calls } = embedStubs({ candidates: [{ provider: 'stub', model: 'stub-embed' }] });
  assert.deepEqual(await service.embedQuery({ householdId: 'h1', adultId: 'a1', text: 'room rent limit' }), [0.1, 0.2]);
  assert.equal(calls.gateway, 1);
  assert.equal(calls.resolve, 1);
  assert.equal(calls.require, 1);
});

test('embedQuery returns null when consent was revoked after the grant was resolved', async () => {
  const { service, calls } = embedStubs({ candidates: [{ provider: 'stub', model: 'stub-embed' }], revoked: true });
  assert.equal(await service.embedQuery({ householdId: 'h1', adultId: 'a1', text: 'room rent limit' }), null);
  assert.equal(calls.gateway, 0);
});

test('embedHolding with no embed candidates skips with embeddings_unavailable and no gateway call', async () => {
  const { service, calls } = embedStubs({ candidates: [] });
  const result = await service.embedHolding({ householdId: 'h1', holdingId: 'hold-1' });
  assert.equal(result.skipped, 'embeddings_unavailable');
  assert.equal(calls.gateway, 0);
  assert.equal(calls.resolve, 0);
});

test('embedQuery with a gateway that has no candidates function keeps today\'s embed path', async () => {
  const { service, calls } = embedStubs({ candidates: undefined });
  assert.deepEqual(await service.embedQuery({ householdId: 'h1', adultId: 'a1', text: 'room rent limit' }), [0.1, 0.2]);
  assert.equal(calls.gateway, 1);
});
