import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { parseArgs, assertLocalDatabaseUrl, renderCoverMemory } from '../scripts/render-cover-memory.mjs';

// Local read-only render of a household's Cover Memory (memory sync spec G5, step B4). Synthetic data only; the PG case needs TEST_DATABASE_URL.
// Importing the module must not run main: main is guarded by import.meta.url (the test run itself would otherwise exit or print).

const opts = postgresTestOptions();

test('assertLocalDatabaseUrl accepts localhost, 127.0.0.1 and [::1] hosts', () => {
  for (const url of [
    'postgres://coversaath@localhost:54329/postgres',
    'postgresql://coversaath@127.0.0.1:5432/postgres',
    'postgres://coversaath@[::1]:5432/postgres',
    'postgres://coversaath:synthetic-pass@localhost/postgres?sslmode=disable',
  ]) assert.doesNotThrow(() => assertLocalDatabaseUrl(url), url);
});

test('assertLocalDatabaseUrl throws LOCAL_DATABASE_ONLY for any other host, a look-alike host, a bad or missing value', () => {
  for (const url of [
    'postgres://coversaath@db.example.com:5432/postgres',
    'postgres://coversaath@localhost.example.com:5432/postgres',
    'postgres://coversaath@127.0.0.1.example.com:5432/postgres',
    'postgres://coversaath@10.0.0.5:5432/postgres',
    'postgres://coversaath@0.0.0.0:5432/postgres',
    'postgres://localhost@db.example.com:5432/postgres',
    'postgres://coversaath@db.example.com:5432/localhost',
    'not a url',
    '',
    undefined,
    null,
    42,
  ]) assert.throws(() => assertLocalDatabaseUrl(url), error => error instanceof Error && error.message === 'LOCAL_DATABASE_ONLY', String(url));
});

// The script exits through process.exit; stub it so the test sees the code instead of ending the run.
function runParse(argv) {
  const realExit = process.exit;
  const realWrite = process.stderr.write;
  const exits = [];
  process.exit = code => { exits.push(code); throw Object.assign(new Error('exit-stub'), { exitCode: code }); };
  process.stderr.write = () => true;
  try {
    return { value: parseArgs(argv), exits, thrown: null };
  } catch (error) {
    return { value: undefined, exits, thrown: error };
  } finally {
    process.exit = realExit;
    process.stderr.write = realWrite;
  }
}

test('parseArgs returns the household, the adult and the json switch', () => {
  assert.deepEqual(runParse(['--household', 'hh-1', '--adult', 'ad-1']).value, { householdId: 'hh-1', adultId: 'ad-1', json: false });
  assert.deepEqual(runParse(['--adult', 'ad-1', '--household', 'hh-1', '--json']).value, { householdId: 'hh-1', adultId: 'ad-1', json: true });
});

test('parseArgs exits 2 on an unknown flag, including a remote-database override', () => {
  for (const extra of [['--allow-remote'], ['--apply'], ['--out', 'file.md'], ['--household-id', 'hh-1'], ['positional']]) {
    const run = runParse(['--household', 'hh-1', '--adult', 'ad-1', ...extra]);
    assert.deepEqual(run.exits, [2], extra.join(' '));
    assert.equal(run.value, undefined);
  }
});

test('parseArgs requires --household and --adult: a call without either (or without its value) never returns', () => {
  for (const argv of [[], ['--household', 'hh-1'], ['--adult', 'ad-1'], ['--json'], ['--household', '--adult', 'ad-1'], ['--household', 'hh-1', '--adult']]) {
    const run = runParse(argv);
    assert.equal(run.value, undefined, JSON.stringify(argv));
    assert.ok(run.thrown, JSON.stringify(argv));
    for (const code of run.exits) assert.equal(code, 2, JSON.stringify(argv));
  }
});

test('renderCoverMemory returns the composed memory with 14 sections and 14 "## " headings', opts, async t => {
  const { db, handle, services } = await freshDatabase(t);
  const a = await seedWorld(handle.pool, 'a');
  await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready'");
  await insert(handle.pool, 'policy_members', { policy_id: a.policy, household_member_id: a.member });
  const env = { HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'false', CHAT_MODEL_ENABLED: 'false' };
  const memory = await renderCoverMemory({ database: db, env, householdId: a.household, adultId: a.adult });
  assert.equal(typeof memory.markdown, 'string');
  assert.equal([...memory.markdown.matchAll(/^## /gm)].length, 14);
  assert.equal(memory.sections.length, 14);
  assert.match(memory.markdown, /\[Policy A\] Insurer:/);
  // Read only: rendering wrote nothing (the holding row is as it was).
  assert.equal(Number((await db.one('SELECT count(*) AS n FROM policy_holdings WHERE household_id = ?', [a.household])).n), 1);
});

test('renderCoverMemory for a household the adult does not own fails with the coded not-found, never a file', opts, async t => {
  const { db, handle } = await freshDatabase(t);
  const a = await seedWorld(handle.pool, 'a');
  const b = await seedWorld(handle.pool, 'b');
  const env = { HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'false', CHAT_MODEL_ENABLED: 'false' };
  await assert.rejects(renderCoverMemory({ database: db, env, householdId: a.household, adultId: b.adult }), error => error.code === 'HOLDING_NOT_FOUND');
});

test('assertLocalDatabaseUrl refuses host and hostaddr query overrides', () => {
  for (const url of [
    'postgres://u@localhost:5432/db?host=db.example.com',
    'postgres://u@localhost:5432/db?hostaddr=10.0.0.1',
    'postgres://u@localhost:5432/db?host=/tmp',
  ]) {
    assert.throws(() => assertLocalDatabaseUrl(url), { message: 'LOCAL_DATABASE_ONLY' });
  }
});
