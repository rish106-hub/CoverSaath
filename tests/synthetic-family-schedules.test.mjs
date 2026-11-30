// Guards the 11 synthetic family schedule layouts (scripts/fixtures/synthetic-family-schedules.mjs) and the PDF builder
// (scripts/live-run/build-family-pdfs.mjs): tables parse with tableRows, only allowed fictional names appear, relations
// stay inside the member-relationships vocabulary, and the output is byte-identical across runs.
// Synthetic data only. No provider, no network, no files written (PDFs are rendered in memory).
import test from 'node:test';
import assert from 'node:assert/strict';
import { LAYOUTS } from '../scripts/fixtures/synthetic-family-schedules.mjs';
import { renderLayoutPdf } from '../scripts/live-run/build-family-pdfs.mjs';
import { tableRows } from '../src/features/ai-analysis/eval-extractor.js';
import { MEMBER_RELATIONSHIPS } from '../src/contracts/member-relationships.js';

const ALLOWED_NAMES = new Set([
  'Asha Verma', 'Ravi Verma', 'Kabir Verma', 'Sunita Verma', 'Meera Iyer', 'Arjun Iyer', 'Leela Iyer', 'Farhan Qureshi',
  'Nazia Qureshi', 'Imran Qureshi', 'Gurpreet Sandhu', 'Harjit Sandhu', 'Ananya Das', 'Joydeep Das', 'Paromita Das',
  'Vikram Rao', 'Sneha Rao', 'Tara Rao', 'Biju Thomas', 'Ancy Thomas',
]);
const SURNAME_PATTERN = /\b[A-Z][a-z]+ (?:Verma|Iyer|Qureshi|Sandhu|Das|Rao|Thomas|Sharma|Singh|Kumar|Gupta|Patel|Khan)\b/g;
const allBlocks = layout => layout.pages.flatMap(page => page.blocks);

test('layouts L1 to L11 exist once each, with a synthetic insurer and SYN- policy number', () => {
  assert.deepEqual(LAYOUTS.map(layout => layout.id), Array.from({ length: 11 }, (_, index) => `L${index + 1}`));
  for (const layout of LAYOUTS) {
    assert.match(layout.insurer, /^[A-Za-z ]+-style \(synthetic\)$/);
    const numbers = allBlocks(layout).map(block => block.text.match(/SYN-\d+/)?.[0]).filter(Boolean);
    assert.equal(numbers.length, 1, `${layout.id} policy number`);
    for (const { relation, page, ped } of layout.members) {
      assert.ok(MEMBER_RELATIONSHIPS.includes(relation), `${layout.id} relation ${relation}`);
      assert.ok(layout.pages.some(entry => entry.page === page), `${layout.id} member page ${page}`);
      assert.ok(Array.isArray(ped));
    }
  }
});

test('every table block parses with tableRows into non-empty rows, and fixture text is plain ASCII', () => {
  for (const layout of LAYOUTS) {
    for (const block of allBlocks(layout)) {
      assert.match(block.text, /^[\x20-\x7e]+$/, `${layout.id} ascii`);
      if (block.tag !== 'table') continue;
      const rows = tableRows(block.text);
      assert.ok(rows.length > 0, `${layout.id} has rows`);
      for (const cells of rows) assert.ok(cells.length > 0 && cells.every(cell => cell.length > 0), `${layout.id} cells`);
    }
  }
  const [header, ...rest] = LAYOUTS.find(layout => layout.id === 'L1').pages;
  assert.equal(tableRows(header.blocks.find(block => block.tag === 'table').text)[0][1], 'Insured Name');
  assert.notEqual(tableRows(rest[0].blocks[0].text)[0][1], 'Insured Name', 'L1 page 2 repeats no header');
});

test('layout rules from the T0.2 spec hold: PED, split table, proposer, zero members, image page', () => {
  const byId = id => LAYOUTS.find(layout => layout.id === id);
  assert.deepEqual(byId('L1').members.find(entry => entry.relation === 'mother').ped, ['Diabetes Mellitus']);
  assert.deepEqual([...new Set(byId('L1').members.map(entry => entry.page))], [1, 2]);
  assert.deepEqual(byId('L7').members.map(entry => entry.relation), ['mother', 'father']);
  assert.deepEqual(byId('L9').members.map(entry => entry.relation), ['self', 'spouse', 'other', 'other']);
  assert.equal(byId('L10').members.some(entry => entry.page === 1), false);
  assert.deepEqual(byId('L11').members, []);
});

test('only allowed fictional names appear, in members and in every block text', () => {
  for (const layout of LAYOUTS) {
    for (const { name } of layout.members) assert.ok(ALLOWED_NAMES.has(name), `${layout.id} member ${name}`);
    for (const block of allBlocks(layout)) {
      for (const hit of block.text.match(SURNAME_PATTERN) ?? []) assert.ok(ALLOWED_NAMES.has(hit), `${layout.id} name ${hit}`);
    }
  }
});

test('fixture and PDFs are byte-identical across two runs', async () => {
  const first = JSON.stringify(LAYOUTS);
  const reloaded = (await import(`../scripts/fixtures/synthetic-family-schedules.mjs?again=${Date.now()}`)).LAYOUTS;
  assert.equal(JSON.stringify(reloaded), first);
  for (const layout of LAYOUTS) {
    const one = await renderLayoutPdf(layout);
    const two = await renderLayoutPdf(layout);
    assert.ok(one.length > 0);
    assert.ok(one.equals(two), `${layout.id} pdf bytes differ between runs`);
  }
});
