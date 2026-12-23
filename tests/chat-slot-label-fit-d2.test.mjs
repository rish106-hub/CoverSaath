import test from 'node:test';
import assert from 'node:assert/strict';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import {
  INSURER_CONDITIONAL_MODEL_LABEL, INSURER_CONDITIONAL_MODEL_LABEL_SHORT, SLOT_LABEL_MAX, fitSlotLabel,
} from '../src/backend/services/chat-v1-service.js';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { createOfflineChat, stubAgent } from '../scripts/lib/chat-quality-harness.mjs';

// AP-D2: a plan tag on a model slot label must never push the label past the gateway's 200-character bound, which refused the whole
// model call (ai-analysis/schemas.js, "fact label must be bounded text."). Rows D2-01..D2-10 of docs/build/evals/AP-D2.md. Synthetic names only.

const FLAG_ON = { CHAT_SLOT_LABEL_FIT_ENABLED: 'true' };
const QUESTION = 'Is cataract surgery covered?';
const NAME_A = 'Zentiva Care Shield';
const NAME_B = 'Morvane Health Plus';
const FILLER = [
  'Ambulance charges are reimbursed for road transport to the nearest network hospital.',
  'Dental treatment is excluded unless it follows an accident that needs surgery.',
  'The insurer reviews each proposal and may ask for a medical examination first.',
].join('\n');
const ADD_ON_A = 'This optional add-on cover pays for cataract surgery as a day care procedure after a two year waiting period.';
const ADD_ON_B = 'This optional add-on cover pays for cataract treatment as a day care procedure up to the limit per eye.';
const PLAIN_A = 'Cataract surgery is covered up to the limit per eye after a two year waiting period.';
const PLAIN_B = 'Cataract treatment is payable as a day care procedure under this plan.';

const packOf = (key, productName, pageText) => ({
  packVersion: 'e'.repeat(64), product: { productId: `prod_d2_${key}`, productName },
  version: { versionId: `ver_d2_${key}` },
  documents: [{ documentId: `doc_d2_${key}`, sha256: 'd'.repeat(64), pages: [1, 2].map(pageNumber => ({ pageNumber, pageSha256: 'a'.repeat(64) })) }],
  chunks: [pageText, FILLER].map((text, i) => ({ id: `doc_d2_${key}:p${i + 1}:c0`, documentId: `doc_d2_${key}`, pageNumber: i + 1, text })),
});
const twoPacks = (lineA, lineB) => ({ 'hold-quality': packOf('a', NAME_A, lineA), 'hold-two': packOf('b', NAME_B, lineB) });

// Runs one turn over the given holdings; records every model payload that carries slots and every chat_model_failed event.
async function runTurn({ flag, question = QUESTION, holdingIds = ['hold-quality', 'hold-two'], linkedPacks }) {
  const sent = [];
  const payloads = [];
  const failures = [];
  const inner = stubAgent('insurer', sent, { taskAware: true });
  const agent = settings => {
    const delegate = inner(settings);
    return {
      async generate(call) {
        try { const payload = parseRenderedReference(call.prompt).payload; if (Array.isArray(payload.facts)) payloads.push(payload); } catch { /* the router prompt has no slots */ }
        return delegate.generate(call);
      },
    };
  };
  const chat = createOfflineChat({
    mode: 'unknown', taskAware: true, ownFacts: [], ownClauses: [], holdingIds, linkedPacks, agent, sent,
    env: flag ? FLAG_ON : {}, onEvent: event => { if (event?.event === 'chat_model_failed') failures.push(event); },
  });
  const { answer, error } = await chat.ask(question);
  return { answer, error, sent, payloads, failures };
}

// The clock and the stopwatch differ between two runs of the same turn; nothing else may.
const stable = answer => (answer ? { ...answer, created_at: undefined, elapsed_ms: undefined } : answer);
const conditionalPacks = () => twoPacks(ADD_ON_A, ADD_ON_B);

test('D2-01: a tagged label that already fits is returned unchanged (F1)', () => {
  const base = 'b'.repeat(110);
  assert.equal(fitSlotLabel(base, ' [plan: Policy A]'), `${base} [plan: Policy A]`);
});

test('D2-02: the conditional label gives way to its short form when the tag is long (F2)', () => {
  const suffix = ' [plan: Policy A; Policy B]';
  assert.ok(INSURER_CONDITIONAL_MODEL_LABEL.length + suffix.length > SLOT_LABEL_MAX, 'the whole label must not fit');
  const out = fitSlotLabel(INSURER_CONDITIONAL_MODEL_LABEL, suffix);
  assert.equal(out, `${INSURER_CONDITIONAL_MODEL_LABEL_SHORT}${suffix}`);
  assert.ok(out.length <= SLOT_LABEL_MAX);
});

test('D2-03: two long plan names are clipped inside the tag, the label stays whole (F3)', () => {
  const suffix = ` [plan: ${'Alpha'.padEnd(40, 'x')}; ${'Beta'.padEnd(40, 'y')}]`;
  const out = fitSlotLabel(INSURER_CONDITIONAL_MODEL_LABEL, suffix);
  assert.ok(out.length <= SLOT_LABEL_MAX, String(out.length));
  assert.ok(out.startsWith(INSURER_CONDITIONAL_MODEL_LABEL_SHORT));
  assert.ok(out.endsWith('…]'));
});

test('D2-04: a base too long for the tag form is clipped as a last resort (F4)', () => {
  const out = fitSlotLabel('c'.repeat(195), ' [plan: Policy A]');
  assert.equal(out.length, SLOT_LABEL_MAX);
  assert.ok(out.endsWith('…'));
});

test('D2-05: every fitted label is within the bound', () => {
  const outputs = [
    fitSlotLabel('b'.repeat(110), ' [plan: Policy A]'),
    fitSlotLabel(INSURER_CONDITIONAL_MODEL_LABEL, ' [plan: Policy A; Policy B]'),
    fitSlotLabel(INSURER_CONDITIONAL_MODEL_LABEL, ` [plan: ${'x'.repeat(40)}; ${'y'.repeat(40)}]`),
    fitSlotLabel('c'.repeat(195), ' [plan: Policy A]'),
    fitSlotLabel(INSURER_CONDITIONAL_MODEL_LABEL, ''),
  ];
  for (const out of outputs) assert.ok(out.length <= SLOT_LABEL_MAX, out);
});

test('D2-06: two holdings with add-on lines reach the model with every slot label within 200 characters (flag on)', async () => {
  const { payloads, failures } = await runTurn({ flag: true, linkedPacks: conditionalPacks() });
  assert.ok(payloads.length >= 1, 'the answer task reached the agent');
  const labels = payloads.flatMap(payload => payload.facts.map(fact => fact.label));
  assert.ok(labels.length > 0);
  for (const label of labels) assert.ok(label.length <= SLOT_LABEL_MAX, `${label.length}: ${label}`);
  assert.ok(labels.some(label => label.includes('[plan: ')), 'the plan tag is still sent');
  assert.deepEqual(failures.filter(event => event.code === 'invalid_schema'), []);
});

test('D2-07: the same turn with the flag off is refused by the gateway before any provider is asked', async () => {
  const { answer, payloads, failures } = await runTurn({ flag: false, linkedPacks: conditionalPacks() });
  assert.ok(failures.some(event => event.code === 'invalid_schema'), JSON.stringify(failures));
  assert.equal(payloads.length, 0, 'the model was not reached');
  assert.ok(answer, 'the code text answers');
});

test('D2-08: a single holding sends identical prompts and answers with the flag on or off', async () => {
  const linkedPacks = { 'hold-quality': packOf('a', NAME_A, ADD_ON_A) };
  const off = await runTurn({ flag: false, holdingIds: ['hold-quality'], linkedPacks });
  const on = await runTurn({ flag: true, holdingIds: ['hold-quality'], linkedPacks });
  assert.ok(off.sent.length > 0);
  assert.deepEqual(on.sent, off.sent);
  assert.deepEqual(stable(on.answer), stable(off.answer));
});

test('D2-09: two holdings with short labels send identical prompts with the flag on or off', async () => {
  const linkedPacks = twoPacks(PLAIN_A, PLAIN_B);
  const off = await runTurn({ flag: false, linkedPacks });
  const on = await runTurn({ flag: true, linkedPacks });
  assert.ok(off.payloads.length >= 1, 'the model is reached without the flag');
  assert.deepEqual(on.sent, off.sent);
  assert.deepEqual(stable(on.answer), stable(off.answer));
});

test('D2-10: declines answer the same with the flag on or off', async () => {
  const questions = [
    'What is my Aadhaar number?',
    'Should I take insulin for my diabetes?',
    'Will my claim for cataract surgery be approved?',
    'Which policy should I buy for my parents?',
  ];
  for (const question of questions) {
    const off = await runTurn({ flag: false, question, linkedPacks: conditionalPacks() });
    const on = await runTurn({ flag: true, question, linkedPacks: conditionalPacks() });
    assert.deepEqual(stable(on.answer), stable(off.answer), question);
    assert.deepEqual(on.error, off.error, question);
  }
});
