import { openSync, closeSync, fstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, sep } from 'node:path';
import pg from 'pg';
import { PostgresDatabaseError } from './errors.js';

const DEFAULTS = Object.freeze({
  max: 10,
  statementTimeoutMs: 30_000,
  lockTimeoutMs: 5_000,
  idleInTransactionTimeoutMs: 30_000,
  connectionTimeoutMs: 10_000,
  applicationName: 'cover_saath',
});

function requireInteger(name, value, { min }) {
  if (!Number.isSafeInteger(value) || value < min) {
    throw new PostgresDatabaseError('DATABASE_POOL_OPTION_INVALID', `Pool option ${name} must be an integer of at least ${min}.`);
  }
  return value;
}

// The session timeouts and the application name always come from the pool options, never from the
// connection string, so every pooled connection carries them (ADR 0004, D8).
function sanitizedConnectionString(connectionString) {
  let url;
  try {
    url = new URL(connectionString);
  } catch {
    throw new PostgresDatabaseError('DATABASE_URL_INVALID', 'DATABASE_URL must be a postgres:// or postgresql:// URL.');
  }
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:') {
    throw new PostgresDatabaseError('DATABASE_URL_INVALID', 'DATABASE_URL must be a postgres:// or postgresql:// URL.');
  }
  url.searchParams.delete('options');
  url.searchParams.delete('application_name');
  url.searchParams.delete('statement_timeout');
  url.searchParams.delete('lock_timeout');
  url.searchParams.delete('idle_in_transaction_session_timeout');
  url.searchParams.delete('replication');
  // TLS comes from the `sslCa` option only. pg would let these URL parameters override it.
  for (const name of ['ssl', 'sslmode', 'sslcert', 'sslkey', 'sslrootcert', 'sslcompat', 'uselibpqcompat']) url.searchParams.delete(name);
  return url.toString();
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

// A URL with no host (a Unix socket) or a loopback host is a local development database. Every other
// host is remote and always gets verified TLS.
function isLocalHost(connectionString) {
  const { hostname } = new URL(connectionString);
  return hostname === '' || LOOPBACK_HOSTS.has(hostname);
}

// Builds the pool. It does not connect, never logs the URL and is not yet wired into the runtime.
// `onError` receives idle-client errors (a dropped connection). The default ignores them so an idle
// failure cannot crash the process; the next query on a fresh connection surfaces the problem.
export function createPostgresPool({
  connectionString,
  max = DEFAULTS.max,
  statementTimeoutMs = DEFAULTS.statementTimeoutMs,
  lockTimeoutMs = DEFAULTS.lockTimeoutMs,
  idleInTransactionTimeoutMs = DEFAULTS.idleInTransactionTimeoutMs,
  connectionTimeoutMs = DEFAULTS.connectionTimeoutMs,
  applicationName = DEFAULTS.applicationName,
  sslCa,
  readOnly = false,
  onError = () => {},
} = {}) {
  if (typeof connectionString !== 'string' || connectionString.trim() === '') {
    throw new PostgresDatabaseError('DATABASE_URL_REQUIRED', 'DATABASE_URL is required.');
  }
  requireInteger('max', max, { min: 1 });
  requireInteger('statementTimeoutMs', statementTimeoutMs, { min: 1 });
  requireInteger('lockTimeoutMs', lockTimeoutMs, { min: 1 });
  requireInteger('idleInTransactionTimeoutMs', idleInTransactionTimeoutMs, { min: 1 });
  requireInteger('connectionTimeoutMs', connectionTimeoutMs, { min: 1 });
  if (sslCa !== undefined && (typeof sslCa !== 'string' || !sslCa.includes('BEGIN CERTIFICATE'))) {
    throw new PostgresDatabaseError('DATABASE_POOL_OPTION_INVALID', 'Pool option sslCa must be a PEM certificate.');
  }
  if (typeof readOnly !== 'boolean') {
    throw new PostgresDatabaseError('DATABASE_POOL_OPTION_INVALID', 'Pool option readOnly must be a boolean.');
  }
  const name = String(applicationName).replace(/[^\x20-\x7e]/g, '?').slice(0, 63);
  if (name === '') {
    throw new PostgresDatabaseError('DATABASE_POOL_OPTION_INVALID', 'Pool option applicationName must not be empty.');
  }
  const pool = new pg.Pool({
    connectionString: sanitizedConnectionString(connectionString.trim()),
    max,
    application_name: name,
    // TLS is always set explicitly so neither the URL nor pg's PGSSLMODE fallback can change it. A
    // supplied CA, or any non-local host, gets full certificate and host verification, which is never
    // relaxed. Only a loopback or Unix-socket database may run without TLS.
    ssl: sslCa !== undefined
      ? { ca: sslCa, rejectUnauthorized: true }
      : isLocalHost(connectionString.trim()) ? false : { rejectUnauthorized: true },
    connectionTimeoutMillis: connectionTimeoutMs,
    options: [
      `-c statement_timeout=${statementTimeoutMs}`,
      `-c lock_timeout=${lockTimeoutMs}`,
      `-c idle_in_transaction_session_timeout=${idleInTransactionTimeoutMs}`,
      ...(readOnly ? ['-c default_transaction_read_only=on'] : []),
    ].join(' '),
  });
  pool.on('error', onError);
  return pool;
}

const SSL_CA_MAX_BYTES = 256 * 1024;

// The CA path is operator configuration, but it is still validated before any read: non-empty, no NUL byte,
// absolute, constrained to DATABASE_SSL_CA_ROOT after canonicalization, a regular file and bounded in size.
// The size check runs on the opened descriptor, so a file that changes between check and read cannot exceed the cap.
// Failures never echo the path.
function readSslCaFile(caPath, caRoot) {
  const invalid = () => new PostgresDatabaseError('DATABASE_POOL_OPTION_INVALID', 'DATABASE_SSL_CA_PATH could not be read.');
  if (typeof caPath !== 'string' || caPath === '' || caPath.includes('\0') || !isAbsolute(caPath)) throw invalid();
  if (typeof caRoot !== 'string' || caRoot === '' || caRoot.includes('\0') || !isAbsolute(caRoot)) throw invalid();
  let fd;
  try {
    const resolvedRoot = realpathSync(caRoot);
    const resolvedPath = realpathSync(caPath);
    if (!(resolvedPath === resolvedRoot || resolvedPath.startsWith(`${resolvedRoot}${sep}`))) throw invalid();
    fd = openSync(resolvedPath, 'r');
    const stats = fstatSync(fd);
    if (!stats.isFile() || stats.size === 0 || stats.size > SSL_CA_MAX_BYTES) throw invalid();
    return readFileSync(fd, 'utf8');
  } catch {
    throw invalid();
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Reads DATABASE_URL and the optional DATABASE_SSL_CA_PATH (a PEM file for a hosted database such as
// Supabase). When DATABASE_SSL_CA_PATH is set, DATABASE_SSL_CA_ROOT must also be set to the trusted root
// directory that contains allowed CA files. Errors name variables, never their values.
export function postgresPoolOptionsFromEnv(env = process.env) {
  const connectionString = env.DATABASE_URL;
  if (typeof connectionString !== 'string' || connectionString.trim() === '') {
    throw new PostgresDatabaseError('DATABASE_URL_REQUIRED', 'DATABASE_URL is required.');
  }
  const caPath = env.DATABASE_SSL_CA_PATH?.trim();
  if (!caPath) return { connectionString };
  const caRoot = env.DATABASE_SSL_CA_ROOT?.trim();
  if (!caRoot) {
    throw new PostgresDatabaseError('DATABASE_POOL_OPTION_INVALID', 'DATABASE_SSL_CA_ROOT is required when DATABASE_SSL_CA_PATH is set.');
  }
  const sslCa = readSslCaFile(caPath, caRoot);
  return { connectionString, sslCa };
}

// db:init and scripts/postgres-migrate.mjs connect as the migrator role (S1, docs/reference/runbooks/db-roles.md) when
// MIGRATION_DATABASE_URL is set, and as DATABASE_URL otherwise. Other owner-only scripts (encrypt-existing-rows,
// backfill-adult-contacts) still read DATABASE_URL only. The running API never reads MIGRATION_DATABASE_URL.
// Errors name the variable that was set, never its value.
export function migrationPoolOptionsFromEnv(env = process.env) {
  const migrationUrl = env.MIGRATION_DATABASE_URL;
  if (typeof migrationUrl === 'string' && migrationUrl.trim() !== '') {
    try {
      sanitizedConnectionString(migrationUrl);
    } catch (error) {
      throw new PostgresDatabaseError(error.code ?? 'DATABASE_URL_INVALID', 'MIGRATION_DATABASE_URL must be a postgres:// or postgresql:// URL.');
    }
    return postgresPoolOptionsFromEnv({ ...env, DATABASE_URL: migrationUrl });
  }
  return postgresPoolOptionsFromEnv(env);
}
