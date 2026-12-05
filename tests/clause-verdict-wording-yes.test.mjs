// Wording Yes corpus: a code-owned "Yes." from one shown insurer wording line (clauseVerdict with wordingYes on).
// The corpus is synthetic twins of real wording shapes: same narrowing words, leftover words, punctuation and line ends,
// so each verdict matches the real line without any insurer text in the repo. Pure: no DB, no network, no model.
// It exists to pin the clean-line Yes rows, the must-stay-Depends rows and the declared Yes -> Depends flips before the reader is built.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { clauseVerdict } from '../src/features/insurance-rules/clause-verdict.js';

const corpus = JSON.parse(readFileSync(new URL('./fixtures/chat-quality/wording-yes-corpus.json', import.meta.url), 'utf8'));

// Fixture evidence pairs are [text, page]; the service hands the reader tiered wording passages.
const toEvidence = pairs => pairs.map(([text, page]) => ({ text, page, tier: 'ida_wording' }));

test('corpus shape: 20 must-Yes, 50 must-stay-Depends, 8 declared flips', () => {
  assert.equal(corpus.must_yes.length, 20);
  assert.equal(corpus.must_depends.length, 50);
  assert.equal(corpus.declared_flips.length, 8);
});

for (const row of corpus.must_yes) {
  test(`must-Yes ${row.id}: covered, wording_yes, exact reason`, () => {
    const verdict = clauseVerdict({ question: row.question, evidence: toEvidence(row.evidence), context: [], wordingYes: true });
    assert.equal(verdict?.verdict, 'covered');
    assert.equal(verdict?.kind, 'wording_yes');
    assert.equal(verdict?.reason, row.reason);
  });

  test(`must-Yes ${row.id}: flag off gives null`, () => {
    // Base reads all of these as no verdict, so the flag is the only thing that creates the Yes.
    assert.equal(clauseVerdict({ question: row.question, evidence: toEvidence(row.evidence), context: [] }), null);
  });
}

for (const row of corpus.must_depends) {
  test(`must-stay-Depends ${row.id}: ${row.why}`, () => {
    const verdict = clauseVerdict({ question: row.question, message: row.message ?? null, evidence: toEvidence(row.evidence), context: row.context, wordingYes: true });
    assert.notEqual(verdict?.verdict, 'covered');
  });
}

for (const row of corpus.declared_flips) {
  test(`declared flip ${row.id}: Yes with the flag off, no Yes with it on`, () => {
    const args = { question: row.question, evidence: toEvidence(row.evidence), context: row.context };
    assert.equal(row.expect_flag_off, 'covered');
    assert.equal(clauseVerdict(args)?.verdict, 'covered');
    assert.notEqual(clauseVerdict({ ...args, wordingYes: true })?.verdict, 'covered');
  });
}
