import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, later, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { ProductTermRepository } from '../src/backend/repositories/product-term-repository.js';
import { ProviderCallRepository } from '../src/backend/repositories/provider-call-repository.js';
import {
  PRODUCT_READ_LIMITS, PRODUCT_TERMS_READ_JOB_KIND, productTermsDailyBudgetUsd, productTermsReadDedupeKey, productTermsReadMarkerKey,
} from '../src/backend/services/product-terms-read-service.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { buildJobHandlers } from '../src/server/worker.js';
import { serviceEventLevel } from '../src/shared/logging/logger.js';
import { ReferenceDataError, createModelRouter } from '../src/integrations/index.js';
import { parsePack } from '../src/integrations/insurance-data/schemas.js';
import { TERM_CATALOGUE_VERSION } from '../src/contracts/policy-terms.js';
import { PRODUCT_TERMS_READ_A_TASK, PRODUCT_TERMS_READ_B_TASK } from '../src/features/ai-analysis/gateway-contract.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { PRODUCT_READ_PIPELINE } from '../src/backend/services/product-terms-read-service.js';
import { agree } from '../src/features/policy-record/product-read/agree.js';
import { checkRow } from '../src/features/policy-record/product-read/anchor-check.js';
import { chunksFor, fragmentPages, readModelTerms, stripInstructionLines } from '../src/features/policy-record/product-read/model-form.js';
import { readRuleTerms } from '../src/features/policy-record/product-read/rule-reader.js';
import { gateText, sealModelInput } from '../src/features/ai-analysis/privacy-evidence-gate.js';

// Product terms read job (TPR S1, W3 B3): the pull hook queues one job per document, the run reads the pack fresh, quarantines instruction lines, runs the rule
// reader and the two model readers behind the chat gateway, agrees them and writes per read group through ProductTermRepository. Everything here is a local
// stub: the pipeline (the pure readers, a later step), the gateway, the pack client. There is no provider, key or network. Synthetic data only. Needs PostgreSQL.

const opts = postgresTestOptions();
const VERSION = 'ver_ptr_1';
const SHA = 'd'.repeat(64);
const SHA_2 = 'c'.repeat(64);
const SHA_PAGE = 'e'.repeat(64);
const TERM_QUOTE = 'Pre-existing diseases are covered after 36 months of continuous coverage with us.';
const PAGE_TEXT = `Waiting period: 30 days from the policy start date for any illness except accident.\n${TERM_QUOTE}`;
const MONTHS_36 = { kind: 'months', n: 36, unit: 'months', per: null };
const ENV = {
  HOLDINGS_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', FSS_HANDOFF_ENABLED: 'true', FSS_NOTICE_SECRET: 'synthetic-notice-secret-0123456789',
  REFERENCE_DATA_BASE_URL: 'https://fss.example.invalid', REFERENCE_DATA_API_KEY: 'stub-key-not-real', REFERENCE_DATA_TIMEOUT_MS: '150',
  PRODUCT_TERMS_READ_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true',
};
const sha256Hex = text => createHash('sha256').update(text).digest('hex');

// The pack as the client returns it (parsed): documents carry sourcePages with text.
const packFor = (documents = [{ sha: SHA, text: PAGE_TEXT }], versionId = VERSION) => ({
  packVersion: 'f'.repeat(64), product: { productId: 'prod_ptr' }, version: { versionId, wordingVersion: 'W1' }, facts: [],
  documents: documents.map(({ sha, text }, index) => ({ documentId: `doc_ptr_${index}`, sha256: sha, sourcePages: [{ pageNumber: 1, text, pageSha256: SHA_PAGE }] })),
});

// One W2-valid row of the catalogue for the PED waiting term, as the check step of the readers would build it.
const rowFor = ({ reader, fssVersionId, documentSha }) => ({
  fss_version_id: fssVersionId, document_sha256: documentSha, term_key: 'wait.ped', status: 'covered_after_wait', trust: 'extracted_unverified', reader, agree_count: 1,
  guard_flags: [], value_json: MONTHS_36, headline: false, conditions: [], exceptions: [], scope_note: null, page_number: 1, page_sha256: SHA_PAGE, quote: TERM_QUOTE,
  quote2: null, char_start: PAGE_TEXT.indexOf(TERM_QUOTE), char_end: PAGE_TEXT.indexOf(TERM_QUOTE) + TERM_QUOTE.length, catalogue_version: TERM_CATALOGUE_VERSION,
});

// The stub pipeline: the port B2 will fill. Candidates are plain markers; `check` turns one into a W2 row, or a drop reason for a candidate marked bad.
function stubPipeline({ strippedLines = [], modelReaders = ['model_a', 'model_b'], badRule = false } = {}) {
  const log = { strip: 0, rule: 0, readModel: [], agree: 0 };
  return {
    log,
    strip: text => { log.strip += 1; return { text, stripped: strippedLines.filter(line => text.includes(line)).length }; },
    rule: () => { log.rule += 1; return { candidates: [{ reader: 'rule', termKey: 'wait.ped' }, ...(badRule ? [{ reader: 'rule', termKey: 'wait.ped', bad: true }] : [])], dropped: {} }; },
    fragments: pages => pages.map(page => ({ page: page.pageNumber, text: page.text })),
    plan: (reader, fragments) => (modelReaders.includes(reader) ? [fragments] : []),
    readModel: async ({ reader, fragments, call }) => {
      log.readModel.push(reader);
      const task = reader === 'model_a' ? PRODUCT_TERMS_READ_A_TASK : PRODUCT_TERMS_READ_B_TASK;
      await call(task, { payload: { keys: ['wait.ped'], pages: fragments.map(fragment => ({ ref: `p${fragment.page}`, page: fragment.page, text: fragment.text })) } });
      return { candidates: [{ reader, termKey: 'wait.ped' }], dropped: {}, calls: 1, usage: {}, stopped: null };
    },
    check: (candidate, context) => (candidate.bad ? { reason: 'quote_not_on_page' } : { row: rowFor({ reader: candidate.reader, fssVersionId: context.fssVersionId, documentSha: context.document.sha256 }) }),
    // W2 wants agree_count = rows of the group giving the same answer (all the same here) and one trust per group.
    agree: rows => {
      log.agree += 1;
      const groups = new Map();
      for (const row of rows) groups.set(row.term_key, [...(groups.get(row.term_key) ?? []), row]);
      return { groups: [...groups].map(([termKey, members]) => ({ termKey, rows: members.map(member => ({ ...member, agree_count: members.length })) })), stats: {} };
    },
  };
}

// The stub gateway: records every call, answers like the chat gateway (typed "no consent" as calls 0), and lets a test fail or hook a call.
function stubGateway({ worst = 0.01, withWorst = true } = {}) {
  const gateway = {
    calls: [], enabled: true, failWith: null, onCall: null, pick: () => 'anthropic',
    candidates: () => [{ provider: 'anthropic', model: 'stub-model' }],
    async callRouted({ task, input, householdId, authorize }) {
      const provider = gateway.pick();
      if (!(await authorize(provider))) return { output: { status: 'unknown', terms: [] }, metadata: { calls: 0, unavailableReason: 'consent_required' } };
      if (gateway.failWith) throw Object.assign(new Error('gateway refused'), { code: gateway.failWith });
      gateway.calls.push({ task, householdId, input: JSON.parse(JSON.stringify(input)) });
      if (gateway.onCall) await gateway.onCall({ task, index: gateway.calls.length });
      return { output: { status: 'unknown', terms: [] }, metadata: { calls: 1, costUsd: 0.01, provider, model: 'stub-model' }, authorization: { provider } };
    },
  };
  if (withWorst) gateway.worstReservationUsd = () => worst;
  return gateway;
}

// One household with a read-ready holding linked to VERSION, the pages index cached, a matched handoff, and a chat grant for the stub provider.
async function world(t, { key = 'a', env = {}, gateway = stubGateway(), pipeline = stubPipeline(), pack = packFor(), documents = [SHA], grant = true, handoff = true, link = true, cachePages = true, fresh = null, referenceClient = null, productReadGateway = undefined, recipient = 'anthropic' } = {}) {
  const base = fresh ?? await freshDatabase(t);
  const { db, handle } = base;
  const ids = await seedWorld(handle.pool, key);
  const packState = { pack, error: null, reads: [] };
  const client = referenceClient ?? { read: async (endpoint, params) => { packState.reads.push({ endpoint, ...params }); if (packState.error) throw packState.error; return { data: packState.pack }; } };
  const events = [];
  const services = createBackendServices(db, { env: { ...ENV, ...env }, productReadGateway: productReadGateway === undefined ? gateway : productReadGateway, productReadPipeline: pipeline ?? undefined, referenceClient: client, onWarn: event => events.push(event) });
  const holding = await services.policyHoldings.create({ householdId: ids.household, adultId: ids.adult, documentId: ids.document, kind: 'retail_health', policyId: ids.policy });
  holding.householdId = ids.household;
  ids.grant = `cr-${key}`;
  if (grant) {
    await insert(handle.pool, 'consent_grants', { id: ids.grant, household_id: ids.household, subject_adult_id: ids.adult, purpose: 'coverage_reconstruction' });
    await insert(handle.pool, 'consent_scopes', { id: `scope-${key}`, consent_grant_id: ids.grant, resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient });
  }
  if (link) await services.fssHandoffs.link({ householdId: ids.household, holdingId: holding.id, productId: 'prod_ptr', versionId: VERSION, matchedBy: 'uin', confidence: 'high' });
  if (handoff) {
    await db.run(`INSERT INTO fss_handoffs (id, household_id, holding_id, request_id, state, fss_handoff_id, fss_version_id, created_at, updated_at, decided_at, attempts) VALUES (?, ?, ?, ?, 'matched', ?, ?, ?, ?, ?, 1)`,
      [`fssh-${key}`, ids.household, holding.id, `req-ptr-${key}-0001`, `fss-h-${key}`, VERSION, later, later, later]);
  }
  const putPages = (shas = documents) => {
    const body = { packVersion: 'f'.repeat(64), product: { productId: 'prod_ptr' }, version: { versionId: VERSION }, documents: shas.map(sha => ({ documentId: `doc-${sha.slice(0, 4)}`, sha256: sha, pages: [{ pageNumber: 1, pageSha256: SHA_PAGE }] })), chunks: [] };
    return services.referenceCache.put({ key: packCacheKey('pages', VERSION), body, signature: signatureFor(body) });
  };
  if (cachePages) await putPages();
  const service = services.productTermsRead;
  const jobs = () => db.many('SELECT * FROM job_queue WHERE kind = ? ORDER BY created_at, id', [PRODUCT_TERMS_READ_JOB_KIND]);
  const reads = () => db.many('SELECT reader, term_key, agree_count, trust, superseded_at, read_batch FROM product_term_reads ORDER BY term_key, reader, created_at');
  const current = async () => (await reads()).filter(row => row.superseded_at === null);
  // Claims the next job as a worker and runs the service on it. Resolves { job, result } or { job, error }.
  const runNext = async () => {
    const job = await services.jobQueue.claim({ workerId: 'worker-ptr', kinds: [PRODUCT_TERMS_READ_JOB_KIND] });
    assert.ok(job, 'a product_terms_read job is due');
    try { return { job, result: await service.run({ job }) }; } catch (error) { return { job, error }; } finally {
      // WHY: a running job keeps its dedupe key live; finish it so a later world can queue the same document again.
      await services.jobQueue.complete({ id: job.id, workerId: 'worker-ptr', attempt: job.attempt });
    }
  };
  const markerRow = (sha = SHA) => db.one('SELECT key, body FROM reference_cache WHERE key = ?', [productTermsReadMarkerKey({ versionId: VERSION, documentSha: sha })]);
  const jobFor = (sha = SHA) => ({ id: 'job-direct-1', kind: PRODUCT_TERMS_READ_JOB_KIND, householdId: ids.household, payload: { holdingId: holding.id, versionId: VERSION, documentSha: sha } });
  const revoke = () => handle.pool.query('UPDATE consent_grants SET revoked_at = $1 WHERE id = $2', [later, ids.grant]);
  return { ...base, ids, services, service, holding, gateway, pipeline, packState, events, jobs, reads, current, runNext, markerRow, jobFor, revoke, putPages };
}

const queueAndRun = async w => { await w.service.queueFor({ holding: w.holding }); return w.runNext(); };
const sortedReaders = rows => rows.map(row => row.reader).sort();

test('flag off: queueFor and run answer disabled, enqueue nothing, read nothing, call nothing, log nothing', opts, async t => {
  const w = await world(t, { env: { PRODUCT_TERMS_READ_ENABLED: 'false' } });
  assert.deepEqual(await w.service.queueFor({ holding: w.holding }), { outcome: 'disabled', queued: 0 });
  assert.equal((await w.service.run({ job: w.jobFor() })).outcome, 'disabled');
  assert.equal((await w.jobs()).length, 0);
  assert.equal((await w.reads()).length, 0);
  assert.equal(w.gateway.calls.length, 0);
  assert.equal(w.packState.reads.length, 0);
  assert.equal(w.pipeline.log.rule, 0);
  assert.equal(await w.markerRow(), null);
  assert.deepEqual(w.events, []);
  assert.deepEqual(Object.keys(buildJobHandlers(w.services, { ...ENV, PRODUCT_TERMS_READ_ENABLED: 'false' })).filter(kind => kind === PRODUCT_TERMS_READ_JOB_KIND), []);
});

test('default pipeline is PRODUCT_READ_PIPELINE: with none injected the job runs the real readers instead of failing', opts, async t => {
  assert.ok(Object.isFrozen(PRODUCT_READ_PIPELINE));
  assert.deepEqual(Object.keys(PRODUCT_READ_PIPELINE).sort(), ['agree', 'check', 'fragments', 'plan', 'readModel', 'rule', 'strip']);
  assert.equal(PRODUCT_READ_PIPELINE.strip, stripInstructionLines);
  assert.equal(PRODUCT_READ_PIPELINE.rule, readRuleTerms);
  assert.equal(PRODUCT_READ_PIPELINE.plan, chunksFor);
  assert.equal(PRODUCT_READ_PIPELINE.readModel, readModelTerms);
  assert.equal(PRODUCT_READ_PIPELINE.check, checkRow);
  assert.equal(PRODUCT_READ_PIPELINE.agree, agree);
  assert.deepEqual(PRODUCT_READ_PIPELINE.fragments([{ pageNumber: 1, text: PAGE_TEXT, pageSha256: SHA_PAGE }]), fragmentPages([{ pageNumber: 1, text: PAGE_TEXT }]));
  // Chat model off: the gateway is disabled, so only the real rule reader runs and the job ends as models_unavailable, never a TypeError.
  const w = await world(t, { pipeline: null, env: { CHAT_MODEL_ENABLED: 'false' }, productReadGateway: null });
  await w.service.queueFor({ holding: w.holding });
  const { result, error } = await w.runNext();
  assert.equal(error, undefined);
  assert.equal(result.outcome, 'models_unavailable');
  assert.equal(result.counts.calls, 0);
});

test('pull path: a real pack pull queues one job per document with the hashed dedupe key, ids only', opts, async t => {
  const pack = parsePack({
    pack_version: 'f'.repeat(64), product: { product_id: 'prod_ptr', product_name: 'Synthetic Plan', insurer_id: 'ins_ptr', insurer_name: 'Synthetic Insurer', line_of_business: 'health' },
    version: { version_id: VERSION, wording_version: 'W1', effective_from: '2026-01-01', effective_to: null },
    documents: [{ document_id: 'doc_ptr_0', sha256: SHA, pages: [{ page_number: 1, text: PAGE_TEXT, page_sha256: SHA_PAGE }] }], facts: [], limitations: [],
  });
  const w = await world(t, { pack, cachePages: false, handoff: false, link: false });
  await w.db.run(`INSERT INTO fss_handoffs (id, household_id, holding_id, request_id, state, fss_handoff_id, fss_version_id, created_at, updated_at, decided_at, attempts) VALUES (?, ?, ?, ?, 'matched', ?, ?, ?, ?, ?, 1)`,
    ['fssh-pull', w.ids.household, w.holding.id, 'req-ptr-pull-0001', 'fss-h-pull', VERSION, later, later, later]);
  assert.equal(await w.services.fssHandoff.pull({ householdId: w.ids.household, holdingId: w.holding.id, requestId: 'req-ptr-pull-0001' }), 'pulled');
  const jobs = await w.jobs();
  assert.equal(jobs.length, 1);
  assert.equal(jobs[0].dedupe_key, `ptr.${sha256Hex(`${VERSION}\n${SHA}\n${TERM_CATALOGUE_VERSION}`)}`);
  assert.equal(jobs[0].dedupe_key.length, 68);
  assert.equal(jobs[0].household_id, w.ids.household);
  assert.equal(jobs[0].document_id, null);
  assert.equal(jobs[0].max_attempts, 3);
  const payload = typeof jobs[0].payload_json === 'string' ? JSON.parse(jobs[0].payload_json) : jobs[0].payload_json;
  assert.deepEqual(payload, { documentSha: SHA, holdingId: w.holding.id, versionId: VERSION });
  assert.ok(!JSON.stringify(jobs[0]).includes('Waiting period'), 'no page text in the job row');
  assert.equal(w.events.filter(event => event.type === 'product_terms_read.queued').length, 1);
});

test('the hook never fails the pull: a queue failure is a warning, the pull still answers pulled', opts, async t => {
  const w = await world(t, { cachePages: false, handoff: false, link: false, pack: parsePack({
    pack_version: 'f'.repeat(64), product: { product_id: 'prod_ptr', product_name: 'Synthetic Plan', insurer_id: 'ins_ptr', insurer_name: 'Synthetic Insurer', line_of_business: 'health' },
    version: { version_id: VERSION, wording_version: 'W1', effective_from: '2026-01-01', effective_to: null },
    documents: [{ document_id: 'doc_ptr_0', sha256: SHA, pages: [{ page_number: 1, text: PAGE_TEXT, page_sha256: SHA_PAGE }] }], facts: [], limitations: [],
  }) });
  await w.db.run(`INSERT INTO fss_handoffs (id, household_id, holding_id, request_id, state, fss_handoff_id, fss_version_id, created_at, updated_at, decided_at, attempts) VALUES (?, ?, ?, ?, 'matched', ?, ?, ?, ?, ?, 1)`,
    ['fssh-pull', w.ids.household, w.holding.id, 'req-ptr-pull-0001', 'fss-h-pull', VERSION, later, later, later]);
  const original = w.services.jobQueue.enqueue.bind(w.services.jobQueue);
  t.mock.method(w.services.jobQueue, 'enqueue', async args => {
    if (args.kind === PRODUCT_TERMS_READ_JOB_KIND) throw new Error('queue down');
    return original(args);
  });
  assert.equal(await w.services.fssHandoff.pull({ householdId: w.ids.household, holdingId: w.holding.id, requestId: 'req-ptr-pull-0001' }), 'pulled');
  assert.equal((await w.jobs()).length, 0);
  assert.ok(w.events.some(event => event.type === 'product_terms_read.queue_failed'));
});

test('queueFor: one job per document sha; two documents give two jobs and a repeat gives no extra job', opts, async t => {
  const w = await world(t, { documents: [SHA, SHA_2] });
  assert.deepEqual(await w.service.queueFor({ holding: w.holding }), { outcome: 'queued', queued: 2 });
  assert.deepEqual(await w.service.queueFor({ holding: w.holding }), { outcome: 'queued', queued: 2 }, 'the documents are still queued, not duplicated');
  assert.equal((await w.jobs()).length, 2);
  assert.deepEqual((await w.jobs()).map(job => job.dedupe_key).sort(), [SHA, SHA_2].map(documentSha => productTermsReadDedupeKey({ versionId: VERSION, documentSha })).sort());
});

test('queueFor: two holdings of one version give one job', opts, async t => {
  const first = await world(t, { key: 'a' });
  const second = await world(t, { key: 'b', fresh: first });
  await first.service.queueFor({ holding: first.holding });
  await second.service.queueFor({ holding: second.holding });
  const jobs = await first.jobs();
  assert.equal(jobs.length, 1, 'the second holding joined the live job');
  assert.equal(jobs[0].household_id, first.ids.household, 'the job belongs to the triggering (first) household');
});

test('queueFor: an unlinked holding gives no_link; a link of another household gives no_link; no cached pages gives no_pages; 0 jobs each', opts, async t => {
  const unlinked = await world(t, { key: 'a', link: false, cachePages: false });
  assert.deepEqual(await unlinked.service.queueFor({ holding: unlinked.holding }), { outcome: 'no_link', queued: 0 });
  assert.deepEqual(await unlinked.service.queueFor({ holding: { ...unlinked.holding, householdId: 'household-other' } }), { outcome: 'no_link', queued: 0 });
  const linked = await world(t, { key: 'b', cachePages: false, fresh: unlinked });
  assert.deepEqual(await linked.service.queueFor({ holding: linked.holding }), { outcome: 'no_pages', queued: 0 });
  assert.equal((await linked.jobs()).length, 0);
  assert.equal(unlinked.events.filter(event => event.type === 'product_terms_read.skipped').length, 2);
  assert.equal(linked.events.filter(event => event.type === 'product_terms_read.skipped').length, 1);
});

test('queueFor: a run marker gives already_read and 0 jobs', opts, async t => {
  const w = await world(t);
  const body = { outcome: 'stored', counts: {} };
  await w.services.referenceCache.put({ key: productTermsReadMarkerKey({ versionId: VERSION, documentSha: SHA }), body, signature: signatureFor(body) });
  assert.deepEqual(await w.service.queueFor({ holding: w.holding }), { outcome: 'already_read', queued: 0 });
  assert.equal((await w.jobs()).length, 0);
});

test('run, happy path: three readers agree, rows are written through W2 with no household value, the marker is set, a second run is already_read with 0 calls', opts, async t => {
  const w = await world(t);
  const { job, result } = await queueAndRun(w);
  assert.equal(result.outcome, 'stored');
  assert.deepEqual(result.counts.rows, { rule: 1, model_a: 1, model_b: 1 });
  assert.equal(result.counts.groups, 1);
  assert.equal(result.counts.calls, 2);
  assert.ok(Math.abs(result.counts.costUsd - 0.02) < 1e-9);
  assert.equal(result.counts.writeConflicts, 0);
  const stored = await w.current();
  assert.deepEqual(sortedReaders(stored), ['model_a', 'model_b', 'rule']);
  assert.ok(stored.every(row => row.agree_count === 3 && row.trust === 'extracted_unverified'));
  assert.ok(stored.every(row => row.read_batch === `ptr-${job.id}`.slice(0, 100)));
  const everything = JSON.stringify(await w.db.many('SELECT * FROM product_term_reads'));
  for (const secret of [w.ids.household, w.holding.id, w.ids.adult, w.ids.document]) assert.ok(!everything.includes(secret), 'product_term_reads holds public wording only');
  assert.equal(w.gateway.calls.length, 2);
  assert.deepEqual(w.gateway.calls.map(call => call.task).sort(), [PRODUCT_TERMS_READ_A_TASK, PRODUCT_TERMS_READ_B_TASK].sort());
  const marker = await w.markerRow();
  assert.equal(marker.body.outcome, 'stored');
  assert.equal(marker.body.counts.calls, 2);
  assert.equal(w.packState.reads.length, 1);
  assert.equal(w.packState.reads[0].handoffId, `fss-h-a`);
  assert.equal(w.events.filter(event => event.type === 'product_terms_read.stored').length, 1);

  const again = await w.service.run({ job: w.jobFor() });
  assert.equal(again.outcome, 'already_read');
  assert.equal(w.gateway.calls.length, 2, 'no new model call');
  assert.equal(w.packState.reads.length, 1, 'no new pack read');
  assert.equal((await w.reads()).length, 3);
});

test('run: a current model read without a marker (marker expired) is already_read, the marker is written again, no call is made', opts, async t => {
  const w = await world(t);
  assert.equal((await queueAndRun(w)).result.outcome, 'stored');
  await w.db.run('DELETE FROM reference_cache WHERE key = ?', [productTermsReadMarkerKey({ versionId: VERSION, documentSha: SHA })]);
  const again = await w.service.run({ job: w.jobFor() });
  assert.equal(again.outcome, 'already_read');
  assert.equal(w.gateway.calls.length, 2);
  assert.equal((await w.markerRow()).body.outcome, 'already_read');
});

test('run: the worker handler registered for the kind runs the same job (flag on registers it)', opts, async t => {
  const w = await world(t);
  const handlers = buildJobHandlers(w.services, { ...ENV });
  assert.equal(typeof handlers[PRODUCT_TERMS_READ_JOB_KIND], 'function');
  await w.service.queueFor({ holding: w.holding });
  const job = await w.services.jobQueue.claim({ workerId: 'worker-ptr', kinds: [PRODUCT_TERMS_READ_JOB_KIND] });
  await handlers[PRODUCT_TERMS_READ_JOB_KIND]({ job });
  assert.equal((await w.current()).length, 3);
  await assert.rejects(handlers[PRODUCT_TERMS_READ_JOB_KIND]({ job: { ...job, payload: { holdingId: job.payload.holdingId } } }), { code: 'JOB_PAYLOAD_INVALID', retryable: false });
});

test('run: a badly formed payload value is a permanent JOB_PAYLOAD_INVALID (no database call is made with it)', opts, async t => {
  const w = await world(t);
  for (const documentSha of ['not-a-sha', SHA.toUpperCase(), 7]) {
    await assert.rejects(w.service.run({ job: { ...w.jobFor(), payload: { holdingId: w.holding.id, versionId: VERSION, documentSha } } }), { code: 'JOB_PAYLOAD_INVALID', retryable: false });
  }
  assert.equal(w.packState.reads.length, 0);
});

test('run, instruction line in the pack: quarantined, 0 rows from every reader, the marker keeps the stripped count, no model call', opts, async t => {
  const w = await world(t, { pipeline: stubPipeline({ strippedLines: ['Waiting period'] }) });
  const { result } = await queueAndRun(w);
  assert.equal(result.outcome, 'quarantined');
  assert.ok(result.counts.stripped >= 1);
  assert.equal((await w.reads()).length, 0);
  assert.equal(w.gateway.calls.length, 0);
  assert.equal(w.pipeline.log.rule, 0, 'the rule reader does not run on a quarantined document');
  const marker = await w.markerRow();
  assert.equal(marker.body.outcome, 'quarantined');
  assert.ok(marker.body.counts.stripped >= 1);
  assert.equal(w.events.filter(event => event.type === 'product_terms_read.quarantined').length, 1);
  assert.equal((await w.service.queueFor({ holding: w.holding })).outcome, 'already_read');
});

test('run, gateway off: rule rows only, models_unavailable, no marker; the same for a household with no chat grant', opts, async t => {
  const off = await world(t, { key: 'a' });
  off.gateway.enabled = false;
  const { result } = await queueAndRun(off);
  assert.equal(result.outcome, 'models_unavailable');
  assert.deepEqual(result.counts.rows, { rule: 1, model_a: 0, model_b: 0 });
  assert.deepEqual(sortedReaders(await off.current()), ['rule']);
  assert.equal((await off.current())[0].agree_count, 1);
  assert.equal(off.gateway.calls.length, 0);
  assert.equal(await off.markerRow(), null);

  const noGrant = await world(t, { key: 'b', grant: false, fresh: off });
  const second = await queueAndRun(noGrant);
  assert.equal(second.result.outcome, 'models_unavailable');
  assert.equal(noGrant.gateway.calls.length, 0);
  assert.equal(await noGrant.markerRow(), null, 'a household with no grant leaves no marker either');
});

test('run: a rule-only run, then a models-on run on the same services, stores 3 readers through replaceReads, each model task called once', opts, async t => {
  const w = await world(t);
  w.gateway.enabled = false;
  assert.equal((await queueAndRun(w)).result.outcome, 'models_unavailable');
  assert.deepEqual(sortedReaders(await w.current()), ['rule']);
  const ruleRow = (await w.current())[0];

  w.gateway.enabled = true;
  const { result } = await queueAndRun(w);
  assert.equal(result.outcome, 'stored');
  assert.deepEqual(sortedReaders(await w.current()), ['model_a', 'model_b', 'rule']);
  assert.ok((await w.current()).every(row => row.agree_count === 3));
  assert.equal((await w.reads()).filter(row => row.superseded_at !== null).length, 1, 'the rule-only row was superseded, not duplicated');
  assert.notEqual(ruleRow, undefined);
  assert.deepEqual(w.gateway.calls.map(call => call.task).sort(), [PRODUCT_TERMS_READ_A_TASK, PRODUCT_TERMS_READ_B_TASK].sort(), 'each model task exactly once across both runs');
  assert.equal((await w.markerRow()).body.outcome, 'stored');
});

test('run: consent revoked between the call and the write drops every model row; the rule rows are still written; no marker', opts, async t => {
  const w = await world(t);
  w.gateway.onCall = async ({ index }) => { if (index === 2) await w.revoke(); };
  const { result } = await queueAndRun(w);
  assert.equal(result.outcome, 'consent_revoked');
  assert.deepEqual(result.counts.rows, { rule: 1, model_a: 0, model_b: 0 });
  assert.deepEqual(sortedReaders(await w.current()), ['rule']);
  assert.equal((await w.current())[0].agree_count, 1, 'the rule row was agreed alone, never with the dropped model rows');
  assert.equal(await w.markerRow(), null);
});

test('run: consent gone before the first call, or a typed CONSENT_REQUIRED from the gateway, is consent_revoked with rule rows only', opts, async t => {
  const typed = await world(t, { key: 'a' });
  typed.gateway.failWith = 'CONSENT_REQUIRED';
  assert.equal((await queueAndRun(typed)).result.outcome, 'consent_revoked');
  assert.deepEqual(sortedReaders(await typed.current()), ['rule']);
  assert.equal(await typed.markerRow(), null);

  const midRun = await world(t, { key: 'b', fresh: typed });
  midRun.gateway.onCall = async ({ index }) => { if (index === 1) await midRun.revoke(); };
  // The first call finished before the revoke; the second dispatch finds no grant and the gateway answers the typed calls 0 result.
  const result = (await queueAndRun(midRun)).result;
  assert.equal(result.outcome, 'consent_revoked');
  assert.equal(midRun.gateway.calls.length, 1, 'no second dispatch after the grant went');
  assert.deepEqual(sortedReaders(await midRun.current()), ['rule']);
});

test('run: a budget stop from the gateway discards the model rows, keeps the rule rows, no marker', opts, async t => {
  for (const code of ['budget_refused', 'budget_not_configured', 'reservation_limit', 'reservation_exceeded', 'gateway_busy']) {
    const w = await world(t, { key: `k${code.length}` });
    w.gateway.failWith = code;
    const { result } = await queueAndRun(w);
    assert.equal(result.outcome, 'budget_refused', code);
    assert.deepEqual(result.counts.rows, { rule: 1, model_a: 0, model_b: 0 }, code);
    assert.deepEqual(sortedReaders(await w.current()), ['rule'], code);
    assert.equal(await w.markerRow(), null, code);
    assert.equal(w.gateway.calls.length, 0, `${code}: the stopped call produced no model answer`);
  }
});

test('run: an unexpected gateway failure is rethrown for the queue to retry, with no marker and no model row', opts, async t => {
  const w = await world(t);
  w.gateway.failWith = 'provider_failure';
  const { error } = await queueAndRun(w);
  assert.equal(error?.code, 'provider_failure');
  assert.equal(await w.markerRow(), null);
  assert.equal((await w.reads()).filter(row => row.reader !== 'rule').length, 0);
});

test('run: a provider failure the reader swallows does not mask a later budget stop: budget_refused, rule rows only, no marker', opts, async t => {
  const pipeline = stubPipeline();
  // A reader that catches every call error and carries on, the way a per-chunk failure is tolerated.
  pipeline.readModel = async ({ reader, fragments, call }) => {
    const task = reader === 'model_a' ? PRODUCT_TERMS_READ_A_TASK : PRODUCT_TERMS_READ_B_TASK;
    try { await call(task, { payload: { keys: ['wait.ped'], pages: fragments.map(fragment => ({ ref: `p${fragment.page}`, page: fragment.page, text: fragment.text })) } }); } catch { /* tolerated */ }
    return { candidates: [{ reader, termKey: 'wait.ped' }], dropped: {}, calls: 1, usage: {}, stopped: null };
  };
  const w = await world(t, { pipeline });
  const failures = ['provider_failure', 'budget_refused'];
  const original = w.gateway.callRouted;
  w.gateway.callRouted = async args => {
    w.gateway.failWith = failures.shift() ?? null;
    return original(args);
  };
  const { result, error } = await queueAndRun(w);
  assert.equal(error, undefined);
  assert.equal(result.outcome, 'budget_refused');
  assert.deepEqual(result.counts.rows, { rule: 1, model_a: 0, model_b: 0 });
  assert.deepEqual(sortedReaders(await w.current()), ['rule']);
  assert.equal(await w.markerRow(), null);
});

test('run: a pack 404 gives pack_not_available, 0 writes, no marker; a retryable pack error is rethrown', opts, async t => {
  const w = await world(t);
  w.packState.error = new ReferenceDataError('REFERENCE_DATA_NOT_FOUND', 'gone', { statusCode: 404 });
  const { result } = await queueAndRun(w);
  assert.equal(result.outcome, 'pack_not_available');
  assert.equal((await w.reads()).length, 0);
  assert.equal(w.gateway.calls.length, 0);
  assert.equal(await w.markerRow(), null);

  w.packState.error = new ReferenceDataError('REFERENCE_DATA_UNAVAILABLE', 'try later', { retryable: true, statusCode: 503 });
  await assert.rejects(w.service.run({ job: w.jobFor() }), { code: 'REFERENCE_DATA_UNAVAILABLE', retryable: true });
  w.packState.error = new Error('socket hang up');
  await assert.rejects(w.service.run({ job: w.jobFor() }), { message: 'socket hang up' });
  assert.equal((await w.reads()).length, 0);
});

test('run: a document sha that is not in the fresh pack gives document_missing, 0 writes; another pack version gives version_mismatch', opts, async t => {
  const w = await world(t);
  w.packState.pack = packFor([{ sha: SHA_2, text: PAGE_TEXT }]);
  assert.equal((await w.service.run({ job: w.jobFor(SHA) })).outcome, 'document_missing');
  w.packState.pack = packFor([{ sha: SHA, text: PAGE_TEXT }], 'ver_other');
  assert.equal((await w.service.run({ job: w.jobFor(SHA) })).outcome, 'version_mismatch');
  assert.equal((await w.reads()).length, 0);
  assert.equal(w.gateway.calls.length, 0);
  assert.equal(await w.markerRow(SHA), null);
});

test('run: an unlinked holding is link_gone, a holding with no matched handoff is no_handoff; both write nothing and set no marker', opts, async t => {
  const gone = await world(t, { key: 'a', link: false });
  assert.equal((await gone.service.run({ job: gone.jobFor() })).outcome, 'link_gone');
  const noHandoff = await world(t, { key: 'b', handoff: false, fresh: gone });
  assert.equal((await noHandoff.service.run({ job: noHandoff.jobFor() })).outcome, 'no_handoff');
  const other = await world(t, { key: 'c', fresh: gone });
  assert.equal((await other.service.run({ job: { ...other.jobFor(), householdId: noHandoff.ids.household } })).outcome, 'link_gone', 'a job of another household never reads this holding');
  assert.equal((await gone.reads()).length, 0);
  assert.equal(gone.packState.reads.length + noHandoff.packState.reads.length + other.packState.reads.length, 0, 'the pack is not read before the link and handoff checks pass');
  assert.equal(await gone.markerRow(), null);
});

test('run: a truncated pre-check writes 0 rows, counts a conflict per group, answers stored and sets no marker', opts, async t => {
  const w = await world(t);
  t.mock.method(ProductTermRepository.prototype, 'productTermsFor', async () => ({ terms: [], truncated: true }));
  const { result } = await queueAndRun(w);
  assert.equal(result.outcome, 'stored');
  assert.equal(result.counts.writeConflicts, 1);
  assert.equal(result.counts.groups, 1);
  assert.equal((await w.reads()).length, 0);
  assert.equal(await w.markerRow(), null);
});

test('run: a truncated pre-check makes zero model calls and sets no marker', opts, async t => {
  const w = await world(t);
  t.mock.method(ProductTermRepository.prototype, 'productTermsFor', async () => ({ terms: [], truncated: true }));
  const { result } = await queueAndRun(w);
  assert.equal(result.outcome, 'stored');
  assert.equal(w.gateway.calls.length, 0);
  assert.deepEqual(w.pipeline.log.readModel, []);
  assert.equal(result.counts.calls, 0);
  assert.equal((await w.reads()).length, 0);
  assert.equal(await w.markerRow(), null);
});

test('run: a model read already stored by another writer is already_read: the run makes no call and writes nothing', opts, async t => {
  const w = await world(t);
  await new ProductTermRepository(w.db).recordReads({ rows: [rowFor({ reader: 'model_a', fssVersionId: VERSION, documentSha: SHA })], batch: 'other-writer' });
  assert.equal((await w.service.run({ job: w.jobFor() })).outcome, 'already_read');
  assert.equal((await w.reads()).length, 1);
  assert.equal(w.gateway.calls.length, 0);
  assert.equal(w.packState.reads.length, 0, 'the pack is not even read');
});

test('run: existing readers that are not inside the new ones are kept and counted as a conflict, never overwritten', opts, async t => {
  const pipeline = stubPipeline();
  // This run produces no rule row, so the stored rule-only group is not inside the new readers (model_a, model_b).
  pipeline.rule = () => ({ candidates: [], dropped: {} });
  const w = await world(t, { pipeline });
  await new ProductTermRepository(w.db).recordReads({ rows: [rowFor({ reader: 'rule', fssVersionId: VERSION, documentSha: SHA })], batch: 'rule-first' });
  const { result } = await queueAndRun(w);
  assert.equal(result.outcome, 'stored');
  assert.equal(result.counts.writeConflicts, 1);
  assert.deepEqual(sortedReaders(await w.current()), ['rule'], 'the earlier rule row stays');
  assert.equal((await w.reads()).length, 1);
});

test('run, budget pre-flight: planned calls times the worst reservation above the day cap gives over_budget, 0 calls, no marker', opts, async t => {
  const capped = await world(t, { key: 'a', env: { PRODUCT_TERMS_DAILY_BUDGET_USD: '0.015' }, gateway: stubGateway({ worst: 0.01 }) });
  const { result } = await queueAndRun(capped);
  assert.equal(result.outcome, 'over_budget', '2 planned calls x 0.01 is above 0.015');
  assert.equal(capped.gateway.calls.length, 0);
  assert.equal(await capped.markerRow(), null);
  assert.deepEqual(sortedReaders(await capped.current()), ['rule'], 'the free rule rows are still written');

  // A gateway that cannot report its reservation counts as 0.5 per call: 2 x 0.5 is above a 0.9 cap.
  const unknownWorst = await world(t, { key: 'b', fresh: capped, env: { PRODUCT_TERMS_DAILY_BUDGET_USD: '0.9' }, gateway: stubGateway({ withWorst: false }) });
  assert.equal((await queueAndRun(unknownWorst)).result.outcome, 'over_budget');
  assert.equal(unknownWorst.gateway.calls.length, 0);

  const nonNumeric = await world(t, { key: 'c', fresh: capped, env: { PRODUCT_TERMS_DAILY_BUDGET_USD: 'abc' }, gateway: stubGateway({ worst: 0.01 }) });
  assert.equal((await queueAndRun(nonNumeric)).result.outcome, 'stored', 'a bad cap falls back to 1.00');
});

test('run: a check drop is counted by reason and never written', opts, async t => {
  const w = await world(t, { pipeline: stubPipeline({ badRule: true }) });
  const { result } = await queueAndRun(w);
  assert.equal(result.outcome, 'stored');
  assert.deepEqual(result.counts.dropped, { quote_not_on_page: 1 });
  assert.equal((await w.current()).length, 3);
});

test('run: the provider_calls row of a real gateway call names the triggering household', opts, async t => {
  const env = {
    CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'gemini', GEMINI_API_KEY: 'test-key-not-real', GEMINI_INPUT_USD_PER_MILLION: '0.5', GEMINI_OUTPUT_USD_PER_MILLION: '3',
    GEMINI_CLASSIFY_INPUT_USD_PER_MILLION: '0.5', GEMINI_CLASSIFY_OUTPUT_USD_PER_MILLION: '3', GEMINI_MODEL: 'gemini-3.6-flash', GEMINI_CLASSIFY_MODEL: 'gemini-3.6-flash',
  };
  const fresh = await freshDatabase(t);
  const providerCalls = new ProviderCallRepository(fresh.db);
  const real = createChatModelGateway({
    env, router: createModelRouter({ env }), providerCalls, budgetFor: createHouseholdDayBudget({ maxUsd: 1 }), limits: PRODUCT_READ_LIMITS,
    loadModel: async () => ({ stub: true }),
    createAgent: () => ({ generate: async () => ({ output: { status: 'unknown', terms: [] }, totalUsage: { inputTokens: 100, outputTokens: 10 } }) }),
  });
  const pipeline = stubPipeline({ modelReaders: ['model_a'] });
  pipeline.readModel = async ({ reader, fragments, call }) => {
    const task = reader === 'model_a' ? PRODUCT_TERMS_READ_A_TASK : PRODUCT_TERMS_READ_B_TASK;
    await call(task, sealModelInput(task, { payload: { keys: ['wait.ped'], pages: fragments.map(fragment => ({ ref: `p${fragment.page}`, page: fragment.page, text: gateText(fragment.text, { knownIdentifiers: [] }) })) } }));
    return { candidates: [], dropped: {}, calls: 1, usage: {}, stopped: null };
  };
  const w = await world(t, { fresh, env, productReadGateway: real, pipeline, recipient: 'gemini' });
  const { result } = await queueAndRun(w);
  assert.equal(result.outcome, 'stored');
  const rows = await fresh.db.many('SELECT household_id, purpose, provider FROM provider_calls WHERE purpose IN (?, ?)', [PRODUCT_TERMS_READ_A_TASK, PRODUCT_TERMS_READ_B_TASK]);
  assert.ok(rows.length >= 1, 'the gateway recorded the call');
  assert.ok(rows.every(row => row.household_id === w.ids.household));
});

// ---- Opus review 2026-12-22: findings that lost work or paid twice ---------------------------------------------------------------------------------------

test('review M1: a real reader that stops on provider_failure, input_limit or an abort is retried, never stored or marked', opts, async t => {
  // The real pipeline (readModelTerms) returns these codes as `stopped` instead of throwing; the stub reader at the top of this file always throws.
  let n = 0;
  for (const code of ['provider_failure', 'input_limit', 'aborted']) {
    n += 1;
    const w = await world(t, { key: `m1${n}`, pipeline: null });
    const controller = new AbortController();
    if (code === 'aborted') controller.abort(); else w.gateway.failWith = code;
    await w.service.queueFor({ holding: w.holding });
    const job = await w.services.jobQueue.claim({ workerId: 'worker-ptr', kinds: [PRODUCT_TERMS_READ_JOB_KIND] });
    await assert.rejects(w.service.run({ job, signal: controller.signal }), error => { assert.equal(error.code, 'PRODUCT_TERMS_READ_INCOMPLETE', code); assert.equal(error.retryable, true, code); return true; }, code);
    assert.equal(await w.markerRow(), null, `${code}: no marker`);
    assert.equal((await w.reads()).length, 0, `${code}: nothing written, so the retry reads the whole document`);
  }
});

test('review M2: a failure half way through the groups rolls every group back; the retry stores the whole document', opts, async t => {
  const pipeline = stubPipeline();
  pipeline.rule = () => ({ candidates: [{ reader: 'rule', termKey: 'wait.ped' }, { reader: 'rule', termKey: 'wait.specific' }], dropped: {} });
  pipeline.check = (candidate, context) => ({ row: { ...rowFor({ reader: candidate.reader, fssVersionId: context.fssVersionId, documentSha: context.document.sha256 }), term_key: candidate.termKey } });
  const w = await world(t, { pipeline });
  const original = ProductTermRepository.prototype.recordReads;
  let writes = 0;
  ProductTermRepository.prototype.recordReads = async function patched(args) {
    writes += 1;
    if (writes === 2) throw Object.assign(new Error('connection lost'), { code: 'XX000' });
    return original.call(this, args);
  };
  try {
    const first = await queueAndRun(w);
    assert.equal(first.error?.code, 'XX000');
  } finally { ProductTermRepository.prototype.recordReads = original; }
  assert.equal((await w.reads()).length, 0, 'the first group was rolled back with the second');
  assert.equal(await w.markerRow(), null);
  const retry = await queueAndRun(w);
  assert.equal(retry.result.outcome, 'stored', 'the retry does not see model rows of a half write');
  assert.deepEqual(sortedReaders(await w.current()), ['model_a', 'model_b', 'rule', 'rule']);
});

test('review M3a: a dead-lettered job is not queued again by the next pull', opts, async t => {
  const w = await world(t);
  assert.equal((await w.service.queueFor({ holding: w.holding })).queued, 1);
  const job = await w.services.jobQueue.claim({ workerId: 'worker-ptr', kinds: [PRODUCT_TERMS_READ_JOB_KIND] });
  await w.services.jobQueue.fail({ id: job.id, workerId: 'worker-ptr', attempt: job.attempt, errorCode: 'JOB_FAILED', retryable: false });
  assert.equal((await w.jobs())[0].status, 'dead');
  assert.deepEqual(await w.service.queueFor({ holding: w.holding }), { outcome: 'already_read', queued: 0 });
  assert.equal((await w.jobs()).length, 1, 'no second job for the dead document');
});

test('review M3b: the plan is compared with what is left of today, so a document is not started on an almost spent budget', opts, async t => {
  const w = await world(t);
  const day = new Date().toISOString().slice(0, 10);
  const scope = `chat.${sha256Hex('product_terms_read').slice(0, 32)}.${day}`;
  await w.handle.pool.query('INSERT INTO model_budget_scopes (scope, spent_micro_usd) VALUES ($1, $2)', [scope, 995_000]);
  // Default cap 1.00 leaves 0.005; two planned calls at 0.01 do not fit, although they fit the whole cap.
  const { result } = await queueAndRun(w);
  assert.equal(result.outcome, 'over_budget');
  assert.equal(w.gateway.calls.length, 0);
  assert.equal(await w.markerRow(), null);
  assert.deepEqual(sortedReaders(await w.current()), ['rule']);
});

test('review minor: model_b windows are not counted twice in the pre-flight (plan already holds both key lists)', opts, async t => {
  // Real plan on the one-page fixture: 1 model_a chunk + 2 model_b chunks (b1.1, b1.2) = 3 calls x 0.1 = 0.3, under a 0.35 cap. With "2 *" it was 5 calls.
  const w = await world(t, { pipeline: null, env: { PRODUCT_TERMS_DAILY_BUDGET_USD: '0.35' }, gateway: stubGateway({ worst: 0.1 }) });
  const { result } = await queueAndRun(w);
  assert.equal(result.outcome, 'stored');
  assert.equal(w.gateway.calls.length, 3);
});

test('review minor: a page too long to split is counted as page_unsplittable in the run counts', opts, async t => {
  const w = await world(t, { pipeline: null, pack: packFor([{ sha: SHA, text: 'x'.repeat(16_000) }]) });
  const { result, error } = await queueAndRun(w);
  assert.equal(error, undefined);
  assert.equal(result.counts.dropped.page_unsplittable, 1);
});

test('review minor: PRODUCT_TERMS_DAILY_BUDGET_USD is capped at 10', () => {
  assert.equal(productTermsDailyBudgetUsd({ PRODUCT_TERMS_DAILY_BUDGET_USD: '100' }), 10);
  assert.equal(productTermsDailyBudgetUsd({ PRODUCT_TERMS_DAILY_BUDGET_USD: '5' }), 5);
  assert.equal(productTermsDailyBudgetUsd({ PRODUCT_TERMS_DAILY_BUDGET_USD: '0' }), 1);
  assert.equal(productTermsDailyBudgetUsd({}), 1);
});

test('logger: the four product_terms_read events are expected (info), the queue failure stays a warning', () => {
  for (const name of ['queued', 'skipped', 'quarantined', 'stored']) assert.equal(serviceEventLevel(`product_terms_read.${name}`), 'info');
  assert.equal(serviceEventLevel('product_terms_read.queue_failed'), 'warn');
  assert.deepEqual(PRODUCT_READ_LIMITS, { maxInputBytes: 48_000, maxOutputTokens: 8_192, timeoutMs: 120_000, maxConcurrentCalls: 2, queueTimeoutMs: 30_000 });
  assert.equal(productTermsReadMarkerKey({ versionId: VERSION, documentSha: SHA }), `ptr-run/${sha256Hex(`${VERSION}|${SHA}|${TERM_CATALOGUE_VERSION}`).slice(0, 40)}`);
});
