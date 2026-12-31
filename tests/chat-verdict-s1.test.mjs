// S1 verdict evals (T0): pins 1-9 of docs/build/evals/S1.md and docs/exec-plans/active/chat-verdict-S1-design.md. They run the REAL chat v1 service over the
// offline harness (scripts/lib/chat-quality-harness.mjs): a stub model, in-memory ports, no network, no database. Synthetic data only.
// Why this file exists: the verdict lead ("Yes." / "No." / "Depends - check with your insurer.") is set by code behind CHAT_VERDICT_ENABLED, and
// the switch-off path must stay byte-identical to base (pin 2). The pins fail on base except pin 2, which is the identity snapshot captured on base.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { stripLeadingYesNo } from '../src/backend/services/chat-v1-service.js';
import { createChatV1Service } from '../src/backend/services/chat-v1-service.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { createModelRouter } from '../src/integrations/index.js';
import { markHouseholdIdentifiers } from '../src/features/ai-analysis/privacy-evidence-gate.js';
import { createOfflineChat, stubAgent, MODEL_ENV } from '../scripts/lib/chat-quality-harness.mjs';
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

// KNO-350: the page note is added to the model text before the bare-word check, so a bare "Yes" looked like a sentence and was shown beside the code lead.

// A service over a synthetic insurer pack whose model cites the insurer line. `paged: false` keeps the same line and only removes its page at the
// wording port, so no page note is added.
const INSURER_PAGES = [
  { pageNumber: 1, text: 'Section A. Definitions.\nHospital means an institution with at least ten inpatient beds.\nSection B. General conditions apply to every claim.' },
  { pageNumber: 4, text: 'Road ambulance charges are covered up to Rs 2,000 per hospitalisation.\nDialysis is covered up to 9 sittings in a policy year.' },
  { pageNumber: 5, text: 'Room rent up to 1% of sum insured per day for Gold Plan.' },
  { pageNumber: 9, text: 'Dialysis at home is covered up to Rs 30,000 per policy year.' },
];
const COVERAGE_ASK = { question: 'Is ambulance covered?', cite: /ambulance charges/i };
const LIMIT_ASK = { question: 'Is there a limit on room rent?', cite: /Room rent/i };

async function askCitingInsurer({ question, cite }, modelText, { paged = true, given = [] } = {}) {
  const env = { ...MODEL_ENV, CHAT_VERDICT_ENABLED: 'true', CHAT_LIMIT_DEPENDS_ENABLED: 'true' };
  const version = 'ver_kno350';
  const pack = {
    packVersion: 'f'.repeat(64), product: { productId: 'prod_kno350' }, version: { versionId: version },
    documents: [{ documentId: `doc_${version}`, sha256: 'd'.repeat(64), pages: INSURER_PAGES.map(page => ({ pageNumber: page.pageNumber, pageSha256: 'a'.repeat(64) })) }],
    chunks: INSURER_PAGES.map((page, i) => ({ id: `doc_${version}:p${page.pageNumber}:c${i}`, documentId: `doc_${version}`, pageNumber: page.pageNumber, text: page.text })),
  };
  const row = { body: pack, signature: signatureFor(pack) };
  const holdingRepository = {
    async getHolding() { return { id: 'hold-kno350', documentId: 'doc-own-kno350' }; },
    async confirmedNames() { return new Map(); },
    async currentMemory() { return []; },
    async ownFactSources() { return new Map(); },
    async listConflicts() { return []; },
    async linkedDocuments() { return []; },
    async readableDocuments({ documentIds }) { return new Set(documentIds); },
  };
  const real = createInsurerWording({
    fssHandoffs: { async linkFor() { return { householdId: 'hh-kno350', versionId: version }; } },
    referenceCache: { async get(key) { return key === packCacheKey('pages', version) ? row : null; } },
    holdingRepository,
  });
  const insurerWording = paged ? real : { ...real, async linesFor(args) { return (await real.linesFor(args)).map(item => ({ ...item, page: null })); } };
  const createAgent = () => ({
    async generate({ prompt }) {
      given.push(...(parseRenderedReference(prompt).payload.facts ?? []).map(fact => String(fact.value)));
      const hit = (parseRenderedReference(prompt).payload.facts ?? []).find(fact => cite.test(String(fact.value)));
      assert.ok(hit, `the model was not given the insurer line for: ${question}`);
      return { output: { status: 'extracted_unverified', headline: 'Answer from the wording.', member: null, evidence: [], answer: modelText, factsUsed: [hit.fact_id] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
    },
  });
  const service = createChatV1Service({
    chatRepository: {
      async getThread() { return { id: 'thread-kno350', householdId: 'hh-kno350', holdingId: 'hold-kno350' }; },
      async mayReadHoldingFacts() { return true; },
      async recentTurns() { return []; },
      async appendExchange() { return { assistantTurnId: 'turn-kno350' }; },
    },
    holdingRepository, chunks: { async search() { return []; } }, clauses: { async searchClauses() { return []; } },
    database: {
      async many(sql) { return /FROM policy_clauses/.test(sql) || /'uploaded'/.test(sql) ? [] : /case_id = \?/.test(sql) ? [{ id: 'doc-own-kno350' }] : [{ id: 'hold-kno350' }]; },
      async one() { return { case_id: 'case-kno350' }; },
    },
    memory: { async ensureDocumentClauses() {}, async embedQuery() { return null; } },
    providerConsent: { async resolve() { return 'grant-kno350'; }, async require() {} },
    gateway: createChatModelGateway({
      env, router: createModelRouter({ env }), providerCalls: null, budgetFor: createHouseholdDayBudget({ maxUsd: 1000 }),
      loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent,
    }),
    insurerWording, loadKnownIdentifiers: async () => markHouseholdIdentifiers([], { unreadHoldings: 0 }), env,
  });
  const events = [];
  const run = await service.startTurn({ principal: { adultId: 'adult-kno350' }, threadId: 'thread-kno350', body: { message: question } });
  await run.run((event, data) => events.push([event, data]));
  assert.equal(events.find(([event]) => event === 'error'), undefined);
  return events.find(([event]) => event === 'answer')[1];
}

const INSURER_SOURCE = "\n\nSource: the insurer's general wording for your plan, not your uploaded documents.";
const LEAD = 'Depends - check with your insurer. ';
const POINTER_REPLY = `${LEAD}See the cited line (policy wording, page 4).${INSURER_SOURCE}`;

for (const word of ['Yes', 'No', 'Haan', 'Nahi', 'Yes!', '**Yes**']) {
  test(`KNO-350: a bare "${word}" citing a paged insurer line is replaced by a pointer to the line`, async () => {
    const reply = await askCitingInsurer(COVERAGE_ASK, word);
    assert.equal(reply.answer, POINTER_REPLY);
    assert.equal(reply.answer_source, 'model');
    assert.equal(reply.card.verdict, 'depends');
  });
}

// Everything below is origin/main's reply.
test('KNO-350 must not change: a bare "Yes" on an insurer line with no page gives the code-owned quote', async () => {
  const reply = await askCitingInsurer(COVERAGE_ASK, 'Yes', { paged: false });
  assert.equal(reply.answer_source, 'deterministic');
  assert.equal(reply.answer, `${LEAD}From the insurer's wording for your plan:\n"Road ambulance charges are covered up to Rs 2,000 per hospitalisation."${INSURER_SOURCE}`);
});

test('KNO-350 must not change: a model sentence that only starts with a yes/no word keeps its reply and page note', async () => {
  for (const [text, body] of [['Yes, it is covered.', 'It is covered'], ['No co-payment applies.', 'No co-payment applies']]) {
    const reply = await askCitingInsurer(COVERAGE_ASK, text);
    assert.equal(reply.answer_source, 'model', text);
    assert.equal(reply.answer, `${LEAD}${body} (policy wording, page 4).${INSURER_SOURCE}`, text);
  }
});

// The model answers with a bare "Yes" and cites the facts `cite` picks.
const bareYesCiting = cite => () => ({ async generate({ prompt }) {
  if (/canonical_question/.test(prompt)) return { output: { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] }, totalUsage: { inputTokens: 50, outputTokens: 10 } };
  const facts = cite(parseRenderedReference(prompt).payload.facts ?? []);
  return { output: { status: 'extracted_unverified', headline: 'Answer from the wording.', member: null, evidence: [], answer: 'Yes', factsUsed: facts.map(fact => fact.fact_id) }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
} });
const fromInsurer = fact => /^Insurer wording/.test(fact.label);
const askCorpusCiting = async (question, cite) => (await createOfflineChat({ mode: 'ok', env: FLAG_ON, householdMemory: true, agent: bareYesCiting(cite) }).ask(question)).answer;

test('KNO-350: an answer citing your own document and the insurer keeps the combined source line', async () => {
  const reply = await askCorpusCiting('Does the policy pay for a single room stay, and is there a daily cap?', facts => [facts.find(fact => !fromInsurer(fact)), facts.find(fromInsurer)]);
  assert.equal(reply.answer, "See the cited line (policy wording, page 2).\n\nSource: your uploaded documents and the insurer's general wording for your plan.");
});

test('KNO-350 must not change: a bare "Yes" on a case question the line does not answer stays not found', async () => {
  const reply = await askCorpusCiting('I stayed 3 days in a deluxe room at Rs 7,500 per day. Will the insurer pay the whole room charge?', facts => [facts.find(fromInsurer)]);
  assert.equal(reply.status, 'unknown');
  assert.deepEqual(reply.sources, []);
});

test('KNO-350: with two policies and one cited, the reply points at the line and says nothing about the other policy', async () => {
  const held = { 'hold-a': { productName: 'Zentiva Care Shield', insurerName: 'HDFC ERGO', limit: '2,000' }, 'hold-b': { productName: 'Morvane Health Plus', insurerName: 'Star Health', limit: '5,000' } };
  const ids = Object.keys(held);
  const each = value => Object.fromEntries(ids.map(id => [id, value(id)]));
  const packOf = id => ({
    packVersion: 'e'.repeat(64), product: { productId: `prod_${id}`, productName: held[id].productName, insurerName: held[id].insurerName }, version: { versionId: `ver_${id}`, termState: 'matched' },
    documents: [{ documentId: `doc_${id}`, sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }],
    chunks: [{ id: `doc_${id}:p1:c0`, documentId: `doc_${id}`, pageNumber: 1, text: `Road ambulance charges are covered up to Rs ${held[id].limit} per hospitalisation.` }],
  });
  const chat = createOfflineChat({
    mode: 'ok', agent: bareYesCiting(facts => [facts.find(fact => /Rs 2,000/.test(String(fact.value)))]), holdingIds: ids, linkedPacks: each(packOf), factsByHolding: each(() => []),
    confirmedNames: each(id => held[id]), clauseDocumentByHolding: each(id => `doc_${id}`), ownFacts: [], ownClauses: [], env: { CHAT_VERDICT_ENABLED: 'true', CHAT_MULTI_POLICY_ENABLED: 'true' },
  });
  const { answer } = await chat.ask('Is ambulance covered?');
  assert.equal(answer.answer, `Zentiva Care Shield: ${LEAD}See the cited line (policy wording, page 1).${INSURER_SOURCE}`);
  assert.doesNotMatch(answer.answer, /I have not read a line on this/);
});

for (const word of ['"No"', '__Yes__', '\u201CNo\u201D', '(Yes)', 'Yes?', 'Yes. Yes.', 'Yes, no.']) {
  test(`KNO-350: the word form ${JSON.stringify(word)} citing a paged insurer line gives the pointer`, async () => {
    const reply = await askCitingInsurer(COVERAGE_ASK, word);
    assert.equal(reply.answer, POINTER_REPLY);
  });
}

test('KNO-350: "Yes!" with no page note gives the same reply as a plain "Yes"', async () => {
  const [marked, plain] = [await askCitingInsurer(COVERAGE_ASK, 'Yes!', { paged: false }), await askCitingInsurer(COVERAGE_ASK, 'Yes', { paged: false })];
  assert.equal(marked.answer_source, 'deterministic');
  assert.equal(marked.answer, plain.answer);
});

test('KNO-350: a page note that no cited insurer line prints is not repeated, even when an uncited line is on that page', async () => {
  const given = [];
  const reply = await askCitingInsurer({ question: 'Is dialysis covered?', cite: /9 sittings/ }, 'Yes (policy wording, page 9):', { given });
  assert.ok(given.some(value => /30,000/.test(value)), 'the page 9 line was not sent to the model');
  assert.equal(reply.answer, `${LEAD}See the cited line.${INSURER_SOURCE}`);
  assert.equal(reply.card.verdict, 'depends');
});

test('KNO-350: a model-written page note with no cited insurer line gives no pointer', async () => {
  let called = 0;
  const agent = () => ({ async generate({ prompt }) {
    called += 1;
    const fact = (parseRenderedReference(prompt).payload.facts ?? []).find(item => /^30 days/.test(String(item.value)));
    return { output: { status: 'extracted_unverified', headline: 'Answer from the documents.', member: null, evidence: [], answer: 'Yes (policy wording, page 30):', factsUsed: [fact.fact_id] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
  } });
  const { answer } = await createOfflineChat({ mode: 'ok', env: FLAG_ON, householdMemory: true, agent }).ask('Is a private room covered?');
  assert.equal(called, 1);
  assert.equal(answer.answer_source, 'deterministic');
  assert.doesNotMatch(answer.answer, /See the cited line|Yes \(/);
});

// Known gap, tracked separately: a question that is neither yes/no nor a limit yes/no keeps the model's bare word, as on origin/main.
test('KNO-350 must not change: a question that asks for a value keeps its reply', async () => {
  const reply = await askCorpusCiting('What is the room rent limit?', facts => [facts.find(fromInsurer)]);
  assert.equal(reply.answer, "Yes (policy wording, page 2).\n\nSource: the insurer's general wording for your plan, not your uploaded documents.");
});

// A limit yes/no question answered from own facts: the card headline is the model's own headline, so the word check applies to it too.
const askOwnLimit = async headline => {
  const agent = () => ({ async generate({ prompt }) {
    const own = (parseRenderedReference(prompt).payload.facts ?? []).find(fact => !fromInsurer(fact));
    return { output: { status: 'extracted_unverified', headline, member: null, evidence: [], answer: 'The schedule prints it.', factsUsed: [own.fact_id] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
  } });
  const { answer } = await createOfflineChat({ mode: 'ok', env: FLAG_ON, householdMemory: true, agent }).ask('Is there a limit on room rent?');
  assert.equal(answer.answer_source, 'model');
  return answer;
};
for (const word of ['Yes', 'No', 'Haan', 'Yes!', '**Yes**']) {
  test(`KNO-350: a model headline that is only ${JSON.stringify(word)} is not the card headline`, async () => {
    assert.equal((await askOwnLimit(word)).card.headline, 'The schedule prints it.');
  });
}

test('KNO-350 must not change: a model headline with words after the yes keeps them', async () => {
  assert.equal((await askOwnLimit('Yes, the sum insured is Rs 10,00,000')).card.headline, 'The sum insured is Rs 10,00,000');
});

for (const word of ['Haan! Haan!', 'Yes? No.', 'Yes yes yes', 'Yes/No', 'Yes\u2026', '\u2018No\u2019']) {
  test(`KNO-350: yes/no words only, as in ${JSON.stringify(word)}, give the pointer`, async () => {
    const reply = await askCitingInsurer(COVERAGE_ASK, word);
    assert.equal(reply.answer, POINTER_REPLY);
  });
}

// A yes/no word with anything else beside it is a sentence, not a bare word. Replies are origin/main's.
test('KNO-350 must not change: a text with words or numbers beside the yes/no word keeps its reply', async () => {
  const dialysis = { question: 'Is dialysis covered?', cite: /9 sittings/ };
  for (const [ask, text, lead, page] of [
    [LIMIT_ASK, 'No, 1% applies', '', 5],
    [dialysis, 'No. 9 of the schedule lists it.', LEAD, 4],
    [COVERAGE_ASK, 'No-claim bonus is added.', LEAD, 4],
    [COVERAGE_ASK, 'Yes (up to Rs 2,000)', LEAD, 4],
  ]) {
    const reply = await askCitingInsurer(ask, text);
    assert.equal(reply.answer_source, 'model', text);
    assert.equal(reply.answer, `${lead}${text.replace(/\.$/, '')} (policy wording, page ${page}).${INSURER_SOURCE}`, text);
  }
});
