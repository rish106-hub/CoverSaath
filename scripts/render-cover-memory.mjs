// Local, read-only render of a household's Cover Memory. Usage:
//   node --env-file-if-exists=.env.local scripts/render-cover-memory.mjs --household <id> --adult <id> [--json]
// Guarantees: DATABASE_URL must point at localhost, 127.0.0.1 or [::1] with no host/hostaddr query override (no override flag
// exists); the pool is opened with default_transaction_read_only=on and a probe exits 3 if the server does not confirm it; holdings and memory are forced on, reference
// data (FSS) and the chat model are forced off, so no outside call is made; nothing is written to a file or the database.
// It exists so engineers can inspect a synthetic household's memory without the HTTP route. Never run it against production.
import { pathToFileURL } from 'node:url';
import { createPostgresPool, postgresPoolOptionsFromEnv } from '../src/backend/database/postgres/index.js';
import { createDatabase } from '../src/backend/database/postgres/db.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { readDataEncryptionConfig } from '../src/backend/security/column-crypto.js';

const USAGE = 'Usage: render-cover-memory.mjs --household <id> --adult <id> [--json]\n';
// new URL('postgres://u@[::1]/db').hostname is '[::1]', so the bracketed form is the one to accept.
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export function parseArgs(argv) {
  const fail = () => {
    process.stderr.write(USAGE);
    process.exit(2);
  };
  const parsed = { householdId: null, adultId: null, json: false };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    if (flag === '--json') parsed.json = true;
    else if (flag === '--household' || flag === '--adult') {
      const value = argv[index + 1];
      if (typeof value !== 'string' || value === '' || value.startsWith('--')) return fail();
      if (flag === '--household') parsed.householdId = value;
      else parsed.adultId = value;
      index += 1;
    } else return fail();
  }
  if (!parsed.householdId || !parsed.adultId) return fail();
  return parsed;
}

export function assertLocalDatabaseUrl(url) {
  let parsed;
  try {
    if (typeof url !== 'string') throw new Error('not a string');
    parsed = new URL(url);
  } catch {
    throw new Error('LOCAL_DATABASE_ONLY');
  }
  if (!LOCAL_HOSTNAMES.has(parsed.hostname)) throw new Error('LOCAL_DATABASE_ONLY');
  // pg-connection-string lets ?host= and ?hostaddr= override the URL host, which would defeat the check above.
  if (parsed.searchParams.has('host') || parsed.searchParams.has('hostaddr')) throw new Error('LOCAL_DATABASE_ONLY');
}

export async function renderCoverMemory({ database, env, householdId, adultId }) {
  return createBackendServices(database, { env }).householdMemory.build({ householdId, adultId });
}

function failureCode(error) {
  if (typeof error?.code === 'string') return error.code;
  return /^[A-Z][A-Z0-9_]*$/.test(error?.message ?? '') ? error.message : 'ERROR';
}

async function main() {
  const { householdId, adultId, json } = parseArgs(process.argv.slice(2));
  let pool;
  try {
    assertLocalDatabaseUrl(process.env.DATABASE_URL);
    pool = createPostgresPool({ ...postgresPoolOptionsFromEnv(process.env), readOnly: true });
    const database = createDatabase(pool);
    const probe = await database.one("SELECT current_setting('default_transaction_read_only') AS ro");
    if (probe?.ro !== 'on') {
      process.stderr.write('Render refused: database session is not read-only.\n');
      process.exitCode = 3;
      return;
    }
    const env = { ...process.env, HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'false', CHAT_MODEL_ENABLED: 'false' };
    readDataEncryptionConfig(env);
    const memory = await renderCoverMemory({ database, env, householdId, adultId });
    process.stdout.write(json ? `${JSON.stringify({ sections: memory.sections, lines: memory.lines }, null, 2)}\n` : `${memory.markdown}\n`);
  } catch (error) {
    process.stderr.write(`Render failed (${failureCode(error)}).\n`);
    process.exitCode = 1;
  } finally {
    await pool?.end();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
