import test from 'node:test';
import assert from 'node:assert/strict';
import { structurePolicyDocument } from '../src/features/policy-structuring/index.js';
import { finishFieldsFor } from '../src/backend/services/policy-structuring-service.js';

// #742: a structuring run that stops on our own run cap must be reported as a budget stop, not as a
// document without evidence. Synthetic pages and a fake provider only; no network.
const enabled = { POLICY_STRUCTURING_ENABLED: 'true' };
const pages = [1, 2, 3, 4].map(page => ({ page, blocks: [
  { text: `Benefit section ${page}`, tag: 'section-title' },
  { text: `Room rent limit: ${page}% of sum insured per day for synthetic plan ${page}.`, tag: 'paragraph' },
] }));

test('B1: the run cap hit on the second call ends as a budget stop with the budget code', async () => {
  let calls = 0;
  const call = async () => {
    calls += 1;
    if (calls >= 2) throw Object.assign(new Error('synthetic'), { code: 'budget_refused' });
    return { json: { items: [] }, usage: { inputTokens: 10, outputTokens: 2 } };
  };
  const result = await structurePolicyDocument({ pages, call, consentCheck: () => {}, knownIdentifiers: [], env: enabled, limits: { maxChunksPerCall: 1 } });
  assert.ok(result.report.chunks.total >= 4, 'the sectioner made enough chunks for the cap to hit mid-run');
  assert.equal(calls, 2);
  assert.equal(result.extraction.budgetStopped, true);
  assert.equal(result.outcome.evidenceOutcome, 'failed');
  assert.ok(result.outcome.reasons.includes('budget_stop_before_half'));
  assert.equal(finishFieldsFor(result).errorCode, 'STRUCTURING_BUDGET_REFUSED');
});
