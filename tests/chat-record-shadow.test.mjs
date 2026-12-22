import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';

// TPR S3 W7: the shadow record hook behind CHAT_RECORD_SHADOW_ENABLED, through the real chat service and the offline harness.
// Why it exists: proves the flag changes nothing a user sees (stream events, stored exchange, provider calls), that every shadow failure
// is swallowed, and that the one shadow event holds closed codes only. Synthetic data only.
// Adapter mode: the harness has no database and a stub model; the record inputs arrive through the injected `recordInputs` port.

const PROD_FLAGS = Object.freeze(Object.fromEntries(['CHAT_ADMISSION_FOCUS_ENABLED', 'CHAT_CASE_RETRIEVAL_ENABLED', 'CHAT_CLAUSE_VERDICT_ENABLED', 'CHAT_CONTACT_MEMBERS_ENABLED',
  'CHAT_DEPENDS_CONTACT_ENABLED', 'CHAT_ENABLED', 'CHAT_LIMIT_DEPENDS_ENABLED', 'CHAT_MODEL_ENABLED', 'CHAT_PED_CONTEXT_ENABLED', 'CHAT_ROUTER_ENABLED', 'CHAT_VERDICT_ENABLED',
  'DOCUMENT_READBACK_ENABLED', 'FSS_HANDOFF_ENABLED', 'HOLDINGS_ENABLED', 'MEMORY_ENABLED', 'REFERENCE_DATA_ENABLED', 'REVIEWED_TERMS_ENABLED', 'POLICY_FACTS_ENABLED'].map(key => [key, 'true'])));
const CLOCK = '2026-12-22T06:00:00.000Z';
const MISMATCH_CODES = ['same', 'opposite', 'new_only', 'old_only', 'both_open', 'not_compared'];

// Question set Q: cover questions (model and code paths), a scope decline, a personal-data decline, a family member question and a two-holding question.
const Q = Object.freeze([
  { id: 'cover-maternity', message: 'Is maternity covered?' },
  { id: 'cover-cataract', message: 'Is cataract surgery covered under my policy?' },
  { id: 'model-room-rent', message: 'How much is the room rent limit?' },
  { id: 'code-waiting', message: 'What is the waiting period for pre-existing diseases?' },
  { id: 'decline-scope', message: 'Should I take insulin for my diabetes?', decline: true },
  { id: 'decline-personal', message: 'What is my policy number?', decline: true },
  { id: 'member-family', message: 'Is my wife Asha covered for maternity?', options: { family: true } },
  { id: 'two-holdings', message: 'Is maternity covered?', options: { holdingIds: ['holding-a', 'holding-b'] } },
]);

const workingPort = () => {
  const calls = [];
  return { calls, async load(input) { calls.push(input); return input.holdingIds.map(id => ({ holding: { id }, memoryFacts: [], members: [], productTerms: null })); } };
};
const throwingPort = () => ({ calls: [], async load() { throw new Error('record port down'); } });
const hangingPort = () => ({ calls: [], capMs: 20, load: () => new Promise(() => {}) });

// One turn of one question; returns what a user sees plus what the shadow added.
async function turn(question, { flag, port = null, onEvent = null, exchanges = [], ...rest } = {}) {
  const serviceEvents = [];
  const sent = [];
  const env = { ...PROD_FLAGS, ...(flag === undefined ? {} : { CHAT_RECORD_SHADOW_ENABLED: flag }) };
  const chat = createOfflineChat({
    mode: 'ok', taskAware: true, sent, exchanges, clock: CLOCK, env, ...(port ? { recordInputs: port } : {}), ...(question.options ?? {}), ...rest,
    onEvent: event => { serviceEvents.push(event); onEvent?.(event); },
  });
  const result = await chat.ask(question.message);
  return { ...result, sent, exchanges, shadowEvents: serviceEvents.filter(event => event.event === 'chat_record_shadow') };
}

// What a user can observe of a turn: stream events, stored exchange, provider calls.
// The stored exchange carries a wall-clock latency; it is the only field that differs between two runs of the same turn, so it is dropped before comparing.
const withoutLatency = value => JSON.parse(JSON.stringify(value, (key, item) => (key === 'latencyMs' ? undefined : item)));
const visible = run => ({ stream: JSON.stringify(run.events), exchanges: withoutLatency(run.exchanges), providerCalls: run.sent.length });

async function assertUnchanged(question, shadowOptions, baselineOptions = {}) {
  const on = await turn(question, { flag: 'true', ...shadowOptions });
  const off = await turn(question, { flag: undefined, ...baselineOptions });
  assert.deepEqual(visible(on), visible(off), question.id);
  return { on, off };
}

test('S01: flag unset and flag false behave the same and never touch the port', async () => {
  for (const question of Q) {
    const portUnset = workingPort();
    const portFalse = workingPort();
    const unset = await turn(question, { flag: undefined, port: portUnset });
    const falseFlag = await turn(question, { flag: 'false', port: portFalse });
    assert.equal(JSON.stringify(unset.events), JSON.stringify(falseFlag.events), question.id);
    assert.equal(unset.shadowEvents.length, 0, question.id);
    assert.equal(falseFlag.shadowEvents.length, 0, question.id);
    assert.equal(portUnset.calls.length + portFalse.calls.length, 0, question.id);
  }
});

test('S02: flag on leaves the stream events and the stored exchange byte-identical', async () => {
  for (const question of Q) {
    const { on, off } = await assertUnchanged(question, { port: workingPort() });
    assert.equal(JSON.stringify(on.events), JSON.stringify(off.events), question.id);
    assert.ok(on.exchanges.length > 0, question.id);
    assert.deepEqual(withoutLatency(on.exchanges), withoutLatency(off.exchanges), question.id);
  }
});

test('S03: flag on leaves the number of provider calls unchanged', async () => {
  for (const question of Q) {
    const { on, off } = await assertUnchanged(question, { port: workingPort() });
    assert.equal(on.sent.length, off.sent.length, question.id);
  }
});

test('S04: exactly one shadow event per committed turn and none for a turn that fails before the commit', async () => {
  for (const question of Q) {
    const run = await turn(question, { flag: 'true', port: workingPort() });
    assert.equal(run.shadowEvents.length, 1, question.id);
    assert.equal(run.shadowEvents[0].version, 'shadow/v1');
  }
  // The commit is the stored exchange: a store that fails turns the turn into an error event, before the shadow hook.
  const failingStore = [];
  failingStore.push = () => { throw Object.assign(new Error('store down'), { code: 'STORE_DOWN' }); };
  const port = workingPort();
  const failed = await turn(Q[0], { flag: 'true', port, exchanges: failingStore });
  assert.ok(failed.error, 'the turn ends in an error event');
  assert.equal(failed.shadowEvents.length, 0);
  assert.equal(port.calls.length, 0);
});

test('S05: a port that throws changes nothing a user sees', async () => {
  let inputsFailed = 0;
  for (const question of Q) {
    const { on } = await assertUnchanged(question, { port: throwingPort() });
    const working = await turn(question, { flag: 'true', port: workingPort() });
    assert.equal(on.shadowEvents.length, 1, question.id);
    const code = on.shadowEvents[0].recordCode;
    if (['form_error', 'no_read_grant', 'no_holdings'].includes(working.shadowEvents[0].recordCode)) assert.equal(code, working.shadowEvents[0].recordCode, question.id);
    else assert.equal(code, 'inputs_failed', question.id);
    if (code === 'inputs_failed') inputsFailed += 1;
  }
  assert.ok(inputsFailed >= 1);
});

test('S06: an onEvent that throws for the shadow event only does not change the turn', async () => {
  let thrown = 0;
  const onEvent = event => { if (event.event === 'chat_record_shadow') { thrown += 1; throw new Error('logger down'); } };
  for (const question of Q) {
    const { on } = await assertUnchanged(question, { port: workingPort(), onEvent });
    assert.ok(on.answer, question.id);
  }
  assert.equal(thrown, Q.length);
});

test('S07: a port that hangs ends at the cap and changes nothing a user sees', async () => {
  for (const question of Q.slice(0, 3)) {
    const { on } = await assertUnchanged(question, { port: hangingPort() });
    assert.ok(on.answer, question.id);
    assert.equal(on.shadowEvents[0].recordCode, 'timeout', question.id);
  }
});

test('S08: a caller without the facts grant never reaches the port', async () => {
  for (const question of Q) {
    const port = workingPort();
    const { on } = await assertUnchanged(question, { port, mayReadFacts: false }, { mayReadFacts: false });
    assert.equal(port.calls.length, 0, question.id);
    assert.equal(on.shadowEvents[0].recordCode, 'no_read_grant', question.id);
  }
});

test('S09: declines still serve the flag-off text and the shadow never reports the opposite', async () => {
  for (const question of Q.filter(item => item.decline)) {
    const { on, off } = await assertUnchanged(question, { port: workingPort() });
    assert.equal(on.shadowEvents.length, 1, question.id);
    assert.ok(MISMATCH_CODES.includes(on.shadowEvents[0].mismatch), question.id);
    assert.notEqual(on.shadowEvents[0].mismatch, 'opposite', question.id);
    assert.equal(on.answer.answer, off.answer.answer, question.id);
  }
});

test('S10: no shadow event carries a question word or a long number', async () => {
  const familyNames = ['asha', 'verma', 'ravi', 'kabir', 'sunita'];
  for (const question of Q) {
    const run = await turn(question, { flag: 'true', port: workingPort() });
    for (const event of run.shadowEvents) {
      const text = JSON.stringify({ ...event, ms: 0 }).toLowerCase();
      assert.equal(/\d{5,}/.test(text), false, question.id);
      // Closed-list tokens (the ask code and the term keys, e.g. `is_covered`, `cover.maternity`) may hold a question word; nothing else may.
      const outsideClosedLists = [event.ask, ...event.termKeys].reduce((rest, token) => rest.split(String(token).toLowerCase()).join(''), text);
      for (const word of new Set(question.message.toLowerCase().match(/[a-z]{6,}/g) ?? [])) {
        if (familyNames.includes(word)) continue;
        assert.equal(outsideClosedLists.includes(word), false, `${question.id}: ${word}`);
      }
    }
  }
});

test('S11: chat-v1-service.js differs from its base only by the record and card shadow imports, parameters and hook inserts', t => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const git = (...args) => execFileSync('git', args, { cwd: repoRoot, encoding: 'utf8' });
  const file = 'src/backend/services/chat-v1-service.js';
  // PR shards check out shallow without an origin/main ref; skip there instead of failing (push-to-main and local runs still check).
  let base;
  try {
    base = git('merge-base', 'HEAD', 'origin/main').trim();
  } catch {
    t.skip('origin/main is not available in this checkout');
    return;
  }
  const changed = git('diff', '-U0', base, '--', file).split('\n');
  const added = changed.filter(line => line.startsWith('+') && !line.startsWith('+++'));
  const removed = changed.filter(line => line.startsWith('-') && !line.startsWith('---'));
  assert.ok(added.length <= 6, `added ${added.length}`);
  assert.ok(removed.length <= 1, `removed ${removed.length}`);
  if (removed.length === 1) {
    assert.match(removed[0], /^-export function createChatV1Service\(\{/);
    assert.equal(added.filter(line => line.includes('recordInputs = null')).length, 1);
  }
  const hookLines = added.filter(line => /recordInputs = null|beginRecordShadow|finishRecordShadow|Shadow hook|cardInputs = null|beginCardShadow|finishCardShadow/.test(line));
  assert.equal(hookLines.length, added.length, 'every added line belongs to the shadow hook');
});
