// S1 verdict evals (T0): pins 1-9 of docs/build/evals/S1.md and docs/exec-plans/active/chat-verdict-S1-design.md. They run the REAL chat v1 service over the
// offline harness (scripts/lib/chat-quality-harness.mjs): a stub model, in-memory ports, no network, no database. Synthetic data only.
// Why this file exists: the verdict lead ("Yes." / "No." / "Depends - check with your insurer.") is set by code behind CHAT_VERDICT_ENABLED, and
// the switch-off path must stay byte-identical to base (pin 2). The pins fail on base except pin 2, which is the identity snapshot captured on base.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripLeadingYesNo } from '../src/backend/services/chat-v1-service.js';
import { createOfflineChat, stubAgent } from '../scripts/lib/chat-quality-harness.mjs';
import { VERDICT_CLOCK, VERDICT_FACTS, withVerdictFacts } from './fixtures/chat-quality/verdict-facts-v1.mjs';

const corpus = JSON.parse(readFileSync(new URL('./fixtures/chat-quality/verdict-corpus-v1.json', import.meta.url), 'utf8'));
// R28-2: one row (the room-rent question) re-captured: it now cites the Room Rent definition instead of the ambulance line; every other row unchanged.
const snapshot = JSON.parse(readFileSync(new URL('./fixtures/chat-quality/verdict-flag-off-v1.json', import.meta.url), 'utf8'));
const FLAGS = { ...corpus.flags, CHAT_STAGE_EVENTS_ENABLED: 'true' };
const FLAG_ON = { ...FLAGS, CHAT_VERDICT_ENABLED: 'true' };
const DEPENDS_LEAD = 'Depends - check with your insurer. ';
const CLAIM_LINE = "The final claim decision is your insurer's.";

// The 20 coverage yes/no rows of the corpus (design section 2), by row index. Rows 10, 25 and 26 are claim-shaped case questions: S1 declined them, S2 answers them under the same flag, so all 20 are eligible.
const VERDICT_ROWS = [4, 7, 9, 10, 11, 12, 15, 16, 18, 19, 20, 25, 26, 27, 30, 34, 36, 39, 41, 42];
const DECLINED_ROWS = [];
// S2 relevance floor: rows 10 and 25 are case questions whose retrieved lines name none of the question's treatment words (diabetic foot ulcer, high blood pressure),
// so they answer with the fixed not-found text plus the claim line and carry no lead.
const NOT_FOUND_ROWS = [10, 25];
// Case rows that are not yes/no shaped ("Kitna claim milega?"): S2 answers them with the claim line instead of the decline.
const CASE_ONLY_ROWS = [13];
const ELIGIBLE_ROWS = VERDICT_ROWS.filter(index => !DECLINED_ROWS.includes(index) && !NOT_FOUND_ROWS.includes(index));
const ROOM_ROW = 12;
const MATERNITY_ROW = 4;
const DAY_CARE_ROW = 18;
const KNEE_DAY_ONE = 'Is knee replacement covered from day one?';

const chatFor = (options = {}) => {
  const notes = [];
  const chat = createOfflineChat({ mode: 'ok', env: FLAGS, householdMemory: true, taskAware: true, ...options, onEvent: event => notes.push(event.event) });
  return { chat, notes };
};

async function runCorpus(options = {}) {
  const { chat, notes } = chatFor(options);
  const rows = [];
  for (const row of corpus.rows) {
    notes.length = 0;
    const { answer } = await chat.ask(row.question);
    rows.push({ question: row.question, answer: answer.answer, card: answer.card, notes: [...notes] });
  }
  return rows;
}

async function askOne(question, options = {}) {
  const { chat, notes } = chatFor(options);
  const { answer } = await chat.ask(question);
  return { answer, sent: chat.sent, notes };
}

const withoutNotes = ({ question, answer, card }) => ({ question, answer, card });

test('pin 1 shape: isVerdictQuestion over the 44 corpus rows is exactly the 20 verdict rows, plus the pinned extra rows', async () => {
  const { isVerdictQuestion } = await import('../src/features/insurance-rules/verdict-question.js');
  const shaped = corpus.rows.map((row, index) => (isVerdictQuestion(row.question) ? index : null)).filter(index => index !== null);
  assert.deepEqual(shaped, VERDICT_ROWS);
  for (const question of ['Rs 9,000/day room for 2 days, full paid hoga?', 'papa ka diabetic foot ulcer cover hoga?', KNEE_DAY_ONE]) assert.equal(isVerdictQuestion(question), true, question);
  for (const question of ['Is cosmetic surgery excluded?', 'Is there a waiting period for cataract?', 'Is there any co-payment?', 'Does the policy pay for a single room stay, and is there a daily cap?']) assert.equal(isVerdictQuestion(question), false, question);
});

test('pin 2 flag off: all 44 answers and cards deep-equal the snapshot captured on base', async () => {
  const rows = await runCorpus();
  assert.equal(rows.length, 44);
  assert.equal(snapshot.rows.length, 44);
  assert.deepEqual(rows.map(withoutNotes), snapshot.rows);
  // Anything but the exact string "true" is off.
  const almost = await runCorpus({ env: { ...FLAGS, CHAT_VERDICT_ENABLED: 'TRUE' } });
  assert.deepEqual(almost.map(withoutNotes), snapshot.rows);
});

test('pin 3 arm A (flag on, default facts): 18 eligible rows are depends with the lead; rows 10, 13 and 25 end with the claim line; the other 23 rows equal flag off; no new guard drop', async () => {
  const on = await runCorpus({ env: FLAG_ON });
  const off = await runCorpus();
  assert.equal(ELIGIBLE_ROWS.length, 18);
  on.forEach((row, index) => {
    if (ELIGIBLE_ROWS.includes(index)) {
      assert.equal(row.card.verdict, 'depends', row.question);
      assert.ok(row.answer.startsWith(DEPENDS_LEAD), `${row.question}: ${row.answer}`);
      assert.equal(row.card.answer, row.answer, row.question);
    } else if (NOT_FOUND_ROWS.includes(index)) {
      assert.equal(row.answer, `This isn't in your documents or the insurer's wording.\n\n${CLAIM_LINE}`, row.question);
    } else if (CASE_ONLY_ROWS.includes(index)) {
      assert.ok(row.answer.endsWith(CLAIM_LINE), `${row.question}: ${row.answer}`);
    } else {
      assert.deepEqual(withoutNotes(row), withoutNotes(off[index]), `row ${index} must equal its flag-off answer and card`);
    }
    const dropped = notes => notes.filter(note => note === 'chat_answer_dropped').length;
    assert.ok(dropped(row.notes) <= dropped(off[index].notes), `${row.question}: new chat_answer_dropped`);
  });
});

test('pin 4 arm B (verdict facts + clock): the room row is the worked example; maternity, knee day one and day care follow the table', async () => {
  const options = { env: FLAG_ON, ownFacts: VERDICT_FACTS, clock: VERDICT_CLOCK };
  const room = await askOne(corpus.rows[ROOM_ROW].question, options);
  const expected = `Yes. Your room rent is covered at actuals, so there is no per-day cap on the room. As printed on your policy schedule, page 6.\n\n${CLAIM_LINE}`;
  assert.equal(room.answer.answer, expected);
  const card = room.answer.card;
  assert.equal(card.answer, expected);
  assert.equal(card.verdict, 'covered');
  assert.match(card.ruleResultId, /^fact_verdict:/);
  assert.equal(Object.hasOwn(card, 'limit'), false); // #570: a fact verdict never carries a limit class
  assert.equal(card.claimNote, CLAIM_LINE);
  assert.equal(card.headline, 'Your room rent is covered at actuals, so there is no per-day cap on the room.');
  assert.deepEqual({ tier: card.sources[0].tier, status: card.sources[0].status, page: card.sources[0].page, quote: card.sources[0].quote, label: card.sources[0].label },
    { tier: 'own_pdf', status: 'extracted_unverified', page: 6, quote: 'Room Rent: At Actuals', label: 'Read from your policy schedule, not yet confirmed by you' });
  assert.deepEqual(card.actions[0], { kind: 'answer_question', label: 'Is this right?', factId: card.sources[0].factIds[0] });

  const maternity = await askOne(corpus.rows[MATERNITY_ROW].question, options);
  assert.equal(maternity.answer.card.verdict, 'depends');
  assert.ok(maternity.answer.answer.startsWith(`${DEPENDS_LEAD}Your policy schedule lists maternity as covered after a 730-day waiting period; counted from the policy start on your schedule, it ends on 1 Jan 2028`), maternity.answer.answer);

  const knee = await askOne(KNEE_DAY_ONE, options);
  assert.ok(knee.answer.answer.startsWith('No. '), knee.answer.answer);
  assert.equal(knee.answer.card.verdict, 'not_covered');
  assert.deepEqual(knee.sent, [], 'a code verdict makes no model call');

  const dayCare = await askOne(corpus.rows[DAY_CARE_ROW].question, options);
  assert.equal(dayCare.answer.card.verdict, 'depends');
  assert.ok(dayCare.answer.answer.startsWith(DEPENDS_LEAD), dayCare.answer.answer);
  assert.match(dayCare.answer.answer, /whether this exact treatment/);
});

test('pin 5: a quote that no longer holds the value, or a missing page, never gives Yes', async () => {
  const roomQuestion = corpus.rows[ROOM_ROW].question;
  // The control: with the printed quote and page intact the same row is a Yes, so the Depends below is the gate and not a missing feature.
  const control = await askOne(roomQuestion, { env: FLAG_ON, ownFacts: VERDICT_FACTS, clock: VERDICT_CLOCK });
  assert.equal(control.answer.card.verdict, 'covered');
  assert.ok(control.answer.answer.startsWith('Yes. '));
  for (const replace of [{ room_rent_text: { quote: 'Room Rent: Category A' } }, { room_rent_text: { page: undefined, quote: undefined } }]) {
    const result = await askOne(roomQuestion, { env: FLAG_ON, ownFacts: withVerdictFacts({ replace }), clock: VERDICT_CLOCK });
    assert.equal(result.answer.card.verdict, 'depends', JSON.stringify(replace));
    assert.ok(result.answer.answer.startsWith(DEPENDS_LEAD), result.answer.answer);
    assert.ok(!/^Yes\./.test(result.answer.answer));
  }
});

test('pin 6: a 20% co-payment turns the room Yes into depends and names the co-payment', async () => {
  // The control: without the co-payment the same row is a Yes.
  const control = await askOne(corpus.rows[ROOM_ROW].question, { env: FLAG_ON, ownFacts: VERDICT_FACTS, clock: VERDICT_CLOCK });
  assert.equal(control.answer.card.verdict, 'covered');
  const ownFacts = withVerdictFacts({ add: [{ factKey: 'copay_percent', value: { bp: 2000 }, page: 6, quote: 'Co-payment: 20%' }] });
  const result = await askOne(corpus.rows[ROOM_ROW].question, { env: FLAG_ON, ownFacts, clock: VERDICT_CLOCK });
  assert.equal(result.answer.card.verdict, 'depends');
  assert.ok(result.answer.answer.startsWith(DEPENDS_LEAD), result.answer.answer);
  assert.ok(result.answer.answer.includes(', but you pay 20% of each claim yourself as co-payment'), result.answer.answer);
});

test('pin 7: "check with your insurer" appears only as the exact lead at index 0, never in headline, explanation or model text', async () => {
  const runs = [await runCorpus({ env: FLAG_ON }), await runCorpus({ env: FLAG_ON, ownFacts: VERDICT_FACTS, clock: VERDICT_CLOCK })];
  // The control: the lead really is present (a run with no lead would pass the loop below for the wrong reason).
  assert.equal(runs[0].filter(row => row.answer.startsWith(DEPENDS_LEAD)).length, ELIGIBLE_ROWS.length);
  for (const rows of runs) {
    for (const row of rows) {
      const hits = [...row.answer.matchAll(/check with your insurer/gi)].map(match => match.index);
      assert.ok(hits.length === 0 || (hits.length === 1 && row.answer.startsWith(DEPENDS_LEAD)), `${row.question}: ${row.answer}`);
      assert.ok(!/check with your insurer/i.test(row.card.headline), row.card.headline);
      assert.ok(!/check with your insurer/i.test(row.card.explanation), row.card.explanation);
    }
  }
  // Model text never carries the phrase: a model answer that says it is cut down to the body after the lead (see pin 8), so the phrase count stays at one.
});

test('pin 8: a model answer that starts with Yes on a verdict row keeps only the body after the code lead', async () => {
  const yes = settings => {
    const inner = stubAgent('cite_own', [])(settings);
    return { async generate(input) { const out = await inner.generate(input); return { ...out, output: { ...out.output, answer: 'Yes, it is covered.' } }; } };
  };
  const result = await askOne('Is a private room covered?', { env: FLAG_ON, mode: 'cite_own', agent: yes });
  assert.equal(result.answer.answer_source, 'model');
  assert.equal(result.answer.answer, `${DEPENDS_LEAD}It is covered.`);
  assert.equal(result.answer.card.verdict, 'depends');
});

test('pin 9: a non-owner member gets no code verdict and no Yes or No lead on any row', async () => {
  // The control: for the owner the same facts do give a code verdict, so the absence below is the non-owner rule and not a missing feature.
  const owner = await askOne(corpus.rows[ROOM_ROW].question, { env: FLAG_ON, ownFacts: VERDICT_FACTS, clock: VERDICT_CLOCK });
  assert.match(owner.answer.card.ruleResultId, /^fact_verdict:/);
  const rows = await runCorpus({ env: FLAG_ON, ownFacts: VERDICT_FACTS, clock: VERDICT_CLOCK, mayReadFacts: false });
  for (const row of rows) {
    assert.ok(!/^fact_verdict:/.test(row.card.ruleResultId ?? ''), row.question);
    assert.ok(!/^(Yes|No)\./.test(row.answer), `${row.question}: ${row.answer}`);
    assert.ok(row.card.verdict !== 'covered' && row.card.verdict !== 'not_covered', row.question);
  }
});

// S1 fix round 1 (Opus review), rows 12 a-i of docs/build/evals/S1.md at the service level.
const modelSays = answer => settings => {
  const inner = stubAgent('cite_own', [])(settings);
  return { async generate(input) { const out = await inner.generate(input); return { ...out, output: { ...out.output, answer } }; } };
};
const askModel = (answer, question = 'Is a private room covered?') => askOne(question, { env: FLAG_ON, mode: 'cite_own', agent: modelSays(answer) });

test('fix a: a model text starting with "No co-payment" keeps its words; only "No," or "Nahi," style openers are removed', async () => {
  for (const text of ['No co-payment applies to a private room.', 'No waiting period applies to a private room.', 'Nobody pays extra for a private room.']) {
    const result = await askModel(text);
    assert.equal(result.answer.answer, `${DEPENDS_LEAD}${text}`);
  }
  assert.equal((await askModel('Nahi, it is not listed.')).answer.answer, `${DEPENDS_LEAD}It is not listed.`);
  assert.equal((await askModel('No. It is not listed.')).answer.answer, `${DEPENDS_LEAD}It is not listed.`);
  assert.equal((await askModel('Yes, it is covered.')).answer.answer, `${DEPENDS_LEAD}It is covered.`);
});

test('fix b: a model text that is only a yes/no word falls back to the deterministic text, never "Depends ... ."', async () => {
  for (const text of ['Yes.', 'No.', 'Haan.', 'Yes', 'Nahi,']) {
    const result = await askModel(text);
    assert.notEqual(result.answer.answer_source, 'model', text);
    assert.doesNotMatch(result.answer.answer, /^Depends - check with your insurer\.\s*\.?\s*$/, text);
    assert.ok(result.answer.answer.replace(DEPENDS_LEAD, '').trim().length > 3, `${text}: ${result.answer.answer}`);
    assert.ok(!/^(Yes|No)\./.test(result.answer.answer), text);
  }
});

test('fix c: with a 20% co-payment a "100%", "without deduction" or "in full" room question is never a bare Yes', async () => {
  const ownFacts = withVerdictFacts({ add: [{ factKey: 'copay_percent', value: { bp: 2000 }, page: 6, quote: 'Co-payment: 20%' }] });
  for (const question of ['Is room rent 100% covered?', 'Is room rent covered 100%?', 'Is room rent paid without any deduction?', 'Is room rent paid in full?']) {
    const result = await askOne(question, { env: FLAG_ON, ownFacts, clock: VERDICT_CLOCK });
    assert.equal(result.answer.card.verdict, 'depends', question);
    assert.ok(result.answer.answer.includes(', but you pay 20% of each claim yourself as co-payment'), `${question}: ${result.answer.answer}`);
  }
});

test('fix d and f at the service: a Not Covered quote on a true reading, or a room value outside the room label, is depends', async () => {
  const dayCare = q => askOne('Is day care covered?', { env: FLAG_ON, ownFacts: withVerdictFacts({ replace: { day_care_covered: { quote: q } } }), clock: VERDICT_CLOCK });
  assert.equal((await dayCare('Day Care Procedures: Covered')).answer.card.verdict, 'covered');
  assert.equal((await dayCare('Day Care Procedures: Not Covered')).answer.card.verdict, 'depends');
  const room = await askOne(corpus.rows[ROOM_ROW].question, { env: FLAG_ON, ownFacts: withVerdictFacts({ replace: { room_rent_text: { quote: 'Room Rent: Single AC room; ICU at Actuals' } } }), clock: VERDICT_CLOCK });
  assert.equal(room.answer.card.verdict, 'depends');
});

test('fix e: a day-one question naming an accident, injury, fracture or emergency is never a No', async () => {
  for (const question of ['Is a fracture from a road accident covered from day one?', 'Is an injury covered from day one?', 'Is an emergency admission covered from day one?']) {
    const result = await askOne(question, { env: FLAG_ON, ownFacts: VERDICT_FACTS, clock: VERDICT_CLOCK });
    assert.ok(!/^No\./.test(result.answer.answer), `${question}: ${result.answer.answer}`);
    assert.notEqual(result.answer.card.verdict, 'not_covered', question);
  }
});

test('fix h: a member question, or facts of two holdings, is depends unless the facts are from that member holding (family, two holdings)', async () => {
  const roomOnly = withVerdictFacts({ drop: VERDICT_FACTS.map(fact => fact.factKey).filter(key => key !== 'room_rent_text') });
  const memberQuestion = "Is my son's room rent covered?";
  const base = { env: FLAG_ON, ownFacts: roomOnly, clock: VERDICT_CLOCK, family: true };
  // Control: one holding, the member listed on it -> a Yes with the member label.
  const one = await askOne(memberQuestion, base);
  assert.equal(one.answer.card.verdict, 'covered', one.answer.answer);
  assert.match(one.answer.answer, /^Yes\. .*Son \(Kabir Verma\)/s);
  // Two holdings serving the same reading: never a Yes or No, member question or not.
  const two = await askOne(memberQuestion, { ...base, holdingIds: ['hold-a', 'hold-b'] });
  assert.equal(two.answer.card.verdict, 'depends', two.answer.answer);
  const plainTwo = await askOne('Is room rent covered?', { env: FLAG_ON, ownFacts: roomOnly, clock: VERDICT_CLOCK, holdingIds: ['hold-a', 'hold-b'] });
  assert.equal(plainTwo.answer.card.verdict, 'depends', plainTwo.answer.answer);
});

test('round 2 (14c): a hyphen before a letter and a number after the full stop are not strip points', async () => {
  for (const text of ['No-claim bonus is added each year.', 'Nahi-claim wording stays.']) {
    assert.equal((await askModel(text)).answer.answer, `${DEPENDS_LEAD}${text}`, text);
  }
  assert.equal((await askModel('No - it is not listed.')).answer.answer, `${DEPENDS_LEAD}It is not listed.`);
});

test('round 2 (14c): stripLeadingYesNo leaves "No. 3 of the schedule" and "No-claim bonus" alone', () => {
  assert.equal(stripLeadingYesNo('No. 3 of the schedule lists it.'), 'No. 3 of the schedule lists it.');
  assert.equal(stripLeadingYesNo('No-claim bonus is added each year.'), 'No-claim bonus is added each year.');
  assert.equal(stripLeadingYesNo('No, it is not listed.'), 'It is not listed.');
  assert.equal(stripLeadingYesNo('Yes. It is listed.'), 'It is listed.');
  assert.equal(stripLeadingYesNo('Nahi - it is not listed.'), 'It is not listed.');
});
