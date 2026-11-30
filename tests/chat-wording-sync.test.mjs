import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { at, insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { FSS_HANDOFF_JOB_KIND, FSS_PULL_JOB_KIND } from '../src/backend/services/fss-handoff-service.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';
import { WORDING_PENDING_TEXT, WORDING_UNAVAILABLE_TEXT } from '../src/features/insurance-rules/chat-answer.js';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';

// Chat sync point (ADR 0037 addendum): fssHandoff.expedite, insurerWording.readyFor and the bounded wait in a wording-question chat turn.
// Synthetic data only; no model provider (no chat grant, CHAT_MODEL_ENABLED off), no network. Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const VERSION = 'ver_sync_1';
const SECRET = 'synthetic-notice-secret-0123456789';
const PACK_LINE = 'Cataract surgery is covered up to the sum insured after a waiting period of 24 months.';
const ENV = { HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', FSS_HANDOFF_ENABLED: 'true', FSS_NOTICE_SECRET: SECRET, REFERENCE_DATA_BASE_URL: 'https://fss.example.invalid', REFERENCE_DATA_API_KEY: 'stub-key-not-real' };

const pack = versionId => ({
  packVersion: 'f'.repeat(64), product: { productId: 'prod_sync' }, version: { versionId },
  documents: [{ documentId: `doc_${versionId}`, sha256: 'd'.repeat(64), pages: [{ pageNumber: 7, pageSha256: 'a'.repeat(64) }] }],
  chunks: [{ id: `doc_${versionId}:p7:c0`, documentId: `doc_${versionId}`, pageNumber: 7, text: PACK_LINE }],
});

async function world(t, { env: override = {}, status = 'ready', confirmed = true, handoff = null } = {}) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  const events = [];
  const env = { ...ENV, ...override };
  const services = createBackendServices(db, { env, onWarn: event => events.push(event) });
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await handle.pool.query('UPDATE policy_holdings SET status = $1 WHERE id = $2', [status, holding.id]);
  if (confirmed) {
    await insert(handle.pool, 'policy_profiles', confirmed === 'draft'
      ? { id: 'profile-sync', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1' }
      : { id: 'profile-sync', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported',
        policy_name_enc: 'enc2.k1.AAAA.BBBB.CCCC', policy_name_state: 'reported', confirmation_source: 'user_statement', confirmed_at: at, confirmed_by_adult_id: a.adult });
    await handle.pool.query('UPDATE policy_holdings SET policy_profile_id = $1 WHERE id = $2', ['profile-sync', holding.id]);
  }
  // A handoff row in a given state (queued, then the signed-notice path of the repository).
  const openHandoff = async (state, versionId = null) => {
    const { handoff: row } = await services.fssHandoffs.queue({ householdId: a.household, holdingId: holding.id });
    if (state !== 'queued') await services.fssHandoffs.applyNotice({ requestId: row.requestId, fssHandoffId: 'h-sync-1', state, versionId });
    return row.requestId;
  };
  if (handoff) await openHandoff(handoff.state, handoff.versionId ?? null);
  const link = () => services.fssHandoffs.link({ householdId: a.household, holdingId: holding.id, productId: 'prod_sync', versionId: VERSION, matchedBy: 'uin', confidence: 'high' });
  const putPack = () => { const body = pack(VERSION); return services.referenceCache.put({ key: packCacheKey('pages', VERSION), body, signature: signatureFor(body) }); };
  const jobs = async kind => Number((await db.one('SELECT count(*) AS c FROM job_queue WHERE kind = ?', [kind])).c);
  const handoffRows = async () => Number((await db.one('SELECT count(*) AS c FROM fss_handoffs WHERE holding_id = ?', [holding.id])).c);
  // A pull job in a given state, keyed like the service's own (fss-pull:<requestId>); 'dead' is the terminal state after the attempt cap.
  const pullJob = async (requestId, status) => {
    await db.run(`INSERT INTO job_queue (id, kind, household_id, payload_json, dedupe_key, status, max_attempts, run_after, created_at, updated_at, locked_by, lease_expires_at, finished_at)
      VALUES (?, ?, ?, ?, ?, ?, 5, ?, ?, ?, ?, ?, ?)`,
    [`job-sync-${status}`, FSS_PULL_JOB_KIND, a.household, JSON.stringify({ holdingId: holding.id, requestId }), `fss-pull:${requestId}`, status, at, at, at,
      status === 'running' ? 'worker-sync' : null, status === 'running' ? '2099-01-01T00:00:00.000Z' : null, status === 'dead' ? at : null]);
  };
  const expedite = () => services.fssHandoff.expedite({ householdId: a.household, holdingId: holding.id });
  const turn = async (message, adultId = a.adult) => {
    const thread = (await services.chatV1.createThread({ principal: { adultId }, body: { household_id: a.household, holding_id: holding.id } })).thread;
    const out = [];
    const started = Date.now();
    const run = await services.chatV1.startTurn({ principal: { adultId }, threadId: thread.id, body: { message } });
    await run.run((event, data) => out.push([event, data]));
    return { out, ms: Date.now() - started };
  };
  return { ...fresh, a, services, holding, events, openHandoff, pullJob, link, putPack, jobs, handoffRows, expedite, turn, env };
}
const answerOf = out => out.find(([event]) => event === 'answer')[1];
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const QUESTION = 'Is cataract covered?';

test('expedite: a linked holding with a cached pack is ready', opts, async t => {
  const w = await world(t);
  await w.link(); await w.putPack();
  assert.equal(await w.expedite(), 'ready');
  assert.equal(await createInsurerWording({ fssHandoffs: w.services.fssHandoffs, referenceCache: w.services.referenceCache, holdingRepository: w.services.holdingPipelineRepository }).readyFor({ householdId: w.a.household, holdingIds: [w.holding.id] }), true);
  assert.equal(await w.jobs(FSS_HANDOFF_JOB_KIND), 0);
});

test('expedite: an accepted handoff is pending and no pull job is queued', opts, async t => {
  const w = await world(t, { handoff: { state: 'accepted' } });
  assert.equal(await w.expedite(), 'pending');
  assert.equal(await w.jobs(FSS_PULL_JOB_KIND), 0);
  assert.equal(await w.handoffRows(), 1);
});

test('expedite: a matched handoff with no live pull job is final and queues no pull job (chat never queues a pull)', opts, async t => {
  const w = await world(t, { handoff: { state: 'matched', versionId: VERSION } });
  assert.equal(await w.expedite(), 'final');
  assert.equal(await w.jobs(FSS_PULL_JOB_KIND), 0);
  assert.equal(await w.expedite(), 'final');
  assert.equal(await w.jobs(FSS_PULL_JOB_KIND), 0, 'a repeat still queues nothing');
  assert.equal(await w.jobs(FSS_HANDOFF_JOB_KIND), 0);
});

test('expedite: a matched handoff with a live pull job is pending and the job count stays one', opts, async t => {
  for (const status of ['queued', 'running']) {
    const w = await world(t, { handoff: { state: 'matched', versionId: VERSION } });
    const requestId = (await w.db.one('SELECT request_id FROM fss_handoffs WHERE holding_id = ?', [w.holding.id])).request_id;
    await w.pullJob(requestId, status);
    assert.equal(await w.jobs(FSS_PULL_JOB_KIND), 1);
    assert.equal(await w.expedite(), 'pending', status);
    assert.equal(await w.expedite(), 'pending', status);
    assert.equal(await w.jobs(FSS_PULL_JOB_KIND), 1, 'chat adds no job');
  }
});

test('expedite: a dead-lettered pull job is final and no new job is queued (no retry-cap bypass)', opts, async t => {
  const w = await world(t, { handoff: { state: 'matched', versionId: VERSION } });
  const requestId = (await w.db.one('SELECT request_id FROM fss_handoffs WHERE holding_id = ?', [w.holding.id])).request_id;
  await w.pullJob(requestId, 'dead');
  assert.equal(await w.expedite(), 'final');
  assert.equal(await w.expedite(), 'final');
  assert.equal(await w.jobs(FSS_PULL_JOB_KIND), 1, 'only the dead job exists');
  assert.equal(Number((await w.db.one(`SELECT count(*) AS c FROM job_queue WHERE kind = ? AND status IN ('queued', 'running')`, [FSS_PULL_JOB_KIND])).c), 0);
});

test('expedite: another household cannot expedite or see this holding, and nothing is queued', opts, async t => {
  const w = await world(t, { handoff: { state: 'accepted' } });
  const b = await seedWorld(w.handle.pool, 'b');
  assert.equal(await w.services.fssHandoff.expedite({ householdId: b.household, holdingId: w.holding.id }), 'off');
  assert.equal(await w.handoffRows(), 1);
  assert.equal(await w.jobs(FSS_HANDOFF_JOB_KIND), 0);
  assert.equal(await w.jobs(FSS_PULL_JOB_KIND), 0);
});

test('expedite: a revoked document consent is off and queues nothing', opts, async t => {
  const w = await world(t);
  await w.db.run('UPDATE consent_grants SET revoked_at = ? WHERE id = ?', [at, w.a.consent]);
  assert.equal(await w.expedite(), 'off');
  assert.equal(await w.handoffRows(), 0);
  assert.equal(await w.jobs(FSS_HANDOFF_JOB_KIND), 0);
});

test('expedite: a latest no_match handoff is final and adds no row', opts, async t => {
  const w = await world(t, { handoff: { state: 'no_match' } });
  assert.equal(await w.handoffRows(), 1);
  assert.equal(await w.expedite(), 'final');
  assert.equal(await w.handoffRows(), 1);
  assert.equal(await w.jobs(FSS_HANDOFF_JOB_KIND), 0);
  assert.equal(await w.jobs(FSS_PULL_JOB_KIND), 0);
});

test('expedite: no handoff and a confirmed product queues one handoff row and one job; an unconfirmed holding is off', opts, async t => {
  const w = await world(t);
  assert.equal(await w.handoffRows(), 0);
  assert.equal(await w.expedite(), 'queued');
  assert.equal(await w.handoffRows(), 1);
  assert.equal(await w.jobs(FSS_HANDOFF_JOB_KIND), 1);
  assert.equal(await w.expedite(), 'pending', 'the open row is now pending, nothing more is queued');
  assert.equal(await w.handoffRows(), 1);
  assert.equal(await w.jobs(FSS_HANDOFF_JOB_KIND), 1);

  const none = await world(t, { confirmed: false });
  assert.equal(await none.expedite(), 'off');
  assert.equal(await none.handoffRows(), 0);
  assert.equal(await none.jobs(FSS_HANDOFF_JOB_KIND), 0);
  const early = await world(t, { status: 'insurer_pending' });
  assert.equal(await early.expedite(), 'off');
  assert.equal(await early.handoffRows(), 0);
});

test('expedite: FSS_HANDOFF_ENABLED not true is off', opts, async t => {
  const w = await world(t, { env: { FSS_HANDOFF_ENABLED: 'false' } });
  assert.equal(await w.expedite(), 'off');
  assert.equal(await w.handoffRows(), 0);
  assert.equal(await w.jobs(FSS_HANDOFF_JOB_KIND), 0);
});

test('chat turn: the pack lands during the wait, so the answer is built from the insurer lines', opts, async t => {
  const w = await world(t, { env: { CHAT_WORDING_WAIT_MS: '5000', CHAT_TURN_DEADLINE_MS: '30000' }, handoff: { state: 'accepted' } });
  const landing = wait(1000).then(async () => { await w.link(); await w.putPack(); });
  const { out, ms } = await w.turn(QUESTION);
  await landing;
  const answer = answerOf(out);
  assert.ok(answer.answer.includes('waiting period of 24 months'), answer.answer);
  assert.ok(!answer.answer.includes(WORDING_PENDING_TEXT));
  assert.ok(!/don'?t say|could not find/i.test(answer.answer), answer.answer);
  assert.equal(answer.answer_source, 'deterministic');
  assert.ok(ms >= 900 && ms < 10000, `waited about the landing time, took ${ms} ms`);
  assert.deepEqual(w.events.filter(e => e?.event === 'chat_wording_wait').map(e => e.outcome), ['ready']);
});

test('chat turn: the pack never lands, so the still-fetching answer is served within the wait', opts, async t => {
  const w = await world(t, { env: { CHAT_WORDING_WAIT_MS: '1000', CHAT_TURN_DEADLINE_MS: '30000' }, handoff: { state: 'accepted' } });
  const { out, ms } = await w.turn(QUESTION);
  const answer = answerOf(out);
  assert.ok(answer.answer.includes(WORDING_PENDING_TEXT), answer.answer);
  assert.ok(!/don'?t say|could not find|did not find/i.test(answer.answer), answer.answer);
  assert.equal(out.at(-1)[0], 'done');
  assert.ok(ms >= 900 && ms < 5000, `turn took ${ms} ms`);
  assert.deepEqual(w.events.filter(e => e?.event === 'chat_wording_wait').map(e => e.outcome), ['timeout']);
});

test('chat turn: a no_match handoff does not wait and gives the normal not-found wording', opts, async t => {
  const w = await world(t, { env: { CHAT_WORDING_WAIT_MS: '5000', CHAT_TURN_DEADLINE_MS: '30000' }, handoff: { state: 'no_match' } });
  const { out, ms } = await w.turn(QUESTION);
  const answer = answerOf(out);
  assert.ok(ms < 1000, `no wait, took ${ms} ms`);
  assert.ok(!answer.answer.includes(WORDING_PENDING_TEXT), answer.answer);
  assert.match(answer.answer, /could not find|did not find|not find/i);
  assert.equal(w.events.filter(e => e?.event === 'chat_wording_wait').length, 0);
});

test('chat turn: a stored fact that answers the topic does no expedite and no wait', opts, async t => {
  const w = await world(t, { env: { CHAT_WORDING_WAIT_MS: '5000', CHAT_TURN_DEADLINE_MS: '30000' }, handoff: { state: 'accepted' } });
  await insert(w.handle.pool, 'consent_grants', { id: 'cr-sync', household_id: w.a.household, subject_adult_id: w.a.adult, purpose: 'coverage_reconstruction' });
  await w.services.memoryFacts.insertFact({
    householdId: w.a.household, holdingId: w.holding.id, factKey: 'room_rent_limit', tier: 'ida_wording', status: 'reviewed_reference', value: { value: { amountMinor: 500_000 }, alternatives: [] }, consentGrantId: 'cr-sync',
    provenance: { sourceDocumentId: w.a.document }, referenceRef: { refId: 'ref-1', cacheKey: 'cache-1', version: '1', quote: 'as published' },
  });
  const before = [await w.jobs(FSS_HANDOFF_JOB_KIND), await w.jobs(FSS_PULL_JOB_KIND), await w.handoffRows()];
  const { out, ms } = await w.turn('How much room rent does my policy allow per day?');
  const answer = answerOf(out);
  assert.match(answer.answer, /5,000/);
  assert.ok(!answer.answer.includes(WORDING_PENDING_TEXT));
  assert.ok(ms < 1000, `no wait, took ${ms} ms`);
  assert.deepEqual([await w.jobs(FSS_HANDOFF_JOB_KIND), await w.jobs(FSS_PULL_JOB_KIND), await w.handoffRows()], before);
  assert.equal(w.events.filter(e => e?.event === 'chat_wording_wait').length, 0);
});

test('chat turn: a confirmed plan awaiting the insurer pack is never told to confirm the plan', opts, async t => {
  const w = await world(t, { status: 'product_reported', env: { CHAT_WORDING_WAIT_MS: '1000', CHAT_TURN_DEADLINE_MS: '30000' }, handoff: { state: 'accepted' } });
  const { out } = await w.turn(QUESTION);
  const answer = answerOf(out);
  assert.ok(!/not confirmed which plan/i.test(answer.answer), answer.answer);
  assert.ok(answer.answer.includes(WORDING_PENDING_TEXT), answer.answer);
});

// The confirm-plan sentence was once dropped by the answer guard (medical_diagnosis false positive on "you have"); it is reworded now
// (insurance-rules/chat-answer.js, awaitingPlan). These tests still pin what is observable: with an OPEN handoff that would otherwise make
// the turn wait and answer WORDING_PENDING_TEXT, an unconfirmed plan is awaiting: no wait, no pending text, nothing queued.
test('chat turn: an unconfirmed plan (no profile on the holding) is awaiting, not pending: no wait, no pending text', opts, async t => {
  const w = await world(t, { status: 'product_reported', confirmed: false, env: { CHAT_WORDING_WAIT_MS: '5000', CHAT_TURN_DEADLINE_MS: '30000' }, handoff: { state: 'accepted' } });
  const jobsBefore = [await w.jobs(FSS_HANDOFF_JOB_KIND), await w.jobs(FSS_PULL_JOB_KIND), await w.handoffRows()];
  const { out, ms } = await w.turn(QUESTION);
  const answer = answerOf(out);
  assert.ok(!answer.answer.includes(WORDING_PENDING_TEXT), answer.answer);
  assert.match(answer.answer, /not confirmed which plan/i, 'the confirm-plan text reaches the person (the guard does not drop it)');
  assert.ok(ms < 1500, `no wait, took ${ms} ms`);
  assert.equal(w.events.filter(e => e?.event === 'chat_wording_wait').length, 0);
  assert.deepEqual([await w.jobs(FSS_HANDOFF_JOB_KIND), await w.jobs(FSS_PULL_JOB_KIND), await w.handoffRows()], jobsBefore);
});

test('chat turn: a profile that exists but is not confirmed (confirmed_at NULL) is awaiting too', opts, async t => {
  const w = await world(t, { status: 'product_reported', confirmed: 'draft', env: { CHAT_WORDING_WAIT_MS: '5000', CHAT_TURN_DEADLINE_MS: '30000' }, handoff: { state: 'accepted' } });
  const { out, ms } = await w.turn(QUESTION);
  assert.ok(!answerOf(out).answer.includes(WORDING_PENDING_TEXT));
  assert.match(answerOf(out).answer, /not confirmed which plan/i);
  assert.ok(ms < 1500, `no wait, took ${ms} ms`);
  assert.equal(w.events.filter(e => e?.event === 'chat_wording_wait').length, 0);
});

test('chat turn: a non-owner member creates no handoff or job and does not wait', opts, async t => {
  const w = await world(t, { env: { CHAT_WORDING_WAIT_MS: '5000', CHAT_TURN_DEADLINE_MS: '30000' } });
  await insert(w.handle.pool, 'adult_users', { id: 'adult-m' });
  await insert(w.handle.pool, 'household_roles', { id: 'role-m', household_id: w.a.household, adult_user_id: 'adult-m', role: 'member' });
  const { out, ms } = await w.turn(QUESTION, 'adult-m');
  assert.ok(answerOf(out), 'the turn still answers');
  assert.ok(ms < 3000, `no wait, took ${ms} ms`);
  assert.ok(!answerOf(out).answer.includes(WORDING_PENDING_TEXT));
  assert.equal(await w.handoffRows(), 0);
  assert.equal(await w.jobs(FSS_HANDOFF_JOB_KIND), 0);
  assert.equal(w.events.filter(e => e?.event === 'chat_wording_wait').length, 0);
});

test('chat turn: a turn deadline close to the reserve ends the wait early and still answers', opts, async t => {
  const w = await world(t, { env: { CHAT_WORDING_WAIT_MS: '60000', CHAT_TURN_DEADLINE_MS: '13000' }, handoff: { state: 'accepted' } });
  const { out, ms } = await w.turn(QUESTION);
  const answer = answerOf(out);
  assert.ok(answer.answer.includes(WORDING_PENDING_TEXT), answer.answer);
  assert.equal(out.at(-1)[0], 'done');
  assert.ok(ms < 3500, `wait capped by the deadline reserve, took ${ms} ms`);
});

// Registry failure (plan T3.6, K13): when the insurer's wording cannot be asked for at all, the turn gives one fixed state line, never a false
// "could not find" and never an insurer hedge. Every other `off` and `final` keeps today's answer; pending and queued keep the still-fetching text.
const UNAVAILABLE_EVENTS = w => w.events.filter(e => e?.event === 'chat_wording_unavailable').map(e => e.reason);
const noHedge = text => assert.ok(!/could not find|did not find|check with your insurer/i.test(text), text);

test('registry failure: the hand-off is disabled, so the fixed line answers, status unknown, with a coded reason and no job', opts, async t => {
  const w = await world(t, { env: { FSS_HANDOFF_ENABLED: 'false', CHAT_WORDING_WAIT_MS: '5000', CHAT_TURN_DEADLINE_MS: '30000' } });
  const { out, ms } = await w.turn(QUESTION);
  const answer = answerOf(out);
  assert.equal(answer.answer, WORDING_UNAVAILABLE_TEXT);
  assert.equal(answer.status, 'unknown');
  assert.equal(answer.card.answer, WORDING_UNAVAILABLE_TEXT, 'the guard released the card, so the person sees the line');
  noHedge(answer.answer);
  assert.ok(ms < 1500, `no wait, took ${ms} ms`);
  assert.deepEqual(UNAVAILABLE_EVENTS(w), ['handoff_disabled']);
  assert.equal(w.events.filter(e => e?.event === 'chat_wording_wait').length, 0);
  assert.equal(await w.handoffRows(), 0);
  assert.equal(await w.jobs(FSS_HANDOFF_JOB_KIND), 0);
});

test('registry failure: expedite throws, so the fixed line answers with its own reason', opts, async t => {
  const w = await world(t, { env: { CHAT_WORDING_WAIT_MS: '5000', CHAT_TURN_DEADLINE_MS: '30000' } });
  w.services.fssHandoffs.forHolding = async () => { throw new Error('synthetic repository failure'); };
  const { out, ms } = await w.turn(QUESTION);
  const answer = answerOf(out);
  assert.equal(answer.answer, WORDING_UNAVAILABLE_TEXT);
  assert.equal(answer.status, 'unknown');
  noHedge(answer.answer);
  assert.ok(ms < 1500, `no wait, took ${ms} ms`);
  assert.deepEqual(UNAVAILABLE_EVENTS(w), ['expedite_error']);
});

test('registry failure: the hand-off service is absent, so the fixed line answers', async () => {
  const chat = createOfflineChat({ mode: 'off', pack: null });
  const { answer, error } = await chat.ask('Is the sum insured restored after a claim?');
  assert.equal(error, null);
  assert.equal(answer.answer, WORDING_UNAVAILABLE_TEXT);
  assert.equal(answer.status, 'unknown');
  noHedge(answer.answer);
});

test('registry failure: an off from revoked consent keeps today\'s answer, not the fixed line', opts, async t => {
  const w = await world(t, { env: { CHAT_WORDING_WAIT_MS: '5000', CHAT_TURN_DEADLINE_MS: '30000' } });
  await w.db.run('UPDATE consent_grants SET revoked_at = ? WHERE id = ?', [at, w.a.consent]);
  assert.equal(await w.expedite(), 'off');
  const { out } = await w.turn(QUESTION);
  const answer = answerOf(out);
  assert.notEqual(answer.answer, WORDING_UNAVAILABLE_TEXT, answer.answer);
  assert.ok(!answer.answer.includes(WORDING_PENDING_TEXT), answer.answer);
  assert.deepEqual(UNAVAILABLE_EVENTS(w), []);
});

test('registry failure: a final hand-off (no match) keeps today\'s not-found answer without the hedge tail', opts, async t => {
  const w = await world(t, { env: { CHAT_WORDING_WAIT_MS: '5000', CHAT_TURN_DEADLINE_MS: '30000' }, handoff: { state: 'no_match' } });
  const { out } = await w.turn(QUESTION);
  const answer = answerOf(out);
  assert.notEqual(answer.answer, WORDING_UNAVAILABLE_TEXT);
  assert.match(answer.answer, /could not find|did not find|not find/i);
  assert.ok(!/check with your insurer/i.test(answer.answer), answer.answer);
  assert.deepEqual(UNAVAILABLE_EVENTS(w), []);
});

test('registry failure: a queued fetch keeps the still-fetching text, and a ready pack gives the normal answer', opts, async t => {
  const queued = await world(t, { env: { CHAT_WORDING_WAIT_MS: '1000', CHAT_TURN_DEADLINE_MS: '30000' } });
  const first = answerOf((await queued.turn(QUESTION)).out);
  assert.ok(first.answer.includes(WORDING_PENDING_TEXT), first.answer);
  assert.deepEqual(UNAVAILABLE_EVENTS(queued), []);

  const ready = await world(t, { env: { CHAT_WORDING_WAIT_MS: '1000', CHAT_TURN_DEADLINE_MS: '30000' }, handoff: { state: 'accepted' } });
  await ready.link(); await ready.putPack();
  const normal = answerOf((await ready.turn(QUESTION)).out);
  assert.ok(normal.answer.includes('waiting period of 24 months'), normal.answer);
  assert.deepEqual(UNAVAILABLE_EVENTS(ready), []);
});
