import test from 'node:test';
import assert from 'node:assert/strict';
import { packCacheKey, signatureFor } from '../src/backend/services/reference-data-port.js';
import { createInsurerWording } from '../src/backend/services/insurer-wording-service.js';
import { INSURER_MODEL_LABEL } from '../src/backend/services/chat-v1-service.js';
import { createBackendServices } from '../src/backend/services/index.js';
import { ProviderCallRepository } from '../src/backend/repositories/index.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../src/features/ai-analysis/chat-runtime.js';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { createModelRouter } from '../src/integrations/index.js';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { OWN_CLAUSES } from './fixtures/chat-quality/optima-like-pack.mjs';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { V6_FIELDS } from './support/chat-v6-fields.mjs';

// Issue #263: in a household-wide chat turn over two or more linked policies, every model slot is labelled with the public catalogue plan name
// of the holding it came from (the product name of the cached FSS pack), a neutral letter label when that name is missing or unsafe, and never
// with the sealed or user-typed plan name. Earlier assistant turns that print the sealed name are stubbed before they reach a model.
// Rows R1-R17 of the architect's decisions file. Synthetic names only. The pure-unit rows import the new modules lazily, so on code that
// lacks them only those rows fail, not the whole file.

const SEALED_INSURER = 'Qorvex Mutual';
const SEALED_PLAN = 'Quillon Family Saver Custom';
const TYPED_PLAN = 'Brindle Typed Plan';
const NAME_A = 'Zentiva Care Shield';
const NAME_B = 'Morvane Health Plus';
const QUESTION = 'Is cataract surgery covered?';
const LINE_A = 'Cataract surgery is covered up to the limit per eye after a two year waiting period.';
const LINE_B = 'Cataract treatment is payable as a day care procedure under this plan.';
const SHARED_LINE = LINE_A;
const FILLER = [
  'Ambulance charges are reimbursed for road transport to the nearest network hospital.',
  'Dental treatment is excluded unless it follows an accident that needs surgery.',
  'The insurer reviews each proposal and may ask for a medical examination first.',
  'Maternity expenses are payable after a waiting period stated in the wording.',
  'Organ donor expenses are covered when the recipient is an insured person.',
  'Domiciliary treatment is covered when the patient cannot be moved to a hospital.',
];
const PLAN_CARRIER = `- From the plan you confirmed: ${SEALED_INSURER} - ${SEALED_PLAN}.`;
const MEMORY_CARRIER = `Insurer: ${SEALED_INSURER}. Product: ${SEALED_PLAN}. UIN: ABCHLIP12345V012021. Policy number: ****1234. Status: ready`;
const STUB = 'Answered from the plan details the owner confirmed.';

const packOf = (key, productName, pageText) => ({
  packVersion: 'e'.repeat(64), product: { productId: `prod_i263_${key}`, productName },
  version: { versionId: `ver_i263_${key}` },
  documents: [{ documentId: `doc_i263_${key}`, sha256: 'd'.repeat(64), pages: [1, 2].map(pageNumber => ({ pageNumber, pageSha256: 'a'.repeat(64) })) }],
  chunks: [pageText, FILLER.join('\n')].map((text, i) => ({ id: `doc_i263_${key}:p${i + 1}:c0`, documentId: `doc_i263_${key}`, pageNumber: i + 1, text })),
});
const packs = ({ nameA = NAME_A, nameB = NAME_B, lineA = LINE_A, lineB = LINE_B } = {}) => ({ 'hold-a': packOf('a', nameA, lineA), 'hold-b': packOf('b', nameB, lineB) });
const SEALED = { 'hold-a': { insurerName: SEALED_INSURER, productName: SEALED_PLAN }, 'hold-b': { insurerName: SEALED_INSURER, productName: TYPED_PLAN } };

const chatOver = (options = {}) => createOfflineChat({ mode: 'cite', taskAware: true, ownFacts: [], ownClauses: [], holdingIds: ['hold-a', 'hold-b'], linkedPacks: packs(), ...options });
async function runTurn(options = {}, question = QUESTION) {
  const chat = chatOver(options);
  const { answer, error } = await chat.ask(question);
  return { sent: chat.sent, answer, error };
}
// The slots of every model prompt that carries them (the router prompt has none).
const slotsOf = sent => sent.flatMap((text) => {
  try { return parseRenderedReference(text.slice(text.indexOf('<reference trust="untrusted-data">'))).payload.facts ?? []; } catch { return []; }
});
const labelOfLine = (sent, line) => {
  const slot = slotsOf(sent).find(fact => String(fact.value).includes(line));
  assert.ok(slot, `a slot holds: ${line}`);
  return slot.label;
};
const neverSent = (sent, ...values) => { for (const value of values) for (const text of sent) assert.ok(!text.includes(value), `not sent: ${value}`); };

test('R1: each insurer line is labelled with the catalogue plan name of its own holding', async () => {
  const { sent } = await runTurn();
  const labelA = labelOfLine(sent, LINE_A);
  const labelB = labelOfLine(sent, LINE_B);
  assert.ok(labelA.includes(`[plan: ${NAME_A}]`), labelA);
  assert.ok(labelB.includes(`[plan: ${NAME_B}]`), labelB);
  assert.ok(labelA.includes(INSURER_MODEL_LABEL) && labelB.includes(INSURER_MODEL_LABEL));
});

test('R2: sealed and typed plan names never reach a prompt, and the tags stay', async () => {
  const { sent } = await runTurn({ confirmedNames: SEALED });
  neverSent(sent, 'Quillon', 'Brindle', 'Qorvex');
  assert.ok(labelOfLine(sent, LINE_A).includes(`[plan: ${NAME_A}]`));
  assert.ok(labelOfLine(sent, LINE_B).includes(`[plan: ${NAME_B}]`));
});

test('R3: a pack with no product name falls back to the neutral letter label', async () => {
  const { sent } = await runTurn({ linkedPacks: { ...packs(), 'hold-b': packOf('b', null, LINE_B) }, confirmedNames: SEALED });
  assert.ok(labelOfLine(sent, LINE_B).includes('[plan: Policy B]'));
  assert.ok(labelOfLine(sent, LINE_A).includes(`[plan: ${NAME_A}]`));
  neverSent(sent, 'Brindle');
});

test('R4: a holding without a linked pack gets no sealed name', async () => {
  const { sent } = await runTurn({ holdingIds: ['hold-a', 'hold-b', 'hold-c'], confirmedNames: { 'hold-c': { insurerName: SEALED_INSURER, productName: TYPED_PLAN } } });
  assert.ok(labelOfLine(sent, LINE_A).includes(`[plan: ${NAME_A}]`));
  assert.ok(labelOfLine(sent, LINE_B).includes(`[plan: ${NAME_B}]`));
  neverSent(sent, 'Brindle', 'Qorvex');
});

test('R5: a catalogue name with a digit stays neutral', async () => {
  const { sent } = await runTurn({ linkedPacks: packs({ nameA: 'Zentiva Care 2.0' }) });
  assert.ok(labelOfLine(sent, LINE_A).includes('[plan: Policy A]'));
  neverSent(sent, 'Zentiva Care 2.0');
});

test('R6: unsafe catalogue names stay neutral', async () => {
  for (const name of ['Zentiva <b>Care</b>', 'Zentiva [Care]', 'x'.repeat(81), 'Zentiva care@example.com']) {
    const { sent } = await runTurn({ linkedPacks: packs({ nameA: name }) });
    assert.ok(labelOfLine(sent, LINE_A).includes('[plan: Policy A]'), name);
    neverSent(sent, name);
  }
});

test('R7: two holdings with the same catalogue name get their letter added', async () => {
  const { sent } = await runTurn({ linkedPacks: packs({ nameA: NAME_A, nameB: NAME_A }) });
  assert.ok(labelOfLine(sent, LINE_A).includes(`[plan: ${NAME_A} (Policy A)]`));
  assert.ok(labelOfLine(sent, LINE_B).includes(`[plan: ${NAME_A} (Policy B)]`));
});

test('R8: a single holding sends no plan tag (a) thread-bound, (b) household-wide over one holding', async () => {
  const bound = createOfflineChat({ mode: 'cite', taskAware: true, ownFacts: [], ownClauses: [] });
  await bound.ask(QUESTION);
  assert.ok(bound.sent.length > 0);
  neverSent(bound.sent, '[plan: ');
  const wide = createOfflineChat({ mode: 'cite', taskAware: true, ownFacts: [], ownClauses: [], holdingIds: ['hold-quality'] });
  await wide.ask(QUESTION);
  assert.ok(wide.sent.length > 0);
  neverSent(wide.sent, '[plan: ');
});

// Two linked packs that print the same sentence on different documents.
const sharedPacks = () => packs({ lineA: SHARED_LINE, lineB: `${SHARED_LINE}\n${LINE_B}` });
test('R9 unit: a sentence printed in two packs is kept once and names both holders, in ranked and floor mode; one holding gets no field', async () => {
  const bodies = { ver_i263_a: sharedPacks()['hold-a'], ver_i263_b: sharedPacks()['hold-b'] };
  const versionOf = { 'hold-a': 'ver_i263_a', 'hold-b': 'ver_i263_b' };
  const wording = createInsurerWording({
    fssHandoffs: { linkFor: async holdingId => (versionOf[holdingId] ? { householdId: 'hh-1', versionId: versionOf[holdingId] } : null) },
    referenceCache: { get: async key => { const id = Object.keys(bodies).find(versionId => key === packCacheKey('pages', versionId)); return id ? { body: bodies[id], signature: signatureFor(bodies[id]) } : null; } },
    holdingRepository: { getHolding: async () => ({ documentId: 'd1' }), readableDocuments: async () => new Set(['d1']) },
  });
  for (const mode of ['ranked', 'floor']) {
    const out = await wording.linesFor({ householdId: 'hh-1', holdingIds: ['hold-a', 'hold-b'], question: QUESTION, limit: 24, mode });
    const shared = out.filter(item => item.line === SHARED_LINE);
    assert.equal(shared.length, 1, mode);
    assert.equal(shared[0].holdingId, 'hold-a', mode);
    assert.deepEqual(shared[0].alsoHoldingIds, ['hold-b'], mode);
  }
  const single = createInsurerWording({
    fssHandoffs: { linkFor: async () => ({ householdId: 'hh-1', versionId: 'ver_i263_a' }) },
    referenceCache: { get: async () => { const body = packOf('a', NAME_A, `${SHARED_LINE}\n${FILLER[0]}`); body.chunks.push({ id: 'doc_i263_a:p3:c0', documentId: 'doc_i263_a', pageNumber: 3, text: SHARED_LINE }); return { body, signature: signatureFor(body) }; } },
    holdingRepository: { getHolding: async () => ({ documentId: 'd1' }), readableDocuments: async () => new Set(['d1']) },
  });
  for (const mode of ['ranked', 'floor']) {
    const out = (await single.linesFor({ householdId: 'hh-1', holdingIds: ['hold-a'], question: QUESTION, limit: 24, mode })).filter(item => item.line === SHARED_LINE);
    assert.equal(out.length, 1, mode);
    assert.equal(Object.hasOwn(out[0], 'alsoHoldingIds'), false, mode);
  }
});

test('R9 service: a shared sentence is labelled with both plans', async () => {
  const { sent } = await runTurn({ linkedPacks: sharedPacks() });
  assert.ok(labelOfLine(sent, SHARED_LINE).includes(`[plan: ${NAME_A}; ${NAME_B}]`));
});

test('R10: sealed-name carriers in history are stubbed before the model (fails on base)', async () => {
  const carriers = [
    [PLAN_CARRIER, ['Quillon', 'Qorvex']],
    [MEMORY_CARRIER, ['Quillon', 'ABCHLIP12345V012021']],
  ];
  for (const [text, forbidden] of carriers) {
    const history = [{ role: 'user', text: 'Which insurer do I have?' }, { role: 'assistant', text, answerSource: 'deterministic' }];
    const { sent } = await runTurn({ history });
    neverSent(sent, ...forbidden);
    assert.ok(sent.some(entry => entry.includes(STUB)), 'the stub reaches the answer prompt');
  }
});

test('R11: ordinary assistant history is kept as it was', async () => {
  const text = 'Room rent is capped at one percent of the sum insured.';
  const { sent } = await runTurn({ history: [{ role: 'user', text: 'What about room rent?' }, { role: 'assistant', text, answerSource: 'deterministic' }] });
  assert.ok(sent.some(entry => entry.includes(text)));
  neverSent(sent, STUB);
});

test('R12: the identity answer still shows the owner the confirmed plan and makes no model call', async () => {
  const { sent, answer } = await runTurn({ confirmedNames: SEALED }, 'Which insurer do I have?');
  assert.ok(JSON.stringify(answer).includes(SEALED_PLAN));
  assert.equal(sent.length, 0, 'no model call');
  neverSent(sent, 'Quillon');
});

test('R13 unit: planNamesFor checks ownership, readability, pack and the 20-holding cap', async () => {
  const packA = packOf('a', NAME_A, LINE_A);
  const body = { ...packA, product: { ...packA.product, insurerName: 'Zentiva General Insurance' } };
  const nullBody = packOf('n', null, LINE_A);
  const build = ({ links, readable = true, bodies = { ver_i263_a: body, ver_i263_n: nullBody }, reads = [] }) => createInsurerWording({
    fssHandoffs: { linkFor: async holdingId => links[holdingId] ?? null },
    referenceCache: { get: async (key) => { reads.push(key); const id = Object.keys(bodies).find(versionId => key === packCacheKey('pages', versionId)); return id ? { body: bodies[id], signature: signatureFor(bodies[id]) } : null; } },
    holdingRepository: { getHolding: async () => ({ documentId: 'd1' }), readableDocuments: async () => new Set(readable ? ['d1'] : []) },
  });
  const own = { householdId: 'hh-1', versionId: 'ver_i263_a' };
  const names = await build({ links: { 'hold-a': own } }).planNamesFor({ householdId: 'hh-1', holdingIds: ['hold-a'] });
  assert.equal(names.get('hold-a').productName, NAME_A);
  assert.equal(names.get('hold-a').insurerName, 'Zentiva General Insurance');
  assert.equal((await build({ links: { 'hold-a': { ...own, householdId: 'hh-other' } } }).planNamesFor({ householdId: 'hh-1', holdingIds: ['hold-a'] })).has('hold-a'), false);
  assert.equal((await build({ links: { 'hold-a': own }, readable: false }).planNamesFor({ householdId: 'hh-1', holdingIds: ['hold-a'] })).has('hold-a'), false);
  assert.equal((await build({ links: { 'hold-a': own }, bodies: {} }).planNamesFor({ householdId: 'hh-1', holdingIds: ['hold-a'] })).has('hold-a'), false);
  const nulled = await build({ links: { 'hold-n': { householdId: 'hh-1', versionId: 'ver_i263_n' } } }).planNamesFor({ householdId: 'hh-1', holdingIds: ['hold-n'] });
  assert.ok(nulled.has('hold-n'));
  assert.equal(nulled.get('hold-n').productName, null);
  assert.equal(nulled.get('hold-n').insurerName, null);
  const numbered = { ...packA, product: { ...packA.product, insurerName: 42 } };
  const nonText = await build({ links: { 'hold-a': own }, bodies: { ver_i263_a: numbered } }).planNamesFor({ householdId: 'hh-1', holdingIds: ['hold-a'] });
  assert.equal(nonText.get('hold-a').insurerName, null);
  const reads = [];
  const many = Array.from({ length: 21 }, (_, i) => `hold-${i}`);
  await build({ links: Object.fromEntries(many.map(id => [id, own])), reads }).planNamesFor({ householdId: 'hh-1', holdingIds: many });
  assert.ok(reads.length <= 20, `reads: ${reads.length}`);
});

test('R14 unit: slotHoldingIds reads the holding of every slot kind', async () => {
  const { slotHoldingIds } = await import('../src/features/insurance-rules/plan-tag.js');
  assert.deepEqual(slotHoldingIds({ fact: { holdingId: 'h1' } }), ['h1']);
  assert.deepEqual(slotHoldingIds({ passage: { scope: 'ida_wording', line: { holdingId: 'h1', alsoHoldingIds: ['h2'] } } }), ['h1', 'h2']);
  assert.deepEqual(slotHoldingIds({ passage: { scope: 'digest_insurer', digestLine: { holdingId: 'h1' } } }), ['h1']);
  assert.deepEqual(slotHoldingIds({ passage: { scope: 'digest_own', digestLine: { holdingId: 'h1' } } }), ['h1']);
  assert.deepEqual(slotHoldingIds({ passage: { holdingId: 'h1' } }), ['h1']);
  assert.deepEqual(slotHoldingIds({ passage: { sourceDocumentId: 'd1' }, documents: [{ holdingId: 'h1', documentId: 'd1' }, { holdingId: 'h2', documentId: 'd2' }] }), ['h1']);
  assert.deepEqual(slotHoldingIds({ passage: { sourceDocumentId: 'd1' }, documents: [{ holdingId: 'h1', documentId: 'd1' }, { holdingId: 'h2', documentId: 'd1' }] }), []);
  assert.deepEqual(slotHoldingIds({}), []);
});

test('R15 unit: planTagsFor builds letters, rejects unsafe names and squashes whitespace', async () => {
  const { planTagsFor, planTagSuffix } = await import('../src/features/insurance-rules/plan-tag.js');
  const pass = () => true;
  assert.equal(planTagsFor({ holdingIds: ['h1'], productNames: new Map([['h1', NAME_A]]), gateUnchanged: pass }).size, 0);
  const ids = Array.from({ length: 20 }, (_, i) => `h${i}`);
  const tags = planTagsFor({ holdingIds: ids, productNames: new Map(), gateUnchanged: pass });
  assert.deepEqual([...tags.values()], Array.from({ length: 20 }, (_, i) => `Policy ${String.fromCharCode(65 + i)}`));
  assert.deepEqual([...planTagsFor({ holdingIds: ['h1', 'h2'], productNames: new Map([['h1', NAME_A], ['h2', NAME_B]]), gateUnchanged: () => false }).values()], ['Policy A', 'Policy B']);
  assert.equal(planTagsFor({ holdingIds: ['h1', 'h2'], productNames: new Map([['h1', 'Zentiva २']]), gateUnchanged: pass }).get('h1'), 'Policy A');
  assert.equal(planTagsFor({ holdingIds: ['h1', 'h2'], productNames: new Map([['h1', `  Zentiva \n  Care   Shield `]]), gateUnchanged: pass }).get('h1'), NAME_A);
  assert.equal(planTagSuffix(new Map([['h1', 'Policy A'], ['h2', 'Policy B']]), ['h2', 'h1']), ' [plan: Policy A; Policy B]');
  assert.equal(planTagSuffix(new Map([['h1', 'Policy A']]), ['hx']), '');
});

// Two holdings, each with its own document: a clause slot then rests on one holding, so only the owner check keeps the tag off a non-owner prompt.
const CLAUSE_DOCUMENTS = { 'hold-a': 'doc-own-a', 'hold-b': 'doc-own-b' };

test('R17: a non-owner turn gets no plan tag', async () => {
  const { sent } = await runTurn({ mayReadFacts: false, ownClauses: OWN_CLAUSES, clauseDocumentByHolding: CLAUSE_DOCUMENTS }, 'What is the room category?');
  // A non-owner gets no document of the owner's, so there is no clause slot and no model prompt that could carry a tag.
  assert.equal(sent.length, 0, 'no prompt is built from the owner\'s clauses for a non-owner');
});

test('R17 twin: the same setup for the owner does tag its clause slots', async () => {
  const { sent } = await runTurn({ mayReadFacts: true, ownClauses: OWN_CLAUSES, clauseDocumentByHolding: CLAUSE_DOCUMENTS }, 'What is the room category?');
  assert.ok(sent.length >= 1, 'the turn reaches a model');
  assert.ok(sent.some(text => text.includes('[plan: ')), 'the owner prompt carries a plan tag');
});

test('R18 unit: a catalogue name that reads like a neutral label never collides with one', async () => {
  const { planTagsFor } = await import('../src/features/insurance-rules/plan-tag.js');
  const pass = () => true;
  const tags = planTagsFor({ holdingIds: ['h1', 'h2'], productNames: new Map([['h1', null], ['h2', 'Policy A']]), gateUnchanged: pass });
  assert.equal(tags.get('h1'), 'Policy A');
  assert.equal(tags.get('h2'), 'Policy B');
  const spaced = planTagsFor({ holdingIds: ['h1', 'h2'], productNames: new Map([['h2', '  policy   b ']]), gateUnchanged: pass });
  assert.notEqual(spaced.get('h1'), spaced.get('h2'));
  assert.equal(spaced.get('h2'), 'Policy B');
  // A real name that merely starts with the word stays as it is.
  assert.equal(planTagsFor({ holdingIds: ['h1', 'h2'], productNames: new Map([['h1', 'Policy Plus']]), gateUnchanged: pass }).get('h1'), 'Policy Plus');
  // NEL is a line break the squash does not fold: it must be refused, like the other unsafe characters.
  assert.equal(planTagsFor({ holdingIds: ['h1', 'h2'], productNames: new Map([['h1', 'Zentiva\u0085Care']]), gateUnchanged: pass }).get('h1'), 'Policy A');
});

const opts = postgresTestOptions();
const ENV = {
  HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', REFERENCE_DATA_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', MODEL_PROVIDERS: 'anthropic',
  ANTHROPIC_API_KEY: 'test-key-not-real', ANTHROPIC_INPUT_USD_PER_MILLION: '3', ANTHROPIC_OUTPUT_USD_PER_MILLION: '15',
  ANTHROPIC_CLASSIFY_INPUT_USD_PER_MILLION: '1', ANTHROPIC_CLASSIFY_OUTPUT_USD_PER_MILLION: '5',
};

test('R16: with a really sealed profile name, the prompt carries the catalogue name and never the sealed one', opts, async (t) => {
  const fresh = await freshDatabase(t);
  const { db, handle } = fresh;
  const a = await seedWorld(handle.pool, 'a');
  await insert(handle.pool, 'consent_grants', { id: 'cr-a', household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-a-anthropic', consent_grant_id: 'cr-a', resource_type: 'household', action: 'derive', data_category: 'insurance_question', recipient: 'anthropic' });
  await insert(handle.pool, 'consent_scopes', { id: 'scope-a-collect', consent_grant_id: a.consent, resource_type: 'document', action: 'collect', data_category: 'insurance_document' });
  await insert(handle.pool, 'document_uploads', { id: 'document-a2', household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult, consent_grant_id: a.consent });
  await insert(handle.pool, 'policies', { id: 'policy-a2', household_id: a.household });
  const sent = [];
  const gateway = createChatModelGateway({
    env: ENV, router: createModelRouter({ env: ENV }), providerCalls: new ProviderCallRepository(db), budgetFor: createHouseholdDayBudget({ maxUsd: 1 }),
    loadModel: async ({ provider }) => ({ stub: true, provider }),
    createAgent: settings => ({ async generate({ prompt }) { sent.push(`${settings.instructions}\n${prompt}`); return { output: { ...V6_FIELDS, status: 'unknown', answer: 'No model answer.', factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } }; } }),
  });
  const services = createBackendServices(db, { env: ENV, modelGateway: gateway });
  const first = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: a.document, kind: 'retail_health', policyId: a.policy });
  const second = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: 'document-a2', kind: 'retail_health', policyId: 'policy-a2' });
  const sourceVersion = (await handle.pool.query('SELECT source_version FROM document_uploads WHERE id = $1', [a.document])).rows[0].source_version;
  await services.policyProfiles.confirm({ householdId: a.household, documentId: a.document, adultUserId: a.adult, idempotencyKey: 'confirm-key-i263-1',
    statement: Object.freeze({ uin: 'ABCHLIP12345V012021', insurerName: SEALED_INSURER, policyName: SEALED_PLAN, expectedVersion: 0 }) });
  const profile = await services.policyProfiles.get({ householdId: a.household, documentId: a.document, sourceVersion });
  await services.policyHoldings.link({ householdId: a.household, adultId: a.adult, holdingId: first.id, policyProfileId: profile.id });
  await handle.pool.query("UPDATE policy_holdings SET status = 'ready' WHERE id = ANY($1)", [[first.id, second.id]]);
  const bodyA = packOf('a', NAME_A, LINE_A);
  const bodyB = packOf('b', NAME_B, LINE_B);
  await services.fssHandoffs.link({ householdId: a.household, holdingId: first.id, productId: 'prod_i263_a', versionId: 'ver_i263_a', matchedBy: 'uin', confidence: 'high' });
  await services.fssHandoffs.link({ householdId: a.household, holdingId: second.id, productId: 'prod_i263_b', versionId: 'ver_i263_b', matchedBy: 'uin', confidence: 'high' });
  for (const [versionId, body] of [['ver_i263_a', bodyA], ['ver_i263_b', bodyB]]) await services.referenceCache.put({ key: packCacheKey('pages', versionId), body, signature: signatureFor(body) });
  const thread = (await services.chatV1.createThread({ principal: { adultId: a.adult }, body: { household_id: a.household } })).thread;
  const run = await services.chatV1.startTurn({ principal: { adultId: a.adult }, threadId: thread.id, body: { message: QUESTION } });
  await run.run(() => {});
  assert.ok(sent.some(text => text.includes(`[plan: ${NAME_A}`)), 'a prompt carries the catalogue plan name');
  neverSent(sent, 'Quillon', 'Qorvex');
});
