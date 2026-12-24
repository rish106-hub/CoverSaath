// Real Docker proof that the scanner container and the API image work apart: the API image reaches clamd on the host's
// loopback, EICAR is blocked, a code change keeps the scanner content, and Docker restarts a dead clamd. Static and stubbed
// tests cannot show any of this. Opt-in because it builds images: CONTAINER_TESTS=1 node --test tests/container-split.test.mjs
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';

const run = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, '..');
const skip = process.env.CONTAINER_TESTS === '1' ? false : 'set CONTAINER_TESTS=1 to run against real Docker';

const SCANNER = 'coversaath-test-clamd';
const SCANNER_IMAGE = 'coversaath-test-scanner';
const API_IMAGE = 'coversaath-test-api';
// Not 3310, so a clamd already running on this machine can never answer for the one under test.
const PORT = '13310';

const docker = async (...args) => (await run('docker', args, { maxBuffer: 64 * 1024 * 1024 })).stdout.trim();
const imageId = (image) => docker('image', 'inspect', '-f', '{{.Id}}', image);
// The format start.sh compares to decide whether the running scanner is kept, read from the script so both stay equal.
const scannerKey = () => {
  const [, format] = /scanner_key=\$\(docker image inspect -f '([^']+)'/.exec(readFileSync(path.join(ROOT, 'ops', 'aws', 'start.sh'), 'utf8'));
  return docker('image', 'inspect', '-f', format, SCANNER_IMAGE);
};
const inApiImage = (entrypoint, ...args) =>
  docker('run', '--rm', '--name', 'coversaath-test-client', '--network', 'host', '--entrypoint', entrypoint, API_IMAGE, ...args);

async function build(context) {
  await docker('build', '--target', 'scanner', '-t', SCANNER_IMAGE, context);
  await docker('build', '-t', API_IMAGE, context);
}

async function pingFromApiImage() {
  const script = `exec 3<>/dev/tcp/127.0.0.1/${PORT} && printf 'zPING\\0' >&3 && IFS= read -r -d '' -t 3 reply <&3; echo "$reply"`;
  return inApiImage('bash', '-c', script);
}

async function waitFor(what, check) {
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    if (await check().catch(() => false)) return;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  assert.fail(`timed out waiting for ${what}`);
}

test('the scanner container serves the API image and survives code deploys and crashes', { skip, timeout: 1_800_000 }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'coversaath-test-split-'));
  // A rebuild moves the tag, so the first images are also removed by ID or they stay behind untagged.
  let scannerImageBefore;
  let apiBefore;
  t.after(async () => {
    for (const container of [SCANNER, 'coversaath-test-client']) await docker('rm', '-f', container).catch(() => {});
    for (const image of [API_IMAGE, apiBefore, SCANNER_IMAGE, scannerImageBefore]) {
      if (image) await docker('rmi', image).catch(() => {});
    }
    rmSync(dir, { recursive: true, force: true });
  });

  await build(ROOT);
  const config = path.join(dir, 'clamd.conf');
  writeFileSync(config, readFileSync(path.join(ROOT, 'docker', 'clamd.conf'), 'utf8').replace(/^TCPSocket .*$/m, `TCPSocket ${PORT}`));
  await docker('run', '-d', '--name', SCANNER, '--restart', 'unless-stopped', '--network', 'host',
    '--tmpfs', '/tmp:size=256m,mode=1777', '-e', `CLAMD_PORT=${PORT}`, '-v', `${config}:/app/docker/clamd.conf:ro`, SCANNER_IMAGE);
  await waitFor('the first PONG', async () => (await pingFromApiImage()) === 'PONG');

  // EICAR is assembled inside the container so no file holds it verbatim.
  const scan = `
    import { createClamdScanner } from '/app/src/features/input/clamd-scanner.js';
    const eicar = Buffer.from(['X5O!P%@AP[4\\\\PZX54(P^)7CC)7}$', 'EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*'].join(''), 'latin1');
    console.log((await createClamdScanner({ host: '127.0.0.1', port: ${PORT} }).scan(eicar)).status);`;
  assert.equal(await inApiImage('node', '--input-type=module', '-e', scan), 'blocked');

  scannerImageBefore = await imageId(SCANNER_IMAGE);
  const scannerBefore = await scannerKey();
  const context = path.join(dir, 'context');
  for (const entry of ['Dockerfile', '.dockerignore', 'package.json', 'package-lock.json', 'src', 'scripts', 'docker']) {
    if (existsSync(path.join(ROOT, entry))) cpSync(path.join(ROOT, entry), path.join(context, entry), { recursive: true });
  }
  writeFileSync(path.join(context, 'src', 'container-split-marker.js'), '// code-only change\n');
  apiBefore = await imageId(API_IMAGE);
  await build(context);
  assert.notEqual(await imageId(API_IMAGE), apiBefore, 'the code change reached the API image');
  assert.equal(await scannerKey(), scannerBefore, 'a code change keeps the scanner content');

  // The exec can report failure: the container it runs in stops as soon as clamd dies. The restart check below is the proof.
  await docker('exec', SCANNER, 'bash', '-c',
    'for p in /proc/[0-9]*; do if [ "$(cat "$p/comm" 2>/dev/null)" = clamd ]; then kill -9 "${p#/proc/}"; fi; done').catch(() => {});
  await waitFor('Docker to restart the scanner', async () =>
    Number(await docker('inspect', '-f', '{{.RestartCount}}', SCANNER)) >= 1 && (await pingFromApiImage()) === 'PONG');
});
