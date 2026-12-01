// ADR 0040: digest-only gateway limits (8192 tokens, 120 s, env clamps), Gemini thinking level for the digest and the chat answer, and settling a failed call at its
// real usage. Pure: a local stub agent, an in-memory budget, no database, no provider call. Synthetic text only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createModelRouter } from '../src/integrations/index.js';
import { createChatModelGateway, createHouseholdDayBudget, digestGatewayLimits, CHAT_GATEWAY_LIMITS } from '../src/features/ai-analysis/chat-runtime.js';
import { gateText, sealModelInput } from '../src/features/ai-analysis/privacy-evidence-gate.js';
import { POLICY_DIGEST_BUILD_TASK } from '../src/features/ai-analysis/gateway-contract.js';
import { CHAT_MODEL_ERROR_CLASSES } from '../src/contracts/chat.js';
import { PROVIDER_ERROR_CLASSES } from '../src/features/ai-analysis/provider-error-class.js';
import { providerOptionsFor } from '../src/features/ai-analysis/prompt-pack.js';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';

const gated = text => gateText(text, { knownIdentifiers: [] });
const PAGE = 'Room rent is limited to 1% of the sum insured per day for a single private room.';
const digestInput = () => sealModelInput(POLICY_DIGEST_BUILD_TASK, { payload: {
  group: 'G2', sections: [{ key: 'room_icu', heading: 'Room rent and ICU', topics: ['room_rent_limit'] }],
  pages: [{ ref: 'ip:doc1:4', source: 'insurer_wording', page: 4, text: gated(PAGE) }], own_facts: [],
} });
const chatInput = () => sealModelInput('chat_answer', { payload: { question: gated('Is room rent capped?'), history: [], facts: [{ fact_id: 'fact_0123456789abcdef01234567', label: gated('Room rent limit'), value: gated('1% of sum insured') }] } });
const ENV = (extra = {}) => ({
  CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'gemini', GEMINI_API_KEY: 'test-key-not-real',
  GEMINI_INPUT_USD_PER_MILLION: '0.5', GEMINI_OUTPUT_USD_PER_MILLION: '3',
  GEMINI_CLASSIFY_INPUT_USD_PER_MILLION: '0.5', GEMINI_CLASSIFY_OUTPUT_USD_PER_MILLION: '3', ...extra,
});
const digestOut = { status: 'unknown', lines: [], unknown_topics: [] };
const chatOut = { ...V6_FIELDS, status: 'unknown', answer: 'The facts do not say.', factsUsed: [] };

function build(env, { agent = null, budgetMax = 1 } = {}) {
  const seen = [];
  const createAgent = settings => ({
    generate: async () => {
      seen.push(settings);
      if (agent) return agent(settings);
      return { output: settings.id.endsWith('chat_answer') ? chatOut : digestOut, totalUsage: { inputTokens: 100, outputTokens: 20 } };
    },
  });
  const budget = createHouseholdDayBudget({ maxUsd: budgetMax });
  const gateway = createChatModelGateway({ env, router: createModelRouter({ env }), budgetFor: budget, loadModel: async () => ({ stub: true }), createAgent });
  return { gateway, seen, budget };
}

test('the digest gets 8192 output tokens and 120 s; chat_answer keeps 1500 and 30 s', async () => {
  const env = ENV();
  const { gateway, seen } = build(env);
  await gateway.call({ task: POLICY_DIGEST_BUILD_TASK, input: digestInput(), householdId: 'h1' });
  await gateway.call({ task: 'chat_answer', input: chatInput(), householdId: 'h1' });
  assert.equal(seen[0].maxOutputTokens, 8192);
  assert.equal(seen[1].maxOutputTokens, CHAT_GATEWAY_LIMITS.maxOutputTokens);
  assert.equal(CHAT_GATEWAY_LIMITS.timeoutMs, 30_000);
  assert.deepEqual(digestGatewayLimits({}), { maxOutputTokens: 8192, timeoutMs: 120_000 });
});

test('the timeout follows the task limits: 120 s for a digest call, 30 s for chat', async () => {
  const { gateway } = build(ENV());
  const real = AbortSignal.timeout;
  const timeouts = [];
  AbortSignal.timeout = ms => { timeouts.push(ms); return real.call(AbortSignal, ms); };
  try {
    await gateway.call({ task: POLICY_DIGEST_BUILD_TASK, input: digestInput(), householdId: 'h1' });
    await gateway.call({ task: 'chat_answer', input: chatInput(), householdId: 'h1' });
  } finally { AbortSignal.timeout = real; }
  assert.deepEqual(timeouts, [120_000, 30_000]);
});

test('env overrides are clamped, and a bad value keeps the default', () => {
  assert.deepEqual(digestGatewayLimits({ POLICY_DIGEST_MAX_OUTPUT_TOKENS: '4000', POLICY_DIGEST_TIMEOUT_MS: '60000' }), { maxOutputTokens: 4000, timeoutMs: 60_000 });
  assert.deepEqual(digestGatewayLimits({ POLICY_DIGEST_MAX_OUTPUT_TOKENS: '10', POLICY_DIGEST_TIMEOUT_MS: '5' }), { maxOutputTokens: 1024, timeoutMs: 30_000 });
  assert.deepEqual(digestGatewayLimits({ POLICY_DIGEST_MAX_OUTPUT_TOKENS: '99999', POLICY_DIGEST_TIMEOUT_MS: '999999' }), { maxOutputTokens: 16_384, timeoutMs: 300_000 });
  assert.deepEqual(digestGatewayLimits({ POLICY_DIGEST_MAX_OUTPUT_TOKENS: 'abc', POLICY_DIGEST_TIMEOUT_MS: '' }), { maxOutputTokens: 8192, timeoutMs: 120_000 });
  assert.deepEqual(digestGatewayLimits({ POLICY_DIGEST_MAX_OUTPUT_TOKENS: '1.5' }), { maxOutputTokens: 8192, timeoutMs: 120_000 });
});

test('the reservation follows the task limits', async () => {
  const { gateway } = build(ENV());
  const digest = await gateway.call({ task: POLICY_DIGEST_BUILD_TASK, input: digestInput(), householdId: 'h1' });
  const chat = await gateway.call({ task: 'chat_answer', input: chatInput(), householdId: 'h1' });
  assert.equal(digest.reservation.amountUsd, (48_000 * 0.5 + 8192 * 3) / 1_000_000);
  assert.equal(chat.reservation.amountUsd, (48_000 * 0.5 + 1500 * 3) / 1_000_000);
});

test('Gemini (default model gemini-2.5-flash) gets thinkingBudget 1024 for the digest and the chat answer; nothing for other providers, tasks or CHAT_MODEL_THINKING=default', async () => {
  // The default Gemini model is 2.5 Flash, which takes thinkingBudget (T3.8f); thinkingLevel stays for other Gemini models (gemini-thinking-t38f.test.mjs).
  const expected = { google: { thinkingConfig: { thinkingBudget: 1024 } } };
  const g = build(ENV());
  await g.gateway.call({ task: POLICY_DIGEST_BUILD_TASK, input: digestInput(), householdId: 'h1' });
  await g.gateway.call({ task: 'chat_answer', input: chatInput(), householdId: 'h1' });
  assert.deepEqual(g.seen[0].providerOptions, expected);
  assert.deepEqual(g.seen[1].providerOptions, expected);
  const d = build(ENV({ CHAT_MODEL_THINKING: 'default' }));
  await d.gateway.call({ task: POLICY_DIGEST_BUILD_TASK, input: digestInput(), householdId: 'h1' });
  await d.gateway.call({ task: 'chat_answer', input: chatInput(), householdId: 'h1' });
  assert.deepEqual(d.seen[0].providerOptions, expected, 'the digest is always low');
  assert.equal(d.seen[1].providerOptions, undefined, 'chat_answer follows CHAT_MODEL_THINKING');
  const anthropic = build({ CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic', ANTHROPIC_API_KEY: 'test-key-not-real', ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15' });
  await anthropic.gateway.call({ task: POLICY_DIGEST_BUILD_TASK, input: digestInput(), householdId: 'h1' });
  assert.equal(anthropic.seen[0].providerOptions, undefined);
  assert.deepEqual(providerOptionsFor('gemini', 'fact_extract'), {});
  assert.deepEqual(providerOptionsFor('anthropic', 'chat_answer'), {});
});

test('a failed call that reports its usage is settled at the real cost, not held at the full reservation', async () => {
  const failing = async () => { throw Object.assign(new Error('No object generated.'), { name: 'AI_NoObjectGeneratedError', usage: { inputTokens: 1000, outputTokens: 2000 } }); };
  const { gateway, budget } = build(ENV(), { agent: failing });
  await assert.rejects(gateway.call({ task: POLICY_DIGEST_BUILD_TASK, input: digestInput(), householdId: 'h1' }));
  const snap = await budget('h1').snapshot();
  const cost = (1000 * 0.5 + 2000 * 3) / 1_000_000;
  assert.ok(Math.abs(snap.spentUsd - cost) < 1e-9, JSON.stringify(snap));
  assert.ok(Math.abs(snap.reservedUsd) < 1e-9, 'nothing stays reserved');
});

test('a failed call with no usage settles at a ceiling that counts the full output cap, never at zero', async () => {
  const failing = async () => { throw Object.assign(new Error('boom'), { code: 'ECONNRESET' }); };
  const { gateway, budget } = build(ENV(), { agent: failing });
  await assert.rejects(gateway.call({ task: POLICY_DIGEST_BUILD_TASK, input: digestInput(), householdId: 'h1' }));
  const snap = await budget('h1').snapshot();
  assert.ok(Math.abs(snap.reservedUsd) < 1e-9, JSON.stringify(snap));
  assert.ok(snap.spentUsd >= 8192 * 3 / 1_000_000, JSON.stringify(snap));
  assert.ok(snap.spentUsd < (48_000 * 0.5 + 8192 * 3) / 1_000_000, JSON.stringify(snap));
});

const usageError = (usage, extra = {}) => Object.assign(new Error('No object generated.'), { name: 'AI_NoObjectGeneratedError', ...extra, ...(usage ? { usage } : {}) });
const settleCase = async error => {
  const { gateway, budget } = build(ENV(), { agent: async () => { throw error; } });
  const events = [];
  const rejected = await gateway.call({ task: POLICY_DIGEST_BUILD_TASK, input: digestInput(), householdId: 'h1' }).then(() => null, e => e);
  return { rejected, snap: await budget('h1').snapshot(), events };
};

test('usageCostUsd settle cases: finite settles at cost; negative, NaN and missing stay reserved; not dispatched is released', async () => {
  const ok = await settleCase(Object.assign(new Error('x'), { usageCostUsd: 0.001, usageTokens: { inputTokens: 10, outputTokens: 10 } }));
  assert.ok(Math.abs(ok.snap.spentUsd - 0.001) < 1e-9 && Math.abs(ok.snap.reservedUsd) < 1e-9, JSON.stringify(ok.snap));
  for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, undefined]) {
    const held = await settleCase(Object.assign(new Error('x'), { code: 'ECONNRESET', usageCostUsd: bad, usageTokens: { inputTokens: 1, outputTokens: 1 } }));
    assert.ok(Math.abs(held.snap.reservedUsd) < 1e-9, String(bad));
    assert.ok(held.snap.spentUsd >= 8192 * 3 / 1_000_000, String(bad));
    assert.ok(held.snap.spentUsd < (48_000 * 0.5 + 8192 * 3) / 1_000_000, String(bad));
  }
  const released = await settleCase(Object.assign(new Error('x'), { modelDispatched: false, usageCostUsd: 0.001, usageTokens: { inputTokens: 1, outputTokens: 1 } }));
  assert.equal(released.snap.spentUsd, 0);
  assert.ok(Math.abs(released.snap.reservedUsd) < 1e-9, JSON.stringify(released.snap));
});

test('a failure whose real cost is above the reservation settles at the reservation and ends as reservation_exceeded, real cost on the audit event', async () => {
  const env = ENV();
  const events = [];
  const budget = createHouseholdDayBudget({ maxUsd: 1 });
  const failing = async () => { throw usageError({ inputTokens: 1_000_000, outputTokens: 1_000_000 }); };
  const gateway = createChatModelGateway({ env, router: createModelRouter({ env }), budgetFor: budget, loadModel: async () => ({ stub: true }), createAgent: () => ({ generate: failing }), onEvent: event => events.push(event) });
  const error = await gateway.call({ task: POLICY_DIGEST_BUILD_TASK, input: digestInput(), householdId: 'h1' }).then(() => null, e => e);
  assert.equal(error?.code, 'reservation_exceeded');
  const cost = (1_000_000 * 0.5 + 1_000_000 * 3) / 1_000_000;
  assert.equal(error.usageCostUsd, cost);
  const snap = await budget('h1').snapshot();
  assert.ok(Math.abs(snap.spentUsd - (48_000 * 0.5 + 8192 * 3) / 1_000_000) < 1e-9, 'settled at the reservation');
  assert.ok(Math.abs(snap.reservedUsd) < 1e-9);
  const event = events.find(item => item.outcome === 'reservation_exceeded');
  assert.ok(event, JSON.stringify(events));
  assert.equal(event.costUsd, cost);
  assert.equal(event.inputTokens, 1_000_000);
});

test('the failed-call usage prefers totalUsage over usage, falls back to usage, and an invalid totalUsage is ignored', async () => {
  const cost = (i, o) => (i * 0.5 + o * 3) / 1_000_000;
  const run = async error => (await settleCase(error)).snap.spentUsd;
  const both = usageError({ inputTokens: 1, outputTokens: 1 }, { totalUsage: { inputTokens: 1000, outputTokens: 2000 } });
  assert.ok(Math.abs(await run(both) - cost(1000, 2000)) < 1e-9);
  assert.ok(Math.abs(await run(usageError({ inputTokens: 1000, outputTokens: 1000 })) - cost(1000, 1000)) < 1e-9);
  const badTotal = usageError({ inputTokens: 10, outputTokens: 20 }, { totalUsage: { inputTokens: undefined, outputTokens: 5 } });
  assert.ok(Math.abs(await run(badTotal) - cost(10, 20)) < 1e-9);
});

test('worstReservationUsd comes from the real reservation and grows with the digest max output tokens; callRouted returns failed usage', async () => {
  const small = build(ENV({ POLICY_DIGEST_MAX_OUTPUT_TOKENS: '2048' })).gateway;
  const large = build(ENV({ POLICY_DIGEST_MAX_OUTPUT_TOKENS: '16384' })).gateway;
  assert.equal(small.worstReservationUsd(POLICY_DIGEST_BUILD_TASK), (48_000 * 0.5 + 2048 * 3) / 1_000_000);
  assert.equal(large.worstReservationUsd(POLICY_DIGEST_BUILD_TASK), (48_000 * 0.5 + 16384 * 3) / 1_000_000);
  assert.ok(large.worstReservationUsd(POLICY_DIGEST_BUILD_TASK) > small.worstReservationUsd(POLICY_DIGEST_BUILD_TASK));
  assert.equal(large.reservationUsd('chat_answer', 'gemini'), (48_000 * 0.5 + 1500 * 3) / 1_000_000);
  const failing = async () => { throw usageError({ inputTokens: 1000, outputTokens: 2000 }); };
  const { gateway } = build(ENV(), { agent: failing });
  const error = await gateway.callRouted({ task: POLICY_DIGEST_BUILD_TASK, input: digestInput(), householdId: 'h1', authorize: async () => ({ grantId: 'g' }) }).then(() => null, e => e);
  assert.equal(error?.code, 'provider_failure');
  assert.ok(Math.abs(error.failedUsage.costUsd - (1000 * 0.5 + 2000 * 3) / 1_000_000) < 1e-9);
  assert.equal(error.failedUsage.outputTokens, 2000);
});

test('the chat contract lists every model_error_class a turn can carry', () => {
  for (const name of [...PROVIDER_ERROR_CLASSES, 'budget_refused', 'consent_required']) assert.ok(CHAT_MODEL_ERROR_CLASSES.includes(name), name);
});
