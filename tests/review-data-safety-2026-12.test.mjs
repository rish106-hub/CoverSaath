// Regression rows for the data-safety review of December 2026: key rotation of stored profile answers and case erasure of the sealed estimate (code and the 091 clean-up). Only the clean-up row needs PostgreSQL; the others use
// in-memory stubs. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { ProfileAnswerRepository } from '../src/backend/repositories/profile-answer-repository.js';
import { ErasureRepository } from '../src/backend/repositories/erasure-repository.js';
import { encryptExistingRows } from '../src/backend/security/column-backfill.js';
import { createColumnCrypto, readDataEncryptionConfig } from '../src/backend/security/column-crypto.js';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';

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

test('migration 091 clears the sealed estimate of an erased case and keeps it on a live case', postgresTestOptions(), async t => {
  const { db, services } = await freshDatabase(t);
  const owner = await services.households.createAdult({ displayName: 'Owner Synthetic' });
  const household = await services.households.createHousehold({ displayName: 'Synthetic family', ownerAdultId: owner.id });
  const member = await services.households.addMember({ householdId: household.id, adultUserId: owner.id, displayName: 'Owner Synthetic' });
  const open = () => services.cases.create({ householdId: household.id, subjectMemberId: member.id, openedByAdultId: owner.id, triggerType: 'renewal', statedEstimateMinor: 777 });
  const stored = async id => (await db.one('SELECT stated_estimate_ciphertext AS value FROM service_cases WHERE id = ?', [id])).value;
  const erased = await open();
  const live = await open();
  const leftBehind = await stored(erased.id);
  const liveValue = await stored(live.id);

  await services.erasure.eraseCase({ householdId: household.id, caseId: erased.id, actor: { type: 'adult_user', id: owner.id }, reason: 'data_subject_request' });
  // Put the row back into the state the earlier erasure code left: ledger says erased, sealed value still there.
  await db.run('UPDATE service_cases SET stated_estimate_ciphertext = ? WHERE id = ?', [leftBehind, erased.id]);

  await db.run(readFileSync(new URL('../src/backend/database/postgres/migrations/091_erased_case_estimate_cleanup.sql', import.meta.url), 'utf8'));

  assert.equal(await stored(erased.id), null);
  assert.equal(await stored(live.id), liveValue);
});
