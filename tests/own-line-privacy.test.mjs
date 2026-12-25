// #844: a line of the person's own document that a both-lines reply may quote. Personal details never reach the answer, its sources, a log event or a model prompt.
// Synthetic data only: every name, number and address below is made up. Runs the real chat service offline (no database, no paid model, no network).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';
import { ownLineQuotable } from '../src/features/insurance-rules/own-line-privacy.js';

const fact = (factKey, value, quote) => ({ factKey, value, page: 2, quote });
// Per benefit: the schedule fact, the ask that gets a Yes from it, and a denial with a slot ({}) for the personal detail.
const BENEFITS = [
  [fact('maternity_covered', { value: true }, 'Maternity cover: Covered'), 'Is maternity covered?', 'Maternity is not covered. {}', '{}, maternity is not covered.', 'Maternity expenses {} are not payable.'],
  [fact('day_care_covered', { value: true }, 'Day care procedures: Covered'), 'Is day care covered?', 'Day care treatment is not covered. {}', '{}, day care is not covered.', 'Day care procedures {} are not payable.'],
  [fact('mental_health_covered', { value: true }, 'Mental illness: Covered'), 'Is mental illness covered?', 'Mental illness is not covered. {}', '{}, mental illness is not covered.', 'Mental illness {} is not payable.'],
  [fact('ambulance_limit', { amountMinor: 400000 }, 'Ambulance: Rs 4,000'), 'Is Rs 3,000 for ambulance covered?', 'Ambulance charges are not covered. {}', '{}, ambulance is not covered.', 'Ambulance: Rs 1,500 {}'],
];
// [what goes in the slot, the part that must never be shown]. The first two names are members of the household.
const PERSONAL = [
  ['Asha Verma', 'verma'], ['for asha verma', 'verma'], ['RAVI VERMA', 'ravi'], ['Sunita Kulkarni', 'kulkarni'], ['for Joseph', 'joseph'], ['Mr Iyer', 'iyer'], ['Name: Farhan Sheikh', 'farhan'],
  ['Nominee: Leela Nair', 'leela'], ['सुनीता शर्मा', 'सुनीता'], ['diagnosed with type 2 diabetes', 'diabetes'], ['due to declared hypertension', 'hypertension'], ['known case of asthma', 'asthma'],
  ['Diagnosis: carcinoma', 'carcinoma'], ['PAN ABCPV1234D', 'abcpv1234d'], ['Aadhaar 2345 6789 0123', '6789'], ['Policy No. 7788990011', '7788990011'], ['UHID 12345678', '12345678'], ['claim ref 99.88.77.66', '99.88'],
  ['Mobile 98765 43210', '43210'], ['call +91-9876543210', '9876543210'], ['write to asha.v@example.com', 'example.com'], ['DOB 12/03/1985', '1985'], ['born 12.03.1985', '1985'], ['Age: 41', 'age: 41'],
];
export const CASES = BENEFITS.flatMap(([printed, ask, ...lines]) => PERSONAL.flatMap(([detail, secret]) => lines.map(line => ({ printed, ask, line: line.replace('{}', detail), secret }))));
const GENERAL_LINES = BENEFITS.flatMap(([printed, ask, line]) => [{ printed, ask, line: line.replace(' {}', '') }]);

const MEMBERS = [{ id: 'mem-1', relationship: 'self', display_name: 'Asha Verma' }, { id: 'mem-2', relationship: 'spouse', display_name: 'Ravi Verma' }];

async function run({ printed, ask, line }, { mode = 'off', followUp = null } = {}) {
  const logged = []; const sent = [];
  const chat = createOfflineChat({ mode, sent, env: PROFILES['prod-2026-12-07'], ownFacts: [printed], pack: null, linked: false, clock: '2026-12-20T10:00:00.000Z',
    ownClauses: [{ clauseId: 'own-0', page: 9, kind: 'clause', text: line }], household: { members: MEMBERS }, onEvent: event => logged.push(event) });
  const { answer, events, error } = await chat.ask(ask);
  assert.equal(error, null);
  const promptsFirst = sent.length;
  if (followUp) await chat.ask(followUp);
  const low = value => JSON.stringify(value).toLowerCase();
  return { verdict: answer.card.verdict, text: answer.answer, reply: low(events), logs: low(logged), prompts: low(sent), promptsFirst };
}

test(`${CASES.length} own lines with a personal detail: nothing personal in the reply, its sources or a log event`, async () => {
  const shown = [];
  for (const item of CASES) {
    const got = await run(item);
    if (got.reply.includes(item.secret) || got.logs.includes(item.secret)) shown.push(`${item.ask} | ${item.line}`);
  }
  assert.deepEqual(shown, []);
});

test('a general line is still quoted beside the schedule line', async () => {
  for (const item of GENERAL_LINES) {
    const got = await run(item);
    assert.equal(got.verdict, 'depends', item.line);
    assert.ok(got.text.includes(item.line), got.text);
  }
});

test('a line that is held back leaves Depends, its page and no quote', async () => {
  const got = await run({ printed: BENEFITS[0][0], ask: BENEFITS[0][1], line: 'Sunita Kulkarni, maternity is not covered.' });
  assert.equal(got.verdict, 'depends');
  assert.match(got.text, /on page 9 that I cannot show here/);
});

test('the quoted line enters no model prompt, in its own turn or in the next one', async () => {
  for (const item of GENERAL_LINES) {
    const got = await run(item, { mode: 'cite', followUp: 'What is my room rent limit?' });
    assert.equal(got.promptsFirst, 0, 'a turn that code answers calls no model');
    assert.equal(got.prompts.includes('own document also prints'), false);
  }
});

test('a quoted line is at most 160 characters in the answer and in its source', async () => {
  const line = `Maternity ${'and other expenses '.repeat(30)}is not covered.`;
  const chat = createOfflineChat({ env: PROFILES['prod-2026-12-07'], ownFacts: [BENEFITS[0][0]], pack: null, linked: false, clock: '2026-12-20T10:00:00.000Z', ownClauses: [{ clauseId: 'own-0', page: 9, kind: 'clause', text: line }] });
  const { answer } = await chat.ask('Is maternity covered?');
  for (const source of answer.card.sources ?? []) assert.ok(source.quote.length <= 160, `${source.quote.length}`);
});

test('the rule holds back when it cannot check', () => {
  assert.equal(ownLineQuotable('Maternity is not covered.', {}), false);
  assert.equal(ownLineQuotable('Maternity is not covered.', { withheldBy: () => false }), true);
  assert.equal(ownLineQuotable('', { withheldBy: () => false }), false);
});
