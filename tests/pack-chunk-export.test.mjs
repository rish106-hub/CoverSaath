import test from 'node:test';
import assert from 'node:assert/strict';
import { chunkExport } from '../src/backend/services/holding-product-service.js';
import { insurerPackWindows } from '../src/backend/services/policy-evidence-service.js';

// B3: pack chunks never cut mid-word. Synthetic text only.
const pagesOf = text => [{ documentId: 'd', sourcePages: [{ pageNumber: 1, text }] }];
const squash = s => s.replace(/\s+/g, '');
const sentences = n => Array.from({ length: n }, (_, i) => `Clause ${i} says the insurer pays recipient(s)/beneficiary(s) amounts for covered treatment.`).join(' ');

test('B3: sentence text splits at sentence ends, loses nothing, never mid-word', () => {
  const text = sentences(40).slice(0, 2600);
  const chunks = chunkExport(pagesOf(text));
  assert.ok(chunks.length >= 2);
  for (const c of chunks) assert.ok(c.text.length <= 1200);
  assert.equal(squash(chunks.map(c => c.text).join('')), squash(text));
  for (const c of chunks.slice(0, -1)) assert.match(c.text, /[.\w)]$/);
  const words = new Set(text.split(/\s+/));
  for (const c of chunks) for (const w of c.text.split(/\s+/)) assert.ok(words.has(w), `fragment ${w}`);
});

test('B3: offset 1200 mid-word keeps the word whole', () => {
  const head = `${'word '.repeat(238)}`; // 1190 chars
  const text = `${head}Policyholder(s) continue to pay. ${'tail '.repeat(40)}`;
  assert.equal(text.slice(1190, 1210).includes('Policyholder'), true);
  const chunks = chunkExport(pagesOf(text));
  assert.ok(chunks[0].text.endsWith('word'));
  assert.ok(chunks[1].text.startsWith('Policyholder(s)'));
  assert.equal(squash(chunks.map(c => c.text).join('')), squash(text));
});

test('B3: no sentence end still splits at whitespace', () => {
  const text = 'alpha beta gamma delta '.repeat(150);
  const chunks = chunkExport(pagesOf(text));
  assert.ok(chunks.length >= 3);
  for (const c of chunks) assert.ok(/^(alpha|beta|gamma|delta)/.test(c.text) && /(alpha|beta|gamma|delta)$/.test(c.text));
  assert.equal(squash(chunks.map(c => c.text).join('')), squash(text));
});

test('B3: a 1500-char single token hard-cuts', () => {
  const text = 'x'.repeat(1500);
  const chunks = chunkExport(pagesOf(text));
  assert.equal(chunks.length, 2);
  assert.equal(chunks.map(c => c.text).join(''), text);
});

test('B3: insurerPackWindows yields no partial word from the new chunks', () => {
  const text = sentences(40).slice(0, 2600);
  const chunks = chunkExport(pagesOf(text));
  const sha = 'a'.repeat(64);
  const body = { documents: [{ documentId: 'd', pages: [{ pageNumber: 1, pageSha256: sha }] }], chunks };
  const hits = insurerPackWindows({ body, match: () => true, limit: 1000 });
  assert.ok(hits.length > 0);
  const words = new Set(text.split(/\s+/));
  for (const h of hits) for (const w of h.line.split(/\s+/)) assert.ok(words.has(w), `fragment ${w}`);
});

test('abbreviations: no cut after Rs., No., Sec.', () => {
  for (const [abbr, rest] of [['Rs.', '5,00,000'], ['No.', '3 applies'], ['Sec.', '4 applies']]) {
    const lead = 'word '.repeat(210); // 1050 chars, past a third of the window
    const text = `${lead}Sum insured is ${abbr} ${rest} for all covered treatment. ${'tail '.repeat(60)}`;
    const cutAt = text.indexOf(`${abbr} ${rest}`) + abbr.length;
    assert.ok(cutAt > 1050 && cutAt < 1200);
    const chunks = chunkExport(pagesOf(text));
    const hit = chunks.find(c => c.text.includes(abbr));
    assert.ok(hit.text.includes(`${abbr} ${rest}`), `${abbr} stays with its number`);
    assert.equal(squash(chunks.map(c => c.text).join('')), squash(text));
  }
});

test('chunker version is exported so stale cached exports re-pull', async () => {
  const { CHUNKER_VERSION } = await import('../src/backend/services/holding-product-service.js');
  assert.ok(Number.isInteger(CHUNKER_VERSION) && CHUNKER_VERSION >= 2);
});

test('B3: list labels and short heading colons never end a chunk window', () => {
  const filler = 'Clause text says the insurer pays amounts for covered treatment. ';
  const head = filler.repeat(17).trimEnd();
  const run = 'Sum insured of 10 lakh applies to every claim in the policy year without any deduction and '.repeat(4).trim();
  for (const label of ['e.', 'iv.', '4.', '(a)', 'Section 3:']) {
    const text = `${head}${label.endsWith(':') ? '\n' : ' '}${label} ${run} Another sentence ends here.`;
    const chunks = chunkExport(pagesOf(text));
    assert.ok(chunks.length >= 2);
    for (const c of chunks) assert.ok(!(c.text === label || /(^|\s)$/.test(c.text.slice(0, -label.length)) && c.text.endsWith(label)), `label stranded: ${label}`);
    assert.equal(squash(chunks.map(c => c.text).join('')), squash(text));
  }
});
