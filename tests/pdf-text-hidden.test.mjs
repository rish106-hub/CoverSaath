// Hidden-text rows for the PDF text extractor (WS5 E:B1): text a reader cannot see must never come back as established
// text, and ordinary insurer layouts must still read. Rows D, R, C, X come from tests/support/hidden-text-fixtures.mjs;
// V rows pin the exported constants and the sandbox; U rows compare the branch with the origin/main extractor.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PDF_TEXT_EXTRACTOR_VERSION, PDF_TEXT_VISIBILITY_REASONS, extractPdfPageTexts } from '../src/features/input/pdf-text-extraction.js';
import { createSandboxedPdfTextExtractor } from '../src/features/input/sandboxed-pdf-text.js';
import { FIXTURES, ROUND_ONE_FIXTURES, build } from './support/hidden-text-fixtures.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const collapse = text => text.replace(/\s+/g, ' ').trim();
const HIDDEN_RUNS = ['Room rent actuals', 'HIDDEN HEADING'];
const built = new Map();
const pdfFor = async (id, opts) => {
  if (!built.has(id)) built.set(id, await build(opts));
  return built.get(id);
};

for (const [id, kind, description, opts, expected] of FIXTURES) {
  test(`${id} ${kind}: ${description}`, async () => {
    const result = await extractPdfPageTexts(await pdfFor(id, opts));
    const page = result.pages[0];
    if (expected.reason) {
      assert.equal(page.status, 'unestablished', JSON.stringify(page));
      assert.equal(page.reason, expected.reason);
      return;
    }
    assert.equal(page.status, 'established', JSON.stringify(page));
    assert.equal(collapse(page.text), collapse(expected.text));
    if (kind === 'drop') for (const run of HIDDEN_RUNS) assert.equal(page.text.includes(run), false, `${run} must be absent`);
  });
}

test('V1 extractor version is v2', () => {
  assert.equal(PDF_TEXT_EXTRACTOR_VERSION, 'pdf-content-text/v2');
});

test('V2 visibility reasons are a frozen closed list', () => {
  assert.deepEqual([...PDF_TEXT_VISIBILITY_REASONS], ['text_too_small', 'text_low_contrast', 'text_covered', 'text_background_unresolved', 'text_colour_unresolved', 'font_type_three', 'extgstate_font', 'extgstate_transfer', 'extgstate_missing', 'vertical_writing_unsupported', 'page_box_invalid', 'annotation_unreadable']);
  assert.equal(Object.isFrozen(PDF_TEXT_VISIBILITY_REASONS), true);
});

test('V3 every reason is a short lowercase code, so the sandbox validator accepts it', async () => {
  const strict = /^[a-z_]{1,40}$/;
  for (const reason of PDF_TEXT_VISIBILITY_REASONS) assert.match(reason, strict, reason);
  for (const [id, kind, , opts] of FIXTURES) {
    if (kind !== 'drop' && kind !== 'cost') continue;
    const result = await extractPdfPageTexts(await pdfFor(id, opts));
    for (const page of result.pages) if (page.reason !== undefined) assert.match(page.reason, strict, id);
  }
});

test('V4 no sibling visibility file and the sandbox children are untouched', t => {
  assert.equal(existsSync(join(repoRoot, 'src/features/input/pdf-text-visibility.js')), false);
  try { execFileSync('git', ['rev-parse', '--verify', '--quiet', 'origin/main'], { cwd: repoRoot, stdio: 'ignore' }); } catch { t.skip('origin/main not available'); return; }
  // Git itself failing while origin/main exists is a test failure, not a skip.
  const changed = execFileSync('git', ['diff', '--name-only', 'origin/main'], { cwd: repoRoot, encoding: 'utf8' }).split('\n');
  assert.equal(changed.includes('src/features/input/sandboxed-pdf-text.js'), false);
  assert.equal(changed.includes('src/features/input/sandboxed-pdf-upload-checks.js'), false);
});

test('V5 the sandboxed child returns the in-process result for hidden and ordinary text', async () => {
  const extractor = createSandboxedPdfTextExtractor();
  for (const id of ['D10', 'R01']) {
    const opts = FIXTURES.find(row => row[0] === id)[3];
    const bytes = await pdfFor(id, opts);
    const inProcess = JSON.parse(JSON.stringify(await extractPdfPageTexts(bytes)));
    const viaChild = JSON.parse(JSON.stringify(await extractor.extract(bytes)));
    assert.deepEqual(viaChild, inProcess, id);
  }
});

// ---- U rows: branch against the origin/main extractor ----------------------------------------------------------------------
async function loadBaseExtractor(t) {
  let source;
  try { source = execFileSync('git', ['show', 'origin/main:src/features/input/pdf-text-extraction.js'], { cwd: repoRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); } catch { t.skip('origin/main not available'); return null; }
  // Under the repo root so that `pdf-lib` resolves from the copy.
  const dir = join(repoRoot, 'node_modules/.cache/ws5-base');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'pdf-text-extraction.js');
  writeFileSync(file, source);
  return import(pathToFileURL(file).href);
}

const demoDir = join(repoRoot, 'tests/fixtures/demo');
const demoPdfs = () => readdirSync(demoDir).filter(name => name.endsWith('.pdf')).sort();
const lineSet = text => new Set(text.split('\n').map(collapse).filter(Boolean));

test('U2 the branch never reveals a page or a text line the base extractor did not read', async t => {
  const base = await loadBaseExtractor(t);
  if (!base) return;
  const inputs = [];
  for (const [id, , , opts] of FIXTURES) inputs.push([id, await pdfFor(id, opts)]);
  for (const name of demoPdfs()) inputs.push([name, readFileSync(join(demoDir, name))]);
  const hits = [];
  for (const [label, bytes] of inputs) {
    const before = await base.extractPdfPageTexts(bytes);
    const after = await extractPdfPageTexts(bytes);
    after.pages.forEach((page, index) => {
      const old = before.pages[index];
      if (page.status === 'established' && old?.status !== 'established') hits.push(`${label} page ${index + 1}: revealed`);
      if (page.status === 'established' && old?.status === 'established') {
        // A line cut short by a dropped glyph run (D25, D26, D36, D51) is a piece of a base line, never new text.
        const oldLines = [...lineSet(old.text)];
        for (const line of lineSet(page.text)) if (!oldLines.some(oldLine => oldLine.includes(line))) hits.push(`${label} page ${index + 1}: new line "${line}"`);
      }
    });
  }
  assert.deepEqual(hits, []);
});

test('U3 the demo PDFs extract byte-identical text on base and branch', async t => {
  const base = await loadBaseExtractor(t);
  if (!base) return;
  const names = demoPdfs();
  assert.equal(names.length, 7);
  const differences = [];
  for (const name of names) {
    const bytes = readFileSync(join(demoDir, name));
    const before = await base.extractPdfPageTexts(bytes);
    const after = await extractPdfPageTexts(bytes);
    const textOf = result => JSON.stringify(result.pages.map(page => [page.status, page.status === 'established' ? page.text : page.reason]));
    if (textOf(before) !== textOf(after)) differences.push(name);
  }
  assert.deepEqual(differences, []);
});

test('V6 a Type3 font page comes back from the sandboxed child as unestablished, not a failed extraction', async () => {
  const bytes = await pdfFor('D28', FIXTURES.find(row => row[0] === 'D28')[3]);
  const result = await createSandboxedPdfTextExtractor().extract(bytes);
  assert.equal(result.pages[0].status, 'unestablished');
  assert.equal(result.pages[0].reason, 'font_type_three');
});

test('V7 the sandboxed child returns the in-process page status and reason for every producible visibility reason', async () => {
  const extractor = createSandboxedPdfTextExtractor();
  const seen = new Set();
  for (const [id, kind, , opts] of FIXTURES) {
    if (kind !== 'drop' && kind !== 'cost') continue;
    const bytes = await pdfFor(id, opts);
    const inProcess = (await extractPdfPageTexts(bytes)).pages[0];
    if (inProcess.status !== 'unestablished' || !PDF_TEXT_VISIBILITY_REASONS.includes(inProcess.reason) || seen.has(inProcess.reason)) continue;
    seen.add(inProcess.reason);
    const viaChild = (await extractor.extract(bytes)).pages[0];
    assert.deepEqual({ status: viaChild.status, reason: viaChild.reason }, { status: inProcess.status, reason: inProcess.reason }, id);
  }
  assert.ok(seen.size >= 6, [...seen].join(','));
  process.stderr.write(`V7 reasons covered: ${[...seen].join(' ')}\n`);
});

// ---- Fix round 1 rows: operand shapes, per-point covers, annotations, form boxes, NaN, work bounds -----------------------------
for (const [id, kind, description, opts, expected] of ROUND_ONE_FIXTURES) {
  test(`${id} ${kind}: ${description}`, async () => {
    const bytes = await build(opts);
    const startedAt = Date.now();
    const page = (await extractPdfPageTexts(bytes)).pages[0];
    const elapsedMs = Date.now() - startedAt;
    if (expected.maxMs) {
      process.stderr.write(`${id}: ${elapsedMs} ms, ${page.status} ${page.reason ?? ''}\n`);
      assert.ok(elapsedMs < expected.maxMs, `${id} took ${elapsedMs} ms`);
    }
    if (expected.reason) {
      assert.equal(page.status, 'unestablished', JSON.stringify(page).slice(0, 200));
      assert.equal(page.reason, expected.reason);
    } else if (expected.unestablished) {
      assert.equal(page.status, 'unestablished', JSON.stringify(page).slice(0, 200));
    } else {
      assert.equal(page.status, 'established', JSON.stringify(page).slice(0, 200));
      assert.equal(collapse(page.text), collapse(expected.text));
    }
  });
}
