import test from 'node:test';
import assert from 'node:assert/strict';
import { selectDigestLines, candidateSections, DIGEST_MAX_SECTIONS, DIGEST_MAX_LINES, DIGEST_MAX_BYTES } from '../src/backend/services/digest-retrieval.js';

// Digest line selection (ADR 0040 addendum #240): one lexicon hit names a section, and a question that names none still gets the best scoring lines.
// Pure functions, synthetic lines, no database.

const lineOf = (section, n, quote, statement = quote) => ({
  id: `dl_${section.slice(0, 4)}${String(n).padStart(8, '0')}`.padEnd(19, '0'), section, sub: null, topic: 't', source: 'own_pdf', sourceRef: 'op:abc:0', documentId: 'doc_a', versionId: null,
  page: 1, quote, statement, status: 'extracted_unverified',
});
const bytes = lines => lines.reduce((sum, line) => sum + Buffer.byteLength(line.statement) + Buffer.byteLength(line.quote), 0);

test('a question with one lexicon hit selects that group\'s section', () => {
  // "ambulance" is one G6 stem; no other group stem appears.
  assert.ok(candidateSections({ intent: 'coverage_question', question: 'Is the ambulance charge paid?' }).includes('other_benefits'));
  const lines = [lineOf('other_benefits', 1, 'Ambulance charges are reimbursed up to INR 2000 per hospitalisation'), lineOf('claims', 1, 'Notify the insurer within 48 hours')];
  const picked = selectDigestLines({ digest: { lines }, question: 'Is the ambulance charge paid?', intent: 'coverage_question' });
  assert.deepEqual(picked.map(line => line.section), ['other_benefits']);
});

test('no section named: intent general with a line that scores above 0 returns it', () => {
  const lines = [lineOf('exclusions', 1, 'Hearing aids are never payable'), lineOf('claims', 1, 'Notify the insurer within 48 hours')];
  assert.deepEqual(candidateSections({ intent: 'general', question: 'Are hearing aids payable?' }), []);
  const picked = selectDigestLines({ digest: { lines }, question: 'Are hearing aids payable?', intent: 'general' });
  assert.deepEqual(picked.map(line => line.id), [lines[0].id]);
  assert.deepEqual(selectDigestLines({ digest: { lines }, question: 'zebra', intent: 'general' }), [], 'nothing scores: still empty');
});

test('caps hold on the ranked fallback: 3 sections, 10 lines, 6,000 bytes', () => {
  const sections = ['exclusions', 'claims', 'renewal', 'copay', 'waiting'];
  const lines = sections.flatMap(section => Array.from({ length: 6 }, (_, i) => lineOf(section, i, `Hearing aid item ${i} ${'x'.repeat(40)}`, `Hearing aid statement ${i} ${section}`)));
  const picked = selectDigestLines({ digest: { lines }, question: 'hearing aid', intent: 'unknown' });
  assert.ok(picked.length > 0 && picked.length <= DIGEST_MAX_LINES);
  assert.ok(new Set(picked.map(line => line.section)).size <= DIGEST_MAX_SECTIONS);
  const huge = Array.from({ length: 10 }, (_, i) => lineOf('exclusions', i, `Hearing aid ${'x'.repeat(100)} ${i}`, `Hearing aid ${'y'.repeat(300)} ${i}`));
  const hugePicked = selectDigestLines({ digest: { lines: huge }, question: 'hearing aid', intent: 'general' });
  assert.ok(hugePicked.length > 0 && bytes(hugePicked) <= DIGEST_MAX_BYTES);
});

test('an empty digest selects nothing', () => {
  assert.deepEqual(selectDigestLines({ digest: { lines: [] }, question: 'hearing aid', intent: 'general' }), []);
  assert.deepEqual(selectDigestLines({ digest: null, question: 'hearing aid', intent: 'general' }), []);
});
