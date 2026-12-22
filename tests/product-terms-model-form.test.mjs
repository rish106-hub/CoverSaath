// Model form for product term reads (TPR S1, W3 B2): fragments, the chunks of the two model readers, the gate and the seal, pooling of identical rows, the
// drop and stop counters, and a static scan that the four pure modules read no environment, clock, randomness or network. No provider call: `call` is a spy.
// Synthetic text only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { AI_CONTRACT_VERSION } from '../src/features/ai-analysis/responsibility-matrix.js';
import { PROMPT_VERSION } from '../src/features/ai-analysis/prompts.js';
import { PRODUCT_TERMS_READ_A_TASK, PRODUCT_TERMS_READ_B_TASK } from '../src/features/ai-analysis/gateway-contract.js';
import { gateText, isSealedModelInput } from '../src/features/ai-analysis/privacy-evidence-gate.js';
import { TERM_KEYS } from '../src/contracts/policy-terms.js';
import { parsePack } from '../src/integrations/insurance-data/schemas.js';
import { checkRow } from '../src/features/policy-record/product-read/anchor-check.js';
import { buildReadInput, chunksFor, fragmentPages, readModelTerms } from '../src/features/policy-record/product-read/model-form.js';
import { buildRawPack } from './fixtures/product-wordings/index.mjs';

const METADATA = { contractVersion: AI_CONTRACT_VERSION, promptVersion: PROMPT_VERSION, mode: 'fixture', provider: 'fixture', model: 'fixture', modelVersion: 'fixture', inputTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0, latencyMs: 0, costUsd: 0 };
const bytes = text => Buffer.byteLength(text, 'utf8');
const line = (length, char = 'a') => `${char.repeat(length - 1)}\n`;
const reply = (terms = []) => ({ output: { status: terms.length > 0 ? 'extracted_unverified' : 'unknown', terms }, metadata: METADATA });
const row = (extra = {}) => ({
  term_key: 'wait.ped', status: 'covered_after_wait', value_kind: 'months', value_text: '36 months', per: null, conditions: [], page_ref: 'p1', quote: 'Pre-existing diseases: 36 months', ...extra,
});

// ---- fragments ---------------------------------------------------------------------------------------------------------------
test('X12: a page of 15 000 bytes or less keeps its ref; a larger one is cut at the last newline at or before byte 15 000', () => {
  const small = `${line(100).repeat(149)}${'x'.repeat(99)}`; // 14 999 bytes
  const exact = `${line(100).repeat(149)}${'x'.repeat(100)}`; // 15 000 bytes
  const over = `${line(100).repeat(150)}b`; // 15 001 bytes, last newline at byte 14 999
  assert.deepEqual([bytes(small), bytes(exact), bytes(over)], [14_999, 15_000, 15_001]);
  const { fragments, dropped } = fragmentPages([{ pageNumber: 1, text: small }, { pageNumber: 2, text: exact }, { pageNumber: 3, text: over }]);
  assert.deepEqual(dropped, []);
  assert.deepEqual(fragments.map(fragment => fragment.ref), ['p1', 'p2', 'p3.1', 'p3.2']);
  assert.deepEqual(fragments.map(fragment => fragment.page), [1, 2, 3, 3]);
  assert.equal(fragments[2].text, line(100).repeat(150).slice(0, 14_999));
  assert.equal(fragments[3].text, 'b');
  for (const fragment of fragments) assert.ok(bytes(fragment.text) <= 15_000);
});

test('X12: with no newline the cut falls on the last space; with neither the page is dropped and counted, never thrown', () => {
  const spaced = `${'word '.repeat(3001)}end`;
  assert.ok(bytes(spaced) > 15_000);
  const result = fragmentPages([{ pageNumber: 7, text: spaced }]);
  assert.deepEqual(result.fragments.map(fragment => fragment.ref), ['p7.1', 'p7.2']);
  assert.equal(`${result.fragments[0].text} ${result.fragments[1].text}`, spaced);
  const solid = fragmentPages([{ pageNumber: 8, text: 'y'.repeat(16_000) }, { pageNumber: 9, text: 'Grace period: 30 days' }]);
  assert.deepEqual(solid.dropped, [{ reason: 'page_unsplittable', page_number: 8 }]);
  assert.deepEqual(solid.fragments.map(fragment => fragment.ref), ['p9']);
  assert.deepEqual(fragmentPages([{ pageNumber: 1, text: '   \n ' }]).fragments, [], 'a blank page has nothing to read');
});

test('X12: a multi-byte character is never cut in half', () => {
  const text = `${'é'.repeat(3_000)}\n${'é'.repeat(4_000)}\n${'ü'.repeat(800)}`;
  assert.ok(bytes(text) > 15_000);
  const { fragments } = fragmentPages([{ pageNumber: 1, text }]);
  assert.deepEqual(fragments.map(fragment => fragment.ref), ['p1.1', 'p1.2']);
  assert.equal(fragments.map(fragment => fragment.text).join('\n'), text);
  for (const fragment of fragments) assert.ok(!fragment.text.includes('\uFFFD'));
});

// ---- chunks -------------------------------------------------------------------------------------------------------------------
test('X12 model_a: greedy chunks of at most 24 000 bytes of fragment text, all 70 keys, ids a1, a2, ...', () => {
  const fragments = [1, 2, 3, 4, 5].map(page => ({ ref: `p${page}`, page, text: `${'x'.repeat(9_999)}\n` }));
  const chunks = chunksFor('model_a', fragments);
  assert.deepEqual(chunks.map(chunk => [chunk.chunkId, chunk.pages.map(entry => entry.ref)]), [['a1', ['p1', 'p2']], ['a2', ['p3', 'p4']], ['a3', ['p5']]]);
  for (const chunk of chunks) {
    assert.deepEqual(chunk.keys, TERM_KEYS);
    assert.ok(chunk.pages.reduce((sum, entry) => sum + bytes(entry.text), 0) <= 24_000);
  }
  const many = Array.from({ length: 45 }, (_, index) => ({ ref: `p${index + 1}`, page: index + 1, text: 'Grace period: 30 days' }));
  assert.deepEqual(chunksFor('model_a', many).map(chunk => chunk.pages.length), [40, 5]);
});

test('X12 model_b: windows of 16 000 bytes from byte 8 000 then every 14 000, plus the head, each sent twice with 47 and 23 keys', () => {
  const fragments = [1, 2, 3, 4].map(page => ({ ref: `p${page}`, page, text: Array.from({ length: 100 }, (_, index) => `${String(page).padStart(2, '0')}-${String(index).padStart(3, '0')} ${'z'.repeat(93)}`).join('\n') }));
  const stream = fragments.map(fragment => fragment.text).join('\n');
  const chunks = chunksFor('model_b', fragments);
  assert.deepEqual(chunks.map(chunk => chunk.chunkId), ['b1.1', 'b1.2', 'b2.1', 'b2.2', 'b3.1', 'b3.2', 'b4.1', 'b4.2']);
  chunks.forEach(chunk => assert.equal(chunk.keys.length, chunk.chunkId.endsWith('.1') ? 47 : 23));
  const [b1, b2] = chunks.filter(chunk => chunk.chunkId.endsWith('.1'));
  assert.deepEqual([...b1.keys, ...chunks[1].keys].sort(), [...TERM_KEYS].sort());
  const textOf = chunk => chunk.pages.map(entry => entry.text).join('\n');
  for (const chunk of chunks) {
    assert.ok(bytes(textOf(chunk)) <= 16_000, chunk.chunkId);
    assert.ok(stream.includes(textOf(chunk)), `${chunk.chunkId} is a slice of the stream`);
    assert.ok(chunk.pages.length <= 40);
  }
  const head = chunks.at(-1);
  assert.ok(stream.startsWith(textOf(head)), 'the final window covers the head');
  assert.ok(bytes(textOf(head)) <= 8_000);
  assert.ok(stream.indexOf(textOf(b1)) > 0, 'the first window starts inside the stream');
  const overlap = Array.from(new Set(textOf(b1).split('\n').filter(candidate => textOf(b2).split('\n').includes(candidate))));
  assert.ok(overlap.length > 0, 'neighbouring windows overlap');
  assert.ok(/^\d\d-\d{3} /.test(textOf(b1)), 'a window starts at the start of a line');
  assert.ok(chunks.some(chunk => new Set(chunk.pages.map(entry => entry.ref)).size > 1));
  const refsInTwoWindows = fragments.map(fragment => chunks.filter(chunk => chunk.chunkId.endsWith('.1') && chunk.pages.some(entry => entry.ref === fragment.ref)).length);
  assert.ok(refsInTwoWindows.some(count => count >= 2), 'one ref may appear in two windows');
});

test('X12 model_b: a stream of 16 000 bytes or less is one window from 0', () => {
  const chunks = chunksFor('model_b', [{ ref: 'p1', page: 1, text: 'Grace period: 30 days\nFree look period: 15 days' }]);
  assert.deepEqual(chunks.map(chunk => chunk.chunkId), ['b1.1', 'b1.2']);
  assert.equal(chunks[0].pages[0].text, 'Grace period: 30 days\nFree look period: 15 days');
  assert.deepEqual(chunksFor('model_b', []), []);
  assert.throws(() => chunksFor('rule', []), TypeError);
});

// ---- gate, seal, pooling -------------------------------------------------------------------------------------------------------
test('E15: the sealed input holds gated page text and a closed key list; personal identifiers are redacted and no household value can enter', () => {
  const page = 'Grace period: 30 days.\nPolicy No. SYN-POL-777001\nContact syn.person@example.test or 022-5550-1234 for help.\nUIN: SYNUIN000V010101';
  const chunk = { chunkId: 'a1', keys: TERM_KEYS, pages: [{ ref: 'p1', page: 1, text: page }] };
  const input = buildReadInput(PRODUCT_TERMS_READ_A_TASK, chunk);
  assert.ok(isSealedModelInput(input, PRODUCT_TERMS_READ_A_TASK));
  assert.deepEqual(Object.keys(input), ['payload']);
  assert.deepEqual(Object.keys(input.payload).sort(), ['keys', 'pages']);
  const text = JSON.stringify(input);
  for (const canary of ['SYN-POL-777001', 'syn.person@example.test', '022-5550-1234', 'hh-canary-1', 'holding-canary-1', 'Member Canary Name']) assert.ok(!text.includes(canary), canary);
  assert.ok(text.includes('Grace period: 30 days'));
  assert.equal(input.payload.pages[0].text, gateText(page, { knownIdentifiers: [] }).text);
  assert.equal(buildReadInput(PRODUCT_TERMS_READ_B_TASK, { ...chunk, pages: [{ ref: 'p1', page: 1, text: gateText(page, { knownIdentifiers: [] }) }] }), null, 'an already-gated object is not raw text');
  assert.equal(buildReadInput(PRODUCT_TERMS_READ_A_TASK, { ...chunk, pages: [{ ref: 'p1', page: 1, text: 42 }] }), null);
});

test('E15: every call of a reader receives a sealed input for its own task, with the key list of its chunk', async () => {
  const seen = [];
  const fragments = [{ ref: 'p1', page: 1, text: 'Grace period: 30 days\nPolicy No. SYN-POL-777001' }];
  for (const reader of ['model_a', 'model_b']) {
    await readModelTerms({ reader, fragments, call: async (task, input) => { seen.push([task, input]); return reply(); } });
  }
  assert.deepEqual(seen.map(([task]) => task), [PRODUCT_TERMS_READ_A_TASK, PRODUCT_TERMS_READ_B_TASK, PRODUCT_TERMS_READ_B_TASK]);
  seen.forEach(([task, input]) => assert.ok(isSealedModelInput(input, task)));
  assert.deepEqual(seen.map(([, input]) => input.payload.keys.length), [70, 47, 23]);
  assert.ok(!JSON.stringify(seen).includes('SYN-POL-777001'));
});

test('E17: the same row three times, or the same row delivered by overlapping windows, pools to one candidate', async () => {
  const fragments = [{ ref: 'p1', page: 1, text: 'Pre-existing diseases: 36 months' }];
  const three = await readModelTerms({ reader: 'model_a', fragments, call: async () => reply([row(), row(), row()]) });
  assert.equal(three.candidates.length, 1);
  assert.equal(three.candidates[0].page_number, 1);
  const twice = await readModelTerms({ reader: 'model_b', fragments, call: async () => reply([row()]) });
  assert.equal(twice.calls, 2);
  assert.equal(twice.candidates.length, 1, 'both key lists returned the same row');
});

test('E11: two different answers for one term are both pooled; agreement decides the self conflict', async () => {
  const fragments = [{ ref: 'p1', page: 1, text: 'Pre-existing diseases: 24 months\nPre-existing diseases: 36 months' }];
  const result = await readModelTerms({
    reader: 'model_a', fragments,
    call: async () => reply([row({ value_text: '24 months', quote: 'Pre-existing diseases: 24 months' }), row()]),
  });
  assert.equal(result.candidates.length, 2);
  assert.deepEqual(result.candidates.map(candidate => candidate.value_text).sort(), ['24 months', '36 months']);
});

test('X13: a fragment the gate refuses is removed and counted; a fragment the gate changes is sent and its quotes are counted as gate_changed', async () => {
  const refused = { ref: 'p2', page: 2, text: `${'x'.repeat(16_001)}` };
  const changed = { ref: 'p1', page: 1, text: 'Grace period: 30 days. Write to help@example.test for any help.' };
  const seen = [];
  const result = await readModelTerms({
    reader: 'model_a', fragments: [changed, refused],
    call: async (task, input) => { seen.push(input); return reply([row({ term_key: 'admin.grace', status: 'covered_with_limit', value_kind: 'days', value_text: '30 days', quote: 'Write to <EMAIL_1> for any help.' })]); },
  });
  assert.deepEqual(result.dropped, [{ reason: 'gate_refused', ref: 'p2', page_number: 2 }]);
  assert.equal(result.counters.gate_refused, 1);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].payload.pages.map(entry => entry.ref), ['p1']);
  assert.ok(!JSON.stringify(seen).includes('help@example.test'));
  assert.equal(result.candidates[0].gate_changed, true);
  const pack = parsePack(buildRawPack({
    product: { product_id: 'syn-prod-x', product_name: 'SYN X', insurer_id: 'syn-ins-x', insurer_name: 'SYN Insurer Limited', line_of_business: 'health' },
    version: { version_id: 'syn-ver-x-1', wording_version: 'w1', effective_from: '2026-01-01' }, facts: [],
    documents: [{ document_id: 'syn-doc-x', pages: [{ page_number: 1, text: changed.text }] }],
  }));
  assert.deepEqual(checkRow(result.candidates[0], { document: pack.documents[0], fssVersionId: 'syn-ver-x-1' }), { reason: 'gate_changed' });
  const plain = { ...result.candidates[0], gate_changed: false };
  assert.deepEqual(checkRow(plain, { document: pack.documents[0], fssVersionId: 'syn-ver-x-1' }), { reason: 'quote_not_on_page' });
});

test('a row on a page the call never held is dropped as page_unknown, and an unknown output gives no candidates', async () => {
  const fragments = [{ ref: 'p1', page: 1, text: 'Pre-existing diseases: 36 months' }];
  const result = await readModelTerms({ reader: 'model_a', fragments, call: async () => reply([row({ page_ref: 'p9' })]) });
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.dropped.map(entry => entry.reason), ['page_unknown']);
  const unknown = await readModelTerms({ reader: 'model_a', fragments, call: async () => reply() });
  assert.deepEqual([unknown.candidates, unknown.calls, unknown.stopped], [[], 1, null]);
});

test('a refused or busy call stops the run and keeps what was read; an error without a code is rethrown; an aborted signal makes no call', async () => {
  const fragments = [{ ref: 'p1', page: 1, text: 'Pre-existing diseases: 36 months' }];
  let calls = 0;
  const stopped = await readModelTerms({
    reader: 'model_b', fragments,
    call: async () => { calls += 1; if (calls === 2) throw Object.assign(new Error('refused'), { code: 'budget_refused' }); return reply([row()]); },
  });
  assert.deepEqual([stopped.stopped, stopped.calls, stopped.candidates.length], ['budget_refused', 1, 1]);
  await assert.rejects(readModelTerms({ reader: 'model_a', fragments, call: async () => { throw new TypeError('bug'); } }), TypeError);
  const controller = new AbortController();
  controller.abort();
  const aborted = await readModelTerms({ reader: 'model_a', fragments, signal: controller.signal, call: async () => { throw new Error('must not run'); } });
  assert.deepEqual([aborted.stopped, aborted.calls], ['aborted', 0]);
  const usage = await readModelTerms({ reader: 'model_a', fragments, call: async () => ({ ...reply(), metadata: { ...METADATA, inputTokens: 5, outputTokens: 2, costUsd: 0.5 } }) });
  assert.deepEqual(usage.usage, { inputTokens: 5, outputTokens: 2, costUsd: 0.5 });
  await assert.rejects(readModelTerms({ reader: 'rule', fragments, call: async () => reply() }), TypeError);
});

test('a call that returns exactly 40 rows counts as row_cap_hit', async () => {
  const terms = TERM_KEYS.slice(0, 40).map(termKey => row({ term_key: termKey }));
  const result = await readModelTerms({ reader: 'model_a', fragments: [{ ref: 'p1', page: 1, text: 'Pre-existing diseases: 36 months' }], call: async () => reply(terms) });
  assert.equal(result.counters.row_cap_hit, 1);
});

test('E16: the four pure modules read no environment, clock, randomness or network', () => {
  const folder = new URL('../src/features/policy-record/product-read/', import.meta.url);
  for (const name of ['rule-reader', 'model-form', 'anchor-check', 'agree']) {
    const source = readFileSync(new URL(`${name}.js`, folder), 'utf8');
    assert.equal(/process\.env|Date\.now|new Date|Math\.random|fetch\(|node:http|node:net/.test(source), false, name);
    assert.ok(/^export /m.test(source), `${name} exports its API`);
  }
});
