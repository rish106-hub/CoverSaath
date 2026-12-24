import test from 'node:test';
import assert from 'node:assert/strict';
import { overlayReviewedTerms } from '../src/features/insurance-rules/reviewed-overlay.js';
import { createChatV1Service } from '../src/backend/services/chat-v1-service.js';
import { INSURER_REVIEWED_LABEL, INSURER_UNCHECKED_LABEL } from '../src/features/insurance-rules/fact-source-label.js';
import { factVerdict } from '../src/features/insurance-rules/fact-verdict.js';
import { guardAnswerCard, speechFromHeadline } from '../src/features/chat-answer-guard/index.js';
import { ANSWER_CARD_CONTRACT } from '../src/contracts/answer-card.js';
import { getPolicyFactKey } from '../src/contracts/policy-facts.js';

// FS1 T4: read-time overlay of owner-reviewed insurer terms (reviewed_product_terms) on chat facts. Unit rows run the pure overlay; service rows run the
// REAL chat v1 service over in-memory ports with no model (code answers), a synthetic holding and synthetic rows. No database, no network.

const HOUSEHOLD = 'hh-reviewed-a';
const HOLDING = 'hold-reviewed-a';
const DOCUMENT = 'doc-reviewed-a';
const VERSION = 'ver-reviewed-1';
const REVIEWED_QUOTE = 'Maternity expenses are not covered under this plan.';
const UNCHECKED_QUOTE = 'Maternity expenses are covered under this plan.';
const QUESTION = 'Is maternity covered in my policy?';

const reviewedRow = (extra = {}) => ({
  id: 'rpt_0123456789abcdef01234567', fss_version_id: VERSION, fact_key: 'maternity_covered', value_json: { value: false }, headline: true, conditions: [], exceptions: [],
  page_number: 9, quote: REVIEWED_QUOTE, quote2: null, superseded_at: null, ...extra,
});
const memoryRow = (extra = {}) => ({ id: 'fact-1', scopeKey: '', alternatives: [], captureMethod: 'document', resolvesFactIds: [], ...extra });
const uncheckedInsurerRow = (extra = {}) => memoryRow({
  id: 'fact-insurer', factKey: 'maternity_covered', tier: 'ida_wording', status: 'extracted_unverified', value: { value: true }, captureMethod: 'reference',
  reference: { quote: UNCHECKED_QUOTE, quotePage: 7 }, ...extra,
});
const ownRow = (factKey, value, extra = {}) => memoryRow({ id: `fact-own-${factKey}`, factKey, tier: 'own_pdf', status: 'extracted_unverified', value, ...extra });
const confirmedRow = (factKey, value) => memoryRow({ id: `fact-conf-${factKey}`, factKey, tier: 'user_declaration', status: 'user_confirmed', value, captureMethod: 'user' });

function createReviewedChat({ rows = [], reviewed = [reviewedRow()], links = { [HOLDING]: { householdId: HOUSEHOLD, versionId: VERSION } }, mayReadFacts = true, flag = 'true', conflicts = [], ownSources = new Map(), throwOn = null } = {}) {
  const calls = { listCurrent: [], listConflicts: 0, linkFor: 0 };
  const env = { MEMORY_ENABLED: 'true', CHAT_VERDICT_ENABLED: 'true', ...(flag === null ? {} : { REVIEWED_TERMS_ENABLED: flag }) };
  const holdingRepository = {
    async getHolding() { return { id: HOLDING, documentId: DOCUMENT }; },
    async confirmedNames() { return new Map(); },
    async currentMemory() { return rows; },
    async ownFactSources() { return ownSources; },
    async listConflicts() { calls.listConflicts += 1; return conflicts; },
    async linkedDocuments() { return []; },
    async readableDocuments({ documentIds }) { return new Set(documentIds); },
  };
  const reviewedTerms = { async listCurrent(args) { calls.listCurrent.push(args); if (throwOn === 'listCurrent') throw new Error('terms read failed'); return reviewed.filter(row => row.fss_version_id === args.versionId && row.superseded_at == null); } };
  const fssLinks = { async linkFor(holdingId) { calls.linkFor += 1; if (throwOn === 'linkFor') throw new Error('link read failed'); return links[holdingId] ?? null; } };
  const service = createChatV1Service({
    chatRepository: {
      async getThread() { return { id: 'thread-reviewed', householdId: HOUSEHOLD, holdingId: HOLDING }; },
      async mayReadHoldingFacts() { return mayReadFacts; },
      async recentTurns() { return []; },
      async appendExchange() { return { assistantTurnId: 'turn-reviewed' }; },
    },
    holdingRepository, chunks: { async search() { return []; } }, clauses: { async searchClauses() { return []; } },
    database: {
      async many(sql) { return /'uploaded'/.test(sql) ? [] : /case_id = \?/.test(sql) ? [{ id: DOCUMENT }] : [{ id: HOLDING }]; },
      async one() { return { case_id: 'case-reviewed' }; },
    },
    memory: { async ensureDocumentClauses() {}, async embedQuery() { return null; } },
    providerConsent: { async resolve() { return 'grant-reviewed'; }, async require() {} },
    gateway: null, loadKnownIdentifiers: async () => [], env, clock: () => new Date('2026-12-05T09:00:00Z'),
    ...(flag === 'omit-ports' ? {} : { reviewedTerms, fssLinks }),
  });
  return {
    calls,
    async ask(message = QUESTION) {
      const events = [];
      const run = await service.startTurn({ principal: { adultId: 'adult-reviewed' }, threadId: 'thread-reviewed', body: { message } });
      await run.run((event, data) => events.push([event, data]));
      return { answer: events.find(([event]) => event === 'answer')?.[1] ?? null, error: events.find(([event]) => event === 'error')?.[1] ?? null };
    },
  };
}

const entry = key => getPolicyFactKey(key);
const fact = (factKey, value, extra = {}) => ({ factKey, entry: entry(factKey), status: 'extracted_unverified', value, sourceIds: [`id-${factKey}`], sourceTier: 'own_pdf', checkWithInsurer: false, holdingId: HOLDING, ...extra });
const overlay = (facts, reviewed, extra = {}) => overlayReviewedTerms({ facts, reviewed, holdingId: HOLDING, conflictKeys: new Set(), ...extra });

// ---- pure overlay --------------------------------------------------------------------------------------------------------------------
test('overlay: no fact -> reviewed fact added with the same shape as a resolved ida_wording fact, rs: source id and a quote place', () => {
  const { facts, places } = overlay([], [reviewedRow({ quote2: 'Second quote.' })]);
  assert.equal(facts.length, 1);
  const [added] = facts;
  assert.deepEqual([added.status, added.sourceTier, added.sourceIds, added.holdingId, added.value], ['reviewed_reference', 'ida_wording', ['rs:rpt_0123456789abcdef01234567'], HOLDING, { value: false }]);
  assert.deepEqual(places.get('rs:rpt_0123456789abcdef01234567'), { documentId: null, page: 9, quote: `${REVIEWED_QUOTE} … Second quote.` });
});

test('overlay: unchecked insurer fact is replaced (same and different value); own-PDF equal value replaced; own-PDF different value kept', () => {
  for (const value of [{ value: true }, { value: false }]) {
    const { facts } = overlay([fact('maternity_covered', value, { sourceTier: 'ida_wording', sourceIds: ['of:x'] })], [reviewedRow()]);
    assert.deepEqual(facts.map(item => item.status), ['reviewed_reference']);
  }
  const equal = overlay([fact('waiting_initial', { days: 1095 })], [reviewedRow({ fact_key: 'waiting_initial', value_json: { days: 1095 } })]);
  assert.deepEqual(equal.facts.map(item => item.status), ['reviewed_reference']);
  const kept = overlay([fact('waiting_initial', { days: 30 })], [reviewedRow({ fact_key: 'waiting_initial', value_json: { days: 1095 } })]);
  assert.deepEqual(kept.facts.map(item => item.sourceTier), ['own_pdf']);
  assert.equal(kept.places.size, 0);
});

test('overlay: confirmed fact, open conflict, non-headline, superseded, unknown key and an invalid value never serve the reviewed row', () => {
  const confirmed = fact('maternity_covered', { value: true }, { status: 'user_confirmed', sourceTier: 'user_declaration' });
  assert.equal(overlay([confirmed], [reviewedRow()]).facts[0], confirmed);
  assert.deepEqual(overlay([], [reviewedRow()], { conflictKeys: new Set(['maternity_covered']) }).facts, []);
  assert.deepEqual(overlay([], [reviewedRow({ headline: false })]).facts, []);
  assert.deepEqual(overlay([], [reviewedRow({ superseded_at: '2026-12-01T00:00:00Z' })]).facts, []);
  assert.deepEqual(overlay([], [reviewedRow({ fact_key: 'not_a_key' })]).facts, []);
  assert.deepEqual(overlay([], [reviewedRow({ value_json: { value: 'maybe' } })]).facts, []);
});

test('overlay: facts of another holding are untouched and do not block', () => {
  const other = fact('maternity_covered', { value: true }, { holdingId: 'hold-other', status: 'user_confirmed', sourceTier: 'user_declaration' });
  const { facts } = overlay([other], [reviewedRow()]);
  assert.equal(facts.length, 2);
  assert.equal(facts[0], other);
});

// ---- chat service path ---------------------------------------------------------------------------------------------------------------
test('(a) flag off: no repository call and the reply equals a service built without the ports', async () => {
  const rows = [uncheckedInsurerRow()];
  const off = createReviewedChat({ rows, flag: null });
  const nonTrue = createReviewedChat({ rows, flag: 'TRUE' });
  const bare = createReviewedChat({ rows, flag: 'omit-ports' });
  const [a, b, c] = [await off.ask(), await nonTrue.ask(), await bare.ask()];
  assert.deepEqual(off.calls.listCurrent, []);
  assert.equal(off.calls.linkFor, 0);
  assert.equal(nonTrue.calls.linkFor, 0);
  assert.deepEqual(nonTrue.calls.listCurrent, []);
  assert.deepEqual(a, c);
  assert.deepEqual(b, c);
  assert.equal(JSON.stringify(a).includes(INSURER_REVIEWED_LABEL), false);
});

test('(b) reviewed replaces the unchecked insurer fact, same and different value, with no conflict; one listConflicts call per holding', async () => {
  for (const unchecked of [{ value: true }, { value: false }]) {
    const chat = createReviewedChat({ rows: [uncheckedInsurerRow({ value: unchecked })] });
    const { answer, error } = await chat.ask();
    assert.equal(error, null, JSON.stringify(error));
    assert.equal(answer.card.verdict, 'not_covered', answer.answer);
    assert.equal(chat.calls.listConflicts, 1);
    assert.equal(chat.calls.listCurrent.length, 1);
    assert.deepEqual(chat.calls.listCurrent[0], { versionId: VERSION });
  }
});

test('(c) own-PDF differing value is kept and the reviewed row is not served', async () => {
  const chat = createReviewedChat({ rows: [ownRow('maternity_covered', { value: true })], ownSources: new Map([['fact-own-maternity_covered', { documentId: DOCUMENT, page: 6, quote: 'Maternity Cover: Yes' }]]) });
  const { answer } = await chat.ask();
  assert.notEqual(answer.card.verdict, 'not_covered', answer.answer);
  assert.equal(JSON.stringify(answer).includes(INSURER_REVIEWED_LABEL), false);
  assert.equal(answer.sources.some(source => source.quote === REVIEWED_QUOTE), false);
});

test('(c2) own-PDF equal value (3 years vs 36 months) is replaced by the reviewed fact', async () => {
  const waitQuestion = 'Is there a waiting period for pre-existing diseases?';
  const chat = createReviewedChat({
    rows: [ownRow('waiting_ped', { days: 1095 })],
    reviewed: [reviewedRow({ fact_key: 'waiting_ped', value_json: { days: 1095 }, quote: 'Pre-existing diseases are covered after 36 months of continuous cover.' })],
  });
  const { answer } = await chat.ask(waitQuestion);
  assert.equal(answer.sources.some(source => source.label === INSURER_REVIEWED_LABEL), true, JSON.stringify(answer.sources));
});

test('(d) a link to another version, no link, or another household serves nothing', async () => {
  for (const links of [{ [HOLDING]: { householdId: HOUSEHOLD, versionId: 'ver-other' } }, {}, { [HOLDING]: { householdId: 'hh-other', versionId: VERSION } }]) {
    const chat = createReviewedChat({ rows: [], links });
    const { answer } = await chat.ask();
    assert.equal(JSON.stringify(answer).includes(INSURER_REVIEWED_LABEL), false);
    assert.notEqual(answer.card.verdict, 'not_covered');
  }
});

test('(e) reviewed maternity_covered false headline: No card, reviewed label, page, insurer terms reason; guard C9 passes', async () => {
  const chat = createReviewedChat({ rows: [] });
  const { answer, error } = await chat.ask();
  assert.equal(error, null, JSON.stringify(error));
  assert.equal(answer.card.verdict, 'not_covered');
  assert.ok(answer.answer.startsWith('No. '), answer.answer);
  assert.ok(answer.answer.includes("Your insurer's published terms list maternity as not covered"), answer.answer);
  assert.equal(answer.answer.includes('Your policy schedule'), false, answer.answer);
  assert.ok(answer.answer.includes("From the insurer's published terms, page 9"), answer.answer);
  const source = answer.card.sources.find(item => item.status === 'reviewed_reference');
  assert.ok(source, JSON.stringify(answer.card.sources));
  assert.deepEqual([source.label, source.page, source.quote, source.factIds[0].startsWith('rs:')], [INSURER_REVIEWED_LABEL, 9, REVIEWED_QUOTE, true]);
});

test('(g) an unchecked insurer fact keeps its label; an own-PDF reading keeps "policy schedule" wording', async () => {
  const unchecked = createReviewedChat({ rows: [uncheckedInsurerRow()], reviewed: [], flag: 'true' });
  const { answer } = await unchecked.ask();
  assert.equal(JSON.stringify(answer).includes(INSURER_REVIEWED_LABEL), false);
  const own = createReviewedChat({ rows: [ownRow('maternity_covered', { value: false })], reviewed: [], ownSources: new Map([['fact-own-maternity_covered', { documentId: DOCUMENT, page: 6, quote: 'Maternity Cover: No' }]]) });
  const ownAnswer = (await own.ask()).answer;
  assert.ok(ownAnswer.answer.includes('Your policy schedule lists maternity as not covered'), ownAnswer.answer);
  const decided = factVerdict({ question: QUESTION, topicGroups: [{ keys: ['maternity_covered'] }], facts: [fact('maternity_covered', { value: false }, { sourceTier: 'ida_wording', sourceIds: ['of:x'] })], places: new Map() });
  assert.ok(decided === null || !decided.text.includes("insurer's published terms list"), decided?.text);
  assert.ok(INSURER_UNCHECKED_LABEL.length > 0);
});

test('(h) a reviewed_reference input with an rs: id fails C9 when no card source cites it; collate-style ids keep passing', () => {
  const quote = 'covered after a waiting period of 24 months';
  const text = 'Listed surgeries, including knee replacement, are covered after a waiting period of 24 months from the start date.';
  const card = (sourceFactIds, sourceStatus = 'reviewed_reference') => {
    const draft = {
      contract: ANSWER_CARD_CONTRACT, status: 'evidence_found', verdict: 'covered', ruleResultId: 'rr1', headline: 'Covered after 24 months', explanation: 'The wait is 24 months.',
      conditions: [], sources: [{ id: 's1', factIds: sourceFactIds, tier: 'ida_wording', status: sourceStatus, page: 12, clause: null, quote }],
      gaps: [], actions: [{ kind: 'find_hospital', label: 'Find a cashless hospital' }], followups: [], speech: { lang: 'en', text: '' }, answer: 'x', legalReview: 'pending',
    };
    return { ...draft, speech: { lang: 'en', text: speechFromHeadline(draft) } };
  };
  const run = (sourceFactIds, inputId, sourceStatus) => guardAnswerCard({
    card: card(sourceFactIds, sourceStatus), mode: 'text', evidence: { s1: { text, factIds: sourceFactIds, values: [] } },
    ruleResults: { rr1: { verdict: 'covered', values: [], inputs: [{ factId: inputId, status: 'reviewed_reference', tier: 'ida_wording' }] } },
  });
  assert.equal(run(['rs:abc'], 'rs:abc').card.verdict, 'covered');
  assert.equal(run(['rs:other'], 'rs:abc').card.verdict, 'depends');
  assert.equal(run(['rs:abc'], 'rs:abc', 'extracted_unverified').card.verdict, 'depends');
  assert.equal(run(['f1'], 'f1').card.verdict, 'covered');
});

test('(i) a non-headline row is never served and (j) a superseded row is never served', async () => {
  for (const row of [reviewedRow({ headline: false }), reviewedRow({ superseded_at: '2026-12-01T00:00:00Z' })]) {
    const { answer } = await createReviewedChat({ rows: [], reviewed: [row] }).ask();
    assert.equal(JSON.stringify(answer).includes(INSURER_REVIEWED_LABEL), false);
    assert.notEqual(answer.card.verdict, 'not_covered');
  }
});

test('(l) a reviewed wait with a scope note is never served, and one with no note or a blank note still is (#839)', async () => {
  const question = 'How long is the waiting period for pre-existing diseases?';
  const wait = scopeNote => reviewedRow({ fact_key: 'waiting_ped', value_json: { days: 1095 }, quote: 'Pre-existing diseases are covered after 36 months of continuous coverage.', scope_note: scopeNote });
  const off = await createReviewedChat({ rows: [], reviewed: [wait(null)], flag: null }).ask(question);
  assert.equal(JSON.stringify(off).includes('1095 days'), false);
  for (const note of ['Earlier continuous cover can shorten it.', '  Not for accident claims. ', '-']) {
    assert.deepEqual(await createReviewedChat({ rows: [], reviewed: [wait(note)] }).ask(question), off, note);
  }
  for (const note of [null, undefined, '', ' \n\t ']) {
    const { answer } = await createReviewedChat({ rows: [], reviewed: [wait(note)] }).ask(question);
    assert.match(JSON.stringify(answer), /1095 days/, JSON.stringify(note));
    assert.equal(JSON.stringify(answer).includes(INSURER_REVIEWED_LABEL), true);
  }
});

test('(m) a noted reviewed row leaves the existing facts as they are and does not stop another row', () => {
  const existing = [fact('waiting_ped', { days: 730 }, { sourceTier: 'ida_wording' })];
  const noted = reviewedRow({ id: 'rpt_noted', fact_key: 'waiting_ped', value_json: { days: 1095 }, scope_note: 'Not for accident claims.' });
  assert.deepEqual(overlay(existing, [noted]).facts, existing);
  assert.equal(overlay(existing, [noted]).places.size, 0);
  assert.deepEqual(overlay([], [noted, reviewedRow({ scope_note: null })]).facts.map(item => item.factKey), ['maternity_covered']);
  assert.deepEqual(overlay([], [reviewedRow({ scope_note: { text: 'unreadable' } })]).facts, []);
});

test('(k) a non-owner member gets no reviewed facts and no repository call', async () => {
  const chat = createReviewedChat({ rows: [], mayReadFacts: false });
  const { answer } = await chat.ask();
  assert.deepEqual(chat.calls.listCurrent, []);
  assert.equal(JSON.stringify(answer).includes(INSURER_REVIEWED_LABEL), false);
});

test('F1 a throwing linkFor or listCurrent leaves the reply equal to flag off; a working read still serves', async () => {
  const rows = [uncheckedInsurerRow()];
  const base = await createReviewedChat({ rows, flag: null }).ask();
  for (const throwOn of ['listCurrent', 'linkFor']) {
    const chat = createReviewedChat({ rows, throwOn });
    assert.deepEqual(await chat.ask(), base, throwOn);
    assert.equal(chat.calls.linkFor, 1);
  }
  assert.equal((await createReviewedChat({ rows }).ask()).answer.card.verdict, 'not_covered');
});

test('F2 a personal_value row (sum_insured) is not served; a product_term row (waiting_ped) still is', () => {
  const sumInsured = reviewedRow({ fact_key: 'sum_insured', value_json: { amountMinor: 100_000_000 } });
  assert.deepEqual(overlay([], [sumInsured]).facts, []);
  const waiting = overlay([], [reviewedRow({ fact_key: 'waiting_ped', value_json: { days: 1095 } })]);
  assert.deepEqual(waiting.facts.map(item => item.factKey), ['waiting_ped']);
});

test('F3 a conflicting fact with an equal value and no pending conflict row is not replaced; a non-conflicting neighbour still is', () => {
  const conflicting = fact('waiting_ped', { days: 1095 }, { status: 'conflicting' });
  const kept = overlay([conflicting], [reviewedRow({ fact_key: 'waiting_ped', value_json: { days: 1095 } })]);
  assert.deepEqual(kept.facts, [conflicting]);
  assert.equal(kept.places.size, 0);
  assert.deepEqual(overlay([fact('waiting_ped', { days: 1095 })], [reviewedRow({ fact_key: 'waiting_ped', value_json: { days: 1095 } })]).facts.map(item => item.status), ['reviewed_reference']);
});

// #737 rows B13-B14: a reviewed duration regains its printed unit from its own quote, only when the quote spells it one way.
test('B13: reviewed waiting_ped {days:1095} takes {amount:36, unit:month} from its quote; days never change', () => {
  const { facts } = overlay([], [reviewedRow({ fact_key: 'waiting_ped', value_json: { days: 1095 }, quote: 'Pre-existing diseases are covered after 36 months of continuous cover.' })]);
  assert.deepEqual(facts[0].value, { days: 1095, original: [{ amount: 36, unit: 'month' }] });
});

test('B14: no unit is taken when the quote disagrees, spells the number two ways, or the row already carries one', () => {
  const serve = (value_json, quote) => overlay([], [reviewedRow({ fact_key: 'waiting_ped', value_json, quote })]).facts[0].value;
  assert.deepEqual(serve({ days: 1095 }, 'Pre-existing diseases are covered after 30 days of continuous cover.'), { days: 1095 });
  assert.deepEqual(serve({ days: 1095 }, 'Covered after 36 months (that is 3 years) of continuous cover.'), { days: 1095 });
  const given = { days: 1095, original: [{ amount: 3, unit: 'year' }] };
  assert.deepEqual(serve(given, 'Pre-existing diseases are covered after 36 months of continuous cover.'), given);
});
