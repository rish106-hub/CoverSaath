// Tests for scripts/ci/select-tests.mjs: the pull request test grader (docs, targeted, full).
// Why: a wrong grade either wastes CI time or lets a risky change skip the suite, so every tier has a pinned row.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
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
