import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';

// Migration 073 (ADR 0032 amendment, FOR LEGAL REVIEW): a user may confirm a printed reading. capture_method reading_confirm cites exactly
// one row; a product term is a user row only as conflict_resolution or reading_confirm. Raw inserts prove the database CHECK without the
// application. Synthetic data only. Needs PostgreSQL (TEST_DATABASE_URL).

const opts = postgresTestOptions();
const CHECK = /violates check constraint/;

async function world(t) {
  const fresh = await freshDatabase(t);
  const a = await seedWorld(fresh.handle.pool, 'a');
  const grant = 'pi-a';
  await insert(fresh.handle.pool, 'consent_grants', { id: grant, household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  let n = 0;
  // A user_declaration row; every call takes a fresh scope_key so the current-slot unique index never interferes.
  const user = (overrides = {}) => insert(fresh.handle.pool, 'household_memory_facts', {
    id: `rc-${++n}`, household_id: a.household, consent_grant_id: grant, source_tier: 'user_declaration', status: 'user_confirmed',
    declared_by_adult_id: a.adult, fact_key: 'waiting_ped', fact_class: 'product_term', scope_key: `s${n}`, ...overrides,
  });
  return { ...fresh, a, user };
}

test('073 is listed and the contract names reading_confirm', () => {
  const sql = readFileSync(new URL('../src/backend/database/postgres/migrations/073_reading_confirm.sql', import.meta.url), 'utf8');
  assert.match(sql, /reading_confirm/);
  assert.match(sql, /FOR LEGAL REVIEW/);
});

test('reading_confirm: one cited row on a product term is accepted', opts, async t => {
  const { user, db } = await world(t);
  await user({ capture_method: 'reading_confirm', resolves_fact_ids: ['cited-1'] });
  const row = await db.one(`SELECT capture_method, cardinality(resolves_fact_ids) AS n FROM household_memory_facts WHERE capture_method = 'reading_confirm'`);
  assert.equal(row.capture_method, 'reading_confirm');
  assert.equal(Number(row.n), 1);
  // A personal value may be confirmed the same way.
  await user({ capture_method: 'reading_confirm', resolves_fact_ids: ['cited-2'], fact_key: 'sum_insured', fact_class: 'personal_value' });
});

test('reading_confirm: zero or two cited rows are rejected', opts, async t => {
  const { user } = await world(t);
  await assert.rejects(user({ capture_method: 'reading_confirm' }), CHECK);
  await assert.rejects(user({ capture_method: 'reading_confirm', resolves_fact_ids: [] }), CHECK);
  await assert.rejects(user({ capture_method: 'reading_confirm', resolves_fact_ids: ['c1', 'c2'] }), CHECK);
});

test('a typed or box-confirmed product term is still rejected; other methods cite nothing', opts, async t => {
  const { user } = await world(t);
  for (const method of ['typed', 'voice_transcript', 'box_confirm']) {
    await assert.rejects(user({ capture_method: method }), CHECK, `${method} product term`);
  }
  // Non-product-term methods still need zero resolved ids.
  await assert.rejects(user({ capture_method: 'typed', fact_key: 'declared_ped', fact_class: 'household_declaration', resolves_fact_ids: ['c1'] }), CHECK);
  await user({ capture_method: 'typed', fact_key: 'declared_ped', fact_class: 'household_declaration' });
  // An unknown method is refused.
  await assert.rejects(user({ capture_method: 'copy_paste', resolves_fact_ids: ['c1'] }), CHECK);
});

test('conflict_resolution keeps its rule: product term allowed, at least one id, none without it', opts, async t => {
  const { user } = await world(t);
  await user({ capture_method: 'conflict_resolution', resolves_fact_ids: ['c1', 'c2'] });
  await user({ capture_method: 'conflict_resolution', resolves_fact_ids: ['c3'] });
  await assert.rejects(user({ capture_method: 'conflict_resolution' }), CHECK);
  await assert.rejects(user({ capture_method: 'conflict_resolution', resolves_fact_ids: [] }), CHECK);
});

test('reading_confirm cannot carry machine provenance or sit on a machine tier', opts, async t => {
  const { user, a, handle } = await world(t);
  await assert.rejects(user({ capture_method: 'reading_confirm', resolves_fact_ids: ['c1'], source_page_id: a.page, source_document_id: a.document }), CHECK);
  await assert.rejects(user({ capture_method: 'reading_confirm', resolves_fact_ids: ['c1'], declared_by_adult_id: null }), CHECK);
  // A machine row never carries a capture method or resolved ids.
  await assert.rejects(insert(handle.pool, 'household_memory_facts', {
    id: 'rc-machine', household_id: a.household, consent_grant_id: 'pi-a', source_document_id: a.document, source_page_id: a.page,
    fact_key: 'waiting_ped', fact_class: 'product_term', capture_method: 'reading_confirm', resolves_fact_ids: ['c1'],
  }), CHECK);
});
