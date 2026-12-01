// Pure offline tests of the chat path replay (scripts/eval-chat-paths.mjs): corpus shape, the four facts measured on base, and the two failure stub modes.
// No database, no network: the chat service runs over the in-memory ports of scripts/lib/chat-quality-harness.mjs with a local model stub.

import test from 'node:test';
import assert from 'node:assert/strict';
import { loadCorpus, replayCorpus } from '../scripts/eval-chat-paths.mjs';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { NOT_FOUND_TEXT } from '../src/features/insurance-rules/chat-answer.js';

const FLAG_NAMES = ['CHAT_ROUTER_ENABLED', 'CHAT_QUESTION_BANK_ENABLED', 'CHAT_DIGEST_ENABLED', 'CHAT_MEMORY_FIRST_ENABLED', 'CHAT_STAGE_EVENTS_ENABLED'];

test('corpus: 44 distinct rows, 22 English, 22 Hinglish or mixed, pinned prod flags', () => {
  const { flags, rows } = loadCorpus();
  assert.deepEqual(Object.keys(flags).sort(), [...FLAG_NAMES].sort());
  assert.equal(rows.length, 44);
  assert.equal(rows.filter(row => row.lang === 'en').length, 22);
  assert.equal(rows.filter(row => row.lang === 'hinglish' || row.lang === 'mixed').length, 22);
  assert.equal(new Set(rows.map(row => row.question.toLowerCase())).size, 44);
  for (const row of rows) {
    assert.ok(row.question && row.expected_path, row.question);
    assert.match(row.prod_cause, /^(?:F[1-7]|ok)$/);
    assert.ok(['en', 'hinglish', 'mixed'].includes(row.lang));
    assert.equal(/\d{10}/.test(row.question), false, 'no 10-digit number in a synthetic question');
  }
});

test('replay on base src: claim-decision declines for the two case questions, the helpline questions are not served by the contact action', async () => {
  const results = await replayCorpus();
  const byStart = start => results.find(result => result.row.question.startsWith(start));
  assert.equal(results.length, 44);
  assert.match(byStart('My father is 62').path, /claim[-_ ]decision/i);
  assert.match(byStart('Mummy ki cataract surgery').path, /claim[-_ ]decision/i);
  assert.doesNotMatch(byStart('What is the claims helpline number').path, /contact/i);
  assert.doesNotMatch(byStart('Claim kaise karun').path, /contact/i);
  for (const result of results) assert.ok(result.path.length > 0);
});

test('schema stub mode: the model answer breaks the schema and the turn reports invalid_schema', async () => {
  const codes = [];
  const chat = createOfflineChat({ mode: 'schema', onEvent: event => { if (event.event === 'chat_model_failed') codes.push(event.code); } });
  const { answer } = await chat.ask('Is maternity covered?');
  // The service reports the gateway's invalid_schema as model_error_class "schema" (model_status stays provider_failure) and logs code invalid_schema.
  assert.equal(codes.includes('invalid_schema'), true);
  assert.equal(answer.model_error_class, 'schema');
  assert.equal(answer.answer_source, 'deterministic');
});

test('unknown stub mode: the answer is the fixed not-found text', async () => {
  const chat = createOfflineChat({ mode: 'unknown' });
  const { answer } = await chat.ask('Is cancer treatment covered?');
  assert.equal(answer.answer_source, 'deterministic');
  assert.ok(answer.answer.includes(NOT_FOUND_TEXT), answer.answer);
});
