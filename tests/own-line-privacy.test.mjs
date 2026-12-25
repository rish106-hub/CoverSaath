// #844: a line of the person's own document can change a code Yes to Depends. The reply names its page only: no word of the line reaches the answer, its sources, a log event or a model prompt.
// Synthetic data only: every name, number and address below is made up. Runs the real chat service offline (no database, no paid model, no network).
import assert from 'node:assert/strict';
import test from 'node:test';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';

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
  ['Mobile 98765 43210', '43210'], ['call +91-9876543210', '9876543210'], ['write to asha.v@example.com', 'example.com'], ['DOB 12/03/1985', '1985'], ['sugar problem since childhood', 'sugar'], ['wife of rohan', 'rohan'], ['a.k. nair', 'a.k.'], ['May Rider', 'may rider'], ['born 12.03.1985', '1985'], ['Age: 41', 'age: 41'],
];
export const CASES = BENEFITS.flatMap(([printed, ask, ...lines]) => PERSONAL.flatMap(([detail, secret]) => lines.map(line => ({ printed, ask, line: line.replace('{}', detail), secret }))));
const MEMBERS = [{ id: 'mem-1', relationship: 'self', display_name: 'Asha Verma' }, { id: 'mem-2', relationship: 'spouse', display_name: 'Ravi Verma' }];

async function run({ printed, ask, line }, { mode = 'off' } = {}) {
  const logged = []; const sent = [];
  const chat = createOfflineChat({ mode, sent, env: PROFILES['prod-2026-12-07'], ownFacts: [printed], pack: null, linked: false, clock: '2026-12-20T10:00:00.000Z',
    ownClauses: [{ clauseId: 'own-0', page: 9, kind: 'clause', text: line }], household: { members: MEMBERS }, onEvent: event => logged.push(event) });
  const { answer, events, error } = await chat.ask(ask);
  assert.equal(error, null);
  const low = value => JSON.stringify(value).toLowerCase();
  return { verdict: answer.card.verdict, text: answer.answer, reply: low(events), logs: low(logged), calls: sent.length };
}

test(`${CASES.length} own lines with a personal detail: nothing personal in the reply, its sources or a log event`, async () => {
  const shown = [];
  for (const item of CASES) {
    const got = await run(item);
    if (got.reply.includes(item.secret) || got.logs.includes(item.secret)) shown.push(`${item.ask} | ${item.line}`);
  }
  assert.deepEqual(shown, []);
});

test('the page of the line is named, and not one of its words', async () => {
  const got = await run({ printed: BENEFITS[0][0], ask: BENEFITS[0][1], line: 'Sunita Kulkarni, maternity is not covered.' });
  assert.equal(got.verdict, 'depends');
  assert.match(got.text, /your own document has a line on page 9 that may say something else/);
  assert.doesNotMatch(got.reply, /not covered|kulkarni/);
});

test('a personal detail beside the schedule value stays out of the answer text', async () => {
  const printed = { factKey: 'room_rent_text', value: { text: 'At actuals' }, page: 2, quote: 'Asha Verma, sugar patient, Room rent: At actuals' };
  const got = await run({ printed, ask: 'Is Rs 9,000 per day room rent covered?', line: 'Room rent limit: Rs 5,000 per day' });
  assert.equal(got.verdict, 'depends');
  assert.doesNotMatch(got.text, /verma|sugar/i);
});

test('the line enters no model prompt, in its own turn or in the next one', async () => {
  let travelled = 0;
  for (const item of CASES.filter((_, index) => index % 12 === 0)) {
    const first = await run(item, { mode: 'cite' });
    assert.equal(first.calls, 0, 'a turn that code answers calls no model');
    // The next question runs on the default documents, so the line can reach the prompt only through the stored answer.
    const sent = [];
    const chat = createOfflineChat({ mode: 'cite', sent, env: PROFILES['prod-2026-12-07'],
      history: [{ role: 'user', text: item.ask }, { role: 'assistant', text: first.text, answerSource: 'deterministic' }] });
    await chat.ask('What does it say about organ donor expenses?');
    const prompts = JSON.stringify(sent).toLowerCase();
    if (prompts.includes('that may say something else')) travelled += 1;
    assert.equal(prompts.includes(item.secret), false, item.line);
  }
  assert.ok(travelled > 0, 'the stored answer did not reach the next prompt, so this test proves nothing');
});
