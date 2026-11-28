import test from 'node:test';
import assert from 'node:assert/strict';
import { createChatV1Service, selectInsurerModelLines } from '../src/backend/services/chat-v1-service.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { createModelRouter } from '../src/integrations/index.js';
import { contentTerms } from '../src/features/insurance-rules/clause-answer.js';
import { expandLay } from '../src/features/insurance-rules/insurance-synonyms.js';
import { MODEL_ENV, createOfflineChat, stubAgent } from '../scripts/lib/chat-quality-harness.mjs';

// T9: the insurer wording line that answers a lay-worded question reaches the chat model input (lay terms, best floor line reserve, heading-only
// residue joined to the rule after it), and no contact or identifier value (phone, e-mail, policy number, product UIN) ever leaves retrieval.
// Synthetic lines only. The real chat v1 service and insurer wording service run over in-memory ports with a local stub model: no database, no network.

const HOUSEHOLD = 'hh-recall-a';
const HOLDING = 'hold-recall-a';
const VERSION = 'ver_recall_a';
const PED_LINE = 'Expenses related to the treatment of a pre-existing disease and its direct complications shall be excluded until the expiry of 36 months of continuous coverage.';
const RESIDUE_LINE = 'a. Pre-Existing Diseases: Code – Excl01';
const CATARACT_HEAD = 'Cataract treatment for any illness contracted within thirty days from the first policy commencement date shall be excluded';
const CATARACT_GOLD = `${CATARACT_HEAD}, save where the insured person suffers an accidental bodily injury that is sudden, unforeseen and involuntary, needs emergency admission to a registered nursing home or clinic, is certified in writing by a qualified ophthalmologist, and the related bills, discharge summary, prescriptions, investigation reports and payment receipts are submitted together with a duly signed reimbursement form and cancelled cheque.`;
const NEAR = i => `Cataract and the initial waiting period are explained in clause ${i} of this wording.`;
const FILLER = i => `Any illness listed in annexure ${i} is excluded from cover from the commencement of the policy for the named condition group.`;
const PHONE_LINE = 'Pre-existing disease claims can be discussed on +91 90000 00000 during working hours.';
const MAIL_LINE = 'Pre-existing disease claims can be mailed to ped@insurer.example.invalid for review.';
const POLICY_NO_LINE = 'Pre-existing disease claims must quote the policy number EXP-778899 on every claim form.';
const UIN_VALUE = 'EXMHLIP26001V012526';
const UIN_LINE = `Pre-existing disease cover under this product UIN ${UIN_VALUE} is filed with the regulator.`;
const OTHER = ['Room rent is limited to one percent of the sum insured per day for a standard room.', 'The company shall not be liable for any claim arising from war or nuclear risks.'];
const LAY_QUESTION = 'Is my diabetes I had before buying covered?';

// One chunk per entry; an entry that is an array is one page of several chunks.
const packOf = (pages, versionId = VERSION) => ({
  packVersion: 'e'.repeat(64), product: { productId: `prod_${versionId}` }, version: { versionId },
  documents: [{ documentId: `doc_${versionId}`, sha256: 'd'.repeat(64), pages: pages.map((_, i) => ({ pageNumber: i + 1, pageSha256: 'a'.repeat(64) })) }],
  chunks: pages.map((text, i) => ({ id: `doc_${versionId}:p${i + 1}:c0`, documentId: `doc_${versionId}`, pageNumber: i + 1, text })),
});
const wordingOver = pack => createInsurerWording({
  fssHandoffs: { linkFor: async () => ({ householdId: HOUSEHOLD, versionId: VERSION }) },
  referenceCache: { get: async key => (key === packCacheKey('pages', VERSION) ? { body: pack, signature: signatureFor(pack) } : null) },
  holdingRepository: { getHolding: async () => ({ documentId: 'd1' }), readableDocuments: async () => new Set(['d1']) },
});
const linesOf = (pack, question, extra = {}) => wordingOver(pack).linesFor({ householdId: HOUSEHOLD, holdingIds: [HOLDING], question, ...extra });
const ownFacts = [{ factKey: 'sum_insured', value: { amountMinor: 100_000_000 } }];
const chatOver = pages => {
  const sent = [];
  return createOfflineChat({ mode: 'unknown', pack: packOf(pages), versionId: VERSION, ownFacts, ownClauses: [], sent });
};

test('lay term: diabetes I had before buying reaches the pre-existing wording line', async () => {
  const chat = chatOver([PED_LINE, ...OTHER]);
  await chat.ask(LAY_QUESTION);
  assert.ok(chat.sent.join('\n').includes(PED_LINE), 'the pre-existing disease line is in the model input');
  const shared = contentTerms(LAY_QUESTION).filter(term => contentTerms(PED_LINE).includes(term));
  assert.deepEqual(shared, [], 'the question and the line share no word, so only the lay term can reach the line');
});

test('lay term: the expansion only adds query words', () => {
  assert.equal(expandLay(LAY_QUESTION), 'pre-existing disease');
  assert.equal(expandLay('What is the initial waiting period?'), 'commencement illness excluded');
});

test('budget: the best floor line past the character budget is still in the model input', async () => {
  const pages = [...Array.from({ length: 20 }, (_, i) => NEAR(i + 1)), ...Array.from({ length: 20 }, (_, i) => FILLER(i + 1)), CATARACT_GOLD];
  const question = 'Does the initial waiting period apply to cataract?';
  const chat = chatOver(pages);
  await chat.ask(question);
  assert.ok(chat.sent.join('\n').includes(CATARACT_HEAD), 'the best floor line is sent');
  const widened = `${question} ${expandLay(question)}`;
  const ranked = await linesOf(packOf(pages), widened, { mode: 'ranked', limit: 60 });
  const at = ranked.findIndex(item => item.line.includes(CATARACT_HEAD));
  assert.equal(at + 1, 41, 'the line ranks past the 24-line pool');
  assert.equal(ranked[at].floor, true);
  const picked = selectInsurerModelLines({ floorLines: [], ranked, modelCap: 24, charBudget: 2400, minScore: 0 });
  assert.ok(picked.some(item => item.line.includes(CATARACT_HEAD)));
});

test('budget: selection never exceeds the count cap', () => {
  const ranked = Array.from({ length: 30 }, (_, i) => ({ chunkId: `c${i}`, line: `line ${i} `.padEnd(50, 'x'), score: 30 - i, floor: i === 29 }));
  const picked = selectInsurerModelLines({ floorLines: [], ranked, modelCap: 24, charBudget: 6000, minScore: 0 });
  assert.equal(picked.length, 24);
  assert.equal(picked[picked.length - 1].chunkId, 'c29');
});

test('residue: heading-only lines take no ranked slot', async () => {
  const items = await linesOf(packOf([RESIDUE_LINE, PED_LINE, ...OTHER]), 'pre-existing diseases', { mode: 'ranked', limit: 5 });
  assert.ok(!items.some(item => item.line === RESIDUE_LINE), JSON.stringify(items));
  assert.equal(items[0].line, PED_LINE);
});

test('residue: a heading on the same page is joined to the rule after it and takes its slot', async () => {
  const pack = packOf([`${RESIDUE_LINE}\n${PED_LINE}`, 'Pre-existing diseases declared in the proposal form are reviewed by the company before the policy is issued.']);
  const items = await linesOf(pack, 'pre-existing diseases', { mode: 'ranked', limit: 5 });
  assert.ok(!items.some(item => item.line === RESIDUE_LINE));
  assert.equal(items[0].line, `${RESIDUE_LINE} ${PED_LINE}`);
});

const SECRETS = ['90000 00000', 'ped@insurer', 'EXP-778899', UIN_VALUE];
const CONTACT_PAGES = [PHONE_LINE, MAIL_LINE, POLICY_NO_LINE, UIN_LINE, PED_LINE, ...OTHER];

test('contact and identifier: never returned by retrieval', async () => {
  const question = 'What are the rules for pre-existing disease claims under this product?';
  for (const mode of ['ranked', 'floor']) {
    const items = await linesOf(packOf(CONTACT_PAGES), question, { mode, limit: 60 });
    for (const item of items) for (const value of SECRETS) assert.equal(item.line.includes(value), false, `${mode} returned ${value}`);
  }
});

test('contact and identifier: never in the model input after expansion', async () => {
  for (const question of ['What are the rules for pre-existing disease claims under this product?', LAY_QUESTION]) {
    const chat = chatOver(CONTACT_PAGES);
    await chat.ask(question);
    const prompts = chat.sent.join('\n');
    assert.ok(prompts.includes(PED_LINE), `the model was called with the wording line for: ${question}`);
    for (const value of SECRETS) assert.equal(prompts.includes(value), false, `model input held ${value}`);
  }
});

// Household B asks on household A's holding, or on its own holding. Own ports, same wiring as the offline harness; only the link decides which pack B reads.
function createOtherHouseholdChat({ mode, mayReadFacts, holdingId, links, packs }) {
  const sent = [];
  const env = { ...MODEL_ENV };
  const rows = new Map(Object.entries(packs).map(([version, body]) => [packCacheKey('pages', version), { body, signature: signatureFor(body) }]));
  const holdingRepository = {
    async getHolding() { return { id: holdingId, documentId: 'doc-recall' }; },
    async confirmedNames() { return new Map(); },
    async currentMemory() { return []; },
    async ownFactSources() { return new Map(); },
    async listConflicts() { return []; },
    async linkedDocuments() { return []; },
    async readableDocuments({ documentIds }) { return new Set(documentIds); },
  };
  const gateway = mode === 'off' ? null : createChatModelGateway({
    env, router: createModelRouter({ env }), providerCalls: null, budgetFor: createHouseholdDayBudget({ maxUsd: 1000 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }), createAgent: stubAgent(mode, sent),
  });
  const service = createChatV1Service({
    chatRepository: {
      async getThread() { return { id: 'thread-recall', householdId: 'hh-other-b', holdingId }; },
      async mayReadHoldingFacts() { return mayReadFacts; },
      async recentTurns() { return []; },
      async appendExchange() { return { assistantTurnId: 'turn-recall' }; },
    },
    holdingRepository, chunks: { async search() { return []; } }, clauses: { async searchClauses() { return []; } },
    database: {
      async many(sql) { return /'uploaded'/.test(sql) ? [] : /case_id = \?/.test(sql) ? [{ id: 'doc-recall' }] : [{ id: holdingId }]; },
      async one() { return { case_id: 'case-recall' }; },
    },
    memory: { async ensureDocumentClauses() {}, async embedQuery() { return null; } },
    providerConsent: { async resolve() { return 'grant-recall'; }, async require() {} },
    gateway,
    insurerWording: createInsurerWording({ fssHandoffs: { async linkFor(id) { return links[id] ?? null; } }, referenceCache: { async get(key) { return rows.get(key) ?? null; } }, holdingRepository }),
    fssHandoff: { async expedite() { return 'off'; } }, loadKnownIdentifiers: async () => [], env,
  });
  return {
    sent,
    async ask(message) {
      const events = [];
      const run = await service.startTurn({ principal: { adultId: 'adult-recall-b' }, threadId: 'thread-recall', body: { message } });
      await run.run((event, data) => events.push([event, data]));
      return events.find(([event]) => event === 'answer')?.[1] ?? null;
    },
  };
}

test("non-owner: B on A's holding gets none of A's wording", async () => {
  const links = { [HOLDING]: { householdId: HOUSEHOLD, versionId: VERSION } };
  for (const mayReadFacts of [false, true]) {
    for (const mode of ['off', 'cite']) {
      const chat = createOtherHouseholdChat({ mode, mayReadFacts, holdingId: HOLDING, links, packs: { [VERSION]: packOf([PED_LINE, ...OTHER]) } });
      const answer = await chat.ask(LAY_QUESTION);
      assert.ok(answer, `no answer event (mayReadFacts=${mayReadFacts}, mode=${mode})`);
      const everything = `${JSON.stringify(answer)}\n${chat.sent.join('\n')}`;
      assert.equal(everything.includes(PED_LINE), false, `A line reached B (mayReadFacts=${mayReadFacts}, mode=${mode})`);
      assert.equal(everything.includes('pre-existing disease and its direct'), false);
    }
  }
});

test("non-owner: B on its own holding never sees A's line", async () => {
  const OTHER_VERSION = 'ver_recall_b';
  const OTHER_LINE = 'Knee replacement under the plan of the other household is covered after 12 months of cover.';
  const chat = createOtherHouseholdChat({
    mode: 'cite', mayReadFacts: true, holdingId: 'hold-recall-b',
    links: { 'hold-recall-b': { householdId: 'hh-other-b', versionId: OTHER_VERSION } },
    packs: { [VERSION]: packOf([PED_LINE, ...OTHER]), [OTHER_VERSION]: packOf([OTHER_LINE], OTHER_VERSION) },
  });
  const answer = await chat.ask('Is knee replacement covered, and is my diabetes I had before buying covered?');
  assert.ok(answer);
  const everything = `${JSON.stringify(answer)}\n${chat.sent.join('\n')}`;
  for (const aText of [PED_LINE, 'ver_recall_a', 'Room rent is limited']) assert.equal(everything.includes(aText), false, `A material reached B: ${aText}`);
});

test('lay term: payment, porting and reimbursement phrasings gain no pre-existing, grace or refund words', () => {
  for (const ask of ['Do I have to pay before the policy starts?', 'What documents do I have to submit before joining?', 'I already have another policy, can I port?',
    'Can I get money back for my hospital bill?', 'Can I claim after paying the premium?', 'How long after I pay premium does cover start?',
    'What is my phone number?', 'Should I call a doctor?']) {
    const extra = expandLay(ask);
    for (const term of ['pre-existing', 'grace', 'refund']) assert.equal(extra.includes(term), false, `${ask} -> ${extra}`);
  }
  assert.equal(expandLay('Is my diabetes I had before buying covered?'), 'pre-existing disease');
  assert.equal(expandLay('Will I get my money back if I stop the policy?'), 'cancellation refund premium');
  assert.equal(expandLay('I forgot to pay the premium on the due date, what now?'), 'grace period');
});
