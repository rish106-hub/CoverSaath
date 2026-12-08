// Restore ledger (DPDP gap B17): records a keyed hash of each erased household in the erasure's own transaction.
// Why it exists: a database restore from backup would bring erased households back; the hashes, shipped off the
// database by a host timer, let scripts/restore-ledger-reapply.mjs erase them again. The salt is separate from
// ANALYTICS_DISTINCT_ID_SALT so a ledger hash never equals an analytics distinct id.
import { createHmac, randomUUID } from 'node:crypto';

const MIN_SALT_LENGTH = 32;

function coded(code, message) {
  return Object.assign(new Error(message), { code, statusCode: 500 });
}

export function restoreLedgerHash(resourceId, salt) {
  return createHmac('sha256', salt).update(String(resourceId)).digest('hex');
}

// Startup codes are not in error-codes.js, same as DATA_ENCRYPTION_KEY_INVALID.
export function readRestoreLedgerConfig(env = process.env) {
  const raw = env.ERASURE_RESTORE_LEDGER_REQUIRED;
  if (raw !== undefined && raw !== '' && raw !== 'true' && raw !== 'false') {
    throw coded('RESTORE_LEDGER_CONFIG_INVALID', 'ERASURE_RESTORE_LEDGER_REQUIRED must be true or false.');
  }
  const required = raw === 'true';
  const salt = (env.ERASURE_RESTORE_LEDGER_SALT ?? '').trim();
  if (required && salt.length < MIN_SALT_LENGTH) {
    throw coded('RESTORE_LEDGER_SALT_INVALID', 'ERASURE_RESTORE_LEDGER_SALT must be at least 32 characters.');
  }
  return Object.freeze({ required, salt: salt.length >= MIN_SALT_LENGTH ? salt : null });
}

export class ErasureRestoreLedger {
  constructor(database, { salt }) {
    this.database = database;
    this.salt = salt;
  }

  // Runs on this.database, so it joins the caller's open transaction.
  async record({ kind, resourceId, reason, at }) {
    await this.database.run(
      'INSERT INTO erasure_restore_outbox (id, kind, id_hash, reason, occurred_at) VALUES (?, ?, ?, ?, ?)',
      [`rledger-${randomUUID()}`, kind, restoreLedgerHash(resourceId, this.salt), reason, at],
    );
  }
}

// null when no salt is configured: erasure then runs without a ledger row (the ledger is off).
export function createRestoreLedger(database, env = process.env) {
  const { salt } = readRestoreLedgerConfig(env);
  return salt ? new ErasureRestoreLedger(database, { salt }) : null;
}
