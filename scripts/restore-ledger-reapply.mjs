// Restore-ledger re-apply (DPDP gap B17). DRY RUN by default. Usage:
//   ERASURE_RESTORE_LEDGER_SALT=... node scripts/restore-ledger-reapply.mjs --ledger <dir> [--apply] [--allow-development-key]
// Why: after a database restore from backup, erased households are back. The ledger directory holds the shipped entries
// (keyed hashes of erased household ids). Every household whose hashed id matches an entry is erased again through the
// normal erasure path. Needs DATABASE_URL; --apply needs a real DATA_ENCRYPTION_KEY_BASE64 (--allow-development-key lifts that
// for a local database). Prints one line of counts, never an id or a hash. See docs/privacy/restore-ledger.md.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPostgresPool, postgresPoolOptionsFromEnv } from '../src/backend/database/postgres/index.js';
import { createDatabase } from '../src/backend/database/postgres/db.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { restoreLedgerHash } from '../src/backend/repositories/erasure-restore-ledger.js';
import { ERASURE_REASONS } from '../src/contracts/data-lifecycle.js';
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

// An entry is valid only with the exact shape the shipper writes.
function readEntries(dir) {
  const hashes = new Map();
  for (const name of readdirSync(dir).filter(file => file.endsWith('.json')).sort()) {
    counts.entries += 1;
    let entry;
    try { entry = JSON.parse(readFileSync(join(dir, name), 'utf8')); } catch { counts.rejected += 1; continue; }
    if (entry?.v !== 1 || typeof entry.idHash !== 'string' || !/^[0-9a-f]{64}$/.test(entry.idHash) || !reasons.has(entry.reason) || typeof entry.kind !== 'string') {
      counts.rejected += 1; continue;
    }
    if (entry.kind !== 'household') { counts.unsupportedKind += 1; continue; }
    hashes.set(entry.idHash, entry.reason);
  }
  return hashes;
}

let pool;
try {
  const hashes = readEntries(ledgerDir);
  pool = createPostgresPool(postgresPoolOptionsFromEnv(process.env));
  const database = createDatabase(pool);
  const households = (await database.many('SELECT id FROM households ORDER BY id')).filter(row => hashes.has(restoreLedgerHash(row.id, salt)));
  counts.matched = households.length;
  if (apply && households.length > 0) {
    const env = args.includes('--allow-development-key') ? process.env : { ...process.env, DATA_ENCRYPTION_REQUIRED: 'true' };
    readDataEncryptionConfig(env);
    const services = createBackendServices(database, { env });
    for (const { id } of households) {
      try {
        await services.erasure.eraseHousehold({ householdId: id, actor: { type: 'system', id: 'restore-ledger' }, reason: hashes.get(restoreLedgerHash(id, salt)) });
        counts.erased += 1;
      } catch (error) {
        // An already-erased tombstone answers HOUSEHOLD_NOT_FOUND.
        if (error?.code === 'HOUSEHOLD_NOT_FOUND') counts.alreadyErased += 1; else counts.failed += 1;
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
