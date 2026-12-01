import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createApiServer } from '../src/server/create-server.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { SETUP_STEPS } from '../src/contracts/holding-setup.js';
import { HoldingMemberRepository } from '../src/backend/repositories/holding-member-repository.js';
import { eraseMemoryForMember } from '../src/backend/repositories/memory-erasure.js';

// Setup steps over HTTP (chat-quality plan T2.2): GET /api/v1/holdings/{id}/setup and POST .../setup/answers on the synthetic family
// L-S2 (Ravi Verma self/owner, Asha Verma spouse with Hypertension declared and not listed, Kabir Verma son, Sunita Verma mother with
// Diabetes Mellitus listed). Proves the five-step walk with taps only, resume, no skipping, replay and stale revisions, the typed-input
// rule, the zero-people path, sealed storage, erasure, ownership, flag and consent gates. The first step goes through a stub of the
// existing confirm-product path (no registry, no provider). Synthetic data only. Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const ENV = { HOLDINGS_ENABLED: 'true', KNOWVIA_BOOTSTRAP_TOKEN: 'coversaath-test-bootstrap-token-0022' };
const NOW = new Date('2026-12-01T00:00:00Z');

const reading = (rowKey, printedName, relationPrinted, extra = {}) => ({
  rowKey, printedName, relationPrinted, listedConditions: null, insuredSince: null, page: 1, blockIndex: Number(rowKey.slice(1)), ...extra,
});
const SCHEDULE = [
  reading('r1', 'Ravi Verma', 'self'),
  reading('r2', 'Asha Verma', 'spouse'),
  reading('r3', 'Kabir Verma', 'son'),
  reading('r4', 'Sunita Verma', 'mother', { listedConditions: { ids: ['diabetes'], raw: ['Diabetes Mellitus'] } }),
];

async function startApp(database, backendServices) {
  const server = createApiServer({ database, env: ENV, backendServices });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = 'GET', body, token } = {}) => {
    const response = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, data, text };
  };
  return { call, stop: () => new Promise(resolve => server.close(resolve)) };
}

async function world(t, { schedule = SCHEDULE, env = ENV } = {}) {
  const fresh = await freshDatabase(t);
  const { handle, db } = fresh;
  const pool = handle.pool;
  const services = createBackendServices(db, { env, clock: () => NOW });
  const a = await seedWorld(pool, 'a');
  const b = await seedWorld(pool, 'b');
  await insert(pool, 'consent_grants', { id: 'pi-a', household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  // A second adult of household A with the member role: not the owner, so the setup is not theirs.
  await insert(pool, 'adult_users', { id: 'adult-a2' });
  await insert(pool, 'household_roles', { id: 'role-a2', household_id: a.household, adult_user_id: 'adult-a2', role: 'member' });
  const principal = { adultId: a.adult };
  await services.app.updateMember(principal, a.household, a.member, { displayName: 'Ravi Verma' });
  const tokenA = (await services.auth.issueSession({ adultUserId: a.adult })).token;
  const tokenB = (await services.auth.issueSession({ adultUserId: b.adult })).token;
  const tokenA2 = (await services.auth.issueSession({ adultUserId: 'adult-a2' })).token;
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  const holdingB = await services.policyHoldings.create({ householdId: b.household, adultId: b.adult, documentId: b.document, kind: 'retail_health', policyId: b.policy });
  if (schedule.length > 0) {
    await new HoldingMemberRepository(db, { households: services.households, columnCrypto: services.columnCrypto })
      .replaceRead({ householdId: a.household, holdingId: holding.id, documentId: a.document, consentGrantId: a.consent, members: schedule });
  }
  // The people step opens only after the policy is read (RM2.2): this holding is collated and its member refresh finished.
  await pool.query("UPDATE policy_holdings SET status = 'parsed', members_refresh_outcome = 'refreshed', members_refreshed_at = now() WHERE id = $1", [holding.id]);
  // The first step's existing path (confirm-product), stubbed: it links a confirmed policy profile to the holding. No registry, no provider.
  let confirmCalls = 0;
  const holdingProducts = {
    enabled: () => true,
    async candidates() { return { holdingId: holding.id, profileVersion: 0, candidates: [{ candidateId: 'cand-2', insurerName: 'Other Insurer', productName: 'Other Plan', uin: 'OTHERUIN2', insurerSlug: 'other-insurer', rank: 2 }, { candidateId: 'cand-1', insurerName: 'Synthetic Insurer', productName: 'Synthetic Plan', uin: 'SYNTHUIN1', insurerSlug: 'synthetic-insurer', rank: 1 }] }; },
    async confirmProduct({ body }) {
      confirmCalls += 1;
      assert.equal(body.candidateId, 'cand-1');
      await insert(pool, 'policy_profiles', { id: 'profile-a', household_id: a.household, case_id: a.case, document_id: a.document, source_version: '1', uin: 'ABCHLIP12345V012021', uin_state: 'reported', confirmation_source: 'user_statement', confirmed_at: NOW.toISOString(), confirmed_by_adult_id: a.adult });
      await services.policyHoldings.link({ householdId: a.household, adultId: a.adult, holdingId: holding.id, policyProfileId: 'profile-a' });
      return { replay: false };
    },
  };
  // Policy facts the ready step reads: PED wait 1095 days and cover start 1 Apr 2025 (1 Apr 2025 + 1095 days = 31 Mar 2028).
  const wording = (await services.consents.grant({ householdId: a.household, subjectAdultId: a.adult, purpose: 'coverage_reconstruction',
    scopes: [{ resourceType: 'case', resourceId: a.case, action: 'derive', dataCategory: 'insurance_document' }] })).id;
  await services.memoryFacts.insertFact({
    householdId: a.household, holdingId: holding.id, factKey: 'waiting_ped', tier: 'ida_wording', status: 'extracted_unverified', value: { value: { days: 1095 }, alternatives: [] },
    consentGrantId: wording, provenance: { sourceDocumentId: a.document }, referenceRef: { refId: 'ref-ped', cacheKey: 'cache-1', version: '1', quote: 'synthetic wording quote' },
  });
  // The cover start is a personal value, so here it is the owner's own statement.
  await services.memoryFacts.insertFact({
    householdId: a.household, adultId: a.adult, holdingId: holding.id, factKey: 'start_date', tier: 'user_declaration', status: 'user_confirmed', value: { value: { iso: '2025-04-01' }, alternatives: [] },
    consentGrantId: 'pi-a', captureMethod: 'typed',
  });
  const app = await startApp(db, { ...services, holdingProducts });
  t.after(() => app.stop());
  const path = id => `/api/v1/holdings/${id}/setup`;
  const get = (token = tokenA, id = holding.id) => app.call(path(id), { token });
  const post = (body, { token = tokenA, id = holding.id } = {}) => app.call(`${path(id)}/answers`, { method: 'POST', token, body });
  const count = async (table, where = '1=1', params = []) => Number((await pool.query(`SELECT count(*) AS c FROM ${table} WHERE ${where}`, params)).rows[0].c);
  return { ...fresh, pool, services, wording, a, b, holding, holdingB, app, get, post, count, tokenA, tokenB, tokenA2, confirmCalls: () => confirmCalls };
}

const rowOf = (view, name) => view.items.find(item => item.displayName === name);
// The policy step is answered with the candidate the screen showed (T2.R1 check 6).
const confirmPolicy = view => ({ choice: 'confirm', candidateId: view.items[0].candidateId });
const tap = (step, answers, view, extra = {}) => ({ step, answers, inputKind: 'tap', ifMatch: view.revision, ...extra });

// One accepted POST, then a fresh GET that must show the same next step.
async function advance(w, view, body) {
  const posted = await w.post(body);
  assert.equal(posted.status, 200, posted.text);
  const reloaded = await w.get();
  assert.equal(reloaded.data.step, posted.data.step);
  assert.equal(reloaded.data.revision, posted.data.revision);
  assert.ok(posted.data.revision > view.revision, 'the revision only grows');
  return posted.data;
}

async function toConditions(w) {
  let view = (await w.get()).data;
  view = await advance(w, view, tap('confirm_policy', confirmPolicy(view), view));
  const people = ['Ravi Verma:self', 'Asha Verma:spouse', 'Kabir Verma:son', 'Sunita Verma:mother'].map(entry => {
    const [name, relationToOwner] = entry.split(':');
    return { rowId: rowOf(view, name).rowId, action: 'confirm', relationToOwner };
  });
  return advance(w, view, tap('confirm_people', { members: people }, view));
}

test('walk: five steps with taps only; the ready step names each person, condition and PED result', opts, async t => {
  const w = await world(t);
  let view = (await w.get()).data;
  assert.deepEqual([view.step, view.revision], ['confirm_policy', 0]);
  assert.equal(view.legalReview, 'pending');
  view = await toConditions(w);
  assert.equal(w.confirmCalls(), 1);
  assert.equal(view.step, 'declare_conditions');
  const chips = answers => ({ members: view.items.map(item => ({ rowId: item.rowId, conditions: answers[item.displayName] })) });
  view = await advance(w, view, tap('declare_conditions', chips({ 'Ravi Verma': ['none'], 'Asha Verma': ['hypertension'], 'Kabir Verma': ['none'], 'Sunita Verma': ['diabetes'] }), view));
  assert.equal(view.step, 'check_declared');
  assert.equal(view.items.length, 1, 'only Asha is asked: Sunita\'s condition is listed in the policy');
  assert.match(view.items[0].question, /Asha Verma/);
  view = await advance(w, view, tap('check_declared', { items: [{ declarationId: view.items[0].declarationId, answer: 'no' }] }, view));
  assert.equal(view.step, 'ready');
  const lines = view.summary.detailLines;
  assert.ok(lines.includes('Mother (Sunita Verma) - Diabetes - listed in your policy - PED wait 1095 days, covered from 31 Mar 2028'), lines.join('\n'));
  assert.ok(lines.some(line => line.startsWith('Spouse (Asha Verma) - Hypertension')), lines.join('\n'));
  assert.ok(lines.some(line => line.includes('Asha Verma') && line.includes('not declared to the insurer')));
  assert.ok(lines.includes('Son (Kabir Verma) - no conditions declared'));
  assert.equal(view.summary.suggestedQuestions.length, 3);
  const mother = view.summary.people.find(person => person.displayName === 'Sunita Verma');
  assert.deepEqual([mother.conditions[0].listedInPolicy, mother.conditions[0].ped.state, mother.conditions[0].ped.coveredFrom], [true, 'waiting', '2028-03-31']);
  assert.deepEqual(SETUP_STEPS.slice(0, 1), ['confirm_policy']);
  // Sunita's listed condition is a document reading: no declaration was stored for it.
  assert.equal(await w.count('member_declarations'), 1);
});

test('resume: a fresh request mid-walk returns the same pending step', opts, async t => {
  const w = await world(t);
  const view = await toConditions(w);
  const again = (await w.get()).data;
  assert.deepEqual([again.step, again.revision, again.items.map(item => item.rowId)], [view.step, view.revision, view.items.map(item => item.rowId)]);
});

test('no skip: answering check_declared while confirm_people is pending writes nothing', opts, async t => {
  const w = await world(t);
  let view = (await w.get()).data;
  view = await advance(w, view, tap('confirm_policy', confirmPolicy(view), view));
  const before = [await w.count('member_declarations'), await w.count('holding_members', "state = 'confirmed'")];
  const result = await w.post(tap('check_declared', { items: [] }, view));
  assert.deepEqual([result.status, result.data.error.code], [409, 'SETUP_STEP_INVALID']);
  assert.deepEqual([await w.count('member_declarations'), await w.count('holding_members', "state = 'confirmed'")], before);
  assert.equal((await w.get()).data.revision, view.revision);
});

test('double-submit: a replay returns the same body and writes nothing; a stale revision is a conflict', opts, async t => {
  const w = await world(t);
  let view = await toConditions(w);
  const body = tap('declare_conditions', { members: view.items.map(item => ({ rowId: item.rowId, conditions: [item.displayName === 'Asha Verma' ? 'hypertension' : 'none'] })) }, view);
  const first = await w.post(body);
  assert.equal(first.status, 200, first.text);
  const declarations = await w.count('member_declarations');
  const replay = await w.post(body);
  assert.equal(replay.status, 200, replay.text);
  assert.deepEqual(replay.data, first.data);
  assert.equal(await w.count('member_declarations'), declarations);
  // Two answers later the old body is stale, not a replay.
  const checkBody = tap('check_declared', { items: [{ declarationId: first.data.items[0].declarationId, answer: 'yes' }] }, first.data);
  assert.equal((await w.post(checkBody)).status, 200);
  const stale = await w.post(body);
  assert.deepEqual([stale.status, stale.data.error.code], [409, 'SETUP_REVISION_CONFLICT']);
  assert.equal(await w.count('member_declarations'), declarations);
});

test('the revision never falls: erasing a member does not let an old ifMatch match again', opts, async t => {
  const w = await world(t);
  const view = await toConditions(w);
  await w.db.transaction(() => eraseMemoryForMember(w.db, { householdId: w.a.household, memberId: view.members[0].memberId }));
  const after = (await w.get()).data;
  assert.ok(after.revision >= view.revision, 'the stored revision does not depend on how many rows exist');
  const stale = await w.post({ step: after.step, answers: {}, inputKind: 'tap', ifMatch: view.revision - 1 });
  assert.deepEqual([stale.status, stale.data.error.code], [409, 'SETUP_REVISION_CONFLICT']);
});

test('typed answers: a typed field on a tap step is refused, unknown keys are refused, voice is a label only', opts, async t => {
  const w = await world(t);
  const view = await toConditions(w);
  const members = view.items.map(item => ({ rowId: item.rowId, conditions: ['none'] }));
  const typedOnTap = await w.post(tap('declare_conditions', { members: members.map(entry => ({ ...entry, otherLabel: 'Migraine' })) }, view));
  assert.deepEqual([typedOnTap.status, typedOnTap.data.error.code], [400, 'SETUP_ANSWER_INVALID']);
  const unknownKey = await w.post({ ...tap('declare_conditions', { members }, view), audio: 'AAAA' });
  assert.deepEqual([unknownKey.status, unknownKey.data.error.code], [400, 'SETUP_ANSWER_INVALID']);
  const unknownAnswerKey = await w.post(tap('declare_conditions', { members, extra: 1 }, view));
  assert.equal(unknownAnswerKey.status, 400);
  const voice = await w.post({ ...tap('declare_conditions', { members }, view), inputKind: 'voice' });
  assert.equal(voice.status, 200, voice.text);
  assert.equal(JSON.stringify(voice.data).includes('audio'), false);
  assert.equal(await w.count('member_declarations'), 0);
});

test('extractor read nobody: the step lists household members and Add a person; the pick becomes an owner_added row', opts, async t => {
  const w = await world(t, { schedule: [] });
  let view = (await w.get()).data;
  view = await advance(w, view, tap('confirm_policy', confirmPolicy(view), view));
  assert.equal(view.step, 'confirm_people');
  assert.deepEqual(view.items, []);
  assert.ok(view.edgeOptions.some(option => option.value === 'add_person'));
  assert.ok(view.householdMembers.some(member => member.displayName === 'Ravi Verma'));
  // Nobody confirmed is refused: the step is never done with zero rows.
  const nobody = await w.post({ step: 'confirm_people', answers: { members: [] }, inputKind: 'tap', ifMatch: view.revision });
  assert.deepEqual([nobody.status, nobody.data.error.code], [400, 'SETUP_ANSWER_INVALID']);
  assert.equal(await w.count('holding_members'), 0);
  const picked = await w.post({ step: 'confirm_people', answers: { members: [], added: [{ name: 'Ravi Verma', relationToOwner: 'self' }] }, inputKind: 'typed', ifMatch: view.revision });
  assert.equal(picked.status, 200, picked.text);
  assert.equal(picked.data.step, 'declare_conditions');
  const rows = (await w.pool.query('SELECT source, state, member_id, relation_to_owner FROM holding_members')).rows;
  assert.deepEqual(rows.map(row => [row.source, row.state, row.member_id, row.relation_to_owner]), [['owner_added', 'confirmed', w.a.member, 'self']]);
});

test('"Is this you?" on the printed Self row decides the owner link', opts, async t => {
  const w = await world(t);
  let view = (await w.get()).data;
  view = await advance(w, view, tap('confirm_policy', confirmPolicy(view), view));
  const members = view.items.map(item => ({ rowId: item.rowId, action: item.displayName === 'Ravi Verma' ? 'confirm' : 'not_on_policy', ...(item.displayName === 'Ravi Verma' ? { relationToOwner: 'self' } : {}) }));
  const done = await w.post(tap('confirm_people', { members }, view));
  assert.equal(done.status, 200, done.text);
  const rows = (await w.pool.query("SELECT member_id, relation_to_owner FROM holding_members WHERE state = 'confirmed'")).rows;
  assert.deepEqual(rows, [{ member_id: w.a.member, relation_to_owner: 'self' }]);
  // Answered as someone else, the printed Self row does not link the owner's own member.
  const other = await world(t);
  let otherView = (await other.get()).data;
  otherView = await advance(other, otherView, tap('confirm_policy', confirmPolicy(otherView), otherView));
  const asSpouse = otherView.items.map(item => ({ rowId: item.rowId, action: item.displayName === 'Ravi Verma' ? 'confirm' : 'not_on_policy', ...(item.displayName === 'Ravi Verma' ? { relationToOwner: 'spouse' } : {}) }));
  assert.equal((await other.post(tap('confirm_people', { members: asSpouse }, otherView))).status, 200);
  const linked = (await other.pool.query("SELECT member_id FROM holding_members WHERE state = 'confirmed'")).rows[0].member_id;
  assert.notEqual(linked, other.a.member);
});

test('insurer check: No stores false, Not sure leaves null and still answers the step', opts, async t => {
  for (const [answer, expected] of [['no', false], ['unsure', null], ['yes', true]]) {
    const w = await world(t);
    let view = await toConditions(w);
    view = await advance(w, view, tap('declare_conditions', { members: view.items.map(item => ({ rowId: item.rowId, conditions: [item.displayName === 'Asha Verma' ? 'hypertension' : 'none'] })) }, view));
    assert.equal(view.items.length, 1);
    view = await advance(w, view, tap('check_declared', { items: [{ declarationId: view.items[0].declarationId, answer }] }, view));
    assert.equal(view.step, 'ready');
    const [row] = (await w.pool.query('SELECT declared_to_insurer FROM member_declarations')).rows;
    assert.equal(row.declared_to_insurer, expected);
    assert.equal(await w.count('holding_members', 'insurer_check_answered_at IS NOT NULL'), 1);
  }
});

test('sealed at rest, and erased with the member', opts, async t => {
  const w = await world(t);
  let view = await toConditions(w);
  view = await advance(w, view, tap('declare_conditions', { members: view.items.map(item => ({ rowId: item.rowId, conditions: [item.displayName === 'Asha Verma' ? 'hypertension' : 'none'] })) }, view));
  const raw = (await w.pool.query('SELECT label_enc, member_id FROM member_declarations')).rows;
  assert.equal(raw.length, 1);
  assert.match(raw[0].label_enc, /^enc2[.]/);
  assert.equal(raw[0].label_enc.includes('Hypertension') || raw[0].label_enc.includes('hypertension'), false);
  const hash = (await w.pool.query('SELECT setup_last_answer_hash AS h FROM policy_holdings WHERE id = $1', [w.holding.id])).rows[0].h;
  assert.match(hash, /^[0-9a-f]{64}$/);
  await w.db.transaction(() => eraseMemoryForMember(w.db, { householdId: w.a.household, memberId: raw[0].member_id }));
  assert.equal(await w.count('member_declarations'), 0);
});

test('ownership, flag and consent gates', opts, async t => {
  const w = await world(t);
  const missing = await w.get(w.tokenA, 'hold-missing');
  const foreign = await w.get(w.tokenB, w.holding.id);
  const member = await w.get(w.tokenA2, w.holding.id);
  for (const result of [missing, foreign, member]) assert.deepEqual([result.status, result.data.error.code], [404, 'HOLDING_NOT_FOUND']);
  assert.deepEqual(foreign.data, member.data, 'a non-owner and a stranger get the same body');
  const foreignPost = await w.post({ step: 'confirm_policy', answers: { choice: 'confirm' }, inputKind: 'tap', ifMatch: 0 }, { token: w.tokenB });
  assert.deepEqual([foreignPost.status, foreignPost.data.error.code], [404, 'HOLDING_NOT_FOUND']);
  assert.equal(w.confirmCalls(), 0);

  // Consent: a revoked profile_intake grant blocks the write, with a coded error and nothing stored.
  const view = await toConditions(w);
  await w.pool.query("UPDATE consent_grants SET revoked_at = '2026-11-30T00:00:00.000Z' WHERE id = 'pi-a'");
  const blocked = await w.post(tap('declare_conditions', { members: view.items.map(item => ({ rowId: item.rowId, conditions: ['hypertension'] })) }, view));
  assert.deepEqual([blocked.status, blocked.data.error.code], [403, 'CONSENT_REQUIRED']);
  assert.equal(await w.count('member_declarations'), 0);
  assert.equal(await w.count('holding_members', 'conditions_answered_at IS NOT NULL'), 0);
  assert.equal(Object.keys(blocked.data.error).sort().join(), 'code,message', 'only a code and a safe message');
  assert.equal(/Ravi|Asha|Hypertension|stack|SELECT/.test(blocked.text), false);
});

test('flag off: 503 HOLDINGS_DISABLED', opts, async t => {
  const env = { ...ENV, HOLDINGS_ENABLED: 'false' };
  const fresh = await freshDatabase(t);
  const a = await seedWorld(fresh.handle.pool, 'a');
  const services = createBackendServices(fresh.db, { env });
  const token = (await services.auth.issueSession({ adultUserId: a.adult })).token;
  const server = createApiServer({ database: fresh.db, env, backendServices: services });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/v1/holdings/hold-x/setup`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(response.status, 503);
  assert.equal((await response.json()).error.code, 'HOLDINGS_DISABLED');
});

test('error bodies carry a code and a safe message only', opts, async t => {
  const w = await world(t);
  const view = await toConditions(w);
  const stale = await w.post({ step: 'declare_conditions', answers: { members: [] }, inputKind: 'tap', ifMatch: view.revision - 1 });
  assert.equal(stale.status, 409);
  const invalidAnswer = await w.post(tap('declare_conditions', { members: [{ rowId: 'nope', conditions: ['hypertension'] }] }, view));
  assert.equal(invalidAnswer.status, 400);
  for (const result of [stale, invalidAnswer]) {
    assert.deepEqual(Object.keys(result.data.error).sort(), ['code', 'message']);
    assert.equal(/Ravi|Asha|Kabir|Sunita|Hypertension|at \w+ \(|SELECT/.test(result.text), false);
  }
});

// Same canonical text the service hashes (keys sorted); only here to prove the stored value is not its plain digest.
const canonicalText = value => (Array.isArray(value) ? `[${value.map(canonicalText).join(',')}]`
  : value && typeof value === 'object' ? `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalText(value[key])}`).join(',')}}`
    : JSON.stringify(value) ?? 'null');

test('answer hash is keyed: not the plain sha256 of the answer, 64 hex chars; replay and stale still behave (T2.R1 check 1)', opts, async t => {
  const w = await world(t);
  const view = (await w.get()).data;
  const body = tap('confirm_policy', confirmPolicy(view), view);
  const first = await w.post(body);
  assert.equal(first.status, 200, first.text);
  const stored = (await w.pool.query('SELECT setup_last_answer_hash AS h FROM policy_holdings WHERE id = $1', [w.holding.id])).rows[0].h;
  assert.match(stored, /^[0-9a-f]{64}$/);
  const plain = createHash('sha256').update(canonicalText({ step: body.step, ifMatch: body.ifMatch, answers: body.answers, inputKind: body.inputKind })).digest('hex');
  assert.notEqual(stored, plain, 'a plain digest of a closed answer set could be guessed from a database copy');
  const keyed = w.services.columnCrypto.blindIndex('policy_holdings.setup_last_answer_hash', canonicalText({ step: body.step, ifMatch: body.ifMatch, answers: body.answers, inputKind: body.inputKind }));
  assert.equal(stored, keyed, 'HMAC under the data key with the column label');
  // Same answer again: replay path (same body, no second confirmation). A different answer at the stale revision: conflict.
  const replay = await w.post(body);
  assert.deepEqual([replay.status, replay.data], [200, first.data]);
  assert.equal(w.confirmCalls(), 1);
  const different = await w.post({ ...body, answers: { choice: 'confirm', candidateId: 'cand-1', ...{} }, inputKind: 'voice' });
  assert.deepEqual([different.status, different.data.error.code], [409, 'SETUP_REVISION_CONFLICT']);
});

test('policy step shows the best candidate and the POST must echo its candidateId (T2.R1 check 6)', opts, async t => {
  const w = await world(t);
  const view = (await w.get()).data;
  assert.deepEqual(view.items, [{ candidateId: 'cand-1', insurerName: 'Synthetic Insurer', productName: 'Synthetic Plan', uin: 'SYNTHUIN1', insurerSlug: 'synthetic-insurer' }]);
  // RM2.1: the item itself carries the display UIN; nowhere else in the view may a registry identifier appear.
  assert.equal(JSON.stringify({ ...view, items: [] }).toLowerCase().includes('uin'), false, 'no registry identifier is shown outside the item');
  const refused = async answers => {
    const result = await w.post(tap('confirm_policy', answers, view));
    assert.deepEqual([result.status, result.data.error.code], [409, 'SETUP_REVISION_CONFLICT']);
    assert.equal(w.confirmCalls(), 0, 'nothing was confirmed');
    assert.equal((await w.get()).data.revision, view.revision);
  };
  await refused({ choice: 'confirm', candidateId: 'cand-2' });
  await refused({ choice: 'confirm', candidateId: 'cand-unknown' });
  await refused({ choice: 'confirm' });
  const malformed = await w.post(tap('confirm_policy', { choice: 'confirm', candidateId: 7 }, view));
  assert.deepEqual([malformed.status, malformed.data.error.code], [400, 'SETUP_ANSWER_INVALID']);
  const accepted = await w.post(tap('confirm_policy', confirmPolicy(view), view));
  assert.equal(accepted.status, 200, accepted.text);
  assert.equal(w.confirmCalls(), 1);
  assert.equal(accepted.data.step, 'confirm_people');
});

test('people step needs the profile_intake grant: revoked, the POST is refused and no row changes (T2.R1 check 7)', opts, async t => {
  const w = await world(t);
  let view = (await w.get()).data;
  view = await advance(w, view, tap('confirm_policy', confirmPolicy(view), view));
  await w.pool.query("UPDATE consent_grants SET revoked_at = '2026-11-30T00:00:00.000Z' WHERE id = 'pi-a'");
  const members = view.items.map(item => ({ rowId: item.rowId, action: 'confirm', relationToOwner: item.displayName === 'Ravi Verma' ? 'self' : 'other' }));
  const householdMembersBefore = await w.count('household_members');
  const blocked = await w.post(tap('confirm_people', { members }, view));
  assert.deepEqual([blocked.status, blocked.data.error.code], [403, 'CONSENT_REQUIRED']);
  assert.equal(await w.count('holding_members', "state = 'confirmed'"), 0);
  assert.equal(await w.count('household_members'), householdMembersBefore, 'no dependent was created');
  assert.equal((await w.get()).data.revision, view.revision);
  // Add-a-person is the same step and the same rule.
  const added = await w.post({ step: 'confirm_people', answers: { members: members.map(entry => ({ ...entry, action: 'not_on_policy', relationToOwner: undefined })), added: [{ name: 'Someone New', relationToOwner: 'other' }] }, inputKind: 'typed', ifMatch: view.revision });
  assert.deepEqual([added.status, added.data.error.code], [403, 'CONSENT_REQUIRED']);
  assert.equal(await w.count('household_members'), householdMembersBefore);
});

test('no duplicate people: a fixed name matches an existing household member; a second "Me" is refused (T2.R1 check 8)', opts, async t => {
  const schedule = [reading('r1', 'Ravi Verma', 'self'), reading('r2', 'Ashaa Vrma', 'spouse')];
  const w = await world(t, { schedule });
  await insert(w.pool, 'household_members', { id: 'm-asha', household_id: w.a.household, display_name: 'Asha Verma', relationship_label: 'Spouse', member_kind: 'dependent', adult_user_id: null });
  let view = (await w.get()).data;
  view = await advance(w, view, tap('confirm_policy', confirmPolicy(view), view));
  const ravi = rowOf(view, 'Ravi Verma');
  const asha = rowOf(view, 'Ashaa Vrma');
  // Two "Me" answers: refused with 400 and nothing written.
  const membersBefore = await w.count('household_members');
  const twoSelf = await w.post(tap('confirm_people', { members: [{ rowId: ravi.rowId, action: 'confirm', relationToOwner: 'self' }, { rowId: asha.rowId, action: 'confirm', relationToOwner: 'self' }] }, view));
  assert.deepEqual([twoSelf.status, twoSelf.data.error.code], [400, 'SETUP_ANSWER_INVALID']);
  assert.equal(await w.count('holding_members', "state = 'confirmed'"), 0);
  assert.equal(await w.count('household_members'), membersBefore);
  // The corrected spelling is the existing member: linked, not created again.
  const fixed = await w.post({ step: 'confirm_people', inputKind: 'typed', ifMatch: view.revision, answers: { members: [
    { rowId: ravi.rowId, action: 'confirm', relationToOwner: 'self' },
    { rowId: asha.rowId, action: 'confirm', relationToOwner: 'spouse', nameFix: 'Asha Verma' },
  ] } });
  assert.equal(fixed.status, 200, fixed.text);
  assert.equal(await w.count('household_members'), membersBefore, 'no duplicate dependent');
  const linked = (await w.pool.query("SELECT member_id FROM holding_members WHERE state = 'confirmed' AND relation_to_owner = 'spouse'")).rows;
  assert.deepEqual(linked, [{ member_id: 'm-asha' }]);
});

async function walkToReady(w) {
  let view = await toConditions(w);
  view = await advance(w, view, tap('declare_conditions', { members: view.items.map(item => ({ rowId: item.rowId, conditions: [item.displayName === 'Sunita Verma' ? 'diabetes' : 'none'] })) }, view));
  assert.equal(view.step, 'ready');
  return view;
}

test('PED facts by status: a conflicting or unknown fact gives "cannot be worked out", never a covered-from date (T2.R1 check 5)', opts, async t => {
  for (const status of ['extracted_unverified', 'conflicting', 'unknown']) {
    const w = await world(t);
    if (status !== 'extracted_unverified') {
      // Facts are immutable; a newer row supersedes the first, as a re-read of the wording would.
      await w.services.memoryFacts.insertFact({
        householdId: w.a.household, holdingId: w.holding.id, factKey: 'waiting_ped', tier: 'ida_wording', status,
        value: status === 'unknown' ? null : { value: { days: 1095 }, alternatives: [{ days: 730 }] },
        consentGrantId: w.wording, provenance: { sourceDocumentId: w.a.document },
        referenceRef: { refId: 'ref-ped', cacheKey: 'cache-1', version: '1', quote: 'synthetic wording quote' },
      });
    }
    const view = await walkToReady(w);
    const line = view.summary.detailLines.find(item => item.startsWith('Mother (Sunita Verma)'));
    if (status === 'extracted_unverified') assert.match(line, /PED wait 1095 days, covered from 31 Mar 2028$/);
    else {
      assert.equal(line, 'Mother (Sunita Verma) - Diabetes - listed in your policy - waiting period cannot be worked out yet');
      assert.equal(/covered from|PED wait/.test(JSON.stringify(view.summary)), false);
    }
  }
});

test('check_declared completes with two declarations of the same member and condition (T2.R1 check 4)', opts, async t => {
  const w = await world(t);
  let view = await toConditions(w);
  // Two typed free-text conditions for one person arrive as two "other" declarations.
  const asha = rowOf(view, 'Asha Verma');
  view = await advance(w, view, { step: 'declare_conditions', inputKind: 'typed', ifMatch: view.revision, answers: { members: view.items.map(item => (item.rowId === asha.rowId
    ? { rowId: item.rowId, conditions: ['other'], otherLabel: 'Migraine' } : { rowId: item.rowId, conditions: ['none'] })) } });
  assert.equal(view.step, 'check_declared');
  // A second declaration of the same kind, written the way a later edit would: same member, another free-text condition.
  await w.services.declarations.create({ householdId: w.a.household, adultId: w.a.adult, memberId: view.items[0].memberId, kind: 'pre_existing_disease', label: 'Sciatica', holdingId: w.holding.id, declaredToInsurer: null, consentGrantId: 'pi-a' });
  view = (await w.get()).data;
  assert.equal(view.step, 'check_declared');
  assert.equal(view.items.length, 2);
  assert.equal(new Set(view.items.map(item => item.declarationId)).size, 2, 'two distinct items');
  assert.deepEqual(view.items.map(item => item.conditionId), ['other', 'other']);
  const done = await advance(w, view, tap('check_declared', { items: view.items.map((item, index) => ({ declarationId: item.declarationId, answer: index === 0 ? 'yes' : 'no' })) }, view));
  assert.equal(done.step, 'ready');
  const rows = (await w.pool.query('SELECT declared_to_insurer FROM member_declarations ORDER BY declared_to_insurer')).rows;
  assert.deepEqual(rows.map(row => row.declared_to_insurer), [false, true]);
});
