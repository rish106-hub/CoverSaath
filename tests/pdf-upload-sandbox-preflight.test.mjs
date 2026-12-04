// Preflight for local runs (no database). The PDF sanitiser and insurance-gate children run under the Node permission model
// with read grants on the real pdf-lib path (src/features/input/sandboxed-pdf-upload-checks.js). When node_modules is a
// symlink (a linked worktree), the child resolves pdf-lib through the link path, is denied, and every PDF upload answers
// 422 PDF_INSPECTION_FAILED, so about 316 database tests fail for one setup reason. This file names that reason once.
// Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { lstatSync } from 'node:fs';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { createSandboxedInsuranceGate } from '../src/features/input/sandboxed-pdf-upload-checks.js';

const FIX = 'replace it with a real copy: rm node_modules && cp -cR <main checkout>/node_modules node_modules (or npm ci)';

test('preflight: node_modules is a real directory, not a symlink', () => {
  const linked = lstatSync(new URL('../node_modules', import.meta.url)).isSymbolicLink();
  assert.equal(linked, false, `node_modules is a symlink; the PDF upload sandbox cannot load pdf-lib through it. ${FIX}`);
});

test('preflight: the sandboxed insurance gate loads pdf-lib and reads a synthetic text PDF', async t => {
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.Helvetica);
  document.addPage().drawText('SYNTHETIC policy schedule: sum insured, premium, insurer, claims, exclusions.', { x: 20, y: 700, size: 10, font });
  const bytes = await document.save();
  const gate = createSandboxedInsuranceGate();
  t.after(() => gate.close());
  let verdict;
  try {
    verdict = await gate.assess(bytes);
  } catch (error) {
    assert.fail(`the sandboxed insurance gate failed (${error?.code}); PDF uploads will answer 422. If node_modules is a symlink, ${FIX}`);
  }
  assert.equal(verdict, 'insurance');
});
