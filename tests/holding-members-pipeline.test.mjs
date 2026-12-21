import test from 'node:test';
import assert from 'node:assert/strict';
import { postgresTestOptions } from './support/pg.mjs';
import { startApp, scenario, fixture } from './support/read-back-harness.mjs';
import { LAYOUTS } from '../scripts/fixtures/synthetic-family-schedules.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { capReadMembers, createHoldingMembersService } from '../src/backend/services/holding-members-service.js';
import { HoldingMemberRepository } from '../src/backend/repositories/holding-member-repository.js';

// Holding members pipeline (chat-quality plan T1.3): after a policy is read, its insured members and listed conditions land in the sealed
// holding_members store under current exact consent only. Real application, real stored OCR pages from a local Sarvam stub, real PostgreSQL;
// no provider or model call is possible. Synthetic names only (scripts/fixtures/synthetic-family-schedules.mjs). Needs TEST_DATABASE_URL.

const opts = postgresTestOptions();
const ON = { POLICY_FACTS_ENABLED: 'true', HOLDINGS_ENABLED: 'true' };
const layout = id => LAYOUTS.find(item => item.id === id);
const blocksOfPages = pages => pages.map(page => page.blocks);
const NAMES = ['Ravi Verma', 'Asha Verma', 'Kabir Verma', 'Sunita Verma'];
const row = cells => `<tr>${cells.map(cell => `<td>${cell}</td>`).join('')}</tr>`;
const table = rows => `<table>${rows.map(row).join('')}</table>`;

// The read-only face of the OCR repository: any other method (a new job, a provider call) is undefined and throws when called.
const readOnlyOcr = (ocr, over = {}) => ({
  getLatestJobForDocument: id => ocr.getLatestJobForDocument(id),
  getJobsHoldingPages: id => ocr.getJobsHoldingPages(id),
  getReadyDocument: (...args) => ocr.getReadyDocument(...args),
  getDocumentBlockPages: args => ocr.getDocumentBlockPages(args),
  ...over,
});

async function world(t, { id = 'L1', pages = null, name = 'Fill', env = ON } = {}) {
  fixture.pages = pages ?? blocksOfPages(layout(id).pages);
  const app = await startApp(t, { env });
  const s = await scenario(app, { name });
  const events = [];
  const services = createBackendServices(app.database, { env: { ...app.env, ...env }, onWarn: event => events.push(event) });
  const store = new HoldingMemberRepository(app.database, { households: services.households, columnCrypto: services.columnCrypto });
  return { app, s, services, store, events, ...await holdingOf(app, s, services, store, events) };
}

async function holdingOf(app, s, services, store, events) {
  const listed = (await app.call(`/api/v1/households/${s.householdId}/holdings`, { token: s.token })).data.holdings;
  const holdingId = listed.find(item => item.documentId === s.documentId).id;
  const memberService = (over = {}) => createHoldingMembersService({
    holdingRepository: services.holdingPipelineRepository, memberRepository: store, ocr: readOnlyOcr(services.ocr, over), onEvent: event => events.push(event),
  });
  const refresh = (over = {}) => memberService(over).refresh({ householdId: s.householdId, holdingId });
  const count = async (where = 'holding_id = ?', params = [holdingId]) => Number((await app.database.one(`SELECT count(*) AS n FROM holding_members WHERE ${where}`, params)).n);
  const list = async () => (await store.list({ householdId: s.householdId, adultId: s.adultId, holdingId })).members;
  return { holdingId, refresh, count, list, memberService };
}

test('L1 pages (members split over pages 1-2) write 4 sealed rows under the reading grant and open as printed', opts, async t => {
  const w = await world(t);
  const result = await w.refresh();
  assert.equal(result.written, 4);
  const stored = await w.app.database.many('SELECT * FROM holding_members WHERE holding_id = ? ORDER BY row_key', [w.holdingId]);
  assert.equal(stored.length, 4);
  for (const item of stored) {
    assert.equal(item.source, 'document');
    assert.equal(item.state, 'read');
    assert.equal(item.consent_grant_id, w.s.readingGrantId);
    assert.ok(Number.isInteger(item.page));
    for (const name of NAMES) assert.equal(String(item.printed_name_enc).includes(name.split(' ')[0]), false, 'the name is sealed at rest');
  }
  const members = await w.list();
  assert.deepEqual(members.map(member => member.printedName).sort(), [...NAMES].sort());
  assert.deepEqual(members.map(member => member.relationPrinted).sort(), ['mother', 'self', 'son', 'spouse']);
  assert.deepEqual(members.find(member => member.relationPrinted === 'mother').listedConditions.ids, ['diabetes']);
  assert.deepEqual(w.events.at(-1), { type: 'holding_members.refreshed', count: 4, removed: 0, skipped: 0 });
});

test('L10 scanned page (page 1 is an image) goes through the same stored-pages reader and writes its members', opts, async t => {
  // The stub answers the OCR job like a real scan: page 1 is one image block, the member table is on page 2.
  const w = await world(t, { pages: [[{ tag: 'image', text: 'Synthetic model description of a scanned cover' }], ...blocksOfPages(layout('L10').pages).slice(1)] });
  const result = await w.refresh();
  assert.equal(result.written, 2);
  assert.deepEqual((await w.list()).map(member => [member.printedName, member.relationPrinted, member.page]).sort(), [['Arjun Iyer', 'spouse', 2], ['Meera Iyer', 'self', 2]]);
});

test('grant revoked before refresh: the revocation erases the stored rows and a refresh writes nothing', opts, async t => {
  const w = await world(t);
  assert.equal((await w.refresh()).written, 4);
  assert.equal(await w.count(), 4);
  const revoked = await w.app.call(`/api/v1/consents/${w.s.readingGrantId}/revoke`, { method: 'POST', token: w.s.token, body: { reason: 'test' } });
  assert.equal(revoked.status, 200, JSON.stringify(revoked.data));
  assert.equal(await w.count(), 0, 'revocation erased the rows of that grant');
  const again = await w.refresh();
  assert.equal(again.written, 0);
  assert.equal(await w.count(), 0);
});

test('grant revoked between the page read and the commit: nothing is committed (consent re-checked inside the commit)', opts, async t => {
  const w = await world(t);
  const result = await w.refresh({
    async getDocumentBlockPages(args) {
      const pages = await w.services.ocr.getDocumentBlockPages(args);
      await w.app.database.run('UPDATE consent_grants SET revoked_at = ? WHERE id = ?', [new Date().toISOString(), w.s.readingGrantId]);
      return pages;
    },
  });
  assert.equal(result.written, 0);
  assert.equal(result.skipped, 1);
  assert.equal(await w.count(), 0);
});

for (const [label, spoil] of [
  ['an OCR job that did not succeed', (w) => w.app.database.run(`UPDATE ocr_jobs SET status = 'failed' WHERE document_upload_id = ?`, [w.s.documentId])],
  ['a reading job requested by another adult', async w => {
    const job = await w.services.ocr.getLatestJobForDocument(w.s.documentId);
    await w.app.database.run('UPDATE ocr_jobs SET authorization_json = ? WHERE id = ?', [JSON.stringify({ ...job.authorization, requestedByAdultId: 'adult-someone-else' }), job.id]);
  }],
  ['a grant for another recipient', (w) => w.app.database.run(`UPDATE consent_scopes SET recipient = 'other-provider' WHERE consent_grant_id = ?`, [w.s.readingGrantId])],
]) {
  test(`${label} writes nothing`, opts, async t => {
    const w = await world(t);
    await spoil(w);
    const result = await w.refresh();
    assert.equal(result.written, 0);
    assert.equal(await w.count(), 0);
  });
}

test('idempotent: refreshing twice keeps the same row ids, keys and revisions, with no duplicate', opts, async t => {
  const w = await world(t);
  await w.refresh();
  const first = await w.app.database.many('SELECT id, row_key, revision FROM holding_members WHERE holding_id = ? ORDER BY row_key', [w.holdingId]);
  await w.refresh();
  await w.refresh();
  const second = await w.app.database.many('SELECT id, row_key, revision FROM holding_members WHERE holding_id = ? ORDER BY row_key', [w.holdingId]);
  assert.deepEqual(second, first);
  const totals = await w.app.database.one('SELECT count(*) AS n, count(DISTINCT row_key) AS k FROM holding_members WHERE holding_id = ?', [w.holdingId]);
  assert.equal(Number(totals.n), 4);
  assert.equal(Number(totals.k), 4);
});

test('confirmed and not_on_policy rows survive a re-read that omits them; a read row missing from the new read is deleted', opts, async t => {
  const w = await world(t);
  await w.refresh();
  const members = await w.list();
  const byName = name => members.find(member => member.printedName === name);
  const ownerMember = (await w.app.database.one('SELECT id FROM household_members WHERE household_id = ? LIMIT 1', [w.s.householdId])).id;
  await w.store.confirm({ householdId: w.s.householdId, adultId: w.s.adultId, holdingId: w.holdingId, rowId: byName('Asha Verma').id, memberId: ownerMember, relationToOwner: 'spouse', state: 'confirmed' });
  await w.store.confirm({ householdId: w.s.householdId, adultId: w.s.adultId, holdingId: w.holdingId, rowId: byName('Kabir Verma').id, state: 'not_on_policy' });
  // The new reading prints only Ravi (same position as before): Asha and Kabir are the owner's decisions, Sunita was only read.
  const onlyRavi = [
    { page: 1, blocks: [
      { index: 0, tag: 'headline', text: 'Synthetic schedule' },
      { index: 1, tag: 'paragraph', text: 'Policy number: SYN-100001' },
      { index: 2, tag: 'table', text: table([['Sr No', 'Insured Name', 'Relationship', 'Age', 'Pre-existing Condition'], ['1', 'Ravi Verma', 'Self', '42', 'None']]) },
    ] },
    { page: 2, blocks: [{ index: 0, tag: 'paragraph', text: 'Sum insured: Rs. 5,00,000 floater' }] },
  ];
  const result = await w.refresh({ getDocumentBlockPages: async () => ({ complete: true, pages: onlyRavi }) });
  assert.equal(result.removed, 1);
  const after = await w.app.database.many('SELECT state FROM holding_members WHERE holding_id = ? ORDER BY state', [w.holdingId]);
  assert.deepEqual(after.map(item => item.state), ['confirmed', 'not_on_policy', 'read']);
  const names = (await w.list()).map(member => member.printedName).sort();
  assert.deepEqual(names, ['Asha Verma', 'Kabir Verma', 'Ravi Verma']);
});

test('household B never writes rows into household A, and a foreign holding id writes nothing', opts, async t => {
  const a = await world(t, { name: 'Alpha' });
  const other = await scenario(a.app, { name: 'Bravo' });
  const bHolding = await holdingOf(a.app, other, a.services, a.store, a.events);
  assert.equal((await bHolding.refresh()).written, 4);
  assert.equal(await a.count(), 0, 'household A holds no rows');
  assert.equal(await bHolding.count(), 4);
  const foreign = await a.app.database.many('SELECT household_id FROM holding_members');
  assert.ok(foreign.every(item => item.household_id === other.householdId));
  // Household B naming household A's holding is the same as a missing holding, and the repository refuses the write itself.
  const crossed = await a.memberService().refresh({ householdId: other.householdId, holdingId: a.holdingId });
  assert.equal(crossed.written, 0);
  await assert.rejects(a.store.replaceRead({
    householdId: other.householdId, holdingId: a.holdingId, documentId: other.documentId, consentGrantId: other.readingGrantId,
    members: [{ rowKey: 'x', printedName: 'Quillberry Testperson', relationPrinted: 'self', page: 1 }],
  }), error => error.code === 'HOLDING_NOT_FOUND');
  assert.equal(await a.count(), 0);
});

test('no provider, model or OCR call: a read-only OCR face and zero outbound calls are enough for refresh', opts, async t => {
  const w = await world(t);
  const before = [w.app.providerCalls.length, w.app.modelCalls.length, w.app.outbound.length];
  const result = await w.memberService({}).refresh({ householdId: w.s.householdId, holdingId: w.holdingId });
  assert.equal(result.written, 4);
  assert.deepEqual([w.app.providerCalls.length, w.app.modelCalls.length, w.app.outbound.length], before);
  // The OCR face has no way to start a job: an attempt to do so fails loudly instead of reaching a provider.
  const face = readOnlyOcr(w.services.ocr);
  assert.equal(face.start, undefined);
  assert.equal(face.createJob, undefined);
});

test('collate fills the store, and a failing fill never blocks the collate; the log line carries a code only', opts, async t => {
  const w = await world(t);
  const collate = () => w.services.holdings.collate({ householdId: w.s.householdId, holdingId: w.holdingId });
  const sourceVersion = (await w.app.database.one('SELECT source_version FROM document_uploads WHERE id = ?', [w.s.documentId])).source_version;
  await w.services.policyProfiles.confirm({ householdId: w.s.householdId, documentId: w.s.documentId, adultUserId: w.s.adultId, idempotencyKey: 'confirm-key-0001',
    statement: Object.freeze({ uin: 'ACMHLIP25001V012526', insurerName: 'Acme Health Insurance Company Limited', policyName: 'Acme Health Shield Plus', expectedVersion: 0 }) });
  const profile = await w.services.policyProfiles.get({ householdId: w.s.householdId, documentId: w.s.documentId, sourceVersion });
  await w.services.policyHoldings.link({ householdId: w.s.householdId, adultId: w.s.adultId, holdingId: w.holdingId, policyProfileId: profile.id });
  await w.services.policyHoldings.setStatus({ householdId: w.s.householdId, adultId: w.s.adultId, holdingId: w.holdingId, status: 'product_reported' });
  await w.services.holdings.parseOwnPdf({ householdId: w.s.householdId, holdingId: w.holdingId });
  assert.equal(await w.count(), 0, 'nothing before collate');
  await collate();
  assert.equal(await w.count(), 4, 'collate filled the store');

  // Force the fill to fail inside the repository (its table is gone), then collate again: the collate still succeeds.
  w.events.length = 0;
  await w.app.database.run('ALTER TABLE holding_members RENAME TO holding_members_gone');
  const result = await collate();
  assert.ok(result.status, 'collate still resolved a status');
  const failed = w.events.filter(event => event.type === 'holding_members.refresh_failed');
  assert.deepEqual(failed, [{ type: 'holding_members.refresh_failed', code: 'HOLDING_MEMBERS_REFRESH_FAILED' }]);
  const text = JSON.stringify(w.events);
  for (const name of [...NAMES, ...NAMES.map(item => item.split(' ')[0])]) assert.equal(text.includes(name), false, `no name in the event lines: ${name}`);
});

test('H1: collate re-reads members before it queues memorise, so the memorise job sees the holding as read (WS1c)', opts, async t => {
  const w = await world(t);
  const collate = () => w.services.holdings.collate({ householdId: w.s.householdId, holdingId: w.holdingId });
  const sourceVersion = (await w.app.database.one('SELECT source_version FROM document_uploads WHERE id = ?', [w.s.documentId])).source_version;
  await w.services.policyProfiles.confirm({ householdId: w.s.householdId, documentId: w.s.documentId, adultUserId: w.s.adultId, idempotencyKey: 'confirm-key-0001',
    statement: Object.freeze({ uin: 'ACMHLIP25001V012526', insurerName: 'Acme Health Insurance Company Limited', policyName: 'Acme Health Shield Plus', expectedVersion: 0 }) });
  const profile = await w.services.policyProfiles.get({ householdId: w.s.householdId, documentId: w.s.documentId, sourceVersion });
  await w.services.policyHoldings.link({ householdId: w.s.householdId, adultId: w.s.adultId, holdingId: w.holdingId, policyProfileId: profile.id });
  await w.services.policyHoldings.setStatus({ householdId: w.s.householdId, adultId: w.s.adultId, holdingId: w.holdingId, status: 'product_reported' });
  await w.services.holdings.parseOwnPdf({ householdId: w.s.householdId, holdingId: w.holdingId });
  const seen = [];
  const realEnqueue = w.services.jobQueue.enqueue.bind(w.services.jobQueue);
  w.services.jobQueue.enqueue = async job => { if (job.kind === 'holding.memorise') seen.push(await w.count()); return realEnqueue(job); };
  await collate();
  assert.ok(seen.length >= 1, 'collate queued memorise');
  assert.equal(seen[0], 4, 'the printed members were stored before memorise was queued');
});

test('refresh logs no member name or condition on the happy path either', opts, async t => {
  const w = await world(t);
  await w.refresh();
  const text = JSON.stringify(w.events);
  for (const name of [...NAMES, 'Diabetes', 'diabetes']) assert.equal(text.includes(name), false, `no ${name} in the event lines`);
});

// ---- T1.R1 fix round (F3) ----

const pedPages = pedText => [{ page: 1, blocks: [
  { index: 0, tag: 'table', text: table([['Sr No', 'Insured Name', 'Relationship', 'Age', 'Pre-existing Condition'], ['1', 'Ravi Verma', 'Self', '42', pedText]]) },
] }];

test('F3 more than 20 listed conditions, or one over 200 characters, are capped and the refresh does not throw', opts, async t => {
  const w = await world(t);
  const many = Array.from({ length: 25 }, (_, index) => `synthetic condition ${index + 1}`);
  const long = 'x'.repeat(300);
  const result = await w.refresh({ getDocumentBlockPages: async () => ({ complete: true, pages: pedPages([...many, long].join(', ')) }) });
  assert.equal(result.written, 1);
  assert.equal(result.skipped, 0);
  assert.equal(await w.count(), 1);
  const [member] = await w.list();
  assert.equal(member.listedConditions.raw.length, 20, 'items capped to 20');
  assert.ok(member.listedConditions.ids.length <= 20);
  assert.ok([...member.listedConditions.raw, ...member.listedConditions.ids].every(item => item.length > 0 && item.length <= 200));
  const longOnly = await w.refresh({ getDocumentBlockPages: async () => ({ complete: true, pages: pedPages(long) }) });
  assert.equal(longOnly.written, 1);
  assert.equal((await w.list())[0].listedConditions.raw[0].length, 200, 'a long item is truncated, not rejected');
});

test('G3 the refresh caps rows at 50 and a printed name at 200 characters before the store sees them', () => {
  const many = Array.from({ length: 60 }, (_, index) => ({ rowKey: `1:0:${index}`, printedName: `Synthetic Person ${index}`, relation: 'other', listedConditions: [], listedConditionsRaw: [], insuredSince: null, page: 1, blockIndex: 0 }));
  assert.equal(capReadMembers(many).length, 50);
  const [long] = capReadMembers([{ ...many[0], printedName: 'N'.repeat(500) }]);
  assert.equal(long.printedName.length, 200);
  assert.equal(capReadMembers([]).length, 0);
});

test('G3 INVALID_REQUEST is no longer a silent skip: a refused document emits holding_members.document_rejected with a code only and the loop carries on', async () => {
  const written = [];
  const memberRepository = {
    async replaceRead({ documentId, members }) {
      if (documentId === 'doc-bad') throw Object.assign(new Error('printed text echoed here'), { code: 'INVALID_REQUEST' });
      if (documentId === 'doc-broken') throw Object.assign(new Error('database down'), { code: 'SOMETHING_ELSE' });
      written.push([documentId, members.length]);
      return { rows: members.map(member => ({ rowKey: member.rowKey })), removed: 0 };
    },
  };
  const holdingRepository = {
    getHolding: async () => ({ documentId: 'doc-bad' }),
    linkedDocuments: async () => [{ documentId: 'doc-good' }],
    readableDocuments: async ({ documentIds }) => new Set(documentIds),
  };
  const ocr = {
    getLatestJobForDocument: async () => ({ status: 'succeeded' }),
    getJobsHoldingPages: async () => [{ provider: 'sarvam', authorization: { consentGrantId: 'grant-1', requestedByAdultId: 'adult-1' } }],
    getReadyDocument: async () => ({}),
    getDocumentBlockPages: async () => ({ complete: true, pages: pedPages('None') }),
  };
  const events = [];
  const service = createHoldingMembersService({ holdingRepository, memberRepository, ocr, onEvent: event => events.push(event) });
  const result = await service.refresh({ householdId: 'h-1', holdingId: 'hold-1' });
  assert.deepEqual(result, { status: 'refreshed', documents: 1, written: 1, removed: 0, skipped: 1 });
  assert.deepEqual(events.filter(event => event.type === 'holding_members.document_rejected'), [{ type: 'holding_members.document_rejected', code: 'INVALID_REQUEST' }]);
  assert.equal(JSON.stringify(events).includes('printed text'), false);
  // Any other store failure is still a failure of the refresh, not a skip.
  holdingRepository.getHolding = async () => ({ documentId: 'doc-broken' });
  await assert.rejects(service.refresh({ householdId: 'h-1', holdingId: 'hold-1' }), error => error.code === 'SOMETHING_ELSE');
});

test('F3 a document whose members the store refuses is counted as skipped and the loop carries on with the next document', async () => {
  const written = [];
  const memberRepository = {
    async replaceRead({ documentId, members }) {
      if (documentId === 'doc-bad') throw Object.assign(new Error('printed text echoed here'), { code: 'INVALID_REQUEST' });
      written.push([documentId, members.length]);
      return { rows: members.map(member => ({ rowKey: member.rowKey })), removed: 0 };
    },
  };
  const holdingRepository = {
    getHolding: async () => ({ documentId: 'doc-bad' }),
    linkedDocuments: async () => [{ documentId: 'doc-good' }],
    readableDocuments: async ({ documentIds }) => new Set(documentIds),
  };
  const ocr = {
    getLatestJobForDocument: async () => ({ status: 'succeeded' }),
    getJobsHoldingPages: async () => [{ provider: 'sarvam', authorization: { consentGrantId: 'grant-1', requestedByAdultId: 'adult-1' } }],
    getReadyDocument: async () => ({}),
    getDocumentBlockPages: async () => ({ complete: true, pages: pedPages('None') }),
  };
  const events = [];
  const result = await createHoldingMembersService({ holdingRepository, memberRepository, ocr, onEvent: event => events.push(event) }).refresh({ householdId: 'h-1', holdingId: 'hold-1' });
  assert.deepEqual(result, { status: 'refreshed', documents: 1, written: 1, removed: 0, skipped: 1 });
  assert.deepEqual(written, [['doc-good', 1]]);
  assert.equal(JSON.stringify(events).includes('printed text'), false, 'no error message in the event');
});

// ---- RM2.3 (#453) age band ----

test('P1 L1 pages store the printed age bands, a second refresh changes nothing, and no event carries a band or a date', opts, async t => {
  const w = await world(t);
  await w.refresh();
  const bands = members => Object.fromEntries(members.map(member => [member.printedName, member.ageBand]));
  const first = await w.list();
  assert.deepEqual(bands(first), { 'Ravi Verma': '31-45', 'Asha Verma': '31-45', 'Kabir Verma': '6-12', 'Sunita Verma': '61+' });
  await w.refresh();
  const second = await w.list();
  assert.deepEqual(second.map(member => [member.id, member.revision]), first.map(member => [member.id, member.revision]));
  const payloads = JSON.stringify(w.events.filter(event => String(event?.type ?? '').startsWith('holding_members')));
  for (const band of ['31-45', '6-12', '61+']) assert.equal(payloads.includes(band), false, band);
  assert.doesNotMatch(payloads, /\d{4}-\d{2}-\d{2}|\d{2}\/\d{2}\/\d{4}/);
});

test('P2 a printed date of birth becomes a band against the injected service clock and is never stored', opts, async t => {
  const w = await world(t, { pages: [[{ tag: 'table', text: table([['Insured Name', 'Relationship', 'Date of Birth'], ['Ravi Verma', 'Self', '02/12/1985'], ['Kabir Verma', 'Son', '02/12/2013']]) }], [{ tag: 'paragraph', text: 'Synthetic' }]] });
  let CLOCK = new Date('2026-12-01T00:00:00Z');
  const service = createHoldingMembersService({
    holdingRepository: w.services.holdingPipelineRepository, memberRepository: w.store, ocr: readOnlyOcr(w.services.ocr), onEvent: event => w.events.push(event), clock: () => CLOCK,
  });
  const refresh = () => service.refresh({ householdId: w.s.householdId, holdingId: w.holdingId });
  const byName = members => Object.fromEntries(members.map(member => [member.printedName, member]));
  await refresh();
  const first = byName(await w.list());
  assert.equal(first['Ravi Verma'].ageBand, '31-45');
  assert.equal(first['Kabir Verma'].ageBand, '6-12');
  CLOCK = new Date('2026-12-02T00:00:00Z');
  await refresh();
  const second = byName(await w.list());
  assert.equal(second['Kabir Verma'].ageBand, '13-17');
  assert.equal(second['Kabir Verma'].revision, first['Kabir Verma'].revision + 1);
  assert.equal(second['Ravi Verma'].ageBand, '31-45');
  assert.equal(second['Ravi Verma'].revision, first['Ravi Verma'].revision);
  const raw = JSON.stringify(await w.app.database.many('SELECT * FROM holding_members WHERE holding_id = ?', [w.holdingId]));
  for (const text of ['02/12/1985', '1985-12-02', '02/12/2013', '2013-12-02']) assert.equal(raw.includes(text), false, text);
});
