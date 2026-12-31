// Shared household and port builders of the KNO-353 seal tests: synthetic policies, offline ports and local stubs only.
import assert from 'node:assert/strict';
import { createOfflineChat } from '../../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../../scripts/live-run/v08-offline.mjs';
import { createChatV1Service, holdingsOfWordingDocuments } from '../../src/backend/services/chat-v1-service.js';
import { markHouseholdIdentifiers } from '../../src/features/ai-analysis/privacy-evidence-gate.js';

const POLICIES = {
  K: { name: 'Karvi Shield Plus', insurer: 'Quorel General', sumMinor: 50_000_000, ambulance: '1,500', maternity: '11,000' },
  M: { name: 'Morvane Health Plus', insurer: 'Vantrel Assurance', sumMinor: 100_000_000, ambulance: '2,500', maternity: '22,000' },
  N: { name: 'Nirmaya Delta Care', insurer: 'Ombrex Insurance', sumMinor: 70_000_000, ambulance: '3,500', maternity: '33,000' },
  S: { name: 'Selvane Family Cover', insurer: 'Tarnis Health', sumMinor: 30_000_000, ambulance: '4,500', maternity: '44,000' },
  L: { name: 'Lumora Secure', insurer: 'Pellivar General', sumMinor: 150_000_000, ambulance: '5,500', maternity: '55,000' },
  D: { name: 'Dhruvika Arogya', insurer: 'Yostrel Insurance', sumMinor: 200_000_000, ambulance: '6,500', maternity: '66,000' },
  R: { name: 'Ravuna Protect', insurer: 'Cindrel Assurance', sumMinor: 40_000_000, ambulance: '7,500', maternity: '77,000' },
};
// One-word plan names, which are also everyday words.
Object.assign(POLICIES, {
  Z: { name: 'Life', insurer: 'Tarnis Health', sumMinor: 30_000_000, ambulance: '4,500', maternity: '44,000' },
  G: { name: 'Gold', insurer: 'Pellivar General', sumMinor: 60_000_000, ambulance: '5,500', maternity: '55,000' },
  V: { name: 'Nova', insurer: 'Ombrex Insurance', sumMinor: 80_000_000, ambulance: '1,200', maternity: '11,500' },
  Y: { name: 'Day', insurer: 'Quorel General', sumMinor: 90_000_000, ambulance: '2,200', maternity: '21,500' },
  E: { name: 'Zenith', insurer: 'Vantrel Assurance', sumMinor: 100_000_000, ambulance: '3,200', maternity: '31,500' },
  C: { name: 'Care', insurer: 'Tarnis Health', sumMinor: 110_000_000, ambulance: '4,200', maternity: '41,500' },
  A: { name: 'Anchor', insurer: 'Cindrel Assurance', sumMinor: 120_000_000, ambulance: '5,200', maternity: '51,500' },
  H: { name: 'Home', insurer: 'Yostrel Insurance', sumMinor: 130_000_000, ambulance: '6,200', maternity: '61,500' },
  T: { name: 'Sathi', insurer: 'Quorel General', sumMinor: 140_000_000, ambulance: '7,200', maternity: '71,500' },
  U: { name: 'Shield', insurer: 'Vantrel Assurance', sumMinor: 160_000_000, ambulance: '9,200', maternity: '91,500' },
  B: { name: 'Aaram', insurer: 'Vantrel Assurance', sumMinor: 150_000_000, ambulance: '8,200', maternity: '81,500' },
});
// Two plans whose files lie in one case.
Object.assign(POLICIES, {
  P: { name: 'Prithvi Suraksha', insurer: 'Quorel General', sumMinor: 50_000_000, ambulance: '1,700', maternity: '33,700' },
  F: { name: 'Tarang Family', insurer: 'Vantrel Assurance', sumMinor: 90_000_000, ambulance: '2,900', maternity: '66,500' },
});
const C = '2026-12-31T06:00:00Z';
const ENV = { ...PROFILES['prod-2026-12-07'], CHAT_MULTI_POLICY_ENABLED: 'true' };
const MODES = { off: { mode: 'off' }, cite: { mode: 'cite', taskAware: true } };

const fact = (factKey, value, extra = {}) => ({ factKey, value, page: 1, quote: factKey.replaceAll('_', ' '), ...extra });
const run = fact('policy_period', { startIso: '2026-06-01', endIso: '2027-05-31' });
const ended = day => fact('policy_period', { startIso: '2024-01-01', endIso: day });
const money = amountMinor => fact('sum_insured', { amountMinor });
const sumOf = id => money(POLICIES[id].sumMinor);
const amb = id => `Ambulance charges are payable up to Rs ${POLICIES[id].ambulance} per hospitalisation.`;
const mat = id => `Maternity expenses are covered up to Rs ${POLICIES[id].maternity} under this policy.`;

const limitOf = id => fact('ambulance_limit', { amountMinor: Number(POLICIES[id].ambulance.replace(',', '')) * 100 });

const holdingId = id => `hold-${id.toLowerCase()}`;
const packOf = (id, wording) => ({
  packVersion: 'e'.repeat(64), product: { productId: `prod_${id.toLowerCase()}`, productName: POLICIES[id].name, insurerName: POLICIES[id].insurer },
  version: { versionId: `ver_${id.toLowerCase()}`, termState: 'matched' },
  documents: [{ documentId: `doc_${id.toLowerCase()}`, sha256: 'd'.repeat(64), pages: [{ pageNumber: 1, pageSha256: 'a'.repeat(64) }] }],
  chunks: [{ id: `doc_${id.toLowerCase()}:p1:c0`, documentId: `doc_${id.toLowerCase()}`, pageNumber: 1, text: wording(id) }],
});
// One household: `held` is { [policy id]: fact[] } in holding order. `only` cuts it to some policies (the twin of a row).
const home = (held, { wording = amb, mode = 'off', only = null, ...options } = {}) => {
  const ids = Object.keys(held);
  const by = (list, value) => Object.fromEntries(list.map(id => [holdingId(id), value(id)]));
  const named = ids.filter(id => POLICIES[id]);
  return {
    holdingIds: (only ?? ids).map(holdingId), linkedPacks: by(named, id => packOf(id, wording)), factsByHolding: by(ids, id => held[id]),
    confirmedNames: by(named, id => ({ insurerName: POLICIES[id].insurer, productName: POLICIES[id].name })), clauseDocumentByHolding: by(ids, id => `doc_${id.toLowerCase()}`),
    ownFacts: [], ownClauses: [], clock: C, env: ENV, ...MODES[mode], ...options,
  };
};
async function ask(spec, question, procedure = null) {
  const exchanges = [];
  const logged = [];
  const chat = createOfflineChat({ ...spec, exchanges, onEvent: event => logged.push(event) });
  const { answer, events, error } = await chat.ask(question, procedure ? { procedure } : {});
  return { answer, events, error, exchanges, logged, sent: chat.sent, calls: chat.sent.length, text: answer?.answer ?? '', shown: JSON.stringify([answer?.answer, answer?.card]) };
}

// A person and a mother with declared diabetes, both on every policy.
const family = ids => ({
  members: [{ id: 'm-self', relationship: 'self', display_name: 'Ravi Verma' }, { id: 'm-mother', relationship: 'mother', display_name: 'Sunita Verma' }],
  rowsByHolding: Object.fromEntries(ids.map(id => [holdingId(id), ['self', 'mother'].map((relation, index) => ({ id: `row-${id}-${relation}`, holdingId: holdingId(id), memberId: `m-${relation}`, state: 'confirmed', page: 1 + index, insuredSince: null, listedConditions: null }))])),
  declarations: [{ id: 'decl-mother', memberId: 'm-mother', kind: 'pre_existing_disease', label: 'Diabetes Mellitus', declaredToInsurer: true }],
  memoryFacts: { async listCurrent() { return { facts: [] }; } },
});

const LEFT = (tag, date, running) => `${tag} is not used in this answer: the document I read says it ended on ${date}. If you renewed it, add the new policy document. This answer is about ${running}.`;
const ENDED = (tag, date) => `${tag} has ended: the document I read says it ended on ${date}.`;
const lineIn = (input, part) => input.payload.facts.find(slot => String(slot.value).includes(part))?.fact_id;
const said = (answer, factsUsed) => ({ status: 'extracted_unverified', headline: answer, answer, member: null, evidence: [], factsUsed });
async function askPorts({ held, question, env = {}, digest = null, history = [], traces = {}, reply = () => ({}), wording = null, insurers = {}, siblings = [], clauseTexts = {}, linked = {}, unnamed = false, stray = [], onlyWording = null, failing = [], calls = [], cases = {}, passages = null }) {
  const read = [];
  const inputs = [];
  const logged = [];
  const stored = [];
  // `cases` ({ [document id]: case id }): the case of a document; every other one is in the same case, c1.
  const caseOf = id => cases[id] ?? 'c1';
  const ids = Object.keys(held).map(holdingId);
  const policyOf = id => id.slice(-1).toUpperCase();
  const digestLine = id => ({ id: `dl_${id}`, section: 'waiting', sub: 'specific', topic: digest.topic, source: 'own_pdf', documentId: `doc_${id}`, holdingId: id, page: 2, quote: digest.quote, statement: digest.quote, sourceRef: `op:${id}:0` });
  const service = createChatV1Service({
    chatRepository: {
      async getThread() { return { id: 't1', householdId: 'h1', holdingId: null }; }, async mayReadHoldingFacts() { return true; }, async appendExchange(turn) { stored.push(turn); return { assistantTurnId: 'turn1' }; },
      async recentTurns() { return history; },
      async trace({ turnId }) { if (traces[turnId] === 'unreadable') throw new Error('trace'); return traces[turnId] ? { holdingIds: traces[turnId], chunkIds: [] } : null; },
    },
    holdingRepository: {
      async getHolding({ holdingId: id }) { return { id, documentId: `doc_${id}` }; }, async ownFactSources({ rows }) { return new Map(rows.map(row => [row.id, { documentId: `doc_${row.id.split('-').slice(0, 2).join('-')}`, page: 1, quote: Number.isFinite(row.value?.amountMinor) ? `Amount: Rs ${(row.value.amountMinor / 100).toLocaleString('en-IN')}` : 'As printed' }])); }, async listConflicts() { return []; },
      async linkedDocuments({ holdingId: id }) { return (linked[policyOf(id)] ?? []).map(documentId => ({ documentId })); }, async holdingDocument() { return { documentKind: 'policy_schedule' }; },
      async readableDocuments({ documentIds }) { return new Set(documentIds); },
      async currentMemory({ holdingId: id }) { return held[policyOf(id)].map((item, index) => ({ id: `${id}-${index}`, factKey: item.factKey, tier: 'own_pdf', scopeKey: '', status: item.status ?? 'extracted_unverified', value: item.value, alternatives: item.alternatives ?? [], captureMethod: 'document', resolvesFactIds: [] })); },
    },
    // `passages`: what the vector search returns; without it nothing is embedded.
    chunks: { async search() { return passages ?? []; } },
    clauses: { async searchClauses({ documentIds, limit, query }) { calls.push({documentIds,query}); if (documentIds.some(id => failing.includes(id))) throw new Error("search down"); return Object.keys(clauseTexts).filter(id => documentIds.includes(id)).slice(0, limit).map(id => ({ clauseId: `clause-${id}`, documentId: id, page: 1, text: clauseTexts[id], kind: clauseTexts[id].startsWith('Exclusions') ? 'exclusion' : 'clause', sectionPath: [], blockIndexes: [] })); } },
    database: { async many(sql, args) { return /'uploaded'/.test(sql) ? [] : /case_id = \?/.test(sql) ? siblings.filter(id => caseOf(id) === args[1]).map(id => ({ id })) : /SELECT id, case_id/.test(sql) ? args[1].map(id => ({ id, case_id: caseOf(id) })) : ids.map(id => ({ id })); }, async one(sql, args) { return { case_id: caseOf(args[0]) }; } },
    memory: { async embedQuery() { return passages && [0.1]; } }, providerConsent: { async resolve() { return 'grant-1'; }, async require() {} },
    insurerWording: {
      async planNamesFor({ holdingIds }) { return new Map(holdingIds.map(id => [id, unnamed ? { productName: null, insurerName: null } : { productName: POLICIES[policyOf(id)].name, insurerName: insurers[policyOf(id)] ?? POLICIES[policyOf(id)].insurer }])); },
      async readyFor() { return true; }, async pendingFor() { return false; },
      async linesFor({ holdingIds }) { return wording === null ? [] : [...holdingIds, ...stray].filter(id => !onlyWording || onlyWording.includes(policyOf(id))).map(id => ({ chunkId: `c-${id}`, versionId: `v-${id}`, holdingId: id, page: 1, line: wording(policyOf(id)), score: 9, excluded: false })); },
    },
    policyDigests: { async readFor({ holdingIds }) { read.push(holdingIds); return digest ? { lines: [...holdingIds, ...stray].map(digestLine) } : null; } },
    gateway: { enabled: true, async callRouted({ task, input }) {
      inputs.push({ task, input });
      return { output: reply(input, task), metadata: { calls: 1, provider: 'anthropic', model: 'm', inputTokens: 10, outputTokens: 10, costUsd: 0.001 }, authorization: { grantId: 'grant-1' } };
    } },
    loadKnownIdentifiers: async () => markHouseholdIdentifiers([], { unreadHoldings: 0 }), env: { ...ENV, ...(digest ? { CHAT_DIGEST_ENABLED: 'true' } : {}), ...env }, clock: () => new Date(C), onEvent: event => logged.push(event),
  });
  const events = [];
  const turn = await service.startTurn({ principal: { adultId: 'a1' }, threadId: 't1', body: { message: question } });
  await turn.run((name, data) => events.push([name, data]));
  const answer = events.find(([name]) => name === 'answer')?.[1];
  assert.ok(answer, JSON.stringify(events));
  return { answer, text: answer.answer, shown: JSON.stringify(answer), meta: events.find(([name]) => name === 'meta')[1], read, calls: inputs.length, inputs, sent: JSON.stringify(inputs), logged, stored };
}

export { ENDED, ENV, LEFT, POLICIES, amb, ask, askPorts, ended, fact, family, holdingId, holdingsOfWordingDocuments, home, limitOf, lineIn, mat, run, said, sumOf };
