import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { at, insert, seedWorld } from './support/postgres-fixtures.mjs';
import { HoldingMemberRepository } from '../src/backend/repositories/holding-member-repository.js';
import {
  eraseMemoryForConsentGrant, eraseMemoryForDocuments, eraseMemoryForHousehold, eraseMemoryForMember,
} from '../src/backend/repositories/memory-erasure.js';

// Holding member store (migration 076, chat-quality plan T1.2): sealed names and listed conditions of family members under one
// holding. Proves the seal on write and at rest, the AAD binding, RLS, the scope trigger, the row CHECKs, owner isolation, the
// idempotent re-read, and every erasure path (cascade and memory-erasure.js). Synthetic names only. Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const NAME_A = 'Quillberry Testperson';
const NAME_B = 'Marlowe Sampleson';
const CONDITION = 'synthetic-condition-marker';
const code = expected => error => { assert.equal(error.code, expected, `${error.code}: ${error.message}`); return true; };

const readMember = (rowKey, printedName, extra = {}) => ({
  rowKey, printedName, relationPrinted: 'self', listedConditions: { ids: ['diabetes'], raw: [CONDITION] }, insuredSince: '2020-04-01', page: 1, blockIndex: 0, ...extra,
});

async function world(t) {
  const fresh = await freshDatabase(t);
  const { handle, services, db } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  const b = await seedWorld(handle.pool, 'b');
  for (const w of [a, b]) {
    const holding = await services.policyHoldings.create({ householdId: w.household, adultId: w.adult, documentId: w.document, kind: 'retail_health', policyId: w.policy });
    w.holding = holding.id;
  }
  const store = new HoldingMemberRepository(db, { households: services.households, columnCrypto: services.columnCrypto });
  const pool = handle.pool;
  const count = async (where = '1=1', params = []) => Number((await pool.query(`SELECT count(*) AS c FROM holding_members WHERE ${where}`, params)).rows[0].c);
  // A raw document row, for the CHECK and trigger proofs (the repository never writes these shapes).
  const rawRow = (id, over = {}) => {
    const row = {
      id, household_id: a.household, holding_id: a.holding, source: 'document', document_id: a.document, consent_grant_id: a.consent, row_key: `key-${id}`,
      printed_name_enc: 'enc2.k1.AAAA.BBBB.CCCC', page: 1, state: 'read', created_at: at, updated_at: at, ...over,
    };
    const columns = Object.keys(row);
    return pool.query(`INSERT INTO holding_members (${columns.join(', ')}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')})`, columns.map(column => row[column]));
  };
  return { ...fresh, services, store, a, b, count, pool, rawRow };
}

test('holding members: values are sealed on write, raw columns hold only enc2 envelopes, plaintext is refused', opts, async t => {
  const { store, a, pool, rawRow, count } = await world(t);
  await store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: a.document, consentGrantId: a.consent, members: [readMember('r1', NAME_A, { ageBand: '31-45' }), readMember('r2', NAME_B, { relationPrinted: 'spouse', page: 2, ageBand: '31-45' })] });
  const raw = await pool.query('SELECT printed_name_enc, listed_conditions_enc, insured_since_enc, age_band_enc FROM holding_members');
  assert.equal(raw.rows.length, 2);
  for (const row of raw.rows) {
    for (const value of Object.values(row)) {
      assert.match(value, /^enc2[.]/);
      for (const text of [NAME_A, NAME_B, 'Quillberry', 'Marlowe', CONDITION, '2020-04-01', '31-45']) assert.equal(value.includes(text), false);
    }
  }
  // The values open to what was written, through the repository only.
  const { members } = await store.list({ householdId: a.household, adultId: a.adult, holdingId: a.holding });
  assert.deepEqual(members.map(member => member.printedName), [NAME_A, NAME_B]);
  assert.deepEqual(members[0].listedConditions, { ids: ['diabetes'], raw: [CONDITION] });
  assert.equal(members[0].insuredSince, '2020-04-01');
  assert.equal(members[0].ageBand, '31-45');
  // A plaintext value in any sealed column is refused by the CHECK, on INSERT and on UPDATE.
  for (const column of ['printed_name_enc', 'listed_conditions_enc', 'insured_since_enc', 'age_band_enc']) {
    await assert.rejects(rawRow(`plain-${column}`, { [column]: 'plain text value' }), /check constraint/);
    await assert.rejects(pool.query(`UPDATE holding_members SET ${column} = 'plain text value' WHERE row_key = 'r1'`), /check constraint/);
    await assert.rejects(pool.query(`UPDATE holding_members SET ${column} = 'enc1.k1.AAAA.BBBB.CCCC' WHERE row_key = 'r1'`), /check constraint/);
  }
  assert.equal(await count(), 2);
});

test('holding members: a ciphertext copied to another row or column does not open (AAD binds table, column and row id)', opts, async t => {
  const { store, a, pool } = await world(t);
  await store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: a.document, consentGrantId: a.consent, members: [readMember('r1', NAME_A), readMember('r2', NAME_B, { page: 2 })] });
  const ids = (await pool.query('SELECT id FROM holding_members ORDER BY page')).rows.map(row => row.id);
  const original = (await pool.query('SELECT printed_name_enc FROM holding_members WHERE id = $1', [ids[1]])).rows[0].printed_name_enc;
  // Row A's name copied into row B.
  await pool.query('UPDATE holding_members SET printed_name_enc = (SELECT printed_name_enc FROM holding_members WHERE id = $1) WHERE id = $2', [ids[0], ids[1]]);
  await assert.rejects(store.list({ householdId: a.household, adultId: a.adult, holdingId: a.holding }), code('COLUMN_DECRYPTION_FAILED'));
  // Restored, the store opens again: the failure above came from the swap and nothing else.
  await pool.query('UPDATE holding_members SET printed_name_enc = $1 WHERE id = $2', [original, ids[1]]);
  assert.equal((await store.list({ householdId: a.household, adultId: a.adult, holdingId: a.holding })).members.length, 2);
  // Row A's name copied into its own conditions column (another column, same row).
  await pool.query('UPDATE holding_members SET listed_conditions_enc = (SELECT printed_name_enc FROM holding_members WHERE id = $1) WHERE id = $1', [ids[0]]);
  await assert.rejects(store.list({ householdId: a.household, adultId: a.adult, holdingId: a.holding }), code('COLUMN_DECRYPTION_FAILED'));
});

test('holding members: RLS is on and the Data API roles have no access', opts, async t => {
  const { pool } = await world(t);
  const roles = (await pool.query("SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated')")).rows;
  // Same stance as rls-coverage.test.mjs: a server without the Data API roles cannot hold a grant to them, so say the check is vacuous there.
  if (roles.length === 0) t.diagnostic('anon and authenticated do not exist on this server; the privilege check is vacuous here');
  assert.equal((await pool.query(`SELECT relrowsecurity FROM pg_class WHERE oid = 'public.holding_members'::regclass`)).rows[0].relrowsecurity, true);
  for (const role of ['anon', 'authenticated']) {
    if (!roles.some(row => row.rolname === role)) continue;
    for (const privilege of ['SELECT', 'INSERT', 'UPDATE', 'DELETE']) {
      assert.equal((await pool.query('SELECT has_table_privilege($1, $2, $3) AS allowed', [role, 'public.holding_members', privilege])).rows[0].allowed, false, `${role} ${privilege}`);
    }
  }
});

test('holding members: the scope trigger refuses a holding, document, member or grant of another household', opts, async t => {
  const { a, b, pool, rawRow, count } = await world(t);
  await assert.rejects(rawRow('x-holding', { holding_id: b.holding }), /holding member must match a holding of its household/);
  await assert.rejects(rawRow('x-document', { document_id: b.document }), /holding member must match a document of its household/);
  await assert.rejects(rawRow('x-member', { source: 'owner_added', document_id: null, printed_name_enc: null, page: null, member_id: b.member }), /holding member must match a member of its household/);
  await assert.rejects(rawRow('x-grant', { consent_grant_id: b.consent }), /holding member must use a consent grant of its household/);
  // The same checks guard an UPDATE of the link columns.
  await rawRow('ok-1');
  await assert.rejects(pool.query('UPDATE holding_members SET document_id = $1 WHERE id = $2', [b.document, 'ok-1']), /holding member must match a document of its household/);
  await assert.rejects(pool.query('UPDATE holding_members SET consent_grant_id = $1 WHERE id = $2', [b.consent, 'ok-1']), /holding member must use a consent grant of its household/);
  assert.equal(await count(), 1);
  assert.equal(a.household === b.household, false);
});

test('holding members: the row CHECK separates a document row from an owner-added row', opts, async t => {
  const { a, rawRow, count } = await world(t);
  const shape = /holding_members_source_shape/;
  // A document row needs its document, reading grant, printed name and page.
  await assert.rejects(rawRow('d-1', { document_id: null }), shape);
  await assert.rejects(rawRow('d-2', { consent_grant_id: null }), shape);
  await assert.rejects(rawRow('d-3', { printed_name_enc: null }), shape);
  await assert.rejects(rawRow('d-4', { page: null }), shape);
  // An owner-added row needs its member and grant, and carries no printed name, page or listed conditions.
  const owner = { source: 'owner_added', document_id: null, printed_name_enc: null, page: null, member_id: a.member };
  await assert.rejects(rawRow('o-1', { ...owner, member_id: null }), shape);
  await assert.rejects(rawRow('o-2', { ...owner, consent_grant_id: null }), shape);
  await assert.rejects(rawRow('o-3', { ...owner, printed_name_enc: 'enc2.k1.AAAA.BBBB.CCCC' }), shape);
  await assert.rejects(rawRow('o-4', { ...owner, page: 3 }), shape);
  await assert.rejects(rawRow('o-5', { ...owner, listed_conditions_enc: 'enc2.k1.AAAA.BBBB.CCCC' }), shape);
  assert.equal(await count(), 0);
  await rawRow('d-ok');
  await rawRow('o-ok', owner);
  assert.equal(await count(), 2);
});

test('holding members: list is owner-scoped; another household, another holding and a non-owner role see nothing', opts, async t => {
  const { store, services, a, b, pool } = await world(t);
  await store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: a.document, consentGrantId: a.consent, members: [readMember('r1', NAME_A)] });
  await store.replaceRead({ householdId: b.household, holdingId: b.holding, documentId: b.document, consentGrantId: b.consent, members: [readMember('r1', NAME_B)] });
  assert.deepEqual((await store.list({ householdId: a.household, adultId: a.adult, holdingId: a.holding })).members.map(member => member.printedName), [NAME_A]);
  assert.deepEqual((await store.list({ householdId: b.household, adultId: b.adult, holdingId: b.holding })).members.map(member => member.printedName), [NAME_B]);
  // B asks for A's holding inside B's own household, then inside A's household: both are refused with a coded 404.
  await assert.rejects(store.list({ householdId: b.household, adultId: b.adult, holdingId: a.holding }), code('HOLDING_NOT_FOUND'));
  await assert.rejects(store.list({ householdId: a.household, adultId: b.adult, holdingId: a.holding }), code('HOUSEHOLD_NOT_FOUND'));
  // A second adult with the member role can see the household but not who is insured and which conditions are listed.
  await insert(pool, 'adult_users', { id: 'adult-a2' });
  await insert(pool, 'household_roles', { id: 'role-a2', household_id: a.household, adult_user_id: 'adult-a2', role: 'member' });
  await assert.rejects(store.list({ householdId: a.household, adultId: 'adult-a2', holdingId: a.holding }), code('GUARDIAN_REQUIRED'));
  assert.equal(typeof services.households.requireAccess, 'function');
});

test('holding members: replaceRead is idempotent, drops stale read rows, and keeps the owner decisions', opts, async t => {
  const { store, a, b, count } = await world(t);
  const call = members => store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: a.document, consentGrantId: a.consent, members });
  const set = [readMember('r1', NAME_A), readMember('r2', NAME_B, { relationPrinted: 'spouse', page: 2 }), readMember('r3', 'Zephyr Placeholder', { relationPrinted: 'son', page: 3 })];
  const first = await call(set);
  const second = await call(set);
  assert.deepEqual(second.rows, first.rows, 'the same set gives the same row ids and revisions');
  assert.equal(second.removed, 0);
  assert.equal(await count(), 3);
  // A changed value is an update of the same row, with a new revision.
  const changed = await call([readMember('r1', 'Quillberry Renamed'), set[1], set[2]]);
  assert.equal(changed.rows[0].id, first.rows[0].id);
  assert.equal(changed.rows[0].revision, first.rows[0].revision + 1);
  assert.equal(changed.rows[1].revision, first.rows[1].revision);
  // The owner confirms r2 and says r3 is not on the policy; a re-read that omits both keeps both and drops nothing else but r1's stale peers.
  const confirmed = await store.confirm({ householdId: a.household, adultId: a.adult, holdingId: a.holding, rowId: first.rows[1].id, memberId: a.member, relationToOwner: 'spouse', state: 'confirmed', ifMatch: 1 });
  assert.equal(confirmed.state, 'confirmed');
  assert.equal(confirmed.revision, 2);
  await store.confirm({ householdId: a.household, adultId: a.adult, holdingId: a.holding, rowId: first.rows[2].id, state: 'not_on_policy' });
  const reread = await call([readMember('r1', 'Quillberry Renamed')]);
  assert.equal(reread.removed, 0);
  assert.equal(await count(), 3);
  const kept = (await store.list({ householdId: a.household, adultId: a.adult, holdingId: a.holding })).members;
  assert.deepEqual(kept.map(member => member.state).sort(), ['confirmed', 'not_on_policy', 'read']);
  // A stale read row (not confirmed) is removed when a re-read omits it.
  const stale = await call([readMember('r9', 'Tiberius Fresh', { page: 4 })]);
  assert.equal(stale.removed, 1);
  assert.equal(await count(), 3);
  // Re-reading never touches another document's rows, another household's holding, or a revoked grant.
  await assert.rejects(store.replaceRead({ householdId: b.household, holdingId: a.holding, documentId: b.document, consentGrantId: b.consent, members: [] }), code('HOLDING_NOT_FOUND'));
  await assert.rejects(store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: b.document, consentGrantId: a.consent, members: [] }), code('DOCUMENT_NOT_FOUND'));
  await assert.rejects(store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: a.document, consentGrantId: b.consent, members: [] }), code('CONSENT_REQUIRED'));
  await assert.rejects(call([readMember('dup', NAME_A), readMember('dup', NAME_B)]), code('INVALID_REQUEST'));
  await assert.rejects(call([readMember('bad', NAME_A, { relationPrinted: 'cousin' })]), code('INVALID_REQUEST'));
  await assert.rejects(call([readMember('bad', NAME_A, { page: 0 })]), code('INVALID_REQUEST'));
});

test('holding members: confirm checks the revision, the member and the owner', opts, async t => {
  const { store, a, b, pool } = await world(t);
  const { rows: [row] } = await store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: a.document, consentGrantId: a.consent, members: [readMember('r1', NAME_A)] });
  const base = { householdId: a.household, adultId: a.adult, holdingId: a.holding, rowId: row.id };
  await assert.rejects(store.confirm({ ...base, memberId: a.member, state: 'confirmed', ifMatch: 7 }), code('REVISION_CONFLICT'));
  await assert.rejects(store.confirm({ ...base, memberId: b.member, state: 'confirmed' }), code('MEMBER_NOT_FOUND'));
  await assert.rejects(store.confirm({ ...base, state: 'confirmed' }), code('INVALID_REQUEST'));
  await assert.rejects(store.confirm({ ...base, memberId: a.member, state: 'read' }), code('INVALID_REQUEST'));
  await assert.rejects(store.confirm({ ...base, rowId: 'missing', memberId: a.member, state: 'confirmed' }), code('MEMBER_NOT_FOUND'));
  await assert.rejects(store.confirm({ ...base, adultId: b.adult, memberId: a.member, state: 'confirmed' }), code('HOUSEHOLD_NOT_FOUND'));
  assert.equal((await pool.query(`SELECT state FROM holding_members WHERE id = $1`, [row.id])).rows[0].state, 'read');
  const done = await store.confirm({ ...base, memberId: a.member, relationToOwner: 'self', state: 'confirmed', ifMatch: 1 });
  assert.equal(done.memberId, a.member);
  assert.equal(done.relationToOwner, 'self');
});

// Two documents, rows under two grants and two members, for the erasure paths.
async function erasureWorld(t) {
  const w = await world(t);
  const { pool, store, a } = w;
  a.wording = 'wording-a';
  a.consent2 = 'consent2-a';
  a.dependent = 'dependent-a';
  await insert(pool, 'consent_grants', { id: a.consent2, household_id: a.household, subject_adult_id: a.adult });
  await insert(pool, 'document_uploads', { id: a.wording, household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult, consent_grant_id: a.consent2, document_kind: 'policy_wording' });
  await insert(pool, 'household_members', { id: a.dependent, household_id: a.household, adult_user_id: null, member_kind: 'dependent', display_name: 'Synthetic Dependent' });
  await store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: a.document, consentGrantId: a.consent, members: [readMember('own-1', NAME_A, { ageBand: '31-45' })] });
  await store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: a.wording, consentGrantId: a.consent2, members: [readMember('wording-1', NAME_B, { page: 2, ageBand: '31-45' })] });
  const owner = (id, memberId) => pool.query(`INSERT INTO holding_members (id, household_id, holding_id, source, consent_grant_id, row_key, member_id, state, created_at, updated_at)
    VALUES ($1, $2, $3, 'owner_added', $4, $5, $6, 'confirmed', $7, $7)`, [id, a.household, a.holding, a.consent, `owner-${id}`, memberId, at]);
  await owner('hm-owner', a.member);
  await owner('hm-dependent', a.dependent);
  assert.equal(await w.count(), 4);
  return w;
}

test('holding members: erased with the holding and with a document (cascade)', opts, async t => {
  const { pool, a, count } = await erasureWorld(t);
  // The wording is linked to nothing else, so deleting it cascades to the rows read from it.
  await pool.query('DELETE FROM document_uploads WHERE id = $1', [a.wording]);
  assert.equal(await count('document_id = $1', [a.wording]), 0);
  assert.equal(await count(), 3);
  await pool.query('DELETE FROM policy_holdings WHERE id = $1', [a.holding]);
  assert.equal(await count(), 0);
});

test('holding members: eraseMemoryForDocuments deletes the rows read from the document and reports them', opts, async t => {
  const { db, a, count } = await erasureWorld(t);
  const counts = await db.transaction(() => eraseMemoryForDocuments(db, { householdId: a.household, documentIds: [a.wording] }));
  assert.equal(counts.holdingMembers, 1);
  assert.equal(await count(), 3);
  assert.equal(await count('document_id = $1', [a.wording]), 0);
  // Erasing the holding's own document removes the holding and every row of it.
  const own = await db.transaction(() => eraseMemoryForDocuments(db, { householdId: a.household, documentIds: [a.document] }));
  assert.equal(own.holdingMembers, 3);
  assert.equal(await count(), 0);
});

test('holding members: eraseMemoryForConsentGrant deletes the rows of that grant and keeps the other grant\'s', opts, async t => {
  const { db, a, count } = await erasureWorld(t);
  const counts = await db.transaction(() => eraseMemoryForConsentGrant(db, { householdId: a.household, consentGrantId: a.consent2 }));
  assert.equal(counts.holdingMembers, 1);
  assert.equal(await count('consent_grant_id = $1', [a.consent2]), 0);
  assert.equal(await count('consent_grant_id = $1', [a.consent]), 3);
});

test('holding members: eraseMemoryForMember deletes only that member\'s rows', opts, async t => {
  const { db, a, count } = await erasureWorld(t);
  const counts = await db.transaction(() => eraseMemoryForMember(db, { householdId: a.household, memberId: a.dependent }));
  assert.equal(counts.holdingMembers, 1);
  assert.equal(await count('member_id = $1', [a.dependent]), 0);
  assert.equal(await count(), 3);
});

test('holding members: eraseMemoryForHousehold deletes every row of the household and none of another', opts, async t => {
  const { db, store, a, b, count } = await erasureWorld(t);
  await store.replaceRead({ householdId: b.household, holdingId: b.holding, documentId: b.document, consentGrantId: b.consent, members: [readMember('b-1', NAME_B)] });
  assert.equal(await count(), 5);
  const counts = await db.transaction(() => eraseMemoryForHousehold(db, { householdId: a.household }));
  assert.equal(counts.holdingMembers, 4);
  assert.equal(await count('household_id = $1', [a.household]), 0);
  assert.equal(await count('household_id = $1', [b.household]), 1);
});

// ---- T1.R1 fix round (R1 review findings) ----

test('F1 unlinkDocument deletes every holding_members row read from the unlinked document, confirmed rows included', opts, async t => {
  const { services, a, count, store } = await erasureWorld(t);
  const pipeline = services.holdingPipelineRepository;
  await pipeline.linkDocument({ householdId: a.household, holdingId: a.holding, documentId: a.wording, kind: 'wording' });
  // The owner confirmed the person read from the wording: the decision rests on that document, so it goes with the link.
  const wordingRow = (await store.list({ householdId: a.household, adultId: a.adult, holdingId: a.holding })).members.find(member => member.documentId === a.wording);
  await store.confirm({ householdId: a.household, adultId: a.adult, holdingId: a.holding, rowId: wordingRow.id, memberId: a.member, relationToOwner: 'spouse', state: 'confirmed' });
  assert.equal(await count('document_id = $1', [a.wording]), 1);
  const result = await pipeline.unlinkDocument({ householdId: a.household, holdingId: a.holding, documentId: a.wording });
  assert.equal(result.unlinked, true);
  assert.equal(await count('document_id = $1', [a.wording]), 0, 'no row of the unlinked document survives, confirmed or not');
  assert.equal(await count('document_id = $1', [a.document]), 1, 'the holding\'s own document rows stay');
  assert.equal(await count("source = 'owner_added'"), 2, 'owner-added rows stay');
  // Another household's unlink of the same ids touches nothing.
  const other = await pipeline.unlinkDocument({ householdId: 'household-b', holdingId: a.holding, documentId: a.document });
  assert.equal(other.unlinked, false);
  assert.equal(await count(), 3);
});

test('F6 absorbing a standalone holding refuses when the owner decided on one of its holding_members rows', opts, async t => {
  for (const state of ['confirmed', 'not_on_policy', 'read']) {
    const { services, store, a, pool } = await world(t);
    a.wording = `wording-${state}`;
    await insert(pool, 'document_uploads', { id: a.wording, household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult, consent_grant_id: a.consent, document_kind: 'policy_wording' });
    const standalone = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.wording, kind: 'retail_health', policyId: a.policy });
    const filled = await store.replaceRead({ householdId: a.household, holdingId: standalone.id, documentId: a.wording, consentGrantId: a.consent, members: [readMember('s-1', NAME_A)] });
    if (state !== 'read') {
      await store.confirm({ householdId: a.household, adultId: a.adult, holdingId: standalone.id, rowId: filled.rows[0].id, state: 'not_on_policy', ...(state === 'confirmed' ? { memberId: a.member, state: 'confirmed' } : {}) });
    }
    const link = services.holdingPipelineRepository.linkDocument({ householdId: a.household, holdingId: a.holding, documentId: a.wording, kind: 'wording' });
    if (state === 'read') {
      assert.deepEqual(await link, { linked: true }, 'an unreviewed standalone holding is still absorbed');
      assert.equal(Number((await pool.query('SELECT count(*) AS c FROM policy_holdings WHERE id = $1', [standalone.id])).rows[0].c), 0);
    } else {
      await assert.rejects(link, code('HOLDING_DOCUMENT_HAS_HOLDING'));
      assert.equal(Number((await pool.query('SELECT count(*) AS c FROM policy_holdings WHERE id = $1', [standalone.id])).rows[0].c), 1, `${state}: nothing was deleted`);
    }
  }
});

test('F7 a re-read that prints another person at a decided key keeps the owner row and writes the new person under a suffixed key', opts, async t => {
  const { store, a, count, pool } = await world(t);
  const call = members => store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: a.document, consentGrantId: a.consent, members });
  const first = await call([readMember('k1', NAME_A), readMember('k2', 'Zephyr Placeholder', { page: 2 })]);
  await store.confirm({ householdId: a.household, adultId: a.adult, holdingId: a.holding, rowId: first.rows[0].id, memberId: a.member, relationToOwner: 'self', state: 'confirmed' });
  const names = async () => (await store.list({ householdId: a.household, adultId: a.adult, holdingId: a.holding })).members.map(member => [member.rowKey, member.printedName, member.state]).sort((left, right) => (left[0] < right[0] ? -1 : 1));

  // OCR changed: position k1 now prints somebody else. The owner's decision about NAME_A must not be applied to NAME_B.
  const shifted = [readMember('k1', NAME_B), readMember('k2', 'Zephyr Placeholder', { page: 2 })];
  const second = await call(shifted);
  assert.deepEqual(await names(), [['k1', NAME_A, 'confirmed'], ['k1#1', NAME_B, 'read'], ['k2', 'Zephyr Placeholder', 'read']]);
  assert.deepEqual(second.rows.map(row => [row.rowKey, row.state]), [['k1#1', 'read'], ['k2', 'read']]);
  // Idempotent: the same shifted read again keeps the same ids and revisions and adds nothing.
  const third = await call(shifted);
  assert.deepEqual(third.rows, second.rows);
  assert.equal(third.removed, 0);
  assert.equal(await count(), 3);
  // The owner's row keeps its decision and its own printed name.
  assert.equal((await pool.query(`SELECT state FROM holding_members WHERE id = $1`, [first.rows[0].id])).rows[0].state, 'confirmed');
  // The original person printed at k1 again: the decision applies again, and the stale suffixed read row goes.
  const back = await call([readMember('k1', NAME_A), readMember('k2', 'Zephyr Placeholder', { page: 2 })]);
  assert.equal(back.removed, 1);
  assert.deepEqual(await names(), [['k1', NAME_A, 'confirmed'], ['k2', 'Zephyr Placeholder', 'read']]);
});

test('G4 a decided row is kept when the re-read prints the same name with another case, honorific or token order', opts, async t => {
  const { store, a, count } = await world(t);
  const call = members => store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: a.document, consentGrantId: a.consent, members });
  const first = await call([readMember('k1', 'TARA RAO')]);
  await store.confirm({ householdId: a.household, adultId: a.adult, holdingId: a.holding, rowId: first.rows[0].id, memberId: a.member, relationToOwner: 'self', state: 'confirmed' });
  for (const spelling of ['Tara Rao', 'Mrs. Rao Tara', 'smt tara  rao']) {
    const again = await call([readMember('k1', spelling)]);
    assert.deepEqual(again.rows.map(row => [row.rowKey, row.state]), [['k1', 'confirmed']], spelling);
    assert.equal(await count(), 1, `${spelling}: no duplicate row`);
  }
  // A genuinely different person at the key still goes to a suffixed key.
  const other = await call([readMember('k1', 'Tara Raoji')]);
  assert.deepEqual(other.rows.map(row => row.rowKey), ['k1#1']);
});

test('F8 replaceRead needs a document_processing grant: a grant for another purpose stores nothing', opts, async t => {
  const { store, a, pool, count } = await world(t);
  await insert(pool, 'consent_grants', { id: 'consent-intake-a', household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await assert.rejects(store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: a.document, consentGrantId: 'consent-intake-a', members: [readMember('r1', NAME_A)] }), code('CONSENT_REQUIRED'));
  assert.equal(await count(), 0);
});

// ---- RM2.3 (#453) age band ----

const banded = "age_band_enc IS NOT NULL";

test('S2 replaceRead validates the age band, stores null when omitted, updates a read row and never touches a decided one', opts, async t => {
  const { store, a, pool } = await world(t);
  const call = members => store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: a.document, consentGrantId: a.consent, members });
  await assert.rejects(call([readMember('r1', NAME_A, { ageBand: '30-40' })]), code('INVALID_REQUEST'));
  await assert.rejects(call([readMember('r1', NAME_A, { ageBand: 31 })]), code('INVALID_REQUEST'));
  const first = await call([readMember('r1', NAME_A), readMember('r2', NAME_B, { page: 2 })]);
  const raw = async id => (await pool.query('SELECT age_band_enc, revision FROM holding_members WHERE id = $1', [id])).rows[0];
  assert.equal((await raw(first.rows[0].id)).age_band_enc, null, 'an omitted band stores null');
  const bandOf = async id => (await store.list({ householdId: a.household, adultId: a.adult, holdingId: a.holding })).members.find(member => member.id === id).ageBand;
  // A re-read that adds a band to a read row updates it.
  const second = await call([readMember('r1', NAME_A, { ageBand: '31-45' }), readMember('r2', NAME_B, { page: 2 })]);
  assert.equal(second.rows[0].revision, first.rows[0].revision + 1);
  assert.equal(await bandOf(first.rows[0].id), '31-45');
  // The same band again is idempotent.
  const third = await call([readMember('r1', NAME_A, { ageBand: '31-45' }), readMember('r2', NAME_B, { page: 2 })]);
  assert.equal(third.rows[0].revision, second.rows[0].revision);
  // A decided row is never touched by a re-read with a band.
  await store.confirm({ householdId: a.household, adultId: a.adult, holdingId: a.holding, rowId: first.rows[1].id, state: 'not_on_policy' });
  const before = await raw(first.rows[1].id);
  await call([readMember('r1', NAME_A, { ageBand: '31-45' }), readMember('r2', NAME_B, { page: 2, ageBand: '61+' })]);
  assert.deepEqual(await raw(first.rows[1].id), before);
  assert.equal(await bandOf(first.rows[1].id), null);
});

test('S3 an age band ciphertext copied to another row does not open (AAD binds the row id)', opts, async t => {
  const { store, a, pool } = await world(t);
  await store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: a.document, consentGrantId: a.consent, members: [readMember('r1', NAME_A, { ageBand: '31-45' }), readMember('r2', NAME_B, { page: 2, ageBand: '6-12' })] });
  const ids = (await pool.query('SELECT id FROM holding_members ORDER BY page')).rows.map(row => row.id);
  const original = (await pool.query('SELECT age_band_enc FROM holding_members WHERE id = $1', [ids[1]])).rows[0].age_band_enc;
  await pool.query('UPDATE holding_members SET age_band_enc = (SELECT age_band_enc FROM holding_members WHERE id = $1) WHERE id = $2', [ids[0], ids[1]]);
  await assert.rejects(store.list({ householdId: a.household, adultId: a.adult, holdingId: a.holding }), code('COLUMN_DECRYPTION_FAILED'));
  await pool.query('UPDATE holding_members SET age_band_enc = $1 WHERE id = $2', [original, ids[1]]);
  const { members } = await store.list({ householdId: a.household, adultId: a.adult, holdingId: a.holding });
  assert.deepEqual(members.map(member => member.ageBand), ['31-45', '6-12']);
});

test('S4 the age band is erased on every path: member, document, consent grant, holding and household', opts, async t => {
  {
    const { db, store, a, count } = await erasureWorld(t);
    assert.equal(await count(banded), 2);
    const wordingRow = (await store.list({ householdId: a.household, adultId: a.adult, holdingId: a.holding })).members.find(member => member.documentId === a.wording);
    await store.confirm({ householdId: a.household, adultId: a.adult, holdingId: a.holding, rowId: wordingRow.id, memberId: a.dependent, relationToOwner: 'son', state: 'confirmed' });
    await db.transaction(() => eraseMemoryForMember(db, { householdId: a.household, memberId: a.dependent }));
    assert.equal(await count(`${banded} AND member_id = $1`, [a.dependent]), 0);
    assert.equal(await count(`${banded} AND document_id = $1`, [a.document]), 1, 'the other member\'s row keeps its band');
  }
  {
    const { db, a, count } = await erasureWorld(t);
    await db.transaction(() => eraseMemoryForDocuments(db, { householdId: a.household, documentIds: [a.wording] }));
    assert.equal(await count(`${banded} AND document_id = $1`, [a.wording]), 0);
    assert.equal(await count(`${banded} AND document_id = $1`, [a.document]), 1);
  }
  {
    const { db, a, count } = await erasureWorld(t);
    await db.transaction(() => eraseMemoryForConsentGrant(db, { householdId: a.household, consentGrantId: a.consent2 }));
    assert.equal(await count(`${banded} AND consent_grant_id = $1`, [a.consent2]), 0);
    assert.equal(await count(`${banded} AND consent_grant_id = $1`, [a.consent]), 1);
  }
  {
    const { pool, a, count } = await erasureWorld(t);
    await pool.query('DELETE FROM policy_holdings WHERE id = $1', [a.holding]);
    assert.equal(await count(`${banded} AND holding_id = $1`, [a.holding]), 0);
  }
  {
    const { db, store, a, b, count } = await erasureWorld(t);
    await store.replaceRead({ householdId: b.household, holdingId: b.holding, documentId: b.document, consentGrantId: b.consent, members: [readMember('b-1', NAME_B, { ageBand: '18-30' })] });
    await db.transaction(() => eraseMemoryForHousehold(db, { householdId: a.household }));
    assert.equal(await count(`${banded} AND household_id = $1`, [a.household]), 0);
    assert.equal(await count(`${banded} AND household_id = $1`, [b.household]), 1);
  }
});

test('S5 confirm copies the band into an empty household age band only, under the D5 skip rules', opts, async t => {
  const { store, a, pool } = await world(t);
  const ENV = 'enc2.k1.AAAA.BBBB.CCCC';
  await insert(pool, 'adult_users', { id: 'adult-x' });
  await insert(pool, 'household_members', { id: 'm-empty', household_id: a.household, adult_user_id: null, member_kind: 'dependent' });
  await insert(pool, 'household_members', { id: 'm-banded', household_id: a.household, adult_user_id: null, member_kind: 'dependent', age_band: '46-60' });
  await insert(pool, 'household_members', { id: 'm-dob', household_id: a.household, adult_user_id: null, member_kind: 'dependent', date_of_birth: ENV });
  await insert(pool, 'household_members', { id: 'm-contact', household_id: a.household, adult_user_id: null, member_kind: 'dependent', mobile_ciphertext: ENV });
  await insert(pool, 'household_members', { id: 'm-email', household_id: a.household, adult_user_id: null, member_kind: 'dependent', email_ciphertext: ENV });
  await insert(pool, 'household_members', { id: 'm-other-adult', household_id: a.household, adult_user_id: 'adult-x', member_kind: 'adult' });
  const hm = async id => (await pool.query('SELECT age_band, revision FROM household_members WHERE id = $1', [id])).rows[0];
  const members = [];
  const cases = [
    ['m-empty', '31-45', '31-45', 1],
    ['m-banded', '31-45', '46-60', 0],
    ['m-dob', '31-45', null, 0],
    ['m-contact', '13-17', null, 0],
    ['m-contact', '18-30', '18-30', 1],
    ['m-email', '13-17', null, 0],
    ['m-other-adult', '31-45', null, 0],
    [a.member, '6-12', null, 0],
    [a.member, '31-45', '31-45', 1],
  ];
  for (const [index, [memberId, band, expected, bump]] of cases.entries()) {
    members.push(readMember(`s5-${index}`, `${NAME_A} ${String.fromCharCode(65 + index)}`, { ageBand: band }));
    const read = await store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: a.document, consentGrantId: a.consent, members });
    const before = await hm(memberId);
    const done = await store.confirm({ householdId: a.household, adultId: a.adult, holdingId: a.holding, rowId: read.rows.at(-1).id, memberId, relationToOwner: 'son', state: 'confirmed' });
    assert.equal(done.ageBand, band, `${memberId} ${band}: the confirm return carries the band`);
    const after = await hm(memberId);
    assert.equal(after.age_band, expected, `${memberId} ${band}`);
    assert.equal(after.revision, before.revision + bump, `${memberId} ${band} revision`);
  }
  // not_on_policy and a row without a band write nothing to household_members.
  await insert(pool, 'household_members', { id: 'm-empty-2', household_id: a.household, adult_user_id: null, member_kind: 'dependent' });
  const snapshot = async () => (await pool.query('SELECT id, age_band, revision FROM household_members WHERE household_id = $1 ORDER BY id', [a.household])).rows;
  members.push(readMember('s5-nop', 'Zephyr Placeholder', { ageBand: '31-45' }), readMember('s5-none', 'Yarrow Placeholder'));
  const read = await store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: a.document, consentGrantId: a.consent, members });
  const before = await snapshot();
  await store.confirm({ householdId: a.household, adultId: a.adult, holdingId: a.holding, rowId: read.rows.at(-2).id, state: 'not_on_policy' });
  const none = await store.confirm({ householdId: a.household, adultId: a.adult, holdingId: a.holding, rowId: read.rows.at(-1).id, memberId: 'm-empty-2', relationToOwner: 'son', state: 'confirmed' });
  assert.equal(none.ageBand, null);
  // An owner-added row never copies.
  await pool.query(`INSERT INTO holding_members (id, household_id, holding_id, source, consent_grant_id, row_key, member_id, state, created_at, updated_at)
    VALUES ($1, $2, $3, 'owner_added', $4, $5, $6, 'not_on_policy', $7, $7)`, ['hm-owner-s5', a.household, a.holding, a.consent, 'owner-s5', 'm-empty-2', at]);
  await store.confirm({ householdId: a.household, adultId: a.adult, holdingId: a.holding, rowId: 'hm-owner-s5', memberId: 'm-empty-2', relationToOwner: 'son', state: 'confirmed' });
  assert.deepEqual(await snapshot(), before);
});

test('S6 a re-confirm never refills a band the owner cleared', opts, async t => {
  const { store, a, pool } = await world(t);
  await insert(pool, 'household_members', { id: 'm-cleared', household_id: a.household, adult_user_id: null, member_kind: 'dependent' });
  const read = await store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: a.document, consentGrantId: a.consent, members: [readMember('c1', NAME_A, { ageBand: '6-12' })] });
  const confirm = () => store.confirm({ householdId: a.household, adultId: a.adult, holdingId: a.holding, rowId: read.rows[0].id, memberId: 'm-cleared', relationToOwner: 'son', state: 'confirmed' });
  const band = async () => (await pool.query('SELECT age_band FROM household_members WHERE id = $1', ['m-cleared'])).rows[0].age_band;
  await confirm();
  assert.equal(await band(), '6-12');
  await pool.query("UPDATE household_members SET age_band = NULL WHERE id = 'm-cleared'");
  await confirm();
  assert.equal(await band(), null);
});

// ---- I504 (T2): a re-read refreshes the listing of a decided row and reopens its conditions step; reopenConditions ----
const WORD_A = 'Glimmerosis';
const WORD_B = 'Zarvox Syndrome';

async function decidedWorld(t, { listing = null } = {}) {
  const w = await world(t);
  const { store, a } = w;
  const call = members => store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: a.document, consentGrantId: a.consent, members });
  const first = await call([readMember('k1', NAME_A, { listedConditions: listing })]);
  await store.confirm({ householdId: a.household, adultId: a.adult, holdingId: a.holding, rowId: first.rows[0].id, memberId: a.member, relationToOwner: 'self', state: 'confirmed' });
  await store.markSetupAnswered({ householdId: a.household, adultId: a.adult, holdingId: a.holding, rowId: first.rows[0].id, step: 'conditions' });
  const row = async () => (await store.list({ householdId: a.household, adultId: a.adult, holdingId: a.holding })).members[0];
  return { ...w, call, row, rowId: first.rows[0].id };
}

test('I504 E23 E27 a decided row with no listing takes a new listing, reopens the step and keeps the decision', opts, async t => {
  const { call, row, pool, a } = await decidedWorld(t);
  const before = await row();
  assert.equal(before.listedConditions, null);
  assert.ok(before.conditionsAnsweredAt);
  const listing = { ids: ['other'], raw: [WORD_A], details: [{ code: 'M25.9', text: 'Joint disorder, unspecified' }] };
  const result = await call([readMember('k1', NAME_A, { listedConditions: listing })]);
  const after = await row();
  assert.deepEqual(after.listedConditions, listing);
  assert.equal(after.conditionsAnsweredAt, null);
  assert.equal(after.revision, before.revision + 1);
  assert.equal(result.rows[0].revision, after.revision);
  assert.deepEqual([after.state, after.memberId, after.relationToOwner, after.insuredSince], [before.state, before.memberId, before.relationToOwner, before.insuredSince]);
  const raw = (await pool.query('SELECT listed_conditions_enc FROM holding_members WHERE household_id = $1', [a.household])).rows[0].listed_conditions_enc;
  assert.match(raw, /^enc2[.]/);
  for (const text of [WORD_A, 'M25.9', 'Joint']) assert.equal(raw.includes(text), false);
});

test('I504 E26 an identical re-read of a decided row writes nothing', opts, async t => {
  const listing = { ids: ['other'], raw: [WORD_A] };
  const { call, row } = await decidedWorld(t, { listing });
  const before = await row();
  await call([readMember('k1', NAME_A, { listedConditions: { ids: ['other'], raw: [WORD_A] } })]);
  const after = await row();
  assert.equal(after.revision, before.revision);
  assert.ok(after.conditionsAnsweredAt);
});

test('I504 E24 a re-read with no listing or fewer items never replaces a stored listing on a decided row', opts, async t => {
  const listing = { ids: ['other'], raw: [WORD_A, WORD_B] };
  const { call, row } = await decidedWorld(t, { listing });
  const before = await row();
  for (const lost of [null, { ids: ['other'], raw: [WORD_A] }]) {
    await call([readMember('k1', NAME_A, { listedConditions: lost })]);
    const after = await row();
    assert.deepEqual(after.listedConditions, listing);
    assert.equal(after.revision, before.revision);
    assert.ok(after.conditionsAnsweredAt);
  }
});

test('I504 E25 a re-read printing another person at a decided key leaves the owner row untouched', opts, async t => {
  const { call, row, store, a } = await decidedWorld(t);
  const before = await row();
  await call([readMember('k1', NAME_B, { listedConditions: { ids: ['other'], raw: [WORD_A] } })]);
  const after = await row();
  assert.equal(after.listedConditions, null);
  assert.equal(after.revision, before.revision);
  assert.ok(after.conditionsAnsweredAt);
  const all = (await store.list({ householdId: a.household, adultId: a.adult, holdingId: a.holding })).members;
  assert.deepEqual(all.map(member => member.rowKey).sort(), ['k1', 'k1#1']);
});

test('I504 E28 details with a bad code or a too long text are refused', opts, async t => {
  const { store, a } = await world(t);
  const call = details => store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: a.document, consentGrantId: a.consent, members: [readMember('k1', NAME_A, { listedConditions: { ids: ['other'], raw: [WORD_A], details } })] });
  for (const details of [[{ code: 'ABC', text: 'x' }], [{ code: 'M25.9', text: 'x'.repeat(161) }], 'M25.9', Array.from({ length: 21 }, () => ({ code: 'M25.9', text: 'x' }))]) {
    await assert.rejects(call(details), code('INVALID_REQUEST'));
  }
  await call([{ code: 'M25.9', text: 'x'.repeat(160) }]);
});

test('I504 reopenConditions clears the answer for an answered confirmed row only, with a higher revision, and writes nothing else', opts, async t => {
  const { store, a, b, row, rowId, call } = await decidedWorld(t);
  const before = await row();
  const scope = { householdId: a.household, adultId: a.adult, holdingId: a.holding, rowId };
  const reopened = await store.reopenConditions(scope);
  assert.equal(reopened.conditionsAnsweredAt, null);
  assert.equal(reopened.revision, before.revision + 1);
  // Not answered any more: a second reopen is invalid and writes nothing.
  await assert.rejects(store.reopenConditions(scope), code('SETUP_STEP_INVALID'));
  assert.equal((await row()).revision, reopened.revision);
  // Another household's request and an unknown row are refused.
  await assert.rejects(store.reopenConditions({ householdId: b.household, adultId: b.adult, holdingId: a.holding, rowId }));
  assert.equal((await row()).revision, reopened.revision);
  await assert.rejects(store.reopenConditions({ ...scope, rowId: 'hmem-unknown' }), code('MEMBER_NOT_FOUND'));
  // A not_on_policy row is not reopenable.
  const second = await call([readMember('k1', NAME_A), readMember('k2', NAME_B, { page: 2 })]);
  const other = second.rows.find(item => item.rowKey === 'k2');
  await store.confirm({ householdId: a.household, adultId: a.adult, holdingId: a.holding, rowId: other.id, state: 'not_on_policy' });
  await assert.rejects(store.reopenConditions({ ...scope, rowId: other.id }), code('SETUP_STEP_INVALID'));
});
