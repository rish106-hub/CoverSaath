// Tests for the AWS deploy scripts (#645): migrate.sh runs migrations from the new image before start.sh and smoke.sh,
// and the runbook deploy line keeps that order. No database or real docker: docker and id are stubbed on PATH, and
// every secrets file here is synthetic.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';

const run = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, '..');
const OPS = path.join(ROOT, 'ops', 'aws');
const MIGRATE = path.join(OPS, 'migrate.sh');
const RUNBOOK = path.join(ROOT, 'docs', 'reference', 'runbooks', 'aws-ec2.md');

const LOOPBACK_SECRETS = 'DATABASE_URL=postgresql://u:synthetic-pass@127.0.0.1:5432/x\n';
const REMOTE_SECRETS = 'DATABASE_URL=postgresql://u:synthetic-pass@db.example.test:5432/x\n';

function makeSandbox(secretsContent) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ops-aws-deploy-'));
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  mkdirSync(path.join(dir, 'app'));
  writeFileSync(path.join(bin, 'id'), '#!/bin/bash\necho 0\n');
  writeFileSync(
    path.join(bin, 'docker'),
    '#!/bin/bash\nfor a in "$@"; do printf \'%s\\n\' "$a" >> "$STUB_LOG"; done\nprintf -- \'---\\n\' >> "$STUB_LOG"\nexit "${STUB_DOCKER_EXIT:-0}"\n'
  );
  chmodSync(path.join(bin, 'id'), 0o755);
  chmodSync(path.join(bin, 'docker'), 0o755);
  const secrets = path.join(dir, 'secrets.env');
  if (secretsContent !== null) writeFileSync(secrets, secretsContent);
  const dockerLog = path.join(dir, 'docker.log');
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    APP_DIR: path.join(dir, 'app'),
    SECRETS: secrets,
    STUB_LOG: dockerLog,
  };
  return { dir, secrets, dockerLog, env };
}

async function runMigrate(sandbox, extraEnv = {}) {
  try {
    const { stdout, stderr } = await run('bash', [MIGRATE], { env: { ...sandbox.env, ...extraEnv } });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

function dockerArgs(sandbox) {
  return readFileSync(sandbox.dockerLog, 'utf8').split('\n').filter((line) => line !== '' && line !== '---');
}

test('D1 every ops/aws shell script passes bash -n', async () => {
  const scripts = [];
  for (const dir of [OPS, path.join(OPS, 'fss')]) {
    if (!existsSync(dir)) continue;
    for (const name of readdirSync(dir)) if (name.endsWith('.sh')) scripts.push(path.join(dir, name));
  }
  assert.ok(scripts.length > 0);
  for (const script of scripts) await run('bash', ['-n', script]);
});

test('D2 loopback database: migrate.sh runs init-db once on the host network and keeps secrets out of output', async () => {
  const sandbox = makeSandbox(LOOPBACK_SECRETS);
  try {
    const result = await runMigrate(sandbox);
    assert.equal(result.code, 0);
    const args = dockerArgs(sandbox);
    assert.equal(readFileSync(sandbox.dockerLog, 'utf8').split('---\n').length - 1, 1);
    const initDbMount = `${path.join(sandbox.dir, 'app', 'init-db.mjs')}:/app/ops-init-db.mjs:ro`;
    for (const expected of [
      'run', '--rm', '--network', 'host', '--env-file',
      path.join(sandbox.dir, 'app', 'app.env'), sandbox.secrets, initDbMount,
      '--entrypoint', 'node', 'coversaath-api', '/app/ops-init-db.mjs',
    ]) {
      assert.ok(args.includes(expected), `missing docker arg ${expected}`);
    }
    assert.ok(args.indexOf('--entrypoint') < args.indexOf('node'));
    assert.ok(args.indexOf('node') < args.indexOf('coversaath-api'));
    assert.ok(args.indexOf('coversaath-api') < args.indexOf('/app/ops-init-db.mjs'));
    assert.ok(!`${result.stdout}${result.stderr}`.includes('synthetic-pass'));
  } finally {
    rmSync(sandbox.dir, { recursive: true, force: true });
  }
});

test('D3 remote database: migrate.sh does not use the host network', async () => {
  const sandbox = makeSandbox(REMOTE_SECRETS);
  try {
    const result = await runMigrate(sandbox);
    assert.equal(result.code, 0);
    assert.ok(!dockerArgs(sandbox).includes('--network'));
  } finally {
    rmSync(sandbox.dir, { recursive: true, force: true });
  }
});

test('D4 missing secrets file: migrate.sh stops before calling docker', async () => {
  const sandbox = makeSandbox(null);
  try {
    const result = await runMigrate(sandbox);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Database not connected yet/);
    assert.equal(existsSync(sandbox.dockerLog), false);
  } finally {
    rmSync(sandbox.dir, { recursive: true, force: true });
  }
});

test('D5 failed migration run: migrate.sh exits non-zero and never reports done', async () => {
  const sandbox = makeSandbox(LOOPBACK_SECRETS);
  try {
    const result = await runMigrate(sandbox, { STUB_DOCKER_EXIT: '3' });
    assert.notEqual(result.code, 0);
    assert.ok(!result.stdout.includes('Migrations done.'));
  } finally {
    rmSync(sandbox.dir, { recursive: true, force: true });
  }
});

test('D6 migrate.sh leaves the secrets file byte-identical', async () => {
  const sandbox = makeSandbox(LOOPBACK_SECRETS);
  try {
    const before = readFileSync(sandbox.secrets);
    const result = await runMigrate(sandbox);
    assert.equal(result.code, 0);
    assert.ok(before.equals(readFileSync(sandbox.secrets)));
  } finally {
    rmSync(sandbox.dir, { recursive: true, force: true });
  }
});

test('D7 runbook deploy line runs build, migrate, start, smoke in order and ships every script it calls', () => {
  const lines = readFileSync(RUNBOOK, 'utf8').split('\n');
  const deployLine = lines.find((line) => line.includes('docker build -t coversaath-api .'));
  assert.ok(deployLine, 'deploy line not found');
  const build = deployLine.indexOf('docker build -t coversaath-api .');
  const migrate = deployLine.indexOf('migrate.sh');
  const start = deployLine.indexOf('start.sh');
  const smoke = deployLine.indexOf('smoke.sh');
  assert.ok(build !== -1 && migrate > build && start > migrate && smoke > start, 'order must be build, migrate, start, smoke');

  const tarLine = lines.find((line) => line.includes('tar -czf - -C ops/aws'));
  assert.ok(tarLine, 'tar line not found');
  const shipped = tarLine.split('-C ops/aws')[1].replace(/\\\s*$/, '').trim().split(/\s+/);
  for (const [, name] of deployLine.matchAll(/\/opt\/coversaath\/([\w.-]+\.sh)/g)) {
    assert.ok(shipped.includes(name), `${name} is called by the deploy line but not shipped by the tar line`);
  }
  for (const name of shipped) {
    assert.ok(existsSync(path.join(OPS, name)), `${name} is in the tar line but missing from ops/aws`);
  }
});

test('D8 start.sh never migrates at boot', () => {
  const startScript = readFileSync(path.join(OPS, 'start.sh'), 'utf8');
  assert.ok(!startScript.includes('ops-init-db.mjs'));
  assert.ok(!startScript.includes('migrate.sh'));
});
