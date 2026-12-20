import test from 'node:test';
import assert from 'node:assert/strict';
import { structurePolicyDocument } from '../src/features/policy-structuring/index.js';
import { finishFieldsFor } from '../src/backend/services/policy-structuring-service.js';
import * as structuringRuntime from '../src/features/ai-analysis/structuring-runtime.js';
import { createStructuringModelCallFactory } from '../src/features/ai-analysis/index.js';
import { dispatchCeilingUsd } from '../src/features/ai-analysis/ai-sdk-runner.js';
import { buildPromptContract } from '../src/features/ai-analysis/prompts.js';
import { TASK_OUTPUT_SCHEMAS } from '../src/features/ai-analysis/schemas.js';
import { createBudgetScope, createRunBudget } from '../src/features/ai-analysis/live-coverage-runtime.js';
import { POLICY_PARAMETER_REGISTRY_VERSION as registryVersion } from '../src/features/coverage-analysis/policy-parameter-registry.js';
import { gateChunks, extractChunks, reconcile } from '../src/features/policy-structuring/index.js';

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

// ---- C. Payload-sized reservation (T2) ------------------------------------------------------------------------------
const ENV = {
  LLM_PROVIDER: 'google', GOOGLE_GENERATIVE_AI_API_KEY: 'synthetic-test-key', LLM_MODEL: 'test-model', LLM_INPUT_USD_PER_MILLION: '0.2',
  LLM_OUTPUT_USD_PER_MILLION: '0.8', ORCHESTRATION_RUN_BUDGET_USD: '1', ORCHESTRATION_PROJECT_BUDGET_USD: '5',
};
const CONFIG = { reservationUsd: 0.0256, maxOutputTokens: 16_000, inputRate: 0.2, outputRate: 0.8 };
const R = CONFIG.reservationUsd;
const EXTRACT = 'policy_structuring_extract';
const RECONCILE = 'policy_structuring_reconcile';

const unitsOf = (task, input) => {
  const prompt = buildPromptContract(task, input);
  return Buffer.byteLength(prompt.system, 'utf8') + Buffer.byteLength(prompt.evidence, 'utf8')
    + Buffer.byteLength(JSON.stringify(TASK_OUTPUT_SCHEMAS[task]), 'utf8') + 512;
};
const worstCaseUsd = units => ((units * 0.2) + (16_000 * 0.8)) / 1_000_000;

// Builds the sealed extract input of one call carrying every chunk, the way production does (gate, then extract).
async function sealedExtractInput(texts) {
  const chunks = texts.map((text, index) => ({ id: `p${index + 1}-b0`, page: index + 1, blockIndexes: [0], kind: 'text', title: null, text }));
  const gated = gateChunks(chunks, { knownIdentifiers: [] });
  assert.equal(gated.sent.length, texts.length, 'every synthetic chunk passed the gate');
  const requests = [];
  await extractChunks({ chunks: gated.sent, registryVersion, call: async request => { requests.push(request); return { json: { items: [] }, usage: { inputTokens: 1, outputTokens: 1 } }; }, consentCheck: () => {} });
  assert.equal(requests.length, 1, 'one call carries all chunks');
  return requests[0].input;
}

const DEVANAGARI = Array.from({ length: 3 }, (_, index) => `कमरे का किराया बीमा राशि का सीमित हिस्सा है। खंड ${index} `.repeat(200).slice(0, 3_000));
const SCHEDULE_LINES = Array.from({ length: 3 }, (_, index) => `Room rent limit: ${index + 1}% of sum insured per day for synthetic plan ${index + 1}. `.repeat(40).slice(0, 2_000));

function factoryWith({ env = ENV, usageFor, events = [], agentRequests = [] }) {
  const factory = createStructuringModelCallFactory({
    env, loadModel: async () => ({}), onProviderEvent: event => events.push(event),
    createAgent: options => {
      agentRequests.push(options);
      return { generate: async () => ({ output: options.id.endsWith('reconcile') ? { conflicts: [] } : { items: [] }, totalUsage: usageFor() }) };
    },
  });
  const outcomes = [];
  return { call: factory({ consentCheck: () => {}, onCall: entry => outcomes.push(entry.outcome) }), outcomes, events, agentRequests };
}

test('C1: the reservation of a 3-chunk Devanagari extract call is the bytes really sent, below the fixed amount', async () => {
  const input = await sealedExtractInput(DEVANAGARI);
  const r = structuringRuntime.structuringReservationUsd({ task: EXTRACT, input, config: CONFIG });
  const units = unitsOf(EXTRACT, input);
  assert.ok(Math.abs(r - worstCaseUsd(units)) < 1e-12);
  assert.ok(r < R);
  const expected = dispatchCeilingUsd({ prompt: buildPromptContract(EXTRACT, input), outputSchema: TASK_OUTPUT_SCHEMAS[EXTRACT], maxOutputTokens: 16_000, maxRetries: 0, thinkingAllowanceTokens: 0, inputUsdPerMillion: 0.2, outputUsdPerMillion: 0.8 });
  assert.equal(r, expected);
});

test('C2: a worst-case usage report on the sized reservation ends ok, never reservation_exceeded', async () => {
  const input = await sealedExtractInput(DEVANAGARI);
  const units = unitsOf(EXTRACT, input);
  const harness = factoryWith({ usageFor: () => ({ inputTokens: units, outputTokens: 16_000 }) });
  const result = await harness.call({ task: EXTRACT, input });
  assert.deepEqual(result.json, { items: [] });
  assert.deepEqual(harness.outcomes, ['ok']);
  assert.equal(harness.agentRequests[0].maxOutputTokens, 16_000);
  assert.equal(harness.events.at(-1).outcome, 'ok');
});

test('C3: a typical ASCII payload reserves at most 75% of the fixed amount', async () => {
  const input = await sealedExtractInput(SCHEDULE_LINES);
  const r = structuringRuntime.structuringReservationUsd({ task: EXTRACT, input, config: CONFIG });
  assert.ok(r < R);
  assert.ok(r <= 0.75 * R, `sized ${r} vs fixed ${R}`);
});

test('C4: the same run budget that stops the fixed reservation at 7 calls carries 9 sized calls', async () => {
  const OUT = 2_000;
  const input = await sealedExtractInput(SCHEDULE_LINES);
  const units = unitsOf(EXTRACT, input);
  const typicalInputTokens = Math.ceil(units / 4);
  const a = ((typicalInputTokens * 0.2) + (OUT * 0.8)) / 1_000_000;
  const r = structuringRuntime.structuringReservationUsd({ task: EXTRACT, input, config: CONFIG });
  assert.ok(r + (2 * a) <= R, 'self-check: two typical calls fit in the saving');
  const B = (6 * a) + R + (a / 2);

  const old = createRunBudget(B, createBudgetScope(5));
  let reservations = 0;
  let last;
  for (let call = 0; call < 9; call += 1) {
    last = await old.reserve(R, { task: EXTRACT });
    if (!last) break;
    reservations += 1;
    await old.settle(last, a);
  }
  assert.equal(reservations, 7);
  assert.equal(last, null);

  const harness = factoryWith({ env: { ...ENV, ORCHESTRATION_RUN_BUDGET_USD: String(B) }, usageFor: () => ({ inputTokens: typicalInputTokens, outputTokens: OUT }) });
  for (let call = 0; call < 9; call += 1) await harness.call({ task: EXTRACT, input });
  assert.deepEqual(harness.outcomes, Array(9).fill('ok'));
});

test('C5: a reconcile input gets the same payload bound and a single small call is not refused', async () => {
  const reading = (text, quote, page) => ({ kind: 'registry', parameterKey: 'd.co_pay_general', value: { text, normalized: null, subject: 'policy' }, evidenceQuote: quote, page, blockIndex: 0, chunkId: `p${page}-b0`, subjectInSource: false });
  const requests = [];
  await reconcile({
    accepted: [reading('10%', 'Co-pay of 10% applies.', 4), reading('20%', 'Co-pay of 20% applies.', 5)],
    call: async request => { requests.push(request); return { json: { conflicts: [] }, usage: { inputTokens: 1, outputTokens: 1 } }; },
    consentCheck: () => {}, knownIdentifiers: [],
  });
  assert.equal(requests.length, 1);
  const { input } = requests[0];
  const r = structuringRuntime.structuringReservationUsd({ task: RECONCILE, input, config: CONFIG });
  assert.ok(Math.abs(r - worstCaseUsd(unitsOf(RECONCILE, input))) < 1e-12);
  assert.ok(r < R);
  const harness = factoryWith({ usageFor: () => ({ inputTokens: 100, outputTokens: 100 }) });
  await harness.call({ task: RECONCILE, input });
  assert.deepEqual(harness.outcomes, ['ok']);
});

test('C6: an unsealed input never throws and stays within the fixed amount, null keeps it, and the factory still refuses unsealed input', async () => {
  const unsealed = { payload: { registry: [], chunks: [{ chunk_id: 'p1-b0', page: 1, block_indexes: [0], kind: 'text', title: null, text: 'Sum insured: 500000.' }] } };
  const direct = structuringRuntime.structuringReservationUsd({ task: EXTRACT, input: unsealed, config: CONFIG });
  assert.ok(Number.isFinite(direct) && direct <= R);
  assert.equal(structuringRuntime.structuringReservationUsd({ task: EXTRACT, input: null, config: CONFIG }), R);
  const harness = factoryWith({ usageFor: () => ({ inputTokens: 1, outputTokens: 1 }) });
  await assert.rejects(harness.call({ task: EXTRACT, input: unsealed }), { code: 'ungated_model_input' });
  assert.equal(harness.agentRequests.length, 0);
  assert.deepEqual(harness.events.map(event => [event.outcome, event.dispatched]), [['ungated_model_input', false]]);
});
