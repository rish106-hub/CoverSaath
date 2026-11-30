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
  await store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: a.document, consentGrantId: a.consent, members: [readMember('r1', NAME_A), readMember('r2', NAME_B, { relationPrinted: 'spouse', page: 2 })] });
  const raw = await pool.query('SELECT printed_name_enc, listed_conditions_enc, insured_since_enc FROM holding_members');
  assert.equal(raw.rows.length, 2);
  for (const row of raw.rows) {
    for (const value of Object.values(row)) {
      assert.match(value, /^enc2[.]/);
      for (const text of [NAME_A, NAME_B, 'Quillberry', 'Marlowe', CONDITION, '2020-04-01']) assert.equal(value.includes(text), false);
    }
  }
  // The values open to what was written, through the repository only.
  const { members } = await store.list({ householdId: a.household, adultId: a.adult, holdingId: a.holding });
  assert.deepEqual(members.map(member => member.printedName), [NAME_A, NAME_B]);
  assert.deepEqual(members[0].listedConditions, { ids: ['diabetes'], raw: [CONDITION] });
  assert.equal(members[0].insuredSince, '2020-04-01');
  // A plaintext value in any sealed column is refused by the CHECK, on INSERT and on UPDATE.
  for (const column of ['printed_name_enc', 'listed_conditions_enc', 'insured_since_enc']) {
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
  await store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: a.document, consentGrantId: a.consent, members: [readMember('own-1', NAME_A)] });
  await store.replaceRead({ householdId: a.household, holdingId: a.holding, documentId: a.wording, consentGrantId: a.consent2, members: [readMember('wording-1', NAME_B, { page: 2 })] });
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
