import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';

// Issue #679: a household-wide chat turn over two linked policies.
// M1-M2: answer coverage is keyed by (holding, topic). A fact read from policy A never answers for policy B: B is named as not read, and when both
// hold the fact each policy prints its own value.
// M3-M4: the insurer-wording budget is shared per holding (floor(cap / holdings) lines, floor(chars / holdings) characters, at least one line for a
// holding with any scored line), so one pack cannot crowd out the other.
// M5: a single-policy household (thread-bound and household-wide over one holding) gets output identical to origin/main 8d19f4e7.
// Synthetic plans, names and wording only.

const NAME_A = 'Zentiva Care Shield';
const NAME_B = 'Morvane Health Plus';
const PED_QUESTION = 'What is the pre-existing disease waiting period?';
const CATARACT_QUESTION = 'Is cataract surgery covered?';
const LINE_B = 'Cataract treatment is payable as a day care procedure.';
const linesA = count => Array.from({ length: count }, (_, i) => `Cataract surgery is covered for each eye under clause ${String.fromCharCode(97 + (i % 26))}${String.fromCharCode(97 + Math.floor(i / 26))} of the cataract surgery benefit section.`);
const OTHER_LINE = 'Ambulance charges are reimbursed for road transport to the nearest network hospital.';

const packOf = (key, productName, lines) => ({
  packVersion: 'e'.repeat(64), product: { productId: `prod_m679_${key}`, productName }, version: { versionId: `ver_m679_${key}` },
  documents: [{ documentId: `doc_m679_${key}`, sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }],
  chunks: [{ id: `doc_m679_${key}:p1:c0`, documentId: `doc_m679_${key}`, pageNumber: 1, text: lines.join('\n') }],
});
const twoPacks = (lines = linesA(8)) => ({ 'hold-a': packOf('a', NAME_A, lines), 'hold-b': packOf('b', NAME_B, [LINE_B, OTHER_LINE]) });
const twoPolicyChat = (options = {}) => createOfflineChat({ ownFacts: [], ownClauses: [], holdingIds: ['hold-a', 'hold-b'], linkedPacks: twoPacks(), ...options });

const slotsOf = sent => sent.flatMap((text) => {
  try { return parseRenderedReference(text.slice(text.indexOf('<reference trust="untrusted-data">'))).payload.facts ?? []; } catch { return []; }
});
const wordingCounts = (sent) => {
  const counts = { [NAME_A]: 0, [NAME_B]: 0 };
  for (const slot of slotsOf(sent)) {
    const match = /\[plan: ([^\]]+)\]/.exec(slot.label);
    if (match && match[1] in counts && /insurer/i.test(slot.label)) counts[match[1]] += 1;
  }
  return counts;
};
const lineWith = (text, needle) => text.split('\n').find(line => line.includes(needle)) ?? '';

test('M1: a fact read from policy A only is never borrowed for policy B; B is named as not read', async () => {
  const chat = twoPolicyChat({ factsByHolding: { 'hold-a': [{ factKey: 'waiting_ped', value: { days: 1095 } }], 'hold-b': [{ factKey: 'sum_insured', value: { amountMinor: 50_000_000 } }] } });
  const { answer, error } = await chat.ask(PED_QUESTION);
  assert.equal(error ?? null, null);
  const text = answer.answer;
  assert.ok(lineWith(text, NAME_A).includes('1095 days'), text);
  const lineB = lineWith(text, NAME_B);
  assert.ok(lineB.includes('not read'), text);
  assert.ok(!lineB.includes('1095'), text);
  assert.deepEqual([...new Set(answer.facts_used.map(fact => fact.holding_id))], ['hold-a']);
});

test('M2: both policies hold the fact: each policy prints its own value', async () => {
  const chat = twoPolicyChat({ factsByHolding: { 'hold-a': [{ factKey: 'waiting_ped', value: { days: 1095 } }], 'hold-b': [{ factKey: 'waiting_ped', value: { days: 730 } }] } });
  const { answer } = await chat.ask(PED_QUESTION);
  const text = answer.answer;
  assert.ok(lineWith(text, NAME_A).includes('1095 days'), text);
  assert.ok(lineWith(text, NAME_B).includes('730 days'), text);
  assert.deepEqual(answer.facts_used.map(fact => fact.holding_id).sort(), ['hold-a', 'hold-b']);
});

test('M3: a small line cap is shared, so the weaker pack still gets its line', async () => {
  const chat = twoPolicyChat({ mode: 'cite', taskAware: true, env: { CHAT_INSURER_LINES: '3' } });
  await chat.ask(CATARACT_QUESTION);
  const counts = wordingCounts(chat.sent);
  assert.ok(counts[NAME_B] >= 1, JSON.stringify(counts));
  assert.ok(counts[NAME_A] >= 1, JSON.stringify(counts));
});

test('M4: at the default budget no pack takes more than its share of ranked lines', async () => {
  const chat = twoPolicyChat({ mode: 'cite', taskAware: true, linkedPacks: twoPacks(linesA(40)) });
  await chat.ask(CATARACT_QUESTION);
  const counts = wordingCounts(chat.sent);
  // Default cap 24 over two holdings: 12 each. The floor lines (at most 3, the code-answer quotes) are never cut, so A may hold 12 + its floor lines.
  assert.ok(counts[NAME_A] <= 12 + 3, JSON.stringify(counts));
  assert.ok(counts[NAME_A] >= 1 && counts[NAME_B] >= 1, JSON.stringify(counts));
});

// M5: answer JSON and every prompt sent, for a single holding, hashed. Pinned on origin/main 8d19f4e7 before the #679 change.
const SINGLE_POLICY_DIGEST = '815e800f4a816e13be6705ad6078ff0fd437fab67463c9a4064cc1ae026c972b';
test('M5: a single-policy household gets output identical to base', async () => {
  const rows = [];
  for (const mode of ['off', 'cite']) {
    for (const holdingIds of [null, ['hold-quality']]) {
      for (const question of [PED_QUESTION, CATARACT_QUESTION, 'What is the room rent limit?', 'What is the sum insured?']) {
        const chat = createOfflineChat({ mode, taskAware: mode === 'cite', ...(holdingIds ? { holdingIds } : {}) });
        const { answer, error } = await chat.ask(question);
        rows.push({ mode, wide: Boolean(holdingIds), question, answer: answer ?? null, error: error?.code ?? error ?? null, sent: chat.sent });
      }
    }
  }
  // created_at and elapsed_ms are wall-clock values; everything else is pinned.
  const stable = JSON.stringify(rows, (key, value) => (key === 'created_at' || key === 'elapsed_ms' ? undefined : value));
  const digest = createHash('sha256').update(stable).digest('hex');
  assert.equal(digest, SINGLE_POLICY_DIGEST);
});
