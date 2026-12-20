import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { at, insert, seedWorld, hex } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { ProviderCallRepository, ClauseRepository } from '../src/backend/repositories/index.js';
import { HoldingMemberRepository } from '../src/backend/repositories/holding-member-repository.js';
import { PolicyDigestRepository } from '../src/backend/repositories/policy-digest-repository.js';
import { eraseMemoryForConsentGrant } from '../src/backend/repositories/memory-erasure.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createDigestRetrieval, selectDigestLines } from '../src/backend/services/digest-retrieval.js';
import { createModelRouter } from '../src/integrations/index.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { INSURER_AND_OWN_SOURCE_LINE, INSURER_SOURCE_LINE, DIGEST_INSURER_MODEL_LABEL, DIGEST_OWN_MODEL_LABEL } from '../src/backend/services/chat-v1-service.js';
import { OWN_DOCUMENT_CLAIM } from '../src/features/chat-answer-guard/own-document-claim.js';
import { OWN_DOCUMENT_CLAIM as VALIDATOR_CLAIM } from '../src/features/policy-digest/line-validator.js';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';

// Chat read path of the policy digest (spec D, slice S7): a digest line answers where code has not, with the right framing, sources and
// evidence; every other case falls back to today's path. Synthetic data only; the model is a local stub that records every prompt.
// Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const VERSION = 'ver_dg_1';
const QUESTION = 'What is the waiting period for cataract surgery?';
const ENV = {
  HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', CHAT_DIGEST_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic',
  ANTHROPIC_API_KEY: 'test-key-not-real', ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15',
  ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
};
const OWN_QUOTE = 'Cataract surgery has a waiting period of 24 months.';
const INS_QUOTE = 'Cataract is covered after a waiting period of 24 months of continuous coverage.';
const ROOM_QUOTE = 'Room rent is limited to INR 5,000 per day for a single private room.';
const KNEE_QUOTE = 'Knee surgery is covered up to INR 150000 per policy year after the waiting period.';
const LINE_OWN = 'dl_00000000000000a1';
const LINE_INS = 'dl_00000000000000b2';
const LINE_ROOM = 'dl_00000000000000c3';
const LINE_KNEE = 'dl_00000000000000d4';
const lineOf = (w, over) => ({ id: LINE_OWN, section: 'waiting', sub: 'specific', topic: 'specific_waiting', source: 'own_pdf', sourceRef: 'op:abc:0', documentId: w.document, versionId: null, page: 3, quote: OWN_QUOTE, statement: 'Cataract surgery has a 24 month waiting period.', status: 'extracted_unverified', ...over });
const insurerLine = over => ({ id: LINE_INS, section: 'waiting', sub: 'specific', topic: 'specific_waiting', source: 'insurer_wording', sourceRef: 'ip:doc_dg:5', documentId: 'doc_dg', versionId: VERSION, page: 5, quote: INS_QUOTE, statement: 'Cataract is covered after 24 months of continuous coverage.', status: 'extracted_unverified', ...over });
const roomLine = w => lineOf(w, { id: LINE_ROOM, section: 'room_icu', sub: null, topic: 'room_rent_limit', page: 4, quote: ROOM_QUOTE, statement: 'Room rent is limited to 5,000 per day for a single private room.' });
const packBody = { packVersion: 'f'.repeat(64), product: { productId: 'prod_dg' }, version: { versionId: VERSION }, documents: [{ documentId: 'doc_dg', sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }], chunks: [{ id: 'doc_dg:p1:c0', documentId: 'doc_dg', pageNumber: 1, text: 'Cataract surgery is covered after a waiting period of 24 months of continuous coverage as printed in this wording.' }] };

// script({ facts, call, prompt }) returns the model output; a digest prompt is one that carries a digest slot label.
const agent = (sent, script) => settings => ({
  async generate({ prompt }) {
    sent.push(`${settings.instructions}\n${prompt}`);
    const facts = parseRenderedReference(prompt).payload.facts ?? [];
    return { output: await script({ facts, call: sent.length, prompt }), totalUsage: { inputTokens: 100, outputTokens: 20 } };
  },
});
const ids = (facts, ...needles) => facts.filter(fact => needles.some(needle => JSON.stringify(fact.value).includes(needle))).map(fact => fact.fact_id);
const answerWith = (answer, ...needles) => ({ facts }) => ({ ...V6_FIELDS, status: 'extracted_unverified', answer, factsUsed: ids(facts, ...needles) });
const UNKNOWN = { ...V6_FIELDS, status: 'unknown', answer: 'No model answer.', factsUsed: [] };
const isDigestPrompt = prompt => prompt.includes('Policy summary line');

async function scenario(t, { lines = null, script = () => UNKNOWN, env: override = {}, digest = {}, budgetUsd = 1, printed = true } = {}) {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  a.coverageGrant = 'cr-a';
  await insert(handle.pool, 'consent_grants', { id: a.coverageGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-a-anthropic', consent_grant_id: a.coverageGrant, resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient: 'anthropic' });
  const env = { ...ENV, ...override };
  const sent = [];
  const events = [];
  const gateway = createChatModelGateway({
    env, router: createModelRouter({ env }), providerCalls: new ProviderCallRepository(db), budgetFor: createHouseholdDayBudget({ maxUsd: budgetUsd }),
    loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent: agent(sent, (...args) => script(...args)),
  });
  const services = createBackendServices(db, { env, modelGateway: gateway, onWarn: event => events.push(event) });
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  // A read household: the holding has one printed member, so the privacy gate does not refuse its own-PDF text (A-F1 #655).
  if (printed) {
    await new HoldingMemberRepository(db, { households: services.households, columnCrypto: services.columnCrypto }).replaceRead({ householdId: a.household, holdingId: holding.id, documentId: a.document, consentGrantId: a.consent,
      members: [{ rowKey: 'row-0', printedName: 'OWNER PLACEHOLDER', relationPrinted: 'self', listedConditions: null, insuredSince: null, page: 1, blockIndex: 0 }] });
  }
  await insert(handle.pool, 'policy_profiles', { id: 'profile-dg', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported',
    policy_name_enc: 'enc2.k1.AAAA.BBBB.CCCC', policy_name_state: 'reported', confirmation_source: 'user_statement', confirmed_at: at, confirmed_by_adult_id: a.adult });
  await handle.pool.query('UPDATE policy_holdings SET policy_profile_id = $1 WHERE id = $2', ['profile-dg', holding.id]);
  await services.fssHandoffs.link({ householdId: a.household, holdingId: holding.id, productId: 'prod_dg', versionId: VERSION, matchedBy: 'uin', confidence: 'high' });
  await services.referenceCache.put({ key: packCacheKey('pages', VERSION), body: packBody, signature: signatureFor(packBody) });
  const repo = new PolicyDigestRepository(db);
  const seed = async (rows, over = {}) => repo.upsertDigest({
    householdId: a.household, holdingId: holding.id, status: 'ready', digestMd: '# Policy digest\n', lineIndex: rows, sourceFingerprint: hex('a'), fssVersionId: VERSION, packSignature: hex('b'),
    ownDocumentIds: [a.document], ownConsentGrantIds: [a.consent], modelConsentGrantId: a.coverageGrant, promptVersion: 'policy-digest-v1', modelId: 'model-x',
    sectionsBuilt: ['waiting', 'room_icu'], lineIds: (rows ?? []).map(row => row.id), buildStats: { calls: 1 }, now: '2026-11-24T10:00:00.000Z', ...digest, ...over,
  });
  if (lines !== false) await seed(lines ?? [lineOf(a), insurerLine()]);
  const turn = async (message = QUESTION, body = {}) => {
    const thread = (await services.chatV1.createThread({ principal: { adultId: a.adult }, body: { household_id: a.household, holding_id: holding.id } })).thread;
    const out = [];
    const run = await services.chatV1.startTurn({ principal: { adultId: a.adult }, threadId: thread.id, body: { message, ...body } });
    await run.run((event, data) => out.push([event, data]));
    return out;
  };
  return { ...fresh, a, sent, events, holding, services, repo, seed, turn, env };
}
const answerOf = out => out.find(([event]) => event === 'answer')[1];
const metaOf = out => out.find(([event]) => event === 'meta')[1];
const digestPrompts = s => s.sent.filter(isDigestPrompt);

test('served, mixed: cites digest lines, source ids and kinds, tier, framing, one call, trace ids, meta fields', opts, async t => {
  const s = await scenario(t, { script: ctx => (isDigestPrompt(ctx.prompt) ? answerWith('Cataract surgery has a 24 month waiting period.', OWN_QUOTE, INS_QUOTE)(ctx) : UNKNOWN) });
  const out = await s.turn();
  const answer = answerOf(out);
  const meta = metaOf(out);
  assert.equal(answer.answer_source, 'model', answer.model_status);
  assert.equal(answer.status, 'evidence_found');
  assert.deepEqual([meta.retrieval_mode, meta.fallback_reason, meta.model_calls], ['digest', null, 1]);
  assert.equal(s.sent.length, 1, 'one model call');
  assert.ok(s.sent[0].includes(DIGEST_OWN_MODEL_LABEL) && s.sent[0].includes(DIGEST_INSURER_MODEL_LABEL), 'both labels in the prompt');
  // Framing: own and insurer lines give the combined source line.
  assert.ok(answer.answer.includes(INSURER_AND_OWN_SOURCE_LINE), answer.answer);
  const own = answer.sources.find(item => item.source_id === `digest:${LINE_OWN}`);
  const ins = answer.sources.find(item => item.source_id === `digest:${LINE_INS}`);
  assert.deepEqual([own.kind, own.document_id, own.page, own.quote], ['wording', s.a.document, 3, OWN_QUOTE]);
  assert.deepEqual([ins.kind, ins.tier, ins.page, ins.document_id, ins.quote], ['insurer_wording', 'insurer_wording', 5, 'doc_dg', INS_QUOTE]);
  assert.ok(answer.sources.every(item => !item.quote || item.quote.length <= 160));
  assert.equal(answer.card.sources.find(item => item.tier === 'ida_wording').quote, INS_QUOTE, 'card tier explicit, evidence is the verbatim quote');
  // Trace: the ids sent, under the stored mode (the table CHECK of migration 054 has no digest value).
  const trace = await s.db.one('SELECT mode, chunk_ids FROM retrieval_traces WHERE household_id = ?', [s.a.household]);
  assert.deepEqual([...trace.chunk_ids].sort(), [`digest:${LINE_INS}`, `digest:${LINE_OWN}`].sort());
  assert.notEqual(trace.mode, 'digest');
});

test('served, insurer only: the insurer source line, never the household document', opts, async t => {
  const s = await scenario(t, { lines: false, script: ctx => (isDigestPrompt(ctx.prompt) ? answerWith('The plan wording sets a 24 month waiting period.', INS_QUOTE)(ctx) : UNKNOWN) });
  await s.seed([insurerLine()]);
  const answer = answerOf(await s.turn());
  assert.equal(answer.answer_source, 'model', answer.model_status);
  assert.ok(answer.answer.includes(INSURER_SOURCE_LINE) && !answer.answer.includes(INSURER_AND_OWN_SOURCE_LINE), answer.answer);
  assert.deepEqual(answer.sources.map(item => item.kind), ['insurer_wording']);
});

test('served, own only: no insurer framing', opts, async t => {
  const s = await scenario(t, { lines: false, script: ctx => (isDigestPrompt(ctx.prompt) ? answerWith('The document sets a 24 month waiting period.', OWN_QUOTE)(ctx) : UNKNOWN) });
  await s.seed([lineOf(s.a)]);
  const answer = answerOf(await s.turn());
  assert.equal(answer.answer_source, 'model', answer.model_status);
  assert.ok(!answer.answer.includes(INSURER_SOURCE_LINE) && !answer.answer.includes(INSURER_AND_OWN_SOURCE_LINE), answer.answer);
  assert.deepEqual(answer.sources.map(item => item.kind), ['wording']);
});

test('A-F1 own digest line of a holding with no printed member never reaches a model request, and the turn still answers', opts, async t => {
  const s = await scenario(t, { lines: false, printed: false, script: ctx => (isDigestPrompt(ctx.prompt) ? answerWith('The document sets a 24 month waiting period.', OWN_QUOTE)(ctx) : UNKNOWN) });
  const own = lineOf(s.a);
  await s.seed([own]);
  const out = await s.turn();
  assert.ok(answerOf(out), 'the turn still answers (a code answer is fine)');
  assert.ok(s.sent.length >= 1, 'a model request was made, so the absence check is not vacuous');
  assert.ok(s.sent.every(request => !request.includes(OWN_QUOTE) && !request.includes(own.statement)), 'the own digest line text is in no model request');
});

test('fallback no_digest: a stale stored version is never served', opts, async t => {
  const s = await scenario(t, { digest: { fssVersionId: 'ver_other' } });
  const out = await s.turn();
  assert.equal(metaOf(out).fallback_reason, 'no_digest');
  assert.notEqual(metaOf(out).retrieval_mode, 'digest');
  assert.equal(digestPrompts(s).length, 0, 'no digest line reached a prompt');
});

test('fallback no_digest: no row at all, and a failed row', opts, async t => {
  const none = await scenario(t, { lines: false });
  assert.equal(metaOf(await none.turn()).fallback_reason, 'no_digest');
  const failed = await scenario(t, { lines: false });
  await failed.seed(null, { status: 'failed', digestMd: null, lineIndex: null });
  assert.equal(metaOf(await failed.turn()).fallback_reason, 'no_digest');
});

test('fallback not_attempted: a turn answered before the digest step never looked the digest up', opts, async t => {
  const s = await scenario(t, {});
  const out = await s.turn('Which medicine should I take for fever?');
  assert.equal(metaOf(out).fallback_reason, 'not_attempted');
  assert.equal(digestPrompts(s).length, 0);
});

test('fallback no_lines: a partial digest whose relevant section is not built', opts, async t => {
  const s = await scenario(t, { lines: false });
  await s.seed([roomLine(s.a)], { status: 'partial', sectionsBuilt: ['room_icu'] });
  const out = await s.turn();
  assert.equal(metaOf(out).fallback_reason, 'no_lines');
  assert.equal(digestPrompts(s).length, 0);
});

test('fallback unknown: the model says unknown over present lines; the fallback call runs; two calls at most', opts, async t => {
  const s = await scenario(t);
  const out = await s.turn();
  const meta = metaOf(out);
  assert.deepEqual([meta.retrieval_mode === 'digest', meta.fallback_reason], [false, 'unknown']);
  assert.equal(digestPrompts(s).length, 1);
  assert.ok(s.sent.length <= 2);
  assert.equal(meta.model_calls, s.sent.length);
  assert.equal(s.sent.length, 2, 'digest call plus the fallback call (the insurer wording line reaches it)');
  assert.ok(!isDigestPrompt(s.sent[1]), 'the second call is today\'s path, with no digest line');
});

test('fallback deadline: past the reserve the fallback model call is skipped', opts, async t => {
  const s = await scenario(t, { env: { CHAT_TURN_DEADLINE_MS: '14000' }, script: async () => { await new Promise(resolve => setTimeout(resolve, 2600)); return UNKNOWN; } });
  const out = await s.turn();
  assert.equal(metaOf(out).fallback_reason, 'deadline');
  assert.equal(s.sent.length, 1, 'only the digest call');
  assert.equal(metaOf(out).model_calls, 1);
  assert.equal(answerOf(out).answer_source, 'deterministic');
});

test('fallback guard: a released-by-model answer the card guard drops goes to the fallback path', opts, async t => {
  const s = await scenario(t, { script: ctx => (isDigestPrompt(ctx.prompt) ? answerWith('You should switch to a plan with a 24 month waiting period.', OWN_QUOTE)(ctx) : UNKNOWN) });
  const out = await s.turn();
  assert.equal(metaOf(out).fallback_reason, 'guard');
  assert.equal(s.sent.length, 2);
  assert.ok(!/You should switch/.test(answerOf(out).answer), 'the dropped text is not served');
  // F1: the digest drop is logged like the fallback drop: event name and failed check ids only.
  const dropped = s.events.filter(event => event.event === 'chat_answer_dropped');
  assert.ok(dropped.length >= 1 && dropped.every(event => Array.isArray(event.checks) && event.checks.length > 0), JSON.stringify(s.events));
});

test('fallback rests_on_nothing: insurer-only lines called "your policy"', opts, async t => {
  const claim = await scenario(t, { lines: false, script: ctx => (isDigestPrompt(ctx.prompt) ? answerWith('Your policy has a 24 month waiting period.', INS_QUOTE)(ctx) : UNKNOWN) });
  await claim.seed([insurerLine()]);
  const out = await claim.turn();
  assert.equal(metaOf(out).fallback_reason, 'rests_on_nothing');
  assert.ok(!/Your policy has a 24 month/.test(answerOf(out).answer));
});

test('procedure planning: digest lines are context only, plan numbers come from code and match the flag-off turn', opts, async t => {
  const body = { procedure: { planned_date: '2026-01-20', estimated_cost_inr: 250000, room_rent_per_day_inr: 8000, stay_days: 3 } };
  const message = 'We are planning a knee surgery soon';
  const on = await scenario(t, { lines: false, script: ctx => (isDigestPrompt(ctx.prompt) ? answerWith('Knee surgery is covered up to 150000 per policy year.', KNEE_QUOTE)(ctx) : UNKNOWN) });
  await on.seed([lineOf(on.a, { id: LINE_KNEE, section: 'sublimits', sub: null, topic: 'procedure_sublimit', quote: KNEE_QUOTE, statement: 'Knee surgery is covered up to 150000 per policy year.' })], { sectionsBuilt: ['sublimits'] });
  const onAnswer = answerOf(await on.turn(message, body));
  const off = await scenario(t, { lines: false, env: { CHAT_DIGEST_ENABLED: '' } });
  const offAnswer = answerOf(await off.turn(message, body));
  assert.equal(onAnswer.intent, 'procedure_planning');
  assert.equal(onAnswer.answer_source, 'model', onAnswer.model_status);
  assert.deepEqual(onAnswer.computed, offAnswer.computed, 'the plan is code and does not read the digest');
  assert.ok(JSON.stringify(onAnswer.computed).indexOf('150000') === -1 && JSON.stringify(onAnswer.computed).indexOf('1,50,000') === -1);
  assert.deepEqual(onAnswer.facts_used, [], 'digest lines never become facts');
  assert.equal(Number((await on.db.one('SELECT count(*) AS n FROM memory_chunks WHERE household_id = ?', [on.a.household])).n), 0, 'nothing written to memory_chunks');
});

test('ownership: another household and a non-owner adult get no digest', opts, async t => {
  const s = await scenario(t);
  const b = await seedWorld(s.handle.pool, 'b');
  await insert(s.handle.pool, 'adult_users', { id: 'adult-viewer' });
  await insert(s.handle.pool, 'household_roles', { id: 'role-viewer', household_id: s.a.household, adult_user_id: 'adult-viewer', role: 'viewer' });
  const reader = createDigestRetrieval({ repository: s.repo, fssHandoffs: s.services.fssHandoffs, holdingRepository: s.services.holdingPipelineRepository, chatRepository: s.services.chatRepository });
  const own = await reader.readFor({ householdId: s.a.household, adultId: s.a.adult, holdingIds: [s.holding.id] });
  assert.equal(own.lines.length, 2, 'control: the owner gets the lines');
  assert.equal(await reader.readFor({ householdId: b.household, adultId: b.adult, holdingIds: [s.holding.id] }), null, 'another household');
  assert.equal(await reader.readFor({ householdId: s.a.household, adultId: 'adult-viewer', holdingIds: [s.holding.id] }), null, 'a non-owner adult');
  assert.equal(await reader.readFor({ householdId: s.a.household, adultId: s.a.adult, holdingIds: [] }), null);
  // A document no longer readable hides the digest.
  await s.handle.pool.query("UPDATE document_uploads SET lifecycle_state = 'deleted' WHERE id = $1", [s.a.document]);
  assert.equal(await reader.readFor({ householdId: s.a.household, adultId: s.a.adult, holdingIds: [s.holding.id] }), null, 'unreadable document');
});

test('flag off: no digest read, no new meta fields, the retrieval mode is today\'s', opts, async t => {
  const seen = [];
  const original = PolicyDigestRepository.prototype.getDigest;
  PolicyDigestRepository.prototype.getDigest = function spy(...args) { seen.push(args); return original.apply(this, args); };
  t.after(() => { PolicyDigestRepository.prototype.getDigest = original; });
  const off = await scenario(t, { env: { CHAT_DIGEST_ENABLED: 'false' }, script: ctx => (isDigestPrompt(ctx.prompt) ? answerWith('x 24', OWN_QUOTE)(ctx) : UNKNOWN) });
  const out = await off.turn();
  assert.equal(seen.length, 0, 'getDigest never called');
  assert.deepEqual(Object.keys(metaOf(out)), ['thread_id', 'intent', 'retrieval_mode', 'facts_available', 'open_conflicts']);
  assert.equal(digestPrompts(off).length, 0);
  assert.ok(!answerOf(out).sources.some(item => 'source_id' in item));
  // Control: with the flag on the same reader is used.
  const on = await scenario(t, {});
  await on.turn();
  assert.ok(seen.length > 0, 'control: the flag on reads the digest');
});

test('the shared own-document claim pattern is one export', () => {
  assert.equal(OWN_DOCUMENT_CLAIM, VALIDATOR_CLAIM);
  assert.ok(OWN_DOCUMENT_CLAIM.test('Your policy says so'));
});

test('selection: at most 3 sections, 10 lines, 6,000 bytes; unscored lines and other sections stay out', () => {
  const w = { document: 'd' };
  const make = (n, section, quote) => Array.from({ length: n }, (_, i) => lineOf(w, { id: `dl_${section}${String(i).padStart(2, '0')}`.padEnd(19, '0'), section, quote: `${quote} variant ${i}`, statement: `${quote} item ${i}` }));
  const lines = [...make(6, 'waiting', 'Waiting period of cataract is 24 months'), ...make(6, 'exclusions', 'Cataract cosmetic surgery is excluded waiting'), ...make(3, 'claims', 'Claim intimation within 48 hours')];
  const picked = selectDigestLines({ digest: { lines }, question: 'cataract waiting period and exclusions', intent: 'waiting_period', factKeys: [] });
  assert.ok(picked.length > 0 && picked.length <= 10);
  assert.ok(picked.every(line => ['waiting', 'exclusions'].includes(line.section)), 'claims lines do not match');
  const huge = Array.from({ length: 10 }, (_, i) => lineOf(w, { id: `dl_${i}`.padEnd(19, '0'), quote: `Cataract waiting ${'x'.repeat(100)} ${i}`, statement: `Cataract waiting ${'y'.repeat(200)} ${i}` }));
  assert.ok(selectDigestLines({ digest: { lines: huge }, question: 'cataract waiting', intent: 'waiting_period' }).reduce((sum, line) => sum + Buffer.byteLength(line.statement) + Buffer.byteLength(line.quote), 0) <= 6000);
  assert.deepEqual(selectDigestLines({ digest: { lines }, question: 'zebra', intent: 'general' }), []);
});

test('erasure end to end: a thread that cited digest lines goes with the chat grant, and so does the digest', opts, async t => {
  const s = await scenario(t, { script: ctx => (isDigestPrompt(ctx.prompt) ? answerWith('Cataract surgery has a 24 month waiting period.', OWN_QUOTE, INS_QUOTE)(ctx) : UNKNOWN) });
  assert.equal(answerOf(await s.turn()).answer_source, 'model');
  const count = table => s.db.one(`SELECT count(*)::int AS n FROM ${table} WHERE household_id = ?`, [s.a.household]).then(row => row.n);
  assert.equal(await count('chat_threads'), 1);
  assert.equal(await count('policy_digests'), 1);
  const counts = await eraseMemoryForConsentGrant(s.db, { householdId: s.a.household, consentGrantId: s.a.coverageGrant });
  assert.equal(counts.digests, 1);
  assert.equal(await count('policy_digests'), 0);
  assert.equal(await count('chat_threads'), 0, 'the thread whose trace holds digest ids is erased');
  assert.equal(await count('retrieval_traces'), 0);
});

// ---- Opus review fixes (F2 to F8) ----
const GUARD_DROP = 'You should switch to a plan with a 24 month waiting period.';
const transient = () => Object.assign(new Error('provider unavailable'), { statusCode: 503 });
const turnRow = s => s.db.one("SELECT tokens_in, tokens_out, cost_paise FROM chat_turns WHERE household_id = ? AND role = 'assistant'", [s.a.household]);

test('F2/F3 model_calls is exact: a refused budget ran no call', opts, async t => {
  const s = await scenario(t, { budgetUsd: 0.0000001, script: () => UNKNOWN });
  const out = await s.turn();
  assert.equal(s.sent.length, 0, 'nothing was dispatched');
  assert.equal(metaOf(out).fallback_reason, 'budget_refused');
  assert.equal(metaOf(out).model_calls, 0);
});

test('F2/F3 a provider failure after one retry counts both attempts and says provider_failure', opts, async t => {
  const s = await scenario(t, { script: () => { throw transient(); } });
  const out = await s.turn();
  assert.equal(s.sent.length, 2 + 2, 'digest attempt and its retry, then the fallback attempt and its retry');
  assert.equal(metaOf(out).fallback_reason, 'provider_failure');
  assert.equal(metaOf(out).model_calls, 4, 'every dispatched attempt is counted, digest and fallback');
  assert.notEqual(answerOf(out).answer_source, 'model');
});

test('F2 a retried call that then answers counts both attempts', opts, async t => {
  let n = 0;
  const s = await scenario(t, { script: ctx => { n += 1; if (n === 1) throw transient(); return answerWith('Cataract surgery has a 24 month waiting period.', OWN_QUOTE)(ctx); } });
  const out = await s.turn();
  assert.equal(answerOf(out).answer_source, 'model', answerOf(out).model_status);
  assert.equal(metaOf(out).model_calls, 2);
  assert.equal(metaOf(out).retrieval_mode, 'digest');
});

test('F3 consent_required: no chat grant means no call and the reason says so', opts, async t => {
  const s = await scenario(t);
  await s.handle.pool.query('UPDATE consent_grants SET revoked_at = now() WHERE id = $1', [s.a.coverageGrant]);
  const out = await s.turn();
  assert.equal(s.sent.length, 0);
  assert.equal(metaOf(out).model_calls, 0);
  assert.equal(metaOf(out).fallback_reason, 'consent_required');
});

test('F3 numbers_unverified: a number the cited line does not hold is its own reason', opts, async t => {
  const s = await scenario(t, { script: ctx => (isDigestPrompt(ctx.prompt) ? answerWith('Cataract surgery has a 77 month waiting period.', OWN_QUOTE)(ctx) : UNKNOWN) });
  assert.equal(metaOf(await s.turn()).fallback_reason, 'numbers_unverified');
});

test('r29 T2c placeholder_unresolved: a digest reply that leaves a gate token is its own reason, not unknown', opts, async t => {
  // The index repeats the cited line's own number (24), so the number check passes and only the release check stops the reply.
  const s = await scenario(t, { script: ctx => (isDigestPrompt(ctx.prompt) ? answerWith('Cataract surgery has a waiting period of 24 months for {{IDENTIFIER_24}}.', OWN_QUOTE)(ctx) : UNKNOWN) });
  const out = await s.turn();
  assert.equal(metaOf(out).fallback_reason, 'placeholder_unresolved');
  assert.ok(!/IDENTIFIER_24/.test(answerOf(out).answer), 'the token is never shown');
});

test('F4 a refused paid digest call is still on the stored turn, next to the fallback call', opts, async t => {
  const s = await scenario(t, { script: ctx => (isDigestPrompt(ctx.prompt) ? answerWith(GUARD_DROP, OWN_QUOTE)(ctx) : answerWith('Cataract is covered after 24 months of continuous coverage.', 'waiting period of 24 months')(ctx)) });
  const out = await s.turn();
  assert.equal(metaOf(out).fallback_reason, 'guard');
  assert.equal(answerOf(out).answer_source, 'model', answerOf(out).model_status);
  assert.equal(s.sent.length, 2);
  const row = await turnRow(s);
  assert.deepEqual([row.tokens_in, row.tokens_out], [200, 40], 'digest plus fallback tokens');
  assert.equal(row.cost_paise, Math.ceil(2 * (100 * 3 + 20 * 15) / 1e6 * 9000), 'digest plus fallback cost');
});

test('F4 a refused digest call over a deterministic fallback keeps its own cost', opts, async t => {
  const s = await scenario(t, { script: ctx => (isDigestPrompt(ctx.prompt) ? answerWith(GUARD_DROP, OWN_QUOTE)(ctx) : UNKNOWN) });
  await s.turn();
  const row = await turnRow(s);
  assert.deepEqual([row.tokens_in, row.tokens_out], [100, 20]);
  assert.ok(row.cost_paise > 0);
});

// Retrieval probes: the insurer pack read (every insurer search and wording wait reads the reference cache) and the keyword clause search. The embedding call needs an embed grant this fixture never has, so it is covered by the same early exit.
const probe = (s, t) => {
  const seen = [];
  const cache = s.services.referenceCache;
  const getOriginal = cache.get;
  cache.get = function spyGet(...args) { seen.push('insurer'); return getOriginal.apply(this, args); };
  const searchOriginal = ClauseRepository.prototype.searchClauses;
  ClauseRepository.prototype.searchClauses = function spySearch(...args) { seen.push('clauses'); return searchOriginal.apply(this, args); };
  t.after(() => { cache.get = getOriginal; ClauseRepository.prototype.searchClauses = searchOriginal; });
  return seen;
};

test('F5 a served digest turn runs no insurer search, wording wait or clause retrieval; a fallback turn does', opts, async t => {
  const served = await scenario(t, { script: ctx => (isDigestPrompt(ctx.prompt) ? answerWith('Cataract surgery has a 24 month waiting period.', OWN_QUOTE)(ctx) : UNKNOWN) });
  const seenServed = probe(served, t);
  assert.equal(metaOf(await served.turn()).retrieval_mode, 'digest');
  assert.deepEqual(seenServed, [], 'nothing of the fallback retrieval ran');
  const fallback = await scenario(t);
  const seenFallback = probe(fallback, t);
  assert.equal(metaOf(await fallback.turn()).fallback_reason, 'unknown');
  assert.ok(seenFallback.includes('insurer') && seenFallback.includes('clauses'), `fallback retrieval ran: ${seenFallback}`);
});

test('F6 an own line naming a document the digest did not read from is never served', opts, async t => {
  const s = await scenario(t, { lines: false });
  await s.seed([lineOf(s.a), lineOf(s.a, { id: 'dl_00000000000000e5', documentId: 'doc-not-in-digest', quote: 'Cataract waiting period is 99 months.' })]);
  const reader = createDigestRetrieval({ repository: s.repo, fssHandoffs: s.services.fssHandoffs, holdingRepository: s.services.holdingPipelineRepository, chatRepository: s.services.chatRepository });
  const read = await reader.readFor({ householdId: s.a.household, adultId: s.a.adult, holdingIds: [s.holding.id] });
  assert.deepEqual(read.lines.map(line => line.id), [LINE_OWN]);
});

test('F8 chat grant revoked between the digest model call and the commit: nothing stored, no answer', opts, async t => {
  let revoke = async () => {};
  const s = await scenario(t, { script: async ctx => { await revoke(); return isDigestPrompt(ctx.prompt) ? answerWith('Cataract surgery has a 24 month waiting period.', OWN_QUOTE)(ctx) : UNKNOWN; } });
  revoke = () => s.handle.pool.query('UPDATE consent_grants SET revoked_at = now() WHERE id = $1', [s.a.coverageGrant]);
  const out = await s.turn();
  assert.ok(!out.some(([event]) => event === 'answer'), 'no answer event');
  assert.ok(out.some(([event]) => event === 'error'), JSON.stringify(out.map(([event]) => event)));
  assert.equal(Number((await s.db.one("SELECT count(*) AS n FROM chat_turns WHERE household_id = ? AND role = 'assistant'", [s.a.household])).n), 0);
});

test('F8 document_processing grant revoked: the digest is not readable', opts, async t => {
  const s = await scenario(t);
  const reader = createDigestRetrieval({ repository: s.repo, fssHandoffs: s.services.fssHandoffs, holdingRepository: s.services.holdingPipelineRepository, chatRepository: s.services.chatRepository });
  assert.ok(await reader.readFor({ householdId: s.a.household, adultId: s.a.adult, holdingIds: [s.holding.id] }), 'control');
  await s.handle.pool.query('UPDATE consent_grants SET revoked_at = now() WHERE id = $1', [s.a.consent]);
  assert.equal(await reader.readFor({ householdId: s.a.household, adultId: s.a.adult, holdingIds: [s.holding.id] }), null);
});

test('F8 a digest answer that cites no line and no fact is never served', opts, async t => {
  const s = await scenario(t, { script: ctx => (isDigestPrompt(ctx.prompt) ? { ...V6_FIELDS, status: 'extracted_unverified', answer: 'Cataract surgery has a 24 month waiting period.', factsUsed: [] } : UNKNOWN) });
  const out = await s.turn();
  assert.notEqual(metaOf(out).retrieval_mode, 'digest');
  assert.notEqual(metaOf(out).fallback_reason, null);
  assert.notEqual(answerOf(out).answer_source, 'model');
});

// B7: the closed error class of a failed model call rides on the answer event (and the digest-on meta); never message text, never stored.
const failing = status => Object.assign(new Error('provider said: Bearer secret-text'), { statusCode: status });
const classOf = out => [metaOf(out).model_error_class, answerOf(out).model_error_class];

test('B7 provider 429 on every attempt: class http_429 on meta and answer, client status provider_failure, no message text', opts, async t => {
  const s = await scenario(t, { script: () => { throw failing(429); } });
  const out = await s.turn();
  assert.deepEqual(classOf(out), ['http_429', 'http_429']);
  assert.equal(answerOf(out).model_status, 'provider_failure');
  assert.ok(!JSON.stringify(out).includes('secret-text'));
});

test('B7 schema failure: class schema', opts, async t => {
  const s = await scenario(t, { script: () => { throw Object.assign(new Error('x'), { name: 'NoObjectGeneratedError' }); } });
  assert.deepEqual(classOf(await s.turn()), ['schema', 'schema']);
});

test('B7 refused budget: class budget_refused', opts, async t => {
  const b = await scenario(t, { budgetUsd: 0.0000001 });
  assert.deepEqual(classOf(await b.turn()), ['budget_refused', 'budget_refused']);
});

test('B7 no consent: class consent_required', opts, async t => {
  const c = await scenario(t);
  await c.handle.pool.query('UPDATE consent_grants SET revoked_at = now() WHERE id = $1', [c.a.coverageGrant]);
  assert.deepEqual(classOf(await c.turn()), ['consent_required', 'consent_required']);
});

test('B7 success: no error class anywhere', opts, async t => {
  const s = await scenario(t, { script: answerWith('Cataract surgery has a 24 month waiting period.', OWN_QUOTE) });
  const out = await s.turn();
  assert.equal(answerOf(out).answer_source, 'model');
  assert.ok(!('model_error_class' in metaOf(out)) && !('model_error_class' in answerOf(out)));
});

test('B7 digest call failed, fallback call answered: the failed digest call class is reported', opts, async t => {
  const s = await scenario(t, { script: ctx => { if (isDigestPrompt(ctx.prompt)) throw failing(400); return answerWith('Cataract is covered after 24 months of continuous coverage.', 'waiting period of 24 months')(ctx); } });
  const out = await s.turn();
  assert.equal(answerOf(out).answer_source, 'model', answerOf(out).model_status);
  assert.deepEqual(classOf(out), ['http_4xx', 'http_4xx']);
});

test('B7 flag off: a failed model call shows the class on the answer event only; meta keys stay as before', opts, async t => {
  const s = await scenario(t, { env: { CHAT_DIGEST_ENABLED: 'false' }, script: () => { throw failing(503); } });
  const out = await s.turn();
  assert.deepEqual(Object.keys(metaOf(out)), ['thread_id', 'intent', 'retrieval_mode', 'facts_available', 'open_conflicts']);
  assert.equal(answerOf(out).model_error_class, 'http_5xx');
});

// ---- Memory sync (spec G2, decision D5; step B2): readForMemory carries the digest state; readFor stays as it is. ----
const readerOf = s => createDigestRetrieval({ repository: s.repo, fssHandoffs: s.services.fssHandoffs, holdingRepository: s.services.holdingPipelineRepository, chatRepository: s.services.chatRepository });
const askMemory = (s, reader, over = {}) => reader.readForMemory({ householdId: s.a.household, adultId: s.a.adult, holdingIds: [s.holding.id], ...over });
const day = value => new Date(value).toISOString().slice(0, 10);

test('readForMemory served: the lines, the linked version and the build day', opts, async t => {
  const s = await scenario(t);
  const read = await askMemory(s, readerOf(s));
  assert.deepEqual(read.lines.map(line => line.id), [LINE_OWN, LINE_INS]);
  assert.ok(read.lines.every(line => line.holdingId === s.holding.id));
  assert.deepEqual(Object.keys(read.byHolding), [s.holding.id]);
  const state = read.byHolding[s.holding.id];
  assert.deepEqual(Object.keys(state).sort(), ['builtAt', 'fssVersionId', 'state']);
  assert.equal(state.state, 'served');
  assert.equal(state.fssVersionId, VERSION, 'the version the holding is linked to');
  assert.ok(state.builtAt, 'builtAt is set');
  assert.equal(day(state.builtAt), '2026-11-24');
});

test('readForMemory stale_reference: a relinked version hides the lines but names the state; readFor is still null', opts, async t => {
  const s = await scenario(t);
  const reader = readerOf(s);
  await s.services.fssHandoffs.link({ householdId: s.a.household, holdingId: s.holding.id, productId: 'prod_dg', versionId: 'ver_dg_2', matchedBy: 'uin', confidence: 'high' });
  const read = await askMemory(s, reader);
  assert.deepEqual(read.lines, []);
  assert.equal(read.byHolding[s.holding.id].state, 'stale_reference');
  assert.equal(read.byHolding[s.holding.id].fssVersionId, 'ver_dg_2', 'the version the holding is linked to now');
  assert.equal(read.byHolding[s.holding.id].builtAt ?? null, null, 'builtAt only for served and no_lines');
  assert.equal(await reader.readFor({ householdId: s.a.household, adultId: s.a.adult, holdingIds: [s.holding.id] }), null);
  // A stored version that differs from the link reads the same way.
  const stored = await scenario(t, { digest: { fssVersionId: 'ver_other' } });
  const storedRead = await askMemory(stored, readerOf(stored));
  assert.deepEqual(storedRead.lines, []);
  assert.equal(storedRead.byHolding[stored.holding.id].state, 'stale_reference');
});

test('readForMemory document_unreadable: a document that can no longer be read hides the lines and says why', opts, async t => {
  const s = await scenario(t);
  const reader = readerOf(s);
  // Erasing the holding's own document deletes the holding (migration 048), so the unreadable one is a second own document the digest was built from.
  await insert(s.handle.pool, 'document_uploads', { id: 'document-a-extra', household_id: s.a.household, case_id: s.a.case, uploaded_by_adult_id: s.a.adult, consent_grant_id: s.a.consent });
  await s.seed(undefined, { ownDocumentIds: [s.a.document, 'document-a-extra'], lineIndex: [lineOf(s.a), insurerLine()] });
  await s.handle.pool.query("UPDATE document_uploads SET lifecycle_state = 'deleted' WHERE id = $1", ['document-a-extra']);
  const read = await askMemory(s, reader);
  assert.deepEqual(read.lines, []);
  assert.equal(read.byHolding[s.holding.id].state, 'document_unreadable');
  assert.equal(read.byHolding[s.holding.id].builtAt ?? null, null);
  assert.equal(await reader.readFor({ householdId: s.a.household, adultId: s.a.adult, holdingIds: [s.holding.id] }), null);
});

test('readForMemory no_reference, not_built and build_failed: each reason is named, no lines', opts, async t => {
  const unlinked = await scenario(t);
  await unlinked.services.fssHandoffs.unlink({ householdId: unlinked.a.household, holdingId: unlinked.holding.id });
  const noRef = await askMemory(unlinked, readerOf(unlinked));
  assert.deepEqual(noRef.lines, []);
  assert.equal(noRef.byHolding[unlinked.holding.id].state, 'no_reference');
  const none = await scenario(t, { lines: false });
  const notBuilt = await askMemory(none, readerOf(none));
  assert.deepEqual(notBuilt.lines, []);
  assert.equal(notBuilt.byHolding[none.holding.id].state, 'not_built');
  assert.equal(notBuilt.byHolding[none.holding.id].fssVersionId, VERSION, 'a valid link names its version');
  const failed = await scenario(t, { lines: false });
  await failed.seed(null, { status: 'failed', digestMd: null, lineIndex: null });
  const failedRead = await askMemory(failed, readerOf(failed));
  assert.deepEqual(failedRead.lines, []);
  assert.equal(failedRead.byHolding[failed.holding.id].state, 'build_failed');
});

test('readForMemory no_lines: a ready digest whose lines all fail the filter says no_lines and keeps the build day', opts, async t => {
  const s = await scenario(t, { lines: false });
  await s.seed([lineOf(s.a, { status: 'unknown' })]);
  const read = await askMemory(s, readerOf(s));
  assert.deepEqual(read.lines, []);
  assert.equal(read.byHolding[s.holding.id].state, 'no_lines');
  assert.equal(day(read.byHolding[s.holding.id].builtAt), '2026-11-24');
});

test('readForMemory ownership: another household, a non-owner adult and bad input get the empty shape', opts, async t => {
  const s = await scenario(t);
  const b = await seedWorld(s.handle.pool, 'b');
  await insert(s.handle.pool, 'adult_users', { id: 'adult-viewer' });
  await insert(s.handle.pool, 'household_roles', { id: 'role-viewer', household_id: s.a.household, adult_user_id: 'adult-viewer', role: 'viewer' });
  const reader = readerOf(s);
  assert.deepEqual(await askMemory(s, reader), (await askMemory(s, reader)), 'control: stable');
  assert.ok((await askMemory(s, reader)).lines.length > 0, 'control: the owner gets lines');
  for (const args of [{ householdId: b.household, adultId: b.adult }, { adultId: 'adult-viewer' }, { holdingIds: [] }, { holdingIds: 'x' }, { adultId: undefined }]) {
    const read = await askMemory(s, reader, args);
    assert.deepEqual(read, { lines: [], byHolding: {} }, JSON.stringify(args));
  }
});

test('readFor is unchanged by readForMemory: the same lines, the same shape, null when nothing is servable', opts, async t => {
  const s = await scenario(t);
  const reader = readerOf(s);
  const expected = { lines: [{ ...lineOf(s.a), holdingId: s.holding.id }, { ...insurerLine(), holdingId: s.holding.id }] };
  assert.deepEqual(await reader.readFor({ householdId: s.a.household, adultId: s.a.adult, holdingIds: [s.holding.id] }), expected);
  assert.deepEqual(Object.keys(await reader.readFor({ householdId: s.a.household, adultId: s.a.adult, holdingIds: [s.holding.id] })), ['lines']);
  await askMemory(s, reader);
  assert.deepEqual(await reader.readFor({ householdId: s.a.household, adultId: s.a.adult, holdingIds: [s.holding.id] }), expected, 'asking readForMemory first changes nothing');
  assert.equal(await reader.readFor({ householdId: s.a.household, adultId: s.a.adult, holdingIds: [] }), null);
  const none = await scenario(t, { lines: false });
  assert.equal(await readerOf(none).readFor({ householdId: none.a.household, adultId: none.a.adult, holdingIds: [none.holding.id] }), null);
});
