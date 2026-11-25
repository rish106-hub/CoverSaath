// Guard test for scripts/load/load-test.mjs: the load script must refuse any non-loopback base URL before it sends a request.
// Why: it can generate thousands of requests per second, so it must never be pointable at Fly, Supabase or another shared host.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertLoopbackBase, LoadTestInputError, parseArguments, percentile } from '../scripts/load/load-test.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/load/load-test.mjs', import.meta.url));

test('loopback bases are accepted', () => {
  assert.equal(assertLoopbackBase('http://127.0.0.1:8787'), 'http://127.0.0.1:8787');
  assert.equal(assertLoopbackBase('http://localhost:8080'), 'http://localhost:8080');
  assert.equal(assertLoopbackBase('http://[::1]:8787'), 'http://[::1]:8787');
});

test('non-loopback and look-alike bases are refused', () => {
  for (const base of [
    'https://knowvia-api.fly.dev', 'http://knowvia-api.fly.dev', 'http://example.com', 'http://10.0.0.5:8787', 'http://0.0.0.0:8787',
    'http://127.0.0.1.example.com', 'http://127.0.0.1@example.com', 'http://localhost.example.com', 'https://127.0.0.1:8787', 'not a url',
  ]) {
    assert.throws(() => assertLoopbackBase(base), LoadTestInputError, base);
  }
});

test('script exits 2 for a non-loopback base without sending a request', () => {
  const run = spawnSync(process.execPath, [SCRIPT, '--base', 'http://knowvia-api.fly.dev', '--duration', '1'], { encoding: 'utf8', env: { ...process.env, LOAD_BOOTSTRAP_TOKEN: 'unused-guard-test-token' }, timeout: 15_000 });
  assert.equal(run.status, 2);
  assert.match(run.stderr, /not loopback/);
});

test('argument parsing validates ranges and unknown flags', () => {
  assert.deepEqual(parseArguments(['--concurrency', '1,10', '--duration', '5']).concurrency, [1, 10]);
  assert.throws(() => parseArguments(['--concurrency', '0']), LoadTestInputError);
  assert.throws(() => parseArguments(['--duration', '0']), LoadTestInputError);
  assert.throws(() => parseArguments(['--scenarios', 'upload']), LoadTestInputError);
  assert.throws(() => parseArguments(['--nope', '1']), LoadTestInputError);
});

test('percentile uses nearest rank', () => {
  const sorted = Array.from({ length: 100 }, (_unused, index) => index + 1);
  assert.equal(percentile(sorted, 0.5), 50);
  assert.equal(percentile(sorted, 0.95), 95);
  assert.equal(percentile(sorted, 0.99), 99);
  assert.equal(percentile([], 0.5), null);
});
