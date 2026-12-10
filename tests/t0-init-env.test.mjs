// Guards scripts/t0/init-env.mjs: the T0 local backend env must be refusal-guarded and must never print secrets.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const script = path.resolve('scripts/t0/init-env.mjs');
const scratch = mkdtempSync(path.join(tmpdir(), 't0-init-env-'));
let counter = 0;

function run(args = [], env = {}) {
  counter += 1;
  const out = path.join(scratch, `case-${counter}`, 'backend.env');
  const result = spawnSync(process.execPath, [script, '--out', out, ...args], {
    encoding: 'utf8', env: { PATH: process.env.PATH, ...env },
  });
  return { ...result, out };
}

function parse(file) {
  return new Map(readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => {
    const i = l.indexOf('=');
    return [l.slice(0, i), l.slice(i + 1)];
  }));
}

function keysFile(lines) {
  const file = path.join(scratch, `keys-${counter += 1}.env`);
  writeFileSync(file, `${lines.join('\n')}\n`);
  return file;
}

test('writes the local T0 env with mode 0600 and the pinned values', () => {
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(statSync(r.out).mode & 0o777, 0o600);
  const env = parse(r.out);
  assert.equal(env.get('PORT'), '8797');
  assert.equal(env.get('DATABASE_URL'), 'postgres://coversaath@localhost:54329/knowvia_t0');
  assert.equal(env.get('IDENTITY_ISSUERS'), 'https://accounts.google.com,urn:knowvia:e2e:v1');
  assert.equal(env.get('IDENTITY_TEST_ISSUERS_ALLOWED'), 'true');
  assert.equal(env.get('KNOWVIA_DEPLOY_ENV'), 'local');
  assert.equal(env.get('CHAT_MODEL_ENABLED'), 'true');
  assert.equal(env.get('PAYMENTS_ENABLED'), 'true');
  assert.equal(env.get('HOLDINGS_ENABLED'), 'true');
  assert.equal(env.get('SARVAM_OCR_ENABLED'), 'true');
  assert.equal(env.get('SARVAM_API_KEY'), '');
  assert.equal(Buffer.from(env.get('DOCUMENT_ENCRYPTION_KEY_BASE64'), 'base64').length, 32);
  assert.equal(Buffer.from(env.get('DATA_ENCRYPTION_KEY_BASE64'), 'base64').length, 32);
});

test('bootstrap and identity tokens differ', () => {
  const env = parse(run().out);
  assert.notEqual(env.get('KNOWVIA_BOOTSTRAP_TOKEN'), env.get('KNOWVIA_IDENTITY_TOKEN'));
  assert.ok(env.get('KNOWVIA_BOOTSTRAP_TOKEN').length >= 64);
});

test('refuses to overwrite an existing out file', () => {
  const first = run();
  const before = readFileSync(first.out, 'utf8');
  const second = spawnSync(process.execPath, [script, '--out', first.out], { encoding: 'utf8' });
  assert.equal(second.status, 1);
  assert.match(second.stderr, /^T0_ENV_REFUSED: /);
  assert.equal(readFileSync(first.out, 'utf8'), before);
});

test('refuses the dev database, the dev port and a non-loopback host', () => {
  const cases = [
    { T0_DATABASE_URL: 'postgres://coversaath@localhost:54329/coversaath_dev' },
    { T0_PORT: '8787' },
    { T0_DATABASE_URL: 'postgres://coversaath@db.example.com:5432/knowvia_t0' },
  ];
  for (const env of cases) {
    const r = run([], env);
    assert.equal(r.status, 1, JSON.stringify(env));
    assert.match(r.stderr, /^T0_ENV_REFUSED: /);
    assert.equal(existsSync(r.out), false);
  }
});

test('refuses a live Razorpay key and accepts a test key', () => {
  const live = run(['--keys-from', keysFile(['RAZORPAY_KEY_ID=rzp_live_dummy123'])]);
  assert.equal(live.status, 1);
  assert.match(live.stderr, /T0_ENV_REFUSED: live Razorpay key/);
  assert.equal(existsSync(live.out), false);

  const test_ = run(['--keys-from', keysFile(['RAZORPAY_KEY_ID=rzp_test_dummy123', 'RAZORPAY_KEY_SECRET=dummy-rzp-secret'])]);
  assert.equal(test_.status, 0, test_.stderr);
  const env = parse(test_.out);
  assert.equal(env.get('RAZORPAY_KEY_ID'), 'rzp_test_dummy123');
  assert.equal(env.get('RAZORPAY_KEY_SECRET'), 'dummy-rzp-secret');
});

test('copies only allow-listed provider keys', () => {
  const r = run(['--keys-from', keysFile([
    'SARVAM_API_KEY=dummy-sarvam-value',
    'DATABASE_URL=postgres://evil@example.com/other',
    'AWS_SECRET_ACCESS_KEY=dummy-aws-value',
    'GEMINI_API_KEY=',
  ])]);
  assert.equal(r.status, 0, r.stderr);
  const env = parse(r.out);
  assert.equal(env.get('SARVAM_API_KEY'), 'dummy-sarvam-value');
  assert.equal(env.get('DATABASE_URL'), 'postgres://coversaath@localhost:54329/knowvia_t0');
  assert.equal(env.has('AWS_SECRET_ACCESS_KEY'), false);
  assert.equal(env.get('GEMINI_API_KEY'), '');
  assert.match(r.stdout, /^SARVAM_API_KEY copied$/m);
  assert.match(r.stdout, /^GEMINI_API_KEY empty$/m);
});

test('stdout never contains a copied or generated value', () => {
  const r = run(['--keys-from', keysFile(['SARVAM_API_KEY=dummy-sarvam-value', 'RAZORPAY_KEY_SECRET=dummy-rzp-secret'])]);
  const env = parse(r.out);
  for (const key of ['KNOWVIA_BOOTSTRAP_TOKEN', 'KNOWVIA_IDENTITY_TOKEN', 'DOCUMENT_ENCRYPTION_KEY_BASE64', 'DATA_ENCRYPTION_KEY_BASE64', 'SARVAM_API_KEY', 'RAZORPAY_KEY_SECRET']) {
    assert.ok(env.get(key).length > 0);
    assert.equal(r.stdout.includes(env.get(key)), false, key);
    assert.equal(r.stderr.includes(env.get(key)), false, key);
  }
  assert.match(r.stdout, /^KNOWVIA_BOOTSTRAP_TOKEN generated$/m);
  assert.match(r.stdout, /^PORT set$/m);
});

test('generates one shared FSS key for the backend and the stand-in and never prints it', () => {
  const r = run();
  const env = parse(r.out);
  const key = env.get('REFERENCE_DATA_API_KEY');
  assert.ok(key.length >= 43);
  assert.equal(env.get('FSS_LOCAL_API_KEY'), key);
  assert.equal(r.stdout.includes(key), false);
  assert.match(r.stdout, /^REFERENCE_DATA_API_KEY generated$/m);
  assert.match(r.stdout, /^FSS_LOCAL_API_KEY generated$/m);
  assert.equal(env.get('REFERENCE_DATA_BASE_URL'), 'http://127.0.0.1:3000');
  assert.equal(env.get('REFERENCE_DATA_ALLOWED_BASE_URLS'), 'http://127.0.0.1:3000');
});

test('enables the FSS handoff and generates a notice secret that is never printed', () => {
  const r = run();
  const env = parse(r.out);
  assert.equal(env.get('FSS_HANDOFF_ENABLED'), 'true');
  const secret = env.get('FSS_NOTICE_SECRET');
  assert.ok(secret.length >= 43);
  assert.equal(r.stdout.includes(secret), false);
  assert.match(r.stdout, /^FSS_NOTICE_SECRET generated$/m);
});
