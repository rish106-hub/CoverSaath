// Regression rows for the data-safety review of December 2026: key rotation of stored profile answers, storage outage reporting in
// the fallback byte store, and case erasure of the sealed estimate. Runs without a database (in-memory stubs). Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { ProfileAnswerRepository } from '../src/backend/repositories/profile-answer-repository.js';
import { ErasureRepository } from '../src/backend/repositories/erasure-repository.js';
import { encryptExistingRows } from '../src/backend/security/column-backfill.js';
import { createColumnCrypto, readDataEncryptionConfig } from '../src/backend/security/column-crypto.js';
import { createFallbackByteStorage } from '../src/features/input/encrypted-database-storage.js';

test('key rotation re-seals profile answers at the same stored size, and they stay readable without the old key', async () => {
  const oldKey = randomBytes(32).toString('base64');
  const oldCrypto = createColumnCrypto(readDataEncryptionConfig({ DATA_ENCRYPTION_KEY_BASE64: oldKey, DATA_ENCRYPTION_KEY_ID: 'k1' }));
  const newKey = { DATA_ENCRYPTION_KEY_BASE64: randomBytes(32).toString('base64'), DATA_ENCRYPTION_KEY_ID: 'k2' };
  const rotating = createColumnCrypto(readDataEncryptionConfig({ ...newKey, DATA_ENCRYPTION_PREVIOUS_KEYS_JSON: JSON.stringify({ k1: oldKey }) }));

  const rows = [];
  const database = {
    transaction: async work => work(),
    one: async () => null,
    many: async (sql, params) => (sql.includes('"profile_answers"') && !sql.includes('"id" > ?') ? rows.map(row => ({ ...row }))
      : sql.startsWith('SELECT * FROM profile_answers') ? rows.map(row => ({ ...row })) : []),
    run: async (sql, params) => {
      if (sql.includes('INSERT INTO profile_answers')) rows.push({ id: params[0], field_key: params[4], value_ciphertext: params[5], updated_at: params[8] });
      else if (sql.startsWith('UPDATE public."profile_answers"')) rows.find(row => row.id === params[1]).value_ciphertext = params[0];
      return { changes: 1 };
    },
  };
  const owner = { householdId: 'household-synthetic', caseId: 'case-synthetic' };
  await new ProfileAnswerRepository(database, { columnCrypto: oldCrypto }).upsert({ ...owner, adultUserId: 'adult-synthetic', answers: new Map([['city', 'Pune']]) });
  const sealedSize = rows[0].value_ciphertext.length;

  await encryptExistingRows({ database, crypto: rotating, rotate: true });

  const newOnly = new ProfileAnswerRepository(database, { columnCrypto: createColumnCrypto(readDataEncryptionConfig(newKey)) });
  assert.equal((await newOnly.list(owner))[0].value, 'Pune');
  assert.equal(rows[0].value_ciphertext.length, sealedSize);
});

test('a fallback store outage is reported as unavailable, not as a missing document', async () => {
  const failing = code => ({ read: async () => { throw Object.assign(new Error(code), { code }); } });
  const read = (primary, fallback) => createFallbackByteStorage({ primary: failing(primary), fallback: failing(fallback) }).read({});
  await assert.rejects(read('STORAGE_OBJECT_MISSING', 'STORAGE_UNAVAILABLE'), { code: 'STORAGE_UNAVAILABLE' });
  await assert.rejects(read('STORAGE_OBJECT_MISSING', 'STORAGE_OBJECT_MISSING'), { code: 'STORAGE_OBJECT_MISSING' });
});

test('case erasure clears the sealed stated estimate', async () => {
  const statements = [];
  const database = {
    transaction: async work => work(),
    one: async sql => (sql.includes('FROM service_cases') ? { id: 'case-synthetic' } : null),
    many: async () => [],
    run: async sql => { statements.push(sql); return { changes: 0 }; },
  };
  const repository = new ErasureRepository(database, {
    audit: { append: async () => {} },
    consents: { eraseDerivedRunData: async () => ({ runs: 0 }) },
    documents: { requestDeletion: async () => {} },
    profileAnswers: { eraseForCase: async () => ({ answers: 0 }) },
    userData: {},
    appEvents: { eraseForCase: async () => 0 },
  });
  await repository.eraseCase({ householdId: 'household-synthetic', caseId: 'case-synthetic', actor: { id: 'adult-synthetic', type: 'adult_user' } });
  const tombstone = statements.find(sql => sql.startsWith('UPDATE service_cases'));
  assert.match(tombstone, /stated_estimate_ciphertext = NULL/);
});
