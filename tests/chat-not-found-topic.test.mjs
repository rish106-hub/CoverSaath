// GEM20 dg30 (prod retest 2026-12-03): "Which hospital did I last claim at?" got "I could not find the claim submission deadline ...". The person's words
// name no topic; the router model rewrote the question ("... file a claim ...", "... submit ...") and the keyword topic rule read the rewrite as the claim
// deadline topic, which the not-found line then named. A not-found line now names only topics code read from the person's own words (or a question bank
// hit, or the over-cap keys) when the router model rewrote the question; a router-only topic gets the generic not-found line.
// Offline: stub model, synthetic wording pack built from the clause-verdict corpus pages, no database, no provider call. Synthetic data only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadTree } from './fixtures/chat-quality/clause-verdict-harness.mjs';
import { NOT_FOUND_TEXT, buildDeterministicAnswer } from '../src/features/insurance-rules/chat-answer.js';
import { NOT_IN_DOCUMENTS_TEXT } from '../src/features/insurance-rules/clause-answer.js';
import { CLAIM_HISTORY_ANSWER } from '../src/features/insurance-rules/general-decline.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const tree = await loadTree(join(HERE, '..'));
const corpus = JSON.parse(readFileSync(join(HERE, 'fixtures/chat-quality/clause-verdict-corpus-v2.json'), 'utf8'));
const pages = [33, 34, 35, 36, 49, 50, 51, 52].map(n => ({ pageNumber: n, text: corpus.pages[String(n)] }));
const DEADLINE = "I could not find the claim submission deadline in your documents or the insurer's wording for your plan.";
const DG30 = 'Which hospital did I last claim at?';

const routeTo = canonical => ({ status: 'extracted_unverified', intent: 'claim_process', canonical_question: canonical, sources: ['holding_record', 'insurer_terms'] });
async function ask(question, { route = null, history = [] } = {}) {
  const log = [];
  const r = await tree.createChat({ pages, history, agent: tree.stubAgent({ route, answer: null, log }) }).ask(question);
  return { reply: String(r.answer?.answer ?? ''), routerCalls: log.filter(item => item.task === 'router').length };
}

test('dg30: a router rewrite that reads as the claim deadline topic gets the generic not-found line', async () => {
  for (const canonical of ['At which hospital did I last file a claim?', 'Which hospital did I submit my last claim to?', 'Which hospital did I get reimbursement from last time?']) {
    const { reply, routerCalls } = await ask(DG30, { route: routeTo(canonical) });
    assert.equal(routerCalls, 1, 'the dg30 question must reach the router, or this row tests nothing');
    // A past-claim question now gets the general claim-history decline (#852), never the router-chosen deadline topic.
    assert.equal(reply, CLAIM_HISTORY_ANSWER, canonical);
    assert.notEqual(reply, DEADLINE, canonical);
  }
  // No router rewrite (router unknown, or the canonical repeats the question): the same decline.
  assert.equal((await ask(DG30)).reply, CLAIM_HISTORY_ANSWER);
  assert.equal((await ask(DG30, { route: routeTo(DG30) })).reply, CLAIM_HISTORY_ANSWER);
});

test('dg30 near cases: a topic the person named is still named, with or without a router rewrite', async () => {
  // Own English words: the keyword path names the topic and the router is never asked.
  const own = await ask('What is the deadline to submit a reimbursement claim?', { route: routeTo('What is the deadline to submit a reimbursement claim?') });
  assert.equal(own.routerCalls, 0);
  assert.equal(own.reply, DEADLINE);
  // Hinglish with the topic word in the person's own words: the router rewrites, the topic is still the person's, so it is named.
  const mixed = await ask('bill submit karne ki deadline kya hai?', { route: routeTo('What is the deadline to submit a reimbursement claim?') });
  assert.equal(mixed.routerCalls, 1);
  assert.equal(mixed.reply, DEADLINE);
  // Accepted trade-off (written in the design): Hinglish with no topic word of its own gets the generic line, never a topic the router chose.
  const routedOnly = await ask('bill jama karne ki aakhri tareekh kya hai?', { route: routeTo('What is the deadline to submit a reimbursement claim?') });
  assert.equal(routedOnly.routerCalls, 1);
  assert.equal(routedOnly.reply, NOT_FOUND_TEXT);
});

test('dg30 keeps the #402 fix: a router "history" label does not serve the earlier-questions list; a real history question still does', async () => {
  const history = ['what is the room rent limit?', 'Your room rent limit is INR 5,000 per day.'];
  const dg30 = await ask(DG30, { history, route: { status: 'extracted_unverified', intent: 'general', canonical_question: DG30, sources: ['history'] } });
  assert.doesNotMatch(dg30.reply, /^From this conversation:/);
  assert.doesNotMatch(dg30.reply, /room rent limit\?/);
  assert.equal(dg30.reply, CLAIM_HISTORY_ANSWER);
  const earlier = await ask('What did I ask earlier?', { history });
  assert.match(earlier.reply, /^From this conversation: you asked earlier/);
});

test('dg30 unit: buildDeterministicAnswer names only the keys in namedKeys, in every naming branch', () => {
  const base = { intent: 'claim_process', factKeys: ['claim_submission_deadline'], primaryKeys: ['claim_submission_deadline'], facts: [] };
  // insurerSearched branch.
  assert.equal(buildDeterministicAnswer({ ...base, insurerSearched: true }).text, DEADLINE);
  assert.equal(buildDeterministicAnswer({ ...base, insurerSearched: true, namedKeys: new Set(['claim_submission_deadline']) }).text, DEADLINE);
  assert.equal(buildDeterministicAnswer({ ...base, insurerSearched: true, namedKeys: new Set() }).text, NOT_FOUND_TEXT);
  // searchedClauses branch.
  assert.equal(buildDeterministicAnswer({ ...base, searchedClauses: true }).text, 'I did not find the claim submission deadline in your policy documents.');
  assert.equal(buildDeterministicAnswer({ ...base, searchedClauses: true, namedKeys: new Set() }).text, NOT_IN_DOCUMENTS_TEXT);
  // Nothing searched: the "not confirmed yet" line names only a code-read topic; otherwise the generic prompt.
  assert.equal(buildDeterministicAnswer(base).text, 'I do not have the claim submission deadline confirmed for your policy yet.');
  assert.match(buildDeterministicAnswer({ ...base, namedKeys: new Set() }).text, /^I can answer from the terms confirmed on your policy/);
  // Two topics, one named by the person: only that one is named.
  const two = { ...base, factKeys: ['claim_submission_deadline', 'room_rent_limit'], primaryKeys: ['claim_submission_deadline', 'room_rent_limit'], insurerSearched: true };
  assert.equal(buildDeterministicAnswer({ ...two, namedKeys: new Set(['room_rent_limit']) }).text, "I could not find a room rent limit in your documents or the insurer's wording for your plan.");
});
