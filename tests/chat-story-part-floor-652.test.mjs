// RW2-T1: per-part story floor (flag CHAT_STORY_PART_FLOOR_ENABLED). A story-shaped question ("My parents are planning ahead... Is there a limit on room rent?")
// has a focus of several parts; one part may admit an insurer floor line only when it shares a non-weak term with the ask sentence, so a story's other topics
// (pregnancy, cataract, sum insured) never put an insurer line the person did not ask about on screen. Service path over the offline harness with a stub
// insurer pack and a stub model whose answer breaks the output schema (the gateway reports a failure, so the insurer lines answer in code, as when a model gives no citation). No network, no database. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as clause from '../src/features/insurance-rules/clause-answer.js';
import { storyFocus, PED_PART } from '../src/features/insurance-rules/story-focus.js';
import { lastAsk } from '../src/features/insurance-rules/verdict-question.js';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { VERSION_ID } from './fixtures/chat-quality/optima-like-pack.mjs';

const { clearsFocusFloor, askTermsOf, clearsRelevanceFloor } = clause;
const ROOM_LINES = [
  'The Company pays room rent up to one percent of the sum insured for each day of the stay in a standard room.',
  'Room rent per day is limited to the eligible room category printed in the policy schedule.',
];
const COPAY_LINE = 'A co-payment of twenty percent applies to every claim made by an insured person aged above sixty years.';
const NARRATIVE = {
  maternity: 'Maternity expenses including normal delivery are excluded during the first twenty four months of the policy.',
  emergency: 'Emergency Care means treatment required urgently after an accident or a sudden illness of the insured person.',
  sumInsured: 'Sum Insured means the amount stated in the schedule as the limit of liability of the Company for the policy year.',
  // No word "surgery": with it the line already clears the whole focus "cataract surgery; knee replacement" on base, which is not what this row probes.
  cataract: 'Cataract is a day care procedure covered after twenty four months of continuous cover.',
};
const ASK = {
  thyroid: 'Thyroid disorder treatment is covered after a waiting period of twenty four months of continuous cover.',
  hernia: 'Hernia surgery is covered after a waiting period of twenty four months of continuous cover.',
  kneeWait: 'Knee replacement is covered after a waiting period of thirty six months of continuous cover.',
};
const PAGE_TEXT = [...ROOM_LINES, COPAY_LINE, ...Object.values(NARRATIVE), ...Object.values(ASK)];

// One page per line: a line is its own sentence window and never merges with another topic.
function stubPack() {
  const pages = PAGE_TEXT.map((text, index) => ({ pageNumber: index + 2, text }));
  return {
    packVersion: 'f'.repeat(64), product: { productId: 'prod_part_floor' }, version: { versionId: VERSION_ID },
    documents: [{ documentId: `doc_${VERSION_ID}`, sha256: 'd'.repeat(64), pages: pages.map(page => ({ pageNumber: page.pageNumber, pageSha256: 'a'.repeat(64) })) }],
    chunks: pages.map((page, index) => ({ id: `doc_${VERSION_ID}:p${page.pageNumber}:c${index}`, documentId: `doc_${VERSION_ID}`, pageNumber: page.pageNumber, text: page.text })),
  };
}

const BASE_ENV = { MEMORY_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', CHAT_CASE_RETRIEVAL_ENABLED: 'true', CHAT_STAGE_EVENTS_ENABLED: 'true' };
async function ask(question, partFloor) {
  const env = { ...BASE_ENV, ...(partFloor === undefined ? {} : { CHAT_STORY_PART_FLOOR_ENABLED: partFloor }) };
  const chat = createOfflineChat({ mode: 'schema', env, householdMemory: true, taskAware: true, pack: stubPack(), ownClauses: [], ownFacts: [] });
  const { answer } = await chat.ask(question);
  return answer;
}
const shows = (answer, line) => String(answer.answer).includes(line.replace(/\s+/g, ' ').slice(0, 60));

const ROOM_STORY = 'My parents are planning ahead for any hospital stay and I manage the family policy papers. Is there a limit on room rent, and how much per day?';
const COPAY_STORY = 'We just moved cities and my wife handles hospital paperwork. Does a co-payment apply to our claims?';
// Narrative-topic line and ask-topic line per extra row (addendum T1 extra rows).
const NARRATIVE_ROWS = [
  ['My wife is pregnant. Is her thyroid treatment covered?', NARRATIVE.maternity, ASK.thyroid],
  ['My doctor said it is not an emergency. Is planned hernia surgery covered?', NARRATIVE.emergency, ASK.hernia],
  ['My father is 65 years old and has a 10 lakh sum insured. Is there a co-payment?', NARRATIVE.sumInsured, COPAY_LINE],
  ['My mother had cataract surgery last year. Is there a waiting period for knee replacement?', NARRATIVE.cataract, ASK.kneeWait],
];

test('fires: the room-rent story shows an insurer room line with the flag on, the base reply with it off', async () => {
  const on = await ask(ROOM_STORY, 'true');
  assert.ok(ROOM_LINES.some(line => shows(on, line)), on.answer);
  const off = await ask(ROOM_STORY, undefined);
  assert.equal(ROOM_LINES.some(line => shows(off, line)), false, off.answer);
  assert.equal((await ask(ROOM_STORY, 'false')).answer, off.answer);
  assert.equal((await ask(ROOM_STORY, 'TRUE')).answer, off.answer);
});

test('fires: the co-payment story shows the co-payment line with the flag on only', async () => {
  const on = await ask(COPAY_STORY, 'true');
  assert.ok(shows(on, COPAY_LINE), on.answer);
  const off = await ask(COPAY_STORY, undefined);
  assert.equal(shows(off, COPAY_LINE), false, off.answer);
});

test('stays off: a story whose narrative topic has an insurer line never shows that line (flag on)', async () => {
  for (const [question, narrativeLine] of NARRATIVE_ROWS) {
    const on = await ask(question, 'true');
    assert.equal(shows(on, narrativeLine), false, `${question}: ${on.answer}`);
  }
});

test('stays off: a question with no story focus answers the same with the flag on and off', async () => {
  for (const question of ['Is there a limit on room rent?', 'Does a co-payment apply to my claims?', 'Is knee replacement covered?']) {
    assert.equal((await ask(question, 'true')).answer, (await ask(question, undefined)).answer, question);
  }
});

test('unit: a single-sentence focus (no "; ") gives clearsFocusFloor equal to clearsRelevanceFloor on every stub line', () => {
  for (const focus of ['room rent', 'co-payment', 'knee replacement']) {
    const terms = askTermsOf(`Is there a ${focus}?`);
    for (const line of PAGE_TEXT) assert.equal(clearsFocusFloor(focus, line, terms), clearsRelevanceFloor(focus, line), `${focus} | ${line}`);
  }
});

test('unit: a part made only of weak words admits nothing', () => {
  const asked = 'My parents are planning ahead. Is there a limit on room rent?';
  const terms = askTermsOf(asked);
  assert.equal(clearsFocusFloor('stay; hospital stay', ROOM_LINES[0], terms), false);
  assert.equal(clearsFocusFloor('xyzzy; stay', 'The stay in hospital is covered for the insured person every year.', terms), false);
});

test('unit: no ask terms means no part qualifies, except the pre-existing waiting period part', () => {
  assert.equal(clearsFocusFloor('xyzzy; room rent', ROOM_LINES[0], undefined), false);
  assert.equal(clearsFocusFloor('xyzzy; room rent', ROOM_LINES[0], new Set()), false);
  const pedLine = 'Pre-existing diseases are covered after a waiting period of thirty six months of continuous cover.';
  assert.equal(clearsFocusFloor(`xyzzy; ${PED_PART}`, pedLine, new Set()), true);
});

test('unit: askTermsOf falls back to the last sentence exactly as lastAsk reads it', () => {
  for (const text of ['My wife needs knee replacement. Tell me the cover', 'Only one sentence here', '', 'First. Second! Third room rent limit']) {
    assert.deepEqual([...askTermsOf(text)], clause.contentTerms(lastAsk(text)).filter(term => !clause.WEAK.has(term)), text);
  }
});

test('unit: askTermsOf reads the sentences ending with a question mark, else the last sentence', () => {
  const terms = askTermsOf(ROOM_STORY);
  assert.ok(terms.has('roomrent'));
  assert.equal([...terms].some(term => /parent|famil|paper/.test(term)), false, [...terms].join(' '));
  assert.ok(askTermsOf('My wife is sixty and pregnant. Tell me about knee replacement').has('jointreplacement'));
  assert.equal(askTermsOf('My wife is sixty and pregnant. Tell me about knee replacement').has('pregnant'), false);
});

test('unit: clearsFocusFloor is [whole false, part true] on the story lines and false on the narrative line', () => {
  // Whole-focus false is asserted only for the two spec stories: on the extra rows the ask line can also clear the whole focus on base, which is allowed.
  for (const [question, narrativeLine, askLine] of [[ROOM_STORY, null, ROOM_LINES[0]], [COPAY_STORY, null, COPAY_LINE], ...NARRATIVE_ROWS]) {
    const focus = storyFocus(question);
    assert.ok(focus && focus.includes('; '), `${question}: focus ${focus}`);
    const terms = askTermsOf(question);
    if (!narrativeLine) assert.equal(clearsRelevanceFloor(focus, askLine), false, `whole ${question}`);
    assert.equal(clearsFocusFloor(focus, askLine, terms), true, `part ${question}`);
    if (narrativeLine) assert.equal(clearsFocusFloor(focus, narrativeLine, terms), false, `narrative ${question}`);
  }
});
