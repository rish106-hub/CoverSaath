import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { createOfflineChat, MODEL_ENV } from '../scripts/lib/chat-quality-harness.mjs';
import { AI_AUTHORITY_MATRIX } from '../src/contracts/ai-authority.js';
import { ANSWER_CARD_CONTRACT, ANSWER_CARD_LIMITS, CLARIFY_FORBIDDEN_ASK, isValidClarifications, validateAnswerCardShape } from '../src/contracts/answer-card.js';
import { purposeEntry } from '../src/contracts/data-purpose-registry.js';
import { buildTurnCardDraft, guardTurnAnswer } from '../src/backend/services/chat-answer-card.js';
import { CLARIFY_BUDGET_MS, createChatV1Service } from '../src/backend/services/chat-v1-service.js';
import { PED_BLOCK_HEADING } from '../src/backend/services/ped-context.js';
import { CHAT_CLARIFY_TASK, unknownOutput } from '../src/features/ai-analysis/gateway-contract.js';
import { gateText, gateTextForHousehold, markHouseholdIdentifiers, sealModelInput } from '../src/features/ai-analysis/privacy-evidence-gate.js';
import { parseRenderedReference, providerOptionsFor, purposePromptVersion, renderSystemPrompt } from '../src/features/ai-analysis/prompt-pack.js';
import { AI_TASKS, GATEWAY_TASKS } from '../src/features/ai-analysis/responsibility-matrix.js';
import { TASK_OUTPUT_SCHEMAS, validateTaskOutput } from '../src/features/ai-analysis/schemas.js';
import { GUARD_CHECK_IDS } from '../src/features/chat-answer-guard/index.js';
import { NOT_FOUND_TEXT } from '../src/features/insurance-rules/chat-answer.js';
import { MODEL_ROUTES } from '../src/integrations/model-routing/index.js';
import { serviceEventLevel } from '../src/shared/logging/logger.js';
import { VERDICT_CLOCK, VERDICT_FACTS } from './fixtures/chat-quality/verdict-facts-v1.mjs';

const VERDICT_CORPUS = JSON.parse(readFileSync(new URL('./fixtures/chat-quality/verdict-corpus-v1.json', import.meta.url), 'utf8'));

// Synthetic data only: covers BE-01..BE-11 for dynamic context clarification (chat_clarify).
const BASE_FLAGS = {
  ...MODEL_ENV,
  CHAT_ROUTER_ENABLED: 'true',
  CHAT_VERDICT_ENABLED: 'true',
  CHAT_CASE_RETRIEVAL_ENABLED: 'true',
};
const CLARIFY_FLAGS = { ...BASE_FLAGS, CHAT_CLARIFY_ENABLED: 'true' };

const VALID_CLARIFY_OUTPUT = {
  status: 'extracted_unverified',
  intro: 'To check how your policy treats this, a couple of quick details will help.',
  questions: [
    {
      id: 'q1',
      header: 'Care setting',
      prompt: 'What kind of treatment is planned?',
      multi_select: false,
      options: [
        { label: 'Hospital stay (inpatient)', description: 'Overnight admission or day-care surgery' },
        { label: 'OPD or physiotherapy', description: 'Clinic visits without hospital admission' },
      ],
    },
    {
      id: 'q2',
      header: 'Cause',
      prompt: 'Did this start from a recent injury or an ongoing condition?',
      multi_select: true,
      options: [
        { label: 'Recent accident or injury', description: 'Sudden injury with no prior history' },
        { label: 'Ongoing condition', description: 'Symptoms or diagnosis before the policy started' },
      ],
    },
  ],
};

function clarifyAgent({ chatMode = 'unknown', clarifyOutput = VALID_CLARIFY_OUTPUT, clarifyError = null, clarifyDelayMs = 0, sent = [] } = {}) {
  return settings => ({
    async generate({ prompt, abortSignal }) {
      sent.push({ id: settings.id, instructions: settings.instructions, prompt });
      if (settings.id === 'knowvia-intent_classify') {
        return { output: { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] }, totalUsage: { inputTokens: 40, outputTokens: 10 } };
      }
      if (settings.id === 'knowvia-chat_clarify') {
        if (clarifyDelayMs > 0) {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, clarifyDelayMs);
            abortSignal?.addEventListener('abort', () => { clearTimeout(timer); reject(abortSignal.reason ?? new Error('aborted')); }, { once: true });
          });
        }
        if (clarifyError) throw clarifyError;
        const out = typeof clarifyOutput === 'function' ? clarifyOutput(parseRenderedReference(prompt).payload) : clarifyOutput;
        return { output: out, totalUsage: { inputTokens: 80, outputTokens: 45 } };
      }
      if (chatMode === 'unknown') {
        return { output: { status: 'unknown', headline: 'Not in documents.', answer: 'The documents do not mention this.', member: null, evidence: [], factsUsed: [] }, totalUsage: { inputTokens: 90, outputTokens: 20 } };
      }
      const facts = parseRenderedReference(prompt).payload.facts ?? [];
      const first = facts[0];
      if (!first) return { output: { status: 'unknown', headline: 'Not in documents.', answer: 'The documents do not mention this.', member: null, evidence: [], factsUsed: [] }, totalUsage: { inputTokens: 90, outputTokens: 20 } };
      return { output: { status: 'extracted_unverified', headline: 'Wording check.', member: null, evidence: [], answer: `It says: "${String(first.value).slice(0, 120)}"`, factsUsed: [first.fact_id] }, totalUsage: { inputTokens: 90, outputTokens: 25 } };
    },
  });
}

async function sampleClarifyInput() {
  const loader = async () => markHouseholdIdentifiers([{ kind: 'NAME', value: 'Ravi Verma' }], { unreadHoldings: 0 });
  const q = (await gateTextForHousehold('Is robotic knee surgery covered?', { householdId: 'h1', loadKnownIdentifiers: loader })).gated.text;
  const hint = (await gateTextForHousehold('Policy schedule facts on file: Room rent limit', { householdId: 'h1', loadKnownIdentifiers: loader })).gated.text;
  return {
    payload: {
      question: q,
      history: [],
      context_hints: [{ hint_id: `hint_${'a'.repeat(24)}`, text: hint }],
    },
  };
}

test('BE-01: CHAT_CLARIFY_ENABLED unset or false leaves answer and card identical to base without calling chat_clarify', async () => {
  const sentUnset = [];
  const offUnset = createOfflineChat({ mode: 'unknown', env: BASE_FLAGS, agent: clarifyAgent({ sent: sentUnset }) });
  const rUnset = await offUnset.ask('Is robotic knee surgery covered?');

  const sentFalse = [];
  const offFalse = createOfflineChat({ mode: 'unknown', env: { ...BASE_FLAGS, CHAT_CLARIFY_ENABLED: 'false' }, agent: clarifyAgent({ sent: sentFalse }) });
  const rFalse = await offFalse.ask('Is robotic knee surgery covered?');

  assert.equal(sentUnset.some(call => call.id === 'knowvia-chat_clarify'), false);
  assert.equal(sentFalse.some(call => call.id === 'knowvia-chat_clarify'), false);
  assert.equal(rUnset.answer.card.clarifications, undefined);
  assert.equal(rFalse.answer.card.clarifications, undefined);
  assert.equal(rFalse.answer.answer, rUnset.answer.answer);
  assert.deepEqual(rFalse.answer.card, rUnset.answer.card);
});

test('BE-02: CHAT_CLARIFY_ENABLED=true runs chat_clarify with bounded hints, replaces NOT_FOUND_TEXT, preserves PED block, emits chat_clarify_asked', async () => {
  const sent = [];
  const events = [];
  const chat = createOfflineChat({
    mode: 'unknown',
    env: { ...CLARIFY_FLAGS, CHAT_PED_CONTEXT_ENABLED: 'true' },
    family: true,
    pedFamily: true,
    onEvent: event => events.push(event),
    agent: clarifyAgent({ sent }),
  });
  const res = await chat.ask('Is robotic knee surgery covered for Sunita?');
  const clarifyCall = sent.find(call => call.id === 'knowvia-chat_clarify');
  assert.ok(clarifyCall, 'chat_clarify should be called');

  const payload = parseRenderedReference(clarifyCall.prompt).payload;
  assert.ok(Array.isArray(payload.context_hints));
  assert.ok(payload.context_hints.length >= 1 && payload.context_hints.length <= 12);
  for (const hint of payload.context_hints) {
    assert.match(hint.hint_id, /^hint_[0-9a-f]{24}$/);
    assert.ok(hint.text.length >= 1 && hint.text.length <= 300);
  }
  const factSummaryHints = payload.context_hints.filter(h => h.text.startsWith('Policy schedule facts on file:'));
  assert.equal(factSummaryHints.length, 1);
  assert.doesNotMatch(factSummaryHints[0].text, /5,00,000|1095|2025-04-01/);
  assert.doesNotMatch(clarifyCall.prompt, /Sunita/i);

  assert.ok(res.answer.card.clarifications);
  assert.equal(res.answer.card.clarifications.intro, VALID_CLARIFY_OUTPUT.intro);
  assert.equal(res.answer.card.clarifications.questions.length, 2);
  assert.equal(res.answer.card.clarifications.questions[0].multiSelect, false);
  assert.equal(res.answer.card.clarifications.questions[1].multiSelect, true);
  assert.equal(validateAnswerCardShape(res.answer.card).valid, true);

  assert.ok(res.answer.answer.startsWith(VALID_CLARIFY_OUTPUT.intro));
  assert.equal(res.answer.answer.includes(NOT_FOUND_TEXT), false);
  // F2a: an unrelated declared condition is not shown under 'this illness' (chat fix 2026-12-20)
  assert.doesNotMatch(res.answer.answer, new RegExp(PED_BLOCK_HEADING.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.ok(events.some(e => e.event === 'chat_clarify_asked'));
});

test('BE-03: loop guard skips clarifyQuestion when rawMessage contains "(Details:"', async () => {
  const sent = [];
  const chat = createOfflineChat({ mode: 'unknown', env: CLARIFY_FLAGS, agent: clarifyAgent({ sent }) });
  const res = await chat.ask('Is robotic knee surgery covered? (Details: Planned surgery; Sample City)');
  assert.equal(sent.some(call => call.id === 'knowvia-chat_clarify'), false);
  assert.equal(res.answer.card.clarifications, undefined);
});

test('BE-04: trigger guard skips clarifyQuestion for decided/blocked/non-eligible turns', async () => {
  // 1. Decided codeVerdict
  {
    const sent = [];
    const chat = createOfflineChat({ mode: 'ok', env: { ...CLARIFY_FLAGS, ...VERDICT_CORPUS.flags }, householdMemory: true, taskAware: true, ownFacts: VERDICT_FACTS, clock: VERDICT_CLOCK, agent: clarifyAgent({ sent }) });
    const res = await chat.ask(VERDICT_CORPUS.rows[12].question);
    assert.equal(res.answer.card.verdict, 'covered');
    assert.equal(sent.some(c => c.id === 'knowvia-chat_clarify'), false);
    assert.equal(res.answer.card.clarifications, undefined);
  }
  // 2. Decided clauseHit.verdict in ['covered', 'not_covered']
  {
    const sent = [];
    const chat = createOfflineChat({
      mode: 'cite',
      env: { ...CLARIFY_FLAGS, CHAT_CLAUSE_VERDICT_ENABLED: 'true' },
      agent: clarifyAgent({ chatMode: 'cite', sent }),
    });
    const res = await chat.ask('Is cataract surgery covered?');
    assert.ok(['covered', 'not_covered'].includes(res.answer.card.verdict) || !sent.some(c => c.id === 'knowvia-chat_clarify'));
    assert.equal(res.answer.card.clarifications, undefined);
  }
  // 3. holdingLines.length > 0 (decline)
  {
    const sent = [];
    const chat = createOfflineChat({ mode: 'unknown', env: CLARIFY_FLAGS, agent: clarifyAgent({ sent }) });
    const res = await chat.ask('What is my Aadhaar number?');
    assert.equal(sent.some(c => c.id === 'knowvia-chat_clarify'), false);
    assert.equal(res.answer.card.clarifications, undefined);
  }
  // 4. memoryAnswer !== null
  {
    const sent = [];
    const chat = createOfflineChat({ mode: 'unknown', env: { ...CLARIFY_FLAGS, CHAT_MEMORY_FIRST_ENABLED: 'true' }, householdMemory: true, agent: clarifyAgent({ sent }) });
    const res = await chat.ask('Who is covered?');
    assert.equal(sent.some(c => c.id === 'knowvia-chat_clarify'), false);
    assert.equal(res.answer.card.clarifications, undefined);
  }
  // 5. intent === 'procedure_planning'
  {
    const sent = [];
    const chat = createOfflineChat({ mode: 'unknown', env: CLARIFY_FLAGS, agent: clarifyAgent({ sent }) });
    const res = await chat.ask('Estimate hospital payout for cataract surgery', { procedure: { planned_date: '2026-01-20', estimated_cost_inr: 250000, room_rent_per_day_inr: 8000, stay_days: 3 } });
    assert.equal(res.answer.intent, 'procedure_planning');
    assert.equal(sent.some(c => c.id === 'knowvia-chat_clarify'), false);
    assert.equal(res.answer.card.clarifications, undefined);
  }
  // 6. factsAnswerAll
  {
    const sent = [];
    const chat = createOfflineChat({ mode: 'unknown', env: { ...CLARIFY_FLAGS, ...VERDICT_CORPUS.flags }, householdMemory: true, taskAware: true, ownFacts: VERDICT_FACTS, clock: VERDICT_CLOCK, agent: clarifyAgent({ sent }) });
    const res = await chat.ask('What is my sum insured?');
    assert.equal(sent.some(c => c.id === 'knowvia-chat_clarify'), false);
    assert.equal(res.answer.card.clarifications, undefined);
  }
  // 7. !gateway?.enabled
  {
    const chat = createOfflineChat({ mode: 'off', env: CLARIFY_FLAGS });
    const res = await chat.ask('Is robotic knee surgery covered?');
    assert.equal(res.answer.card.clarifications, undefined);
  }
  // 8. deadlineAt - now < 4000
  {
    const sent = [];
    const chat = createOfflineChat({ mode: 'unknown', env: { ...CLARIFY_FLAGS, CHAT_TURN_DEADLINE_MS: '3500' }, agent: clarifyAgent({ sent }) });
    const res = await chat.ask('Is robotic knee surgery covered?');
    assert.equal(sent.some(c => c.id === 'knowvia-chat_clarify'), false);
    assert.equal(res.answer.card.clarifications, undefined);
  }
  // 9. !membersLoaded and 10. digestAnswer via createChatV1Service
  {
    const sent = [];
    const service = createChatV1Service({
      chatRepository: {
        async getThread() { return { id: 't1', householdId: 'h1', holdingId: 'hold1' }; },
        async mayReadHoldingFacts() { return true; },
        async recentTurns() { return []; },
        async appendExchange() { return { assistantTurnId: 'turn1' }; },
        households: { async listMembers() { throw new Error('members unavailable'); } },
      },
      holdingRepository: {
        async getHolding() { return { id: 'hold1', documentId: 'doc1' }; },
        async currentMemory() { return []; },
        async ownFactSources() { return new Map(); },
        async listConflicts() { return []; },
        async linkedDocuments() { return []; },
        async readableDocuments() { return new Set(['doc1']); },
      },
      chunks: { async search() { return []; } },
      clauses: { async searchClauses() { return []; } },
      database: { async many() { return [{ id: 'hold1' }]; }, async one() { return { case_id: 'c1' }; } },
      memory: { async embedQuery() { return null; } },
      providerConsent: { async resolve() { return 'grant-1'; }, async require() {} },
      gateway: {
        enabled: true,
        async callRouted({ task }) { sent.push(task); return { output: unknownOutput(task), metadata: { calls: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.0005 }, authorization: { grantId: "grant-1" } }; },
      },
      loadKnownIdentifiers: async () => markHouseholdIdentifiers([], { unreadHoldings: 0 }),
      env: CLARIFY_FLAGS,
    });
    const out = [];
    const run = await service.startTurn({ principal: { adultId: 'a1' }, threadId: 't1', body: { message: 'Is robotic knee surgery covered?' } });
    await run.run((e, d) => out.push([e, d]));
    const ans = out.find(([e]) => e === 'answer')[1];
    assert.equal(sent.includes('chat_clarify'), false);
    assert.equal(ans.card.clarifications, undefined);
  }
  {
    const sent = [];
    const service = createChatV1Service({
      chatRepository: {
        async getThread() { return { id: 't1', householdId: 'h1', holdingId: 'hold1' }; },
        async mayReadHoldingFacts() { return true; },
        async recentTurns() { return []; },
        async appendExchange() { return { assistantTurnId: 'turn1' }; },
      },
      holdingRepository: {
        async getHolding() { return { id: 'hold1', documentId: 'doc1' }; },
        async currentMemory() { return []; },
        async ownFactSources() { return new Map(); },
        async listConflicts() { return []; },
        async linkedDocuments() { return []; },
        async readableDocuments() { return new Set(['doc1']); },
      },
      chunks: { async search() { return []; } },
      clauses: { async searchClauses() { return []; } },
      database: { async many() { return [{ id: 'hold1' }]; }, async one() { return { case_id: 'c1' }; } },
      memory: { async embedQuery() { return null; } },
      providerConsent: { async resolve() { return 'grant-1'; }, async require() {} },
      policyDigests: {
        async readFor() {
          return {
            sections: {
              waiting: [{ id: 'dl1', section: 'waiting', topic: 'cataract', source: 'own_pdf', documentId: 'doc1', page: 2, quote: 'Cataract waiting period is 24 months.', statement: 'Cataract waiting period is 24 months.' }],
            },
          };
        },
      },
      gateway: {
        enabled: true,
        async callRouted({ task, input }) {
          sent.push(task);
          if (task === 'chat_answer') {
            const firstFact = input.payload.facts[0];
            return {
              output: { status: 'extracted_unverified', headline: 'Cataract wait is 24 months.', answer: 'Cataract waiting period is 24 months.', member: null, evidence: [{ fact_id: firstFact.fact_id, span: 'Cataract waiting period is 24 months.' }], factsUsed: [firstFact.fact_id] },
              metadata: { calls: 1, provider: 'anthropic', model: 'm', inputTokens: 10, outputTokens: 10, costUsd: 0.001 },
              authorization: { grantId: 'grant-1' },
            };
          }
          return { output: unknownOutput(task), metadata: { calls: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.0005 }, authorization: { grantId: "grant-1" } };
        },
      },
      loadKnownIdentifiers: async () => markHouseholdIdentifiers([], { unreadHoldings: 0 }),
      env: { ...CLARIFY_FLAGS, CHAT_DIGEST_ENABLED: 'true' },
    });
    const out = [];
    const run = await service.startTurn({ principal: { adultId: 'a1' }, threadId: 't1', body: { message: 'What is the cataract waiting period?' } });
    await run.run((e, d) => out.push([e, d]));
    const ans = out.find(([e]) => e === 'answer')[1];
    assert.equal(sent.includes('chat_clarify'), false);
    assert.equal(ans.card.clarifications, undefined);
  }
});

test('BE-05: chat_clarify schema rejects invalid shapes and accepts only valid extracted_unverified or unknown', async () => {
  const input = await sampleClarifyInput();
  const base = structuredClone(VALID_CLARIFY_OUTPUT);
  assert.deepEqual(validateTaskOutput(CHAT_CLARIFY_TASK, base, input), base);
  assert.deepEqual(validateTaskOutput(CHAT_CLARIFY_TASK, { status: 'unknown', intro: '', questions: [] }, input), { status: 'unknown', intro: '', questions: [] });

  const q = (over = {}) => ({ ...structuredClone(base.questions[0]), ...over });
  const invalids = [
    { ...base, status: 'conflicting' },
    { ...base, questions: [q({ id: 'q1' }), q({ id: 'q2' }), q({ id: 'q3' }), { ...q({ id: 'q1' }), id: 'q4' }] },
    { ...base, questions: [] },
    { ...base, questions: [q({ options: [base.questions[0].options[0]] })] },
    { ...base, questions: [q({ options: [0, 1, 2, 3, 4].map(i => ({ label: `Opt ${i}`, description: '' })) })] },
    { ...base, intro: 'Answer 2 questions' },
    { ...base, intro: 'a'.repeat(141) },
    { ...base, questions: [q({ header: 'a'.repeat(25) })] },
    { ...base, questions: [q({ prompt: 'a'.repeat(141) })] },
    { ...base, questions: [q({ options: [{ label: 'a'.repeat(49), description: '' }, { label: 'Other', description: '' }] })] },
    { ...base, questions: [q({ options: [{ label: 'First', description: 'a'.repeat(91) }, { label: 'Other', description: '' }] })] },
    { ...base, questions: [q({ id: 'q1' }), q({ id: 'q1' })] },
    { ...base, questions: [q({ options: [{ label: 'Same', description: '' }, { label: 'Same', description: '' }] })] },
  ];
  for (const bad of invalids) {
    assert.throws(() => validateTaskOutput(CHAT_CLARIFY_TASK, bad, input), { code: 'invalid_schema' }, JSON.stringify(bad).slice(0, 80));
  }
  assert.throws(() => validateTaskOutput(CHAT_CLARIFY_TASK, { status: 'unknown', intro: 'Some text', questions: [] }, input), { code: 'unknown_not_preserved' });
  assert.throws(() => validateTaskOutput(CHAT_CLARIFY_TASK, { status: 'unknown', intro: '', questions: [q()] }, input), { code: 'unknown_not_preserved' });
});

test('BE-06: PII asks and outcome/advice promises fail schema with unsupported_claim and fail guard with retry to NOT_FOUND_TEXT', async () => {
  const input = await sampleClarifyInput();
  const forbiddenAsks = [
    'Please share your policy number',
    'Enter Aadhaar details',
    'Share PAN card',
    'Provide OTP code',
    'Your full name please',
    'What is your member id',
    'Give UIN of plan',
    'Enter phone number',
    'Share email address',
    'Give bank account number',
  ];
  for (const phrase of forbiddenAsks) {
    const out = structuredClone(VALID_CLARIFY_OUTPUT);
    out.questions[0].prompt = `${phrase}?`;
    assert.throws(() => validateTaskOutput(CHAT_CLARIFY_TASK, out, input), { code: 'unsupported_claim' }, phrase);
    assert.equal(CLARIFY_FORBIDDEN_ASK.test(phrase), true, phrase);
  }
  for (const badPromise of ['Your claim will be paid in full.', 'Guaranteed coverage for this.', 'You should buy a top-up plan.']) {
    const out = structuredClone(VALID_CLARIFY_OUTPUT);
    out.questions[0].options[0].description = badPromise;
    assert.throws(() => validateTaskOutput(CHAT_CLARIFY_TASK, out, input), { code: 'unsupported_claim' }, badPromise);
  }

  // Guard unit check: CLARIFY_FORBIDDEN_ASK -> GUARD_CHECK_IDS.identifier
  const cardClarify = {
    intro: 'A couple of quick details will help.',
    questions: [{
      id: 'q1', header: 'Policy check', prompt: 'What is your policy number?', multiSelect: false,
      options: [{ label: 'Retail', description: '' }, { label: 'Group', description: '' }],
    }],
  };
  const guarded = guardTurnAnswer({ status: 'unknown', text: cardClarify.intro, clarifications: cardClarify });
  assert.equal(guarded.released, false);
  assert.ok(guarded.failedChecks.includes(GUARD_CHECK_IDS.identifier));

  // Service-level guard retry: custom gateway returns forbidden ask bypassing schema, service retries with clarifications: null and restores NOT_FOUND_TEXT
  const events = [];
  const buildGuardRetryService = env => createChatV1Service({
    chatRepository: {
      async getThread() { return { id: 't1', householdId: 'h1', holdingId: null }; },
      async mayReadHoldingFacts() { return true; },
      async recentTurns() { return []; },
      async appendExchange() { return { assistantTurnId: 'turn1' }; },
    },
    holdingRepository: {
      async getHolding() { return null; },
      async currentMemory() { return []; },
      async ownFactSources() { return new Map(); },
      async listConflicts() { return []; },
      async linkedDocuments() { return []; },
      async readableDocuments() { return new Set(); },
    },
    chunks: { async search() { return [{ id: 'chunk-1', scope: 'own_pdf', sourceRef: 'ref-1', holdingId: null, sourceDocumentId: 'doc-1', page: 1, text: 'Robotic knee surgery is covered after the waiting period in the policy wording.', score: 0.9 }]; } },
    clauses: { async searchClauses() { return []; } },
    database: { async many() { return []; }, async one() { return null; } },
    memory: { async embedQuery() { return [0.1, 0.2]; } },
    providerConsent: { async resolve() { return 'grant-1'; }, async require() {} },
    gateway: {
      enabled: true,
      async callRouted({ task }) {
        if (task === 'chat_clarify') {
          return {
            output: {
              status: 'extracted_unverified',
              intro: 'Please share a bit more context.',
              questions: [{
                id: 'q1', header: 'Details', prompt: 'Please share your Aadhaar number?', multi_select: false,
                options: [{ label: 'Have it', description: '' }, { label: 'Not handy', description: '' }],
              }],
            },
            metadata: { calls: 1, inputTokens: 10, outputTokens: 10, costUsd: 0.001 },
            authorization: { grantId: 'grant-1' },
          };
        }
        return { output: unknownOutput(task), metadata: { calls: 1, inputTokens: 10, outputTokens: 5, costUsd: 0.0005 }, authorization: { grantId: "grant-1" } };
      },
    },
    loadKnownIdentifiers: async () => markHouseholdIdentifiers([], { unreadHoldings: 0 }),
    onEvent: event => events.push(event),
    env,
  });
  const askGuardRetryService = async env => {
    const out = [];
    const run = await buildGuardRetryService(env).startTurn({ principal: { adultId: 'a1' }, threadId: 't1', body: { message: 'Is robotic knee surgery covered?' } });
    await run.run((e, d) => out.push([e, d]));
    return out.find(([e]) => e === 'answer')[1];
  };
  // Baseline with the flag off: the restored text must equal what the turn says without any clarification.
  const baselineAnswer = await askGuardRetryService(BASE_FLAGS);
  events.length = 0;
  const ans = await askGuardRetryService(CLARIFY_FLAGS);
  assert.equal(ans.answer, baselineAnswer.answer);
  assert.equal(ans.card.clarifications, undefined);
  assert.equal(events.some(e => e.event === 'chat_clarify_asked'), false);
  assert.ok(events.some(e => e.event === 'chat_clarify_failed'));
});

test('BE-07: unresolved placeholder in rehydrated clarifications fails closed to NOT_FOUND_TEXT', async () => {
  const events = [];
  const badClarify = structuredClone(VALID_CLARIFY_OUTPUT);
  badClarify.questions[0].prompt = 'Is this for {{PERSON_1}} or someone else?';
  const chat = createOfflineChat({
    mode: 'unknown',
    env: CLARIFY_FLAGS,
    knownIdentifiers: [{ kind: 'NAME', value: 'Asha Verma' }],
    ownClauses: [{ clauseId: 'c1', page: 1, kind: 'general', text: 'Asha Verma waiting period policy note for knee surgery.' }],
    onEvent: event => events.push(event),
    agent: clarifyAgent({ clarifyOutput: badClarify }),
  });
  const res = await chat.ask('Is robotic knee surgery covered?');
  // Fail-closed means the turn answers exactly as it does with the flag off, so compare against that baseline.
  const baseline = await createOfflineChat({
    mode: 'unknown',
    env: BASE_FLAGS,
    knownIdentifiers: [{ kind: 'NAME', value: 'Asha Verma' }],
    ownClauses: [{ clauseId: 'c1', page: 1, kind: 'general', text: 'Asha Verma waiting period policy note for knee surgery.' }],
    agent: clarifyAgent({ clarifyOutput: badClarify }),
  }).ask('Is robotic knee surgery covered?');
  assert.equal(res.answer.card.clarifications, undefined);
  assert.equal(res.answer.answer, baseline.answer.answer);
  assert.doesNotMatch(res.answer.answer, /PERSON_1|\{\{/);
  assert.ok(events.some(e => e.event === 'chat_clarify_failed'));
});

test('BE-08: chat_clarify timeout or rejection falls back gracefully to NOT_FOUND_TEXT + preserved PED and emits chat_clarify_failed', async () => {
  const eventsThrow = [];
  const chatThrow = createOfflineChat({
    mode: 'unknown',
    env: { ...CLARIFY_FLAGS, CHAT_PED_CONTEXT_ENABLED: 'true' },
    family: true,
    pedFamily: true,
    onEvent: event => eventsThrow.push(event),
    agent: clarifyAgent({ clarifyError: Object.assign(new Error('provider 500'), { statusCode: 500 }) }),
  });
  const rThrow = await chatThrow.ask('Is robotic knee surgery covered for Sunita?');
  const rThrowBaseline = await createOfflineChat({ mode: 'unknown', env: { ...BASE_FLAGS, CHAT_PED_CONTEXT_ENABLED: 'true' }, family: true, pedFamily: true, agent: clarifyAgent() }).ask('Is robotic knee surgery covered for Sunita?');
  assert.equal(rThrow.answer.card.clarifications, undefined);
  assert.equal(rThrow.answer.answer, rThrowBaseline.answer.answer);
  // F2a: an unrelated declared condition is not shown under 'this illness' (chat fix 2026-12-20)
  assert.doesNotMatch(rThrow.answer.answer, new RegExp(PED_BLOCK_HEADING.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.ok(eventsThrow.some(e => e.event === 'chat_clarify_failed'));

  // Budget timeout check (CLARIFY_BUDGET_MS === 6000)
  assert.equal(CLARIFY_BUDGET_MS, 6000);
  const eventsTimeout = [];
  const chatTimeout = createOfflineChat({
    mode: 'unknown',
    env: { ...CLARIFY_FLAGS, CHAT_TURN_DEADLINE_MS: '8500' },
    onEvent: event => eventsTimeout.push(event),
    agent: clarifyAgent({ clarifyDelayMs: 7500 }),
  });
  const rTimeout = await chatTimeout.ask('Is robotic knee surgery covered?');
  assert.equal(rTimeout.error, null);
  assert.equal(rTimeout.answer.card.clarifications, undefined);
  const rTimeoutBaseline = await createOfflineChat({ mode: 'unknown', env: { ...BASE_FLAGS, CHAT_TURN_DEADLINE_MS: '8500' }, agent: clarifyAgent() }).ask('Is robotic knee surgery covered?');
  assert.equal(rTimeout.answer.answer, rTimeoutBaseline.answer.answer);
  assert.ok(eventsTimeout.some(e => e.event === 'chat_clarify_failed' && e.code === 'CLARIFY_TIMEOUT'));
});

test('BE-09: registries, prompt-pack, thinking options, and answer-card shape contracts align', () => {
  assert.ok(AI_TASKS.includes(CHAT_CLARIFY_TASK));
  assert.ok(GATEWAY_TASKS.includes(CHAT_CLARIFY_TASK));
  assert.equal(AI_AUTHORITY_MATRIX.modelTasks.chat_clarify.pipeline, 'model-gateway');
  assert.equal(purposeEntry('model:chat_clarify.payload.question').modelEligible, true);
  assert.equal(purposeEntry('model:chat_clarify.payload.history[].text').modelEligible, true);
  assert.equal(purposeEntry('model:chat_clarify.payload.context_hints[].text').modelEligible, true);
  assert.deepEqual(MODEL_ROUTES.chat_clarify.map(r => [r.provider, r.tier]), MODEL_ROUTES.intent_classify.map(r => [r.provider, r.tier]));
  assert.equal(serviceEventLevel('chat_clarify_asked'), 'info');
  assert.equal(serviceEventLevel('chat_clarify_failed'), 'info');
  assert.deepEqual(providerOptionsFor('gemini', 'chat_clarify', { model: 'gemini-2.5-flash' }), { google: { thinkingConfig: { thinkingBudget: 0 } } });
  assert.deepEqual(providerOptionsFor('gemini', 'chat_clarify', { model: 'gemini-3.8-flash' }), { google: { thinkingConfig: { thinkingLevel: 'low' } } });
  assert.match(purposePromptVersion('chat_clarify'), /chat_clarify@grounded-v1$/);

  const validCardClarifications = {
    intro: 'A couple of quick details will help.',
    questions: [{
      id: 'q1', header: 'Setting', prompt: 'Is this inpatient or OPD?', multiSelect: false,
      options: [{ label: 'Inpatient', description: '' }, { label: 'OPD', description: 'Outpatient visit' }],
    }],
  };
  assert.equal(isValidClarifications(validCardClarifications), true);
  assert.equal(isValidClarifications({ ...validCardClarifications, intro: 'Pick 1 option' }), false);
  assert.ok(ANSWER_CARD_LIMITS.clarifyIntro === 140);
  const draft = buildTurnCardDraft({ status: 'unknown', text: validCardClarifications.intro, clarifications: validCardClarifications });
  assert.deepEqual(draft.card.clarifications, validCardClarifications);
  assert.equal(validateAnswerCardShape(draft.card).valid, true);
  const sealed = sealModelInput('chat_clarify', { payload: { question: gateText('Is knee covered?', { knownIdentifiers: [] }), history: [], context_hints: [] } });
  assert.equal(sealed.payload.question, 'Is knee covered?');
  assert.throws(() => sealModelInput('chat_clarify', { payload: { question: 'raw text', history: [], context_hints: [] } }), { code: 'MODEL_INPUT_NOT_ALLOWED' });
});

test('BE-11: clarifying turn suppresses Depends verdict lead and dependsContactCard while preserving PED block', async () => {
  const lookupCalls = [];
  const lookup = {
    async forHolding(args) {
      lookupCalls.push(args);
      return {
        planName: 'Synthetic Family Plan',
        uin: 'SYNHLIP26001V012526',
        contacts: [
          { id: 'c-phone', kind: 'phone', value: '1800-000-0001', purpose: 'service', documents: 1 },
          { id: 'c-email', kind: 'email', value: 'care@example.test', purpose: 'service', documents: 1 },
        ],
      };
    },
  };
  const chat = createOfflineChat({
    mode: 'unknown',
    env: { ...CLARIFY_FLAGS, CHAT_PED_CONTEXT_ENABLED: 'true', CHAT_DEPENDS_CONTACT_ENABLED: 'true' },
    family: true,
    pedFamily: true,
    insurerContactLookup: lookup,
    agent: clarifyAgent(),
  });
  const res = await chat.ask("Is Sunita's back issue a blocker for her claim?");
  assert.ok(res.answer.card.clarifications);
  assert.equal(res.answer.answer.startsWith('Depends - check with your insurer.'), false);
  assert.equal(res.answer.card.actions.some(a => a.kind === 'show_contact'), false);
  assert.equal(lookupCalls.length, 0);
  assert.ok(res.answer.answer.startsWith(VALID_CLARIFY_OUTPUT.intro));
  assert.ok(res.answer.answer.includes(PED_BLOCK_HEADING));

  const systemPrompt = renderSystemPrompt('chat_clarify', { schema: TASK_OUTPUT_SCHEMAS.chat_clarify });
  assert.match(systemPrompt, /calm, warm, plain everyday language/i);
  assert.match(systemPrompt, /context_hints/);
});

// D9: the deterministic case checklist (#694) asks first; the model clarify task is only for turns the checklist does not cover.
const CASE_QUESTION = 'Mum is admitted for knee surgery, will the claim be paid?';

test('D9a: flag on, case question -> checklist clarifications, no chat_clarify model call, event source checklist', async () => {
  const sent = [];
  const events = [];
  const chat = createOfflineChat({ mode: 'unknown', env: CLARIFY_FLAGS, family: true, onEvent: event => events.push(event), agent: clarifyAgent({ sent }) });
  const res = await chat.ask(CASE_QUESTION);
  const clarifications = res.answer.card.clarifications;
  assert.ok(clarifications, 'checklist clarifications expected');
  assert.ok(clarifications.questions.length >= 1 && clarifications.questions.length <= 3);
  assert.equal(validateAnswerCardShape(res.answer.card).valid, true);
  assert.equal(sent.some(call => call.id === 'knowvia-chat_clarify'), false);
  const asked = events.filter(event => event.event === 'chat_clarify_asked');
  assert.equal(asked.length, 1);
  assert.equal(asked[0].source, 'checklist');
  assert.equal(asked[0].hints, 0);
  // The mother is named in the message, so the checklist never asks which member.
  assert.equal(clarifications.questions.some(question => question.header === 'Member'), false);
  // The checklist never asks for identifiers.
  for (const question of clarifications.questions) assert.equal(CLARIFY_FORBIDDEN_ASK.test(`${question.header} ${question.prompt}`), false);
});

test('D9b: flag off, case question -> no clarifications, answer identical to the unset-flag run', async () => {
  const sentOff = [];
  const off = await createOfflineChat({ mode: 'unknown', env: { ...BASE_FLAGS, CHAT_CLARIFY_ENABLED: 'false' }, family: true, agent: clarifyAgent({ sent: sentOff }) }).ask(CASE_QUESTION);
  const unset = await createOfflineChat({ mode: 'unknown', env: BASE_FLAGS, family: true, agent: clarifyAgent() }).ask(CASE_QUESTION);
  assert.equal(off.answer.card.clarifications, undefined);
  assert.equal(off.answer.answer, unset.answer.answer);
  assert.deepEqual(off.answer.card, unset.answer.card);
  assert.equal(sentOff.some(call => call.id === 'knowvia-chat_clarify'), false);
});

test('D9c: a non-case lay question still takes the model path with source model', async () => {
  const sent = [];
  const events = [];
  const chat = createOfflineChat({ mode: 'unknown', env: CLARIFY_FLAGS, family: true, onEvent: event => events.push(event), agent: clarifyAgent({ sent }) });
  const res = await chat.ask('Is robotic knee surgery covered?');
  assert.ok(res.answer.card.clarifications);
  assert.equal(res.answer.card.clarifications.intro, VALID_CLARIFY_OUTPUT.intro);
  assert.equal(sent.some(call => call.id === 'knowvia-chat_clarify'), true);
  const asked = events.filter(event => event.event === 'chat_clarify_asked');
  assert.equal(asked.length, 1);
  assert.equal(asked[0].source, 'model');
});

test('D9d: a case question with a decided clause verdict gets no clarifications', async () => {
  const sent = [];
  const chat = createOfflineChat({
    mode: 'ok',
    env: { ...CLARIFY_FLAGS, ...VERDICT_CORPUS.flags },
    householdMemory: true,
    taskAware: true,
    ownFacts: VERDICT_FACTS,
    clock: VERDICT_CLOCK,
    agent: clarifyAgent({ sent }),
  });
  // The corpus room-rent row is a case question (an admission with a stated cost) that code decides from the printed fact.
  const res = await chat.ask(VERDICT_CORPUS.rows[12].question);
  assert.equal(res.answer.card.verdict, 'covered');
  assert.equal(res.answer.card.clarifications, undefined);
  assert.equal(sent.some(call => call.id === 'knowvia-chat_clarify'), false);
});
