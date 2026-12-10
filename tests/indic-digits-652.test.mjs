// RW2-T7 (#652): Indic digits are read like ASCII digits behind CHAT_INDIC_DIGITS_ENABLED (T7a), and the question bank refuses a question
// holding a non-ASCII letter or digit it cannot read (T7b, no flag). Synthetic text only; runs through the offline chat harness (no PostgreSQL needed).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { foldIndicDigits } from '../src/features/insurance-rules/indic-digits.js';
import { matchQuestion } from '../src/features/question-bank/match.js';
import { createOfflineChat, stubAgent } from '../scripts/lib/chat-quality-harness.mjs';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';

const corpus = JSON.parse(readFileSync(new URL('./fixtures/chat-quality/verdict-corpus-v1.json', import.meta.url), 'utf8'));
const FLAGS = { ...corpus.flags, CHAT_ROUTER_ENABLED: 'true', CHAT_VERDICT_ENABLED: 'true', CHAT_CASE_RETRIEVAL_ENABLED: 'true' };
const ZEROS = { Devanagari: 0x966, Bengali: 0x9e6, Tamil: 0xbe6, Gujarati: 0xae6, Telugu: 0xc66, 'Arabic-Indic': 0x660 };

async function ask(question, env = {}) {
  const payloads = [];
  const exchanges = [];
  const inner = stubAgent('cite', [], { taskAware: true });
  const agent = settings => {
    const delegate = inner(settings);
    return { generate: async args => { try { const parsed = parseRenderedReference(args.prompt); if (parsed.payload?.facts) payloads.push(parsed.payload); } catch { /* router prompt */ } return delegate.generate(args); } };
  };
  const chat = createOfflineChat({ mode: 'cite', env: { ...FLAGS, ...env }, householdMemory: true, taskAware: true, agent, exchanges });
  const { answer } = await chat.ask(question);
  return { answer, payloads, exchanges };
}
const insurerLines = run => run.payloads.flatMap(payload => payload.facts.map(fact => String(fact.value)));
const ON = { CHAT_INDIC_DIGITS_ENABLED: 'true' };
const DIABETES_INDIC = 'My father has diabetes since २०१९. Is his cataract surgery covered?';
const DIABETES_ASCII = 'My father has diabetes since 2019. Is his cataract surgery covered?';

test('foldIndicDigits: every digit 0-9 of six scripts becomes its ASCII digit, other text is untouched', () => {
  for (const [script, zero] of Object.entries(ZEROS)) {
    for (let digit = 0; digit <= 9; digit += 1) {
      assert.equal(foldIndicDigits(String.fromCodePoint(zero + digit)), String(digit), `${script} ${digit}`);
    }
  }
  assert.equal(foldIndicDigits('since २०१९ and ৫০০০ and 2019 abc'), 'since 2019 and 5000 and 2019 abc');
  assert.equal(foldIndicDigits(''), '');
});

test('T7a flag on: the Indic-digit story reads like its ASCII twin (same retrieved lines)', async () => {
  const indicOn = await ask(DIABETES_INDIC, ON);
  const asciiOff = await ask(DIABETES_ASCII);
  assert.deepEqual(insurerLines(indicOn), insurerLines(asciiOff));
});

test('T7a flag off, or not exactly true: the Indic-digit story is unchanged from base', async () => {
  const base = await ask(DIABETES_INDIC);
  const asciiOff = await ask(DIABETES_ASCII);
  assert.notDeepEqual(insurerLines(base), insurerLines(asciiOff), 'premise: base reads the Indic digits differently');
  for (const value of ['false', 'TRUE', '1', '']) {
    const run = await ask(DIABETES_INDIC, { CHAT_INDIC_DIGITS_ENABLED: value });
    assert.deepEqual(insurerLines(run), insurerLines(base), value);
    assert.equal(run.answer.answer, base.answer.answer, value);
  }
});

test('T7a stored turn keeps the person own Indic digits, flag on', async () => {
  const run = await ask(DIABETES_INDIC, ON);
  assert.equal(run.exchanges.length, 1);
  assert.equal(run.exchanges[0].user.text, DIABETES_INDIC);
});

// Identifier rows: a Hindi/Bengali Aadhaar or phone number beside a real question is stripped, on and off; no digit run reaches a model payload or the answer.
const IDENTIFIER_ROWS = [
  { question: 'मेरा आधार ४५६७ ८९०१ २३४५ है. Is cataract surgery covered?', runs: ['456789012345', '४५६७८९०१२३४५'] },
  { question: 'my aadhaar is ४५६७८९०१२३४५. Is cataract surgery covered?', runs: ['456789012345', '४५६७८९०१२३४५'] },
  { question: 'phone ९८७६५४३२१०. Is cataract surgery covered?', runs: ['9876543210', '९८७६५४३२१०'] },
  { question: 'মোবাইল ৯৮৭৬৫৪৩২১০. Is cataract surgery covered?', runs: ['9876543210', '৯৮৭৬৫৪৩২১০'] },
];
test('T7a identifiers in Indic digits are stripped on and off, and nothing newly shows', async () => {
  for (const row of IDENTIFIER_ROWS) {
    const off = await ask(row.question);
    const on = await ask(row.question, ON);
    for (const [label, run] of [['off', off], ['on', on]]) {
      const shown = JSON.stringify([run.answer, run.payloads]);
      for (const digits of row.runs) assert.equal(shown.includes(digits), false, `${label}: ${row.question} leaks ${digits}`);
    }
    assert.equal(on.answer.answer, off.answer.answer, row.question);
    assert.deepEqual(insurerLines(on), insurerLines(off), row.question);
    assert.equal(on.exchanges[0].user.text.includes('४५६७') || on.exchanges[0].user.text.includes('৯৮৭৬') || on.exchanges[0].user.text.includes('९८७६') || on.exchanges[0].user.text.includes('4567'), false, `stored turn keeps identifier: ${row.question}`);
  }
});

test('T7b: the question bank returns null on any non-ASCII letter or digit', () => {
  for (const question of ['मेरी पत्नी का room rent कितना है?', 'room rent limit ৫০০০?', 'room rent limit ५०००?', 'room rent ki limit ٥٠٠٠ hai?', 'rооm rent kitna hai', 'room rent kitnā hai']) {
    assert.equal(matchQuestion(question), null, question);
  }
});

test('T7b: ASCII, emoji and the danda still match room_rent', () => {
  for (const question of ['room rent kitna hai', 'room rent kitna hai 🙏', 'room rent kitna hai।']) {
    assert.equal(matchQuestion(question)?.id, 'room_rent', question);
  }
});
