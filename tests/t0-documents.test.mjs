// Tests the synthetic T0 journey documents: product identity comes from PRODUCT_SCHEDULES, PDFs are small, deterministic,
// carry the synthetic banner and hold no long digit runs that could pass for real identifiers.
import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { renderLayoutPdf, SYNTHETIC_BANNER } from '../scripts/live-run/build-family-pdfs.mjs';
import { PRODUCT_SCHEDULES } from '../scripts/fixtures/synthetic-product-schedules.mjs';
import {
  PARENTS_SCHEDULE, SECOND_SCHEDULE, FAMILY_SCHEDULE, ECARD_MOTHER, T0_LAYOUTS,
} from '../scripts/fixtures/synthetic-t0-documents.mjs';

const P1 = PRODUCT_SCHEDULES.find(entry => entry.id === 'P1');
const P3 = PRODUCT_SCHEDULES.find(entry => entry.id === 'P3');
const MAX_PDF_BYTES = 4 * 1024 * 1024;

// pdf-lib deflates page content streams and writes text as hex strings, so the banner is looked up as hex after inflating.
function inflatedContentText(bytes) {
  const raw = bytes.toString('latin1');
  let text = '';
  for (const match of raw.matchAll(/stream\r?\n/g)) {
    const start = match.index + match[0].length;
    const end = raw.indexOf('endstream', start);
    try { text += inflateSync(bytes.subarray(start, end)).toString('latin1'); } catch { /* not a deflated stream */ }
  }
  return text;
}
const toHex = value => Buffer.from(value, 'latin1').toString('hex').toUpperCase();

test('t0 layouts are the four pinned documents', () => {
  assert.deepEqual(T0_LAYOUTS.map(layout => layout.id), ['t0-parents', 't0-second', 't0-family', 't0-ecard-mother']);
});

test('product identity comes from PRODUCT_SCHEDULES', () => {
  for (const layout of [PARENTS_SCHEDULE, ECARD_MOTHER]) {
    assert.equal(layout.uin, P1.uin);
    assert.equal(layout.insurer, P1.insurer);
    assert.equal(layout.product, P1.product);
  }
  for (const layout of [SECOND_SCHEDULE, FAMILY_SCHEDULE]) {
    assert.equal(layout.uin, P3.uin);
    assert.equal(layout.insurer, P3.insurer);
    assert.equal(layout.product, P3.product);
  }
  assert.deepEqual(SECOND_SCHEDULE.pages[0].blocks, P3.pages[0].blocks);
});

test('pinned lines for parents, family and e-card', () => {
  assert.equal(PARENTS_SCHEDULE.lines.length, 12);
  assert.ok(PARENTS_SCHEDULE.lines.includes('Insured members: Synthetic Mother (Mother, 64), Synthetic Father (Father, 67)'));
  assert.ok(PARENTS_SCHEDULE.lines.includes('Pre-existing: Synthetic Mother - Diabetes Mellitus'));
  assert.ok(FAMILY_SCHEDULE.lines.includes('Policy number: SYN/2026/003888'));
  assert.ok(FAMILY_SCHEDULE.lines.includes('Sum insured: Rs. 10,00,000'));
  assert.ok(FAMILY_SCHEDULE.lines.includes('Insured members: Synthetic Owner (Self, 36), Synthetic Spouse (Spouse, 34), Synthetic Child (Son, 6)'));
  assert.deepEqual(ECARD_MOTHER.lines.slice(1), [
    `Health Card - ${P1.product}`, 'Member: Synthetic Mother', 'Member ID: SYN-EC-0001',
    'Policy number: SYN/2026/001888', 'Valid: 01/11/2026 to 31/10/2027', 'Helpline: +91 90000 00002',
  ]);
});

test('each PDF is under 4 MB, carries the banner and renders byte-identically twice', async () => {
  assert.ok(SYNTHETIC_BANNER.length > 0);
  for (const layout of T0_LAYOUTS) {
    const first = await renderLayoutPdf(layout);
    const second = await renderLayoutPdf(layout);
    assert.ok(first.length < MAX_PDF_BYTES, layout.id);
    assert.ok(first.equals(second), `${layout.id} render is not deterministic`);
    assert.ok(first.subarray(0, 5).toString() === '%PDF-', layout.id);
    assert.ok(inflatedContentText(first).includes(toHex(SYNTHETIC_BANNER)), `${layout.id} has no banner text`);
  }
});

test('no run of 10 or more digits outside the UIN and policy number lines', () => {
  for (const layout of T0_LAYOUTS) {
    for (const line of layout.lines) {
      if (line.startsWith('UIN:') || line.startsWith('Policy number:')) continue;
      assert.doesNotMatch(line, /\d{10}/, `${layout.id}: ${line}`);
    }
  }
});
