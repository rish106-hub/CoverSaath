// T3.11: a failed or aborted model call stops holding budget forever. A schema reject settles at the real usage; a dispatched call that reported
// no usage (abort, timeout, network error) settles at a dispatch ceiling (bytes sent x input rate + full output cap, capped at the reservation).
// Local agent stubs, in-memory or local PostgreSQL budget, no provider call, no network. Synthetic text only. Spec: docs/build/evals/T3.11.md.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createModelRouter } from '../src/integrations/index.js';
import { createChatModelGateway, createHouseholdDayBudget, CHAT_GATEWAY_LIMITS, DIGEST_GATEWAY_LIMITS } from '../src/features/ai-analysis/chat-runtime.js';
import { createModelGateway, createMemoryBudget } from '../src/features/ai-analysis/model-gateway.js';
import { dispatchCeilingUsd, thinkingAllowanceTokens } from '../src/features/ai-analysis/ai-sdk-runner.js';
import { providerOptionsFor } from '../src/features/ai-analysis/prompt-pack.js';
import { buildPromptContract } from '../src/features/ai-analysis/prompts.js';
import { TASK_OUTPUT_SCHEMAS } from '../src/features/ai-analysis/schemas.js';
import { gateText, sealModelInput } from '../src/features/ai-analysis/privacy-evidence-gate.js';
import { CHAT_INTENTS } from '../src/features/ai-analysis/gateway-contract.js';
import { RuntimeLimitsRepository, toMicroUsd } from '../src/backend/repositories/runtime-limits-repository.js';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { sealedCoverageInput } from './support/sealed-input.mjs';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';

const gated = text => gateText(text, { knownIdentifiers: [] });
const ENV = {
  CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'gemini', GEMINI_API_KEY: 'test-key-not-real',
  GEMINI_INPUT_USD_PER_MILLION: '0.5', GEMINI_OUTPUT_USD_PER_MILLION: '3',
  GEMINI_CLASSIFY_INPUT_USD_PER_MILLION: '0.5', GEMINI_CLASSIFY_OUTPUT_USD_PER_MILLION: '3',
};
const routerInput = () => sealModelInput('intent_classify', { payload: { text: gated('room rent limit?'), intents: [...CHAT_INTENTS] } });
const chatInput = n => sealModelInput('chat_answer', { payload: {
  question: gated('Is room rent capped?'), history: [],
  facts: Array.from({ length: n }, (_, i) => ({ fact_id: `fact_${i.toString(16).padStart(24, '0')}`, label: gated(`Room rent limit ${i}`), value: gated('1% of sum insured') })),
} });
const chatOut = { ...V6_FIELDS, status: 'unknown', answer: 'The facts do not say.', factsUsed: [] };
const routerOut = { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] };
const authorize = async () => ({ grant: 'g' });
const near = (actual, expected, tolerance = 1e-9) => assert.ok(Math.abs(actual - expected) < tolerance, `${actual} vs ${expected}`);
const bytes = value => Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value), 'utf8');

const ceiling = (task, input) => dispatchCeilingUsd({
  prompt: buildPromptContract(task, input), outputSchema: TASK_OUTPUT_SCHEMAS[task], maxOutputTokens: 1500, maxRetries: 0,
  // The test ENV runs on the gemini-2.5-flash default: intent gets a 0 thinking budget, chat and digest 1024.
  thinkingAllowanceTokens: thinkingAllowanceTokens({ providerOptions: providerOptionsFor('gemini', task, { model: 'gemini-2.5-flash' }), maxOutputTokens: 1500 }),
  inputUsdPerMillion: 0.5, outputUsdPerMillion: 3,
});
// A stub that never answers: it rejects only when the call signal aborts, with the signal's own reason (as the real SDK does).
const hang = ({ abortSignal }) => new Promise((_, reject) => abortSignal.addEventListener('abort', () => reject(abortSignal.reason), { once: true }));

function build({ agent, budget = createHouseholdDayBudget({ maxUsd: 1 }), loadModel = async () => ({ stub: true }) }) {
  const seen = [];
  const events = [];
  const createAgent = settings => ({ generate: async args => { seen.push({ settings, args }); return agent(args, seen.length, settings); } });
  const gateway = createChatModelGateway({ env: ENV, router: createModelRouter({ env: ENV }), budgetFor: budget, loadModel, createAgent, onEvent: event => events.push(event) });
  return { gateway, seen, events, budget };
}

test('dispatchCeilingUsd is exact and counts the full output cap', () => {
  const args = { prompt: { system: 'ab', evidence: 'é' }, outputSchema: {}, maxOutputTokens: 10, inputUsdPerMillion: 1, outputUsdPerMillion: 2 };
  near(dispatchCeilingUsd({ ...args, maxRetries: 1 }), (((2 + 2 + 2 + 512) * 1) + (10 * 2)) * 2 / 1e6, 1e-15);
  near(dispatchCeilingUsd({ ...args, maxRetries: 1 }), 0.001076, 1e-12);
  near(dispatchCeilingUsd({ ...args, maxRetries: 0 }), 0.000538, 1e-12);
});

test('router-budget abort settles at the ceiling', async () => {
  const { gateway, seen, budget } = build({ agent: hang });
  const input = routerInput();
  await assert.rejects(gateway.callRouted({ task: 'intent_classify', input, householdId: 'h1', signal: AbortSignal.timeout(50), authorize }));
  assert.equal(seen.length, 1);
  const snap = await budget('h1').snapshot();
  const expected = ceiling('intent_classify', input);
  near(snap.reservedUsd, 0);
  near(snap.spentUsd, expected);
  const lowerBound = (bytes(seen[0].settings.instructions) + bytes(seen[0].args.prompt)) * 0.5 / 1e6 + 1500 * 3 / 1e6;
  assert.ok(snap.spentUsd >= lowerBound, 'never under the full output cap');
  assert.ok(snap.spentUsd < gateway.reservationUsd('intent_classify'), 'settled below the reservation');
});

test('turn-deadline abort settles at the ceiling and is not counted as real usage', async () => {
  const { gateway, seen, budget } = build({ agent: hang });
  const input = chatInput(1);
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  const error = await gateway.callRouted({ task: 'chat_answer', input, householdId: 'h1', retryTransient: true, deadlineAt: Date.now() + 100, signal: controller.signal, authorize }).then(() => null, e => e);
  assert.ok(error, 'the call rejects');
  assert.equal(seen.length, 1, 'no retry after a caller abort');
  const snap = await budget('h1').snapshot();
  near(snap.reservedUsd, 0);
  near(snap.spentUsd, ceiling('chat_answer', input));
  assert.ok(snap.spentUsd < gateway.reservationUsd('chat_answer'));
  assert.equal(error.failedUsage.costUsd, 0);
});

test('dispatched throw without usage settles at the ceiling', async () => {
  const input = routerInput();
  const noObject = build({ agent: async () => { throw Object.assign(new Error('No object generated.'), { name: 'AI_NoObjectGeneratedError' }); } });
  await assert.rejects(noObject.gateway.call({ task: 'intent_classify', input, householdId: 'h1' }));
  let snap = await noObject.budget('h1').snapshot();
  near(snap.reservedUsd, 0);
  near(snap.spentUsd, ceiling('intent_classify', input));

  const usageMissing = build({ agent: async () => ({ output: routerOut, totalUsage: undefined }) });
  await assert.rejects(usageMissing.gateway.call({ task: 'intent_classify', input, householdId: 'h1' }), { code: 'usage_unknown' });
  snap = await usageMissing.budget('h1').snapshot();
  near(snap.reservedUsd, 0);
  near(snap.spentUsd, ceiling('intent_classify', input));

  const loadFails = build({ agent: async () => ({ output: routerOut }), loadModel: async () => { throw new Error('load failed'); } });
  await assert.rejects(loadFails.gateway.call({ task: 'intent_classify', input, householdId: 'h1' }));
  snap = await loadFails.budget('h1').snapshot();
  // I351 D1: a throw before agent.generate never reached the provider, so the hold is released (T3.11 used to keep it reserved).
  assert.equal(snap.reservedUsd, 0);
  assert.equal(snap.spentUsd, 0);
});

test('schema reject after a real answer settles at the real cost', async () => {
  const input = routerInput();
  const rejecting = { output: { status: 'unknown' }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
  const direct = build({ agent: async () => rejecting });
  const error = await direct.gateway.call({ task: 'intent_classify', input, householdId: 'h1' }).then(() => null, e => e);
  assert.equal(error.code, 'invalid_schema');
  near(error.usageCostUsd, 0.00011, 1e-12);
  assert.deepEqual(error.usageTokens, { inputTokens: 100, outputTokens: 20 });
  const snap = await direct.budget('h1').snapshot();
  near(snap.spentUsd, 0.00011);
  near(snap.reservedUsd, 0);
  const event = direct.events.at(-1);
  assert.equal(event.outcome, 'provider_schema');
  near(event.costUsd, 0.00011, 1e-12);
  assert.equal(event.inputTokens, 100);

  const routed = build({ agent: async () => rejecting });
  const failure = await routed.gateway.callRouted({ task: 'intent_classify', input, householdId: 'h1', authorize }).then(() => null, e => e);
  assert.equal(failure.code, 'provider_failure');
  assert.equal(failure.errorCode, 'invalid_schema');
  near(failure.failedUsage.costUsd, 0.00011, 1e-12);

  const huge = build({ agent: async () => ({ output: { status: 'unknown' }, totalUsage: { inputTokens: 1_000_000, outputTokens: 1_000_000 } }) });
  await assert.rejects(huge.gateway.call({ task: 'intent_classify', input, householdId: 'h1' }), { code: 'reservation_exceeded' });
  const hugeSnap = await huge.budget('h1').snapshot();
  assert.equal(hugeSnap.spentUsd, huge.gateway.reservationUsd('intent_classify'));
  near(hugeSnap.reservedUsd, 0);
});

const ledgerRows = async db => ({
  reservations: await db.many('SELECT id, state, actual_micro_usd FROM model_budget_reservations ORDER BY id', []),
  scope: await db.one('SELECT reserved_micro_usd, spent_micro_usd FROM model_budget_scopes', []),
});

test('concurrent aborted calls on one shared signal each settle at their own ceiling', postgresTestOptions(), async t => {
  const { db } = await freshDatabase(t);
  const controller = new AbortController();
  let reached;
  const threeSeen = new Promise(resolve => { reached = resolve; });
  const { gateway } = build({ budget: createHouseholdDayBudget({ ledger: new RuntimeLimitsRepository(db), maxUsd: 1 }), agent: (args, count) => { if (count === 3) reached(); return hang(args); } });
  const inputs = [chatInput(1), chatInput(20), chatInput(1)];
  const calls = inputs.map(input => gateway.call({ task: 'chat_answer', input, householdId: 'h1', signal: controller.signal }).then(() => null, e => e));
  await threeSeen;
  controller.abort();
  assert.ok((await Promise.all(calls)).every(Boolean));
  const c1 = ceiling('chat_answer', inputs[0]);
  const c20 = ceiling('chat_answer', inputs[1]);
  assert.ok(c20 > c1);
  const { reservations, scope } = await ledgerRows(db);
  assert.equal(reservations.length, 3);
  assert.ok(reservations.every(row => row.state === 'settled'));
  const expected = [toMicroUsd(c1), toMicroUsd(c1), toMicroUsd(c20)].sort((a, b) => a - b);
  assert.deepEqual(reservations.map(row => Number(row.actual_micro_usd)).sort((a, b) => a - b), expected);
  assert.equal(Number(scope.reserved_micro_usd), 0);
  assert.equal(Number(scope.spent_micro_usd), expected.reduce((a, b) => a + b, 0));
});

test('a retry after a timeout is not double-billed', postgresTestOptions(), async t => {
  const { db } = await freshDatabase(t);
  const ledger = new RuntimeLimitsRepository(db);
  const input = chatInput(1);
  const { gateway, seen } = build({
    budget: createHouseholdDayBudget({ ledger, maxUsd: 1 }),
    agent: async (_args, count) => {
      if (count === 1) throw Object.assign(new Error('t'), { name: 'TimeoutError' });
      return { output: chatOut, totalUsage: { inputTokens: 100, outputTokens: 20 } };
    },
  });
  const result = await gateway.callRouted({ task: 'chat_answer', input, householdId: 'h1', retryTransient: true, deadlineAt: Date.now() + 60_000, authorize });
  assert.equal(seen.length, 2);
  assert.equal(result.failedUsage, undefined);
  const { reservations, scope } = await ledgerRows(db);
  assert.equal(reservations.length, 2);
  assert.ok(reservations.every(row => row.state === 'settled'));
  const actuals = reservations.map(row => Number(row.actual_micro_usd)).sort((a, b) => a - b);
  assert.deepEqual(actuals, [110, toMicroUsd(ceiling('chat_answer', input))].sort((a, b) => a - b));
  const sum = actuals[0] + actuals[1];
  assert.equal(Number(scope.reserved_micro_usd), 0);
  assert.equal(Number(scope.spent_micro_usd), sum);
  for (const row of reservations) assert.equal(await ledger.settleBudget({ id: row.id, actualUsd: 0.5 }), false);
  assert.equal(Number((await ledgerRows(db)).scope.spent_micro_usd), sum);
});

const gatewayInput = () => ({
  context: { caseId: 'case-r3', subjectId: 'adult-r3', purpose: 'Extract requested cover facts.', requestedFields: ['room_rent_limit'] },
  sources: [{ id: 'policy:v1:p1', version: 'v1', page: 1, text: 'Room rent limit is unresolved.', status: 'unknown' }],
  upstream: [],
});

test('no cap raised: ceiling clamps, invalid ceilings and undispatched calls keep their old rules', async () => {
  const run = async ({ ceilingUsd, setCeiling = true, errorFields }) => {
    const budget = createMemoryBudget(0.02);
    const gateway = createModelGateway({ mode: 'live', budget, liveRunner: async request => {
      if (setCeiling) request.dispatchCeilingUsd = ceilingUsd;
      throw Object.assign(new Error('boom'), errorFields);
    } });
    const error = await gateway.execute({ task: 'profile_extraction', input: sealedCoverageInput('profile_extraction', gatewayInput()), reservationUsd: 0.01 }).then(() => null, e => e);
    return { error, snap: budget.snapshot() };
  };
  const clamped = await run({ ceilingUsd: 1, errorFields: { code: 'ECONNRESET' } });
  assert.equal(clamped.error.code, 'ECONNRESET');
  near(clamped.snap.spentUsd, 0.01);
  near(clamped.snap.reservedUsd, 0);
  for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '0.001', undefined]) {
    const held = await run({ ceilingUsd: bad, errorFields: { code: 'ECONNRESET' } });
    near(held.snap.reservedUsd, 0.01);
    assert.equal(held.snap.spentUsd, 0, String(bad));
  }
  const undispatched = await run({ ceilingUsd: 0.005, errorFields: { modelDispatched: false } });
  assert.equal(undispatched.snap.reservedUsd, 0);
  assert.equal(undispatched.snap.spentUsd, 0);
  const real = await run({ ceilingUsd: 0.009, errorFields: { usageCostUsd: 0.002, usageTokens: { inputTokens: 1, outputTokens: 1 } } });
  near(real.snap.spentUsd, 0.002);
  const onError = await run({ setCeiling: false, errorFields: { usageCeilingUsd: 0.005 } });
  near(onError.snap.reservedUsd, 0.01);
  assert.equal(onError.snap.spentUsd, 0);
});

test('no cap raised: an aborted hold frees headroom for the next call, and the limits are unchanged', async () => {
  const probe = build({ agent: hang });
  const reservation = probe.gateway.reservationUsd('chat_answer');
  const tight = createHouseholdDayBudget({ maxUsd: 2 * reservation - 0.0001 });
  const { gateway, seen } = build({ budget: tight, agent: (args, count) => (count === 1 ? hang(args) : { output: chatOut, totalUsage: { inputTokens: 100, outputTokens: 20 } }) });
  await assert.rejects(gateway.call({ task: 'chat_answer', input: chatInput(1), householdId: 'h1', signal: AbortSignal.timeout(20) }));
  await gateway.call({ task: 'chat_answer', input: chatInput(1), householdId: 'h1' });
  assert.equal(seen.length, 2);
  assert.deepEqual({ ...CHAT_GATEWAY_LIMITS }, { maxInputBytes: 48_000, maxOutputTokens: 1_500, timeoutMs: 30_000, maxConcurrentCalls: 4, queueTimeoutMs: 5_000 });
  assert.deepEqual({ ...DIGEST_GATEWAY_LIMITS }, { maxOutputTokens: 8_192, timeoutMs: 120_000 });
  assert.equal(createModelGateway({ mode: 'fixture' }).limits.maxReservationUsd, 0.05);
  near(reservation, (48_000 * 0.5 + 1500 * 3) / 1e6, 1e-12);
});
