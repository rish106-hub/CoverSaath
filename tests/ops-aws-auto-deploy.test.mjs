// Tests for the automatic deploy on the API host (ops/aws/auto-deploy.sh and its systemd units). The script runs as root
// and deploys code from the internet, so every "not yet" path is proven here without a host or a network: git is real and
// runs against a local bare repository, curl answers from a canned body, and the deploy and rollback scripts are stubs.
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { test } from 'node:test';

const run = promisify(execFile);
const ROOT = path.resolve(import.meta.dirname, '..');
const OPS = path.join(ROOT, 'ops', 'aws');
const REPO = 'rish106-hub/CoverSaath';
const REPO_URL = `https://github.com/${REPO}.git`;
const REAL_GIT = execFileSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();

const MIGRATIONS = path.join('src', 'backend', 'database', 'postgres', 'migrations');

function writeScript(file, body) {
  writeFileSync(file, body);
  chmodSync(file, 0o755);
}

const STUBS = {
  // The host never signs in to GitHub; the log proves it is not even asked.
  gh: '#!/bin/bash\nprintf \'gh %s\\n\' "$*" >> "$STUB_LOG.gh"\nexit 4\n',
  // Records whether the deploy lock is still held while waiting, then lets a row change the world.
  sleep: `#!/bin/bash
fd9=closed
if { : >&9; } 2>/dev/null; then fd9=open; fi
printf 'sleep %s fd9=%s lock=%s\\n' "$*" "$fd9" "\${DEPLOY_LOCK_HELD:-unset}" >> "$STUB_LOG.sleep"
[ -z "\${STUB_ON_SLEEP:-}" ] || eval "$STUB_ON_SLEEP"
`,
  id: '#!/bin/bash\necho "${STUB_UID:-0}"\n',
  flock: '#!/bin/bash\nprintf \'flock\\n\' >> "$STUB_LOG"\nexit "${STUB_FLOCK_EXIT:-0}"\n',
  timeout: '#!/bin/bash\nshift\nexec "$@"\n',
  docker: `#!/bin/bash
printf 'docker %s\\n' "$*" >> "$STUB_LOG"
# Two images: \`latest\` and the rollback one. Tagging the rollback image as latest moves its label over.
if [ "$1 $2 $3" = "image inspect -f" ]; then
  case "$5" in *:latest) cat "$STUB_LABEL.latest" ;; *) cat "$STUB_LABEL" ;; esac
fi
case "$1 $2 $3" in "tag coversaath-api:pre-"*" coversaath-api:latest") cp "$STUB_LABEL" "$STUB_LABEL.latest" ;; esac
`,
  systemctl: '#!/bin/bash\nprintf \'systemctl %s\\n\' "$*" >> "$STUB_LOG"\n',
  curl: `#!/bin/bash
printf '%s\\n' "$*" >> "$STUB_LOG.curlargs"
url="" out=""
while [ "$#" -gt 0 ]; do
  case "$1" in -o) out="$2"; shift ;; https://*) url="$1" ;; esac
  shift
done
printf 'curl %s\\n' "$url" >> "$STUB_LOG"
[ -z "\${STUB_CURL_EXIT:-}" ] || exit "$STUB_CURL_EXIT"
case "$url" in
  */jobs*) cat "$STUB_BODY.jobs" > "$out"; printf '%s' "\${STUB_JOBS_STATUS:-200}" ;;
  *) cat "$STUB_BODY" > "$out"; printf '%s' "\${STUB_CURL_STATUS:-200}" ;;
esac
`,
  // Stands in for github.com: the public URL is swapped for the local bare repository.
  git: `#!/bin/bash
args=()
remote=""
for a in "$@"; do
  if [ "$a" = "${REPO_URL}" ]; then a="$STUB_ORIGIN"; fi
  case "$a" in ls-remote|fetch|diff) remote="$a" ;; esac
  args+=("$a")
done
if [ "$remote" = diff ]; then
  printf 'diff %s\\n' "$*" >> "$STUB_LOG.git"
  if [ -n "\${STUB_DIFF_FAIL:-}" ]; then case "$*" in *"$STUB_DIFF_FAIL"*) exit 128 ;; esac; fi
fi
if [ "$remote" = ls-remote ] || [ "$remote" = fetch ]; then
  fd9=closed
  if { : >&9; } 2>/dev/null; then fd9=open; fi
  printf '%s fd9=%s system=%s global=%s prompt=%s\\n' "$remote" "$fd9" "\${GIT_CONFIG_NOSYSTEM:-unset}" \
    "\${GIT_CONFIG_GLOBAL:-unset}" "\${GIT_TERMINAL_PROMPT:-unset}" >> "$STUB_LOG.git"
fi
if [ -n "\${STUB_LOG_FAIL:-}" ]; then case " $* " in *" log --first-parent "*) exit 1 ;; esac; fi
if [ "$remote" = ls-remote ]; then printf 'ls-remote\\n' >> "$STUB_LOG"; fi
if [ "$remote" = ls-remote ] && [ -n "\${STUB_LS_REMOTE:-}" ]; then printf '%b\\n' "$STUB_LS_REMOTE"; exit 0; fi
if [ "$remote" = fetch ] && [ -n "\${STUB_MOVE_MAIN:-}" ]; then "${REAL_GIT}" --git-dir="$STUB_ORIGIN" update-ref refs/heads/main "$STUB_MOVE_MAIN"; fi
exec "${REAL_GIT}" "\${args[@]}"
`,
};

const exitStub = (name, variable, after) =>
  `#!/bin/bash\nprintf '${name} %s lock=%s\\n' "$*" "\${DEPLOY_LOCK_HELD:-}" >> "$STUB_LOG"\n${after}\nexit "\${${variable}:-0}"\n`;

// A host one commit behind main: `deployed` is in production, `tip` is what main points at.
function makeHost({ migration = false, changed: changedPath = 'change.txt' } = {}) {
  const dir = mkdtempSync(path.join(tmpdir(), 'ops-aws-auto-'));
  const box = {
    dir,
    app: path.join(dir, 'app'),
    work: path.join(dir, 'work'),
    origin: path.join(dir, 'origin.git'),
    log: path.join(dir, 'calls.log'),
    body: path.join(dir, 'body.json'),
    label: path.join(dir, 'label'),
    killSwitch: path.join(dir, 'auto-deploy.off'),
    lock: path.join(dir, 'deploy.lock'),
  };
  const bin = path.join(dir, 'bin');
  for (const each of [bin, box.app, path.join(box.work, 'ops', 'aws'), path.join(dir, 'units')]) mkdirSync(each, { recursive: true });
  for (const [name, body] of Object.entries(STUBS)) writeScript(path.join(bin, name), body);
  writeFileSync(box.log, '');

  box.env = { ...process.env, PATH: `${bin}:${process.env.PATH}` };
  for (const name of ['DRY_RUN', 'DEPLOY_LOCK_HELD', 'DEPLOY_WITHOUT_GREEN_CI', 'KILL_SWITCH', 'FAILED_FILE', 'GIT_DIR_PATH']) delete box.env[name];
  Object.assign(box.env, {
    APP_DIR: box.app,
    // The real rollback.sh runs here without systemd.
    DETACHED: '1',
    UNIT_DIR: path.join(dir, 'units'),
    LOCK_FILE: box.lock,
    KILL_SWITCH: box.killSwitch,
    // No waiting unless a row asks for it, so the other rows read one decision.
    CI_WAITS_LEFT: '0',
    // Absent on purpose: the automatic deploy must not need it.
    SECRETS: path.join(dir, 'secrets.env'),
    STUB_LOG: box.log,
    STUB_BODY: box.body,
    STUB_LABEL: box.label,
    STUB_ORIGIN: box.origin,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.test',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.test',
  });

  const git = (...args) => execFileSync(REAL_GIT, args, { cwd: box.work, env: box.env, encoding: 'utf8' }).trim();
  box.git = git;
  execFileSync(REAL_GIT, ['init', '--quiet', '--bare', '--initial-branch=main', box.origin], { env: box.env });
  git('init', '--quiet', '--initial-branch=main');
  writeScript(path.join(box.work, 'ops', 'aws', 'host-deploy.sh'), exitStub('host-deploy.sh', 'STUB_DEPLOY_EXIT',
    // As do_switch does before it moves \`latest\`.
    '[ -z "${STUB_SWITCHED:-}" ] || echo pre-synthetic > "$APP_DIR/deploy-unverified"'));
  git('add', '.');
  git('commit', '--quiet', '-m', 'synthetic release one');
  box.deployed = git('rev-parse', 'HEAD');
  const changed = migration ? path.join(MIGRATIONS, '001.sql') : changedPath;
  mkdirSync(path.join(box.work, path.dirname(changed)), { recursive: true });
  writeFileSync(path.join(box.work, changed), 'synthetic\n');
  git('add', '.');
  git('commit', '--quiet', '-m', 'synthetic release two');
  box.tip = git('rev-parse', 'HEAD');
  git('push', '--quiet', box.origin, 'main');

  // The installed copies: the real script and library beside a stub rollback.sh, as in /opt/coversaath.
  for (const script of ['auto-deploy.sh', 'deploy-lib.sh']) copyFileSync(path.join(OPS, script), path.join(box.app, script));
  writeScript(path.join(box.app, 'rollback.sh'), exitStub('rollback.sh', 'STUB_ROLLBACK_EXIT',
    '[ "${STUB_ROLLBACK_EXIT:-0}" != 0 ] || rm -f "$APP_DIR/deploy-unverified"'));
  writeFileSync(path.join(box.app, 'DEPLOYED_SHA'), `${box.deployed}\n`);
  answer(box, [ciRun(box.tip)]);
  return box;
}

function ciRun(sha, changes = {}) {
  return {
    id: 10,
    head_sha: sha,
    event: 'push',
    head_branch: 'main',
    path: '.github/workflows/ci.yml',
    status: 'completed',
    conclusion: 'success',
    repository: { full_name: REPO },
    head_repository: { full_name: REPO },
    ...changes,
  };
}

const job = (sha, name, changes = {}) => ({ name, head_sha: sha, status: 'completed', conclusion: 'success', ...changes });
const shards = (sha) => [1, 2, 3, 4, 5, 6, 7, 8].map((index) => job(sha, `tests (${index}/8)`));
const fullJobs = (sha) => [job(sha, 'check'), ...shards(sha), job(sha, 'verify')];
const answerJobs = (box, jobs, total = jobs.length) => writeFileSync(`${box.body}.jobs`, JSON.stringify({ total_count: total, jobs }));

// The runs answer, plus a full job list for the commit the first run names.
function answer(box, runs) {
  writeFileSync(box.body, JSON.stringify({ workflow_runs: runs }));
  if (runs.length) answerJobs(box, fullJobs(runs[0].head_sha));
}

const runsUrl = (sha) => `curl https://api.github.com/repos/${REPO}/actions/workflows/ci.yml/runs?head_sha=${sha}&event=push&branch=main&per_page=20`;
const jobsUrl = `curl https://api.github.com/repos/${REPO}/actions/runs/10/jobs?filter=latest&per_page=100`;

async function exec(script, args, env) {
  try {
    const { stdout, stderr } = await run('bash', [script, ...args], { env });
    return { code: 0, stdout, stderr };
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' };
  }
}

// The script has to set the git protections itself, so the ones the fixture uses are taken away. HOME keeps git off the
// developer's own settings.
function tickEnv(box, extraEnv) {
  const env = { ...box.env, HOME: box.dir, XDG_CONFIG_HOME: box.dir, ...extraEnv };
  for (const name of ['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'GIT_TERMINAL_PROMPT']) delete env[name];
  return env;
}

const tick = (box, extraEnv = {}, args = []) => exec(path.join(box.app, 'auto-deploy.sh'), args, tickEnv(box, extraEnv));
const logged = (box, kind) => (existsSync(`${box.log}.${kind}`) ? readFileSync(`${box.log}.${kind}`, 'utf8').split('\n').filter(Boolean) : []);
const calls = (box, name) => readFileSync(box.log, 'utf8').split('\n').filter((line) => line && (!name || line.startsWith(name)));
const clearCalls = (box) => writeFileSync(box.log, '');
const decisions = (result) => result.stdout.split('\n').filter((line) => line.startsWith('auto-deploy: ')).map((line) => line.slice(13));
const failedFile = (box) => path.join(box.app, 'auto-deploy.failed');
const failedShas = (box) => (existsSync(failedFile(box)) ? readFileSync(failedFile(box), 'utf8') : '');
const short = (sha) => sha.slice(0, 7);
const deployingLine = (box) => `deploying ${short(box.deployed)} -> ${short(box.tip)}`;

async function withHost(options, body) {
  const box = makeHost(options);
  try {
    await body(box);
  } finally {
    rmSync(box.dir, { recursive: true, force: true });
  }
}

async function assertStops(box, line, { extraEnv = {}, curls = 1 } = {}) {
  const result = await tick(box, extraEnv);
  assert.equal(result.code, 0, `${line}: ${result.stderr}`);
  assert.deepEqual(decisions(result), [line]);
  assert.equal(calls(box, 'curl ').length, curls, line);
  assert.deepEqual(calls(box, 'host-deploy.sh'), [], line);
  assert.equal(failedShas(box), '', line);
}

test('A1 a green commit is deployed by its exact sha under the held lock', () => withHost({}, async (box) => {
  const result = await tick(box);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(decisions(result), [deployingLine(box), `deployed ${short(box.tip)}`]);
  assert.deepEqual(calls(box, 'curl '), [runsUrl(box.tip), jobsUrl]);
  const [deploy, ...more] = calls(box, 'host-deploy.sh');
  assert.deepEqual(more, []);
  const [, incoming, sha, lock] = deploy.split(' ');
  assert.match(incoming, new RegExp(`^${box.app}/src\\.in-\\d{14}-${short(box.tip)}$`));
  assert.equal(sha, box.tip);
  assert.equal(lock, 'lock=1');
  assert.equal(failedShas(box), '');
}));

test('A2 a run that is not green for this commit on main of this repository is not deployed', async () => {
  const other = { full_name: 'someone/CoverSaath' };
  const cases = [
    ['red', (sha) => [ciRun(sha, { conclusion: 'failure' })]],
    ['pending', (sha) => [ciRun(sha, { status: 'in_progress', conclusion: null })]],
    ['none', () => []],
    ['none', () => [ciRun('c'.repeat(40))]],
    ['none', (sha) => [ciRun(sha, { event: 'pull_request' })]],
    ['none', (sha) => [ciRun(sha, { head_branch: 'feature' })]],
    ['none', (sha) => [ciRun(sha, { repository: other })]],
    ['none', (sha) => [ciRun(sha, { head_repository: other })]],
    ['none', (sha) => [ciRun(sha, { path: '.github/workflows/other.yml' })]],
    ['red', (sha) => [ciRun(sha, { id: 10 }), ciRun(sha, { id: 11, conclusion: 'failure' })]],
  ];
  for (const [verdict, runs] of cases) {
    await withHost({}, async (box) => {
      answer(box, runs(box.tip));
      await assertStops(box, `CI ${verdict} for ${short(box.tip)}, not yet`);
    });
  }
});

test('A3 an answer that cannot be read is never green', async () => {
  for (const body of ['<html>not json</html>', '', '{"message":"Not Found"}']) {
    await withHost({}, async (box) => {
      writeFileSync(box.body, body);
      await assertStops(box, `CI invalid for ${short(box.tip)}, not yet`);
    });
  }
  const cases = [
    [{ STUB_CURL_EXIT: '28' }, 'CI state unknown, not yet'],
    [{ STUB_CURL_STATUS: '500' }, 'CI state unknown, not yet'],
    [{ STUB_CURL_STATUS: '403' }, 'GitHub rate limit, not yet'],
    [{ STUB_CURL_STATUS: '429' }, 'GitHub rate limit, not yet'],
  ];
  for (const [extraEnv, line] of cases) await withHost({}, (box) => assertStops(box, line, { extraEnv }));
});

test('A4 the manual override has no effect on the automatic deploy', () => withHost({}, async (box) => {
  answer(box, [ciRun(box.tip, { conclusion: 'failure' })]);
  await assertStops(box, `CI red for ${short(box.tip)}, not yet`, { extraEnv: { DEPLOY_WITHOUT_GREEN_CI: '1' } });
}));

test('A5 nothing new, a busy host and an unknown version stop before any API call', async () => {
  await withHost({}, async (box) => {
    writeFileSync(path.join(box.app, 'DEPLOYED_SHA'), `${box.tip}\n`);
    await assertStops(box, `nothing new (${short(box.tip)})`, { curls: 0 });
  });
  await withHost({}, (box) => assertStops(box, 'another deploy is running', { extraEnv: { STUB_FLOCK_EXIT: '1' }, curls: 0 }));
  for (const content of [null, '', 'main\n', 'A'.repeat(40), `${'a'.repeat(40)}\nsecond\n`]) {
    await withHost({}, async (box) => {
      const file = path.join(box.app, 'DEPLOYED_SHA');
      if (content === null) rmSync(file);
      else writeFileSync(file, content);
      await assertStops(box, 'deployed version unknown, needs one manual deploy', { curls: 0 });
    });
  }
});

test('A6 the kill switch stops before anything else is called', () => withHost({}, async (box) => {
  writeFileSync(box.killSwitch, '');
  await assertStops(box, `off (kill switch ${box.killSwitch})`, { curls: 0 });
  assert.deepEqual(calls(box), []);
  assert.equal(existsSync(path.join(box.app, 'repo.git')), false);
}));

test('A7 a malformed answer about main is refused and never run', () => withHost({}, async (box) => {
  for (const reply of [
    '$(touch pwned)\\trefs/heads/main',
    `${box.tip}\\trefs/heads/main\\n${box.tip}\\trefs/heads/main`,
    `${box.tip}\\trefs/heads/other`,
    `${short(box.tip)}\\trefs/heads/main`,
  ]) {
    await assertStops(box, 'cannot read origin/main, not yet', { extraEnv: { STUB_LS_REMOTE: reply }, curls: 0 });
  }
  for (const where of [box.dir, box.app, ROOT]) assert.equal(existsSync(path.join(where, 'pwned')), false);
}));

test('A8 main moving, a rewritten history and a migration batch wait for the next tick or a person', async () => {
  await withHost({}, (box) => assertStops(box, 'main moved during the check, not yet', { extraEnv: { STUB_MOVE_MAIN: box.deployed }, curls: 2 }));
  await withHost({}, async (box) => {
    writeFileSync(path.join(box.app, 'DEPLOYED_SHA'), `${'d'.repeat(40)}\n`);
    await assertStops(box, 'deployed version is not behind main, needs a manual deploy', { curls: 2 });
  });
  await withHost({ migration: true }, (box) => assertStops(box, 'migration batch, needs a manual deploy', { curls: 2 }));
  await withHost({}, async (box) => {
    rmSync(box.origin, { recursive: true });
    const reply = `${box.tip}\\trefs/heads/main`;
    await assertStops(box, 'fetch failed, not yet', { extraEnv: { STUB_LS_REMOTE: reply }, curls: 2 });
  });
});

test('A9 a failure after the switch is recorded, rolled back once and not retried', () => withHost({}, async (box) => {
  const result = await tick(box, { STUB_DEPLOY_EXIT: '3', STUB_SWITCHED: '1' });
  assert.equal(result.code, 1);
  assert.deepEqual(decisions(result), [deployingLine(box), `${short(box.tip)} failed, rolled back`]);
  assert.deepEqual(calls(box, 'rollback.sh'), ['rollback.sh  lock=1']);
  assert.equal(failedShas(box), `${box.tip}\n`);
  clearCalls(box);
  const next = await tick(box);
  assert.equal(next.code, 0);
  assert.deepEqual(decisions(next), [`${short(box.tip)} failed before, not retried`]);
  assert.deepEqual(calls(box, 'curl '), []);
  assert.deepEqual(calls(box, 'host-deploy.sh'), []);
}));

test('A10 a failed rollback asks for a person, and an unwritable record does not stop the rollback', async () => {
  await withHost({}, async (box) => {
    const result = await tick(box, { STUB_DEPLOY_EXIT: '3', STUB_SWITCHED: '1', STUB_ROLLBACK_EXIT: '1' });
    assert.equal(result.code, 1);
    assert.equal(decisions(result).at(-1), `${short(box.tip)} failed and the rollback failed, needs a person now`);
    assert.equal(failedShas(box), `${box.tip}\n`);
  });
  await withHost({}, async (box) => {
    const result = await tick(box, { STUB_DEPLOY_EXIT: '3', STUB_SWITCHED: '1', FAILED_FILE: path.join(box.dir, 'absent', 'failed') });
    assert.equal(result.code, 1);
    assert.equal(decisions(result).at(-1), `${short(box.tip)} failed, rolled back`);
    assert.equal(calls(box, 'rollback.sh').length, 1);
  });
});

test('A11 other deploy results are reported without a rollback', async () => {
  const cases = [
    ['1', 1, (sha) => `${sha} failed before the switch, production unchanged`, true],
    ['75', 1, (sha) => `${sha} failed before the switch, production unchanged`, true],
    ['4', 1, (sha) => `deployed ${sha}, clean-up failed`, false],
  ];
  for (const [status, code, line, recorded] of cases) {
    await withHost({}, async (box) => {
      const result = await tick(box, { STUB_DEPLOY_EXIT: status });
      assert.equal(result.code, code);
      assert.equal(decisions(result).at(-1), line(short(box.tip)));
      assert.deepEqual(calls(box, 'rollback.sh'), []);
      assert.equal(failedShas(box), recorded ? `${box.tip}\n` : '');
    });
  }
});

test('A12 a manual rollback records the commit it leaves, so it is not deployed again', () => withHost({}, async (box) => {
  // Production runs the tip; the real rollback.sh goes back to the image built from the commit before it.
  writeFileSync(path.join(box.app, 'DEPLOYED_SHA'), `${box.tip}\n`);
  writeFileSync(path.join(box.app, 'deploy-unverified'), 'pre-synthetic\n');
  writeFileSync(box.label, `${box.deployed}\n`);
  writeFileSync(`${box.label}.latest`, `${box.tip}\n`);
  for (const script of ['start.sh', 'smoke.sh']) writeScript(path.join(box.app, script), '#!/bin/bash\n');
  copyFileSync(path.join(OPS, 'rollback.sh'), path.join(box.app, 'rollback.sh'));

  const dry = await exec(path.join(box.app, 'rollback.sh'), [], { ...box.env, DRY_RUN: '1' });
  assert.equal(dry.code, 0, dry.stderr);
  assert.equal(existsSync(failedFile(box)), false);

  const rolled = await exec(path.join(box.app, 'rollback.sh'), [], box.env);
  assert.equal(rolled.code, 0, rolled.stderr);
  assert.equal(failedShas(box), `${box.tip}\n`);
  assert.equal(readFileSync(path.join(box.app, 'DEPLOYED_SHA'), 'utf8'), `${box.deployed}\n`);
  clearCalls(box);
  const next = await tick(box);
  assert.deepEqual(decisions(next), [`${short(box.tip)} failed before, not retried`]);
  assert.deepEqual(calls(box, 'curl '), []);

  // The rollback removed the marker, so a newer commit on main deploys again.
  assert.equal(existsSync(path.join(box.app, 'deploy-unverified')), false);
  box.git('commit', '--quiet', '--allow-empty', '-m', 'synthetic fix');
  box.git('push', '--quiet', box.origin, 'main');
  const fixed = box.git('rev-parse', 'HEAD');
  answer(box, [ciRun(fixed)]);
  const later = await tick(box);
  assert.equal(later.code, 0, later.stderr);
  assert.equal(decisions(later).at(-1), `deployed ${short(fixed)}`);
}));

test('A13 a dry run prints the decision and writes nothing in production paths', () => withHost({}, async (box) => {
  const before = readdirSync(box.app).sort();
  const result = await tick(box, { DRY_RUN: '1' });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout, `auto-deploy: ${deployingLine(box)}\n`);
  assert.deepEqual(calls(box, 'host-deploy.sh'), []);
  assert.deepEqual(calls(box, 'flock'), []);
  assert.equal(existsSync(box.lock), false);
  assert.deepEqual(readdirSync(box.app).sort(), [...before, 'repo.git'].sort());
}));

test('A14 an argument is refused', () => withHost({}, async (box) => {
  assert.equal((await tick(box, {}, ['now'])).code, 2);
  assert.deepEqual(calls(box), []);
}));

test('A15 an unfinished deploy stops every automatic deploy before the network is asked', () => withHost({}, async (box) => {
  writeFileSync(path.join(box.app, 'deploy-unverified'), 'pre-synthetic\n');
  for (const extraEnv of [{}, { DRY_RUN: '1' }]) {
    clearCalls(box);
    const result = await tick(box, extraEnv);
    assert.equal(result.code, 1, result.stderr);
    assert.deepEqual(decisions(result), ['the last deploy did not finish, needs a person: deploy.sh or rollback.sh']);
    assert.deepEqual(calls(box, 'curl '), []);
    assert.deepEqual(calls(box, 'ls-remote'), []);
    assert.deepEqual(calls(box, 'host-deploy.sh'), []);
  }
}));

test('A16 a running deploy that holds the marker is reported as running, not as unfinished', () => withHost({}, async (box) => {
  writeFileSync(path.join(box.app, 'deploy-unverified'), 'pre-synthetic\n');
  await assertStops(box, 'another deploy is running', { extraEnv: { STUB_FLOCK_EXIT: '1' }, curls: 0 });
}));

test('A17 a change to the host scripts waits for a manual deploy', () => withHost(
  { changed: path.join('ops', 'aws', 'app.env') },
  (box) => assertStops(box, 'host scripts changed, needs a manual deploy', { curls: 2 }),
));

// Commits a file, pushes it and makes that commit the one in production.
function deployCommit(box, file) {
  mkdirSync(path.join(box.work, path.dirname(file)), { recursive: true });
  writeFileSync(path.join(box.work, file), 'synthetic\n');
  box.git('add', '.');
  box.git('commit', '--quiet', '-m', 'synthetic deployed');
  writeFileSync(path.join(box.app, 'DEPLOYED_SHA'), `${box.git('rev-parse', 'HEAD')}\n`);
}

test('A18 a file renamed out of the migrations folder stops', () => withHost({}, async (box) => {
  const file = path.join(MIGRATIONS, '001.sql');
  deployCommit(box, file);
  box.git('mv', file, 'moved.sql');
  box.git('commit', '--quiet', '-m', 'synthetic move');
  box.git('push', '--quiet', box.origin, 'main');
  answer(box, [ciRun(box.git('rev-parse', 'HEAD'))]);
  await assertStops(box, 'migration batch, needs a manual deploy', { curls: 2 });
  for (const line of logged(box, 'git').filter((each) => each.startsWith('diff '))) assert.match(line, / --no-renames /);
}));

test('A19 a git error on either folder check stops', async () => {
  const cases = [
    ['migrations', 'migration batch, needs a manual deploy'],
    ['ops/aws', 'host scripts changed, needs a manual deploy'],
  ];
  for (const [folder, line] of cases) await withHost({}, (box) => assertStops(box, line, { extraEnv: { STUB_DIFF_FAIL: folder }, curls: 2 }));
});

test('A20 a deployed commit that is known but not behind main stops', () => withHost({}, async (box) => {
  box.git('checkout', '--quiet', '-b', 'side', box.deployed);
  box.git('commit', '--quiet', '--allow-empty', '-m', 'synthetic side');
  box.git('push', '--quiet', box.origin, 'side');
  const bare = path.join(box.app, 'repo.git');
  box.git('init', '--quiet', '--bare', bare);
  box.git(`--git-dir=${bare}`, 'fetch', '--quiet', box.origin, 'side');
  writeFileSync(path.join(box.app, 'DEPLOYED_SHA'), `${box.git('rev-parse', 'side')}\n`);
  await assertStops(box, 'deployed version is not behind main, needs a manual deploy', { curls: 2 });
}));

test('A21 status 3 without a marker records the commit and rolls nothing back', () => withHost({}, async (box) => {
  const result = await tick(box, { STUB_DEPLOY_EXIT: '3' });
  assert.equal(result.code, 1);
  assert.equal(decisions(result).at(-1), `${short(box.tip)} failed before the switch, production unchanged`);
  assert.deepEqual(calls(box, 'rollback.sh'), []);
  assert.equal(failedShas(box), `${box.tip}\n`);
}));

test('A22 a missing tool fails the run', () => withHost({}, async (box) => {
  // A PATH holding only what the script needs, so a system jq cannot be found.
  const tools = path.join(box.dir, 'no-jq');
  mkdirSync(tools);
  for (const tool of ['bash', 'dirname', 'tar', 'id', 'git', 'curl', 'timeout', 'flock']) {
    const real = execFileSync('bash', ['-c', 'command -v "$1"', '_', tool], { env: box.env, encoding: 'utf8' }).trim();
    writeScript(path.join(tools, tool), `#!/bin/sh\nexec "${real}" "$@"\n`);
  }
  const result = await tick(box, { PATH: tools });
  assert.equal(result.code, 1, result.stderr);
  assert.deepEqual(decisions(result), ['missing tool jq']);
  assert.deepEqual(calls(box), []);
}));

test('A23 the newest run decides whatever order GitHub lists them in', async () => {
  const runs = (sha) => [ciRun(sha, { id: 11, conclusion: 'failure' }), ciRun(sha, { id: 10 })];
  for (const order of [(list) => list, (list) => list.reverse()]) {
    await withHost({}, async (box) => {
      answer(box, order(runs(box.tip)));
      await assertStops(box, `CI red for ${short(box.tip)}, not yet`);
    });
  }
});

test('A24 the request is https only, follows no redirect, and git runs locked down', () => withHost({}, async (box) => {
  const result = await tick(box);
  assert.equal(result.code, 0, result.stderr);
  const requests = logged(box, 'curlargs');
  assert.equal(requests.length, 2);
  for (const args of requests) {
    assert.match(args, /--proto =https /);
    assert.doesNotMatch(args, /(^| )(-[a-zA-Z]*L[a-zA-Z]*|--location)( |$)/);
  }
  const remote = logged(box, 'git').filter((line) => !line.startsWith('diff '));
  assert.equal(remote.length, 2);
  for (const line of remote) assert.match(line, / system=1 global=\/dev\/null prompt=0$/);
  // A background git gc started by the fetch must not keep the deploy lock.
  assert.match(remote[1], /^fetch fd9=closed /);
}));

test('A25 a user other than root is refused before any network call', () => withHost({}, async (box) => {
  const result = await tick(box, { STUB_UID: '1000' });
  assert.equal(result.code, 1);
  assert.deepEqual(calls(box), []);
}));

test('A26 a green run without proof that every test shard ran and passed is not deployed', async () => {
  const replaced = (sha, name, changes) => fullJobs(sha).map((each) => (each.name === name ? { ...each, ...changes } : each));
  const without = (sha, name) => fullJobs(sha).filter((each) => each.name !== name);
  const cases = {
    'docs-graded run': (sha) => [job(sha, 'check'), job(sha, 'tests (${{ matrix.shard }}/8)', { conclusion: 'skipped' }), job(sha, 'verify')],
    'shard missing': (sha) => without(sha, 'tests (5/8)'),
    'shard listed twice': (sha) => replaced(sha, 'tests (5/8)', { name: 'tests (4/8)' }),
    'shard skipped': (sha) => replaced(sha, 'tests (2/8)', { conclusion: 'skipped' }),
    'shard failed': (sha) => replaced(sha, 'tests (8/8)', { conclusion: 'failure' }),
    'job of another commit': (sha) => replaced(sha, 'check', { head_sha: 'c'.repeat(40) }),
    'no verify job': (sha) => without(sha, 'verify'),
    'verify failed': (sha) => replaced(sha, 'verify', { conclusion: 'failure' }),
  };
  for (const [name, jobs] of Object.entries(cases)) {
    await withHost({}, async (box) => {
      answerJobs(box, jobs(box.tip));
      await assertStops(box, `CI unproven for ${short(box.tip)}, not yet`, { curls: 2 });
    }).catch((error) => { throw new Error(name, { cause: error }); });
  }
});

test('A27 a job list that is cut short, unreadable or refused is not deployed', async () => {
  await withHost({}, async (box) => {
    answerJobs(box, fullJobs(box.tip), fullJobs(box.tip).length + 1);
    await assertStops(box, `CI unproven for ${short(box.tip)}, not yet`, { curls: 2 });
  });
  await withHost({}, async (box) => {
    writeFileSync(`${box.body}.jobs`, '<html>not json</html>');
    await assertStops(box, `CI unproven for ${short(box.tip)}, not yet`, { curls: 2 });
  });
  for (const [status, line] of [['403', 'GitHub rate limit, not yet'], ['500', 'CI state unknown, not yet']]) {
    await withHost({}, (box) => assertStops(box, line, { extraEnv: { STUB_JOBS_STATUS: status }, curls: 2 }));
  }
  await withHost({}, async (box) => {
    answer(box, [ciRun(box.tip, { id: '10/../x' })]);
    await assertStops(box, `CI invalid for ${short(box.tip)}, not yet`);
  });
});

// --- waiting for a running CI ----------------------------------------------------------------------------------------

const pending = (box) => answer(box, [ciRun(box.tip, { status: 'in_progress', conclusion: null })]);
const waiting = (box, left, state = 'pending') => `CI ${state} for ${short(box.tip)}, asking again in 60 s (${left} left)`;

test('W1 W5 W7 W8 a run that turns green during the wait is deployed, with the lock free while waiting', () => withHost({}, async (box) => {
  writeFileSync(`${box.body}.green`, readFileSync(box.body));
  pending(box);
  const result = await tick(box, { CI_WAITS_LEFT: '3', STUB_ON_SLEEP: 'cp "$STUB_BODY.green" "$STUB_BODY"' });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(decisions(result), [waiting(box, 3), deployingLine(box), `deployed ${short(box.tip)}`]);
  assert.deepEqual(logged(box, 'sleep'), ['sleep 60 fd9=closed lock=unset']);
  const [, incoming] = calls(box, 'host-deploy.sh')[0].split(' ');
  const [first] = readFileSync(path.join(incoming, 'RELEASE_COMMITS'), 'utf8').split('\n');
  assert.equal(first, `${box.tip}\tsynthetic release two`);
  assert.deepEqual(logged(box, 'gh'), []);
}));

test('W2 a run that stays pending gives up after the allowed waits', () => withHost({}, async (box) => {
  pending(box);
  const result = await tick(box, { CI_WAITS_LEFT: '2' });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(decisions(result), [waiting(box, 2), waiting(box, 1), `CI pending for ${short(box.tip)}, not yet`]);
  assert.equal(logged(box, 'sleep').length, 2);
  assert.deepEqual(calls(box, 'host-deploy.sh'), []);
}));

test('W3 the kill switch touched during the wait stops the deploy', () => withHost({}, async (box) => {
  pending(box);
  const result = await tick(box, { CI_WAITS_LEFT: '3', STUB_ON_SLEEP: 'touch "$KILL_SWITCH"' });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(decisions(result), [waiting(box, 3), `off (kill switch ${box.killSwitch})`]);
  assert.deepEqual(calls(box, 'host-deploy.sh'), []);
}));

test('W4 a red run does not wait', () => withHost({}, async (box) => {
  answer(box, [ciRun(box.tip, { conclusion: 'failure' })]);
  await assertStops(box, `CI red for ${short(box.tip)}, not yet`, { extraEnv: { CI_WAITS_LEFT: '3' } });
  assert.deepEqual(logged(box, 'sleep'), []);
}));

test('W6 a dry run does not wait', () => withHost({}, async (box) => {
  pending(box);
  await assertStops(box, `CI pending for ${short(box.tip)}, not yet`, { extraEnv: { CI_WAITS_LEFT: '3', DRY_RUN: '1' } });
  assert.deepEqual(logged(box, 'sleep'), []);
}));

test('W9 a cancelled run is named as cancelled, not red', () => withHost({}, async (box) => {
  answer(box, [ciRun(box.tip, { conclusion: 'cancelled' })]);
  await assertStops(box, `CI cancelled for ${short(box.tip)}, not yet`);
  assert.deepEqual(logged(box, 'sleep'), []);
}));

test('W10 a missing or cancelled run is waited for too', async () => {
  for (const [state, runs] of [['none', () => []], ['cancelled', (box) => [ciRun(box.tip, { conclusion: 'cancelled' })]]]) {
    await withHost({}, async (box) => {
      writeFileSync(`${box.body}.green`, readFileSync(box.body));
      answer(box, runs(box));
      const result = await tick(box, { CI_WAITS_LEFT: '1', STUB_ON_SLEEP: 'cp "$STUB_BODY.green" "$STUB_BODY"' });
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(decisions(result), [waiting(box, 1, state), deployingLine(box), `deployed ${short(box.tip)}`]);
    });
  }
});

test('W11 the wait is 15 times by default, and a number with a leading zero is read as decimal', async () => {
  for (const [given, shown] of [['', '15'], ['08', '08']]) {
    await withHost({}, async (box) => {
      pending(box);
      const result = await tick(box, { CI_WAITS_LEFT: given });
      assert.equal(result.code, 0, result.stderr);
      assert.equal(decisions(result)[0], waiting(box, shown));
      assert.equal(logged(box, 'sleep').length, Number(shown));
    });
  }
});

test('W12 a commit list that cannot be written does not stop the deploy', () => withHost({}, async (box) => {
  const result = await tick(box, { STUB_LOG_FAIL: '1' });
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(decisions(result), [deployingLine(box), `deployed ${short(box.tip)}`]);
}));

test('U1 the units leave at 13:00 and 21:00 IST and no deploy script installs or enables them', () => {
  const read = (name) => readFileSync(path.join(OPS, name), 'utf8');
  const timer = read('auto-deploy.timer');
  assert.deepEqual(timer.match(/^OnCalendar=.*$/gm), ['OnCalendar=*-*-* 13,21:00:00 Asia/Kolkata']);
  assert.match(timer, /^Persistent=true$/m);
  assert.match(timer, /^Unit=auto-deploy\.service$/m);
  assert.match(read('auto-deploy.service'), /^ExecStart=\/opt\/coversaath\/auto-deploy\.sh$/m);
  // The wait for CI is spent from the same limit as the deploy.
  assert.match(read('auto-deploy.service'), /^TimeoutStartSec=2700$/m);
  for (const name of readdirSync(OPS).filter((file) => file.endsWith('.sh'))) {
    assert.doesNotMatch(read(name), /auto-deploy\.(timer|service)\b.*(install|enable)|(install|enable)\b.*auto-deploy\.(timer|service)/, name);
  }
});
