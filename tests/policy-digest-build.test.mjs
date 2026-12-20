import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { at, insert, later, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { HoldingMemberRepository } from '../src/backend/repositories/holding-member-repository.js';
import { PolicyDigestRepository } from '../src/backend/repositories/policy-digest-repository.js';
import { POLICY_DIGEST_JOB_KIND, digestBuildMaxUsd } from '../src/backend/services/policy-digest-service.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { buildJobHandlers } from '../src/server/worker.js';
import { eraseMemoryForConsentGrant } from '../src/backend/repositories/memory-erasure.js';

// Policy digest build job (W2 spec B1 to B8, slice S6): trigger and fingerprint, lease, consent (before every dispatch and at commit), budget cap,
// the store rule (9 ready, 5 or more partial, fewer none), overflow, data minimisation and gate/quote handling. The model is a local stub gateway that records
// every payload it receives; there is no provider, key or network. Synthetic data only. Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const VERSION = 'ver_digest_1';
const DOC = 'doc_ver1';
const NAME = 'Zorblax Quimby';
const POLICY_NO = 'SYNTHPOL998877';
const PREMIUM_MARK = 'PREMIUMMARK18000';
const FACT_QUOTE = 'Room rent is limited to 1% of the sum insured per day for the plan.';
const ENV = { HOLDINGS_ENABLED: 'true', POLICY_DIGEST_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true' };

const PAGES = [
  'The sum insured is chosen under the plan option as a family floater. Cumulative cover is stated in the policy terms.',
  'Room rent is capped per day and ICU charges follow the room category with a proportionate deduction.',
  'Waiting period applies: pre-existing diseases carry a waiting of 36 months and specific disease waiting of 24 months. Initial waiting is 30 days.',
  'Exclusions: expenses for cosmetic treatment and obesity are excluded and not covered under this policy.',
  'Co-payment and deductible apply. Day care procedures and pre-hospitalisation are covered. Post-hospitalisation cover is 60 days.',
  'AYUSH treatment, domiciliary care and ambulance are covered. Cumulative bonus and restore benefit apply.',
  'Claim intimation for cashless and reimbursement must be made to the TPA; settlement follows claim form submission.',
  'Renewal and portability are permitted and a grace period applies. Free look cancellation and refund are available.',
  'Hospital means an institution. Illness means a sickness. Injury means accidental bodily damage. Defined terms follow.',
];
const pack = (texts = PAGES, versionId = VERSION) => ({
  packVersion: 'f'.repeat(64), product: { productId: 'prod_digest' }, version: { versionId },
  documents: [{ documentId: DOC, sha256: 'd'.repeat(64), pages: texts.map((_, index) => ({ pageNumber: index + 1, pageSha256: 'a'.repeat(64) })) }],
  chunks: texts.map((text, index) => ({ id: `${DOC}:p${index + 1}:c0`, documentId: DOC, pageNumber: index + 1, text })),
});

const textOf = value => (typeof value === 'string' ? value : value.text);
// The stub model: one line per page (and own fact) it was given, quoting the start of the text it saw, a statement with no number.
function respond(payload) {
  const section = payload.sections[0];
  const entries = [...payload.pages.map(page => ({ ref: page.ref, text: textOf(page.text) })), ...payload.own_facts.map(fact => ({ ref: fact.ref, text: textOf(fact.value) }))];
  return {
    status: 'extracted_unverified',
    lines: entries.slice(0, 6).map(entry => ({
      section: section.key, sub: section.key === 'waiting' ? 'initial' : section.key === 'exclusions' ? 'permanent' : null, topic: section.topics[0], ref: entry.ref,
      quote: entry.text.slice(0, 70).trim(), statement: 'The wording speaks to this topic on the cited page.', status: 'extracted_unverified',
    })),
    unknown_topics: [],
  };
}
function stubGateway({ onCall = null, fail = () => false, cost = 0.01, reply = respond, pick = () => 'anthropic', worst = null } = {}) {
  const calls = [];
  return {
    calls, enabled: true, ...(worst === null ? {} : { worstReservationUsd: () => worst }), candidates: () => [{ provider: 'anthropic', model: 'stub-model' }, { provider: 'gemini', model: 'stub-model' }],
    async callRouted({ authorize, input }) {
      const provider = pick(calls.length);
      const authorization = await authorize(provider);
      if (!authorization) return { output: { status: 'unknown', lines: [], unknown_topics: [] }, metadata: { calls: 0, unavailableReason: 'consent_required' } };
      const payload = JSON.parse(JSON.stringify(input.payload));
      calls.push(payload);
      if (onCall) await onCall({ payload, index: calls.length });
      const failure = fail(payload, calls.length);
      if (failure) throw Object.assign(new Error('provider failed'), { code: typeof failure === 'string' ? failure : 'provider_failure', errorClass: failure?.errorClass, ...(failure?.failedUsage ? { failedUsage: failure.failedUsage } : {}) });
      return { output: reply(payload), metadata: { calls: 1, inputTokens: 100, outputTokens: 20, costUsd: cost, model: 'stub-model', provider }, authorization };
    },
  };
}

async function world(t, { env = {}, gateway = {}, texts = PAGES, grant = true, clauses = [], fact = false, holdingId = null, gemini = false, printed = true } = {}) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  const stub = stubGateway(gateway);
  const events = [];
  const services = createBackendServices(db, { env: { ...ENV, ...env }, modelGateway: stub, onWarn: event => events.push(event) });
  await handle.pool.query('UPDATE household_members SET display_name = $1 WHERE id = $2', [NAME, a.member]);
  const holding = holdingId ? await insert(handle.pool, 'policy_holdings', { id: holdingId, household_id: a.household, policy_id: a.policy, document_id: a.document })
    : await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  // A read household: the holding has one printed member, so the privacy gate does not refuse its own-PDF text (A-F1 #655).
  if (printed) {
    await new HoldingMemberRepository(db, { households: services.households, columnCrypto: services.columnCrypto }).replaceRead({ householdId: a.household, holdingId: holding.id, documentId: a.document, consentGrantId: a.consent,
      members: [{ rowKey: 'row-0', printedName: 'OWNER PLACEHOLDER', relationPrinted: 'self', listedConditions: null, insuredSince: null, page: 1, blockIndex: 0 }] });
  }
  a.chatGrant = 'cr-a';
  if (grant) {
    await insert(handle.pool, 'consent_grants', { id: a.chatGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
    await insert(handle.pool, 'consent_scopes', { id: 'scope-a-anthropic', consent_grant_id: a.chatGrant, resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient: 'anthropic' });
  }
  const addGrant = async (id, recipient) => {
    await insert(handle.pool, 'consent_grants', { id, household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
    await insert(handle.pool, 'consent_scopes', { id: `scope-${id}`, consent_grant_id: id, resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient });
  };
  if (gemini) await addGrant('cr-g', 'gemini');
  await services.fssHandoffs.link({ householdId: a.household, holdingId: holding.id, productId: 'prod_digest', versionId: VERSION, matchedBy: 'uin', confidence: 'high' });
  const putPack = (body = pack(texts)) => services.referenceCache.put({ key: packCacheKey('pages', VERSION), body, signature: signatureFor(body) });
  await putPack();
  const sealText = (id, value) => services.columnCrypto.seal('policy_clauses', 'text', id, value);
  for (const [index, text] of clauses.entries()) {
    const id = `clause-a-${index}`;
    await insert(handle.pool, 'policy_clauses', { id, household_id: a.household, case_id: a.case, document_id: a.document, page: index + 1, text: sealText(id, text), title: services.columnCrypto.seal('policy_clauses', 'title', id, null), digest: `${index}`.repeat(64).slice(0, 64) });
  }
  if (fact) {
    await insert(handle.pool, 'consent_grants', { id: 'cg-fact', household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
    await insert(handle.pool, 'policy_facts', { id: 'pfact-a', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', fact_type: 'room_rent_limit', value_type: 'money', value_enum: null, currency: 'INR', amount_band: '5l_10l', value_enc: 'enc2.k1.AAAA.BBBB.CCCC', raw_text_enc: 'enc2.k1.AAAA.BBBB.CCCC' });
    await insert(handle.pool, 'fact_evidence', { id: 'fev-a', fact_id: 'pfact-a', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', quote_enc: services.columnCrypto.seal('fact_evidence', 'quote_enc', 'fev-a', FACT_QUOTE) });
    await services.memoryFacts.insertFact({
      householdId: a.household, holdingId: holding.id, policyId: a.policy, consentGrantId: 'cg-fact', factKey: 'room_rent_limit', tier: 'own_pdf', status: 'extracted_unverified',
      value: { value: { amountMinor: 500000, currency: 'INR' }, alternatives: [] }, provenance: { sourceDocumentId: a.document, sourcePageId: a.page, policyFactId: 'pfact-a' },
    });
  }
  const jobs = async () => Number((await db.one('SELECT count(*) AS c FROM job_queue WHERE kind = ?', [POLICY_DIGEST_JOB_KIND])).c);
  const queue = () => services.policyDigest.queueIfStale({ householdId: a.household, holdingId: holding.id });
  // Claims the next digest job as a worker and runs its handler. Resolves the outcome code, or the thrown error.
  const run = async ({ attempt = null, beforeHandle = null } = {}) => {
    if (attempt !== null) await db.run(`UPDATE job_queue SET attempts = ? WHERE kind = ? AND status = 'queued'`, [attempt - 1, POLICY_DIGEST_JOB_KIND]);
    const job = await services.jobQueue.claim({ workerId: 'worker-1', kinds: [POLICY_DIGEST_JOB_KIND] });
    assert.ok(job, 'a digest job is due');
    if (beforeHandle) await beforeHandle(job);
    try { return { job, outcome: await services.policyDigest.handle({ job }) }; } catch (error) { return { job, error }; }
  };
  const row = () => db.one('SELECT * FROM policy_digests WHERE household_id = ?', [a.household]);
  const repo = new PolicyDigestRepository(db);
  const read = () => repo.getDigest({ householdId: a.household, holdingId: holding.id });
  const revoke = () => handle.pool.query('UPDATE consent_grants SET revoked_at = $1 WHERE id = $2', [later, a.chatGrant]);
  return { ...fresh, events, a, holding, services, stub, addGrant, putPack, jobs, queue, run, row, read, revoke };
}
const make = world;

test('builds once the parse, the link and the pack are ready; ready row with sealed text, grants and counts-only stats', opts, async t => {
  const w = await make(t);
  assert.equal((await w.queue()).queued, true);
  const again = await w.queue();
  assert.deepEqual([again.queued, again.reason], [false, 'in_flight'], 'a second ask while queued adds no job');
  assert.equal(await w.jobs(), 1);
  const { outcome, error } = await w.run();
  assert.equal(error, undefined);
  assert.equal(outcome, 'ready');
  const stored = await w.read();
  assert.equal(stored.status, 'ready');
  assert.equal(stored.sectionsBuilt.length, 15);
  assert.match(stored.digestMd, /^# Policy digest/);
  assert.match(stored.digestMd, /From the insurer's wording, not checked/);
  assert.match(stored.digestMd, /\^dl_[0-9a-f]{16}/);
  assert.deepEqual(stored.ownDocumentIds, [w.a.document]);
  assert.deepEqual([...stored.ownConsentGrantIds].sort(), [w.a.consent, w.a.chatGrant].sort());
  assert.equal(stored.modelConsentGrantId, w.a.chatGrant);
  assert.equal(stored.promptVersion, 'policy-digest-v1');
  assert.equal(stored.modelId, 'stub-model');
  assert.equal(stored.lineIds.length, stored.lineIndex.length);
  assert.ok(stored.lineIndex.every(item => item.status === 'extracted_unverified' && item.documentId === DOC && item.sourceRef.startsWith(`ip:${DOC}:`)), 'real document ids, not the aliases, reach the line index');
  const raw = await w.row();
  assert.match(raw.digest_md_enc, /^enc2\./);
  assert.match(raw.line_index_enc, /^enc2\./);
  assert.ok(w.stub.calls.every(call => call.pages.every(page => /^ip:d\d+:\d+$/.test(page.ref))), 'document ids are aliased in every payload');
  assert.ok(w.stub.calls.length >= 9 && w.stub.calls.length <= 24);
});

test('build_stats holds numbers only', opts, async t => {
  const w = await make(t);
  await w.queue();
  await w.run();
  const stats = (await w.read()).buildStats;
  const numbersOnly = value => (value !== null && typeof value === 'object' ? Object.values(value).every(numbersOnly) : typeof value === 'number');
  assert.ok(numbersOnly(stats), JSON.stringify(stats));
  assert.equal(stats.groups_ok, 9);
  assert.equal(stats.groups_failed, 0);
  assert.equal(stats.calls, w.stub.calls.length);
  assert.equal(stats.tokens_in, 100 * stats.calls);
  assert.equal(stats.usd_micro, 10_000 * stats.calls);
});

test('the same inputs queue no second job; an identical re-pull of the pack changes nothing', opts, async t => {
  const w = await make(t);
  await w.queue();
  assert.equal((await w.run()).outcome, 'ready');
  assert.equal((await w.queue()).queued, false);
  assert.equal((await w.queue()).reason, 'current');
  await w.putPack(pack(PAGES));
  assert.equal((await w.queue()).reason, 'current', 'an identical pack has the same signature');
  assert.equal(await w.jobs(), 1);
});

test('a changed pack signature (same version) queues a rebuild that replaces the row in place', opts, async t => {
  const w = await make(t);
  await w.queue();
  await w.run();
  const first = await w.read();
  await w.putPack(pack(PAGES.map((text, index) => (index === 2 ? `${text} Continuity of cover is preserved.` : text))));
  const queued = await w.queue();
  assert.equal(queued.queued, true);
  assert.equal(await w.jobs(), 2);
  assert.equal((await w.run()).outcome, 'ready');
  const second = await w.read();
  assert.equal(second.id, first.id, 'one row per holding');
  assert.notEqual(second.sourceFingerprint, first.sourceFingerprint);
});

test('a superseded job is a no-op: no model call, nothing stored', opts, async t => {
  const w = await make(t);
  await w.queue();
  await w.putPack(pack(PAGES.map((text, index) => (index === 0 ? `${text} Add-on covers may be chosen.` : text))));
  const { outcome } = await w.run();
  assert.equal(outcome, 'superseded');
  assert.equal(w.stub.calls.length, 0);
  assert.equal(await w.row(), null);
});

test('flag off: no job is queued', opts, async t => {
  const off = await make(t, { env: { POLICY_DIGEST_ENABLED: undefined } });
  assert.deepEqual(await off.queue(), { queued: false, reason: 'disabled' });
  assert.equal(await off.jobs(), 0);
  const notTrue = await make(t, { env: { POLICY_DIGEST_ENABLED: 'yes' } });
  assert.equal((await notTrue.queue()).reason, 'disabled');
});

test('the collate hook queues the digest build; the worker registers the job kind', opts, async t => {
  const w = await make(t);
  await w.services.holdings.collate({ householdId: w.a.household, holdingId: w.holding.id });
  assert.equal(await w.jobs(), 1);
  assert.ok(Object.keys(buildJobHandlers(w.services, { ...ENV })).includes(POLICY_DIGEST_JOB_KIND));
});

test('lease lost: nothing is committed', opts, async t => {
  const w = await make(t);
  await w.queue();
  const { error } = await w.run({ beforeHandle: job => w.db.run(`UPDATE job_queue SET locked_by = 'someone-else' WHERE id = ?`, [job.id]) });
  assert.deepEqual([error?.code, error?.retryable], ['DIGEST_LEASE_LOST', true], 'a loss the service detected itself retries, it does not end as a success');
  assert.equal(w.stub.calls.length, 0);
  assert.equal(await w.row(), null);
});

test('lease lost mid-build stops at once and commits nothing', opts, async t => {
  const w = await make(t, { gateway: { onCall: async ({ index }) => { if (index === 2) await w.db.run(`UPDATE job_queue SET locked_by = 'someone-else' WHERE kind = ?`, [POLICY_DIGEST_JOB_KIND]); } } });
  await w.queue();
  const { error } = await w.run();
  assert.equal(error?.code, 'DIGEST_LEASE_LOST');
  assert.equal(w.stub.calls.length, 2, 'no further call after the heartbeat is refused');
  assert.equal(await w.row(), null);
});

test('no chat grant: completes as no_consent, no call, nothing stored', opts, async t => {
  const w = await make(t, { grant: false });
  await w.queue();
  const { outcome } = await w.run();
  assert.equal(outcome, 'no_consent');
  assert.equal(w.stub.calls.length, 0);
  assert.equal(await w.row(), null);
});

test('consent revoked mid-build: no further call, nothing stored', opts, async t => {
  const w = await make(t, { gateway: { onCall: async ({ index }) => { if (index === 3) await w.revoke(); } } });
  await w.queue();
  const { outcome } = await w.run();
  assert.equal(outcome, 'consent_revoked');
  assert.equal(w.stub.calls.length, 3);
  assert.equal(await w.row(), null);
});

test('consent revoked during the last call: the commit re-check stores nothing', opts, async t => {
  const w = await make(t, { gateway: { onCall: async ({ payload }) => { if (payload.group === 'G9') await w.revoke(); } } });
  await w.queue();
  const { outcome } = await w.run();
  assert.equal(outcome, 'not_stored');
  assert.equal(await w.row(), null);
});

test('4 of 9 groups: no store and a retryable error; after the last attempt a failed row records counts only', opts, async t => {
  const okGroups = new Set(['G1', 'G2', 'G3', 'G4']);
  const w = await make(t, { gateway: { fail: payload => !okGroups.has(payload.group) } });
  await w.queue();
  const first = await w.run();
  assert.equal(first.error?.code, 'DIGEST_BUILD_INCOMPLETE');
  assert.equal(first.error?.retryable, true);
  assert.equal(await w.row(), null, 'attempt 1 stores nothing');
  const queue = await w.services.jobQueue.fail({ id: first.job.id, workerId: 'worker-1', attempt: first.job.attempt, errorCode: first.error.code, retryable: true });
  assert.equal(queue.state, 'retry');
  await w.db.run(`UPDATE job_queue SET run_after = ? WHERE id = ?`, [at, first.job.id]);
  const lastRun = await w.run({ attempt: 3 });
  assert.equal(lastRun.error?.code, 'DIGEST_BUILD_INCOMPLETE');
  const failed = await w.read();
  assert.equal(failed.status, 'failed');
  assert.equal(failed.digestMd, null);
  assert.equal(failed.lineIndex, null);
  assert.equal(failed.buildStats.groups_ok, 4);
  assert.equal(failed.buildStats.groups_failed, 5);
});

test('5 of 9 groups: a partial digest is stored; the failed groups read "Not built"', opts, async t => {
  const okGroups = new Set(['G1', 'G2', 'G3', 'G4', 'G5']);
  const w = await make(t, { gateway: { fail: payload => !okGroups.has(payload.group) } });
  await w.queue();
  assert.equal((await w.run()).outcome, 'partial');
  const stored = await w.read();
  assert.equal(stored.status, 'partial');
  assert.equal(stored.buildStats.groups_ok, 5);
  assert.ok(stored.digestMd.includes('## Claims process and timelines\n- Not built. [unknown]'));
  assert.ok(!stored.sectionsBuilt.includes('claims'));
  assert.ok(stored.sectionsBuilt.includes('waiting'));
  assert.ok(stored.lineIndex.every(item => stored.sectionsBuilt.includes(item.section)), 'no line of a failed group is kept');
});

test('one failing group stores { group: { code: 1 } } in the build stats; the other groups are still stored (#240)', opts, async t => {
  const w = await make(t, { gateway: { fail: payload => payload.group === 'G6' } });
  await w.queue();
  assert.equal((await w.run()).outcome, 'partial');
  const stored = await w.read();
  assert.deepEqual(stored.buildStats.group_failures, { g6: { provider_failure: 1 } });
  assert.equal(stored.buildStats.groups_failed, 1);
  assert.equal(stored.buildStats.groups_ok, 8);
  assert.ok(stored.sectionsBuilt.includes('waiting') && !stored.sectionsBuilt.includes('bonus_restore'));
  assert.ok(w.events.some(event => event.type === 'policy_digest.group_failed' && event.group === 'G6' && event.code === 'provider_failure'));
});

test('a failed call is retried once as two halves before its group is failed', opts, async t => {
  let g3Calls = 0;
  const texts = [...PAGES, 'Waiting for maternity is 24 months and specific disease waiting of 36 months applies.'];
  const w = await make(t, { texts, gateway: { fail: payload => { if (payload.group !== 'G3') return false; g3Calls += 1; return g3Calls === 1; } } });
  await w.queue();
  assert.equal((await w.run()).outcome, 'ready');
  const g3 = w.stub.calls.filter(call => call.group === 'G3');
  assert.equal(g3.length, 3, 'the failed call, then its two halves');
  assert.ok(g3[1].pages.length >= 1 && g3[2].pages.length >= 1);
  assert.equal(g3[1].pages.length + g3[2].pages.length, g3[0].pages.length);
});

test('budget cap: actual spend plus the worst next call is checked against the cap; the remaining groups are failed', opts, async t => {
  const w = await make(t, { env: { POLICY_DIGEST_BUILD_MAX_USD: '0.15' } });
  await w.queue();
  const { outcome } = await w.run();
  assert.equal(outcome, 'partial');
  const stored = await w.read();
  assert.equal(w.stub.calls.length, 8, 'spent 0.07 + 0.08 worst call still fits 0.15; spent 0.08 + 0.08 does not');
  assert.equal(stored.buildStats.groups_ok, 8);
  assert.equal(stored.buildStats.groups_failed, 1);
  assert.ok(stored.digestMd.includes('- Not built. [unknown]'));
  assert.equal(digestBuildMaxUsd({ POLICY_DIGEST_BUILD_MAX_USD: '9' }), 2);
  assert.equal(digestBuildMaxUsd({ POLICY_DIGEST_BUILD_MAX_USD: '0' }), 0.05);
  assert.equal(digestBuildMaxUsd({}), 0.6);
});

test('a budget refusal from the gateway stops the build', opts, async t => {
  const w = await make(t, { gateway: { fail: (_payload, index) => (index > 5 ? 'budget_refused' : false) } });
  await w.queue();
  const { outcome } = await w.run();
  assert.equal(outcome, 'partial');
  assert.equal(w.stub.calls.length, 6, 'no call after the refusal');
  const stats = (await w.read()).buildStats;
  assert.deepEqual([stats.groups_ok, stats.groups_failed], [5, 4]);
});

test('overflow past the 24-call cap: the lost group reads "Not built" and counts as failed', opts, async t => {
  const long = index => `Waiting period applies for pre-existing diseases and specific disease conditions, part ${index}. `.repeat(150);
  const texts = [...PAGES, ...Array.from({ length: 26 }, (_, index) => long(index))];
  const w = await make(t, { texts });
  await w.queue();
  const { outcome, error } = await w.run();
  assert.equal(error, undefined);
  const stored = await w.read();
  assert.equal(outcome, 'partial');
  assert.ok(stored.buildStats.overflow_calls > 0);
  assert.ok(w.stub.calls.length <= 24);
  assert.ok(stored.buildStats.groups_failed >= 1);
  assert.ok(stored.digestMd.includes('## Waiting periods\n- Not built. [unknown]'));
});

test('data minimisation: no name, policy number or premium reaches the model; clean own text does; the gate tokenises a known name', opts, async t => {
  const clauses = [
    `Waiting period of 30 days applies to ${NAME} for the initial waiting period.`,
    `The policy number is ${POLICY_NO} and the waiting period is 30 days.`,
    `The annual premium is Rs 18,000 ${PREMIUM_MARK} and the premium waiting period is 30 days.`,
    'Waiting period of 30 days for the insured aged 45 years applies (AGEMARK).',
    'Waiting period of 30 days applies to spouse RELMARK under the initial waiting rule.',
    'Initial waiting period of 30 days; condition DECLMARK is declared by the proposer.',
    'Waiting period of 30 days, UIN UINMARK ABCHLIP12345V012021.',
    'Waiting period of 30 days, agent code AGENTMARK12.',
    'Waiting period of 30 days, address ADDRMARK 12 Main Street.',
    'The cataract waiting period is 24 months and the initial waiting period is 30 days for all insured persons.',
  ];
  const w = await make(t, { clauses, fact: true });
  await w.queue();
  assert.equal((await w.run()).outcome, 'ready');
  const sent = JSON.stringify(w.stub.calls);
  for (const marker of [NAME, POLICY_NO, PREMIUM_MARK, '18,000', 'Quimby', 'AGEMARK', 'RELMARK', 'DECLMARK', 'UINMARK', 'AGENTMARK', 'ADDRMARK']) assert.ok(!sent.includes(marker), `${marker} was sent`);
  assert.ok(sent.includes('cataract waiting period is 24 months'), 'clean own wording is sent');
  assert.ok(sent.includes('{{PERSON_1}}'), 'a known name is tokenised, not dropped');
  assert.ok(sent.includes('"source":"own_pdf"'));
  assert.ok(sent.includes(FACT_QUOTE.slice(0, 40)), 'an own fact travels as its printed quote');
});

test('Q3 (A-F1): a holding with no printed member sends no own-document text to the digest model, and insurer text still goes', opts, async t => {
  const own = 'The cataract waiting period is 24 months and the initial waiting period is 30 days for all insured persons.';
  const unread = await make(t, { clauses: [own], printed: false });
  await unread.queue();
  await unread.run();
  const unreadSent = JSON.stringify(unread.stub.calls);
  assert.ok(unreadSent.includes('Initial waiting is 30 days'), 'insurer wording still goes to the model');
  assert.ok(!unreadSent.includes('cataract waiting period is 24 months') && !unreadSent.includes('"source":"own_pdf"'), 'own-document text is refused for an unread holding');
});

test('gate tokens are restored and quotes are verified on the UNGATED text', opts, async t => {
  const clauses = [`Waiting period of 30 days applies to ${NAME} for the initial waiting period.`];
  const reply = payload => {
    const own = payload.pages.find(page => page.source === 'own_pdf');
    const insurer = payload.pages.find(page => page.source === 'insurer_wording');
    const section = payload.sections[0];
    const lines = [];
    if (own && section.key === 'waiting') {
      const gated = textOf(own.text);
      lines.push({ section: 'waiting', sub: 'initial', topic: 'initial_waiting', ref: own.ref, quote: gated.slice(gated.indexOf('applies')).trim(), statement: 'The waiting period applies to the named person.', status: 'extracted_unverified' });
      lines.push({ section: 'waiting', sub: 'initial', topic: 'initial_waiting', ref: own.ref, quote: 'invented words that are not in the text', statement: 'Made up.', status: 'extracted_unverified' });
    }
    if (insurer && section.key === 'plan') lines.push({ section: 'plan', sub: null, topic: 'sum_insured', ref: insurer.ref, quote: textOf(insurer.text).slice(0, 40).trim(), statement: 'Mentions the sum insured.', status: 'extracted_unverified' });
    return { status: 'extracted_unverified', lines, unknown_topics: [] };
  };
  const w = await make(t, { clauses, gateway: { reply } });
  await w.queue();
  assert.equal((await w.run()).outcome, 'ready');
  const stored = await w.read();
  const own = stored.lineIndex.filter(item => item.source === 'own_pdf');
  assert.equal(own.length, 1, 'the invented quote is dropped');
  assert.ok(own[0].quote.includes(NAME), 'the restored quote matches the ungated clause');
  assert.ok(stored.buildStats.dropped.quote_not_verbatim >= 1);
  assert.ok(!JSON.stringify(w.stub.calls).includes(NAME));
});

test('an all-empty pack never gives a ready row', opts, async t => {
  const w = await make(t, { texts: Array.from({ length: 9 }, (_, index) => `Plain filler sentence number ${index} with nothing relevant.`) });
  await w.queue();
  const { error } = await w.run();
  assert.equal(error?.code, 'DIGEST_BUILD_INCOMPLETE');
  assert.equal(w.stub.calls.length, 0);
  assert.equal(await w.row(), null);
});

test('two providers: both grants are stored, re-checked at commit, and revoking the second erases the digest', opts, async t => {
  const w = await make(t, { gemini: true, gateway: { pick: n => (n < 4 ? 'anthropic' : 'gemini') } });
  await w.queue();
  assert.equal((await w.run()).outcome, 'ready');
  const stored = await w.read();
  assert.equal(stored.modelConsentGrantId, w.a.chatGrant);
  assert.ok(stored.ownConsentGrantIds.includes('cr-g') && stored.ownConsentGrantIds.includes(w.a.chatGrant) && stored.ownConsentGrantIds.includes(w.a.consent));
  await eraseMemoryForConsentGrant(w.db, { householdId: w.a.household, consentGrantId: 'cr-g' });
  assert.equal(await w.row(), null);
});

test('two providers: revoking the second grant during the last call stores nothing', opts, async t => {
  const w = await make(t, { gemini: true, gateway: { pick: n => (n < 4 ? 'anthropic' : 'gemini'), onCall: async ({ payload }) => { if (payload.group === 'G9') await w.db.run(`UPDATE consent_grants SET revoked_at = ? WHERE id = 'cr-g'`, [later]); } } });
  await w.queue();
  assert.equal((await w.run()).outcome, 'not_stored');
  assert.equal(await w.row(), null);
});

test('a re-grant mid-build: the grant used earlier is re-checked at commit and nothing is stored', opts, async t => {
  const w = await make(t, { gateway: { onCall: async ({ index }) => {
    if (index === 3) { await w.db.run(`UPDATE consent_grants SET revoked_at = ? WHERE id = ?`, [later, w.a.chatGrant]); await w.addGrant('cr-a2', 'anthropic'); }
  } } });
  await w.queue();
  const { outcome } = await w.run();
  assert.equal(outcome, 'not_stored');
  assert.equal(w.stub.calls.length, 9, 'the build went on under the new grant');
  assert.equal(await w.row(), null);
});

test('revoking through the real consent service during the last call stores nothing', opts, async t => {
  const w = await make(t, { gateway: { onCall: async ({ payload }) => { if (payload.group === 'G9') await w.services.consents.revoke({ grantId: w.a.chatGrant, revokedByAdultId: w.a.adult, reason: 'synthetic race' }); } } });
  await w.queue();
  assert.equal((await w.run()).outcome, 'not_stored');
  assert.equal(await w.row(), null);
});

test('budget cap uses actual spend: failed calls (whose reservations stay held) do not starve the build', opts, async t => {
  const w = await make(t, { env: { POLICY_DIGEST_BUILD_MAX_USD: '0.15' }, gateway: { fail: (payload, index) => index === 1 } });
  await w.queue();
  await w.run();
  assert.equal(w.stub.calls.length, 9, 'one failed call costs nothing; the other eight groups still fit (a reserved-sum guard stopped at six calls)');
});

test('a heartbeat that throws once is retried: the build goes on and stores', opts, async t => {
  const w = await make(t);
  await w.queue();
  const real = w.services.jobQueue.heartbeat.bind(w.services.jobQueue);
  let thrown = 0;
  w.services.jobQueue.heartbeat = async args => { if (thrown === 0) { thrown += 1; throw new Error('database blip'); } return real(args); };
  assert.equal((await w.run()).outcome, 'ready');
  assert.equal(thrown, 1);
  assert.notEqual(await w.row(), null);
});

test('a heartbeat that keeps throwing is a lost lease: a retryable DIGEST_LEASE_LOST, nothing stored, the failure logged as a code', opts, async t => {
  const w = await make(t);
  await w.queue();
  w.services.jobQueue.heartbeat = async () => { throw new Error('database blip'); };
  const { error } = await w.run();
  assert.deepEqual([error?.code, error?.retryable], ['DIGEST_LEASE_LOST', true]);
  assert.equal(await w.row(), null);
  const beats = w.events.filter(event => event.type === 'policy_digest.heartbeat');
  assert.deepEqual(beats.map(event => event.outcome), ['error', 'error', 'refused']);
  for (const event of beats) assert.deepEqual(Object.keys(event).sort(), ['outcome', 'type']);
});

test('a failed group call logs its error class and nothing else', opts, async t => {
  const w = await make(t, { gateway: { fail: (payload, index) => (index === 1 ? { errorClass: 'schema' } : false) } });
  await w.queue();
  await w.run();
  const failed = w.events.filter(event => event.type === 'policy_digest.call_failed');
  assert.deepEqual(failed, [{ type: 'policy_digest.call_failed', error_class: 'schema' }]);
});

test('lines the schema stage dropped are counted in build_stats; a call whose every line dropped is not ok', opts, async t => {
  const dropOne = payload => ({ ...respond(payload), lines_dropped: 1 });
  const w = await make(t, { gateway: { reply: dropOne } });
  await w.queue();
  assert.equal((await w.run()).outcome, 'ready');
  const stored = await w.read();
  assert.equal(stored.buildStats.lines_dropped, stored.buildStats.calls);
  assert.equal(stored.buildStats.groups_failed, 0);
  const allDrop = await make(t, { gateway: { reply: payload => ({ ...respond(payload), lines: [], lines_dropped: 3 }) } });
  await allDrop.queue();
  const { error } = await allDrop.run({ attempt: 3 });
  assert.equal(error?.code, 'DIGEST_BUILD_INCOMPLETE');
  assert.equal((await allDrop.read()).status, 'failed');
});

test('lines dropped by the schema stage that outnumber the kept lines make the call not ok, so the groups are not ok', opts, async t => {
  const w = await make(t, { gateway: { reply: payload => ({ ...respond(payload), lines: respond(payload).lines.slice(0, 1), lines_dropped: 3 }) } });
  await w.queue();
  const { error } = await w.run({ attempt: 3 });
  assert.equal(error?.code, 'DIGEST_BUILD_INCOMPLETE');
  assert.ok(w.stub.calls.length >= 9);
});

test('the build cap is clamped up to the gateway worst call so at least one call can start', opts, async t => {
  assert.equal(digestBuildMaxUsd({ POLICY_DIGEST_BUILD_MAX_USD: '0.1' }, 0.3), 0.3);
  assert.equal(digestBuildMaxUsd({ POLICY_DIGEST_BUILD_MAX_USD: '0.1' }, 0.02), 0.1);
  assert.equal(digestBuildMaxUsd({}, 0.9), 0.9);
  assert.equal(digestBuildMaxUsd({ POLICY_DIGEST_BUILD_MAX_USD: '9' }, 0.3), 2);
  const w = await make(t, { env: { POLICY_DIGEST_BUILD_MAX_USD: '0.1' }, gateway: { worst: 0.3 } });
  await w.queue();
  await w.run();
  assert.ok(w.stub.calls.length >= 1, 'a cap below the worst call still lets a call start');
});

test('failed calls that report real usage count toward the budget guard and the build stats', opts, async t => {
  const w = await make(t, { env: { POLICY_DIGEST_BUILD_MAX_USD: '0.15' }, gateway: { fail: () => ({ errorClass: 'schema', failedUsage: { costUsd: 0.03, inputTokens: 1000, outputTokens: 500 } }) } });
  await w.queue();
  const { error } = await w.run({ attempt: 3 });
  assert.equal(error?.code, 'DIGEST_BUILD_INCOMPLETE');
  assert.equal(w.stub.calls.length, 3, 'actual 0.09 plus the 0.08 worst call exceeds 0.15: the guard stops the third failure');
  const stored = await w.read();
  assert.equal(stored.buildStats.usd_micro, 90_000);
  assert.equal(stored.buildStats.tokens_in, 3000);
  assert.equal(stored.buildStats.tokens_out, 1500);
});

test('the dedupe key is short whatever the holding id length', opts, async t => {
  const w = await make(t, { holdingId: `h${'x'.repeat(95)}` });
  assert.equal((await w.queue()).queued, true);
  const job = await w.db.one('SELECT dedupe_key FROM job_queue WHERE kind = ?', [POLICY_DIGEST_JOB_KIND]);
  assert.match(job.dedupe_key, /^policy-digest:[0-9a-f]{24}:[0-9a-f]{32}$/);
});

test('cooldown: a dead job under the same key blocks a retry for 6 hours, then lifts', opts, async t => {
  const w = await make(t);
  await w.queue();
  await w.db.run(`UPDATE job_queue SET status = 'dead', locked_by = NULL, lease_expires_at = NULL, finished_at = now(), updated_at = now() WHERE kind = ?`, [POLICY_DIGEST_JOB_KIND]);
  assert.deepEqual(await w.queue(), { queued: false, reason: 'cooldown' });
  await w.db.run(`UPDATE job_queue SET updated_at = now() - interval '7 hours' WHERE kind = ?`, [POLICY_DIGEST_JOB_KIND]);
  assert.equal((await w.queue()).queued, true);
});

test('cooldown: a failed row with the same inputs blocks a retry for 6 hours, then lifts', opts, async t => {
  const okGroups = new Set(['G1', 'G2']);
  const w = await make(t, { gateway: { fail: payload => !okGroups.has(payload.group) } });
  await w.queue();
  assert.equal((await w.run({ attempt: 3 })).error?.code, 'DIGEST_BUILD_INCOMPLETE');
  assert.equal((await w.read()).status, 'failed');
  await w.db.run(`UPDATE job_queue SET status = 'succeeded', locked_by = NULL, lease_expires_at = NULL, finished_at = now() WHERE kind = ?`, [POLICY_DIGEST_JOB_KIND]);
  assert.deepEqual(await w.queue(), { queued: false, reason: 'cooldown' });
  await w.db.run(`UPDATE policy_digests SET updated_at = ?`, ['2020-01-01T00:00:00.000Z']);
  assert.equal((await w.queue()).queued, true);
});

test('fewer than three groups with a successful call is never stored, even with five groups "ok"', opts, async t => {
  // Only G1 and G2 have input; the other seven groups are empty and count as ok, but only two made a call.
  const w = await make(t, { texts: [PAGES[0], PAGES[1]] });
  await w.queue();
  assert.equal((await w.run()).error?.code, 'DIGEST_BUILD_INCOMPLETE');
  assert.equal(await w.row(), null);
});
