#!/usr/bin/env node
// Grades the tests a pull request needs by change type: docs (none), targeted (direct and one-hop importer tests), full (everything).
// Why: a docs PR should finish in about a minute and a code PR should run only tests its change can break, while
// high-risk paths (database, security, AI, HTTP, contracts, deploy and image files, CI itself) never skip the full suite.
// Usage: node scripts/ci/select-tests.mjs <file>... | --base <ref> [--list]
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const FULL_SUITE_PATHS = [
  /^src\/backend\/database\//,
  /^src\/backend\/security\//,
  /^src\/features\/ai-analysis\//,
  /^src\/shared\/http\//,
  /^src\/server\//,
  /^src\/contracts\//,
  /^package(-lock)?\.json$/,
  /^\.github\//,
  /^scripts\/ci\//,
  /^ops\//,
  /^docker\//,
  /^Dockerfile$/,
  /^tests\/(helpers|fixtures|support)\//,
];
const NON_CODE_EXTENSION = /\.(txt|png|jpe?g|svg)$/;
const CODE_ROOTS = /^(src|scripts|tests)\//;
const TEST_FILE = /^tests\/.*\.test\.mjs$/;
const SOURCE_ROOTS = ['src', 'scripts', 'tests'];
const IMPORT_SPECIFIER = /(?:import|export)\s[^'"]*?from\s*['"](\.{1,2}\/[^'"]+)['"]|import\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)|import\s*['"](\.{1,2}\/[^'"]+)['"]/g;

function isDocsPath(file) {
  return file.endsWith('.md') || file.startsWith('docs/') || (NON_CODE_EXTENSION.test(file) && !CODE_ROOTS.test(file));
}

function collectModuleFiles(repoRoot) {
  const found = [];
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.m?js$/.test(entry.name)) found.push(full);
    }
  };
  for (const root of SOURCE_ROOTS) walk(path.join(repoRoot, root));
  return found;
}

function buildImportGraph(moduleFiles) {
  const imports = new Map();
  for (const file of moduleFiles) {
    const text = fs.readFileSync(file, 'utf8');
    const targets = new Set();
    for (const match of text.matchAll(IMPORT_SPECIFIER)) {
      targets.add(path.resolve(path.dirname(file), match[1] ?? match[2] ?? match[3]));
    }
    imports.set(file, targets);
  }
  return imports;
}

// Tests that import a changed module directly (depth 1) or import a module that imports it directly (depth 2).
// Why no deeper walk: the full transitive closure of a shared module reached about 200 tests, which defeats grading;
// pushes to main and high-risk paths still run the full suite as the safety net.
function nearbyImporterTests(changedModules, repoRoot) {
  const imports = buildImportGraph(collectModuleFiles(repoRoot));
  const importersOf = (targets) => {
    const found = new Set();
    for (const [file, specifiers] of imports) {
      if ([...specifiers].some((specifier) => targets.has(specifier))) found.add(file);
    }
    return found;
  };
  const changed = new Set(changedModules.map((file) => path.resolve(repoRoot, file)));
  const directImporters = importersOf(changed);
  const oneHopImporters = importersOf(directImporters);
  return [...directImporters, ...oneHopImporters]
    .map((file) => path.relative(repoRoot, file).split(path.sep).join('/'))
    .filter((file) => TEST_FILE.test(file));
}

export function selectTests(changedFiles, repoRoot = process.cwd()) {
  const files = changedFiles.filter(Boolean);
  if (files.length === 0 || files.every(isDocsPath)) return { tier: 'docs', tests: [] };
  if (files.some((file) => FULL_SUITE_PATHS.some((pattern) => pattern.test(file)))) return { tier: 'full', tests: [] };

  const chosen = new Set(files.filter((file) => TEST_FILE.test(file) && fs.existsSync(path.join(repoRoot, file))));
  const changedModules = files.filter((file) => /^(src|scripts)\//.test(file));
  for (const test of nearbyImporterTests(changedModules, repoRoot)) chosen.add(test);
  return { tier: 'targeted', tests: [...chosen].sort() };
}

function parseArguments(argv) {
  const options = { list: false, base: null, files: [] };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--list') options.list = true;
    else if (argv[index] === '--base') options.base = argv[++index];
    else options.files.push(argv[index]);
  }
  return options;
}

function main() {
  const options = parseArguments(process.argv.slice(2));
  const repoRoot = process.cwd();
  const changedFiles = options.base
    ? execFileSync('git', ['diff', '--name-only', `${options.base}...HEAD`], { cwd: repoRoot, encoding: 'utf8' }).split('\n')
    : options.files;
  const selection = selectTests(changedFiles, repoRoot);
  if (!options.list) {
    console.log(JSON.stringify(selection));
    return;
  }
  if (selection.tier === 'full') console.log('tests/*.test.mjs tests/evals/*.test.mjs');
  else if (selection.tests.length === 0) console.error('no tests selected');
  else console.log(selection.tests.join(' '));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
