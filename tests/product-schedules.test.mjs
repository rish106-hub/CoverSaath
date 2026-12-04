// Guards the five synthetic product schedules (scripts/fixtures/synthetic-product-schedules.mjs) and their PDF builder
// (scripts/live-run/build-product-schedules.mjs): each renders, carries the SYNTHETIC banner, prints exactly its own UIN, and
// holds no personal-data shape beyond the fixed synthetic labels. PDFs are rendered in memory; no provider, no network, no files written.
import test from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { PDFDocument } from 'pdf-lib';
import { PRODUCT_SCHEDULES } from '../scripts/fixtures/synthetic-product-schedules.mjs';
import { renderLayoutPdf, SYNTHETIC_BANNER } from '../scripts/live-run/build-family-pdfs.mjs';

const EXPECTED_UINS = ['SHAHLIP26048V032526', 'BAJHLIP26073V082526', 'NBHHLIP26050V042526', 'ICIHLIP27061V012627', 'RSAHLIP25006V012425'];
const UIN_SHAPE = /\b[A-Z]{3}HLIP\d{5}V\d{6}\b/g;
const textOf = schedule => schedule.pages.flatMap(page => page.blocks.map(block => block.text)).join('\n');

test('five products P1 to P5 with the pinned UINs and a catalog insurer name', () => {
  assert.deepEqual(PRODUCT_SCHEDULES.map(schedule => schedule.id), ['P1', 'P2', 'P3', 'P4', 'P5']);
  assert.deepEqual(PRODUCT_SCHEDULES.map(schedule => schedule.uin), EXPECTED_UINS);
  for (const schedule of PRODUCT_SCHEDULES) {
    assert.ok(schedule.insurer.length > 10 && schedule.product.length > 2, schedule.id);
    assert.ok(textOf(schedule).includes(schedule.insurer), `${schedule.id} prints the insurer legal name`);
  }
});

test('each schedule prints exactly its own UIN, once, and the product name', () => {
  for (const schedule of PRODUCT_SCHEDULES) {
    const text = textOf(schedule);
    assert.deepEqual(text.match(UIN_SHAPE), [schedule.uin], `${schedule.id} UIN`);
    assert.ok(text.includes(`Policy Schedule - ${schedule.product}`), `${schedule.id} product line`);
  }
});

test('members, sum insured and plan follow the pinned schedule; only Bajaj prints a plan', () => {
  for (const schedule of PRODUCT_SCHEDULES) {
    const text = textOf(schedule);
    assert.ok(text.includes('Insured members: Synthetic Owner (Self, 34), Synthetic Spouse (Spouse, 32)'), `${schedule.id} members`);
    assert.ok(text.includes('Sum insured: Rs. 10,00,000'), `${schedule.id} sum insured`);
    assert.equal(/^Plan: /m.test(text), schedule.id === 'P2', `${schedule.id} plan line`);
  }
  assert.ok(textOf(PRODUCT_SCHEDULES[1]).includes('Plan: Silver'));
});

test('no personal-data shape: ASCII text, example.invalid e-mail only, one synthetic phone, no other digit runs of 10+', () => {
  for (const schedule of PRODUCT_SCHEDULES) {
    const text = textOf(schedule);
    assert.match(text, /^[\x20-\x7e\n]+$/, `${schedule.id} ascii`);
    const emails = text.match(/[\w.+-]+@[\w.-]+/g) ?? [];
    assert.deepEqual(emails.filter(email => !email.endsWith('@example.invalid')), [], `${schedule.id} email domain`);
    assert.equal(emails.length, 1);
    const withoutKnown = text.replace(/\+91 90000 00001/g, '').replace(UIN_SHAPE, '');
    assert.equal(/\d{10,}/.test(withoutKnown.replace(/[\s,]/g, ' ')), false, `${schedule.id} long digit run`);
    const names = [...text.matchAll(/(?:Policyholder: |\(Self, 34\), )?\b(Synthetic [A-Z][a-z]+)\b/g)].map(match => match[1]);
    assert.ok(names.every(name => ['Synthetic Owner', 'Synthetic Spouse'].includes(name)), `${schedule.id} names ${names}`);
  }
});

// Text drawn by pdf-lib sits in Flate-compressed content streams as hex strings ("<48656c6c6f> Tj"); decode them back to lines.
function drawnText(pdfBytes) {
  const raw = pdfBytes.toString('latin1');
  const lines = [];
  for (const match of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let content;
    try { content = inflateSync(Buffer.from(match[1], 'latin1')).toString('latin1'); } catch { continue; }
    for (const hex of content.matchAll(/<([0-9a-fA-F]+)>\s*Tj/g)) lines.push(Buffer.from(hex[1], 'hex').toString('latin1'));
  }
  return lines;
}

test('each schedule renders to a one-page PDF, byte-identical across runs, with the banner and its UIN drawn', async () => {
  for (const schedule of PRODUCT_SCHEDULES) {
    const one = await renderLayoutPdf(schedule);
    const two = await renderLayoutPdf(schedule);
    assert.ok(one.equals(two), `${schedule.id} bytes differ between runs`);
    assert.equal(one.subarray(0, 5).toString(), '%PDF-');
    assert.equal((await PDFDocument.load(one)).getPageCount(), 1);
    const drawn = drawnText(one);
    assert.ok(drawn.includes(SYNTHETIC_BANNER), `${schedule.id} banner drawn`);
    assert.ok(drawn.includes(`UIN: ${schedule.uin}`), `${schedule.id} UIN drawn`);
    assert.equal(drawn.filter(line => /\b[A-Z]{3}HLIP\d{5}V\d{6}\b/.test(line)).length, 1, `${schedule.id} one UIN line in the PDF`);
  }
});
