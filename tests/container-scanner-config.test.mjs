import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_DOCUMENT_BYTES } from '../src/features/input/contracts.js';

// Static guards for the files that make the container able to scan (no clamd, Docker or network needed).
// The runtime behaviour is checked by tests/clamd-integration.test.mjs against a real daemon, and by the deploy runbook.
const read = name => readFileSync(new URL(`../docker/${name}`, import.meta.url), 'utf8');
const directives = text => new Map(text.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'))
  .map(line => [line.split(/\s+/)[0], line.split(/\s+/).slice(1).join(' ')]));
const megabytes = value => Number.parseInt(value, 10) * 1024 * 1024;

test('clamd.conf makes "clean" mean "fully scanned" and listens on loopback only', () => {
  const conf = directives(read('clamd.conf'));
  assert.equal(conf.get('TCPAddr'), '127.0.0.1');
  assert.equal(conf.get('AlertExceedsMax'), 'yes');
  assert.equal(conf.get('AlertEncrypted'), 'yes');
  assert.equal(conf.get('AlertBrokenExecutables'), 'yes');
  assert.equal(conf.get('ScanPDF'), 'yes');
  // The stream and file caps must cover the largest accepted upload, or a legitimate PDF is refused instead of scanned.
  assert.ok(megabytes(conf.get('StreamMaxLength')) >= MAX_DOCUMENT_BYTES);
  assert.ok(megabytes(conf.get('MaxFileSize')) >= MAX_DOCUMENT_BYTES);
});

test('freshclam.conf keeps signatures current without exceeding the mirror rate limit', () => {
  const conf = directives(read('freshclam.conf'));
  assert.equal(conf.get('DatabaseDirectory'), directives(read('clamd.conf')).get('DatabaseDirectory'));
  assert.ok(Number(conf.get('Checks')) >= 1 && Number(conf.get('Checks')) <= 24);
});

test('entrypoint starts clamd and the updater only in clamd mode and lets only the API, the worker and clamd stop the container', () => {
  const script = read('entrypoint.sh');
  assert.match(script, /DOCUMENT_SCAN_MODE:-disabled\}" = "clamd"/);
  assert.match(script, /freshclam --config-file=\/app\/docker\/freshclam\.conf --daemon/);
  // The worker is supervised with the API; WORKER_IN_CONTAINER=false is the kill switch.
  assert.match(script, /WORKER_IN_CONTAINER:-true\}" != "false"/);
  assert.match(script, /wait -n "\$node_pid" \$\{worker_pid:\+"\$worker_pid"\} \$\{clamd_pid:\+"\$clamd_pid"\}/);
  assert.doesNotMatch(script, /wait -n[^\n]*freshclam_pid/);
  assert.match(script, /runuser -u node -- node \/app\/src\/server\/worker\.js/);
  // The API never runs as root.
  assert.match(script, /runuser -u node -- node \/app\/src\/server\/server\.js/);
});

test('Dockerfile copies the application last, so a code change does not rewrite the signature layer', () => {
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  const chown = dockerfile.indexOf('chown -R clamav:clamav /var/lib/clamav');
  const signatures = dockerfile.indexOf('freshclam --quiet');
  const dependencies = dockerfile.indexOf('RUN npm ci --omit=dev');
  const source = dockerfile.indexOf('COPY src ./src');
  assert.ok(signatures !== -1 && chown > signatures && dependencies > chown && source > dependencies);
  assert.doesNotMatch(dockerfile.slice(source), /clamav/);
});

test('clamd inside the API container stays the default; only CLAMD_IN_CONTAINER=false turns it off', () => {
  const script = read('entrypoint.sh');
  assert.match(script, /CLAMD_IN_CONTAINER:-true\}" = "false" \]; then\n\s+log clamd_external\n/);
});

test('Dockerfile builds a scanner stage and an API stage on top of it that says it accepts an external clamd', () => {
  const dockerfile = readFileSync(new URL('../Dockerfile', import.meta.url), 'utf8');
  const [, scanner, api] = dockerfile.split(/^FROM /m);
  assert.match(scanner, /^node:26-bookworm-slim AS scanner\n/);
  assert.match(scanner, /freshclam --quiet/);
  assert.match(scanner, /^ENTRYPOINT \["\/app\/docker\/clamd-entrypoint\.sh"\]$/m);
  // The API stage is last, so a build without --target produces the API image.
  assert.match(api, /^scanner AS api\n/);
  assert.match(api, /^LABEL coversaath\.external-clamd=1$/m);
  assert.match(api, /^ENTRYPOINT \["\/app\/docker\/entrypoint\.sh"\]$/m);
});

test('the scanner container lives and dies with clamd only, and updates signatures after the first load', () => {
  const script = read('clamd-entrypoint.sh');
  const commands = script.split('\n').filter(line => !line.trim().startsWith('#'));
  const waits = commands.filter(line => /(^|;)\s*wait\b/.test(line));
  assert.equal(waits.length, 1);
  assert.match(waits[0], /^wait "\$clamd_pid"/);
  assert.ok(script.indexOf('log clamd_not_ready_after_180s') < script.indexOf('freshclam --config-file='));
});

test('the scanner entrypoint still logs after clamd has answered, and a clean clamd exit is a failure', async (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'coversaath-clamd-entrypoint-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  for (const [name, body] of [['clamd', '/bin/sleep 2'], ['runuser', 'echo updater_ran >&2'], ['sleep', '/bin/sleep 0.2']]) {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  // Answers PONG the way clamd does, so the script takes its ready path.
  const server = createServer(socket => socket.once('data', () => socket.end('PONG\0')));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const child = spawn('/bin/bash', [fileURLToPath(new URL('../docker/clamd-entrypoint.sh', import.meta.url))], {
    env: { PATH: `${bin}:${process.env.PATH}`, CLAMD_PORT: String(server.address().port) }, timeout: 20_000,
  });
  let logged = '';
  child.stderr.on('data', chunk => { logged += chunk; });
  const code = await new Promise(resolve => child.on('close', resolve));
  assert.equal(code, 1);
  assert.match(logged, /"event":"clamd_ready"/);
  assert.match(logged, /updater_ran/);
  assert.ok(logged.indexOf('"event":"clamd_ready"') < logged.indexOf('updater_ran'), logged);
  assert.match(logged, /"event":"clamd_stopped"/);
});

test('a stop waits for clamd to remove its scan files before the container ends', async (t) => {
  const bin = mkdtempSync(join(tmpdir(), 'coversaath-clamd-stop-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const started = join(bin, 'started');
  const cleaned = join(bin, 'cleaned');
  // Takes a second to clean up on TERM. It sleeps in the background because bash defers a trap behind a foreground child.
  const clamd = `/bin/sleep 30 >/dev/null 2>&1 &\nnap=$!\ntrap '/bin/sleep 1; echo clamd_cleaned > "${cleaned}"; kill $nap; exit 0' TERM\n: > "${started}"\nwait`;
  for (const [name, body] of [['clamd', clamd], ['runuser', 'exit 0'], ['sleep', '/bin/sleep 0.2']]) {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  const server = createServer(socket => socket.once('data', () => socket.end('PONG\0')));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());

  const child = spawn('/bin/bash', [fileURLToPath(new URL('../docker/clamd-entrypoint.sh', import.meta.url))], {
    env: { PATH: `${bin}:${process.env.PATH}`, CLAMD_PORT: String(server.address().port) }, timeout: 20_000,
  });
  child.stderr.resume();
  const closed = new Promise(resolve => child.on('close', resolve));
  // "exit" and not "close": the stub clamd holds stderr open, so "close" would wait for its cleanup by itself.
  const exited = new Promise(resolve => child.on('exit', code => resolve({ code, cleaned: existsSync(cleaned) })));
  while (!existsSync(started)) await new Promise(resolve => setTimeout(resolve, 20));
  child.kill('SIGTERM');
  assert.deepEqual(await exited, { code: 0, cleaned: true });
  await closed;
});

test('the scanner container unpacks uploads in memory, so nothing is left on disk after a crash', () => {
  const start = readFileSync(new URL('../ops/aws/start.sh', import.meta.url), 'utf8');
  assert.match(start, /--tmpfs \/tmp:size=256m,mode=1777/);
});
