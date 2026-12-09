// Restore-ledger re-apply (DPDP gap B17). DRY RUN by default. Usage:
//   ERASURE_RESTORE_LEDGER_SALT=... node scripts/restore-ledger-reapply.mjs --ledger <dir> [--apply] [--allow-development-key]
// Why: after a database restore from backup, erased resources are back. The ledger directory holds the shipped entries
// (keyed hashes of erased ids) for five kinds. Every restored row whose hashed id matches an entry is erased again through
// the normal path, in this order: household, consent_grant, case, member, document (matched and applied kind by kind, so
// a household erasure already covers its cases, members and documents). Needs DATABASE_URL; --apply needs a real
// DATA_ENCRYPTION_KEY_BASE64 (--allow-development-key lifts that for a local database). Prints one line of counts, never an id
// or a hash. See docs/privacy/restore-ledger.md.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPostgresPool, postgresPoolOptionsFromEnv } from '../src/backend/database/postgres/index.js';
import { createDatabase } from '../src/backend/database/postgres/db.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { restoreLedgerHash } from '../src/backend/repositories/erasure-restore-ledger.js';
import { ERASED_NAME, ERASURE_REASONS } from '../src/contracts/data-lifecycle.js';
import { readDataEncryptionConfig } from '../src/backend/security/column-crypto.js';

const args = process.argv.slice(2);
const flags = new Set(['--apply', '--allow-development-key']);
const ledgerAt = args.indexOf('--ledger');
const ledgerDir = ledgerAt >= 0 ? args[ledgerAt + 1] : null;
const unknown = args.filter((arg, index) => !flags.has(arg) && arg !== '--ledger' && index !== ledgerAt + 1);
if (!ledgerDir || ledgerDir.startsWith('--') || unknown.length > 0) {
  process.stderr.write('Usage: --ledger <dir> [--apply] [--allow-development-key].\n');
  process.exit(2);
}
const salt = (process.env.ERASURE_RESTORE_LEDGER_SALT ?? '').trim();
if (salt.length < 32) {
  process.stderr.write('ERASURE_RESTORE_LEDGER_SALT must be set (32+ characters).\n');
  process.exit(2);
}
const apply = args.includes('--apply');
const reasons = new Set(Object.values(ERASURE_REASONS));
const counts = { entries: 0, rejected: 0, unsupportedKind: 0, matched: 0, erased: 0, alreadyErased: 0, failed: 0, apply };
const SYSTEM = { type: 'system', id: 'restore-ledger' };
const KINDS = ['household', 'consent_grant', 'case', 'member', 'document'];

// An entry is valid only with the exact shape the shipper writes. Resolves one hash -> reason map per kind.
function readEntries(dir) {
  const hashesByKind = new Map(KINDS.map(kind => [kind, new Map()]));
  for (const name of readdirSync(dir).filter(file => file.endsWith('.json')).sort()) {
    counts.entries += 1;
    let entry;
    try { entry = JSON.parse(readFileSync(join(dir, name), 'utf8')); } catch { counts.rejected += 1; continue; }
    if (entry?.v !== 1 || typeof entry.idHash !== 'string' || !/^[0-9a-f]{64}$/.test(entry.idHash) || !reasons.has(entry.reason) || typeof entry.kind !== 'string') {
      counts.rejected += 1; continue;
    }
    if (!hashesByKind.has(entry.kind)) { counts.unsupportedKind += 1; continue; }
    hashesByKind.get(entry.kind).set(entry.idHash, entry.reason);
  }
  return hashesByKind;
}

// Per kind: the restored rows to look at, and how to erase one. `done` marks a row an earlier erasure already handled (counted
// as alreadyErased without a call); an error code in `gone` means the same thing when the service refuses with it.
function kindHandlers(services, database) {
  return {
    household: {
      rows: () => database.many('SELECT id FROM households ORDER BY id'),
      erase: (row, reason) => services.erasure.eraseHousehold({ householdId: row.id, actor: SYSTEM, reason }),
      gone: 'HOUSEHOLD_NOT_FOUND',
    },
    consent_grant: {
      rows: () => database.many('SELECT id, household_id, subject_adult_id, revoked_at FROM consent_grants ORDER BY id'),
      done: row => Boolean(row.revoked_at),
      erase: (row, reason) => services.consents.revoke({ grantId: row.id, revokedByAdultId: row.subject_adult_id, reason, auditActor: SYSTEM }),
    },
    case: {
      rows: () => database.many('SELECT id, household_id FROM service_cases ORDER BY id'),
      erase: (row, reason) => services.erasure.eraseCase({ householdId: row.household_id, caseId: row.id, actor: SYSTEM, reason }),
      gone: 'CASE_NOT_FOUND',
    },
    member: {
      rows: () => database.many('SELECT id, household_id, display_name FROM household_members ORDER BY id'),
      done: row => row.display_name === ERASED_NAME,
      erase: (row, reason) => services.erasure.eraseMember({ householdId: row.household_id, memberId: row.id, actor: SYSTEM, reason, mayEraseOthersCases: true }),
      gone: 'MEMBER_NOT_FOUND',
    },
    document: {
      rows: () => database.many('SELECT id, household_id, lifecycle_state FROM document_uploads ORDER BY id'),
      done: row => row.lifecycle_state === 'deleted' || row.lifecycle_state === 'deletion_requested',
      erase: row => services.documents.requestDeletion(row.id, { actorAdultId: SYSTEM.id, actorType: SYSTEM.type }),
    },
  };
}

let pool;
try {
  const hashesByKind = readEntries(ledgerDir);
  pool = createPostgresPool(postgresPoolOptionsFromEnv(process.env));
  const database = createDatabase(pool);
  const matchedFor = async (handlers, kind) => (await handlers[kind].rows()).filter(row => hashesByKind.get(kind).has(restoreLedgerHash(row.id, salt)));
  if (!apply) {
    // Dry run: matches only. The rows are read through a handler set that never touches a service.
    const handlers = kindHandlers(null, database);
    for (const kind of KINDS) counts.matched += (await matchedFor(handlers, kind)).length;
  } else {
    const env = args.includes('--allow-development-key') ? process.env : { ...process.env, DATA_ENCRYPTION_REQUIRED: 'true' };
    readDataEncryptionConfig(env);
    const services = createBackendServices(database, { env });
    const handlers = kindHandlers(services, database);
    // Matched per kind, after the previous kind was applied, so a household erasure is seen by the later kinds.
    for (const kind of KINDS) {
      const handler = handlers[kind];
      for (const row of await matchedFor(handlers, kind)) {
        counts.matched += 1;
        if (handler.done?.(row)) { counts.alreadyErased += 1; continue; }
        try {
          await handler.erase(row, hashesByKind.get(kind).get(restoreLedgerHash(row.id, salt)));
          counts.erased += 1;
        } catch (error) {
          // An already-erased tombstone answers the kind's not-found code.
          if (handler.gone && error?.code === handler.gone) counts.alreadyErased += 1; else counts.failed += 1;
        }
      }
    }
  }
  process.stdout.write(`${JSON.stringify(counts)}\n`);
  if (counts.failed > 0) process.exitCode = 1;
} catch (error) {
  process.stderr.write(`Restore ledger re-apply failed (${typeof error?.code === 'string' ? error.code : 'UNKNOWN'}).\n`);
  process.exitCode = 1;
} finally {
  await pool?.end();
}
