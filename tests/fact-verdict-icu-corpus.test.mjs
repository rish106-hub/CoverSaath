// Frozen two-direction corpus for the room rent label guard (ICU9): rows that must answer
// and rows that must stay "depends". Synthetic quotes only. Frozen so later guard rounds
// are scored against every earlier spelling instead of fixing one leak and dropping a real row.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { getPolicyFactKey } from '../src/contracts/policy-facts.js';
import { factVerdict } from '../src/features/insurance-rules/fact-verdict.js';

const corpus = JSON.parse(readFileSync(new URL('./fixtures/icu-room-rent-corpus.json', import.meta.url), 'utf8'));

test('ICU room rent corpus: every row gives its expected verdict', () => {
  for (const row of corpus) {
    const fact = { factKey: 'room_rent_text', entry: getPolicyFactKey('room_rent_text'), status: 'extracted_unverified', value: { text: 'At Actuals' }, sourceIds: ['id-room'], sourceTier: 'own_pdf', checkWithInsurer: false, holdingId: 'h1' };
    const places = new Map([['id-room', { documentId: 'doc-1', page: 6, quote: row.quote }]]);
    const result = factVerdict({ question: 'Will the full room rent be paid?', topicGroups: [{ keys: ['room_rent_text'], allOf: false, alternatives: false }], facts: [fact], conflictKeys: new Set(), places, today: '2026-12-02', beyondFacts: false });
    const verdict = result.ruleResult.verdict;
    const got = verdict === 'covered' ? 'answer' : verdict;
    assert.equal(got, row.expected, row.id + ' ' + JSON.stringify(row.quote));
  }
});
