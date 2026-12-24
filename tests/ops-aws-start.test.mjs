// Tests for how ops/aws/start.sh runs the virus scanner beside the API. The host runs this script at every boot, deploy and
// flag change, so each scanner case is proven here without a real host. docker, curl and id are stubbed; files are synthetic.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';

const run = promisify(execFile);
const START = path.join(import.meta.dirname, '..', 'ops', 'aws', 'start.sh');
const LOCAL_DATABASE = 'DATABASE_URL=postgresql://u:synthetic@127.0.0.1:5432/x\n';
const REMOTE_DATABASE = 'DATABASE_URL=postgresql://u:synthetic@db.example.invalid:5432/x\n';

const DOCKER_STUB = `#!/bin/bash
printf 'docker %s\\n' "$*" >> "$STUB_LOG"
case "$1 $2" in
  "image inspect")
    case "$*" in
      *external-clamd*) echo "$STUB_API_LABEL" ;;
      *) [ -n "$STUB_SCANNER_ID" ] || exit 1; echo "$STUB_SCANNER_ID" ;;
    esac ;;
  "container inspect") [ -n "$STUB_SCANNER_STATE" ] || exit 1; echo "$STUB_SCANNER_STATE" ;;
esac
`;

const CURL_STUB = `#!/bin/bash
case "$*" in
  *api/token*) echo synthetic-token ;;
  *public-ipv4*) echo 203.0.113.7 ;;
  */api/v1/ready*) echo "$STUB_READY" ;;
esac
`;

async function startHost(t, { secrets = LOCAL_DATABASE, appEnv = 'DOCUMENT_SCAN_MODE=clamd\n', script = START, stubs = {} } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ops-aws-start-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  for (const [name, body] of [['docker', DOCKER_STUB], ['curl', CURL_STUB], ['id', '#!/bin/bash\necho 0\n']]) {
    writeFileSync(path.join(bin, name), body);
    chmodSync(path.join(bin, name), 0o755);
  }
  const log = path.join(dir, 'calls.log');
  writeFileSync(log, '');
  writeFileSync(path.join(dir, 'app.env'), appEnv);
  writeFileSync(path.join(dir, 'secrets.env'), secrets);
  const env = {
    PATH: `${bin}:${process.env.PATH}`,
    STUB_LOG: log,
    APP_DIR: dir,
    SECRETS: path.join(dir, 'secrets.env'),
    STUB_API_LABEL: '1',
    STUB_SCANNER_ID: 'sha256:current',
    STUB_SCANNER_STATE: 'true sha256:current',
    STUB_READY: '{"status":"ready"}',
    ...stubs,
  };
  let result;
  try {
    result = { code: 0, ...(await run('/bin/bash', [script], { env })) };
  } catch (error) {
    result = { code: error.code, stdout: error.stdout, stderr: error.stderr };
  }
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean);
  const find = (prefix) => calls.findIndex((line) => line.startsWith(prefix));
  return {
    ...result,
    calls,
    apiRemoved: find('docker rm -f coversaath-api'),
    scannerRemoved: find('docker rm -f coversaath-clamd'),
    scannerRun: find('docker run -d --name coversaath-clamd'),
    apiRun: find('docker run -d --name coversaath-api'),
  };
}

const apiLine = (host) => host.calls[host.apiRun];
const SCANNER_RUN = 'docker run -d --name coversaath-clamd --restart unless-stopped --network host --log-opt max-size=10m --log-opt max-file=3 coversaath-clamd';

test('a running scanner on the current image is left alone and the API is told it is external', async (t) => {
  const host = await startHost(t);
  assert.equal(host.code, 0, host.stderr);
  assert.equal(host.scannerRemoved, -1);
  assert.equal(host.scannerRun, -1);
  assert.match(apiLine(host), / -e CLAMD_IN_CONTAINER=false /);
});

for (const [name, state] of [
  ['runs an older image', 'true sha256:older'],
  ['is stopped', 'false sha256:current'],
  ['does not exist', ''],
]) {
  test(`a scanner that ${name} is replaced after the API is removed and before it starts`, async (t) => {
    const host = await startHost(t, { stubs: { STUB_SCANNER_STATE: state } });
    assert.equal(host.code, 0, host.stderr);
    assert.ok(host.apiRemoved !== -1 && host.scannerRemoved > host.apiRemoved, host.calls.join('\n'));
    assert.ok(host.scannerRun > host.scannerRemoved && host.apiRun > host.scannerRun, host.calls.join('\n'));
    assert.equal(host.calls[host.scannerRun], SCANNER_RUN);
    assert.match(apiLine(host), / -e CLAMD_IN_CONTAINER=false /);
  });
}

for (const [name, options] of [
  ['an API image without the external scanner label', { stubs: { STUB_API_LABEL: '' } }],
  ['a remote database', { secrets: REMOTE_DATABASE }],
  ['no scanner image', { stubs: { STUB_SCANNER_ID: '' } }],
  ['a scan mode other than clamd', { appEnv: 'DOCUMENT_SCAN_MODE=disabled\n' }],
]) {
  test(`with ${name} the scanner container is removed and the API starts its own`, async (t) => {
    const host = await startHost(t, options);
    assert.equal(host.code, 0, host.stderr);
    assert.ok(host.scannerRemoved > host.apiRemoved && host.apiRun > host.scannerRemoved, host.calls.join('\n'));
    assert.equal(host.scannerRun, -1);
    assert.doesNotMatch(apiLine(host), /CLAMD_IN_CONTAINER/);
  });
}

test('an API that never becomes ready exits 1 after the time limit', async (t) => {
  const source = readFileSync(START, 'utf8');
  // The 4 minute limit is shortened in a copy, so production needs no setting that only a test would use.
  assert.ok(source.includes('SECONDS + 240'), 'the ready limit is 240 seconds');
  const dir = mkdtempSync(path.join(tmpdir(), 'ops-aws-start-limit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, 'start.sh');
  writeFileSync(script, source.replace('SECONDS + 240', 'SECONDS + 2'));
  const host = await startHost(t, { script, stubs: { STUB_READY: '{"status":"not_ready"}' } });
  assert.equal(host.code, 1);
  assert.match(host.stdout, /Not ready\. Last answer: \{"status":"not_ready"\}/);
});
