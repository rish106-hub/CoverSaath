// Writes the env file for the throwaway local CoverSaath that the Knowvia T0 journey harness drives
// (API on port 8797, database knowvia_t0, test identity issuer, OCR, chat model, Razorpay test mode).
// Why it exists: the harness needs one reproducible command that builds a safe env, so nobody hand-edits
// .env.local (which may point at the dev API on 8787 or database coversaath_dev) and no secret lands in git or in output.
//
// Usage: node scripts/t0/init-env.mjs [--out .local/t0/backend.env] [--keys-from <path>]
//   --keys-from: a dotenv file whose provider keys (SARVAM_, GEMINI_, LLM_, MODEL_, VOYAGE_, RAZORPAY_) are copied in.
// Test-only overrides: T0_DATABASE_URL and T0_PORT replace the defaults so the refusal guards can be exercised.
// Output: one line per key NAME with set / generated / copied / empty. Values are never printed.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_OUT = '.local/t0/backend.env';
const DEFAULT_DATABASE_URL = 'postgres://coversaath@localhost:54329/knowvia_t0';
const DEFAULT_PORT = '8797';
const COPYABLE_KEY = /^(SARVAM_|GEMINI_|LLM_|MODEL_|VOYAGE_|RAZORPAY_)[A-Z0-9_]*$/;
// Keys the harness expects to exist even when no keys file supplies them. MODEL_PROVIDERS is left out on
// purpose: an empty value would override the code default instead of falling back to it.
const ALWAYS_PRESENT_KEYS = [
  'SARVAM_API_KEY', 'GEMINI_API_KEY', 'VOYAGE_API_KEY',
  'RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET', 'RAZORPAY_WEBHOOK_SECRET',
];

function refuse(reason) {
  process.stderr.write(`T0_ENV_REFUSED: ${reason}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = { out: DEFAULT_OUT, keysFrom: null };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out' && argv[i + 1]) { options.out = argv[i + 1]; i += 1; }
    else if (argv[i] === '--keys-from' && argv[i + 1]) { options.keysFrom = argv[i + 1]; i += 1; }
    else refuse(`unknown or incomplete argument ${argv[i]}`);
  }
  return options;
}

function randomToken() { return randomBytes(48).toString('base64url'); }
function randomKey() { return randomBytes(32).toString('base64'); }

// Reads the commented flag lines under the "# Demo journey" header of .env.example, up to the next blank line.
// Placeholder values (<...>) are skipped: those are secrets the owner supplies through --keys-from.
function readDemoJourneyFlags() {
  const lines = readFileSync(path.join(repoRoot, '.env.example'), 'utf8').split('\n');
  const headerAt = lines.findIndex((line) => line.startsWith('# Demo journey'));
  if (headerAt < 0) refuse('.env.example has no "# Demo journey" header');
  const flags = [];
  const placeholderKeys = [];
  for (const line of lines.slice(headerAt + 1)) {
    if (line.trim() === '') break;
    const match = /^# ([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (!match) continue;
    const value = match[2].replace(/\s+\(.*$/, '').trim();
    if (/<[^>]*>/.test(value)) placeholderKeys.push(match[1]);
    else flags.push([match[1], value]);
  }
  return { flags, placeholderKeys };
}

function readKeysFile(file) {
  const found = new Map();
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const match = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
    if (!match || !COPYABLE_KEY.test(match[1])) continue;
    const value = match[2].trim().replace(/^(['"])(.*)\1$/, '$2');
    if (value !== '') found.set(match[1], value);
  }
  return found;
}

const options = parseArgs(process.argv.slice(2));
const databaseUrlText = process.env.T0_DATABASE_URL ?? DEFAULT_DATABASE_URL;
const port = process.env.T0_PORT ?? DEFAULT_PORT;

let databaseUrl;
try { databaseUrl = new URL(databaseUrlText); } catch { refuse('DATABASE_URL is not a valid URL'); }
if (!['localhost', '127.0.0.1'].includes(databaseUrl.hostname)) refuse('DATABASE_URL host is not loopback');
if (databaseUrl.pathname.replace(/^\//, '') === 'coversaath_dev') refuse('DATABASE_URL names coversaath_dev');
if (port === '8787') refuse('PORT 8787 is the dev API');
if (existsSync(options.out)) refuse(`${options.out} already exists; remove it first`);

const entries = new Map(); // key -> [value, status]
const put = (key, value, status) => { if (!entries.has(key)) entries.set(key, [value, status]); };

put('KNOWVIA_BOOTSTRAP_TOKEN', randomToken(), 'generated');
put('KNOWVIA_IDENTITY_TOKEN', randomToken(), 'generated');
put('DOCUMENT_ENCRYPTION_KEY_BASE64', randomKey(), 'generated');
put('DATA_ENCRYPTION_KEY_BASE64', randomKey(), 'generated');
put('PORT', port, 'set');
put('DATABASE_URL', databaseUrlText, 'set');
put('IDENTITY_ISSUERS', 'https://accounts.google.com,urn:knowvia:e2e:v1', 'set');
put('IDENTITY_TEST_ISSUERS_ALLOWED', 'true', 'set');
put('KNOWVIA_DEPLOY_ENV', 'local', 'set');
put('CHAT_MODEL_ENABLED', 'true', 'set');
put('PAYMENTS_ENABLED', 'true', 'set');
// The backend's reference-data key and the local FSS stand-in's bearer must be the same value, so one is generated for both.
const fssKey = randomBytes(32).toString('base64url');
put('REFERENCE_DATA_API_KEY', fssKey, 'generated');
put('FSS_LOCAL_API_KEY', fssKey, 'generated');
// The journey uses the FSS handoff. Backend (fss-handoff-service.js:133) and stand-in (fss-v08-server.mjs:29) read the
// notice secret under the same name, so one generated value serves both.
put('FSS_HANDOFF_ENABLED', 'true', 'set');
put('FSS_NOTICE_SECRET', randomBytes(32).toString('base64url'), 'generated');
put('REFERENCE_DATA_BASE_URL', 'http://127.0.0.1:3000', 'set');
// src/integrations/insurance-data/handoff.js:95 requires the base URL to be in this allow-list even for loopback.
put('REFERENCE_DATA_ALLOWED_BASE_URLS', 'http://127.0.0.1:3000', 'set');

const { flags, placeholderKeys } = readDemoJourneyFlags();
for (const [key, value] of flags) put(key, value, 'set');

const copied = options.keysFrom ? readKeysFile(options.keysFrom) : new Map();
if (copied.has('RAZORPAY_KEY_ID') && !copied.get('RAZORPAY_KEY_ID').startsWith('rzp_test_')) {
  refuse('live Razorpay key');
}
for (const [key, value] of copied) put(key, value, 'copied');
for (const key of [...placeholderKeys, ...ALWAYS_PRESENT_KEYS]) put(key, '', 'empty');

mkdirSync(path.dirname(path.resolve(options.out)), { recursive: true });
const body = [...entries].map(([key, [value]]) => `${key}=${value}`).join('\n');
// flag 'wx' fails if the file appeared since the check above; mode 0600 keeps the secrets owner-only.
writeFileSync(options.out, `${body}\n`, { mode: 0o600, flag: 'wx' });

for (const [key, [, status]] of entries) process.stdout.write(`${key} ${status}\n`);
