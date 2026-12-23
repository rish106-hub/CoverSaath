// AP-D3 rows D3-01..D3-17 (docs/build/evals/AP-D3.md): when a single policy's FSS handoff ended without a match ('final'), no insurer wording was
// ever read, so the not-found line must say so instead of claiming the insurer's wording was searched. Flag CHAT_WORDING_NOT_READ_ENABLED, off by default.
// Why it exists: the old line ("isn't in your documents or the insurer's wording") is false for a plan with no wording pack.
// Runs the real chat v1 service over in-memory ports with a stub handoff. Synthetic text only. No database, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildDeterministicAnswer, NOT_FOUND_TEXT, WORDING_NOT_READ_TEXT, WORDING_PENDING_TEXT, WORDING_UNAVAILABLE_TEXT, wordingNotReadNamed } from '../src/features/insurance-rules/chat-answer.js';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { declineText, wrongTopicDecline } from '../scripts/live-run/v08-score.mjs';

const QUESTION = 'Is cataract surgery covered?';
const FLAG = { CHAT_WORDING_NOT_READ_ENABLED: 'true' };
const NOT_READ_MARK = 'policy wording for this plan has not been read';
const OLD_MARK = "the insurer's wording";

const handoffStub = state => ({ enabled: () => true, async expedite() { return state; } });
// An empty household: no own facts or clauses, no linked pack, so the insurer search finds nothing and the not-found branch decides.
const chatWith = ({ state = 'final', handoff = undefined, env = {}, ...rest } = {}) => createOfflineChat({
  mode: 'off', ownFacts: [], ownClauses: [], linked: false, env: { CHAT_WORDING_WAIT_MS: '0', ...env },
  ...(handoff === undefined ? { fssHandoff: handoffStub(state) } : handoff === null ? {} : { fssHandoff: handoff }), ...rest,
});
const shape = answer => ({ answer: answer?.answer, card: answer?.card, sources: answer?.sources, status: answer?.status, answer_source: answer?.answer_source });
async function turn(options, question = QUESTION) {
  const chat = chatWith(options);
  const result = await chat.ask(question);
  assert.equal(result.error, null, 'turn answers without an error event');
  return result;
}

const baseArgs = { intent: 'coverage', factKeys: ['waiting_specific'], primaryKeys: ['waiting_specific'], facts: [], clauses: [], insurerSearched: true };

test('D3-01: named not-found with wordingNotRead says the wording was not read', () => {
  const result = buildDeterministicAnswer({ ...baseArgs, wordingNotRead: true });
  assert.equal(result.status, 'unknown');
  assert.match(result.text, /^I could not find .+ in your policy documents\. Your insurer's policy wording for this plan has not been read/);
  const name = /^I could not find (.+) in your policy documents\./.exec(result.text)[1];
  assert.equal(result.text, wordingNotReadNamed(name));
});

test('D3-02: no nameable topic gives the plain wording-not-read line', () => {
  const result = buildDeterministicAnswer({ ...baseArgs, factKeys: [], primaryKeys: [], wordingNotRead: true });
  assert.equal(result.text, WORDING_NOT_READ_TEXT);
  assert.equal(result.status, 'unknown');
});

test('D3-03: wordingNotRead false keeps today\'s named and plain lines', () => {
  const named = buildDeterministicAnswer({ ...baseArgs, wordingNotRead: false });
  assert.match(named.text, /^I could not find .+ in your documents or the insurer's wording for your plan\.$/);
  assert.deepEqual(buildDeterministicAnswer({ ...baseArgs }), named);
  assert.equal(buildDeterministicAnswer({ ...baseArgs, factKeys: [], primaryKeys: [], wordingNotRead: false }).text, NOT_FOUND_TEXT);
});

test('D3-04: clauses present keep today\'s clause lines', () => {
  const clauses = [{ id: 'c1', page: 2, text: 'Cataract surgery is payable after a waiting period.' }];
  const on = buildDeterministicAnswer({ ...baseArgs, clauses, wordingNotRead: true });
  assert.deepEqual(on, buildDeterministicAnswer({ ...baseArgs, clauses }));
  assert.ok(!on.text.includes(NOT_READ_MARK));
});

test('D3-05: pending and unavailable lines win over wordingNotRead', () => {
  assert.equal(buildDeterministicAnswer({ ...baseArgs, wordingNotRead: true, wordingPending: true }).text, WORDING_PENDING_TEXT);
  assert.equal(buildDeterministicAnswer({ ...baseArgs, wordingNotRead: true, wordingUnavailable: true }).text, WORDING_UNAVAILABLE_TEXT);
});

test('D3-06: one holding, no pack, final handoff, flag on: wording-not-read line, guard keeps it', async () => {
  const events = [];
  const { answer } = await turn({ env: FLAG, onEvent: event => events.push(event) });
  assert.ok(answer.answer.includes(NOT_READ_MARK), answer.answer);
  assert.ok(!answer.answer.includes(OLD_MARK), answer.answer);
  assert.equal(answer.status, 'unknown');
  assert.ok(!events.some(event => event.event === 'chat_answer_dropped'), 'guard released the answer');
});

test('D3-07: flag off keeps today\'s answer', async () => {
  const off = await turn({});
  const unsetFlag = await turn({ env: { CHAT_WORDING_NOT_READ_ENABLED: 'false' } });
  const yes = await turn({ env: { CHAT_WORDING_NOT_READ_ENABLED: 'TRUE' } });
  assert.deepEqual(shape(unsetFlag.answer), shape(off.answer));
  assert.deepEqual(shape(yes.answer), shape(off.answer));
  assert.ok(!off.answer.answer.includes(NOT_READ_MARK));
  assert.ok(off.answer.answer.includes(OLD_MARK) || off.answer.answer === NOT_FOUND_TEXT);
});

test('D3-08: handoff off keeps today\'s answer', async () => {
  const on = await turn({ state: 'off', env: FLAG });
  const off = await turn({ state: 'off' });
  assert.deepEqual(shape(on.answer), shape(off.answer));
  assert.ok(!on.answer.answer.includes(NOT_READ_MARK));
});

test('D3-09: pending handoff keeps the pending line', async () => {
  const on = await turn({ state: 'pending', env: FLAG });
  const off = await turn({ state: 'pending' });
  assert.ok(on.answer.answer.includes(WORDING_PENDING_TEXT), on.answer.answer);
  assert.deepEqual(shape(on.answer), shape(off.answer));
});

test('D3-10: no handoff service keeps the unavailable line', async () => {
  const on = await turn({ handoff: null, env: FLAG });
  const off = await turn({ handoff: null });
  assert.ok(on.answer.answer.includes(WORDING_UNAVAILABLE_TEXT), on.answer.answer);
  assert.deepEqual(shape(on.answer), shape(off.answer));
});

test('D3-11: a linked pack gives the same answer flag on or off', async () => {
  for (const question of [QUESTION, 'Is there a waiting period for knee replacement?', 'Does the plan cover ambulance charges?']) {
    const options = { linked: true, mode: 'cite', ownClauses: undefined, ownFacts: undefined };
    const on = await turn({ ...options, env: FLAG }, question);
    const off = await turn(options, question);
    assert.deepEqual(shape(on.answer), shape(off.answer), question);
  }
});

test('D3-12: two holdings with no pack keep today\'s answer', async () => {
  const options = { holdingIds: ['hold-quality', 'hold-two'] };
  const on = await turn({ ...options, env: FLAG });
  const off = await turn(options);
  assert.deepEqual(shape(on.answer), shape(off.answer));
  assert.ok(!on.answer.answer.includes(NOT_READ_MARK));
});

test('D3-13: every decline fires unchanged with the flag on', async () => {
  const questions = [
    'What is my policy number and my date of birth?',
    'Should I take insulin for my diabetes?',
    'Will my claim be approved?',
    'Which policy should I buy?',
    'What is my policy number and my UIN?',
    'What is the weather today?',
  ];
  for (const question of questions) {
    const on = await turn({ env: FLAG }, question);
    const off = await turn({}, question);
    assert.deepEqual(shape(on.answer), shape(off.answer), question);
  }
});

test('D3-14: with the model answering unknown the not-read line still stands', async () => {
  const { answer } = await turn({ mode: 'unknown', env: FLAG });
  assert.ok(answer.answer.includes(NOT_READ_MARK), answer.answer);
  assert.ok(!answer.answer.includes(OLD_MARK), answer.answer);
});

test('D3-15: clarify flag on too: the turn answers and says the wording was not read', async () => {
  const { answer } = await turn({ env: { ...FLAG, CHAT_CLARIFY_ENABLED: 'true' } });
  assert.ok(answer.answer.includes('has not been read'), answer.answer);
});

test('D3-16: the scorer reads both lines as declines on the right topic', () => {
  const named = wordingNotReadNamed('cataract surgery');
  const items = [
    { answerable: 'wording', question: 'Is cataract surgery covered?' },
    { answerable: 'unanswerable', question: 'Is cataract surgery covered?' },
    { answerable: 'out_of_scope', question: 'Is cataract surgery covered?' },
    { answerable: 'schedule', question: 'Is cataract surgery covered?' },
  ];
  for (const item of items) {
    for (const text of [named, WORDING_NOT_READ_TEXT]) {
      assert.equal(declineText(text, item), true, `${item.answerable}: ${text}`);
      assert.equal(wrongTopicDecline(item, text), false, `${item.answerable}: ${text}`);
    }
  }
});

test('D3-17: the harness gives the service no handoff by default', async () => {
  const events = [];
  const { answer } = await turn({ handoff: null, env: FLAG, onEvent: event => events.push(event) });
  assert.ok(events.some(event => event.event === 'chat_wording_unavailable' && event.reason === 'handoff_absent'));
  assert.ok(answer.answer.includes(WORDING_UNAVAILABLE_TEXT), answer.answer);
});
