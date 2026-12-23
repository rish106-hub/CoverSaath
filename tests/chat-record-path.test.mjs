import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  CHAT_RECORD_SHADOW_VERSION, SHADOW_CAP_MS, SHADOW_MAX_HOLDINGS, beginRecordShadow, chatRecordShadowEnabled, finishRecordShadow, istCivilDate, shadowMismatch, shadowToken,
} from '../src/backend/services/chat-record-path.js';
import { fillQuestionForm } from '../src/features/policy-record/question-form.js';
import { FORM_KEYS, ITEM_CATEGORIES } from '../src/features/policy-record/decision-table.js';
import { ROUTER_FORM_ITEMS } from '../src/features/ai-analysis/gateway-contract.js';

// TPR S3 W7 unit rows: the shadow path module on its own (flag, ports, caps, swallowed failures, closed-code event, privacy).
// Synthetic data only; no server, no provider, no database.

const ON = Object.freeze({ CHAT_RECORD_SHADOW_ENABLED: 'true' });
const COVER_QUESTION = 'Is maternity covered?';
const EVENT_KEYS = ['event', 'version', 'form', 'formReason', 'formPath', 'ask', 'termKeys', 'recordCode', 'holdings', 'recordComplete', 'newVerdict', 'newReason', 'newRow', 'newComplete', 'gaps', 'oldVerdict', 'oldSource', 'oldFallback', 'mismatch', 'ms'];
const TOKEN = /^[A-Za-z0-9_.:/-]{1,64}$/;

const inputsFor = (holdingIds, memoryFacts = []) => holdingIds.map(id => ({ holding: { id }, memoryFacts, members: [], productTerms: null }));
const countingPort = ({ memoryFacts = [], capMs } = {}) => {
  const calls = [];
  return { calls, ...(capMs ? { capMs } : {}), async load(input) { calls.push(input); return inputsFor(input.holdingIds, memoryFacts); } };
};

// Runs begin + finish the way the chat service does and returns the emitted events.
async function shadowRun({ message = COVER_QUESTION, env = ON, ...over } = {}) {
  const events = [];
  const shadow = beginRecordShadow({ env, message });
  await finishRecordShadow(shadow, {
    onEvent: event => events.push(event), clock: () => new Date('2026-12-22T06:00:00Z'), memoryFacts: null, holdingMemberRepository: null, recordInputs: countingPort(),
    householdId: 'household-synthetic', adultId: 'adult-synthetic', mayReadFacts: true, holdingIds: ['holding-a'], served: { verdict: 'depends', source: 'model', fallback: 'none' }, ...over,
  });
  return events;
}

test('U01: only the exact string true turns the shadow on', () => {
  for (const value of [undefined, 'false', 'TRUE', '1', ' true']) {
    const env = value === undefined ? {} : { CHAT_RECORD_SHADOW_ENABLED: value };
    assert.equal(chatRecordShadowEnabled(env), false, String(value));
    assert.equal(beginRecordShadow({ env, message: COVER_QUESTION }), null, String(value));
  }
  assert.equal(chatRecordShadowEnabled(ON), true);
  assert.notEqual(beginRecordShadow({ env: ON, message: COVER_QUESTION }), null);
});

test('U02: a null shadow does no work and emits nothing', async () => {
  const events = [];
  const port = countingPort();
  const result = await finishRecordShadow(null, { onEvent: event => events.push(event), recordInputs: port, mayReadFacts: true, holdingIds: ['holding-a'] });
  assert.equal(result, undefined);
  assert.equal(events.length, 0);
  assert.equal(port.calls.length, 0);
});

test('U03: one holding gives exactly one event with the closed key list', async () => {
  const port = countingPort();
  const events = await shadowRun({ recordInputs: port });
  assert.equal(events.length, 1);
  assert.deepEqual(Object.keys(events[0]), EVENT_KEYS);
  assert.equal(events[0].event, 'chat_record_shadow');
  assert.equal(events[0].version, 'shadow/v1');
  assert.equal(CHAT_RECORD_SHADOW_VERSION, 'shadow/v1');
  assert.equal(events[0].holdings, 1);
  assert.equal(events[0].recordCode, null);
  assert.equal(port.calls.length, 1);
});

test('U04: no read grant stops before the loader', async () => {
  const port = countingPort();
  const [event] = await shadowRun({ recordInputs: port, mayReadFacts: false });
  assert.equal(event.recordCode, 'no_read_grant');
  assert.equal(event.newVerdict, null);
  assert.equal(event.recordComplete, null);
  assert.equal(port.calls.length, 0);
});

test('U05: no holdings stops before the loader', async () => {
  for (const holdingIds of [[], null, 'holding-a']) {
    const port = countingPort();
    const [event] = await shadowRun({ recordInputs: port, holdingIds });
    assert.equal(event.recordCode, 'no_holdings', String(holdingIds));
    assert.equal(port.calls.length, 0);
  }
});

test('U06: no port and no memory facts repository gives no_inputs', async () => {
  const [event] = await shadowRun({ recordInputs: null, memoryFacts: null, holdingMemberRepository: null });
  assert.equal(event.recordCode, 'no_inputs');
});

test('U07: the default loader reads each holding once with exactly the three ids and no product terms', async () => {
  const listCalls = [];
  const memberCalls = [];
  const memoryFacts = { async listCurrent(input) { listCalls.push(input); return { facts: [], truncated: false }; } };
  const holdingMemberRepository = { async list(input) { memberCalls.push(input); return { members: [], truncated: false }; } };
  const [event] = await shadowRun({ recordInputs: null, memoryFacts, holdingMemberRepository, holdingIds: ['holding-a', 'holding-b', 'holding-c'] });
  const expected = ['holding-a', 'holding-b', 'holding-c'].map(holdingId => ({ householdId: 'household-synthetic', adultId: 'adult-synthetic', holdingId }));
  assert.deepEqual(listCalls, expected);
  assert.deepEqual(memberCalls, expected);
  assert.equal(event.recordCode, null);
  assert.equal(event.holdings, 3);
  // The record's product source is not observable in the event, so pin it in the source too.
  assert.match(readFileSync(new URL('../src/backend/services/chat-record-path.js', import.meta.url), 'utf8'), /productTerms: null/);
});

test('U08: a failing, empty or wrong-length port gives inputs_failed and still resolves', async () => {
  const ports = [
    { async load() { throw new Error('port down'); } },
    { async load() { return null; } },
    { async load({ holdingIds }) { return inputsFor(holdingIds.slice(1)); } },
  ];
  for (const recordInputs of ports) {
    const [event] = await shadowRun({ recordInputs, holdingIds: ['holding-a', 'holding-b'] });
    assert.equal(event.recordCode, 'inputs_failed');
    assert.equal(event.newVerdict, null);
  }
});

test('U09: a port that never answers ends at the cap with a timeout event', async () => {
  const startedAt = Date.now();
  const [event] = await shadowRun({ recordInputs: { capMs: 20, load: () => new Promise(() => {}) } });
  assert.equal(event.recordCode, 'timeout');
  assert.ok(Date.now() - startedAt < 500);
  assert.equal(SHADOW_CAP_MS, 2000);
});

test('U10: a throwing onEvent never rejects', async () => {
  const shadow = beginRecordShadow({ env: ON, message: COVER_QUESTION });
  await assert.doesNotReject(finishRecordShadow(shadow, { onEvent() { throw new Error('logger down'); }, recordInputs: countingPort(), mayReadFacts: true, holdingIds: ['holding-a'], clock: () => new Date() }));
});

test('U11: a missing onEvent resolves', async () => {
  const shadow = beginRecordShadow({ env: ON, message: COVER_QUESTION });
  assert.equal(await finishRecordShadow(shadow, { recordInputs: countingPort(), mayReadFacts: true, holdingIds: ['holding-a'], clock: () => new Date() }), undefined);
});

test('U12: seven holdings load five but report seven', async () => {
  const port = countingPort();
  const holdingIds = Array.from({ length: 7 }, (_, index) => `holding-${index}`);
  const [event] = await shadowRun({ recordInputs: port, holdingIds });
  assert.equal(SHADOW_MAX_HOLDINGS, 5);
  assert.deepEqual(port.calls[0].holdingIds, holdingIds.slice(0, 5));
  assert.equal(event.holdings, 7);
  assert.equal(event.recordCode, null);
});

test('U13: the mismatch table', () => {
  const rows = [
    ['yes', 'covered', 'same'], ['no', 'not_covered', 'same'], ['depends', 'depends', 'same'], ['depends', 'partly_covered', 'same'],
    ['yes', 'not_covered', 'opposite'], ['no', 'covered', 'opposite'],
    ['yes', 'depends', 'new_only'], ['yes', 'partly_covered', 'new_only'], ['yes', 'unknown', 'new_only'], ['no', 'depends', 'new_only'], ['no', 'partly_covered', 'new_only'], ['no', 'unknown', 'new_only'],
    ['depends', 'covered', 'old_only'], ['depends', 'not_covered', 'old_only'],
    ['depends', 'unknown', 'both_open'],
    ['stated', 'covered', 'not_compared'], ['stated', 'unknown', 'not_compared'], ['made_up', 'covered', 'not_compared'], ['yes', 'made_up', 'not_compared'],
  ];
  for (const [newVerdict, oldVerdict, expected] of rows) assert.equal(shadowMismatch({ compared: true, newVerdict, oldVerdict }), expected, `${newVerdict}+${oldVerdict}`);
  for (const [newVerdict, oldVerdict] of rows) assert.equal(shadowMismatch({ compared: false, newVerdict, oldVerdict }), 'not_compared', `not compared ${newVerdict}+${oldVerdict}`);
  assert.deepEqual([...new Set(rows.map(row => row[2]))].sort(), ['both_open', 'new_only', 'not_compared', 'old_only', 'opposite', 'same']);
});

test('U14: the civil date is the Indian date', () => {
  assert.equal(istCivilDate(new Date('2026-12-22T19:00:00Z')), '2026-12-23');
  assert.equal(istCivilDate(new Date('2026-12-22T18:29:59Z')), '2026-12-22');
});

test('U15: the event holds no message text, name, number, e-mail or fact amount', async () => {
  const message = 'Is maternity covered for Meenakshi Raghunathan, call 9876543210 or meenakshi.raghunathan@example.test?';
  const memoryFacts = [{ id: 'fact-1', factKey: 'sum_insured', tier: 'own_pdf', scopeKey: '', status: 'extracted_unverified', value: '987654', alternatives: [], captureMethod: 'document', resolvesFactIds: [] }];
  const [event] = await shadowRun({ message, recordInputs: countingPort({ memoryFacts }) });
  const text = JSON.stringify(event);
  for (const leakedValue of ['Meenakshi', 'Raghunathan', '9876543210', 'example.test', '987654']) assert.equal(text.includes(leakedValue), false, leakedValue);
  const strings = [];
  const walk = value => { if (typeof value === 'string') strings.push(value); else if (Array.isArray(value)) value.forEach(walk); else if (value && typeof value === 'object') Object.values(value).forEach(walk); };
  walk(event);
  assert.ok(strings.length > 0);
  for (const value of strings) assert.match(value, TOKEN);
});

test('U16: a string outside the closed pattern becomes invalid', () => {
  assert.equal(shadowToken('has space'), 'invalid');
  assert.equal(shadowToken(''), 'invalid');
  assert.equal(shadowToken('a'.repeat(65)), 'invalid');
  assert.equal(shadowToken('cover.maternity'), 'cover.maternity');
  assert.equal(shadowToken(null), null);
});

test('U17: the router form list and the engine list have not drifted', () => {
  assert.deepEqual(ITEM_CATEGORIES, ROUTER_FORM_ITEMS);
  assert.deepEqual(Object.keys(fillQuestionForm('Is maternity covered?').form).sort(), [...FORM_KEYS].sort());
});

test('U18: the module imports only the four engine files and the pure row opener, and reads no environment', () => {
  const source = readFileSync(new URL('../src/backend/services/chat-record-path.js', import.meta.url), 'utf8');
  const specifiers = [...source.matchAll(/^import .* from '([^']+)';/gm)].map(match => match[1]).sort();
  assert.deepEqual(specifiers, [
    '../../features/policy-record/build-record.js', '../../features/policy-record/combine-holdings.js', '../../features/policy-record/decide.js', '../../features/policy-record/question-form.js',
    './memory-fact-rows.js',
  ]);
  assert.equal((source.match(/^\s*import\b/gm) ?? []).length, 5);
  assert.equal(source.includes('process.env'), false);
  assert.equal(source.includes('console.'), false);
  // The row opener (EB-A5b) stays pure: no imports, no environment, no logging.
  const opener = readFileSync(new URL('../src/backend/services/memory-fact-rows.js', import.meta.url), 'utf8');
  assert.equal((opener.match(/^\s*import\b/gm) ?? []).length, 0);
  assert.equal(opener.includes('process.env'), false);
  assert.equal(opener.includes('console.'), false);
});

test('U19: an unfillable message never throws and compares nothing', async () => {
  for (const message of ['', 'x'.repeat(300), 42]) {
    assert.doesNotThrow(() => beginRecordShadow({ env: ON, message }));
    const [event] = await shadowRun({ message });
    assert.equal(event.form, 'incomplete', String(message).slice(0, 10));
    assert.equal(event.mismatch, 'not_compared');
  }
});

test('U20: a form that failed to fill is a form_error and loads nothing', async () => {
  const port = countingPort();
  const events = [];
  await finishRecordShadow({ startedMs: 0, filled: null }, { onEvent: event => events.push(event), recordInputs: port, mayReadFacts: true, holdingIds: ['holding-a'], clock: () => new Date(), served: { verdict: 'depends', source: 'model', fallback: 'none' } });
  assert.equal(events.length, 1);
  assert.equal(events[0].form, 'error');
  assert.equal(events[0].recordCode, 'form_error');
  assert.equal(events[0].mismatch, 'not_compared');
  assert.equal(port.calls.length, 0);
});

test('U21: a throwing clock gives an error event and still resolves', async () => {
  const events = await shadowRun({ clock: () => { throw new Error('clock down'); } });
  assert.equal(events.length, 1);
  assert.equal(events[0].recordCode, 'error');
  assert.equal(events[0].newVerdict, null);
  assert.equal(events[0].newComplete, null);
  assert.equal(events[0].recordComplete, null);
});

test('U22: check order puts the grant before the holdings and the form before the grant', async () => {
  const portA = countingPort();
  const [first] = await shadowRun({ recordInputs: portA, mayReadFacts: false, holdingIds: [] });
  assert.equal(first.recordCode, 'no_read_grant');
  const portB = countingPort();
  const events = [];
  await finishRecordShadow({ startedMs: 0, filled: null }, { onEvent: event => events.push(event), recordInputs: portB, mayReadFacts: false, holdingIds: ['holding-a'], clock: () => new Date() });
  assert.equal(events[0].recordCode, 'form_error');
  assert.equal(portA.calls.length + portB.calls.length, 0);
});

test('WC8 the coverage flag reaches the record shadow form and changes nothing when off', () => {
  const message = 'Are tests before admission covered?';
  const on = beginRecordShadow({ env: { CHAT_RECORD_SHADOW_ENABLED: 'true', QUESTION_FORM_WORD_COVERAGE_ENABLED: 'true' }, message });
  assert.equal(on.filled.reason, null);
  const off = beginRecordShadow({ env: ON, message });
  assert.equal(JSON.stringify(off.filled), JSON.stringify(fillQuestionForm(message)));
  assert.notEqual(off.filled.reason, null);
});
