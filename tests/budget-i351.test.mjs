// I351: the model budget never books less than was spent and never leaks a hold.
//   F1 a throw before dispatch releases the hold (runner pre-dispatch block, chat route setup),
//   F2 zero or missing token counts are "usage unknown", settled at the dispatch ceiling (never as free),
//   F3 the dispatch ceiling carries an explicit thinking allowance on the over-reserving side,
//   F4 the in-memory scopes settle once per reservation, like the PostgreSQL ledger.
// This supersedes docs/build/evals/T3.11.md design item 2 ("throws before agent.generate set nothing and stay held").
// Local agent stubs, in-memory or local PostgreSQL budget, no provider call, no network. Synthetic text only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createModelRouter } from '../src/integrations/index.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { createModelGateway, createMemoryBudget } from '../src/features/ai-analysis/model-gateway.js';
import { AI_CONTRACT_VERSION } from '../src/features/ai-analysis/responsibility-matrix.js';
import { PROMPT_VERSION } from '../src/features/ai-analysis/prompts.js';
import { createBudgetScope, createRunBudget } from '../src/features/ai-analysis/live-coverage-runtime.js';
import { dispatchCeilingUsd, thinkingAllowanceTokens } from '../src/features/ai-analysis/ai-sdk-runner.js';
import { providerOptionsFor } from '../src/features/ai-analysis/prompt-pack.js';
import { buildPromptContract } from '../src/features/ai-analysis/prompts.js';
import { TASK_OUTPUT_SCHEMAS } from '../src/features/ai-analysis/schemas.js';
import { gateText, sealModelInput } from '../src/features/ai-analysis/privacy-evidence-gate.js';
import { CHAT_INTENTS, POLICY_DIGEST_BUILD_TASK } from '../src/features/ai-analysis/gateway-contract.js';
import { RuntimeLimitsRepository } from '../src/backend/repositories/runtime-limits-repository.js';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';

const gated = text => gateText(text, { knownIdentifiers: [] });
const ENV = {
  CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'gemini', GEMINI_API_KEY: 'test-key-not-real',
  GEMINI_INPUT_USD_PER_MILLION: '0.5', GEMINI_OUTPUT_USD_PER_MILLION: '3',
  GEMINI_CLASSIFY_INPUT_USD_PER_MILLION: '0.5', GEMINI_CLASSIFY_OUTPUT_USD_PER_MILLION: '3',
};
// Gemini 3.x models get thinkingLevel options (no numeric budget), so the ceiling allowance is the full output cap.
const ENV3 = { ...ENV, GEMINI_MODEL: 'gemini-3.6-flash', GEMINI_CLASSIFY_MODEL: 'gemini-3.6-flash' };
const routerInput = () => sealModelInput('intent_classify', { payload: { text: gated('room rent limit?'), intents: [...CHAT_INTENTS] } });
const chatInput = n => sealModelInput('chat_answer', { payload: {
  question: gated('Is room rent capped?'), history: [],
  facts: Array.from({ length: n }, (_, i) => ({ fact_id: `fact_${i.toString(16).padStart(24, '0')}`, label: gated(`Room rent limit ${i}`), value: gated('1% of sum insured') })),
} });
const digestInput = () => sealModelInput(POLICY_DIGEST_BUILD_TASK, { payload: {
  group: 'G2', sections: [{ key: 'room_icu', heading: 'Room rent and ICU', topics: ['room_rent_limit'] }],
  pages: [{ ref: 'ip:doc1:4', source: 'insurer_wording', page: 4, text: gated('Room rent is limited to 1% of the sum insured per day.') }], own_facts: [],
} });
const routerOut = { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] };
const chatOut = { ...V6_FIELDS, status: 'unknown', answer: 'The facts do not say.', factsUsed: [] };
const authorize = async () => ({ grant: 'g' });
const near = (actual, expected, tolerance = 1e-9) => assert.ok(Math.abs(actual - expected) < tolerance, `${actual} vs ${expected}`);
const hang = ({ abortSignal }) => new Promise((_, reject) => abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true }));
const OUTPUT_CAP = { chat_answer: 1500, intent_classify: 1500, [POLICY_DIGEST_BUILD_TASK]: 8192 };

// Ceiling for the bytes really sent, with an explicit thinking allowance override (default: the one the runner computes for this model).
const ceiling = (task, input, model, allowance) => dispatchCeilingUsd({
  prompt: buildPromptContract(task, input), outputSchema: TASK_OUTPUT_SCHEMAS[task], maxOutputTokens: OUTPUT_CAP[task], maxRetries: 0,
  thinkingAllowanceTokens: allowance ?? thinkingAllowanceTokens({ providerOptions: providerOptionsFor('gemini', task, { model }), maxOutputTokens: OUTPUT_CAP[task] }),
  inputUsdPerMillion: 0.5, outputUsdPerMillion: 3,
});
const defaultAgent = () => async () => ({ output: routerOut, totalUsage: { inputTokens: 100, outputTokens: 20 } });

function build({ agent, createAgent, env = ENV, budget = createHouseholdDayBudget({ maxUsd: 1 }), loadModel = async () => ({ stub: true }) }) {
  const seen = [];
  const events = [];
  const makeAgent = createAgent ?? (settings => ({ generate: async args => { seen.push({ settings, args }); return (agent ?? defaultAgent())(args, seen.length, settings); } }));
  const gateway = createChatModelGateway({ env, router: createModelRouter({ env }), budgetFor: budget, loadModel, createAgent: makeAgent, onEvent: event => events.push(event) });
  return { gateway, seen, events, budget };
}

const callIntent = ({ gateway }, input = routerInput()) => gateway.call({ task: 'intent_classify', input, householdId: 'h1' }).then(() => null, e => e);

// Bare gateway: the runner is a stub, so the rows pin the gateway settle rules alone.
async function bare(liveRunner, { reservationUsd = 0.01 } = {}) {
  const budget = createMemoryBudget(0.02);
  const events = [];
  const gateway = createModelGateway({ mode: 'live', budget, liveRunner, onEvent: event => events.push(event) });
  const outcome = await gateway.execute({ task: 'intent_classify', input: routerInput(), reservationUsd }).then(value => ({ value }), error => ({ error }));
  return { ...outcome, snap: budget.snapshot(), events };
}
const bareSuccess = (inputTokens, outputTokens, costUsd) => ({
  output: routerOut,
  metadata: { contractVersion: AI_CONTRACT_VERSION, mode: 'live', provider: 'gemini', model: 'm', modelVersion: 'm', promptVersion: PROMPT_VERSION, inputTokens, outputTokens, totalTokens: inputTokens + outputTokens, calls: 1, latencyMs: 1, costUsd },
});

// F1 pre-dispatch release

test('E1 a loadModel throw releases the hold and is tagged as not dispatched', async () => {
  const failure = new Error('load failed');
  const run = build({ loadModel: async () => { throw failure; } });
  const error = await callIntent(run);
  assert.equal(error, failure);
  assert.equal(error.modelDispatched, false);
  const snap = await run.budget('h1').snapshot();
  assert.equal(snap.reservedUsd, 0);
  assert.equal(snap.spentUsd, 0);
  assert.equal(run.events.at(-1).dispatched, false);
});

test('E2 a createAgent throw releases the hold and never calls the provider', async () => {
  const seen = [];
  const failure = new Error('agent failed');
  const run = build({ createAgent: () => { seen.push(1); throw failure; } });
  const error = await callIntent(run);
  assert.equal(error, failure);
  assert.equal(error.modelDispatched, false);
  const snap = await run.budget('h1').snapshot();
  assert.equal(snap.reservedUsd, 0);
  assert.equal(snap.spentUsd, 0);
  assert.equal(run.events.at(-1).dispatched, false);
  assert.equal(run.seen.length, 0);
});

test('E3 a non-object throw is wrapped with its cause and released', async () => {
  const run = build({ loadModel: async () => { throw 'boom'; } });
  const error = await callIntent(run);
  assert.ok(error instanceof Error);
  assert.equal(error.modelDispatched, false);
  assert.equal(error.cause, 'boom');
  assert.equal((await run.budget('h1').snapshot()).reservedUsd, 0);
});

test('E4 a chat route setup throw releases the hold (runnerFor throws before dispatch)', async () => {
  const run = build({ loadModel: 'not-a-function' });
  const error = await callIntent(run);
  assert.ok(error instanceof TypeError);
  assert.equal(error.modelDispatched, false);
  const snap = await run.budget('h1').snapshot();
  assert.equal(snap.reservedUsd, 0);
  assert.equal(snap.spentUsd, 0);
});

test('E5 a dispatched network error is still booked at the ceiling and not tagged', async () => {
  const input = routerInput();
  const run = build({ agent: async () => { throw Object.assign(new Error('reset'), { code: 'ECONNRESET' }); } });
  const error = await callIntent(run, input);
  assert.equal(error.code, 'ECONNRESET');
  assert.equal(error.modelDispatched, undefined);
  assert.equal(run.events.at(-1).dispatched, true);
  const snap = await run.budget('h1').snapshot();
  near(snap.spentUsd, ceiling('intent_classify', input, 'gemini-2.5-flash'));
  near(snap.spentUsd, 0.008373, 1e-6);
  assert.equal(snap.reservedUsd, 0);
});

test('E6 concurrent aborted calls on one signal each book their own ceiling and the abort reason is untouched', async () => {
  const controller = new AbortController();
  let reached;
  const threeSeen = new Promise(resolve => { reached = resolve; });
  // Spy on every settle so each call's booked amount is checked against its own input's ceiling, not only the sum.
  const settled = [];
  const inner = createHouseholdDayBudget({ maxUsd: 1 });
  const budget = householdId => {
    const scope = inner(householdId);
    return Object.assign(Object.create(scope), { settle: async (reservation, amount, options) => { settled.push(amount); return scope.settle(reservation, amount, options); } });
  };
  const run = build({ budget, agent: (args, count) => { if (count === 3) reached(); return hang(args); } });
  const inputs = [chatInput(1), chatInput(20), chatInput(1)];
  const calls = inputs.map(input => run.gateway.call({ task: 'chat_answer', input, householdId: 'h1', signal: controller.signal }).then(() => null, e => e));
  await threeSeen;
  controller.abort();
  assert.ok((await Promise.all(calls)).every(Boolean));
  const expected = inputs.map(input => ceiling('chat_answer', input, 'gemini-2.5-flash'));
  assert.equal(settled.length, 3);
  // The settle order follows the abort listeners, not the input order, so compare the sorted amounts one by one.
  const byAmount = (a, b) => a - b;
  [...settled].sort(byAmount).forEach((amount, index) => near(amount, [...expected].sort(byAmount)[index]));
  assert.ok(Math.max(...expected) - Math.min(...expected) > 1e-6, 'inputs must have different ceilings');
  const snap = await run.budget('h1').snapshot();
  near(snap.spentUsd, expected.reduce((sum, value) => sum + value, 0));
  near(snap.reservedUsd, 0);
  assert.equal(Object.hasOwn(controller.signal.reason ?? {}, 'modelDispatched'), false);
});

// F2 zero usage

test('E7 a schema reject with usage {0,0} books the ceiling, not zero', async () => {
  const input = routerInput();
  const run = build({ agent: async () => { throw Object.assign(new Error('No object generated.'), { name: 'AI_NoObjectGeneratedError', usage: { inputTokens: 0, outputTokens: 0 } }); } });
  await callIntent(run, input);
  const snap = await run.budget('h1').snapshot();
  near(snap.spentUsd, ceiling('intent_classify', input, 'gemini-2.5-flash'));
  assert.equal(snap.reservedUsd, 0);
  const event = run.events.at(-1);
  assert.equal(event.costUsd, 0);
  assert.equal(event.inputTokens, 0);
  assert.equal(event.outcome, 'provider_schema');
});

test('E8 a success-shaped schema reject with usage {0,0} books the ceiling', async () => {
  const input = routerInput();
  const run = build({ agent: async () => ({ output: { status: 'unknown' }, totalUsage: { inputTokens: 0, outputTokens: 0 } }) });
  const error = await callIntent(run, input);
  assert.equal(error.code, 'invalid_schema');
  near((await run.budget('h1').snapshot()).spentUsd, ceiling('intent_classify', input, 'gemini-2.5-flash'));
});

test('E9 a success with usage {0,0} still answers and books the ceiling', async () => {
  const input = routerInput();
  const run = build({ agent: async () => ({ output: routerOut, totalUsage: { inputTokens: 0, outputTokens: 0 } }) });
  const result = await run.gateway.call({ task: 'intent_classify', input, householdId: 'h1' });
  assert.equal(result.metadata.costUsd, 0);
  const snap = await run.budget('h1').snapshot();
  near(snap.spentUsd, ceiling('intent_classify', input, 'gemini-2.5-flash'));
  assert.equal(snap.reservedUsd, 0);
  assert.equal(run.events.at(-1).costUsd, 0);
});

test('E10 usage {0,50} is not a real reading and books the ceiling', async () => {
  const input = routerInput();
  const run = build({ agent: async () => { throw Object.assign(new Error('No object generated.'), { name: 'AI_NoObjectGeneratedError', usage: { inputTokens: 0, outputTokens: 50 } }); } });
  await callIntent(run, input);
  near((await run.budget('h1').snapshot()).spentUsd, ceiling('intent_classify', input, 'gemini-2.5-flash'));
});

test('E11 a cost without token counts books the ceiling and rethrows the original error', async () => {
  const failure = Object.assign(new Error('provider failed'), { usageCostUsd: 0.001 });
  const outcome = await bare(async request => { request.dispatchCeilingUsd = 0.004; throw failure; });
  assert.equal(outcome.error, failure);
  near(outcome.snap.spentUsd, 0.004);
  assert.equal(outcome.snap.reservedUsd, 0);
});

test('E12 a zero-usage success with no ceiling books the whole reservation', async () => {
  const outcome = await bare(async () => bareSuccess(0, 0, 0));
  assert.ok(outcome.value);
  near(outcome.snap.spentUsd, 0.01);
  assert.equal(outcome.snap.reservedUsd, 0);
});

test('E13 a real reading {100,20} books exactly its cost', async () => {
  const run = build({ agent: async () => { throw Object.assign(new Error('No object generated.'), { name: 'AI_NoObjectGeneratedError', usage: { inputTokens: 100, outputTokens: 20 } }); } });
  await callIntent(run);
  near((await run.budget('h1').snapshot()).spentUsd, 0.00011, 1e-12);
});

test('E14 a real reading with zero output {100,0} books its cost', async () => {
  const run = build({ agent: async () => { throw Object.assign(new Error('No object generated.'), { name: 'AI_NoObjectGeneratedError', usage: { inputTokens: 100, outputTokens: 0 } }); } });
  await callIntent(run);
  near((await run.budget('h1').snapshot()).spentUsd, 0.00005, 1e-12);
});

test('E15 an embed-shaped success (input only) books its reported cost', async () => {
  const outcome = await bare(async () => bareSuccess(40, 0, 0.00002));
  assert.ok(outcome.value);
  near(outcome.snap.spentUsd, 0.00002, 1e-12);
});

test('E16 an unavailable provider books nothing', async () => {
  const outcome = await bare(async () => ({ unavailable: true, provider: 'gemini', model: 'm', reason: 'no_key' }));
  assert.equal(outcome.snap.spentUsd, 0);
  assert.equal(outcome.snap.reservedUsd, 0);
  assert.equal(outcome.value.metadata.calls, 0);
});

test('E17 an undispatched failure with zero usage is released', async () => {
  const outcome = await bare(async () => { throw Object.assign(new Error('refused'), { modelDispatched: false, usageCostUsd: 0, usageTokens: { inputTokens: 0, outputTokens: 0 } }); });
  assert.equal(outcome.snap.spentUsd, 0);
  assert.equal(outcome.snap.reservedUsd, 0);
});

test('E18 a zero-token success reporting a cost above the reservation keeps that cost', async () => {
  const outcome = await bare(async () => bareSuccess(0, 0, 0.011));
  assert.equal(outcome.error.code, 'reservation_exceeded');
  near(outcome.snap.spentUsd, 0.011);
});

test('E19 a zero-token failure books the larger of reported cost and ceiling, capped at the reservation', async () => {
  const outcome = await bare(async request => { request.dispatchCeilingUsd = 0.004; throw Object.assign(new Error('x'), { usageCostUsd: 0.006, usageTokens: { inputTokens: 0, outputTokens: 0 } }); });
  near(outcome.snap.spentUsd, 0.006);
  assert.equal(outcome.snap.reservedUsd, 0);
});

// F3 thinking allowance

test('E20 thinkingAllowanceTokens uses the numeric budget actually sent, else the output cap', () => {
  const withConfig = thinkingConfig => ({ providerOptions: { google: { thinkingConfig } }, maxOutputTokens: 1500 });
  assert.equal(thinkingAllowanceTokens(withConfig({ thinkingLevel: 'low' })), 1500);
  assert.equal(thinkingAllowanceTokens(withConfig({ thinkingBudget: 1024 })), 1024);
  assert.equal(thinkingAllowanceTokens(withConfig({ thinkingBudget: 0 })), 0);
  assert.equal(thinkingAllowanceTokens(withConfig({ thinkingBudget: -1 })), 1500);
  assert.equal(thinkingAllowanceTokens(withConfig({ thinkingBudget: 1.5 })), 1500);
  assert.equal(thinkingAllowanceTokens(withConfig({ thinkingBudget: '1024' })), 1500);
  assert.equal(thinkingAllowanceTokens({ providerOptions: {}, maxOutputTokens: 1500 }), 1500);
  assert.equal(thinkingAllowanceTokens({ providerOptions: undefined, maxOutputTokens: 1500 }), 1500);
});

test('E21 dispatchCeilingUsd adds the allowance at the output rate and is unchanged without it', () => {
  const args = { prompt: { system: 'ab', evidence: 'é' }, outputSchema: {}, maxOutputTokens: 10, maxRetries: 1, inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
  near(dispatchCeilingUsd({ ...args, thinkingAllowanceTokens: 10 }), 0.001116, 1e-12);
  near(dispatchCeilingUsd(args), 0.001076, 1e-12);
});

test('E22 a Gemini 3.x chat abort books the ceiling with the full-cap allowance, still under the hold', async () => {
  const input = chatInput(1);
  const run = build({ env: ENV3, agent: hang });
  await run.gateway.call({ task: 'chat_answer', input, householdId: 'h1', signal: AbortSignal.timeout(30) }).then(() => null, e => e);
  const snap = await run.budget('h1').snapshot();
  const spent = ceiling('chat_answer', input, 'gemini-3.6-flash');
  near(snap.spentUsd, spent);
  near(spent, ceiling('chat_answer', input, 'gemini-3.6-flash', 0) + (1500 * 3) / 1e6, 1e-12);
  assert.ok(snap.spentUsd < run.gateway.reservationUsd('chat_answer'));
});

test('E23 a Gemini 3.x intent failure adds the 1500-token allowance', async () => {
  const input = routerInput();
  const run = build({ env: ENV3, agent: async () => { throw Object.assign(new Error('reset'), { code: 'ECONNRESET' }); } });
  await callIntent(run, input);
  near((await run.budget('h1').snapshot()).spentUsd, ceiling('intent_classify', input, 'gemini-3.6-flash', 0) + 0.0045, 1e-12);
});

test('E24 a Gemini 2.5 intent failure keeps the zero-budget ceiling exactly', async () => {
  const input = routerInput();
  const run = build({ agent: async () => { throw Object.assign(new Error('reset'), { code: 'ECONNRESET' }); } });
  await callIntent(run, input);
  near((await run.budget('h1').snapshot()).spentUsd, ceiling('intent_classify', input, 'gemini-2.5-flash', 0), 1e-12);
});

test('E25 a Gemini 3.x digest failure with no usage books the whole reservation, not reservation_exceeded', async () => {
  const run = build({ env: ENV3, agent: async () => { throw Object.assign(new Error('reset'), { code: 'ECONNRESET' }); } });
  const error = await run.gateway.call({ task: POLICY_DIGEST_BUILD_TASK, input: digestInput(), householdId: 'h1' }).then(() => null, e => e);
  assert.ok(error);
  assert.notEqual(error.code, 'reservation_exceeded');
  const snap = await run.budget('h1').snapshot();
  near(snap.spentUsd, (48_000 * 0.5 + 8192 * 3) / 1e6, 1e-12);
  assert.equal(snap.reservedUsd, 0);
});

test('E26 reservations are unchanged', () => {
  for (const env of [ENV, ENV3]) {
    const { gateway } = build({ env });
    near(gateway.reservationUsd('chat_answer'), (48_000 * 0.5 + 1500 * 3) / 1e6, 1e-12);
  }
});

// F4 idempotent memory settle

const SCOPES = {
  createMemoryBudget: () => createMemoryBudget(1),
  createBudgetScope: () => createBudgetScope(1),
};

for (const [name, make] of Object.entries(SCOPES)) {
  test(`E27 ${name}: a second settle changes nothing`, async () => {
    const scope = make();
    const reservation = await scope.reserve(0.1, {});
    assert.equal(await scope.settle(reservation, 0.02), true);
    assert.equal(await scope.settle(reservation, 0.02), false);
    const snap = scope.snapshot();
    near(snap.reservedUsd, 0);
    near(snap.spentUsd, 0.02);
    near(snap.availableUsd, 0.98);
  });

  test(`E28 ${name}: the stored amount is released, not the caller's`, async () => {
    const scope = make();
    const reservation = await scope.reserve(0.1, {});
    await scope.settle({ ...reservation, amountUsd: 0.5 }, 0.02);
    near(scope.snapshot().reservedUsd, 0);
  });

  test(`E29 ${name}: an unknown id settles nothing`, async () => {
    const scope = make();
    await scope.reserve(0.1, {});
    const before = scope.snapshot();
    assert.equal(await scope.settle({ id: 'nope', amountUsd: 0.1 }, 0.02), false);
    assert.deepEqual(scope.snapshot(), before);
  });

  test(`E30 ${name}: a failed settle keeps the hold open for a later real settle`, async () => {
    const scope = make();
    const reservation = await scope.reserve(0.1, {});
    assert.equal(await scope.settle(reservation, null, { failed: true }), false);
    near(scope.snapshot().reservedUsd, 0.1);
    assert.equal(await scope.settle(reservation, 0.03), true);
    const snap = scope.snapshot();
    near(snap.reservedUsd, 0);
    near(snap.spentUsd, 0.03);
  });
}

test('E31 createMemoryBudget: an invalid amount throws and leaves the id open', async () => {
  const scope = createMemoryBudget(1);
  const reservation = await scope.reserve(0.1, {});
  await assert.rejects(scope.settle(reservation, -1), { code: 'invalid_gateway_config' });
  assert.equal(await scope.settle(reservation, 0.01), true);
});

test('E32 a double settle through the run budget books the project scope once', async () => {
  const project = createBudgetScope(5);
  const run = createRunBudget(1, project);
  const reservation = await run.reserve(0.1, {});
  await run.settle(reservation, 0.02);
  await run.settle(reservation, 0.02);
  near(run.snapshot().spentUsd, 0.02);
  near(project.snapshot().spentUsd, 0.02);
});

test('E33 the PostgreSQL ledger scope and the memory scope end in the same snapshot', postgresTestOptions(), async t => {
  const { db } = await freshDatabase(t);
  const ledgerScope = createHouseholdDayBudget({ ledger: new RuntimeLimitsRepository(db), maxUsd: 1 })('h1');
  const memoryScope = createBudgetScope(1);
  const sequences = {
    doubleSettle: async scope => { const r = await scope.reserve(0.1, {}); await scope.settle(r, 0.02); await scope.settle(r, 0.02); },
    unknownId: async scope => { await scope.settle({ id: 'nope', amountUsd: 0.1 }, 0.02); },
    failedThenSettle: async scope => { const r = await scope.reserve(0.1, {}); await scope.settle(r, null, { failed: true }); await scope.settle(r, 0.03); },
  };
  for (const run of Object.values(sequences)) {
    await run(ledgerScope);
    await run(memoryScope);
  }
  const ledger = await ledgerScope.snapshot();
  const memory = memoryScope.snapshot();
  near(ledger.reservedUsd, memory.reservedUsd, 1e-9);
  near(ledger.spentUsd, memory.spentUsd, 1e-9);
  near(ledger.availableUsd, memory.availableUsd, 1e-9);
});

test('E34 an abort while loadModel is pending never dispatches and releases the hold', async () => {
  const controller = new AbortController();
  let loadStarted;
  let finishLoad;
  const loading = new Promise(resolve => { loadStarted = resolve; });
  const run = build({ loadModel: () => { loadStarted(); return new Promise(resolve => { finishLoad = () => resolve({ stub: true }); }); } });
  const call = run.gateway.call({ task: 'intent_classify', input: routerInput(), householdId: 'h1', signal: controller.signal }).then(() => null, e => e);
  await loading;
  controller.abort();
  finishLoad();
  const error = await call;
  assert.ok(error);
  assert.equal(run.seen.length, 0, 'generate must never be called');
  const snap = await run.budget('h1').snapshot();
  assert.equal(snap.spentUsd, 0);
  assert.equal(snap.reservedUsd, 0);
  assert.equal(run.events.at(-1).dispatched, false);
  // The tag goes on a fresh error: the shared abort reason may also be thrown by calls that did dispatch.
  assert.equal(Object.hasOwn(controller.signal.reason ?? {}, 'modelDispatched'), false);
});

test('E35 an abort after generate has started stays booked at the ceiling', async () => {
  const controller = new AbortController();
  const input = routerInput();
  let started;
  const generating = new Promise(resolve => { started = resolve; });
  const run = build({ agent: args => { started(); return hang(args); } });
  const call = run.gateway.call({ task: 'intent_classify', input, householdId: 'h1', signal: controller.signal }).then(() => null, e => e);
  await generating;
  controller.abort();
  const error = await call;
  assert.ok(error);
  assert.notEqual(error.modelDispatched, false);
  assert.equal(run.events.at(-1).dispatched, true);
  const snap = await run.budget('h1').snapshot();
  near(snap.spentUsd, ceiling('intent_classify', input, 'gemini-2.5-flash'));
  near(snap.reservedUsd, 0);
});
