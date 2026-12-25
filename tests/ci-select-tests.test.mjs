// Tests for scripts/ci/select-tests.mjs: the pull request test grader (docs, targeted, full).
// Why: a wrong grade either wastes CI time or lets a risky change skip the suite, so every tier has a pinned row.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { selectTests } from '../scripts/ci/select-tests.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('docs-only change selects the docs tier and no tests', () => {
  const selection = selectTests(['docs/STATE.md', 'README.md'], repoRoot);
  assert.equal(selection.tier, 'docs');
  assert.deepEqual(selection.tests, []);
});

test('source change selects its importer tests and skips unrelated tests', () => {
  const selection = selectTests(['src/features/insurance-rules/verdict-question.js'], repoRoot);
  assert.equal(selection.tier, 'targeted');
  assert.ok(selection.tests.includes('tests/verdict-question.test.mjs'));
  assert.ok(!selection.tests.includes('tests/answer-card.test.mjs'));
});

test('migration change selects the full tier', () => {
  const selection = selectTests(['src/backend/database/postgres/migrations/083_insurer_replies.sql'], repoRoot);
  assert.equal(selection.tier, 'full');
  assert.deepEqual(selection.tests, []);
});

test('lockfile change selects the full tier', () => {
  assert.equal(selectTests(['package-lock.json'], repoRoot).tier, 'full');
});

test('workflow and grader changes select the full tier', () => {
  assert.equal(selectTests(['.github/workflows/ci.yml'], repoRoot).tier, 'full');
  assert.equal(selectTests(['scripts/ci/select-tests.mjs'], repoRoot).tier, 'full');
});

// Why: no test imports a shell script or a Dockerfile, so a targeted grade would select nothing for them.
test('deploy script and image changes select the full tier', () => {
  for (const file of ['ops/aws/deploy-lib.sh', 'ops/aws/smoke.sh', 'docker/entrypoint.sh', 'Dockerfile']) {
    assert.equal(selectTests([file], repoRoot).tier, 'full', file);
  }
});

test('a note under ops stays in the docs tier', () => {
  assert.equal(selectTests(['ops/aws/README.md'], repoRoot).tier, 'docs');
});

test('a changed test file selects itself', () => {
  const selection = selectTests(['tests/eval-v08-scorer.test.mjs'], repoRoot);
  assert.equal(selection.tier, 'targeted');
  assert.ok(selection.tests.includes('tests/eval-v08-scorer.test.mjs'));
});

test('a changed script selects the tests that import it', () => {
  const selection = selectTests(['scripts/live-run/v08-score.mjs'], repoRoot);
  assert.equal(selection.tier, 'targeted');
  assert.ok(selection.tests.includes('tests/eval-v08-scorer.test.mjs'));
});

test('a high-risk path wins over docs files in the same change', () => {
  assert.equal(selectTests(['README.md', 'src/server/server.js'], repoRoot).tier, 'full');
});

test('an empty change list selects the docs tier', () => {
  assert.equal(selectTests([], repoRoot).tier, 'docs');
});

test('a widely imported module stays under 60 targeted tests', () => {
  const selection = selectTests(['src/features/insurance-rules/verdict-question.js'], repoRoot);
  assert.equal(selection.tier, 'targeted');
  assert.ok(selection.tests.length < 60, `selected ${selection.tests.length} tests`);
  assert.ok(selection.tests.includes('tests/verdict-question.test.mjs'));
});

test('the CI workflow grades pull requests only, so every push to main runs the full suite', () => {
  const workflow = readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
  const start = workflow.indexOf('- name: Grade the change');
  const step = workflow.slice(start, workflow.indexOf('>> "$GITHUB_OUTPUT"', start));
  assert.match(step, /tier=full\n/);
  // A docs commit on top of a red one must not turn main green, so the grader has no branch for a push.
  assert.deepEqual(step.match(/"\$EVENT" = \w+/g), ['"$EVENT" = pull_request']);
});

const workflowText = () => readFileSync(path.join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');

// Returns the shell script of one named ci.yml step, so the tests run what CI runs rather than a copy of it.
function workflowStepScript(stepName) {
  const lines = workflowText().split('\n');
  const named = lines.findIndex((line) => line.trim() === `- name: ${stepName}`);
  assert.ok(named >= 0, `step not found: ${stepName}`);
  const start = lines.findIndex((line, index) => index > named && line.trim() === 'run: |') + 1;
  const indent = lines[start].search(/\S/);
  const end = lines.findIndex((line, index) => index >= start && line.trim() !== '' && line.search(/\S/) < indent);
  return lines.slice(start, end < 0 ? lines.length : end).map((line) => line.slice(indent)).join('\n');
}

// `bash -e` is what GitHub uses for a run step that names no shell.
function runStep(stepName, env, cwd = repoRoot) {
  return spawnSync('bash', ['-e', '-c', workflowStepScript(stepName)], { cwd, env: { ...process.env, ...env }, encoding: 'utf8' });
}

// Runs the grading step in a throwaway repository whose tip is a merge commit that changes docs only.
function gradeDocsOnlyMerge({ fullSuite, event }) {
  const sandbox = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'ci-grade-')));
  try {
    const repo = path.join(sandbox, 'repo');
    mkdirSync(path.join(repo, 'scripts', 'ci'), { recursive: true });
    mkdirSync(path.join(repo, 'docs'));
    const git = (...args) => execFileSync(
      'git',
      ['-c', 'user.name=ci-test', '-c', 'user.email=ci-test@example.invalid', '-c', 'commit.gpgsign=false', ...args],
      { cwd: repo, encoding: 'utf8' },
    ).trim();
    git('init', '-q', '-b', 'main');
    copyFileSync(path.join(repoRoot, 'scripts', 'ci', 'select-tests.mjs'), path.join(repo, 'scripts', 'ci', 'select-tests.mjs'));
    git('add', '.');
    git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'change');
    writeFileSync(path.join(repo, 'docs', 'note.md'), 'note\n');
    git('add', '.');
    git('commit', '-q', '-m', 'docs');
    git('checkout', '-q', 'main');
    git('merge', '-q', '--no-ff', '-m', 'merge', 'change');
    const outputFile = path.join(sandbox, 'github-output');
    const run = runStep('Grade the change', {
      FULL_SUITE: fullSuite, EVENT: event, BASE_SHA: git('rev-parse', 'HEAD^1'), GITHUB_OUTPUT: outputFile,
    }, repo);
    assert.equal(run.status, 0, run.stderr);
    return Object.fromEntries(readFileSync(outputFile, 'utf8').trim().split('\n').map((line) => line.split('=')));
  } finally {
    rmSync(sandbox, { recursive: true, force: true });
  }
}

test('the full-suite label grades a docs-only pull request as full', () => {
  const outputs = gradeDocsOnlyMerge({ fullSuite: 'true', event: 'pull_request' });
  assert.deepEqual(outputs, { tier: 'full', tests: '[]', code: 'true' });
});

// The grading step reads the diff with mapfile, which the bash 3.2 shipped with macOS does not have.
const lacksMapfile = spawnSync('bash', ['-c', 'type mapfile']).status !== 0;

test('a docs-only pull request without the label keeps the docs tier', {
  skip: lacksMapfile && 'bash has no mapfile (macOS bash 3.2); CI runs this row',
}, () => {
  assert.equal(gradeDocsOnlyMerge({ fullSuite: 'false', event: 'pull_request' }).tier, 'docs');
});

test('a push without the label is graded full', () => {
  assert.equal(gradeDocsOnlyMerge({ fullSuite: 'false', event: 'push' }).tier, 'full');
});

test('verify passes a full tier only when the shards passed', () => {
  const verify = (testsResult) => runStep('Require every job the tier needs to pass', {
    CHANGES: 'success', TIER: 'full', TESTS: testsResult, TARGETED: 'skipped', STATIC: 'success',
  }).status;
  assert.equal(verify('success'), 0);
  for (const result of ['failure', 'cancelled', 'skipped']) assert.equal(verify(result), 1, result);
});

test('the CI workflow pins the label trigger, run cancelling and shard count', () => {
  const workflow = workflowText();
  assert.match(workflow, /^ {4}types: \[opened, synchronize, reopened, labeled\]$/m);
  assert.match(workflow, /^ {10}FULL_SUITE: \$\{\{ contains\(github\.event\.pull_request\.labels\.\*\.name, 'full-suite'\) \}\}$/m);
  assert.match(workflow, /^ {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \|\| github\.run_attempt == 1 \}\}$/m);
  assert.match(workflow, /^ {8}shard: \[1, 2, 3, 4, 5, 6, 7, 8\]$/m);
});
