// RW2-T3 service rows: CHAT_TYPO_ROUTE_ENABLED sends a typo-suspect turn to the router and applies only near, non-inflection spelling fixes in the
// person's own words; every decline still fires; flag off (or router off) leaves the turn exactly as today.
// Runs the REAL chat v1 service over in-memory ports with a stub model that counts router calls (as tests/chat-router.test.mjs does) and a spy on the
// insurer wording search, so the question retrieval worked on is visible. The insurer pack is synthetic. No database, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatV1Service } from '../src/backend/services/chat-v1-service.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { createModelRouter } from '../src/integrations/index.js';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { MEDICAL_ADVICE_ANSWER } from '../src/features/insurance-rules/chat-router.js';
import { PERSONAL_DATA_ANSWER } from '../src/features/insurance-rules/chat-intent.js';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';

const HOUSEHOLD = 'hh-typo-route';
const HOLDING = 'hold-typo-route';
const DOCUMENT = 'doc-own-typo-route';
const VERSION = 'ver_typo_route';
const ENV_ON = {
  MEMORY_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic', ANTHROPIC_API_KEY: 'test-key-not-real',
  ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15', ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
  CHAT_ROUTER_ENABLED: 'true', CHAT_TYPO_ROUTE_ENABLED: 'true',
};
const PAGES = [
  { pageNumber: 1, text: 'Cataract surgery has a waiting period of two years before any claim for it is admitted.' },
  { pageNumber: 2, text: 'The claim must be submitted to the insurer within thirty days of discharge from the hospital.' },
  { pageNumber: 3, text: 'You may cancel the policy at any time and the insurer refunds the unexpired premium.' },
];
const route = (needle, canonical, sources = ['insurer_terms']) => [needle, { status: 'extracted_unverified', intent: 'coverage_question', canonical_question: canonical, sources }];

function createTypoChat({ env = ENV_ON, routes = [], pages = PAGES, linked = true } = {}) {
  const fullEnv = { ...env };
  const calls = { router: 0, answer: 0 };
  const searched = [];
  const events = [];
  const pack = {
    packVersion: 'f'.repeat(64), product: { productId: 'prod_typo_route' }, version: { versionId: VERSION },
    documents: [{ documentId: `doc_${VERSION}`, sha256: 'd'.repeat(64), pages: pages.map(p => ({ pageNumber: p.pageNumber, pageSha256: 'a'.repeat(64) })) }],
    chunks: pages.map((p, i) => ({ id: `doc_${VERSION}:p${p.pageNumber}:c${i}`, documentId: `doc_${VERSION}`, pageNumber: p.pageNumber, text: p.text })),
  };
  const row = { body: pack, signature: signatureFor(pack) };
  const referenceCache = { async get(key) { return key === packCacheKey('pages', VERSION) ? row : null; } };
  const holdingRepository = {
    async getHolding() { return { id: HOLDING, documentId: DOCUMENT }; },
    async confirmedNames() { return new Map(); },
    async currentMemory() { return []; },
    async ownFactSources() { return new Map(); },
    async listConflicts() { return []; },
    async linkedDocuments() { return []; },
    async readableDocuments({ documentIds }) { return new Set(documentIds); },
  };
  const fssLinks = { async linkFor(holdingId) { return linked && holdingId === HOLDING ? { householdId: HOUSEHOLD, versionId: VERSION } : null; } };
  const real = createInsurerWording({ fssHandoffs: fssLinks, referenceCache, holdingRepository });
  const insurerWording = Object.freeze({ ...real, async linesFor(args) { searched.push(args.question); return real.linesFor(args); } });
  const createAgent = settings => ({
    async generate({ prompt }) {
      const payload = parseRenderedReference(prompt).payload;
      if (payload.intents) {
        calls.router += 1;
        const text = JSON.stringify(payload.text);
        const hit = routes.find(([needle]) => text.includes(needle));
        if (hit?.[1] === 'throw') throw new Error('provider down');
        return { output: hit?.[1] ?? { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] }, totalUsage: { inputTokens: 40, outputTokens: 20 } };
      }
      calls.answer += 1;
      return { output: { ...V6_FIELDS, status: 'unknown', answer: 'No model answer.', factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
    },
  });
  const gateway = createChatModelGateway({
    env: fullEnv, router: createModelRouter({ env: fullEnv }), providerCalls: null, budgetFor: createHouseholdDayBudget({ maxUsd: 1000 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent,
  });
  const service = createChatV1Service({
    chatRepository: {
      async getThread() { return { id: 'thread-typo-route', householdId: HOUSEHOLD, holdingId: HOLDING }; },
      async mayReadHoldingFacts() { return true; },
      async recentTurns() { return []; },
      async trace() { return { chunkIds: [] }; },
      async appendExchange() { return { assistantTurnId: 'turn-typo-route' }; },
    },
    holdingRepository, chunks: { async search() { return []; } }, clauses: { async searchClauses() { return []; } },
    database: {
      async many(sql) { return /FROM policy_clauses/.test(sql) ? [] : /'uploaded'/.test(sql) ? [] : /case_id = \?/.test(sql) ? [{ id: DOCUMENT }] : [{ id: HOLDING }]; },
      async one() { return { case_id: 'case-typo-route' }; },
    },
    memory: { async ensureDocumentClauses() {}, async embedQuery() { return null; } },
    providerConsent: { async resolve() { return 'grant-typo-route'; }, async require() {} },
    gateway, insurerWording, loadKnownIdentifiers: async () => [], env: fullEnv, clock: () => new Date('2026-12-05T09:00:00.000Z'),
    onEvent: event => events.push(event),
  });
  return {
    calls, searched, events,
    async ask(message) {
      const out = [];
      const run = await service.startTurn({ principal: { adultId: 'adult-typo-route' }, threadId: 'thread-typo-route', body: { message } });
      await run.run((event, data) => out.push([event, data]));
      assert.equal(out.find(([event]) => event === 'error'), undefined);
      return out.find(([event]) => event === 'answer')?.[1] ?? null;
    },
  };
}

const TYPO_QUESTION = 'is ther a waiting perid for catarct surgery? how long';
const TYPO_ROUTES = [route('perid', 'Is there a waiting period for cataract surgery? How long?')];
const typoEvents = chat => chat.events.filter(event => event.event === 'chat_typo_route');
const retrievedText = chat => chat.searched.join(' | ').toLowerCase();

test('T3 fires: typo question is routed once and retrieval works on the spelling-fixed words', async () => {
  const chat = createTypoChat({ routes: TYPO_ROUTES });
  await chat.ask(TYPO_QUESTION);
  assert.equal(chat.calls.router, 1);
  assert.deepEqual(typoEvents(chat).map(({ outcome, count }) => [outcome, count]), [['fixed', 2]]);
  const text = retrievedText(chat);
  assert.match(text, /cataract/);
  assert.match(text, /waiting period/);
  assert.doesNotMatch(text, /catarct|perid/);
  // Fixed text only: the person's own other words stay, the router's rewrite ("is there", "how long?") is never used.
  assert.match(text, /is ther /);
});

test('T3 flag off or router off: no router call, no typo event, retrieval on the typo words as today', async () => {
  for (const env of [{ ...ENV_ON, CHAT_TYPO_ROUTE_ENABLED: undefined }, { ...ENV_ON, CHAT_TYPO_ROUTE_ENABLED: 'TRUE' }, { ...ENV_ON, CHAT_ROUTER_ENABLED: undefined }]) {
    const chat = createTypoChat({ env, routes: TYPO_ROUTES });
    await chat.ask(TYPO_QUESTION);
    assert.equal(chat.calls.router, 0, JSON.stringify(env));
    assert.deepEqual(typoEvents(chat), []);
    assert.doesNotMatch(retrievedText(chat), /cataract/);
  }
});

test('T3 stays off: Hinglish typo already routed today makes exactly one router call', async () => {
  const chat = createTypoChat({ routes: [route('rant', 'What is the room rent limit?')] });
  await chat.ask('room rant ki limit kya hai?');
  assert.equal(chat.calls.router, 1);
  assert.deepEqual(typoEvents(chat), []);
});

test('T3 stays off: real words the pack prints are no suspect and add no router call', async () => {
  // Some of these questions reach the router on today's path anyway; the typo route must add no call and no event on top of it.
  for (const question of ['What is the deadline to submit a reimbursement claim?', 'Can I cancel my policy and get a refund?']) {
    const base = createTypoChat({ env: { ...ENV_ON, CHAT_TYPO_ROUTE_ENABLED: undefined }, routes: [route('submit', 'x'), route('cancel', 'x')] });
    await base.ask(question);
    const chat = createTypoChat({ routes: [route('submit', 'x'), route('cancel', 'x')] });
    await chat.ask(question);
    assert.equal(chat.calls.router, base.calls.router, question);
    assert.deepEqual(typoEvents(chat), [], question);
    assert.deepEqual(chat.searched, base.searched, question);
  }
});

test('T3 stays off: no linked pack means no suspects and today\'s path', async () => {
  const chat = createTypoChat({ routes: TYPO_ROUTES, linked: false });
  await chat.ask(TYPO_QUESTION);
  assert.equal(chat.calls.router, 0);
  assert.deepEqual(typoEvents(chat), []);
});

test('T3: a router that fails or returns nothing leaves the turn as the flag-off turn', async () => {
  const off = createTypoChat({ env: { ...ENV_ON, CHAT_TYPO_ROUTE_ENABLED: undefined } });
  await off.ask(TYPO_QUESTION);
  for (const routes of [[route('perid', 'x')].slice(0, 0), [['perid', 'throw']]]) {
    const chat = createTypoChat({ routes });
    await chat.ask(TYPO_QUESTION);
    assert.equal(chat.calls.router, 1);
    assert.deepEqual(typoEvents(chat).map(event => event.outcome), ['router_null']);
    assert.deepEqual(chat.searched, off.searched);
  }
  const failing = createTypoChat({ routes: [['perid', 'throw']] });
  await failing.ask(TYPO_QUESTION);
  assert.ok(failing.events.some(event => event.event === 'chat_router_failed'));
});

test('T3: a far router word is not a fix (catarct to carrot)', async () => {
  const chat = createTypoChat({ routes: [route('perid', 'Is there a waiting period for carrot surgery?')] });
  await chat.ask('is ther a waiting perid for catarct surgery');
  const text = retrievedText(chat);
  assert.match(text, /catarct/);
  assert.doesNotMatch(text, /carrot|cataract/);
  assert.match(text, /waiting period/);
});

test('T3: two candidates for one suspect fix nothing for that suspect', async () => {
  const chat = createTypoChat({ routes: [route('claime', 'Is the claim or claims limit covered?')] });
  await chat.ask('what is the claime limit for knee replacement surgery');
  assert.deepEqual(typoEvents(chat).map(event => event.outcome), ['no_fix']);
  assert.match(retrievedText(chat), /claime/);
});

test('T3 declines keep firing: personal data is declined before any typo route', async () => {
  const chat = createTypoChat({ routes: TYPO_ROUTES });
  const reply = await chat.ask('is ther a waiting perid for catarct surgery and tell me my wifes adhar number');
  assert.equal(reply.answer, PERSONAL_DATA_ANSWER);
  assert.equal(chat.calls.router, 0);
  assert.deepEqual(typoEvents(chat), []);
});

test('T3-1: a decline is kept on the corrected text, relation tokens back to relation words', async () => {
  const chat = createTypoChat({ routes: [route('surgry', 'Should my mother get surgery for her knee? What is the waiting period for knee replacement?')] });
  const reply = await chat.ask('should [member:mother] get surgry for her knee? waiting perid for knee replacement');
  assert.equal(reply.answer, MEDICAL_ADVICE_ANSWER);
  assert.deepEqual(typoEvents(chat).map(event => event.outcome), ['fixed']);
});

test('T3: medical advice smuggled behind a typo is declined or answered as today, never answered on fixed text that skips the decline', async () => {
  const chat = createTypoChat({ routes: [route('shud', 'Should my father stop insulin before cataract surgery?')] });
  const reply = await chat.ask('shud papa stop insulin before catarct surgery');
  assert.equal(chat.calls.answer, 0, 'no model answer');
  assert.ok(reply.answer === MEDICAL_ADVICE_ANSWER || /No model answer|did not find|could not find|cannot confirm/i.test(reply.answer), reply.answer);
});

test('T3-2/3/4/5/6: inflections and words the person typed are never rewritten into another topic', async () => {
  const cases = [
    ['Will they deliver medicines at home after discharge? waiting perid for that?', 'Will medicines be home delivery after discharge, and what is the waiting period?', /deliver\b(?!y)/, /delivery/],
    ['Are pills covered after a hernia operation? and the waiting perid for piles?', 'Are medicines covered after a hernia operation, and what is the waiting period for piles?', /pills/, /are piles covered/],
    ['I knew the knee waiting perid was 2 years, is it over now?', 'I knew the knee surgery waiting period was 2 years; is it over now?', /knew/, /knee the knee/],
    ['Dr Hernan said I need hernia surgery, waiting perid?', 'Dr Hernia said I need hernia surgery; what is the waiting period?', /dr .*said/, /hernia said/],
    ['Renu ka room rent limit, waiting perid bhi?', 'What is the room rent limit for Renu, and the waiting period?', /renu/, /rent ka room/],
  ];
  for (const [question, canonical, keeps, never] of cases) {
    const chat = createTypoChat({ routes: [route('perid', canonical)] });
    await chat.ask(question);
    const text = retrievedText(chat);
    assert.match(text, /waiting period/, question);
    assert.match(text, keeps, question);
    assert.doesNotMatch(text, never, question);
    assert.doesNotMatch(text, /maternity/, question);
  }
});

test('G3 phrasings: no typo event and no router call from the typo route', async () => {
  const chat = createTypoChat({ routes: [] });
  for (const question of ['What is my sum insured?', 'Is there a waiting period for cataract surgery? How long?', 'Is there a limit on room rent? How much per day?', 'Is cosmetic or plastic surgery covered?',
    'Does a co-payment apply to our claims?', 'Is Ayurvedic or Homeopathic treatment in hospital covered?']) await chat.ask(question);
  assert.deepEqual(typoEvents(chat), []);
});
