// Prepares the EC2 host's own database (ADR 0043): creates the database named in DATABASE_URL when it is missing,
// then applies the migrations. Run inside the API image by connect-db.sh. Output carries only our own messages and
// driver error codes (SQLSTATE or socket codes), never the connection string, user name or driver text.
import pg from 'pg';
import {
  createPostgresPool, migrationPoolOptionsFromEnv, runPostgresMigrations, validatePostgresSchema,
} from '/app/src/backend/database/postgres/index.js';

const fail = (step, error) => {
  const code = typeof error?.code === 'string' ? error.code : 'UNKNOWN';
  const cause = typeof error?.cause?.code === 'string' ? ` cause=${error.cause.code}` : '';
  const ours = error?.name === 'PostgresDatabaseError' ? ` (${error.message})` : '';
  process.stderr.write(`${step} failed: ${code}${cause}${ours}\n`);
  process.exit(1);
};

const options = migrationPoolOptionsFromEnv(process.env);
const target = new URL(options.connectionString);
const dbName = decodeURIComponent(target.pathname.slice(1));
if (!/^[a-z_][a-z0-9_]*$/.test(dbName)) fail('Database name check', { code: 'BAD_DATABASE_NAME' });

const admin = new URL(target);
admin.pathname = '/postgres';
// TLS is required for any remote database; only a database on this same host (local-db.sh) may skip it.
const loopback = ['127.0.0.1', 'localhost'].includes(target.hostname);
if (!options.sslCa && !loopback) fail('TLS check', { code: 'DATABASE_SSL_CA_REQUIRED' });
const ssl = options.sslCa ? { ca: options.sslCa, rejectUnauthorized: true } : false;
const client = new pg.Client({ connectionString: admin.toString(), ssl, connectionTimeoutMillis: 15000 });
try {
  await client.connect();
  const { rowCount } = await client.query('select 1 from pg_database where datname = $1', [dbName]);
  if (rowCount === 0) {
    await client.query(`create database "${dbName}"`);
    process.stdout.write(`Created database ${dbName}.\n`);
  } else {
    process.stdout.write(`Database ${dbName} already exists.\n`);
  }
} catch (error) {
  fail('Database create', error);
} finally {
  await client.end().catch(() => {});
}

const pool = createPostgresPool(options);
try {
  const applied = await runPostgresMigrations(pool);
  const schema = await validatePostgresSchema(pool);
  process.stdout.write(`Migrations applied: ${Array.isArray(applied) ? applied.length : applied}. Schema valid: ${schema.valid}.\n`);
  if (!schema.valid) {
    // Schema metadata only (object names), no data and no connection details.
    const { valid, ...details } = schema;
    process.stderr.write(`${JSON.stringify(details)}\n`);
    process.exitCode = 1;
  }
} catch (error) {
  fail('Migration', error);
} finally {
  await pool.end();
}
