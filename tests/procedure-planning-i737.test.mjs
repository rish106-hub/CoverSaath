import test from 'node:test';
import assert from 'node:assert/strict';
import { planProcedure } from '../src/features/insurance-rules/procedure-planning.js';
import { createChatV1Service } from '../src/backend/services/chat-v1-service.js';
import { MODEL_ENV } from '../scripts/lib/chat-quality-harness.mjs';

// #737 / #740 part 2: the procedure wait counts printed years and months on the calendar, and the pre-existing wait starts from the member's
// continuity date like the PED answer does. Rows D1-D8 of docs/build/evals/I736-737.md. Synthetic data only; no database, no network, no model.

const confirmed = (id, value) => ({ id, status: 'user_confirmed', value });
const THREE_YEARS = [{ amount: 3, unit: 'year' }];
const pedCheck = result => result.checks.find(check => check.id === 'waiting:waiting_ped');

test('D1-D2: a printed 3 years ends on the calendar date; no printed unit keeps day math', () => {
  const printed = planProcedure({
    facts: { waiting_ped: confirmed('f-ped', { days: 1095, original: THREE_YEARS }), start_date: confirmed('f-start', { iso: '2025-04-01' }) },
    procedure: { plannedDate: '2028-04-01' },
  });
  assert.equal(pedCheck(printed).values.eligibleFrom, '2028-04-01');
  assert.equal(pedCheck(printed).status, 'ok');
  assert.equal(pedCheck(printed).values.waitingDays, 1095);
  const legacy = planProcedure({
    facts: { waiting_ped: confirmed('f-ped', { days: 1095 }), start_date: confirmed('f-start', { iso: '2025-04-01' }) },
    procedure: { plannedDate: '2028-04-01' },
  });
  assert.equal(pedCheck(legacy).values.eligibleFrom, '2028-03-31');
});

test('D1: before the end date the PED wait is information and counts the days still to go', () => {
  const result = planProcedure({
    facts: { waiting_ped: confirmed('f-ped', { days: 1095, original: THREE_YEARS }), start_date: confirmed('f-start', { iso: '2025-04-01' }) },
    procedure: { plannedDate: '2028-03-30' },
  });
  const check = pedCheck(result);
  assert.equal(check.status, 'info');
  assert.equal(check.values.daysShort, 2);
});

test('D3: no policy start on record, a continuity date starts the pre-existing wait', () => {
  const result = planProcedure({
    facts: { waiting_ped: confirmed('f-ped', { days: 1095, original: THREE_YEARS }) },
    procedure: { plannedDate: '2026-12-01' },
    insuredSince: { date: '2019-04-01' },
  });
  const check = pedCheck(result);
  assert.equal(check.values.eligibleFrom, '2022-04-01');
  assert.equal(check.status, 'ok');
  assert.equal(check.detail.includes('not on record'), false, check.detail);
  assert.deepEqual(check.factIds, ['f-ped']);
});

test('D4: the initial and procedure-specific waits never use the continuity date', () => {
  const result = planProcedure({
    facts: { waiting_initial: confirmed('f-init', { days: 30 }), waiting_specific: confirmed('f-spec', { days: 730 }) },
    procedure: { plannedDate: '2026-12-01' },
    insuredSince: { date: '2019-04-01' },
  });
  for (const id of ['waiting_initial', 'waiting_specific']) {
    const check = result.checks.find(item => item.id === `waiting:${id}`);
    assert.equal(check.status, 'unknown', id);
    assert.match(check.detail, /policy start date is not on record/, id);
  }
});

test('D5: with both dates, the pre-existing wait counts from the continuity date, the others from the policy start', () => {
  const result = planProcedure({
    facts: {
      waiting_ped: confirmed('f-ped', { days: 1095, original: THREE_YEARS }), waiting_initial: confirmed('f-init', { days: 30 }),
      start_date: confirmed('f-start', { iso: '2025-04-01' }),
    },
    procedure: { plannedDate: '2026-12-01' },
    insuredSince: { date: '2019-04-01' },
  });
  assert.equal(pedCheck(result).values.policyStart, '2019-04-01');
  assert.equal(pedCheck(result).values.eligibleFrom, '2022-04-01');
  const initial = result.checks.find(item => item.id === 'waiting:waiting_initial');
  assert.equal(initial.values.policyStart, '2025-04-01');
  assert.equal(initial.values.eligibleFrom, '2025-05-01');
});

test('D5: an invalid continuity date is ignored and the policy start is used', () => {
  const result = planProcedure({
    facts: { waiting_ped: confirmed('f-ped', { days: 1095 }), start_date: confirmed('f-start', { iso: '2025-04-01' }) },
    procedure: { plannedDate: '2026-12-01' },
    insuredSince: { date: '2019-02-30' },
  });
  assert.equal(pedCheck(result).values.policyStart, '2025-04-01');
});

test('D6: the detail words the printed length; the stored days stay in values', () => {
  const result = planProcedure({
    facts: { waiting_ped: confirmed('f-ped', { days: 1095, original: THREE_YEARS }), start_date: confirmed('f-start', { iso: '2025-04-01' }) },
    procedure: {},
  });
  const check = pedCheck(result);
  assert.match(check.detail, /^The waiting period for pre-existing conditions of 3 years ends on 2028-04-01\./);
  assert.equal(check.values.waitingDays, 1095);
  const legacy = planProcedure({ facts: { waiting_ped: confirmed('f-ped', { days: 1095 }), start_date: confirmed('f-start', { iso: '2025-04-01' }) }, procedure: {} });
  assert.match(pedCheck(legacy).detail, /^The waiting period for pre-existing conditions of 1095 days ends on 2028-03-31\./);
});

// ---- chat rows: which member's continuity date reaches the planner ----
const HOUSEHOLD = 'hh-procedure-i737';
const HOLDING = 'hold-procedure-i737';
const DOCUMENT = 'doc-procedure-i737';
const MEMBERS = [
  { id: 'm-ramesh', relationship: 'father', display_name: 'Ramesh Verma', aliases: [], adult_user_id: null },
  { id: 'm-sunita', relationship: 'mother', display_name: 'Sunita Verma', aliases: [], adult_user_id: null },
];
const memberRow = (memberId, index, insuredSince) => ({ id: `hmem-${index}`, holdingId: HOLDING, memberId, state: 'confirmed', page: 2, insuredSince, listedConditions: null, conditionsAnsweredAt: null });
const PED_FACT = { id: 'fact-ped', factKey: 'waiting_ped', tier: 'user_declaration', scopeKey: '', status: 'user_confirmed', value: { days: 1095, original: THREE_YEARS }, alternatives: [], captureMethod: 'reading_confirm', resolvesFactIds: [] };

function createProcedureChat({ rows, failMemberLoad = false }) {
  const service = createChatV1Service({
    chatRepository: {
      households: { async listMembers() { return MEMBERS; } },
      async getThread() { return { id: 'thread-i737', householdId: HOUSEHOLD, holdingId: HOLDING }; },
      async mayReadHoldingFacts() { return true; },
      async recentTurns() { return []; },
      async appendExchange() { return { assistantTurnId: 'turn-i737' }; },
    },
    holdingRepository: {
      async getHolding() { return { id: HOLDING, documentId: DOCUMENT }; },
      async confirmedNames() { return new Map(); },
      async currentMemory() { return [PED_FACT]; },
      async ownFactSources() { return new Map(); },
      async listConflicts() { return []; },
      async linkedDocuments() { return []; },
      async readableDocuments({ documentIds }) { return new Set(documentIds); },
    },
    holdingMemberRepository: { async list() { if (failMemberLoad) throw new Error('member rows unavailable'); return { truncated: false, members: rows }; } },
    getDeclarations: () => ({ async list() { return { truncated: false, declarations: [] }; } }),
    memoryFacts: { async listCurrent() { return { facts: [] }; } },
    chunks: { async search() { return []; } },
    clauses: { async searchClauses() { return []; } },
    database: {
      async many(sql) { return /'uploaded'/.test(sql) ? [] : /case_id = \?/.test(sql) ? [{ id: DOCUMENT }] : [{ id: HOLDING }]; },
      async one() { return { case_id: 'case-i737' }; },
    },
    memory: { async ensureDocumentClauses() {}, async embedQuery() { return null; } },
    providerConsent: { async resolve() { return 'grant-i737'; }, async require() {} },
    gateway: null, loadKnownIdentifiers: async () => [], env: { ...MODEL_ENV },
  });
  return {
    async ask(message) {
      const events = [];
      const run = await service.startTurn({ principal: { adultId: 'adult-i737' }, threadId: 'thread-i737', body: { message, procedure: { planned_date: '2026-12-01' } } });
      await run.run((event, data) => events.push([event, data]));
      const answer = events.find(([event]) => event === 'answer')?.[1] ?? null;
      assert.ok(answer, JSON.stringify(events.find(([event]) => event === 'error')));
      return answer;
    },
  };
}

const ROWS = [memberRow('m-ramesh', 0, '2019-04-01'), memberRow('m-sunita', 1, null)];
const waitingCheck = answer => answer.computed.checks.find(check => check.id === 'waiting:waiting_ped');

test('D7: a procedure turn naming one member passes that member\'s continuity date to the planner', async () => {
  const answer = await createProcedureChat({ rows: ROWS }).ask('My father is planning a knee replacement surgery, is it covered?');
  const check = waitingCheck(answer);
  assert.ok(check, JSON.stringify(answer.computed));
  assert.equal(check.status, 'ok');
  assert.match(check.detail, /of 3 years ended on 2022-04-01, before the planned date 2026-12-01/);
});

test('D8: no member named, or two named, or a failed member load: the planner gets no continuity date', async () => {
  for (const [name, question, options] of [
    ['none named', 'I am planning a knee replacement surgery, is it covered?', { rows: ROWS }],
    ['two named', 'My father and mother are planning a knee replacement surgery, is it covered?', { rows: ROWS }],
    ['load fails', 'My father is planning a knee replacement surgery, is it covered?', { rows: ROWS, failMemberLoad: true }],
    ['member has no date', 'My mother is planning a knee replacement surgery, is it covered?', { rows: ROWS }],
  ]) {
    const answer = await createProcedureChat(options).ask(question);
    const check = waitingCheck(answer);
    assert.ok(check, `${name}: ${JSON.stringify(answer.computed)}`);
    assert.equal(check.status, 'unknown', name);
    assert.match(check.detail, /policy start date is not on record/, name);
  }
});
