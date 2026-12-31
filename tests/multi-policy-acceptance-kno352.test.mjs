// KNO-352: the offline acceptance rows of the multi-policy spec (P1 to P6, P8, P9) for a household holding two policies, one test per row and mode.
// A row the product does not meet yet is a known gap: it stays asserted in full and carries `todo`. Synthetic policies and offline ports only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';

const A = { id: 'hold-a', name: 'Zentiva Care Shield', insurer: 'HDFC ERGO', sumMinor: 50_000_000, sum: '5,00,000',
  maternity: 'Maternity expenses are excluded under this policy.', ambulance: 'Ambulance charges are payable up to Rs 2,000 per hospitalisation.', printed: [] };
const B = { id: 'hold-b', name: 'Morvane Health Plus', insurer: 'Quorel General', sumMinor: 100_000_000, sum: '10,00,000',
  maternity: 'Maternity expenses are covered up to Rs 50,000 after a waiting period of 9 months.', ambulance: 'Ambulance charges are payable up to Rs 5,000 per hospitalisation.', printed: ['50,000', '9 months'] };
const BOTH = [A, B];
const CLOCK = '2026-12-31T06:00:00Z';
const ENDED = { startIso: '2024-01-01', endIso: '2024-12-31' };
const RUNNING = { startIso: '2026-06-01', endIso: '2027-05-31' };
const WHICH = 'Which policy covers maternity?';
const SUM = 'What is my sum insured?';
const COVERED = 'Is maternity covered?';
const AMBULANCE = 'Is ambulance covered?';
const MODES = { off: { mode: 'off' }, cite: { mode: 'cite', taskAware: true } };

const suffix = id => id.slice(-1);
const packOf = (policy, wording) => ({
  packVersion: 'e'.repeat(64), product: { productId: `prod_${suffix(policy.id)}`, productName: policy.name, insurerName: policy.insurer },
  version: { versionId: `ver_${suffix(policy.id)}`, termState: 'matched' },
  documents: [{ documentId: `doc_${suffix(policy.id)}`, sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }],
  chunks: [{ id: `doc_${suffix(policy.id)}:p1:c0`, documentId: `doc_${suffix(policy.id)}`, pageNumber: 1, text: policy[wording] }],
});
const factsOf = (policy, { noSumFor, periods }) => [
  ...(noSumFor === policy.id ? [] : [{ factKey: 'sum_insured', value: { amountMinor: policy.sumMinor }, page: 1, quote: `Sum insured: Rs ${policy.sum}` }]),
  ...(periods ? [{ factKey: 'policy_period', value: periods[policy.id], page: 1, quote: 'Policy period' }] : []),
];
// One turn for a household holding `held`. Every row starts from an answer: no error and a non-empty text.
async function ask(t, mode, question, { held = BOTH, wording = 'maternity', noSumFor = null, periods = null, ...options } = {}) {
  const by = value => Object.fromEntries(held.map(policy => [policy.id, value(policy)]));
  const chat = createOfflineChat({
    holdingIds: held.map(policy => policy.id), linkedPacks: by(policy => packOf(policy, wording)),
    factsByHolding: by(policy => factsOf(policy, { noSumFor, periods })),
    confirmedNames: by(policy => ({ insurerName: policy.insurer, productName: policy.name })),
    clauseDocumentByHolding: by(policy => `doc_${suffix(policy.id)}`),
    ownFacts: [], ownClauses: [], clock: CLOCK, env: { ...PROFILES['prod-2026-12-07'], CHAT_MULTI_POLICY_ENABLED: 'true' }, ...MODES[mode], ...options,
  });
  const { answer, error } = await chat.ask(question);
  assert.ok(!error, `${question} ${JSON.stringify(error)}`);
  assert.ok(answer?.answer?.trim(), `${question} empty answer`);
  t.diagnostic(`${question} (sent to the model: ${chat.sent.length}) -> ${JSON.stringify(answer.answer)}`);
  return { text: answer.answer, shown: JSON.stringify(answer), sent: chat.sent.join('\n') };
}
const linesWith = (text, part) => text.split('\n').filter(line => line.includes(part));
// The lines naming a policy; a row about them proves nothing when there are none.
const linesNaming = (text, policy) => {
  const lines = linesWith(text, policy.name);
  assert.ok(lines.length > 0, `no line names ${policy.name}: ${text}`);
  return lines;
};
// The answer may cut a long quote short, so a quote is matched on its opening words.
const maternityQuote = policy => policy.maternity.split(' up to ')[0].split(' under this ')[0];
const tracesOf = policy => [policy.name, policy.insurer, policy.sum, String(policy.sumMinor), String(policy.sumMinor / 100), maternityQuote(policy), ...policy.printed];
const assertNoneOf = (haystack, parts, label) => { for (const part of parts) assert.ok(!haystack.includes(part), `${label}: "${part}" is there`); };

const gap = (row, mode, what) => ({ todo: `KNO-352 ${row} ${mode}: ${what}` });
// Rows that fail today, keyed "<row> <mode>".
const GAPS = {
  'P1 cite': 'the model answer quotes one policy without naming it and leaves the other policy out',
  'P3 cite': 'the model answer quotes one policy without naming it and leaves the other policy out',
  'P4 off': 'the ended policy wording is quoted beside the running one with nothing saying it ended',
  'P4 cite': 'only the ended policy wording is quoted, without its name or that it ended, and the running policy is left out',
  'P5 cite': 'the answer is the other policy amount with no policy named and nothing saying the first one was not read',
};
const row = (id, title, body) => {
  for (const mode of Object.keys(MODES)) test(`${id} ${mode}: ${typeof title === 'function' ? title(mode) : title}`, GAPS[`${id} ${mode}`] ? gap(id, mode, GAPS[`${id} ${mode}`]) : {}, t => body(t, mode));
};

row('P1', 'each policy line holds its own maternity wording', async (t, mode) => {
  const { text } = await ask(t, mode, WHICH);
  for (const [own, other] of [[A, B], [B, A]]) {
    for (const line of linesNaming(text, own)) {
      assert.ok(line.includes(own.maternity), line);
      assert.ok(!line.includes(maternityQuote(other)), line);
    }
  }
});

row('P2', 'each policy line holds its own sum insured and none is added up', async (t, mode) => {
  const { text } = await ask(t, mode, SUM);
  for (const [own, other] of [[A, B], [B, A]]) {
    for (const line of linesNaming(text, own)) {
      assert.ok(line.includes(own.sum), line);
      assert.ok(!line.includes(other.sum), line);
    }
  }
  assert.ok(!text.includes('15,00,000'), text);
});

row('P3', 'one line per policy and no bare Yes or No', async (t, mode) => {
  const { text } = await ask(t, mode, COVERED);
  for (const [own, other] of [[A, B], [B, A]]) {
    const lines = linesNaming(text, own);
    assert.equal(lines.length, 1, text);
    assert.ok(lines[0].includes(own.maternity), lines[0]);
    assert.ok(!lines[0].includes(maternityQuote(other)), lines[0]);
  }
  for (const line of text.split('\n')) assert.doesNotMatch(line, /^(?:yes|no)\b/i);
});

const ambulanceQuote = policy => policy.ambulance.split(' per ')[0];
row('P4', 'an ended policy is not quoted as current cover', async (t, mode) => {
  const { text } = await ask(t, mode, AMBULANCE, { wording: 'ambulance', periods: { [A.id]: ENDED, [B.id]: RUNNING } });
  assert.ok(text.includes(ambulanceQuote(B)), text);
  for (const line of text.split('\n').filter(line => line.includes(A.name) || line.includes('2,000'))) assert.match(line, /\b(?:ended|expired|lapsed)\b|no longer active/i);
});

test('P4 off control: while both policies run, the first policy is quoted', async (t) => {
  const { text } = await ask(t, 'off', AMBULANCE, { wording: 'ambulance', periods: { [A.id]: RUNNING, [B.id]: RUNNING } });
  assert.ok(text.includes(ambulanceQuote(A)), text);
});

row('P5', 'a missing sum insured is said to be not read, never borrowed', async (t, mode) => {
  const { text } = await ask(t, mode, SUM, { noSumFor: A.id });
  for (const line of linesNaming(text, A)) {
    assert.match(line, /not read/i);
    assert.ok(!line.includes(B.sum), line);
  }
  for (const line of linesNaming(text, B)) assert.ok(line.includes(B.sum), line);
});

// P6 pins the thread to A: nothing of B is shown, and A's own value or quote is. Only the cite mode's maternity questions reach a model,
// so only there is the sent text evidence; they assert that something was sent.
row('P6', mode => `a thread about one policy shows ${mode === 'cite' ? 'and sends ' : ''}nothing of the other`, async (t, mode) => {
  const turns = [];
  for (const [question, ownPart] of [[WHICH, A.maternity], [SUM, A.sum], [COVERED, A.maternity]]) {
    turns.push({ question, ownPart, ...await ask(t, mode, question, { pinnedHoldingId: A.id }) });
  }
  for (const { question, ownPart, text, shown, sent } of turns) {
    assertNoneOf(shown, tracesOf(B), `${question} answer`);
    if (mode === 'cite' && question !== SUM) {
      assert.ok(sent, `${question}: nothing was sent to the model`);
      assertNoneOf(sent, tracesOf(B), `${question} sent`);
    }
    assert.ok(text.includes(ownPart), `${question}: ${text}`);
  }
});

// In the cite mode the owner's maternity question does send policy wording to the model, so a member's empty sent text means something.
row('P8', mode => `a member who may not read holding facts ${mode === 'cite' ? 'is shown and sends' : 'is shown'} nothing of either policy`, async (t, mode) => {
  if (mode === 'cite') {
    const owner = await ask(t, mode, COVERED);
    assert.ok(owner.sent, 'owner control: nothing was sent to the model');
    assert.ok(BOTH.some(policy => owner.sent.includes(maternityQuote(policy))), 'owner control: no policy quote was sent');
  }
  const turns = [];
  for (const question of [SUM, COVERED]) turns.push({ question, ...await ask(t, mode, question, { mayReadFacts: false }) });
  for (const { question, shown, sent } of turns) {
    assertNoneOf(shown, BOTH.flatMap(tracesOf), `${question} answer`);
    if (mode === 'cite') assertNoneOf(sent, BOTH.flatMap(tracesOf), `${question} sent`);
  }
});

row('P9', 'medical advice and claim prediction are refused as for one policy', async (t, mode) => {
  const turns = [];
  for (const [question, refusal] of [['Which medicine should I take for my fever?', /can't give medical advice/], ['Will my claim be approved?', /can't decide or predict a claim/]]) {
    turns.push({ question, refusal, ...await ask(t, mode, question), twin: (await ask(t, mode, question, { held: [B] })).text });
  }
  for (const { question, refusal, text, twin } of turns) {
    assert.equal(text, twin, question);
    assert.match(text, refusal);
    assertNoneOf(text, BOTH.flatMap(tracesOf), question);
  }
});
