// A8 T3b (#844): behind CHAT_MULTI_POLICY_ENABLED a model answer is not served when it cites a policy the turn is not about, or
// cites several policies without saying which is which. Synthetic policies, offline ports and a local citing stub.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';
import { guardTurnAnswer } from '../src/backend/services/chat-answer-card.js';
import { turnOutcome } from '../src/backend/services/chat-turn-outcome.js';
import { createChatV1Service } from '../src/backend/services/chat-v1-service.js';
import { markHouseholdIdentifiers } from '../src/features/ai-analysis/privacy-evidence-gate.js';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';

const HOLDINGS = {
  'hold-a': { productName: 'Zentiva Care Shield', insurerName: 'HDFC ERGO', facts: [
    { factKey: 'copay_percent', value: { bp: 2000 }, page: 1, quote: 'Co-payment: 20%' }, { factKey: 'room_rent_text', value: { text: 'Single private room' }, page: 1, quote: 'Room rent: Single private room' }],
    wording: ['Maternity expenses are excluded under this policy.', 'Ambulance charges are payable up to Rs 2,000 per hospitalisation.', 'Bariatric surgery is excluded.'] },
  'hold-b': { productName: 'Morvane Health Plus', insurerName: 'Star Health', facts: [
    { factKey: 'room_rent_text', value: { text: 'No capping on room rent' }, page: 1, quote: 'Room rent: No capping on room rent' }],
    wording: ['Maternity expenses are covered up to Rs 50,000 after a waiting period of 9 months.', 'Ambulance charges are payable up to Rs 5,000 per hospitalisation.', 'Bariatric surgery is covered for a body mass index of 40 or above.'] },
};
const suffix = id => id.slice(-1);
const packOf = id => ({
  packVersion: 'e'.repeat(64), product: { productId: `prod_${suffix(id)}`, productName: HOLDINGS[id].productName, insurerName: HOLDINGS[id].insurerName },
  version: { versionId: `ver_${suffix(id)}`, termState: 'matched' },
  documents: [{ documentId: `doc_${suffix(id)}`, sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }],
  chunks: [{ id: `doc_${suffix(id)}:p1:c0`, documentId: `doc_${suffix(id)}`, pageNumber: 1, text: HOLDINGS[id].wording.join('\n') }],
});
const household = (holdingIds, env = {}) => ({
  holdingIds,
  linkedPacks: Object.fromEntries(holdingIds.map(id => [id, packOf(id)])),
  factsByHolding: Object.fromEntries(holdingIds.map(id => [id, HOLDINGS[id].facts])),
  confirmedNames: Object.fromEntries(holdingIds.map(id => [id, { insurerName: HOLDINGS[id].insurerName, productName: HOLDINGS[id].productName }])),
  clauseDocumentByHolding: Object.fromEntries(holdingIds.map(id => [id, `doc_${suffix(id)}`])),
  ownFacts: [], ownClauses: [], env: { ...PROFILES['prod-2026-12-07'], ...env },
});
const BOTH = ['hold-a', 'hold-b'];
const ON = { CHAT_MULTI_POLICY_ENABLED: 'true' };

const line = holdingId => ({ documentId: `doc_${suffix(holdingId)}`, page: 1, ref: `ref-${holdingId}`, text: 'Ambulance charges are payable up to Rs 2,000 per hospitalisation.', tier: 'own_pdf', holdingId });
const fact = holdingId => ({ factId: `fact-${holdingId}`, factKey: 'copay_percent', status: 'extracted_unverified', tier: 'own_pdf', page: 1, quote: 'Co-payment: 20%', valueText: '20%', notConfirmed: false, holdingId });
const turn = (wording, facts = []) => ({ status: 'evidence_found', text: 'Ambulance charges are payable up to Rs 2,000.', wording, facts });

test('no holding scope: the guard behaves as before', () => {
  for (const sample of [turn([line('hold-a')]), turn([line('hold-b')]), turn([], [fact('hold-a')])]) {
    assert.deepEqual(guardTurnAnswer(sample, { holdingScope: null }), guardTurnAnswer(sample));
    assert.deepEqual(guardTurnAnswer(sample, { holdingScope: [] }), guardTurnAnswer(sample));
  }
});

test('a fact or wording line of another policy drops the answer', () => {
  for (const sample of [turn([line('hold-a')], [fact('hold-b')]), turn([line('hold-b')])]) {
    const result = guardTurnAnswer(sample, { holdingScope: ['hold-a'] });
    assert.equal(result.released, false);
    assert.deepEqual(result.failedChecks, ['holding_scope']);
    assert.equal(result.card.verdict, 'unknown');
  }
});

test('evidence of the named policy only is released unchanged', () => {
  const sample = turn([line('hold-a')]);
  const result = guardTurnAnswer(sample, { holdingScope: ['hold-a'] });
  assert.equal(result.released, true);
  assert.deepEqual(result, guardTurnAnswer(sample));
});

test('a cross-policy citation is counted as an uncited model answer', () => {
  assert.equal(turnOutcome({ model: { failed: 'cross_holding_citation' } }).kind, 'model_uncited');
});

// Cites the first slot that carries each wanted phrase and writes the given answer.
const citing = (phrases, answer) => settings => ({
  async generate({ prompt }) {
    if (/canonical_question/.test(String(settings.instructions))) return { output: { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] }, totalUsage: { inputTokens: 50, outputTokens: 10 } };
    const slots = parseRenderedReference(prompt).payload.facts ?? [];
    const factsUsed = phrases.map(phrase => slots.find(slot => String(slot.value).includes(phrase))?.fact_id ?? 'not-sent');
    return { output: { status: 'extracted_unverified', headline: 'Answer from the documents.', member: null, evidence: [], answer, factsUsed }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
  },
});
const HDFC_LINE = 'up to Rs 2,000 per';
const STAR_LINE = 'up to Rs 5,000 per';
const COMPARE = 'Compare ambulance cover across my policies.';
const askCiting = async (env, holdingIds, phrases, answer, question) => (await createOfflineChat({ ...household(holdingIds, env), mode: 'cite', agent: citing(phrases, answer), taskAware: true }).ask(question)).answer;
const UNTAGGED = 'Ambulance charges are payable up to Rs 2,000 and Rs 5,000 per hospitalisation.';
const TAGGED = 'Zentiva Care Shield: ambulance charges up to Rs 2,000. Morvane Health Plus: ambulance charges up to Rs 5,000.';

// Round 4 (#844): over two policies code answers and model prose is never served, named or not; one quote per policy, each with its own figure only, then the fixed closing sentence.
const assertCodeLines = (answer, prose) => {
  assert.equal(answer.answer_source, 'deterministic', answer.answer);
  assert.ok(!answer.answer.includes(prose), answer.answer);
  for (const [name, own, other] of [['Zentiva Care Shield', '2,000', '5,000'], ['Morvane Health Plus', '5,000', '2,000']]) {
    const lines = answer.answer.split('\n').filter(line => line.startsWith(`${name}: `));
    assert.equal(lines.length, 2, answer.answer);
    assert.equal(lines[1], `${name}: Other lines in the wording may change this.`);
    assert.ok(lines[0].includes(own) && !lines[0].includes(other), lines[0]);
  }
};

test('two policies cited without their names: the code answer is served', async () => {
  const code = await createOfflineChat({ ...household(BOTH, ON), mode: 'failure', taskAware: true }).ask(COMPARE);
  const result = await askCiting(ON, BOTH, [HDFC_LINE, STAR_LINE], UNTAGGED, COMPARE);
  assertCodeLines(result, UNTAGGED);
  assert.equal(result.answer, code.answer.answer);
});

test('two policies cited by name, or one policy cited: the code answer is served, one line per policy', async () => {
  const one = 'Ambulance charges are payable up to Rs 2,000 per hospitalisation.';
  assertCodeLines(await askCiting(ON, BOTH, [HDFC_LINE, STAR_LINE], TAGGED, COMPARE), TAGGED);
  const single = await askCiting(ON, BOTH, [HDFC_LINE], one, COMPARE);
  assertCodeLines(single, `\n${one}`);
  assert.ok(!single.answer.startsWith(one), single.answer);
});

test('flag off: the untagged cross-policy answer is served as before', async () => {
  assert.equal((await askCiting({}, BOTH, [HDFC_LINE, STAR_LINE], UNTAGGED, COMPARE)).answer_source, 'model');
});

test('a named-policy turn does not serve an answer citing the other policy', async () => {
  const question = 'What is the ambulance limit in my HDFC ERGO plan?';
  const result = await askCiting(ON, BOTH, [STAR_LINE], 'Ambulance charges are payable up to Rs 5,000 per hospitalisation.', question);
  assert.equal(result.answer_source, 'deterministic');
  assert.ok(result.answer.includes('Zentiva Care Shield: "Ambulance charges are payable up to Rs 2,000 per hospitalisation." (policy wording, page 1)'), result.answer);
  assert.ok(!result.answer.includes('Morvane Health Plus'), result.answer);
  assert.ok(!result.answer.includes('5,000'));
});

// The digest path (CHAT_DIGEST_ENABLED) has its own two checks. In-memory ports: one summary line per policy, each naming its holding.
const digestLine = (holdingId, amount) => ({ id: `dl_${holdingId}`, section: 'waiting', sub: 'specific', topic: 'specific_waiting', source: 'own_pdf', documentId: `doc_${suffix(holdingId)}`, holdingId, page: 2,
  quote: `Cataract waiting period is ${amount} months.`, statement: `Cataract waiting period is ${amount} months.`, sourceRef: `op:${holdingId}:0` });
const DIGEST_LINES = [digestLine('hold-a', 24), digestLine('hold-b', 36)];
async function askDigest({ question, cite, answer }) {
  const events = [];
  const service = createChatV1Service({
    chatRepository: { async getThread() { return { id: 't1', householdId: 'h1', holdingId: null }; }, async mayReadHoldingFacts() { return true; }, async recentTurns() { return []; }, async appendExchange() { return { assistantTurnId: 'turn1' }; } },
    holdingRepository: {
      async getHolding({ holdingId }) { return { id: holdingId, documentId: `doc_${suffix(holdingId)}` }; }, async currentMemory() { return []; }, async ownFactSources() { return new Map(); },
      async listConflicts() { return []; }, async linkedDocuments() { return []; }, async readableDocuments() { return new Set(['doc_a', 'doc_b']); },
    },
    chunks: { async search() { return []; } }, clauses: { async searchClauses() { return []; } },
    database: { async many(sql) { return /'uploaded'/.test(sql) ? [] : BOTH.map(id => ({ id })); }, async one() { return { case_id: 'c1' }; } },
    memory: { async embedQuery() { return null; } },
    providerConsent: { async resolve() { return 'grant-1'; }, async require() {} },
    insurerWording: {
      async planNamesFor({ holdingIds }) { return new Map(holdingIds.map(id => [id, { productName: HOLDINGS[id].productName, insurerName: HOLDINGS[id].insurerName }])); },
      async readyFor() { return false; }, async linesFor() { return []; }, async pendingFor() { return false; },
    },
    policyDigests: { async readFor({ holdingIds }) { return { lines: DIGEST_LINES.filter(item => holdingIds.includes(item.holdingId)) }; } },
    gateway: {
      enabled: true,
      async callRouted({ input }) {
        const used = input.payload.facts.filter(slot => cite.some(phrase => String(slot.value).includes(phrase)));
        return { output: { status: 'extracted_unverified', headline: 'Answer from the documents.', answer, member: null, evidence: used.map(slot => ({ fact_id: slot.fact_id, span: cite.find(phrase => String(slot.value).includes(phrase)) })), factsUsed: used.map(slot => slot.fact_id) },
          metadata: { calls: 1, provider: 'anthropic', model: 'm', inputTokens: 10, outputTokens: 10, costUsd: 0.001 }, authorization: { grantId: 'grant-1' } };
      },
    },
    loadKnownIdentifiers: async () => markHouseholdIdentifiers([], { unreadHoldings: 0 }),
    env: { ...PROFILES['prod-2026-12-07'], ...ON, CHAT_DIGEST_ENABLED: 'true' },
    onEvent: event => events.push(event),
  });
  const out = [];
  const run = await service.startTurn({ principal: { adultId: 'a1' }, threadId: 't1', body: { message: question } });
  await run.run((name, data) => out.push([name, data]));
  return { answer: out.find(([name]) => name === 'answer')[1], meta: out.find(([name]) => name === 'meta')[1], events };
}
const scopeDrops = events => events.filter(event => event.event === 'chat_answer_dropped' && event.checks.includes('holding_scope')).length;

test('digest path: two policies cited without their names is dropped', async () => {
  const { meta, events } = await askDigest({ question: 'What is the cataract waiting period?', cite: ['24 months', '36 months'], answer: 'Cataract waiting period is 24 months and 36 months.' });
  assert.equal(scopeDrops(events), 1);
  assert.equal(meta.fallback_reason, 'guard');
});

test('digest path: a named-policy turn citing that policy is served', async () => {
  const { answer, meta, events } = await askDigest({ question: 'What is the cataract waiting period in my HDFC ERGO policy?', cite: ['24 months'], answer: 'Cataract waiting period is 24 months.' });
  assert.equal(scopeDrops(events), 0);
  assert.equal(meta.retrieval_mode, 'digest');
  assert.equal(answer.answer_source, 'model');
});
