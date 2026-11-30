import test from 'node:test';
import assert from 'node:assert/strict';
import { quoteForSpan, resolveEvidenceSpans } from '../src/backend/services/evidence-span.js';
import { ANSWER_CARD_LIMITS } from '../src/contracts/answer-card.js';

// T3.7b: a model evidence span becomes a display quote cut from the printed text, with document, page and view. Synthetic text only.

const squash = text => String(text).normalize('NFKC').replace(/\s+/g, ' ').trim();
const LIMIT = ANSWER_CARD_LIMITS.quote;
const FILLER = 'The company shall pay reasonable and customary charges incurred during the policy period subject to the terms and conditions of this policy.';
const PRINTED = `${FILLER} Cataract surgery is covered after a waiting period of 24 months of continuous coverage. ${FILLER} Dental treatment is excluded unless it follows an accident.`;
const SPAN = 'covered after a waiting period of 24 months';
const view = (documentId, page) => ({ documentId, page });

test('span found in the stored evidence quote: quote within the limit, holds the span, exact substring, document, page and view from stored evidence', async () => {
  const candidates = new Map([['fact_a', { printedText: PRINTED, documentId: 'doc_1', page: 4 }]]);
  const [item] = await resolveEvidenceSpans({ evidence: [{ fact_id: 'fact_a', span: SPAN }], candidates, resolveView: async (documentId, page) => view(documentId, page) });
  assert.ok(item.quote.length <= LIMIT);
  assert.ok(item.quote.includes(SPAN));
  assert.ok(squash(PRINTED).includes(item.quote));
  assert.equal(item.located, true);
  assert.deepEqual([item.documentId, item.page], ['doc_1', 4]);
  assert.deepEqual(item.view, { documentId: 'doc_1', page: 4 });
});

test('span found only in the ungated clause text: same rules, a null view when no resolver is given', async () => {
  const clause = `Clause 7.2 ${PRINTED}`;
  const candidates = new Map([['fact_c', { printedText: clause, documentId: 'doc_2', page: null }]]);
  const [item] = await resolveEvidenceSpans({ evidence: [{ fact_id: 'fact_c', span: 'Dental treatment is excluded unless it follows an accident.' }], candidates });
  assert.ok(item.quote.length <= LIMIT);
  assert.ok(item.quote.includes('Dental treatment is excluded'));
  assert.ok(squash(clause).includes(item.quote));
  assert.equal(item.view, null);
  assert.equal(item.documentId, 'doc_2');
});

test('printed text whitespace and line breaks do not stop a span from being found', async () => {
  const printed = 'Room rent is limited\nto INR 5,000   per day\nfor a single private room.';
  const { quote, located } = quoteForSpan({ printedText: printed, span: 'limited to INR 5,000 per day' });
  assert.equal(located, true);
  assert.equal(quote, 'Room rent is limited to INR 5,000 per day for a single private room.');
});

test('span crossing a gated placeholder falls back to quote-window on the same source and the answer is released', async () => {
  const printed = `${FILLER} Waiting period for the insured person Asha Verma is 24 months for cataract surgery. ${FILLER}`;
  const candidates = new Map([['fact_p', { printedText: printed, documentId: 'doc_3', page: 2 }]]);
  const evidence = [{ fact_id: 'fact_p', span: 'insured person [NAME_1] is 24 months' }, { fact_id: 'fact_p', span: '{{PERSON_1}} is 24 months' }];
  const items = await resolveEvidenceSpans({ evidence, candidates, focus: ['cataract', '24'] });
  assert.equal(items.length, 1);
  assert.equal(items[0].located, false);
  assert.ok(items[0].quote.length > 0 && items[0].quote.length <= LIMIT);
  assert.ok(squash(printed).includes(items[0].quote));
  assert.deepEqual([items[0].documentId, items[0].page], ['doc_3', 2]);
});

test('span not locatable at all: a fallback quote, the answer is not rejected', async () => {
  const candidates = new Map([['fact_n', { printedText: PRINTED, documentId: 'doc_1', page: 4 }]]);
  const items = await resolveEvidenceSpans({ evidence: [{ fact_id: 'fact_n', span: 'maternity is covered from day one' }], candidates, focus: ['cataract'] });
  assert.equal(items.length, 1);
  assert.equal(items[0].located, false);
  assert.ok(items[0].quote.includes('Cataract'));
  assert.ok(squash(PRINTED).includes(items[0].quote));
});

test('unknown fact_id: that evidence item is dropped, the other items are kept', async () => {
  const candidates = new Map([['fact_a', { printedText: PRINTED, documentId: 'doc_1', page: 4 }]]);
  const items = await resolveEvidenceSpans({ evidence: [{ fact_id: 'fact_zzz', span: SPAN }, { fact_id: 'fact_a', span: SPAN }], candidates });
  assert.deepEqual(items.map(item => item.factId), ['fact_a']);
});

test('quote never holds a placeholder or gated value, even when the printed text itself holds one', async () => {
  const printed = 'Cover for {{PERSON_1}} starts on the policy start date. Cataract surgery is covered after 24 months of continuous coverage.';
  const placeholder = /\{\{[^}]*\}\}|<[A-Z_]+_\d+>|\[[A-Z_]+_\d+\]|\[member:/;
  for (const span of ['Cover for {{PERSON_1}} starts', 'Cataract surgery is covered after 24 months', 'not in the text']) {
    const { quote } = quoteForSpan({ printedText: printed, span });
    assert.ok(!placeholder.test(quote), quote);
    assert.ok(quote === '' || squash(printed).includes(quote));
  }
  const items = await resolveEvidenceSpans({ evidence: [{ fact_id: 'f', span: 'Cataract surgery is covered after 24 months' }], candidates: new Map([['f', { printedText: printed, documentId: 'd', page: 1 }]]) });
  assert.ok(items[0].quote.includes('Cataract surgery'));
  assert.ok(!placeholder.test(items[0].quote));
});

test('member PED end date is never sourced from a model span', async () => {
  const candidates = new Map([['fact_m', { printedText: PRINTED, documentId: 'doc_1', page: 4, excluded: true }], ['fact_a', { printedText: PRINTED, documentId: 'doc_1', page: 4 }]]);
  const items = await resolveEvidenceSpans({ evidence: [{ fact_id: 'fact_m', span: SPAN }, { fact_id: 'fact_a', span: SPAN }], candidates });
  assert.deepEqual(items.map(item => item.factId), ['fact_a']);
});

test('a view resolver that throws leaves a plain quote, never an error', async () => {
  const candidates = new Map([['fact_a', { printedText: PRINTED, documentId: 'doc_1', page: 4 }]]);
  const [item] = await resolveEvidenceSpans({ evidence: [{ fact_id: 'fact_a', span: SPAN }], candidates, resolveView: async () => { throw new Error('boom'); } });
  assert.equal(item.view, null);
  assert.ok(item.quote.includes(SPAN));
});
