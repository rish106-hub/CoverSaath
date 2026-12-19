import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createApiServer } from '../src/server/create-server.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { HoldingMemberRepository } from '../src/backend/repositories/holding-member-repository.js';

// Frontend contract fixtures (RM0.7, docs/PLAN.md section 12). The frontend team builds its mocks from these
// files, so they must come from the real producers: this test builds the synthetic family L1 (Ravi, Asha, Kabir and Sunita Verma), calls
// the real services and routes over HTTP, scrubs ids to stable placeholders and compares the bodies with the committed JSON. Any drift in a
// wire shape fails here until the fixture is rewritten on purpose with UPDATE_FE_FIXTURES=1 and reviewed. The only fakes are the
// confirm-product candidate list (no registry in tests) and the model, which is off (chat answers come from stored facts). Synthetic data
// only; the one UIN-shaped value is an invented id on the setup confirm_policy item. Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const UPDATE = process.env.UPDATE_FE_FIXTURES === '1';
const FIXTURE_ROOT = new URL('./fixtures/fe-contract/', import.meta.url);
const ENV = { HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', KNOWVIA_BOOTSTRAP_TOKEN: 'coversaath-test-bootstrap-token-0022' };
const NOW = new Date('2026-12-01T00:00:00Z');
const INVENTED_UIN = 'SYNTHHLIP00001V012526';
const UIN_SHAPE = /^[A-Z0-9]{8,24}$/;

const reading = (rowKey, printedName, relationPrinted, extra = {}) => ({
  rowKey, printedName, relationPrinted, listedConditions: null, insuredSince: null, page: 1, blockIndex: Number(rowKey.slice(1)), ...extra,
});
const SCHEDULE = [
  reading('r1', 'Ravi Verma', 'self', { ageBand: '31-45' }),
  reading('r2', 'Asha Verma', 'spouse'),
  reading('r3', 'Kabir Verma', 'son', { ageBand: '6-12' }),
  reading('r4', 'Sunita Verma', 'mother', { listedConditions: { ids: ['diabetes'], raw: ['Diabetes Mellitus'] }, ageBand: '61+' }),
];

// Fixtures are compared as parsed JSON with ids replaced by placeholders, so a run never differs by a random id or a timestamp.
function scrubber() {
  const known = new Map();
  const scrub = value => {
    if (typeof value === 'string') {
      if (known.has(value)) return known.get(value);
      return value.split(/(?<=[^A-Za-z0-9_-])|(?=[^A-Za-z0-9_-])/).map(part => known.get(part) ?? part).join('');
    }
    if (Array.isArray(value)) return value.map(scrub);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrub(item)]));
    return value;
  };
  return { register: (id, label) => { if (typeof id === 'string' && id.length > 0) known.set(id, label); }, scrub };
}

function checkFixture(contract, name, body) {
  const url = new URL(`${contract}/${name}.json`, FIXTURE_ROOT);
  const text = `${JSON.stringify(body, null, 2)}\n`;
  if (UPDATE) {
    mkdirSync(dirname(fileURLToPath(url)), { recursive: true });
    writeFileSync(url, text);
    return;
  }
  assert.ok(existsSync(url), `missing fixture ${contract}/${name}.json; run with UPDATE_FE_FIXTURES=1 and review the diff`);
  assert.deepEqual(JSON.parse(text), JSON.parse(readFileSync(url, 'utf8')), `${contract}/${name}.json drifted from the real producer`);
}

async function world(t, { env = ENV } = {}) {
  const fresh = await freshDatabase(t);
  const { handle, db } = fresh;
  const pool = handle.pool;
  const services = createBackendServices(db, { env, clock: () => NOW });
  const a = await seedWorld(pool, 'a');
  const b = await seedWorld(pool, 'b');
  await insert(pool, 'consent_grants', { id: 'pi-a', household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(pool, 'consent_scopes', { id: 'scope-pi-a', consent_grant_id: 'pi-a', resource_type: 'profile_field', action: 'collect', data_category: 'health_or_policy_content', recipient: null });
  await services.app.updateMember({ adultId: a.adult }, a.household, a.member, { displayName: 'Ravi Verma' });
  const tokenA = (await services.auth.issueSession({ adultUserId: a.adult })).token;
  const tokenB = (await services.auth.issueSession({ adultUserId: b.adult })).token;
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  const members = new HoldingMemberRepository(db, { households: services.households, columnCrypto: services.columnCrypto });
  const readSchedule = () => members.replaceRead({ householdId: a.household, holdingId: holding.id, documentId: a.document, consentGrantId: a.consent, members: SCHEDULE });
  await readSchedule();

  // The registry is not available in tests, so the candidate list is the one stubbed producer.
  let candidates = [{ candidateId: 'cand-1', insurerName: 'Synthetic Insurer', productName: 'Synthetic Plan', uin: INVENTED_UIN, insurerSlug: 'synthetic-insurer', rank: 1 }];
  const holdingProducts = {
    enabled: () => true,
    async candidates() { return { holdingId: holding.id, profileVersion: 0, candidates }; },
    async confirmProduct() { return { replay: false }; },
  };
  const server = createApiServer({ database: db, env, backendServices: { ...services, holdingProducts } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = 'GET', body, token = tokenA } = {}) => {
    const response = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, data, text, type: response.headers.get('content-type') };
  };
  const setupPath = `/api/v1/holdings/${holding.id}/setup`;
  const getSetup = (token = tokenA) => call(setupPath, { token });
  const postSetup = body => call(`${setupPath}/answers`, { method: 'POST', body });
  const leave = ({ status = 'parsed', marker = 'refreshed', reference = null }) => pool.query(
    'UPDATE policy_holdings SET status = $2, members_refresh_outcome = $3, members_refreshed_at = CASE WHEN $3::text IS NULL THEN NULL ELSE now() END, reference_outcome = $4 WHERE id = $1',
    [holding.id, status, marker, reference]);
  const ids = scrubber();
  ids.register(holding.id, '<holdingId>');
  ids.register(a.household, '<householdId>');
  ids.register(a.adult, '<adultId>');
  ids.register(a.member, '<memberId:owner>');
  const registerRows = async () => {
    for (const row of (await pool.query('SELECT id, row_key, member_id FROM holding_members WHERE holding_id = $1', [holding.id])).rows) {
      ids.register(row.id, `<rowId:${row.row_key}>`);
      // A member created or linked by a setup answer is named after its schedule row, so the placeholder never depends on a random id.
      if (row.member_id && row.member_id !== a.member) ids.register(row.member_id, `<memberId:${row.row_key}>`);
    }
    for (const row of (await pool.query('SELECT id FROM household_members WHERE household_id = $1 ORDER BY id', [a.household])).rows) if (!ids.scrub(row.id).startsWith('<')) ids.register(row.id, `<memberId:${row.id.slice(-6)}>`);
  };
  return {
    ...fresh, pool, services, a, b, holding, call, getSetup, postSetup, leave, ids, registerRows, tokenA, tokenB, readSchedule,
    setCandidates: next => { candidates = next; },
  };
}

test('fe-contract: setup v2 views (policy, wait, people, consent, fallbacks) and error bodies match the committed fixtures', opts, async t => {
  const w = await world(t);
  const save = (name, response, status = 200) => {
    assert.equal(response.status, status, `${name}: ${response.text}`);
    // The UIN is on the confirm_policy item only (contract section 4.5 rule 2).
    if (name !== 'confirm-policy-with-uin') assert.equal(response.text.includes(INVENTED_UIN), false, `${name} must not carry a UIN`);
    checkFixture('holding-setup/v2', name, { status: response.status, body: w.ids.scrub(response.data) });
  };
  await w.leave({ status: 'parsed', marker: 'refreshed', reference: 'attached' });
  await w.registerRows();

  // Step 1: the confirm_policy view with and without a UIN, and with no candidate (a failed candidate read is items: [], not an error).
  const withUin = await w.getSetup();
  assert.equal(withUin.data.step, 'confirm_policy');
  assert.match(withUin.data.items[0].uin, UIN_SHAPE);
  save('confirm-policy-with-uin', withUin);
  w.setCandidates([{ candidateId: 'cand-1', insurerName: 'Synthetic Insurer', productName: 'Synthetic Plan', uin: null, insurerSlug: 'synthetic-insurer', rank: 1 }]);
  const nullUin = await w.getSetup();
  assert.equal(nullUin.data.items[0].uin, null);
  save('confirm-policy-null-uin', nullUin);
  w.setCandidates([]);
  const noCandidate = await w.getSetup();
  assert.deepEqual(noCandidate.data.items, []);
  save('confirm-policy-no-candidate', noCandidate);

  // Step 2: the policy is confirmed (linked profile), then the people step waits while the policy is read.
  await insertProfile(w);
  for (const [name, status] of [['wait-queued', 'uploaded'], ['wait-running', 'product_reported']]) {
    await w.leave({ status, marker: null });
    save(name, await w.getSetup());
  }
  await w.leave({ status: 'parsed', marker: 'refreshed', reference: 'attached' });
  const people = await w.getSetup();
  assert.equal(people.data.step, 'confirm_people');
  assert.equal(people.data.items.length, 4);
  save('confirm-people', people);
  // The consent card: the same people view when the acting adult has no active profile_intake grant (needed true, with the grant request to post).
  await w.pool.query("UPDATE consent_grants SET revoked_at = '2026-11-30T00:00:00.000Z' WHERE id = 'pi-a'");
  const consentNeeded = await w.getSetup();
  assert.deepEqual([consentNeeded.data.consent.needed, consentNeeded.data.consent.grantRequest?.purpose], [true, 'profile_intake']);
  save('confirm-people-consent-needed', consentNeeded);
  await w.pool.query("UPDATE consent_grants SET revoked_at = NULL WHERE id = 'pi-a'");
  assert.equal((await w.getSetup()).data.consent.needed, false);

  // Errors: coded envelope { error: { code, message } } for each setup failure.
  const view = people.data;
  const stale = await w.postSetup({ step: 'confirm_people', answers: { members: [] }, inputKind: 'tap', ifMatch: view.revision + 5 });
  save('error-setup-revision-conflict', stale, 409);
  const wrongStep = await w.postSetup({ step: 'confirm_policy', answers: { choice: 'confirm', candidateId: 'cand-1' }, inputKind: 'tap', ifMatch: view.revision });
  save('error-setup-step-invalid', wrongStep, 409);
  const badBody = await w.postSetup({ step: 'confirm_people', answers: { members: [] }, inputKind: 'tap', ifMatch: 'x' });
  save('error-setup-answer-invalid', badBody, 400);
  save('error-holding-not-found', await w.getSetup(w.tokenB), 404);
  await w.pool.query("UPDATE consent_grants SET revoked_at = '2026-11-30T00:00:00.000Z' WHERE id = 'pi-a'");
  const everyone = view.items.map(item => ({ rowId: item.rowId, action: 'confirm', relationToOwner: { 'Ravi Verma': 'self', 'Asha Verma': 'spouse', 'Kabir Verma': 'son', 'Sunita Verma': 'mother' }[item.displayName] }));
  save('error-consent-required', await w.postSetup({ step: 'confirm_people', answers: { members: everyone }, inputKind: 'tap', ifMatch: view.revision }), 403);
  await w.pool.query("UPDATE consent_grants SET revoked_at = NULL WHERE id = 'pi-a'");

  // Fallback people views: the household list with the reason the read gave nothing.
  await w.pool.query('DELETE FROM holding_members WHERE holding_id = $1', [w.holding.id]);
  await w.leave({ status: 'parsed', marker: 'refreshed' });
  save('confirm-people-fallback-none-found', await w.getSetup());
  await w.leave({ status: 'parsed', marker: 'failed' });
  save('confirm-people-fallback-read-failed', await w.getSetup());
  await w.leave({ status: 'parsed', marker: 'skipped', reference: 'disabled' });
  save('confirm-people-fallback-not-read', await w.getSetup());
});

// The v2 step bodies (RM2.4): declared_conditions with a listed chip, other_conditions (flag on), and the ready summary after a dispute.
test('fe-contract: setup v2 declared_conditions, other_conditions and ready match the committed fixtures', opts, async t => {
  const w = await world(t, { env: { ...ENV, SETUP_OTHER_CONDITIONS_ENABLED: 'true' } });
  const { a, holding, services } = w;
  const save = (name, response) => {
    assert.equal(response.status, 200, `${name}: ${response.text}`);
    assert.equal(response.text.includes(INVENTED_UIN), false, `${name} must not carry a UIN`);
    assert.equal(response.data.version, 'holding-setup/v2');
    checkFixture('holding-setup/v2', name, { status: response.status, body: w.ids.scrub(response.data) });
  };
  // PED facts for the ready step: wait 1095 days, cover start 1 Apr 2025.
  const wording = (await services.consents.grant({ householdId: a.household, subjectAdultId: a.adult, purpose: 'coverage_reconstruction',
    scopes: [{ resourceType: 'case', resourceId: a.case, action: 'derive', dataCategory: 'insurance_document' }] })).id;
  // The rule inputs name these fact ids, which are random, so they get stable placeholders.
  const waiting = await services.memoryFacts.insertFact({
    householdId: a.household, holdingId: holding.id, factKey: 'waiting_ped', tier: 'ida_wording', status: 'extracted_unverified', value: { value: { days: 1095 }, alternatives: [] },
    consentGrantId: wording, provenance: { sourceDocumentId: a.document }, referenceRef: { refId: 'ref-ped', cacheKey: 'cache-1', version: '1', quote: 'synthetic wording quote' },
  });
  const start = await services.memoryFacts.insertFact({
    householdId: a.household, adultId: a.adult, holdingId: holding.id, factKey: 'start_date', tier: 'user_declaration', status: 'user_confirmed', value: { value: { iso: '2025-04-01' }, alternatives: [] },
    consentGrantId: 'pi-a', captureMethod: 'typed',
  });
  w.ids.register(waiting.fact.id, '<factId:waiting_ped>');
  w.ids.register(start.fact.id, '<factId:start_date>');
  await w.leave({ status: 'parsed', marker: 'refreshed', reference: 'attached' });
  await w.registerRows();
  await insertProfile(w);
  const people = (await w.getSetup()).data;
  const relation = { 'Ravi Verma': 'self', 'Asha Verma': 'spouse', 'Kabir Verma': 'son', 'Sunita Verma': 'mother' };
  const confirmed = await w.postSetup({ step: 'confirm_people', answers: { members: people.items.map(item => ({ rowId: item.rowId, action: 'confirm', relationToOwner: relation[item.displayName] })) }, inputKind: 'tap', ifMatch: people.revision });
  assert.equal(confirmed.status, 200, confirmed.text);
  await w.registerRows();
  const declared = await w.getSetup();
  assert.equal(declared.data.step, 'declared_conditions');
  assert.deepEqual(declared.data.items.find(item => item.displayName === 'Sunita Verma').listed, [{ conditionId: 'diabetes', key: 'diabetes', label: 'Diabetes', kept: true, page: 1 }]);
  save('declared-conditions', declared);
  // Sunita unticks her listed diabetes: a dispute is recorded and the step moves on to step 5.
  const answered = await w.postSetup({ step: 'declared_conditions', answers: { members: declared.data.items.map(item => ({ rowId: item.rowId, keptListed: [], added: ['none'] })) }, inputKind: 'tap', ifMatch: declared.data.revision });
  assert.equal(answered.status, 200, answered.text);
  assert.equal(answered.data.step, 'other_conditions');
  save('other-conditions', answered);
  const skipped = await w.postSetup({ step: 'other_conditions', answers: { choice: 'skip' }, inputKind: 'tap', ifMatch: answered.data.revision });
  assert.equal(skipped.data.step, 'ready');
  assert.ok(skipped.data.summary.detailLines.some(line => line.includes('you said it does not apply')));
  save('ready', skipped);
});

async function insertProfile(w) {
  const { a, pool, services, holding } = w;
  await insert(pool, 'policy_profiles', { id: 'profile-a', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported', confirmation_source: 'user_statement', confirmed_at: NOW.toISOString(), confirmed_by_adult_id: a.adult });
  await services.policyHoldings.link({ householdId: a.household, adultId: a.adult, holdingId: holding.id, policyProfileId: 'profile-a' });
}

// The chat stream is the real route and the real turn service, with the model off: the answer comes from stored facts. Frames are parsed
// from the wire text (event: name, data: json), heartbeats dropped (their timing has its own tests).
function parseSse(text) {
  return text.split('\n\n').filter(frame => frame.trim() && !frame.startsWith(':')).map(frame => {
    const event = /^event: (.+)$/m.exec(frame)?.[1];
    const data = /^data: (.*)$/m.exec(frame)?.[1];
    assert.ok(event, `frame without an event name: ${frame}`);
    return { event, data: data === undefined ? null : JSON.parse(data) };
  }).filter(frame => frame.event !== 'heartbeat');
}

test('fe-contract: chat SSE event sequence and error bodies match the committed fixtures', opts, async t => {
  const w = await world(t);
  const { a, holding, services, pool } = w;
  await pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  await insertProfile(w);
  const wording = (await services.consents.grant({ householdId: a.household, subjectAdultId: a.adult, purpose: 'coverage_reconstruction',
    scopes: [{ resourceType: 'case', resourceId: a.case, action: 'derive', dataCategory: 'insurance_document' }] })).id;
  await services.memoryFacts.insertFact({
    householdId: a.household, holdingId: holding.id, factKey: 'waiting_initial', tier: 'ida_wording', status: 'reviewed_reference', value: { value: { days: 30 }, alternatives: [] },
    consentGrantId: wording, provenance: { sourceDocumentId: a.document }, referenceRef: { refId: 'ref-1', cacheKey: 'cache-1', version: '1', quote: 'as published' },
  });
  const created = await w.call('/api/v1/chat/threads', { method: 'POST', body: { household_id: a.household, holding_id: holding.id } });
  assert.equal(created.status, 201, created.text);
  w.ids.register(created.data.thread.id, '<threadId>');
  checkFixture('chat-thread/v1', 'created', { status: created.status, body: w.ids.scrub(created.data) });

  const turn = await w.call(`/api/v1/chat/threads/${created.data.thread.id}/turns`, { method: 'POST', body: { message: 'What is the initial waiting period on my policy?' } });
  assert.equal(turn.status, 200, turn.text);
  assert.match(turn.type, /^text\/event-stream/);
  const frames = parseSse(turn.text);
  assert.deepEqual(frames.map(frame => frame.event).filter((event, i, all) => all.indexOf(event) === i), ['meta', 'delta', 'answer', 'done']);
  assert.equal(turn.text.includes(INVENTED_UIN), false);
  // Ids that the scrubber cannot know (fact, turn, rule rows) are registered from the frames before they are compared.
  for (const frame of frames) for (const key of ['turn_id', 'message_id']) w.ids.register(frame.data?.[key], `<${key}>`);
  for (const fact of frames.find(frame => frame.event === 'answer').data.facts_used ?? []) w.ids.register(fact.fact_id, `<factId:${fact.fact_key}>`);
  // A card source id is derived from the fact ids, so it changes with every run.
  (frames.find(frame => frame.event === 'answer').data.card?.sources ?? []).forEach((source, index) => w.ids.register(source.id, `<sourceId:${index}>`));
  checkFixture('chat-sse/v1', 'turn-waiting-period', w.ids.scrub(frames));

  const foreign = await w.call(`/api/v1/chat/threads/${created.data.thread.id}/turns`, { method: 'POST', token: w.tokenB, body: { message: 'hello' } });
  checkFixture('error-coded/v1', 'chat-thread-not-found', { status: foreign.status, body: w.ids.scrub(foreign.data) });
  assert.deepEqual([foreign.status, foreign.data.error.code], [404, 'CHAT_THREAD_NOT_FOUND']);
});

// B6: the stored-turn read of a stalled stream, answered and pending bodies.
test('fe-contract: chat stored turns (answered and pending) match the committed fixture', opts, async t => {
  const w = await world(t);
  const created = await w.call('/api/v1/chat/threads', { method: 'POST', body: { household_id: w.a.household } });
  assert.equal(created.status, 201, created.text);
  const threadId = created.data.thread.id;
  w.ids.register(threadId, '<threadId>');
  const pending = await w.call(`/api/v1/chat/threads/${threadId}/turns?after=start`);
  assert.equal(pending.status, 200, pending.text);
  const turn = await w.call(`/api/v1/chat/threads/${threadId}/turns`, { method: 'POST', body: { message: 'What is the initial waiting period on my policy?' } });
  assert.equal(turn.status, 200, turn.text);
  const answered = await w.call(`/api/v1/chat/threads/${threadId}/turns?after=start`);
  assert.equal(answered.status, 200, answered.text);
  assert.equal(answered.data.state, 'answered');
  for (const row of answered.data.turns) { w.ids.register(row.turn_id, '<turnId>'); row.created_at = '<createdAt>'; }
  checkFixture('chat-stored-turns/v1', 'stored-turns', { pending: { status: pending.status, body: w.ids.scrub(pending.data) }, answered: { status: answered.status, body: w.ids.scrub(answered.data) } });
});

// S1: the same real route with CHAT_VERDICT_ENABLED on and a reviewed insurer fact. A day-one question gets a code verdict: the answer leads with "No." and names
// the source tier, and the card carries verdict not_covered. The fixture is written by this test's own writer (UPDATE_FE_FIXTURES=1), never by hand.
test('fe-contract: a verdict turn (switch on) leads with the code-owned No and matches its committed fixture', opts, async t => {
  const w = await world(t, { env: { ...ENV, CHAT_VERDICT_ENABLED: 'true' } });
  const { a, holding, services, pool } = w;
  await pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  await insertProfile(w);
  const wording = (await services.consents.grant({ householdId: a.household, subjectAdultId: a.adult, purpose: 'coverage_reconstruction',
    scopes: [{ resourceType: 'case', resourceId: a.case, action: 'derive', dataCategory: 'insurance_document' }] })).id;
  await services.memoryFacts.insertFact({
    householdId: a.household, holdingId: holding.id, factKey: 'waiting_initial', tier: 'ida_wording', status: 'reviewed_reference', value: { value: { days: 30 }, alternatives: [] },
    consentGrantId: wording, provenance: { sourceDocumentId: a.document }, referenceRef: { refId: 'ref-1', cacheKey: 'cache-1', version: '1', quote: 'as published' },
  });
  const created = await w.call('/api/v1/chat/threads', { method: 'POST', body: { household_id: a.household, holding_id: holding.id } });
  assert.equal(created.status, 201, created.text);
  w.ids.register(created.data.thread.id, '<threadId>');
  const turn = await w.call(`/api/v1/chat/threads/${created.data.thread.id}/turns`, { method: 'POST', body: { message: 'Is treatment covered from day one?' } });
  assert.equal(turn.status, 200, turn.text);
  const frames = parseSse(turn.text);
  const answer = frames.find(frame => frame.event === 'answer').data;
  assert.ok(answer.answer.startsWith('No. '), answer.answer);
  assert.match(answer.answer, /From the insurer's published terms\./);
  assert.equal(answer.card.verdict, 'not_covered');
  assert.equal(answer.card.answer, answer.answer);
  for (const frame of frames) for (const key of ['turn_id', 'message_id']) w.ids.register(frame.data?.[key], `<${key}>`);
  for (const fact of answer.facts_used ?? []) w.ids.register(fact.fact_id, `<factId:${fact.fact_key}>`);
  answer.card.sources.forEach((source, index) => w.ids.register(source.id, `<sourceId:${index}>`));
  checkFixture('chat-sse/v1', 'turn-verdict-day-one', w.ids.scrub(frames));
});

// S5b: thumbs feedback on a chat answer (PUT /chat/turns/{id}/feedback, flag CHAT_FEEDBACK_ENABLED). The same real route and turn service as above; the
// fixtures are written by this test's own writer (UPDATE_FE_FIXTURES=1), never by hand, from the synthetic family L1 only.
test('fe-contract: chat feedback v1 (put, replay, reasons) and its error bodies match the committed fixtures', opts, async t => {
  const env = { ...ENV };
  const w = await world(t, { env });
  const { a, holding, services, pool } = w;
  await pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
  await insertProfile(w);
  const wording = (await services.consents.grant({ householdId: a.household, subjectAdultId: a.adult, purpose: 'coverage_reconstruction',
    scopes: [{ resourceType: 'case', resourceId: a.case, action: 'derive', dataCategory: 'insurance_document' }] })).id;
  await services.memoryFacts.insertFact({
    householdId: a.household, holdingId: holding.id, factKey: 'waiting_initial', tier: 'ida_wording', status: 'reviewed_reference', value: { value: { days: 30 }, alternatives: [] },
    consentGrantId: wording, provenance: { sourceDocumentId: a.document }, referenceRef: { refId: 'ref-1', cacheKey: 'cache-1', version: '1', quote: 'as published' },
  });
  const created = await w.call('/api/v1/chat/threads', { method: 'POST', body: { household_id: a.household, holding_id: holding.id } });
  assert.equal(created.status, 201, created.text);
  const turn = await w.call(`/api/v1/chat/threads/${created.data.thread.id}/turns`, { method: 'POST', body: { message: 'What is the initial waiting period on my policy?' } });
  assert.equal(turn.status, 200, turn.text);
  const turnId = parseSse(turn.text).find(frame => frame.event === 'answer').data.turn_id;
  w.ids.register(turnId, '<turn_id>');
  const put = body => w.call(`/api/v1/chat/turns/${turnId}/feedback`, { method: 'PUT', body });
  const record = (contract, name, result) => checkFixture(contract, name, { status: result.status, body: w.ids.scrub(result.data) });

  // Flag off first: the route answers 503 and stores nothing.
  const disabled = await put({ value: 'up' });
  assert.deepEqual([disabled.status, disabled.data.error.code], [503, 'CHAT_FEEDBACK_DISABLED']);
  record('error-coded/v1', 'chat-feedback-disabled', disabled);
  env.CHAT_FEEDBACK_ENABLED = 'true';

  // No analytics grant yet (#391): feedback is refused and nothing is stored.
  const noConsent = await put({ value: 'up' });
  assert.deepEqual([noConsent.status, noConsent.data.error.code], [403, 'CONSENT_REQUIRED']);
  record('error-coded/v1', 'chat-feedback-consent-required', noConsent);
  await insert(pool, 'consent_grants', { id: 'an-a', household_id: a.household, subject_adult_id: a.adult, purpose: 'analytics' });
  await insert(pool, 'consent_scopes', { id: 'an-a-scope', consent_grant_id: 'an-a', resource_type: 'household', action: 'share', data_category: 'usage_events', recipient: 'posthog' });

  const up = await put({ value: 'up' });
  assert.deepEqual([up.status, up.data.changed], [200, true]);
  record('chat-feedback/v1', 'put-up', up);
  const replay = await put({ value: 'up' });
  assert.deepEqual([replay.status, replay.data.changed], [200, false]);
  record('chat-feedback/v1', 'put-replay-unchanged', replay);
  const down = await put({ value: 'down', reasons: ['not_clear', 'wrong_answer'] });
  assert.deepEqual([down.status, down.data.changed, down.data.feedback.reasons], [200, true, ['not_clear', 'wrong_answer']]);
  record('chat-feedback/v1', 'put-down-reasons', down);

  const invalid = await put({ value: 'down', comment: 'free text is refused' });
  assert.deepEqual([invalid.status, invalid.data.error.code], [400, 'CHAT_REQUEST_INVALID']);
  record('error-coded/v1', 'chat-feedback-invalid', invalid);
  const missing = await w.call('/api/v1/chat/turns/turn-does-not-exist/feedback', { method: 'PUT', body: { value: 'up' } });
  assert.deepEqual([missing.status, missing.data.error.code], [404, 'CHAT_TURN_NOT_FOUND']);
  record('error-coded/v1', 'chat-turn-not-found', missing);
  // The limit is 30 a minute per adult; six calls are already counted (the 503 is refused before the limiter; the 403 is counted).
  for (let i = 0; i < 24; i += 1) assert.equal((await put({ value: 'down' })).status, 200);
  const limited = await put({ value: 'up' });
  assert.deepEqual([limited.status, limited.data.error.code], [429, 'CHAT_FEEDBACK_RATE_LIMITED']);
  record('error-coded/v1', 'chat-feedback-rate-limited', limited);
});

// S5c: the once-per-adult NPS prompt. The backend decides when (nps_due on the 3rd answered question, analytics consent active) and POST /chat/nps closes it.
// Fixtures are written by this test's own writer (UPDATE_FE_FIXTURES=1), never by hand, from the synthetic family L1 only.
test('fe-contract: nps_due on the third answered turn and the NPS route (answered, dismissed, errors) match the committed fixtures', opts, async t => {
  const env = { ...ENV, CHAT_FEEDBACK_ENABLED: 'true', ANALYTICS_ENABLED: 'true', ANALYTICS_DISTINCT_ID_SALT: 'test-analytics-salt-not-a-secret' };
  const prepare = async () => {
    const w = await world(t, { env });
    const { a, holding, services, pool } = w;
    await pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = $1", [holding.id]);
    await insertProfile(w);
    await insert(pool, 'consent_grants', { id: 'an-a', household_id: a.household, subject_adult_id: a.adult, purpose: 'analytics' });
    await insert(pool, 'consent_scopes', { id: 'an-a-scope', consent_grant_id: 'an-a', resource_type: 'household', action: 'share', data_category: 'usage_events', recipient: 'posthog' });
    const wording = (await services.consents.grant({ householdId: a.household, subjectAdultId: a.adult, purpose: 'coverage_reconstruction',
      scopes: [{ resourceType: 'case', resourceId: a.case, action: 'derive', dataCategory: 'insurance_document' }] })).id;
    await services.memoryFacts.insertFact({
      householdId: a.household, holdingId: holding.id, factKey: 'waiting_initial', tier: 'ida_wording', status: 'reviewed_reference', value: { value: { days: 30 }, alternatives: [] },
      consentGrantId: wording, provenance: { sourceDocumentId: a.document }, referenceRef: { refId: 'ref-1', cacheKey: 'cache-1', version: '1', quote: 'as published' },
    });
    const created = await w.call('/api/v1/chat/threads', { method: 'POST', body: { household_id: a.household, holding_id: holding.id } });
    assert.equal(created.status, 201, created.text);
    w.ids.register(created.data.thread.id, '<threadId>');
    const answered = async () => {
      const turn = await w.call(`/api/v1/chat/threads/${created.data.thread.id}/turns`, { method: 'POST', body: { message: 'What is the initial waiting period on my policy?' } });
      assert.equal(turn.status, 200, turn.text);
      return parseSse(turn.text);
    };
    return { w, answered, nps: body => w.call('/api/v1/chat/nps', { method: 'POST', body }) };
  };
  const record = (w, contract, name, result) => checkFixture(contract, name, { status: result.status, body: w.ids.scrub(result.data) });

  const one = await prepare();
  const early = await one.nps({ score: 9 });
  assert.deepEqual([early.status, early.data.error.code], [409, 'CHAT_NPS_NOT_DUE']);
  record(one.w, 'error-coded/v1', 'chat-nps-not-due', early);
  const flags = [];
  let third;
  for (let i = 0; i < 3; i += 1) { third = await one.answered(); flags.push(third.find(frame => frame.event === 'answer').data.nps_due); }
  assert.deepEqual(flags, [false, false, true]);
  for (const frame of third) for (const key of ['turn_id', 'message_id']) one.w.ids.register(frame.data?.[key], `<${key}>`);
  const answer = third.find(frame => frame.event === 'answer').data;
  for (const fact of answer.facts_used ?? []) one.w.ids.register(fact.fact_id, `<factId:${fact.fact_key}>`);
  answer.card.sources.forEach((source, index) => one.w.ids.register(source.id, `<sourceId:${index}>`));
  checkFixture('chat-sse/v1', 'turn-nps-due', one.w.ids.scrub(third));
  const scored = await one.nps({ score: 9 });
  assert.deepEqual([scored.status, scored.data], [200, { nps: { closed: 'answered' } }]);
  record(one.w, 'chat-nps/v1', 'answered', scored);

  const two = await prepare();
  for (let i = 0; i < 3; i += 1) await two.answered();
  const dismissed = await two.nps({ dismissed: true });
  assert.deepEqual([dismissed.status, dismissed.data], [200, { nps: { closed: 'dismissed' } }]);
  record(two.w, 'chat-nps/v1', 'dismissed', dismissed);
  const closed = await two.nps({ score: 9 });
  assert.deepEqual([closed.status, closed.data.error.code], [409, 'CHAT_NPS_CLOSED']);
  record(two.w, 'error-coded/v1', 'chat-nps-closed', closed);
});

// RM2.5 (T4): the cover profile of the synthetic household with two holdings. Holding 1 is at confirm_people with one confirmed person and
// facts of every kind (own PDF reading, conflicting, owner statement, unknown); holding 2 is ready. The route output is the only producer.
test('fe-contract: cover-profile v1 matches the committed fixture and refuses a stranger like a missing household', opts, async t => {
  const w = await world(t);
  const { a, pool, services, holding } = w;
  await insertProfile(w);
  await pool.query("UPDATE policy_holdings SET status = 'parsed', members_refresh_outcome = 'refreshed', members_refreshed_at = now() WHERE id = $1", [holding.id]);
  await pool.query("UPDATE holding_members SET state = 'confirmed' WHERE holding_id = $1 AND row_key = 'r1'", [holding.id]);
  // Holding 2: its own document and profile, one person whose step answers are stored, so nothing is left to ask (ready).
  await insert(pool, 'document_uploads', { id: 'document-a2', household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult, consent_grant_id: a.consent });
  const second = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: 'document-a2', kind: 'retail_health', policyId: a.policy });
  await insert(pool, 'policy_profiles', { id: 'profile-a2', household_id: a.household, case_id: a.case, document_id: 'document-a2', source_version: '1', uin: 'ABCHLIP12345V022021', uin_state: 'reported', confirmation_source: 'user_statement', confirmed_at: NOW.toISOString(), confirmed_by_adult_id: a.adult });
  await services.policyHoldings.link({ householdId: a.household, adultId: a.adult, holdingId: second.id, policyProfileId: 'profile-a2' });
  await pool.query("UPDATE policy_holdings SET status = 'parsed', members_refresh_outcome = 'refreshed', members_refreshed_at = now() WHERE id = $1", [second.id]);
  await new HoldingMemberRepository(w.db, { households: services.households, columnCrypto: services.columnCrypto })
    .replaceRead({ householdId: a.household, holdingId: second.id, documentId: 'document-a2', consentGrantId: a.consent, members: [reading('r3', 'Kabir Verma', 'son')] });
  await pool.query("UPDATE holding_members SET state = 'confirmed', relation_to_owner = 'son', conditions_answered_at = now(), insurer_check_answered_at = now() WHERE holding_id = $1", [second.id]);
  const reconstruction = (await services.consents.grant({ householdId: a.household, subjectAdultId: a.adult, purpose: 'coverage_reconstruction',
    scopes: [{ resourceType: 'case', resourceId: a.case, action: 'derive', dataCategory: 'insurance_document' }] })).id;
  const own = (factKey, status, value) => services.memoryFacts.insertFact({
    householdId: a.household, holdingId: holding.id, factKey, tier: 'own_pdf', status, value, consentGrantId: reconstruction,
    provenance: { sourceDocumentId: a.document, sourcePageId: a.page }, blockIndex: 3,
  });
  await own('sum_insured', 'extracted_unverified', { value: { amountMinor: 50000000 }, alternatives: [] });
  await own('end_date', 'conflicting', { value: { iso: '2026-03-31' }, alternatives: [] });
  await services.memoryFacts.insertFact({ householdId: a.household, adultId: a.adult, holdingId: holding.id, factKey: 'start_date', tier: 'user_declaration', status: 'user_confirmed', value: { value: { iso: '2025-04-01' }, alternatives: [] }, consentGrantId: 'pi-a', captureMethod: 'typed' });
  w.ids.register(second.id, '<holdingId:2>');
  w.ids.register(a.page, '<pageId>');
  await w.registerRows();
  for (const row of (await pool.query('SELECT id, row_key, member_id FROM holding_members WHERE holding_id = $1', [second.id])).rows) {
    w.ids.register(row.id, `<rowId:${row.row_key}>`);
    if (row.member_id) w.ids.register(row.member_id, `<memberId:${row.row_key}>`);
  }
  const response = await w.call(`/api/v1/households/${a.household}/cover-profile`);
  assert.equal(response.status, 200, response.text);
  assert.equal(response.text.includes(INVENTED_UIN), false);
  assert.deepEqual(response.data.holdings.map(item => item.setupStep).sort(), ['confirm_people', 'ready']);
  // The route orders by creation, then id; both holdings may share a timestamp, so the fixture is keyed by setup step order of ids it knows.
  const ordered = { ...response.data, holdings: [...response.data.holdings].sort((x, y) => x.setupStep.localeCompare(y.setupStep)) };
  checkFixture('cover-profile/v1', 'two-holdings', { status: response.status, body: w.ids.scrub(ordered) });
  const stranger = await w.call(`/api/v1/households/${a.household}/cover-profile`, { token: w.tokenB });
  const missing = await w.call('/api/v1/households/household-missing/cover-profile');
  assert.deepEqual([stranger.status, stranger.data.error.code], [404, 'HOLDING_NOT_FOUND']);
  assert.equal(stranger.text, missing.text);
  checkFixture('error-coded/v1', 'cover-profile-not-found', { status: stranger.status, body: w.ids.scrub(stranger.data) });
});
