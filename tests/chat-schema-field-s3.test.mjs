// S3a: a rejected chat answer names the failing schema check (closed field codes, no answer text), and an answer with filler extra sentences is trimmed
// to its first two sentences only when the flag is on and the dropped text carries no number, condition or negation. Offline: no database, no network.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CHAT_SCHEMA_FIELDS } from '../src/features/ai-analysis/gateway-contract.js';
import { REPAIR_BLOCK, repairChatAnswerSentences, validateTaskOutput } from '../src/features/ai-analysis/schemas.js';
import { CHAT_SCHEMA_FIELD_CODES, createLogger } from '../src/shared/logging/logger.js';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';

const FACT_ID = 'fact_0123456789abcdef01234567';
const facts = [{ fact_id: FACT_ID, label: 'Room rent', value: '1% of sum insured' }];
const input = { payload: { question: 'What is the limit?', history: [], facts } };
const good = { ...V6_FIELDS, status: 'extracted_unverified', headline: 'Room rent is limited.', answer: 'The limit is 1% of the sum insured.', factsUsed: [FACT_ID] };

// One crafted bad chat_answer per field code. A code with no row here fails the loop below, so a new code cannot ship untested.
const BAD_OUTPUT = {
  keys: { ...good, extra: 'x' },
  status_enum: { ...good, status: 'confirmed' },
  headline_len: { ...good, headline: 'h'.repeat(91) },
  answer_len: { ...good, answer: 'a'.repeat(281) },
  answer_sentences: { ...good, answer: 'First one here. Second one here. Third one here.' },
  member_enum: { ...good, member: 'Asha' },
  evidence_bounds: { ...good, evidence: [1, 2, 3, 4].map(() => ({ fact_id: FACT_ID, span: '1%' })) },
  facts_bounds: { ...good, factsUsed: Array.from({ length: 61 }, (_, index) => `fact_${String(index).padStart(24, '0')}`) },
};

test('every schema field code is reported by validateTaskOutput', () => {
  for (const code of CHAT_SCHEMA_FIELDS) {
    assert.ok(BAD_OUTPUT[code], `no crafted output for ${code}`);
    assert.throws(() => validateTaskOutput('chat_answer', BAD_OUTPUT[code], input), error => error.code === 'invalid_schema' && error.schemaField === code, code);
  }
  // Other codes carry no field.
  assert.throws(() => validateTaskOutput('chat_answer', { ...good, factsUsed: ['fact_ffffffffffffffffffffffff'] }, input), error => error.code === 'missing_citation' && !('schemaField' in error));
  assert.deepEqual(validateTaskOutput('chat_answer', good, input), good);
});

test('the logger keeps a listed schemaField, drops anything else and writes no answer text', () => {
  assert.deepEqual([...CHAT_SCHEMA_FIELD_CODES], [...CHAT_SCHEMA_FIELDS]);
  const chunks = [];
  const logger = createLogger({ destination: { write: chunk => { chunks.push(String(chunk)); } }, level: 'trace' });
  logger.info('chat_model_failed', { code: 'invalid_schema', schemaField: 'answer_sentences' });
  logger.info('chat_model_failed', { code: 'invalid_schema', schemaField: 'answer text here' });
  const lines = chunks.join('').split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.equal(lines[0].schemaField, 'answer_sentences');
  assert.equal(lines[1].schemaField ?? null, null);
  assert.doesNotMatch(JSON.stringify(lines[1]), /answer text here/);
});

function recorder() {
  const failed = [];
  const repaired = [];
  return { failed, repaired, onEvent: event => { if (event.event === 'chat_model_failed') failed.push(event); if (event.event === 'chat_answer_repaired') repaired.push(event); } };
}

async function schemaStubRun(env) {
  const seen = recorder();
  const chat = createOfflineChat({ mode: 'schema', env, onEvent: seen.onEvent });
  const { answer } = await chat.ask('Is maternity covered?');
  return { answer, failed: seen.failed, repaired: seen.repaired };
}

test('schema stub: chat_model_failed carries the field and no answer text', async () => {
  const { failed, answer } = await schemaStubRun({});
  assert.equal(failed.length, 1);
  assert.equal(failed[0].code, 'invalid_schema');
  assert.equal(failed[0].schemaField, 'answer_sentences');
  assert.doesNotMatch(JSON.stringify(failed), /policy covers|room rent|schedule/i);
  assert.equal(answer.model_error_class, 'schema');
});

test('repair flag off or not exactly true: same served answer as with no flag, and no repair event', async () => {
  const base = await schemaStubRun({});
  for (const value of ['false', 'TRUE', '1', '']) {
    const run = await schemaStubRun({ CHAT_ANSWER_REPAIR_ENABLED: value });
    assert.equal(run.answer.answer, base.answer.answer, value);
    assert.equal(run.answer.model_error_class, base.answer.model_error_class, value);
    assert.equal(run.repaired.length, 0, value);
  }
});

const FIRST = 'Your policy lists a room rent benefit.';
const SECOND = 'It is described in the policy wording.';
function agentWithAnswer(answer) {
  return () => ({
    async generate({ prompt }) {
      const supplied = parseRenderedReference(prompt).payload.facts ?? [];
      return { output: { status: 'extracted_unverified', headline: 'It says what the wording prints.', member: null, evidence: [], answer, factsUsed: supplied.length ? [supplied[0].fact_id] : [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
    },
  });
}
async function askWith(answer, env) {
  const seen = recorder();
  const chat = createOfflineChat({ mode: 'cite', env, agent: agentWithAnswer(answer), onEvent: seen.onEvent });
  const { answer: served } = await chat.ask('What is my room rent limit?');
  return { served, failed: seen.failed, repaired: seen.repaired };
}

test('repair flag on: a filler third sentence is dropped and the answer is served from the model', async () => {
  const text = `${FIRST} ${SECOND} Please see your policy schedule for the details.`;
  const off = await askWith(text, {});
  assert.equal(off.failed[0]?.schemaField, 'answer_sentences', 'premise: rejected without the flag');
  const on = await askWith(text, { CHAT_ANSWER_REPAIR_ENABLED: 'true' });
  assert.equal(on.failed.length, 0);
  assert.equal(on.repaired.length, 1);
  assert.deepEqual(on.repaired[0], { event: 'chat_answer_repaired', schemaField: 'answer_sentences' });
  assert.equal(on.served.answer_source, 'model');
  assert.ok(on.served.answer.startsWith(`${FIRST} ${SECOND}`), on.served.answer);
  assert.doesNotMatch(on.served.answer, /schedule for the details/);
});

// A concrete sample for each alternative of REPAIR_BLOCK. The alternatives are read from the regex itself; one without a sample fails the loop.
const SAMPLES = {
  'not': 'not', 'no': 'no', 'never': 'never', 'none': 'none', 'nil': 'nil', 'except': 'except', 'excepting': 'excepting', 'excluding': 'excluding', 'excluded': 'excluded',
  'exclusions?': 'exclusion', 'unless': 'unless', 'without': 'without', 'neither': 'neither', 'nor': 'nor', 'but': 'but', 'however': 'however', 'although': 'although',
  'only': 'only', 'after': 'after', 'before': 'before', 'until': 'until', 'within': 'within', 'subject': 'subject', 'provided': 'provided',
  'condition(?:s|al)?': 'conditional', 'waiting': 'waiting', 'wait': 'wait', 'limit(?:s|ed)?': 'limited', 'cap(?:ped)?': 'capped', 'sub-?\\s?limit': 'sub-limit',
  'co-?\\s?pay': 'co-pay', 'copay': 'copay', 'deductible': 'deductible', 'up\\s*to': 'up to', 'upto': 'upto', 'maximum': 'maximum', 'max': 'max', 'minimum': 'minimum',
  'if': 'if', 'depends?': 'depends', 'varies': 'varies', 'restricted': 'restricted', 'percent': 'percent', 'lakh': 'lakh', 'crore': 'crore', 'rs': 'Rs', 'inr': 'INR', 'rupees?': 'rupees',
};
const alternatives = REPAIR_BLOCK.source.match(/\\b\(\?:(.*)\)\\b/)[1].split('|').reduce((parts, piece) => {
  // Re-join pieces split inside a nested group such as condition(?:s|al)?.
  const open = parts.at(-1);
  if (open && (open.match(/\(/g) ?? []).length > (open.match(/\)/g) ?? []).length) parts[parts.length - 1] = `${open}|${piece}`; else parts.push(piece);
  return parts;
}, []);

test('every REPAIR_BLOCK alternative, a digit, a percent sign and a rupee sign in the dropped sentence keep the reject, flag on', async () => {
  const triggers = [];
  for (const alternative of alternatives) {
    assert.ok(SAMPLES[alternative], `no sample for REPAIR_BLOCK alternative ${alternative}`);
    triggers.push(SAMPLES[alternative]);
  }
  assert.equal(Object.keys(SAMPLES).length, alternatives.length);
  triggers.push('2', '%', '₹');
  for (const trigger of triggers) {
    const text = `${FIRST} ${SECOND} Please see ${trigger} for the details.`;
    assert.equal(repairChatAnswerSentences({ answer: text }), null, trigger);
    const run = await askWith(text, { CHAT_ANSWER_REPAIR_ENABLED: 'true' });
    assert.equal(run.failed[0]?.code, 'invalid_schema', trigger);
    assert.equal(run.failed[0]?.schemaField, 'answer_sentences', trigger);
    assert.equal(run.repaired.length, 0, trigger);
  }
});

test('other rejects are never repaired, flag on', async () => {
  const long = `${'A very long first sentence that goes on and on'.padEnd(150, ' and on')}. ${'A very long second sentence that goes on and on'.padEnd(150, ' and on')}.`;
  assert.ok(long.length > 280);
  const tooLong = await askWith(long, { CHAT_ANSWER_REPAIR_ENABLED: 'true' });
  assert.equal(tooLong.failed[0]?.schemaField, 'answer_len');
  assert.equal(tooLong.repaired.length, 0);
  // A prefix over 280 characters with filler after it: no character cut, so the reject stays.
  assert.equal(repairChatAnswerSentences({ answer: `${'x'.repeat(150)}. ${'y'.repeat(150)}. Please see the schedule.` }), null);
  assert.equal(repairChatAnswerSentences({ answer: 'Two sentences only. Here they are.' }), null);
  assert.equal(repairChatAnswerSentences(null), null);
  assert.equal(repairChatAnswerSentences({ answer: 5 }), null);
  // The harness schema stub holds "waiting" in its third sentence and stays rejected.
  const stub = await schemaStubRun({ CHAT_ANSWER_REPAIR_ENABLED: 'true' });
  assert.equal(stub.failed[0]?.schemaField, 'answer_sentences');
  assert.equal(stub.repaired.length, 0);
  assert.throws(() => validateTaskOutput('chat_answer', BAD_OUTPUT.headline_len, input), error => error.schemaField === 'headline_len');
});

test('repairChatAnswerSentences returns a prefix of the original and changes only the answer', () => {
  const original = { status: 'extracted_unverified', headline: 'Room rent.', answer: `${FIRST} ${SECOND} Please see your policy schedule for the details.`, member: null, evidence: [], factsUsed: [FACT_ID] };
  const result = repairChatAnswerSentences(original);
  assert.ok(result);
  assert.ok(original.answer.startsWith(result.answer));
  assert.equal(result.answer, `${FIRST} ${SECOND}`);
  assert.deepEqual({ ...result, answer: null }, { ...original, answer: null });
  assert.notEqual(result, original);
  // An abbreviation dot ("Dr.") inside the kept part does not shift the cut.
  const dotted = repairChatAnswerSentences({ answer: 'Dr. Rao runs the network. It is listed in your policy wording. Please see your policy schedule for the details.' });
  assert.equal(dotted?.answer, 'Dr. Rao runs the network. It is listed in your policy wording.');
});
