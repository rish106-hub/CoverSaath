// B17 restore ledger: each top-level deletion (household, case, member, document, permission) writes a keyed-hash outbox row in its own transaction, the host shipper uploads and deletes
// rows, and the re-apply script erases ledger matches after a restore. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createDatabase } from '../src/backend/database/postgres/db.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { createRetentionService } from '../src/backend/services/retention-service.js';
import { restoreLedgerHash } from '../src/backend/repositories/erasure-restore-ledger.js';
import { readServerConfig } from '../src/server/config.js';
import { ERASED_NAME } from '../src/contracts/data-lifecycle.js';
import { postgresTestOptions, useTestDatabase } from './support/postgres.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';

const run = promisify(execFile);
const opts = postgresTestOptions();
const SALT = 'restore-ledger-test-salt-0123456789abcdef';
const SCRIPT = fileURLToPath(new URL('../scripts/restore-ledger-reapply.mjs', import.meta.url));
const SHIPPER = fileURLToPath(new URL('../ops/aws/restore-ledger-ship.sh', import.meta.url));

async function ledgerWorld(t, env = { ERASURE_RESTORE_LEDGER_SALT: SALT }) {
  const handle = await useTestDatabase(t);
  const db = createDatabase(handle.pool);
  const services = createBackendServices(db, { env });
  return { handle, db, services };
}
const outboxRows = db => db.many('SELECT * FROM erasure_restore_outbox ORDER BY id');
const erase = (services, ids, reason = 'data_subject_request') => services.erasure.eraseHousehold({ householdId: ids.household, actor: { type: 'adult_user', id: ids.adult }, reason });

test('L1 household erasure writes exactly one keyed-hash row and the table holds no household id column', opts, async t => {
  const { handle, db, services } = await ledgerWorld(t);
  const a = await seedWorld(handle.pool, 'a');
  await erase(services, a);
  const rows = await outboxRows(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'household');
  assert.equal(rows[0].reason, 'data_subject_request');
  assert.equal(rows[0].id_hash, restoreLedgerHash(a.household, SALT));
  assert.match(rows[0].id, /^rledger-/);
});

test('L9 the outbox columns are exactly id, kind, id_hash, reason, occurred_at', opts, async t => {
  const { db } = await ledgerWorld(t);
  const columns = (await db.many(`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'erasure_restore_outbox' ORDER BY column_name`)).map(row => row.column_name);
  assert.deepEqual(columns, ['id', 'id_hash', 'kind', 'occurred_at', 'reason']);
});

test('L2 retention-sweep household erasure writes a row with reason retention_expired', opts, async t => {
  const { handle, db, services } = await ledgerWorld(t);
  const a = await seedWorld(handle.pool, 'a');
  const sweep = createRetentionService({ database: db, erasure: services.erasure, appEvents: services.appEvents, userData: services.userDataRepository, documents: services.documents, retention: { inactiveHouseholdDays: 0 } });
  const result = await sweep.sweep({ apply: true });
  assert.equal(result.rules.inactiveHouseholds.applied, 1);
  const rows = await outboxRows(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].reason, 'retention_expired');
  assert.equal(rows[0].id_hash, restoreLedgerHash(a.household, SALT));
});

test('L3 a failure after the ledger write rolls the row back with the erasure', opts, async t => {
  const { handle, db, services } = await ledgerWorld(t);
  const a = await seedWorld(handle.pool, 'a');
  const ledger = services.erasure.restoreLedger;
  assert.ok(ledger);
  const record = ledger.record.bind(ledger);
  ledger.record = async args => { await record(args); throw new Error('boom'); };
  await assert.rejects(erase(services, a), /boom/);
  assert.equal((await outboxRows(db)).length, 0);
  assert.equal((await db.one('SELECT status FROM households WHERE id = ?', [a.household])).status, 'active');
});

test('L4 salt unset and not required: erasure succeeds and writes no row', opts, async t => {
  const { handle, db, services } = await ledgerWorld(t, {});
  const a = await seedWorld(handle.pool, 'a');
  assert.equal(services.erasure.restoreLedger, null);
  await erase(services, a);
  assert.equal((await outboxRows(db)).length, 0);
  assert.equal((await db.one('SELECT status FROM households WHERE id = ?', [a.household])).status, 'closed');
});

test('L5 startup config: required ledger needs a 32+ character salt; bad flag value is refused', () => {
  const required = { ERASURE_RESTORE_LEDGER_REQUIRED: 'true' };
  assert.throws(() => readServerConfig(required), { code: 'RESTORE_LEDGER_SALT_INVALID' });
  assert.throws(() => readServerConfig({ ...required, ERASURE_RESTORE_LEDGER_SALT: 'x'.repeat(31) }), { code: 'RESTORE_LEDGER_SALT_INVALID' });
  assert.doesNotThrow(() => readServerConfig({ ...required, ERASURE_RESTORE_LEDGER_SALT: 'x'.repeat(32) }));
  assert.throws(() => readServerConfig({ ERASURE_RESTORE_LEDGER_REQUIRED: 'yes' }), { code: 'RESTORE_LEDGER_CONFIG_INVALID' });
  assert.doesNotThrow(() => readServerConfig({}));
});

function ledgerDirectory(files) {
  const dir = mkdtempSync(join(tmpdir(), 'restore-ledger-'));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
  return dir;
}
const entryFor = (householdId, extra = {}) => ({ v: 1, kind: 'household', idHash: restoreLedgerHash(householdId, SALT), reason: 'data_subject_request', at: '2026-12-08T10:00:00.000Z', ...extra });
const reapply = (handle, dir, ...flags) => run('node', [SCRIPT, '--ledger', dir, ...flags], {
  env: { PATH: process.env.PATH, DATABASE_URL: handle.url, ERASURE_RESTORE_LEDGER_SALT: SALT },
}).then(({ stdout }) => JSON.parse(stdout), error => { throw error; });

test('L6 re-apply: dry run changes nothing, --apply erases only the matched household, repeat is idempotent', opts, async t => {
  const { handle, db } = await ledgerWorld(t, {});
  const a = await seedWorld(handle.pool, 'a');
  const b = await seedWorld(handle.pool, 'b');
  const dir = ledgerDirectory({ 'a.json': entryFor(a.household) });
  const dry = await reapply(handle, dir);
  assert.deepEqual(dry, { entries: 1, rejected: 0, unsupportedKind: 0, matched: 1, erased: 0, alreadyErased: 0, failed: 0, apply: false });
  assert.equal((await db.one('SELECT status FROM households WHERE id = ?', [a.household])).status, 'active');
  const applied = await reapply(handle, dir, '--apply', '--allow-development-key');
  assert.equal(applied.erased, 1);
  assert.equal(applied.failed, 0);
  const closed = await db.one('SELECT status, display_name FROM households WHERE id = ?', [a.household]);
  assert.deepEqual({ ...closed }, { status: 'closed', display_name: ERASED_NAME });
  // The erasure scrubs members and may prune them: none may keep a name.
  assert.ok((await db.many('SELECT display_name FROM household_members WHERE household_id = ?', [a.household])).every(row => row.display_name === ERASED_NAME));
  assert.equal((await db.one('SELECT status FROM households WHERE id = ?', [b.household])).status, 'active');
  const again = await reapply(handle, dir, '--apply', '--allow-development-key');
  assert.equal(again.alreadyErased, 1);
  assert.equal(again.erased, 0);
});

test('L7 re-apply counts bad entries and other kinds, and prints no id or hash', opts, async t => {
  const { handle } = await ledgerWorld(t, {});
  const a = await seedWorld(handle.pool, 'a');
  const dir = ledgerDirectory({
    'ok.json': entryFor(a.household),
    'bad-hex.json': entryFor(a.household, { idHash: 'z'.repeat(64) }),
    'case.json': entryFor('case-a', { kind: 'place' }),
    'garbage.json': 'not json',
  });
  const { stdout } = await run('node', [SCRIPT, '--ledger', dir], { env: { PATH: process.env.PATH, DATABASE_URL: handle.url, ERASURE_RESTORE_LEDGER_SALT: SALT } });
  const counts = JSON.parse(stdout);
  assert.equal(counts.entries, 4);
  assert.equal(counts.rejected, 2);
  assert.equal(counts.unsupportedKind, 1);
  assert.equal(counts.matched, 1);
  assert.doesNotMatch(stdout, /[0-9a-f]{64}|household-a/);
});

// Shell stubs for docker and aws on PATH: they log argv; the docker stub serves the outbox rows.
function shipperStubs({ rows, awsFailOnCall = 0 }) {
  const dir = mkdtempSync(join(tmpdir(), 'ledger-stubs-'));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(dir, 'rows.txt'), rows.join('\n'));
  writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho "docker $*" >> "${dir}/calls.log"\ncase "$*" in *SELECT*) cat "${dir}/rows.txt" ;; esac\n`);
  writeFileSync(join(bin, 'aws'), `#!/bin/sh\ncat > /dev/null\necho "aws $*" >> "${dir}/calls.log"\nn=$(grep -c '^aws ' "${dir}/calls.log")\n[ "$n" -ne ${awsFailOnCall} ]\n`);
  chmodSync(join(bin, 'docker'), 0o755);
  chmodSync(join(bin, 'aws'), 0o755);
  return { dir, bin, calls: () => readFileSync(join(dir, 'calls.log'), 'utf8').split('\n').filter(Boolean) };
}
const outboxLine = (n, extra = {}) => [extra.id ?? `rledger-00000000-0000-0000-0000-00000000000${n}`, 'household', String(n).repeat(64).slice(0, 64).replace(/[^0-9a-f]/g, 'a'), 'data_subject_request', '2026-12-08T10:00:00.000Z'].join('|');
const ship = async stubs => {
  try {
    const { stdout } = await run('sh', [SHIPPER, 'db', 'user', 'name'], { env: { PATH: `${stubs.bin}:${process.env.PATH}`, BACKUP_BUCKET: 'test-bucket' } });
    return { code: 0, stdout };
  } catch (error) { return { code: error.code, stdout: error.stdout }; }
};

test('L8 shipper uploads each valid row then deletes it; a failed upload keeps its row; a bad row is skipped', async () => {
  const good = shipperStubs({ rows: [outboxLine(1), outboxLine(2)] });
  const ok = await ship(good);
  assert.equal(ok.code, 0);
  assert.match(ok.stdout, /restore-ledger ok: shipped=2 failed=0/);
  assert.equal(good.calls().filter(line => line.startsWith('aws s3 cp - s3://test-bucket/erasure-ledger/api/rledger-')).length, 2);
  assert.equal(good.calls().filter(line => line.includes('DELETE FROM erasure_restore_outbox')).length, 2);

  const failing = shipperStubs({ rows: [outboxLine(1), outboxLine(2)], awsFailOnCall: 2 });
  const partial = await ship(failing);
  assert.equal(partial.code, 1);
  assert.match(partial.stdout, /shipped=1 failed=1/);
  const deletes = failing.calls().filter(line => line.includes('DELETE FROM'));
  assert.equal(deletes.length, 1);
  assert.ok(deletes[0].includes('rledger-00000000-0000-0000-0000-000000000001'));

  const bad = shipperStubs({ rows: [outboxLine(1, { id: 'bad-id; DROP TABLE x' })] });
  const refused = await ship(bad);
  assert.equal(refused.code, 1);
  assert.equal(bad.calls().filter(line => line.startsWith('aws ') || line.includes('DELETE FROM')).length, 0);
});

// ---- A7: case, member, document and consent-grant deletions -------------------------------------------------------------------
const actorOf = ids => ({ type: 'adult_user', id: ids.adult });
const entryOf = (kind, resourceId, reason = 'data_subject_request') => ({ v: 1, kind, idHash: restoreLedgerHash(resourceId, SALT), reason, at: '2026-12-09T10:00:00.000Z' });
const addMember = (handle, ids, memberId) => insert(handle.pool, 'household_members', { id: memberId, household_id: ids.household, member_kind: 'dependent' });

test('L10 eraseCase writes exactly one case row keyed on the case id (not the household)', opts, async t => {
  const { handle, db, services } = await ledgerWorld(t);
  const a = await seedWorld(handle.pool, 'a');
  await services.erasure.eraseCase({ householdId: a.household, caseId: a.case, actor: actorOf(a), reason: 'data_subject_request' });
  const rows = await outboxRows(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'case');
  assert.equal(rows[0].reason, 'data_subject_request');
  assert.equal(rows[0].id_hash, restoreLedgerHash(a.case, SALT));
});

test('L11 eraseMember writes exactly one member row', opts, async t => {
  const { handle, db, services } = await ledgerWorld(t);
  const a = await seedWorld(handle.pool, 'a');
  await addMember(handle, a, 'member-a2');
  await services.erasure.eraseMember({ householdId: a.household, memberId: 'member-a2', actor: actorOf(a), reason: 'data_subject_request' });
  const rows = await outboxRows(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'member');
  assert.equal(rows[0].id_hash, restoreLedgerHash('member-a2', SALT));
});

test('L12 the app member removal writes exactly one member row', opts, async t => {
  const { handle, db, services } = await ledgerWorld(t);
  const a = await seedWorld(handle.pool, 'a');
  await addMember(handle, a, 'member-a3');
  await services.householdApp.deleteMember({ householdId: a.household, actorAdultId: a.adult, memberId: 'member-a3' });
  const rows = await outboxRows(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'member');
  assert.equal(rows[0].reason, 'data_subject_request');
  assert.equal(rows[0].id_hash, restoreLedgerHash('member-a3', SALT));
});

test('L13 document deletion writes one document row; a repeat writes none', opts, async t => {
  const { handle, db, services } = await ledgerWorld(t);
  const a = await seedWorld(handle.pool, 'a');
  await services.documents.requestDeletion(a.document, { actorAdultId: a.adult });
  let rows = await outboxRows(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'document');
  assert.equal(rows[0].id_hash, restoreLedgerHash(a.document, SALT));
  await services.documents.requestDeletion(a.document, { actorAdultId: a.adult });
  rows = await outboxRows(db);
  assert.equal(rows.length, 1);
});

test('L14 permission withdrawal writes one consent_grant row; a repeat writes none', opts, async t => {
  const { handle, db, services } = await ledgerWorld(t);
  const a = await seedWorld(handle.pool, 'a');
  await services.consents.revoke({ grantId: a.consent, revokedByAdultId: a.adult, reason: 'user_request' });
  let rows = await outboxRows(db);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].kind, 'consent_grant');
  assert.equal(rows[0].reason, 'data_subject_request');
  assert.equal(rows[0].id_hash, restoreLedgerHash(a.consent, SALT));
  await services.consents.revoke({ grantId: a.consent, revokedByAdultId: a.adult, reason: 'user_request' });
  rows = await outboxRows(db);
  assert.equal(rows.length, 1);
});

test('L15 no salt: case erasure succeeds and writes no row', opts, async t => {
  const { handle, db, services } = await ledgerWorld(t, {});
  const a = await seedWorld(handle.pool, 'a');
  await services.erasure.eraseCase({ householdId: a.household, caseId: a.case, actor: actorOf(a), reason: 'data_subject_request' });
  assert.equal((await outboxRows(db)).length, 0);
});

test('L16 a ledger failure rolls the permission withdrawal back', opts, async t => {
  const { handle, db, services } = await ledgerWorld(t);
  const a = await seedWorld(handle.pool, 'a');
  const ledger = services.erasure.restoreLedger;
  const record = ledger.record.bind(ledger);
  ledger.record = async args => { await record(args); throw new Error('boom'); };
  await assert.rejects(services.consents.revoke({ grantId: a.consent, revokedByAdultId: a.adult, reason: 'user_request' }), /boom/);
  assert.equal((await outboxRows(db)).length, 0);
  assert.equal((await db.one('SELECT revoked_at FROM consent_grants WHERE id = ?', [a.consent])).revoked_at, null);
});

test('L6b re-apply erases a restored member and the cases about it; dry run changes nothing; repeat is idempotent', opts, async t => {
  const { handle, db } = await ledgerWorld(t, {});
  const a = await seedWorld(handle.pool, 'a');
  await addMember(handle, a, 'member-a2');
  await insert(handle.pool, 'service_cases', { id: 'case-a2', household_id: a.household, subject_member_id: 'member-a2', opened_by_adult_id: a.adult });
  const dir = ledgerDirectory({ 'm.json': entryOf('member', 'member-a2') });
  const dry = await reapply(handle, dir);
  assert.equal(dry.matched, 1);
  assert.equal(dry.erased, 0);
  assert.notEqual((await db.one('SELECT display_name FROM household_members WHERE id = ?', ['member-a2'])).display_name, ERASED_NAME);
  const applied = await reapply(handle, dir, '--apply', '--allow-development-key');
  assert.equal(applied.erased, 1);
  assert.equal(applied.failed, 0);
  assert.equal(await db.one('SELECT display_name FROM household_members WHERE id = ?', ['member-a2']), null);
  // The case row stays as a closed tombstone (audit and ledger references); its content is erased.
  assert.equal((await db.one('SELECT status FROM service_cases WHERE id = ?', ['case-a2'])).status, 'closed');
  assert.equal((await db.one('SELECT status FROM households WHERE id = ?', [a.household])).status, 'active');
  // The member row is pruned, so a repeat finds nothing to match.
  const again = await reapply(handle, dir, '--apply', '--allow-development-key');
  assert.equal(again.matched, 0);
  assert.equal(again.alreadyErased, 0);
  assert.equal(again.erased, 0);
  assert.equal(again.failed, 0);
});

test('L6c re-apply counts a restored member that is already a tombstone as already erased, without a call', opts, async t => {
  const { handle } = await ledgerWorld(t, {});
  const a = await seedWorld(handle.pool, 'a');
  await insert(handle.pool, 'household_members', { id: 'member-a5', household_id: a.household, member_kind: 'dependent', display_name: ERASED_NAME });
  const applied = await reapply(handle, ledgerDirectory({ 'm.json': entryOf('member', 'member-a5') }), '--apply', '--allow-development-key');
  assert.equal(applied.matched, 1);
  assert.equal(applied.alreadyErased, 1);
  assert.equal(applied.erased, 0);
});

test('L17 re-apply covers consent grants, cases and documents in order; a document already queued by its case counts as already erased', opts, async t => {
  const { handle, db } = await ledgerWorld(t, {});
  const a = await seedWorld(handle.pool, 'a');
  const b = await seedWorld(handle.pool, 'b');
  const dir = ledgerDirectory({
    'g.json': entryOf('consent_grant', a.consent),
    'c.json': entryOf('case', b.case),
    'd.json': entryOf('document', b.document),
  });
  const applied = await reapply(handle, dir, '--apply', '--allow-development-key');
  assert.equal(applied.matched, 3);
  assert.equal(applied.erased, 2);
  assert.equal(applied.alreadyErased, 1);
  assert.equal(applied.failed, 0);
  assert.ok((await db.one('SELECT revoked_at FROM consent_grants WHERE id = ?', [a.consent])).revoked_at);
  assert.equal((await db.one('SELECT status FROM households WHERE id = ?', [b.household])).status, 'active');
});

test('L18 member erasure deletes the member person records and prunes the member row', opts, async t => {
  const { handle, db, services } = await ledgerWorld(t);
  const a = await seedWorld(handle.pool, 'a');
  await addMember(handle, a, 'member-a4');
  const recordId = 'prec-a4';
  await db.run(`INSERT INTO person_records (id, household_id, subject_member_id, record_type, slot, payload_ciphertext, source, created_at, updated_at)
    VALUES (?, ?, ?, 'member_note', 'main', ?, 'user_typed', ?, ?)`,
  [recordId, a.household, 'member-a4', services.columnCrypto.sealJson('person_records', 'payload_ciphertext', recordId, { note: 'synthetic' }), '2026-12-09T10:00:00.000Z', '2026-12-09T10:00:00.000Z']);
  const result = await services.erasure.eraseMember({ householdId: a.household, memberId: 'member-a4', actor: actorOf(a), reason: 'data_subject_request' });
  assert.equal(Number((await db.one('SELECT count(*) AS count FROM person_records WHERE subject_member_id = ?', ['member-a4'])).count), 0);
  assert.equal(await db.one('SELECT id FROM household_members WHERE id = ?', ['member-a4']), null);
  assert.equal(result.counts.personRecords, 1);
});

test('L19 --apply writes one fresh ledger row per re-erased resource; a second --apply adds none', opts, async t => {
  const { handle, db } = await ledgerWorld(t, {});
  const a = await seedWorld(handle.pool, 'a');
  const b = await seedWorld(handle.pool, 'b');
  const dir = ledgerDirectory({ 'g.json': entryOf('consent_grant', a.consent), 'c.json': entryOf('case', b.case) });
  assert.equal((await outboxRows(db)).length, 0);
  const first = await reapply(handle, dir, '--apply', '--allow-development-key');
  assert.equal(first.erased, 2);
  const rows = await outboxRows(db);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map(row => `${row.kind}:${row.id_hash}`).sort(), [`case:${restoreLedgerHash(b.case, SALT)}`, `consent_grant:${restoreLedgerHash(a.consent, SALT)}`].sort());
  await reapply(handle, dir, '--apply', '--allow-development-key');
  assert.equal((await outboxRows(db)).length, 2);
});

test('L20 a ledger failure rolls the case erasure back', opts, async t => {
  const { handle, db, services } = await ledgerWorld(t);
  const a = await seedWorld(handle.pool, 'a');
  const ledger = services.erasure.restoreLedger;
  const record = ledger.record.bind(ledger);
  ledger.record = async args => { await record(args); throw new Error('boom'); };
  await assert.rejects(services.erasure.eraseCase({ householdId: a.household, caseId: a.case, actor: actorOf(a), reason: 'data_subject_request' }), /boom/);
  assert.equal((await outboxRows(db)).length, 0);
  assert.ok(await db.one('SELECT id FROM service_cases WHERE id = ?', [a.case]));
  assert.notEqual((await db.one('SELECT display_name FROM household_members WHERE id = ?', [a.member])).display_name, ERASED_NAME);
});
