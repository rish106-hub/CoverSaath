// Tests for the one-command deploy, rollback and flag scripts (ops/aws/deploy*.sh, host-deploy.sh, rollback.sh, flag.sh).
// They exist so the failure paths (keeping the last good image, never printing a secret) are proven without a real host.
// docker, ssh, id, flock and systemctl are stubbed on PATH, and every secret here is synthetic.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync,
  symlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';

const run = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, '..');
const OPS = path.join(ROOT, 'ops', 'aws');
const RUNBOOK = path.join(ROOT, 'docs', 'reference', 'runbooks', 'aws-ec2.md');

const OLD_SHA = 'a'.repeat(40);
const NEW_SHA = 'b'.repeat(40);
const SECRET_VALUES = ['synthetic-db-pass', 'synthetic-api-key', 'synthetic-pasted-secret'];
const SECRETS_CONTENT =
  'DATABASE_URL=postgresql://u:synthetic-db-pass@127.0.0.1:5432/x\nFOO_ENABLED=false\nPROVIDER_KEY=synthetic-api-key\n';
const PHASES = ['build', 'install', 'migrate', 'switch', 'start', 'smoke', 'prune'];

const DOCKER_STUB = `#!/bin/bash
printf 'docker %s\\n' "$*" >> "$STUB_LOG"
if [ -n "\${STUB_FAIL_ON:-}" ]; then case "$*" in *"$STUB_FAIL_ON"*) exit 1 ;; esac; fi
tags="$STUB_STATE/tags"
labels="$STUB_STATE/labels"
# The API and scanner images keep separate tags; a reference without a tag means latest, as in docker.
dir_of() { case "$1" in coversaath-clamd|coversaath-clamd:*) echo "$STUB_STATE/scanner-tags" ;; *) echo "$tags" ;; esac; }
file_of() { case "$1" in *:*) echo "$(dir_of "$1")/\${1#*:}" ;; *) echo "$(dir_of "$1")/latest" ;; esac; }
for ref in "$@"; do :; done
case "$1" in
  build)
    count="$(ls "$labels" | wc -l | tr -d ' ')"
    case "$*" in *"--target scanner"*) printf 'scanner%s' "$count" > "$(file_of "$5")"; exit 0 ;; esac
    id="img$count"
    sha=""
    for a in "$@"; do case "$a" in org.opencontainers.image.revision=*) sha="\${a#*=}" ;; esac; done
    printf '%s' "$sha" > "$labels/$id"
    printf '%s' "$id" > "$tags/next" ;;
  tag) cp "$(file_of "$2")" "$(file_of "$3")" ;;
  rmi) rm "$(file_of "$2")" ;;
  inspect) [ ! -f "$STUB_STATE/running" ] || { cat "$labels/$(cat "$STUB_STATE/running")"; echo; } ;;
  image)
    if [ "$2" = ls ]; then ls "$(dir_of "$ref")"; exit 0; fi
    [ -f "$(file_of "$ref")" ] || exit 1
    if [ "$3" = -f ]; then cat "$labels/$(cat "$(file_of "$ref")")"; echo; fi ;;
esac
`;

const SSH_STUB = `#!/bin/bash
printf 'ssh %s\\n' "$*" >> "$STUB_LOG"
case "$*" in
  *"-O exit"*) exit 0 ;;
  *host-deploy.sh*) exit "\${STUB_SSH_EXIT:-0}" ;;
  *)
    cat > "$STUB_LOG.archive"
    [ -z "\${STUB_UPLOAD_ERR:-}" ] || echo "$STUB_UPLOAD_ERR" >&2
    exit "\${STUB_UPLOAD_EXIT:-0}" ;;
esac
`;

// The synthetic CI answer for whatever commit the question names, written to $out. Shared by the curl and gh stubs.
const CI_ANSWER = `answer_ci() {
# The job list is asked by run id, so the commit of the runs question is kept for it.
case "$url" in
  */jobs*)
    sha="$(cat "$STUB_LOG.sha")"
    jobs='{"name":"verify","head_sha":"'$sha'","conclusion":"success"}'
    [ -n "\${STUB_NO_SHARDS:-}" ] || jobs="$jobs"',{"name":"tests (1/1)","head_sha":"'$sha'","conclusion":"success"}'
    count=2; [ -z "\${STUB_NO_SHARDS:-}" ] || count=1
    printf '{"total_count":%s,"jobs":[%s]}' "$count" "$jobs" > "$out"
    return 0 ;;
esac
sha="\${url#*head_sha=}"; sha="\${sha%%&*}"
printf '%s' "$sha" > "$STUB_LOG.sha"
repo='{"full_name":"rish106-hub/CoverSaath"}'
run='{"id":1,"head_sha":"'$sha'","event":"push","head_branch":"main","path":".github/workflows/ci.yml","repository":'$repo',"head_repository":'$repo
case "\${STUB_CI:-green}" in
  green) runs="$run"',"status":"completed","conclusion":"success"}' ;;
  red) runs="$run"',"status":"completed","conclusion":"failure"}' ;;
  cancelled) runs="$run"',"status":"completed","conclusion":"cancelled"}' ;;
  pending) runs="$run"',"status":"in_progress","conclusion":null}' ;;
  none) runs="" ;;
esac
printf '{"workflow_runs":[%s]}' "$runs" > "$out"
}
`;

// Answers the CI question over curl. Logged apart from calls.log, so ssh order rows stay exact.
const CURL_STUB = `#!/bin/bash
url="" out=""
while [ "$#" -gt 0 ]; do
  case "$1" in -o) out="$2"; shift ;; https://*) url="$1" ;; esac
  shift
done
printf '%s\\n' "$url" >> "$STUB_LOG.curl"
[ -z "\${STUB_CURL_EXIT:-}" ] || exit "$STUB_CURL_EXIT"
${CI_ANSWER}answer_ci
case "$url" in */jobs*) printf '200' ;; *) printf '%s' "\${STUB_CI_STATUS:-200}" ;; esac
`;

// Not signed in unless STUB_GH is set, so the rows about curl stay true on a machine with a real gh.
const GH_STUB = `#!/bin/bash
printf '%s\\n' "$*" >> "$STUB_LOG.gh"
[ -n "\${STUB_GH:-}" ] || exit 4
[ "$STUB_GH" != hang ] || exec sleep 60
for url in "$@"; do :; done
out=/dev/stdout
${CI_ANSWER}answer_ci
`;

// Stands in for systemd: logs its arguments and runs the command with the given settings, output appended to the log.
const SYSTEMD_RUN_STUB = `#!/bin/bash
printf '%s\\n' "$*" >> "$STUB_LOG.systemd"
log="" settings=()
while [ "$#" -gt 0 ]; do
  case "$1" in
    --property=StandardOutput=append:*) log="\${1#*append:}" ;;
    --setenv=*) settings+=("\${1#--setenv=}") ;;
    /bin/bash) shift; break ;;
  esac
  shift
done
env "\${settings[@]}" bash "$@" >> "$log" 2>&1
`;

function writeScript(file, body) {
  writeFileSync(file, body);
  chmodSync(file, 0o755);
}

function logStub(name, exitVariable) {
  return `#!/bin/bash\nprintf '${name} %s\\n' "\${IMAGE:-}" >> "$STUB_LOG"\nexit "\${${exitVariable}:-0}"\n`;
}

// The container runs whatever `latest` is, also when the start then fails: the real script leaves it up on a time-out.
const START_STUB = `#!/bin/bash
printf 'start.sh %s\\n' "\${IMAGE:-}" >> "$STUB_LOG"
cp "$STUB_STATE/tags/latest" "$STUB_STATE/running"
exit "\${STUB_START_EXIT:-0}"
`;

function makeStubs() {
  const dir = mkdtempSync(path.join(tmpdir(), 'ops-aws-fast-'));
  const bin = path.join(dir, 'bin');
  mkdirSync(bin);
  writeScript(path.join(bin, 'id'), '#!/bin/bash\necho 0\n');
  writeScript(path.join(bin, 'docker'), DOCKER_STUB);
  writeScript(path.join(bin, 'ssh'), SSH_STUB);
  writeScript(path.join(bin, 'curl'), CURL_STUB);
  writeScript(path.join(bin, 'gh'), GH_STUB);
  writeScript(path.join(bin, 'systemd-run'), SYSTEMD_RUN_STUB);
  writeScript(path.join(bin, 'flock'), '#!/bin/bash\nexit "${STUB_FLOCK_EXIT:-0}"\n');
  writeScript(
    path.join(bin, 'systemctl'),
    '#!/bin/bash\nprintf \'systemctl %s\\n\' "$*" >> "$STUB_LOG"\nif [ -n "${STUB_FAIL_ON:-}" ]; then case "$*" in *"$STUB_FAIL_ON"*) exit 1 ;; esac; fi\n'
  );
  const log = path.join(dir, 'calls.log');
  writeFileSync(log, '');
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, STUB_LOG: log };
  delete env.DRY_RUN;
  delete env.DEPLOY_HOST;
  delete env.DEPLOY_LOCK_HELD;
  delete env.DEPLOY_LOG;
  delete env.DETACHED;
  delete env.DEPLOY_WITHOUT_GREEN_CI;
  delete env.FAILED_FILE;
  return { dir, env, log };
}

async function exec(command, args, options) {
  try {
    const { stdout, stderr } = await run(command, args, options);
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

const calls = (box) => readFileSync(box.log, 'utf8').split('\n').filter(Boolean);
const clearCalls = (box) => writeFileSync(box.log, '');
const cleanup = (box) => rmSync(box.dir, { recursive: true, force: true });

// --- host side -------------------------------------------------------------------------------------------------------

function hostArrays() {
  const out = execFileSync(
    'bash',
    ['-c', '. "$1"; printf "%s\\n" "${HOST_SCRIPTS[@]}"; echo ---; printf "%s\\n" "${HOST_FILES[@]}"', '_', path.join(OPS, 'deploy-lib.sh')],
    { encoding: 'utf8' }
  );
  const [scripts, files] = out.split('---\n').map((block) => block.split('\n').filter(Boolean));
  return { scripts, files };
}

function makeHost({ oldLabel = OLD_SHA } = {}) {
  const box = makeStubs();
  box.app = path.join(box.dir, 'app');
  box.state = path.join(box.dir, 'docker-state');
  for (const dir of [box.app, path.join(box.app, 'src'), path.join(box.dir, 'units'), path.join(box.state, 'tags'), path.join(box.state, 'scanner-tags'), path.join(box.state, 'labels')]) {
    mkdirSync(dir, { recursive: true });
  }
  writeFileSync(path.join(box.app, 'src', 'old-only.txt'), 'deleted in git\n');
  writeFileSync(path.join(box.state, 'labels', 'old'), oldLabel);
  setTag(box, 'latest', 'old');
  setScannerTag(box, 'latest', 'scanner-old');
  writeFileSync(path.join(box.state, 'running'), 'old');
  if (oldLabel) writeFileSync(path.join(box.app, 'DEPLOYED_SHA'), `${oldLabel}\n`);
  Object.assign(box.env, {
    APP_DIR: box.app,
    UNIT_DIR: path.join(box.dir, 'units'),
    LOCK_FILE: path.join(box.dir, 'deploy.lock'),
    // Rows about the deploy itself run as if already inside the unit; the detach rows clear this.
    DETACHED: '1',
    STUB_STATE: box.state,
  });
  return box;
}

const setTag = (box, tag, id) => writeFileSync(path.join(box.state, 'tags', tag), id);
const tagNames = (box) => readdirSync(path.join(box.state, 'tags')).sort();
const imageOf = (box, tag) => readFileSync(path.join(box.state, 'tags', tag), 'utf8');
const rollbackTags = (box) => tagNames(box).filter((tag) => tag.startsWith('pre-'));
const setScannerTag = (box, tag, id) => writeFileSync(path.join(box.state, 'scanner-tags', tag), id);
const scannerTagNames = (box) => readdirSync(path.join(box.state, 'scanner-tags')).sort();
const scannerImageOf = (box, tag) => readFileSync(path.join(box.state, 'scanner-tags', tag), 'utf8');
const marker = (box) => path.join(box.app, 'deploy-unverified');
const deployedShaFile = (box) => path.join(box.app, 'DEPLOYED_SHA');

function makeIncoming(box, name = 'src.in-test', commits = null) {
  const incoming = path.join(box.app, name);
  const ops = path.join(incoming, 'ops', 'aws');
  mkdirSync(ops, { recursive: true });
  writeFileSync(path.join(incoming, 'Dockerfile'), 'FROM scratch\n');
  if (commits) writeFileSync(path.join(incoming, 'RELEASE_COMMITS'), commits.map(([sha, subject]) => `${sha}\t${subject}\n`).join(''));
  const { scripts, files } = hostArrays();
  for (const file of [...files, 'coversaath.service']) writeFileSync(path.join(ops, file), `${file}\n`);
  for (const script of scripts) writeScript(path.join(ops, script), '#!/bin/bash\n');
  for (const script of ['deploy-lib.sh', 'host-deploy.sh', 'rollback.sh', 'flag.sh']) {
    copyFileSync(path.join(OPS, script), path.join(ops, script));
  }
  writeScript(path.join(ops, 'start.sh'), START_STUB);
  writeScript(path.join(ops, 'smoke.sh'), logStub('smoke.sh', 'STUB_SMOKE_EXIT'));
  writeScript(path.join(ops, 'migrate.sh'), logStub('migrate.sh', 'STUB_MIGRATE_EXIT'));
  return incoming;
}

async function hostDeploy(box, { extraEnv = {}, sha = NEW_SHA, name, commits } = {}) {
  const incoming = makeIncoming(box, name, commits);
  const result = await exec('bash', [path.join(incoming, 'ops', 'aws', 'host-deploy.sh'), incoming, sha], {
    env: { ...box.env, ...extraEnv },
  });
  return { ...result, incoming };
}

const rollback = (box, args = [], extraEnv = {}) =>
  exec('bash', [path.join(OPS, 'rollback.sh'), ...args], { env: { ...box.env, ...extraEnv } });

test('H1 a good deploy switches the image, keeps one rollback tag and replaces the source', async () => {
  const box = makeHost();
  try {
    const result = await hostDeploy(box);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`Deployed ${NEW_SHA.slice(0, 7)}\\.`));
    const order = calls(box).map((line) => line.split(' ').slice(0, 2).join(' '));
    const expected = ['docker build', 'systemctl daemon-reload', 'systemctl enable', 'migrate.sh coversaath-api:next', 'docker tag', 'start.sh ', 'smoke.sh ', 'docker rmi'];
    let from = 0;
    for (const step of expected) {
      const at = order.indexOf(step, from);
      assert.notEqual(at, -1, `${step} missing or out of order in ${order.join(' | ')}`);
      from = at + 1;
    }
    const builds = calls(box).filter((line) => line.startsWith('docker build'));
    assert.equal(builds.length, 2);
    assert.match(builds[0], /^docker build --target scanner -t coversaath-clamd:next /);
    assert.match(builds[1], /^docker build -t coversaath-api:next /);
    assert.notEqual(imageOf(box, 'latest'), 'old');
    assert.equal(rollbackTags(box).length, 1);
    assert.equal(imageOf(box, rollbackTags(box)[0]), 'old');
    assert.ok(!tagNames(box).includes('next'));
    assert.equal(existsSync(marker(box)), false);
    assert.equal(readFileSync(deployedShaFile(box), 'utf8'), `${NEW_SHA}\n`);
    assert.equal(existsSync(result.incoming), false);
    assert.ok(existsSync(path.join(box.app, 'src', 'Dockerfile')));
    assert.equal(existsSync(path.join(box.app, 'src', 'old-only.txt')), false);
    for (const phase of PHASES) assert.match(result.stdout, new RegExp(`^${phase}\\s+\\d+\\s+ok$`, 'm'));
    assert.match(result.stdout, /^total\s+\d+/m);
  } finally {
    cleanup(box);
  }
});

test('H2 a failed build or install leaves production on the old image', async () => {
  for (const [failOn, phase] of [['build', 'build'], ['daemon-reload', 'install']]) {
    const box = makeHost();
    try {
      const result = await hostDeploy(box, { extraEnv: { STUB_FAIL_ON: failOn } });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /Production still runs the old image\./);
      assert.match(result.stdout, new RegExp(`^${phase}\\s+\\d+\\s+FAILED$`, 'm'));
      assert.equal(imageOf(box, 'latest'), 'old');
      assert.deepEqual(rollbackTags(box), []);
      assert.equal(existsSync(result.incoming), false);
      assert.ok(!calls(box).some((line) => line.startsWith('start.sh')));
    } finally {
      cleanup(box);
    }
  }
});

test('H3 a failed migration never switches or restarts', async () => {
  const box = makeHost();
  try {
    const result = await hostDeploy(box, { extraEnv: { STUB_MIGRATE_EXIT: '1' } });
    assert.equal(result.code, 1);
    assert.equal(imageOf(box, 'latest'), 'old');
    assert.ok(!calls(box).some((line) => line.startsWith('start.sh')));
  } finally {
    cleanup(box);
  }
});

test('H4 a failed smoke test exits 3, keeps the marker and prunes nothing', async () => {
  const box = makeHost();
  try {
    setTag(box, 'pre-older', 'old');
    const result = await hostDeploy(box, { extraEnv: { STUB_SMOKE_EXIT: '1' } });
    assert.equal(result.code, 3);
    assert.ok(result.stderr.includes(`Roll back: sudo ${box.app}/rollback.sh`), result.stderr);
    assert.ok(existsSync(marker(box)));
    assert.ok(rollbackTags(box).includes('pre-older'));
    assert.equal(rollbackTags(box).length, 2);
  } finally {
    cleanup(box);
  }
});

test('H5 a good deploy after a bad one keeps the last good image for rollback', async () => {
  const box = makeHost();
  try {
    await hostDeploy(box, { extraEnv: { STUB_SMOKE_EXIT: '1' }, name: 'src.in-bad' });
    const kept = readFileSync(marker(box), 'utf8').trim();
    const result = await hostDeploy(box, { name: 'src.in-good' });
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.stdout.includes(`The last deploy never passed its smoke test; keeping rollback image ${kept}.`));
    assert.deepEqual(rollbackTags(box), [kept]);
    assert.equal(imageOf(box, kept), 'old');
  } finally {
    cleanup(box);
  }
});

test('H6 a held lock exits 75 before anything runs', async () => {
  const box = makeHost();
  try {
    const result = await hostDeploy(box, { extraEnv: { STUB_FLOCK_EXIT: '1' } });
    assert.equal(result.code, 75);
    assert.match(result.stderr, /Another deploy, rollback or flag change is running on this host\./);
    assert.deepEqual(calls(box), []);
  } finally {
    cleanup(box);
  }
});

test('H7 a bad sha or source path exits 2', async () => {
  const box = makeHost();
  try {
    assert.equal((await hostDeploy(box, { sha: 'abc123' })).code, 2);
    assert.equal((await hostDeploy(box, { name: 'elsewhere' })).code, 2);
    assert.equal((await hostDeploy(box, { name: 'src.in-1/nested' })).code, 2);
    assert.ok(existsSync(path.join(box.app, 'elsewhere')), 'an unvalidated path must never be removed');
    assert.deepEqual(calls(box), []);
  } finally {
    cleanup(box);
  }
});

test('H8 prune with an empty marker deletes nothing and fails', async () => {
  const box = makeHost();
  try {
    setTag(box, 'pre-older', 'old');
    writeFileSync(marker(box), '');
    const result = await exec('bash', ['-c', 'set -euo pipefail; . "$1"; do_prune', '_', path.join(OPS, 'deploy-lib.sh')], { env: box.env });
    assert.equal(result.code, 1);
    assert.notEqual(result.stderr, '');
    assert.deepEqual(tagNames(box), ['latest', 'pre-older']);
  } finally {
    cleanup(box);
  }
});

test('S1 the scanner image is built as :next and switched with a rollback tag, like the API image', async () => {
  const box = makeHost();
  try {
    const result = await hostDeploy(box);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(calls(box).some((line) => line.startsWith('docker build --target scanner -t coversaath-clamd:next ')));
    const [rollbackTag] = rollbackTags(box);
    assert.deepEqual(scannerTagNames(box), ['latest', rollbackTag]);
    assert.equal(scannerImageOf(box, rollbackTag), 'scanner-old');
    assert.equal(scannerImageOf(box, 'latest'), 'scanner1');
  } finally {
    cleanup(box);
  }
});

test('S2 a failed build or migration leaves the scanner image on latest untouched', async () => {
  for (const extraEnv of [{ STUB_FAIL_ON: 'build -t coversaath-api' }, { STUB_MIGRATE_EXIT: '1' }]) {
    const box = makeHost();
    try {
      const result = await hostDeploy(box, { extraEnv });
      assert.notEqual(result.code, 0);
      assert.equal(scannerImageOf(box, 'latest'), 'scanner-old', JSON.stringify(extraEnv));
    } finally {
      cleanup(box);
    }
  }
});

test('S3 a deploy after a bad one keeps the good scanner image for rollback', async () => {
  const box = makeHost();
  try {
    assert.equal((await hostDeploy(box, { extraEnv: { STUB_SMOKE_EXIT: '1' }, name: 'src.in-bad' })).code, 3);
    const kept = readFileSync(marker(box), 'utf8').trim();
    assert.equal(scannerImageOf(box, kept), 'scanner-old');
    clearCalls(box);
    const result = await hostDeploy(box, { extraEnv: { STUB_SMOKE_EXIT: '1' }, name: 'src.in-again' });
    assert.equal(result.code, 3, result.stderr);
    assert.ok(!calls(box).some((line) => line.startsWith('docker tag coversaath-clamd:latest ')));
    assert.equal(scannerImageOf(box, kept), 'scanner-old');
    assert.equal(scannerImageOf(box, 'latest'), 'scanner2');
  } finally {
    cleanup(box);
  }
});

test('S4 prune removes old scanner tags, and a refused removal does not fail the deploy', async () => {
  for (const refused of [false, true]) {
    const box = makeHost();
    try {
      setScannerTag(box, 'pre-older', 'scanner-older');
      const result = await hostDeploy(box, { extraEnv: refused ? { STUB_FAIL_ON: 'rmi coversaath-clamd:pre-older' } : {} });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(scannerTagNames(box).includes('pre-older'), refused);
      assert.ok(!scannerTagNames(box).includes('next'));
      if (refused) assert.match(result.stderr, /Could not remove coversaath-clamd:pre-older; left in place\./);
    } finally {
      cleanup(box);
    }
  }
});

test('S5 rollback restores the scanner image with the API, and skips it when there is none', async () => {
  for (const hasScannerTag of [true, false]) {
    const box = makeHost();
    try {
      writeFileSync(path.join(box.state, 'labels', 'bad'), NEW_SHA);
      setTag(box, 'latest', 'bad');
      setTag(box, 'pre-only', 'old');
      setScannerTag(box, 'latest', 'scanner-bad');
      if (hasScannerTag) setScannerTag(box, 'pre-only', 'scanner-old');
      writeScript(path.join(box.app, 'start.sh'), START_STUB);
      writeScript(path.join(box.app, 'smoke.sh'), logStub('smoke.sh', 'STUB_SMOKE_EXIT'));
      const result = await rollback(box);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(scannerImageOf(box, 'latest'), hasScannerTag ? 'scanner-old' : 'scanner-bad');
      const tagCalls = calls(box).filter((line) => line.startsWith('docker tag '));
      assert.deepEqual(tagCalls, [
        ...(hasScannerTag ? ['docker tag coversaath-clamd:pre-only coversaath-clamd:latest'] : []),
        'docker tag coversaath-api:pre-only coversaath-api:latest',
      ]);
    } finally {
      cleanup(box);
    }
  }
});

test('R1 rollback after a bad deploy restores the marked image and its recorded version', async () => {
  for (const oldLabel of [OLD_SHA, '']) {
    const box = makeHost({ oldLabel });
    try {
      await hostDeploy(box, { extraEnv: { STUB_SMOKE_EXIT: '1' } });
      const kept = readFileSync(marker(box), 'utf8').trim();
      setTag(box, 'pre-older', 'old');
      const result = await rollback(box);
      assert.equal(result.code, 0, result.stderr);
      assert.ok(result.stdout.includes(`Rolled back to coversaath-api:${kept}.`));
      assert.match(result.stdout, /^rollback\s+\d+\s+ok$/m);
      assert.equal(imageOf(box, 'latest'), 'old');
      assert.ok(rollbackTags(box).includes(kept));
      assert.equal(existsSync(marker(box)), false);
      if (oldLabel) assert.equal(readFileSync(deployedShaFile(box), 'utf8'), `${oldLabel}\n`);
      else assert.equal(existsSync(deployedShaFile(box)), false);
    } finally {
      cleanup(box);
    }
  }
});

test('R2 with no marker the only rollback tag is used', async () => {
  const box = makeHost();
  try {
    writeFileSync(path.join(box.state, 'labels', 'bad'), NEW_SHA);
    setTag(box, 'latest', 'bad');
    setTag(box, 'pre-only', 'old');
    writeScript(path.join(box.app, 'start.sh'), START_STUB);
    writeScript(path.join(box.app, 'smoke.sh'), logStub('smoke.sh', 'STUB_SMOKE_EXIT'));
    const result = await rollback(box);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(imageOf(box, 'latest'), 'old');
  } finally {
    cleanup(box);
  }
});

test('R3 several tags and no argument changes nothing', async () => {
  const box = makeHost();
  try {
    setTag(box, 'pre-one', 'old');
    setTag(box, 'pre-two', 'old');
    const result = await rollback(box);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /pre-one/);
    assert.match(result.stderr, /pre-two/);
    assert.ok(!calls(box).some((line) => line.startsWith('docker tag')));
  } finally {
    cleanup(box);
  }
});

test('R4 a bad argument exits 2', async () => {
  const box = makeHost();
  try {
    for (const args of [['latest'], ['pre-a b'], ['pre-a', 'pre-b']]) {
      assert.equal((await rollback(box, args)).code, 2);
    }
    assert.deepEqual(calls(box), []);
  } finally {
    cleanup(box);
  }
});

test('R5 a rollback dry run changes nothing', async () => {
  const box = makeHost();
  try {
    setTag(box, 'pre-only', 'old');
    writeFileSync(marker(box), 'pre-only\n');
    const result = await rollback(box, [], { DRY_RUN: '1' });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^\+ docker tag coversaath-api:pre-only coversaath-api:latest$/m);
    assert.ok(calls(box).every((line) => line.startsWith('docker image ')));
    assert.ok(existsSync(marker(box)));
    assert.equal(readFileSync(deployedShaFile(box), 'utf8'), `${OLD_SHA}\n`);
  } finally {
    cleanup(box);
  }
});

test('R6 a rollback that fails its smoke test exits 1 and keeps the marker', async () => {
  const box = makeHost();
  try {
    await hostDeploy(box, { extraEnv: { STUB_SMOKE_EXIT: '1' } });
    const result = await rollback(box, [], { STUB_SMOKE_EXIT: '1' });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Rollback failed\. Check: sudo docker logs --tail 50 coversaath-api/);
    assert.ok(existsSync(marker(box)));
  } finally {
    cleanup(box);
  }
});

// --- feature flags ---------------------------------------------------------------------------------------------------

function makeFlagHost(content = SECRETS_CONTENT) {
  const box = makeHost();
  box.secrets = path.join(box.dir, 'secrets.env');
  writeFileSync(box.secrets, content, { mode: 0o600 });
  box.env.SECRETS = box.secrets;
  mkdirSync(path.join(box.app, 'src', 'src'));
  writeFileSync(path.join(box.app, 'src', 'src', 'config.js'), 'env.FOO_ENABLED; env.NEW_THING_ENABLED;\n');
  writeScript(path.join(box.app, 'start.sh'), START_STUB);
  writeScript(path.join(box.app, 'smoke.sh'), logStub('smoke.sh', 'STUB_SMOKE_EXIT'));
  return box;
}

async function flag(box, args, extraEnv = {}) {
  const result = await exec('bash', [path.join(OPS, 'flag.sh'), ...args], { env: { ...box.env, ...extraEnv } });
  for (const secret of SECRET_VALUES) {
    assert.ok(!`${result.stdout}${result.stderr}`.includes(secret), 'output holds a secret value');
  }
  return result;
}

const backups = (box) => readdirSync(box.dir).filter((name) => name.startsWith('secrets.env.'));

test('G1 an existing flag is replaced in place with a private file and a backup', async () => {
  const box = makeFlagHost();
  try {
    const result = await flag(box, ['FOO_ENABLED=true']);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Set FOO_ENABLED=true\./);
    assert.equal(readFileSync(box.secrets, 'utf8'), SECRETS_CONTENT.replace('FOO_ENABLED=false', 'FOO_ENABLED=true'));
    assert.equal(statSync(box.secrets).mode & 0o777, 0o600);
    assert.equal(backups(box).length, 1);
    assert.match(backups(box)[0], /^secrets\.env\.bak-\d{8}T\d{6}Z-flag$/);
    assert.equal(readFileSync(path.join(box.dir, backups(box)[0]), 'utf8'), SECRETS_CONTENT);
    assert.deepEqual(calls(box).map((line) => line.trim()), ['start.sh', 'smoke.sh']);
  } finally {
    cleanup(box);
  }
});

test('G2 an absent flag is appended on its own line, also without a final newline', async () => {
  for (const content of [SECRETS_CONTENT, SECRETS_CONTENT.slice(0, -1)]) {
    const box = makeFlagHost(content);
    try {
      const result = await flag(box, ['NEW_THING_ENABLED=false']);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(readFileSync(box.secrets, 'utf8'), `${SECRETS_CONTENT}NEW_THING_ENABLED=false\n`);
    } finally {
      cleanup(box);
    }
  }
});

test('G3 anything but NAME_ENABLED=true|false is refused without echoing it', async () => {
  const refused = [
    ['FOO=true'], ['foo_ENABLED=true'], ['X_ENABLED=1'], ['X_ENABLED='], ['X_ENABLED'], ['X_ENABLED=true\nY=1'],
    ['FOO_ENABLED=true', 'BAR_ENABLED=true'], ['synthetic-pasted-secret'],
  ];
  const box = makeFlagHost();
  try {
    for (const args of refused) {
      const result = await flag(box, args);
      assert.equal(result.code, 2, JSON.stringify(args));
      assert.ok(!`${result.stdout}${result.stderr}`.includes(args[0]), 'argument echoed');
    }
    assert.equal(readFileSync(box.secrets, 'utf8'), SECRETS_CONTENT);
    assert.deepEqual(backups(box), []);
  } finally {
    cleanup(box);
  }
});

test('G4 a flag the deployed code does not use changes nothing', async () => {
  const box = makeFlagHost();
  try {
    const result = await flag(box, ['TYPO_ENABLED=true']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Unknown flag: TYPO_ENABLED is not used by the deployed code\. Nothing changed\./);
    assert.equal(readFileSync(box.secrets, 'utf8'), SECRETS_CONTENT);
    assert.deepEqual(calls(box), []);
  } finally {
    cleanup(box);
  }
});

test('G5 a duplicated flag line changes nothing', async () => {
  const content = `${SECRETS_CONTENT}FOO_ENABLED=true\n`;
  const box = makeFlagHost(content);
  try {
    const result = await flag(box, ['FOO_ENABLED=true']);
    assert.equal(result.code, 1);
    assert.match(result.stderr, /FOO_ENABLED is set more than once in the secrets file\. Nothing changed\./);
    assert.equal(readFileSync(box.secrets, 'utf8'), content);
  } finally {
    cleanup(box);
  }
});

test('G6 no success, failure or dry run output holds a secret value', async () => {
  // flag() asserts on every call; this row drives the paths that have the secrets file open.
  for (const extraEnv of [{}, { STUB_START_EXIT: '1' }, { STUB_SMOKE_EXIT: '1' }, { DRY_RUN: '1' }, { STUB_FLOCK_EXIT: '1' }]) {
    const box = makeFlagHost();
    try {
      await flag(box, ['FOO_ENABLED=true'], extraEnv);
    } finally {
      cleanup(box);
    }
  }
});

test('G7 a flag dry run writes nothing', async () => {
  const box = makeFlagHost();
  try {
    const before = readdirSync(box.dir).sort();
    const result = await flag(box, ['FOO_ENABLED=true'], { DRY_RUN: '1' });
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.stdout.includes(`+ set FOO_ENABLED=true in ${box.secrets}`));
    assert.match(result.stdout, /^\+ .*start\.sh$/m);
    assert.match(result.stdout, /^\+ .*smoke\.sh$/m);
    assert.deepEqual(readdirSync(box.dir).sort(), before);
    assert.equal(readFileSync(box.secrets, 'utf8'), SECRETS_CONTENT);
    assert.deepEqual(calls(box), []);
  } finally {
    cleanup(box);
  }
});

test('G8 a failed restart prints how to restore the secrets file', async () => {
  const box = makeFlagHost();
  try {
    const result = await flag(box, ['FOO_ENABLED=true'], { STUB_START_EXIT: '1' });
    assert.equal(result.code, 1);
    const backup = path.join(box.dir, backups(box)[0]);
    assert.ok(result.stderr.includes(`The flag change failed. Restore: sudo cp -p ${backup} ${box.secrets} && sudo ${box.app}/start.sh`));
  } finally {
    cleanup(box);
  }
});

// --- what a rollback records -----------------------------------------------------------------------------------------

const failedShas = (box) => {
  const file = path.join(box.app, 'auto-deploy.failed');
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
};

test('R7 a rollback run again after a failed start does not record the good commit', async () => {
  const box = makeHost();
  try {
    assert.equal((await hostDeploy(box, { extraEnv: { STUB_SMOKE_EXIT: '1' } })).code, 3);
    assert.equal((await rollback(box, [], { STUB_START_EXIT: '1' })).code, 1);
    const again = await rollback(box);
    assert.equal(again.code, 0, again.stderr);
    assert.equal(failedShas(box), `${NEW_SHA}\n`);
  } finally {
    cleanup(box);
  }
});

test('R8 a rollback after a cut before the version file was written records the bad commit', async () => {
  const box = makeHost();
  try {
    assert.equal((await hostDeploy(box, { extraEnv: { STUB_SMOKE_EXIT: '1' } })).code, 3);
    // As left by a cut between tagging \`latest\` and writing the file.
    writeFileSync(deployedShaFile(box), `${OLD_SHA}\n`);
    const result = await rollback(box);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(failedShas(box), `${NEW_SHA}\n`);
  } finally {
    cleanup(box);
  }
});

// --- the live commit deployed again ----------------------------------------------------------------------------------

const SAME_COMMIT_LINE = 'Same commit redeployed; rollback target unchanged';

test('U1 the live commit deployed again keeps the older rollback images, and rollback still goes back to them', async () => {
  const box = makeHost();
  try {
    const first = await hostDeploy(box, { name: 'src.in-one' });
    assert.equal(first.code, 0, first.stderr);
    assert.ok(!first.stdout.includes(SAME_COMMIT_LINE));
    const [kept] = rollbackTags(box);
    clearCalls(box);
    const again = await hostDeploy(box, { name: 'src.in-two' });
    assert.equal(again.code, 0, again.stderr);
    assert.ok(again.stdout.split('\n').includes(SAME_COMMIT_LINE), again.stdout);
    assert.ok(!calls(box).some((line) => /^docker (tag|rmi) .*pre-/.test(line)));
    assert.deepEqual(rollbackTags(box), [kept]);
    assert.equal(imageOf(box, kept), 'old');
    assert.deepEqual(scannerTagNames(box), ['latest', kept].sort());
    assert.equal(scannerImageOf(box, kept), 'scanner-old');
    assert.equal(existsSync(marker(box)), false);
    assert.equal(readFileSync(deployedShaFile(box), 'utf8'), `${NEW_SHA}\n`);
    const back = await rollback(box);
    assert.equal(back.code, 0, back.stderr);
    assert.equal(imageOf(box, 'latest'), 'old');
  } finally {
    cleanup(box);
  }
});

test('U2 a new commit after the same commit twice moves the rollback image forward', async () => {
  const box = makeHost();
  try {
    await hostDeploy(box, { name: 'src.in-one' });
    await hostDeploy(box, { name: 'src.in-two' });
    const live = imageOf(box, 'latest');
    const next = await hostDeploy(box, { name: 'src.in-three', sha: 'c'.repeat(40) });
    assert.equal(next.code, 0, next.stderr);
    assert.ok(!next.stdout.includes(SAME_COMMIT_LINE));
    assert.equal(rollbackTags(box).length, 1);
    assert.equal(imageOf(box, rollbackTags(box)[0]), live);
  } finally {
    cleanup(box);
  }
});

test('U3 a failed smoke test on the same commit still leaves a marker that rolls back to the older image', async () => {
  const box = makeHost();
  try {
    await hostDeploy(box, { name: 'src.in-one' });
    const [kept] = rollbackTags(box);
    const again = await hostDeploy(box, { name: 'src.in-two', extraEnv: { STUB_SMOKE_EXIT: '1' } });
    assert.equal(again.code, 3);
    assert.equal(readFileSync(marker(box), 'utf8'), `${kept}\n`);
    const back = await rollback(box);
    assert.equal(back.code, 0, back.stderr);
    assert.equal(imageOf(box, 'latest'), 'old');
  } finally {
    cleanup(box);
  }
});

test('U4 the same commit with several rollback images removes none', async () => {
  const box = makeHost();
  try {
    for (const tag of ['pre-a', 'pre-b']) setTag(box, tag, 'old');
    const result = await hostDeploy(box, { sha: OLD_SHA });
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.stdout.includes(SAME_COMMIT_LINE));
    assert.deepEqual(rollbackTags(box), ['pre-a', 'pre-b']);
    assert.equal(existsSync(marker(box)), false);
  } finally {
    cleanup(box);
  }
});

test('U8 the same commit with no rollback image keeps the proven image, so a bad rebuild can be undone', async () => {
  const box = makeHost();
  try {
    const result = await hostDeploy(box, { sha: OLD_SHA, extraEnv: { STUB_SMOKE_EXIT: '1' } });
    assert.equal(result.code, 3);
    assert.ok(!result.stdout.includes(SAME_COMMIT_LINE));
    assert.notEqual(imageOf(box, 'latest'), 'old');
    const back = await rollback(box);
    assert.equal(back.code, 0, back.stderr);
    assert.equal(imageOf(box, 'latest'), 'old');
  } finally {
    cleanup(box);
  }
});

test('U9 a deploy of the live commit stops before the build when docker cannot list the rollback images', async () => {
  const box = makeHost();
  try {
    setTag(box, 'pre-a', 'old');
    const result = await hostDeploy(box, { sha: OLD_SHA, extraEnv: { STUB_FAIL_ON: 'image ls' } });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Could not list the rollback images\./);
    assert.ok(!calls(box).some((line) => /^docker (build|tag|rmi)/.test(line)));
  } finally {
    cleanup(box);
  }
});

test('U5 a version file that disagrees with the live image is not trusted', async () => {
  const box = makeHost();
  try {
    writeFileSync(deployedShaFile(box), `${NEW_SHA}\n`);
    const result = await hostDeploy(box);
    assert.equal(result.code, 0, result.stderr);
    assert.ok(!result.stdout.includes(SAME_COMMIT_LINE));
    assert.equal(imageOf(box, rollbackTags(box)[0]), 'old');
  } finally {
    cleanup(box);
  }
});

// Smoke tests fail as often as `smokeFailures` says, then pass.
function installRunScripts(box, smokeFailures = 0) {
  writeScript(path.join(box.app, 'start.sh'), START_STUB);
  writeFileSync(path.join(box.state, 'smoke-failures'), 'x'.repeat(smokeFailures));
  writeScript(path.join(box.app, 'smoke.sh'), `#!/bin/bash
printf 'smoke.sh\\n' >> "$STUB_LOG"
left="$(cat "$STUB_STATE/smoke-failures")"
[ -n "$left" ] || exit 0
printf '%s' "\${left#x}" > "$STUB_STATE/smoke-failures"
exit 1
`);
}

test('U6 a rollback to the commit that already runs is refused and changes nothing', async () => {
  for (const args of [[], ['pre-copy']]) {
    const box = makeHost();
    try {
      setTag(box, 'pre-copy', 'old');
      installRunScripts(box);
      const result = await rollback(box, args);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /Nothing to roll back to: coversaath-api:pre-copy is commit a{7}, which is already running and healthy\./);
      assert.ok(!result.stdout.includes('Rolled back'));
      assert.ok(!calls(box).some((line) => /^(docker tag|start\.sh)/.test(line)));
      assert.equal(failedShas(box), '');
    } finally {
      cleanup(box);
    }
  }
});

test('U7 a rollback without a marker that failed its start or smoke test can be run again', async () => {
  for (const failure of ['start', 'smoke']) {
    const box = makeHost();
    try {
      assert.equal((await hostDeploy(box)).code, 0);
      // The second smoke failure is the health check of the run after it.
      installRunScripts(box, failure === 'smoke' ? 2 : 1);
      const failed = await rollback(box, [], failure === 'start' ? { STUB_START_EXIT: '1' } : {});
      assert.equal(failed.code, 1);
      assert.equal(existsSync(marker(box)), false);
      const again = await rollback(box);
      assert.equal(again.code, 0, again.stderr);
      assert.equal(imageOf(box, 'latest'), 'old');
      // Now it runs well, so a further rollback has nowhere to go.
      const further = await rollback(box);
      assert.equal(further.code, 1);
      assert.match(further.stderr, /Nothing to roll back to/);
      assert.equal(failedShas(box), `${NEW_SHA}\n`);
    } finally {
      cleanup(box);
    }
  }
});

test('U10 a rollback to the same commit still runs after an unfinished deploy or when the API is down', async () => {
  for (const state of ['unfinished', 'down']) {
    const box = makeHost();
    try {
      setTag(box, 'pre-copy', 'old');
      installRunScripts(box);
      if (state === 'unfinished') writeFileSync(marker(box), 'pre-copy\n');
      else rmSync(path.join(box.state, 'running'));
      const result = await rollback(box);
      assert.equal(result.code, 0, `${state}: ${result.stderr}`);
      assert.ok(calls(box).some((line) => line.startsWith('start.sh')), state);
      assert.equal(existsSync(marker(box)), false);
    } finally {
      cleanup(box);
    }
  }
});

// --- surviving a lost connection -------------------------------------------------------------------------------------

const systemdCalls = (box) => (existsSync(`${box.log}.systemd`) ? readFileSync(`${box.log}.systemd`, 'utf8').split('\n').filter(Boolean) : []);
const logDir = (box) => path.join(box.app, 'deploy-logs');
const lastLog = (box) => path.join(box.app, 'last-deploy.log');
const ATTACHED = { DETACHED: '' };

test('D1 a deploy runs as a systemd unit, and its output and log reach the caller', async () => {
  const box = makeHost();
  try {
    const result = await hostDeploy(box, { extraEnv: ATTACHED });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^Deployed bbbbbbb\.$/m);
    const [unit, ...more] = systemdCalls(box);
    assert.deepEqual(more, []);
    assert.match(unit, /^--quiet --collect --wait --unit=coversaath-deploy-\d{14}-\d+ /);
    assert.match(unit, / --setenv=HOME=\/root --setenv=DETACHED=1 --setenv=DEPLOY_LOG=\S+\.log \/bin\/bash /);
    assert.ok(unit.endsWith(`/ops/aws/host-deploy.sh ${result.incoming} ${NEW_SHA}`), unit);
    // The lost-connection message of deploy.sh tells people to look for this as the last line.
    assert.equal(readFileSync(lastLog(box), 'utf8').trimEnd().split('\n').at(-1), 'Deployed bbbbbbb.');
    assert.equal(statSync(logDir(box)).mode & 0o777, 0o750);
    assert.equal(statSync(lastLog(box)).mode & 0o777, 0o640);
  } finally {
    cleanup(box);
  }
});

test('D2 the exit status of the unit reaches the caller', async () => {
  const box = makeHost();
  try {
    const failed = await hostDeploy(box, { extraEnv: { ...ATTACHED, STUB_SMOKE_EXIT: '1' } });
    assert.equal(failed.code, 3);
    assert.match(failed.stdout, /Roll back: sudo /);
    const rolled = await rollback(box, [], ATTACHED);
    assert.equal(rolled.code, 0, rolled.stderr);
    assert.match(rolled.stdout, /^Rolled back to coversaath-api:pre-/m);
    assert.match(systemdCalls(box).at(-1), /\/ops\/aws\/rollback\.sh$/);
  } finally {
    cleanup(box);
  }
});

test('D3 a refused second run passes 75 on and leaves the running log link', async () => {
  const box = makeHost();
  try {
    symlinkSync('the-running-one.log', lastLog(box));
    const result = await hostDeploy(box, { extraEnv: { ...ATTACHED, STUB_FLOCK_EXIT: '1' } });
    assert.equal(result.code, 75);
    assert.equal(readlinkSync(lastLog(box)), 'the-running-one.log');
  } finally {
    cleanup(box);
  }
});

test('D4 a dry run, a run inside the unit and the automatic deploy are not detached again', async () => {
  for (const extraEnv of [{ ...ATTACHED, DRY_RUN: '1' }, { DETACHED: '1' }, { ...ATTACHED, DEPLOY_LOCK_HELD: '1' }]) {
    const box = makeHost();
    try {
      assert.equal((await hostDeploy(box, { extraEnv })).code, 0);
      assert.deepEqual(systemdCalls(box), []);
    } finally {
      cleanup(box);
    }
  }
});

test('D5 only the newest ten logs are kept', async () => {
  const box = makeHost();
  try {
    mkdirSync(logDir(box));
    const old = Array.from({ length: 12 }, (_, index) => `202001${String(index + 1).padStart(2, '0')}000000-1.log`);
    for (const name of old) writeFileSync(path.join(logDir(box), name), 'old\n');
    assert.equal((await hostDeploy(box, { extraEnv: ATTACHED })).code, 0);
    const kept = readdirSync(logDir(box)).sort();
    assert.equal(kept.length, 10);
    assert.deepEqual(kept.slice(0, 9), old.slice(3));
  } finally {
    cleanup(box);
  }
});

test('D6 a lost connection tells the person where to see how the deploy ended', async () => {
  const box = makeRepo();
  try {
    const result = await box.deploy({ STUB_SSH_EXIT: '255' });
    assert.equal(result.code, 255);
    assert.ok(result.stderr.endsWith([
      'Lost the connection. If the deploy had started, it keeps running on the host.',
      'See how it ended: ssh coversaath-syd sudo tail -n 40 /opt/coversaath/last-deploy.log',
      `It worked when the last line is: Deployed ${box.git('rev-parse', 'HEAD').slice(0, 7)}.`,
      '',
    ].join('\n')), result.stderr);
  } finally {
    cleanup(box);
  }
});

// --- saying why and sending less --------------------------------------------------------------------------------------

const lastLine = (text) => text.trimEnd().split('\n').at(-1);
const shippedFiles = (box) => execFileSync('tar', ['-tzf', `${box.log}.archive`], { encoding: 'utf8' }).split('\n').filter(Boolean);

test('E1 a failed upload ends with its cause and the host script is never started', async () => {
  const lost = 'Production still runs the old image. Cause: the connection to coversaath-syd was lost while sending the source; run deploy.sh again.';
  const cases = [
    [{ STUB_UPLOAD_EXIT: '255' }, lost],
    [{ STUB_UPLOAD_EXIT: '1', STUB_UPLOAD_ERR: 'tar: Unexpected EOF' },
      'Production still runs the old image. Cause: the host could not unpack the source: tar: Unexpected EOF'],
    [{ STUB_UPLOAD_EXIT: '2' }, 'Production still runs the old image. Cause: the host could not unpack the source: exit status 2'],
  ];
  for (const [extraEnv, line] of cases) {
    const box = makeRepo();
    try {
      const result = await box.deploy(extraEnv);
      assert.equal(result.code, 1);
      assert.equal(lastLine(result.stderr), line);
      if (extraEnv.STUB_UPLOAD_ERR) assert.ok(result.stderr.includes(`${extraEnv.STUB_UPLOAD_ERR}\n`));
      assert.ok(!calls(box).some((call) => call.includes('host-deploy.sh')));
    } finally {
      cleanup(box);
    }
  }
});

test('E2 a failed git archive is named as the cause', async () => {
  const box = makeRepo();
  try {
    box.git('rm', '--quiet', '-r', 'docker');
    box.git('commit', '--quiet', '-m', 'synthetic removal');
    box.git('push', '--quiet', 'origin', 'main');
    const result = await box.deploy();
    assert.equal(result.code, 1);
    assert.match(lastLine(result.stderr), /^Production still runs the old image\. Cause: git archive failed: .*docker/);
    assert.ok(!calls(box).some((call) => call.includes('host-deploy.sh')));
  } finally {
    cleanup(box);
  }
});

test('E3 only what the host uses is sent, and a good run prints the time with the upload', async () => {
  const box = makeRepo();
  try {
    const result = await box.deploy();
    assert.equal(result.code, 0, result.stderr);
    assert.match(lastLine(result.stdout), /^Total with upload: \d+ s$/);
    const files = shippedFiles(box);
    for (const file of ['Dockerfile', '.dockerignore', 'package.json', 'package-lock.json', 'src/a.js', 'scripts/a.mjs',
      'docker/a.conf', 'ops/aws/host-deploy.sh', 'RELEASE_COMMITS']) assert.ok(files.includes(file), file);
    assert.deepEqual(files.filter((file) => /^(tests|docs)\//.test(file)), []);
  } finally {
    cleanup(box);
  }
});

test('E4 everything the image build and the host install read is in the upload', () => {
  const sent = readFileSync(path.join(OPS, 'deploy.sh'), 'utf8').match(/^deploy_paths=\((.*)\)$/m)[1].split(' ');
  const inside = (file) => sent.some((entry) => file === entry || file.startsWith(`${entry}/`));
  const copied = readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8').split('\n')
    .filter((line) => line.startsWith('COPY ') && !line.includes('--from='))
    .flatMap((line) => line.split(/\s+/).slice(1).filter((word) => !word.startsWith('--')).slice(0, -1))
    .map((source) => source.replace(/^\.\//, ''));
  assert.ok(copied.length >= 5, copied.join(' '));
  const { scripts, files } = hostArrays();
  for (const file of [...copied, ...[...scripts, ...files].map((name) => `ops/aws/${name}`)]) assert.ok(inside(file), file);
});

test('E5 a failed build ends with the phase that failed', async () => {
  const box = makeHost();
  try {
    const result = await hostDeploy(box, { extraEnv: { STUB_FAIL_ON: 'build' } });
    assert.equal(result.code, 1);
    assert.equal(lastLine(result.stderr), 'Production still runs the old image. Cause: the build phase failed; its error is above the timing table.');
  } finally {
    cleanup(box);
  }
});

test('E6 a good deploy removes a source directory left by a cut upload and spares a fresh one', async () => {
  const box = makeHost();
  try {
    const [stale, fresh] = ['src.in-stale', 'src.in-fresh'].map((name) => path.join(box.app, name));
    for (const dir of [stale, fresh]) mkdirSync(dir);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    utimesSync(stale, twoHoursAgo, twoHoursAgo);
    const result = await hostDeploy(box);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(existsSync(stale), false);
    assert.ok(existsSync(fresh));
  } finally {
    cleanup(box);
  }
});

// --- laptop side -----------------------------------------------------------------------------------------------------

function makeRepo() {
  const box = makeStubs();
  const repo = path.join(box.dir, 'repo');
  const origin = path.join(box.dir, 'origin.git');
  mkdirSync(path.join(repo, 'ops', 'aws'), { recursive: true });
  Object.assign(box.env, {
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.test',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.test',
  });
  box.git = (...args) => execFileSync('git', args, { cwd: repo, env: box.env, encoding: 'utf8' }).trim();
  for (const script of ['deploy.sh', 'host-deploy.sh', 'deploy-lib.sh']) {
    copyFileSync(path.join(OPS, script), path.join(repo, 'ops', 'aws', script));
  }
  // Every path the upload names, and two that it must leave out.
  for (const file of ['Dockerfile', '.dockerignore', 'package.json', 'package-lock.json', 'src/a.js', 'scripts/a.mjs',
    'docker/a.conf', 'tests/a.mjs', 'docs/a.md']) {
    mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
    writeFileSync(path.join(repo, file), 'synthetic\n');
  }
  execFileSync('git', ['init', '--quiet', '--bare', origin], { env: box.env });
  box.git('init', '--quiet', '--initial-branch=main');
  box.git('add', '.');
  box.git('commit', '--quiet', '-m', 'synthetic release');
  box.git('remote', 'add', 'origin', origin);
  box.git('push', '--quiet', 'origin', 'main');
  box.repo = repo;
  box.deploy = (extraEnv = {}) => exec('bash', ['ops/aws/deploy.sh'], { cwd: repo, env: { ...box.env, ...extraEnv } });
  return box;
}

test('F1 a dirty tree is refused before any connection', async () => {
  const box = makeRepo();
  try {
    writeFileSync(path.join(box.repo, 'stray.txt'), 'x\n');
    const result = await box.deploy();
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Refusing to deploy: the working tree has uncommitted changes\./);
    assert.deepEqual(calls(box), []);
  } finally {
    cleanup(box);
  }
});

test('F2 a commit that is not on origin/main is refused', async () => {
  const box = makeRepo();
  try {
    box.git('commit', '--quiet', '--allow-empty', '-m', 'local only');
    const result = await box.deploy();
    assert.equal(result.code, 1);
    assert.match(result.stderr, /Refusing to deploy: HEAD is not on origin\/main\./);
    assert.deepEqual(calls(box), []);
  } finally {
    cleanup(box);
  }
});

test('F3 a dry run prints every host phase in order and calls neither ssh nor docker', async () => {
  const box = makeRepo();
  try {
    const result = await box.deploy({ DRY_RUN: '1' });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /^\+ git fetch --quiet origin main$/m);
    assert.match(result.stdout, /^\+ git archive --format=tar\.gz --add-file=RELEASE_COMMITS HEAD -- Dockerfile \.dockerignore package\.json package-lock\.json src scripts docker ops\/aws \| ssh /m);
    assert.match(result.stdout, /^\+ ssh -n .*host-deploy\.sh/m);
    assert.deepEqual([...result.stdout.matchAll(/^== (\w+)$/gm)].map((match) => match[1]), PHASES);
    assert.match(result.stdout, new RegExp(`^\\+ check that CI is green for ${box.git('rev-parse', 'HEAD')}$`, 'm'));
    assert.deepEqual(calls(box), []);
    assert.deepEqual(curlCalls(box), []);
  } finally {
    cleanup(box);
  }
});

test('F4 ships the archive to a fresh directory, then runs host-deploy.sh with the full sha', async () => {
  const box = makeRepo();
  try {
    const result = await box.deploy();
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Shipped in \d+ s/);
    const sha = box.git('rev-parse', 'HEAD');
    const [ship, remote] = calls(box).filter((line) => !line.includes('-O exit'));
    const incoming = ship.match(/sudo tar -xzf - -C (\/opt\/coversaath\/src\.in-\d{14}-[0-9a-f]+)$/)?.[1];
    assert.ok(incoming, ship);
    assert.ok(ship.includes(`sudo mkdir -p ${incoming} &&`));
    assert.ok(ship.includes('coversaath-syd'));
    assert.ok(remote.startsWith('ssh -n '));
    assert.ok(remote.endsWith(`sudo bash ${incoming}/ops/aws/host-deploy.sh ${incoming} ${sha}`), remote);
  } finally {
    cleanup(box);
  }
});

test('F5 a host status 3 is passed on with the rollback command', async () => {
  const box = makeRepo();
  try {
    const result = await box.deploy({ STUB_SSH_EXIT: '3' });
    assert.equal(result.code, 3);
    assert.match(`${result.stdout}${result.stderr}`, /Roll back: ssh coversaath-syd sudo \/opt\/coversaath\/rollback\.sh/);
  } finally {
    cleanup(box);
  }
});

// --- the CI check before a manual deploy ------------------------------------------------------------------------------

const curlCalls = (box) => (existsSync(`${box.log}.curl`) ? readFileSync(`${box.log}.curl`, 'utf8').split('\n').filter(Boolean) : []);

const refusal = (state, short) =>
  `Refusing to deploy: CI is ${state} for ${short}. Wait for a green run on main, or set DEPLOY_WITHOUT_GREEN_CI=1 in an emergency.`;

test('F6 a green commit ships after the run and job questions for its full sha', async () => {
  const box = makeRepo();
  try {
    const result = await box.deploy();
    assert.equal(result.code, 0, result.stderr);
    assert.ok(calls(box).some((line) => line.includes('host-deploy.sh')));
    assert.deepEqual(curlCalls(box), [
      'https://api.github.com/repos/rish106-hub/CoverSaath/actions/workflows/ci.yml/runs'
        + `?head_sha=${box.git('rev-parse', 'HEAD')}&event=push&branch=main&per_page=20`,
      'https://api.github.com/repos/rish106-hub/CoverSaath/actions/runs/1/jobs?filter=latest&per_page=100',
    ]);
  } finally {
    cleanup(box);
  }
});

test('F7 anything but a green run is refused without a connection', async () => {
  const cases = [
    [{ STUB_CI: 'red' }, 'red'],
    [{ STUB_CI: 'cancelled' }, 'cancelled'],
    [{ STUB_CI: 'pending' }, 'pending'],
    [{ STUB_CI: 'none' }, 'none'],
    [{ STUB_NO_SHARDS: '1' }, 'unproven'],
    [{ STUB_CI_STATUS: '403' }, 'rate-limited'],
    [{ STUB_CURL_EXIT: '6' }, 'unreachable'],
    [{ DEPLOY_WITHOUT_GREEN_CI: 'true', STUB_CI: 'red' }, 'red'],
  ];
  for (const [extraEnv, state] of cases) {
    const box = makeRepo();
    try {
      const result = await box.deploy(extraEnv);
      assert.equal(result.code, 1, state);
      assert.ok(result.stderr.includes(refusal(state, box.git('rev-parse', '--short', 'HEAD'))), result.stderr);
      assert.deepEqual(calls(box), []);
    } finally {
      cleanup(box);
    }
  }
});

test('F8 without jq the CI state is unreachable and nothing ships', async () => {
  const box = makeRepo();
  try {
    // A PATH holding only what the script needs, so a system jq cannot be found.
    const tools = path.join(box.dir, 'no-jq');
    mkdirSync(tools);
    for (const tool of ['bash', 'git', 'dirname', 'mktemp', 'rm', 'date']) {
      const real = execFileSync('bash', ['-c', 'command -v "$1"', '_', tool], { encoding: 'utf8' }).trim();
      writeScript(path.join(tools, tool), `#!/bin/sh\nexec "${real}" "$@"\n`);
    }
    for (const stub of ['ssh', 'curl']) copyFileSync(path.join(box.dir, 'bin', stub), path.join(tools, stub));
    const result = await box.deploy({ PATH: tools });
    assert.equal(result.code, 1);
    assert.ok(result.stderr.includes(refusal('unreachable', box.git('rev-parse', '--short', 'HEAD'))), result.stderr);
    assert.deepEqual(calls(box), []);
  } finally {
    cleanup(box);
  }
});

test('F9 the exact override ships a red commit with a warning', async () => {
  const box = makeRepo();
  try {
    const result = await box.deploy({ STUB_CI: 'red', DEPLOY_WITHOUT_GREEN_CI: '1' });
    assert.equal(result.code, 0, result.stderr);
    assert.ok(result.stderr.includes(`WARNING: deploying ${box.git('rev-parse', '--short', 'HEAD')} although CI is red.`), result.stderr);
    assert.equal(curlCalls(box).length, 1);
    assert.ok(calls(box).some((line) => line.includes('host-deploy.sh')));
  } finally {
    cleanup(box);
  }
});

// --- release names and notes -----------------------------------------------------------------------------------------

const [THIRD_SHA, FOURTH_SHA, MIDDLE_SHA] = ['c', 'd', 'e'].map((letter) => letter.repeat(40));
// Newest first, as the shipped file is.
const FIRST_TRAIN = [[NEW_SHA, 'add renewal reminder (#12)'], [MIDDLE_SHA, 'fix (#3) (#11)'], [FOURTH_SHA, 'tidy without a number'], [OLD_SHA, 'start (#1)']];
const SECOND_TRAIN = [[THIRD_SHA, 'add claim checklist (#14)'], ...FIRST_TRAIN];
const THIRD_TRAIN = [[FOURTH_SHA.replace(/d/g, 'f'), 'add premium note (#15)'], ...SECOND_TRAIN];
const THIRD_TRAIN_SHA = THIRD_TRAIN[0][0];

// The date in India, which is how releases are named.
const today = () => new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
const releasesLog = (box) => path.join(box.app, 'releases.log');
const readReleases = (box) => readFileSync(releasesLog(box), 'utf8');
const headers = (box) => readReleases(box).split('\n').filter((line) => /^(release|rollback) /.test(line));
const changeLines = (text) => text.split('\n').filter((line) => line.startsWith('  '));
const ghCalls = (box) => (existsSync(`${box.log}.gh`) ? readFileSync(`${box.log}.gh`, 'utf8').split('\n').filter(Boolean) : []);
const STAMP = '\\d{4}-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\dZ';

async function withReleaseHost(body) {
  const box = makeHost();
  try {
    await body(box);
  } finally {
    cleanup(box);
  }
}

async function ship(box, sha, commits, extraEnv) {
  const result = await hostDeploy(box, { sha, commits, extraEnv });
  assert.equal(result.code, 0, result.stderr);
  return result;
}

test('T1 a deploy records and prints a named release with its PRs, newest first', () => withReleaseHost(async (box) => {
  const result = await ship(box, NEW_SHA, FIRST_TRAIN);
  const expected = ['  #12 add renewal reminder', '  #11 fix (#3)', '  ddddddd tidy without a number'];
  assert.match(headers(box)[0], new RegExp(`^release ${today()}\\.1 ${NEW_SHA} ${OLD_SHA} ${STAMP}$`));
  assert.deepEqual(changeLines(readReleases(box)), expected);
  assert.ok(result.stdout.includes(`Release ${today()}.1 (commit bbbbbbb), changes since aaaaaaa:\n${expected.join('\n')}\n`), result.stdout);
  assert.equal(lastLine(result.stdout), 'Deployed bbbbbbb.');
}));

test('T2 the next deploy of the day is counted on and lists only what is new', () => withReleaseHost(async (box) => {
  await ship(box, NEW_SHA, FIRST_TRAIN);
  const second = await ship(box, THIRD_SHA, SECOND_TRAIN);
  assert.ok(second.stdout.includes(`Release ${today()}.2 `), second.stdout);
  assert.deepEqual(changeLines(second.stdout), ['  #14 add claim checklist']);
  writeFileSync(releasesLog(box), [9, 10].map((n) => `release ${today()}.${n} ${THIRD_SHA} - 2026-01-01T00:00:00Z\n`).join(''));
  const third = await ship(box, THIRD_TRAIN_SHA, THIRD_TRAIN);
  assert.ok(third.stdout.includes(`Release ${today()}.11 `), third.stdout);
}));

test('T3 the same commit again adds nothing to the log and says so', () => withReleaseHost(async (box) => {
  await ship(box, NEW_SHA, FIRST_TRAIN);
  const before = readReleases(box);
  const again = await ship(box, NEW_SHA, FIRST_TRAIN);
  assert.equal(readReleases(box), before);
  assert.ok(again.stdout.includes(`Release ${today()}.1 deployed again; no new release.`), again.stdout);
}));

test('T4 a failed smoke test records no release and the next one counts from the last good release', () => withReleaseHost(async (box) => {
  await ship(box, NEW_SHA, FIRST_TRAIN);
  const before = readReleases(box);
  const failed = await hostDeploy(box, { sha: THIRD_SHA, commits: SECOND_TRAIN, extraEnv: { STUB_SMOKE_EXIT: '1' } });
  assert.equal(failed.code, 3);
  assert.equal(readReleases(box), before);
  const good = await ship(box, THIRD_TRAIN_SHA, THIRD_TRAIN);
  assert.deepEqual(changeLines(good.stdout), ['  #15 add premium note', '  #14 add claim checklist']);
}));

test('T5 a missing or too short commit list never fails the deploy', async () => {
  for (const commits of [undefined, [[NEW_SHA, 'only the tip (#12)']]]) {
    await withReleaseHost(async (box) => {
      const result = await ship(box, NEW_SHA, commits);
      assert.ok(result.stdout.includes('  list unknown: the commits between aaaaaaa and bbbbbbb are not in the shipped history'), result.stdout);
      assert.deepEqual(changeLines(result.stdout).filter((line) => line.includes('#12')), []);
    });
  }
});

test('T6 a log that cannot be written is reported and the deploy stays good', () => withReleaseHost(async (box) => {
  mkdirSync(releasesLog(box));
  const result = await ship(box, NEW_SHA, FIRST_TRAIN);
  assert.ok(result.stdout.includes(`Could not record the release in ${releasesLog(box)}.`), result.stdout);
  assert.equal(lastLine(result.stdout), 'Deployed bbbbbbb.');
}));

test('T7 a rollback names the release it returns to and the PRs it removes', () => withReleaseHost(async (box) => {
  await ship(box, NEW_SHA, FIRST_TRAIN);
  await ship(box, THIRD_SHA, SECOND_TRAIN);
  const back = await rollback(box);
  assert.equal(back.code, 0, back.stderr);
  assert.ok(back.stdout.includes(`Rolling back to release ${today()}.1 (commit bbbbbbb).\nThis removes:\n  #14 add claim checklist\n`), back.stdout);
  assert.deepEqual(changeLines(back.stdout), ['  #14 add claim checklist']);
  assert.match(headers(box).at(-1), new RegExp(`^rollback ${today()}\\.1 ${NEW_SHA} ${THIRD_SHA} ${STAMP}$`));
  const next = await ship(box, THIRD_TRAIN_SHA, THIRD_TRAIN);
  assert.deepEqual(changeLines(next.stdout), ['  #15 add premium note', '  #14 add claim checklist']);
}));

test('T7 a rollback without a release log still works', () => withReleaseHost(async (box) => {
  await ship(box, NEW_SHA, FIRST_TRAIN);
  rmSync(releasesLog(box));
  const back = await rollback(box);
  assert.equal(back.code, 0, back.stderr);
  assert.ok(back.stdout.includes('Rolling back to commit aaaaaaa, which has no recorded release.'), back.stdout);
  assert.match(headers(box)[0], new RegExp(`^rollback unnamed ${OLD_SHA} - ${STAMP}$`));
}));

test('T8 a PR title can neither forge a header nor print a control byte', () => withReleaseHost(async (box) => {
  const result = await ship(box, NEW_SHA, [[NEW_SHA, '\u001b[31mred\r title (#5)'], [MIDDLE_SHA, 'release 2099-01-01.1 x'], [OLD_SHA, 'start']]);
  assert.equal(headers(box).length, 1);
  for (const text of [result.stdout, readReleases(box)]) assert.doesNotMatch(text, /[\u0000-\u0008\u000b-\u001f\u007f]/);
  assert.deepEqual(changeLines(readReleases(box)), ['  #5 [31mred title', '  eeeeeee release 2099-01-01.1 x']);
}));

test('T9 a dry run of deploy and rollback writes no release log', () => withReleaseHost(async (box) => {
  const deploy = await ship(box, NEW_SHA, FIRST_TRAIN, { DRY_RUN: '1' });
  setTag(box, 'pre-synthetic', 'old');
  writeFileSync(path.join(box.state, 'labels', 'new'), NEW_SHA);
  setTag(box, 'latest', 'new');
  const back = await rollback(box, ['pre-synthetic'], { DRY_RUN: '1' });
  assert.equal(back.code, 0, back.stderr);
  for (const result of [deploy, back]) assert.ok(result.stdout.includes(`+ append ${releasesLog(box)}`), result.stdout);
  assert.equal(existsSync(releasesLog(box)), false);
}));

test('T15 release notes that fail never stop a rollback', () => withReleaseHost(async (box) => {
  await ship(box, NEW_SHA, FIRST_TRAIN);
  rmSync(releasesLog(box));
  mkdirSync(releasesLog(box));
  // The notes filter titles with tr, and the log is a directory, so both the announcement and the record fail.
  writeScript(path.join(box.dir, 'bin', 'tr'), '#!/bin/bash\nexit 1\n');
  const back = await rollback(box);
  assert.equal(back.code, 0, back.stderr);
  assert.equal(imageOf(box, 'latest'), 'old');
  assert.ok(back.stderr.includes(`Could not record the rollback in ${releasesLog(box)}.`), back.stderr);
  assert.match(back.stdout, /^Rolled back to /m);
}));

test('T16 a rollback that fails its smoke test is still in the log, so the next release lists all its changes', () => withReleaseHost(async (box) => {
  await ship(box, NEW_SHA, FIRST_TRAIN);
  await ship(box, THIRD_SHA, SECOND_TRAIN);
  const back = await rollback(box, [], { STUB_SMOKE_EXIT: '1' });
  assert.equal(back.code, 1);
  assert.match(headers(box).at(-1), new RegExp(`^rollback ${today()}\\.1 ${NEW_SHA} ${THIRD_SHA} ${STAMP}$`));
  const next = await ship(box, THIRD_TRAIN_SHA, THIRD_TRAIN);
  assert.deepEqual(changeLines(next.stdout), ['  #15 add premium note', '  #14 add claim checklist']);
}));

test('T17 a deploy whose clean-up failed still prints and records its release', () => withReleaseHost(async (box) => {
  const result = await hostDeploy(box, { sha: NEW_SHA, commits: FIRST_TRAIN, extraEnv: { STUB_FAIL_ON: 'rmi coversaath-api:next' } });
  assert.equal(result.code, 4, result.stderr);
  assert.ok(result.stdout.includes(`Release ${today()}.1 (commit bbbbbbb)`), result.stdout);
  assert.equal(headers(box).length, 1);
}));

// --- CI read through gh ----------------------------------------------------------------------------------------------

async function withRepo(body) {
  const box = makeRepo();
  try {
    await body(box);
  } finally {
    cleanup(box);
  }
}

test('T10 a signed-in gh answers both CI questions and curl is never called', () => withRepo(async (box) => {
  const result = await box.deploy({ STUB_GH: 'ok' });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(curlCalls(box), []);
  const asked = ghCalls(box);
  assert.equal(asked.length, 2);
  assert.match(asked[0], /^api --hostname github\.com -H Accept: application\/vnd\.github\+json repos\/rish106-hub\/CoverSaath\/actions\/workflows\/ci\.yml\/runs\?head_sha=/);
  assert.match(asked[1], / repos\/rish106-hub\/CoverSaath\/actions\/runs\/1\/jobs\?/);
}));

test('T11 a failing gh falls back to curl', () => withRepo(async (box) => {
  const result = await box.deploy();
  assert.equal(result.code, 0, result.stderr);
  assert.equal(ghCalls(box).length, 2);
  assert.equal(curlCalls(box).length, 2);
}));

test('T12 a red CI read through gh is refused', () => withRepo(async (box) => {
  const result = await box.deploy({ STUB_GH: 'ok', STUB_CI: 'red' });
  assert.equal(result.code, 1);
  assert.ok(result.stderr.includes(refusal('red', box.git('rev-parse', '--short', 'HEAD'))), result.stderr);
  assert.deepEqual(calls(box), []);
}));

test('T13 the environment cannot switch the library to gh', async () => {
  const box = makeStubs();
  try {
    const result = await exec('bash', ['-c', '. "$1"; ci_state "$2"', '_', path.join(OPS, 'deploy-lib.sh'), NEW_SHA],
      { env: { ...box.env, GITHUB_THROUGH_GH: '1', STUB_GH: 'ok' } });
    assert.equal(result.stdout, 'green\n', result.stderr);
    assert.deepEqual(ghCalls(box), []);
    assert.equal(curlCalls(box).length, 2);
  } finally {
    cleanup(box);
  }
});

test('T14 the upload carries the commit list with HEAD first', () => withRepo(async (box) => {
  const result = await box.deploy();
  assert.equal(result.code, 0, result.stderr);
  const list = execFileSync('tar', ['-xzOf', `${box.log}.archive`, 'RELEASE_COMMITS'], { encoding: 'utf8' });
  assert.equal(list.split('\n')[0], `${box.git('rev-parse', 'HEAD')}\tsynthetic release`);
}));

test('T18 a gh that never answers is ended and curl is asked', () => withRepo(async (box) => {
  const started = Date.now();
  const result = await box.deploy({ STUB_GH: 'hang', GH_TIME_LIMIT: '1' });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(ghCalls(box).length, 2);
  assert.equal(curlCalls(box).length, 2);
  assert.ok(Date.now() - started < 30_000);
}));

test('T19 a commit list that cannot be written does not stop the upload', () => withRepo(async (box) => {
  const realGit = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  writeScript(path.join(box.dir, 'bin', 'git'), `#!/bin/bash\n[ "$1" != log ] || exit 1\nexec "${realGit}" "$@"\n`);
  const result = await box.deploy();
  assert.equal(result.code, 0, result.stderr);
  assert.ok(calls(box).some((call) => call.includes('host-deploy.sh')));
}));

// --- shipping list and lint ------------------------------------------------------------------------------------------

test('I1 the files the deploy installs exist and match the runbook tar line', () => {
  const { scripts, files } = hostArrays();
  const installed = [...scripts, ...files, 'coversaath.service'].sort();
  for (const name of installed) assert.ok(existsSync(path.join(OPS, name)), `${name} missing from ops/aws`);
  const tarLine = readFileSync(RUNBOOK, 'utf8').split('\n').find((line) => line.includes('tar -czf - -C ops/aws'));
  assert.ok(tarLine, 'tar line not found');
  const shipped = tarLine.split('-C ops/aws')[1].replace(/\\\s*$/, '').trim().split(/\s+/).sort();
  assert.deepEqual(shipped, installed);
});

const hasShellcheck = (process.env.PATH ?? '').split(':').some((dir) => existsSync(path.join(dir, 'shellcheck')));

// Often skipped on a laptop. CI runners have shellcheck, and any change under ops/ or docker/ runs the full suite there.
test('L1 shellcheck passes on the deploy, start and scanner scripts', { skip: hasShellcheck ? false : 'shellcheck not installed' }, async () => {
  const scripts = ['deploy-lib.sh', 'host-deploy.sh', 'deploy.sh', 'rollback.sh', 'flag.sh', 'auto-deploy.sh', 'start.sh', '../../docker/clamd-entrypoint.sh'];
  await run('shellcheck', ['-S', 'warning', '-x', ...scripts], { cwd: OPS });
});
