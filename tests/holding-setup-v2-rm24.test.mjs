import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createApiServer } from '../src/server/create-server.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { HoldingMemberRepository } from '../src/backend/repositories/holding-member-repository.js';
import { eraseMemoryForDocuments, eraseMemoryForHousehold } from '../src/backend/repositories/memory-erasure.js';
import { CONDITIONS } from '../src/contracts/holding-setup.js';
import { DISPUTE_FACT_KEY, DISPUTE_SCOPE_KEY, disputedIdsOf, encodeDisputes } from '../src/features/holding-setup/index.js';
import { disputesByMember, isDisputedLabel } from '../src/backend/services/listed-disputes-join.js';

// Holding setup v2, step 4 listed-chip disagreement (RM2.4 T3, docs/build/evals/RM2.6.md "T3 design"). A person who unticks a condition the schedule lists
// ("Mum does not have diabetes") records ONE member-scoped user_declaration memory fact; the schedule reading is never touched and no declaration is
// written for it. Synthetic family L1 only (Ravi self/owner, Asha spouse, Kabir son, Sunita mother with a listed condition). Needs PostgreSQL.

const opts = postgresTestOptions();
const ENV = { HOLDINGS_ENABLED: 'true', KNOWVIA_BOOTSTRAP_TOKEN: 'coversaath-test-bootstrap-token-0024' };
const NOW = new Date('2026-12-01T00:00:00Z');

const reading = (rowKey, printedName, relationPrinted, extra = {}) => ({
  rowKey, printedName, relationPrinted, listedConditions: null, insuredSince: null, page: 1, blockIndex: Number(rowKey.slice(1)), ...extra,
});
// What a schedule prints for each setup condition; `other` is a free-text condition. Sunita's row lists exactly one.
const PRINTED = {
  diabetes: 'Diabetes Mellitus', hypertension: 'Hypertension', asthma: 'Asthma', heart_disease: 'Heart', thyroid: 'Thyroid', kidney: 'Kidney',
  cancer_history: 'Cancer', mental_health: 'Depression', other: 'Synthetic Rare Condition',
};
const scheduleListing = (conditionId, extra = {}) => [
  reading('r1', 'Ravi Verma', 'self'),
  reading('r2', 'Asha Verma', 'spouse'),
  reading('r3', 'Kabir Verma', 'son'),
  reading('r4', 'Sunita Verma', 'mother', { listedConditions: { ids: [conditionId], raw: [PRINTED[conditionId]] }, ...extra }),
];

async function world(t, { schedule = scheduleListing('diabetes'), env = ENV } = {}) {
  const fresh = await freshDatabase(t);
  const { handle, db } = fresh;
  const pool = handle.pool;
  const events = [];
  const services = createBackendServices(db, { env, clock: () => NOW, onWarn: event => events.push(event) });
  const a = await seedWorld(pool, 'a');
  const b = await seedWorld(pool, 'b');
  await insert(pool, 'consent_grants', { id: 'pi-a', household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(pool, 'adult_users', { id: 'adult-a2' });
  await insert(pool, 'household_roles', { id: 'role-a2', household_id: a.household, adult_user_id: 'adult-a2', role: 'member' });
  await insert(pool, 'consent_grants', { id: 'pi-a2', household_id: a.household, subject_adult_id: 'adult-a2', purpose: 'profile_intake' });
  await services.app.updateMember({ adultId: a.adult }, a.household, a.member, { displayName: 'Ravi Verma' });
  const tokenA = (await services.auth.issueSession({ adultUserId: a.adult })).token;
  const tokenB = (await services.auth.issueSession({ adultUserId: b.adult })).token;
  const tokenA2 = (await services.auth.issueSession({ adultUserId: 'adult-a2' })).token;
  const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await new HoldingMemberRepository(db, { households: services.households, columnCrypto: services.columnCrypto })
    .replaceRead({ householdId: a.household, holdingId: holding.id, documentId: a.document, consentGrantId: a.consent, members: schedule });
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
  // PED wait 1095 days from a cover start of 1 Apr 2025 (so a listed condition waits until 31 Mar 2028 on the test day).
  const wording = (await services.consents.grant({ householdId: a.household, subjectAdultId: a.adult, purpose: 'coverage_reconstruction',
    scopes: [{ resourceType: 'case', resourceId: a.case, action: 'derive', dataCategory: 'insurance_document' }] })).id;
  await services.memoryFacts.insertFact({
    householdId: a.household, holdingId: holding.id, factKey: 'waiting_ped', tier: 'ida_wording', status: 'extracted_unverified', value: { value: { days: 1095 }, alternatives: [] },
    consentGrantId: wording, provenance: { sourceDocumentId: a.document }, referenceRef: { refId: 'ref-ped', cacheKey: 'cache-1', version: '1', quote: 'synthetic wording quote' },
  });
  await services.memoryFacts.insertFact({
    householdId: a.household, adultId: a.adult, holdingId: holding.id, factKey: 'start_date', tier: 'user_declaration', status: 'user_confirmed', value: { value: { iso: '2025-04-01' }, alternatives: [] },
    consentGrantId: 'pi-a', captureMethod: 'typed',
  });
  const server = createApiServer({ database: db, env, backendServices: { ...services, holdingProducts } });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (path, { method = 'GET', body, token = tokenA } = {}) => {
    const response = await fetch(base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const text = await response.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: response.status, data, text };
  };
  const path = `/api/v1/holdings/${holding.id}/setup`;
  const get = (token = tokenA) => call(path, { token });
  const post = (body, token = tokenA) => call(`${path}/answers`, { method: 'POST', token, body });
  const rows = async (sql, params = []) => (await pool.query(sql, params)).rows;
  const count = async (table, where = '1=1', params = []) => Number((await pool.query(`SELECT count(*) AS c FROM ${table} WHERE ${where}`, params)).rows[0].c);
  const disputes = () => rows(`SELECT * FROM household_memory_facts WHERE fact_key = '${DISPUTE_FACT_KEY}' ORDER BY created_at, id`);
  const current = async () => (await services.memoryFacts.listCurrent({ householdId: a.household, adultId: a.adult, holdingId: holding.id, factKeys: [DISPUTE_FACT_KEY] })).facts;
  return { ...fresh, pool, services, a, b, holding, events, call, get, post, rows, count, disputes, current, tokenA, tokenB, tokenA2 };
}

const rowOf = (view, name) => view.items.find(item => item.displayName === name);
const tap = (step, answers, view, extra = {}) => ({ step, answers, inputKind: 'tap', ifMatch: view.revision, ...extra });
const declaredAnswers = (view, byName = {}) => ({
  members: view.items.map(item => {
    const spec = byName[item.displayName] ?? {};
    return { rowId: item.rowId, keptListed: spec.keptListed ?? item.listed.map(listed => listed.conditionId), added: spec.added ?? ['none'], ...(spec.notSure === undefined ? {} : { notSure: spec.notSure }) };
  }),
});

async function toDeclared(w) {
  let view = (await w.get()).data;
  let posted = await w.post(tap('confirm_policy', { choice: 'confirm', candidateId: view.items[0].candidateId }, view));
  assert.equal(posted.status, 200, posted.text);
  view = posted.data;
  const relation = { 'Ravi Verma': 'self', 'Asha Verma': 'spouse', 'Kabir Verma': 'son', 'Sunita Verma': 'mother' };
  posted = await w.post(tap('confirm_people', { members: view.items.map(item => ({ rowId: item.rowId, action: 'confirm', relationToOwner: relation[item.displayName] })) }, view));
  assert.equal(posted.status, 200, posted.text);
  assert.equal(posted.data.step, 'declared_conditions');
  return posted.data;
}

const sunitaMemberId = async w => (await w.rows("SELECT member_id FROM holding_members WHERE row_key = 'r4'"))[0].member_id;
const unticked = view => declaredAnswers(view, { 'Sunita Verma': { keptListed: [] } });

test('unticking a listed chip writes one sealed member-scoped dispute and leaves the reading and the declarations alone, for every condition', opts, async t => {
  assert.deepEqual(Object.keys(PRINTED).sort(), [...CONDITIONS].sort(), 'every setup condition is covered');
  for (const conditionId of CONDITIONS) {
    const w = await world(t, { schedule: scheduleListing(conditionId) });
    const view = await toDeclared(w);
    assert.deepEqual(rowOf(view, 'Sunita Verma').listed.map(listed => listed.conditionId), [conditionId]);
    const listingBefore = (await w.rows("SELECT listed_conditions_enc FROM holding_members WHERE row_key = 'r4'"))[0].listed_conditions_enc;
    const posted = await w.post(tap('declared_conditions', unticked(view), view));
    assert.equal(posted.status, 200, posted.text);
    const [dispute, ...extra] = await w.disputes();
    assert.equal(extra.length, 0, `${conditionId}: exactly one row`);
    assert.deepEqual(
      [dispute.fact_key, dispute.scope_key, dispute.source_tier, dispute.status, dispute.capture_method, dispute.holding_id, dispute.subject_member_id, dispute.member_scope, dispute.source_document_id, dispute.consent_grant_id, dispute.superseded_at],
      [DISPUTE_FACT_KEY, DISPUTE_SCOPE_KEY, 'user_declaration', 'user_confirmed', 'box_confirm', w.holding.id, await sunitaMemberId(w), 'dependent', w.a.document, 'pi-a', null], conditionId);
    assert.match(dispute.value_enc, /^enc2[.]/);
    assert.equal(dispute.value_enc.includes(conditionId), false, 'the raw column holds no condition id');
    assert.equal(dispute.scope_key.includes(conditionId) || dispute.scope_key.includes(await sunitaMemberId(w)), false, 'the plain scope key names neither a member nor a condition');
    const [stored] = await w.current();
    assert.deepEqual([...disputedIdsOf(stored)], [conditionId]);
    // The reading is byte-identical and nothing was declared for the dropped chip.
    assert.equal((await w.rows("SELECT listed_conditions_enc FROM holding_members WHERE row_key = 'r4'"))[0].listed_conditions_enc, listingBefore, 'the reading was changed');
    assert.equal(await w.count('member_declarations'), 0);
    assert.equal(await w.count('holding_members', 'conditions_answered_at IS NOT NULL'), 4);
  }
});

test('a replay writes nothing; re-ticking the chip writes "none" and supersedes the dispute', opts, async t => {
  const w = await world(t);
  const view = await toDeclared(w);
  const body = tap('declared_conditions', unticked(view), view);
  const first = await w.post(body);
  assert.equal(first.status, 200, first.text);
  const replay = await w.post(body);
  assert.deepEqual([replay.status, replay.data], [200, first.data]);
  assert.equal((await w.disputes()).length, 1, 'a replayed answer wrote nothing');
  // The step is re-opened for Sunita only (as an edit flow would); the same answer is an identical write, a no-op.
  await w.pool.query("UPDATE holding_members SET conditions_answered_at = NULL WHERE row_key = 'r4'");
  let reopened = (await w.get()).data;
  assert.equal(reopened.step, 'declared_conditions');
  assert.deepEqual(reopened.items.map(item => item.displayName), ['Sunita Verma']);
  assert.equal((await w.post(tap('declared_conditions', unticked(reopened), reopened))).status, 200);
  assert.equal((await w.disputes()).length, 1, 'an identical write is a no-op');
  // Re-ticking: keeping the chip while a dispute exists writes the "none" sentinel and supersedes the old row.
  await w.pool.query("UPDATE holding_members SET conditions_answered_at = NULL WHERE row_key = 'r4'");
  reopened = (await w.get()).data;
  assert.equal((await w.post(tap('declared_conditions', declaredAnswers(reopened), reopened))).status, 200);
  const all = await w.disputes();
  assert.equal(all.length, 2);
  assert.equal(all.filter(row => row.superseded_at === null).length, 1);
  const [now] = await w.current();
  assert.equal(disputedIdsOf(now).size, 0, 'the current row no longer disputes anything');
  assert.deepEqual(encodeDisputes([]), { value: { text: 'none' }, alternatives: [] });
  assert.equal(await w.count('member_declarations'), 0);
});

test('keeping every listed chip, or answering "None" without unticking, writes no dispute; owner-added people never produce one', opts, async t => {
  const w = await world(t);
  const view = await toDeclared(w);
  assert.equal((await w.post(tap('declared_conditions', declaredAnswers(view, { 'Asha Verma': { added: ['hypertension'] } }), view))).status, 200);
  assert.equal((await w.disputes()).length, 0);
  // A person added by the owner has no listing (and no document), so there is nothing to untick.
  const added = await world(t, { schedule: [] });
  let addedView = (await added.get()).data;
  addedView = (await added.post(tap('confirm_policy', { choice: 'confirm', candidateId: addedView.items[0].candidateId }, addedView))).data;
  const picked = await added.post({ step: 'confirm_people', answers: { members: [], added: [{ name: 'Ravi Verma', relationToOwner: 'self' }] }, inputKind: 'typed', ifMatch: addedView.revision });
  assert.equal(picked.data.step, 'declared_conditions');
  assert.deepEqual(picked.data.items[0].listed, []);
  assert.equal((await added.post(tap('declared_conditions', declaredAnswers(picked.data), picked.data))).status, 200);
  assert.equal((await added.disputes()).length, 0);
});

test('the ready step shows the listed reading, the dispute and "depends"; a kept chip stays the plain PED line', opts, async t => {
  const w = await world(t);
  const view = await toDeclared(w);
  const done = await w.post(tap('declared_conditions', unticked(view), view));
  assert.equal(done.status, 200, done.text);
  assert.equal(done.data.step, 'ready');
  const mother = done.data.summary.people.find(person => person.displayName === 'Sunita Verma');
  assert.equal(mother.conditions.length, 1, 'the reading stays: the listed condition is still one of her lines');
  assert.deepEqual([mother.conditions[0].listedInPolicy, mother.conditions[0].declaredToInsurer], [true, null]);
  assert.deepEqual([mother.conditions[0].ped.state, mother.conditions[0].ped.verdict, mother.conditions[0].ped.coveredFrom], ['conflicting', 'depends', null]);
  assert.equal(mother.conditions[0].line, 'Diabetes - listed in your policy, you said it does not apply - if the insurer has it on record, PED wait 1095 days');
  assert.ok(done.data.summary.lines.includes('Mother (Sunita Verma): Diabetes (listed in your policy; you said it does not apply)'), done.data.summary.lines.join('\n'));
  assert.equal(done.data.summary.detailLines.some(line => /covered from/.test(line) && line.startsWith('Mother')), false);
  const kept = await world(t);
  const keptView = await toDeclared(kept);
  const plain = await kept.post(tap('declared_conditions', declaredAnswers(keptView), keptView));
  assert.ok(plain.data.summary.detailLines.includes('Mother (Sunita Verma) - Diabetes - listed in your policy - PED wait 1095 days, covered from 31 Mar 2028'));
});

test('guardian parity: a listed chip of another active adult cannot be unticked by the owner (403 MEMBER_PROTECTED), nothing is written', opts, async t => {
  const w = await world(t);
  const view = await toDeclared(w);
  await w.pool.query('UPDATE household_members SET adult_user_id = $1 WHERE id = $2', ['adult-a2', await sunitaMemberId(w)]);
  const body = tap('declared_conditions', unticked(view), view);
  const blocked = await w.post(body);
  assert.deepEqual([blocked.status, blocked.data.error.code], [403, 'MEMBER_PROTECTED']);
  assert.equal((await w.disputes()).length, 0);
  assert.equal(await w.count('holding_members', 'conditions_answered_at IS NOT NULL'), 0);
  // An added chip for the same person is refused the same way today, so the dispute is no weaker than a declaration.
  const addedBlocked = await w.post(tap('declared_conditions', declaredAnswers(view, { 'Sunita Verma': { added: ['asthma'] } }), view));
  assert.deepEqual([addedBlocked.status, addedBlocked.data.error.code], [403, 'MEMBER_PROTECTED']);
  assert.equal(await w.count('member_declarations'), 0);
});

test('another adult\'s grant id in the body never becomes the grant of the row; a stranger and a non-owner get 404 and write nothing', opts, async t => {
  const w = await world(t);
  const view = await toDeclared(w);
  const foreign = await w.post({ ...tap('declared_conditions', unticked(view), view), consentGrantId: 'pi-a2' });
  assert.equal(foreign.status, 200, foreign.text);
  const [dispute] = await w.disputes();
  assert.equal(dispute.consent_grant_id, 'pi-a', 'the acting adult\'s own grant');
  assert.equal(await w.count('household_memory_facts', "consent_grant_id = 'pi-a2'"), 0);
  const fresh = await world(t);
  const freshView = await toDeclared(fresh);
  for (const token of [fresh.tokenB, fresh.tokenA2]) {
    const result = await fresh.post(tap('declared_conditions', unticked(freshView), freshView), token);
    assert.deepEqual([result.status, result.data.error.code], [404, 'HOLDING_NOT_FOUND']);
    assert.equal(/consent|holdingId|jobs/.test(result.text), false);
  }
  assert.equal((await fresh.disputes()).length, 0);
});

test('no consent: a revoked profile_intake grant refuses the untick and writes nothing', opts, async t => {
  const w = await world(t);
  const view = await toDeclared(w);
  await w.pool.query("UPDATE consent_grants SET revoked_at = '2026-11-30T00:00:00.000Z' WHERE id = 'pi-a'");
  const blocked = await w.post(tap('declared_conditions', unticked(view), view));
  assert.deepEqual([blocked.status, blocked.data.error.code], [403, 'CONSENT_REQUIRED']);
  assert.equal((await w.disputes()).length, 0);
});

test('erasure: revoking the grant, removing the member, withdrawing the document and erasing the household each remove the dispute; the reading goes only with its document or holding', opts, async t => {
  // Revoke profile_intake: the dispute goes, the schedule reading stays (it was read under the document grant).
  const revoked = await world(t);
  let view = await toDeclared(revoked);
  await revoked.post(tap('declared_conditions', unticked(view), view));
  assert.equal((await revoked.disputes()).length, 1);
  const listingRows = await revoked.count('holding_members', "row_key = 'r4' AND listed_conditions_enc IS NOT NULL");
  await revoked.services.consents.revoke({ grantId: 'pi-a', revokedByAdultId: revoked.a.adult, reason: 'synthetic' });
  assert.equal((await revoked.disputes()).length, 0);
  assert.ok(listingRows >= 1);

  const removed = await world(t);
  view = await toDeclared(removed);
  await removed.post(tap('declared_conditions', unticked(view), view));
  await removed.services.householdApp.deleteMember({ householdId: removed.a.household, actorAdultId: removed.a.adult, memberId: await sunitaMemberId(removed) });
  assert.equal((await removed.disputes()).length, 0, 'member removal');

  const withdrawn = await world(t);
  view = await toDeclared(withdrawn);
  await withdrawn.post(tap('declared_conditions', unticked(view), view));
  await withdrawn.db.transaction(() => eraseMemoryForDocuments(withdrawn.db, { householdId: withdrawn.a.household, documentIds: [withdrawn.a.document] }));
  assert.equal((await withdrawn.disputes()).length, 0, 'document withdrawal');
  assert.equal(await withdrawn.count('holding_members', "row_key = 'r4'"), 0, 'the reading goes with its own document');

  const household = await world(t);
  view = await toDeclared(household);
  await household.post(tap('declared_conditions', unticked(view), view));
  await household.db.transaction(() => eraseMemoryForHousehold(household.db, { householdId: household.a.household }));
  assert.equal((await household.disputes()).length, 0, 'household erasure');
});

test('logs: setup and chat events carry ids, the step and an outcome, never a condition, a label, a name or the dispute', opts, async t => {
  const w = await world(t);
  const view = await toDeclared(w);
  const done = await w.post({ step: 'declared_conditions', inputKind: 'typed', ifMatch: view.revision, answers: { members: view.items.map(item => (item.displayName === 'Kabir Verma'
    ? { rowId: item.rowId, keptListed: [], added: ['other'], otherLabel: 'Zorblax syndrome' } : { rowId: item.rowId, keptListed: [], added: ['none'] })) } });
  assert.equal(done.status, 200, done.text);
  assert.ok(w.events.some(event => event.event === 'holding_setup.answered' && event.step === 'declared_conditions'), JSON.stringify(w.events));
  const logged = JSON.stringify(w.events);
  for (const text of ['Zorblax', 'zorblax', 'diabetes', 'Diabetes', 'Sunita', 'Kabir', 'Ravi', 'does not apply', DISPUTE_FACT_KEY, 'SYNTHUIN1', 'ABCHLIP12345V012021']) assert.equal(logged.includes(text), false, `"${text}" in the log: ${logged}`);
});

test('the join helper keeps only user-tier rows under the fixed scope, per holding, and matches printed labels through the lexicon', () => {
  const fact = (extra = {}) => ({ id: 'mfact-1', factKey: DISPUTE_FACT_KEY, scopeKey: DISPUTE_SCOPE_KEY, tier: 'user_declaration', supersededAt: null, memberId: 'm1', holdingId: 'h1', value: encodeDisputes(['diabetes', 'other']), ...extra });
  assert.deepEqual([...disputesByMember([fact()]).get('m1').ids].sort(), ['diabetes', 'other']);
  for (const skipped of [{ scopeKey: '' }, { scopeKey: 'diabetes' }, { tier: 'own_pdf' }, { factKey: 'waiting_ped' }, { supersededAt: '2026-12-01' }, { memberId: null }]) {
    assert.equal(disputesByMember([fact(skipped)]).size, 0, JSON.stringify(skipped));
  }
  assert.equal(disputesByMember([fact()], { holdingId: 'h2' }).size, 0, 'a dispute on one policy says nothing about another');
  assert.equal(disputesByMember([fact({ value: encodeDisputes([]) })]).size, 0);
  assert.equal(disputesByMember([fact({ value: { value: { text: 'gout,diabetes' }, alternatives: [] } })]).get('m1').ids.has('gout'), false, 'ids outside the closed list are ignored');
  assert.equal(isDisputedLabel('Diabetes Mellitus', new Set(['diabetes'])), true);
  assert.equal(isDisputedLabel('Diabetes Mellitus', new Set(['asthma'])), false);
  assert.equal(isDisputedLabel('Diabetes Mellitus', new Set()), false);
  assert.deepEqual([...disputedIdsOf({ text: 'asthma,thyroid' })].sort(), ['asthma', 'thyroid'], 'the wrapper-free shape of the pipeline reader');
});
