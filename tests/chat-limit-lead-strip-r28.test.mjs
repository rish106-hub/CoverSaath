// R28-1: on a limit yes/no question ("Is there a co-payment?") code owns the lead, so a model-written Yes/No/Nahi opener (text and headline) is removed.
// Why: a limitation question gets no code verdict lead, and the model's own Yes/No would otherwise be the only verdict the policy holder sees.
// Offline, stub model, synthetic wording pages only, through the real chat v1 service.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadTree } from './fixtures/chat-quality/clause-verdict-harness.mjs';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const tree = await loadTree(ROOT);

const FILLER = { pageNumber: 1, text: 'Section A. Definitions.\nHospital means an institution with at least ten inpatient beds.\nSection B. General conditions apply to every claim.' };
const COPAY_PAGES = [FILLER, { pageNumber: 6, text: 'Co-payment of 10% applies to every claim under this plan.' }];
const ROOM_PAGES = [FILLER, { pageNumber: 4, text: 'Room Rent: up to 1% of Sum Insured per day.' }];
const LEAD_WORD = /^\s*(yes|no|nahi)\b/i;

// Stub that cites the fact whose value matches `pick` and returns the given answer text and headline.
const agentFor = ({ answer, headline = 'Answer from the documents.', pick }) => settings => ({ async generate({ prompt }) {
  if (/canonical_question/.test(String(settings.instructions))) return { output: { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] }, totalUsage: { inputTokens: 50, outputTokens: 10 } };
  const hit = (parseRenderedReference(prompt).payload.facts ?? []).find(fact => pick.test(String(fact.value)));
  if (!hit) return { output: { status: 'unknown', headline: 'x', answer: 'The documents do not say.', member: null, evidence: [], factsUsed: [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
  return { output: { status: 'extracted_unverified', headline, member: null, evidence: [], answer, factsUsed: [hit.fact_id] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
} });

async function ask({ q, pages, answer, headline, pick }) {
  const env = { REVIEWED_TERMS_ENABLED: 'true', CHAT_CLAUSE_VERDICT_ENABLED: 'true' };
  const res = await tree.createChat({ pages, agent: agentFor({ answer, headline, pick }), env }).ask(q);
  return { res, answer: res.answer?.answer ?? '', card: res.answer?.card ?? null };
}

test('R28 S1: "Is there a co-payment?" model "No, ..." is served without the No lead', async () => {
  const out = await ask({ q: 'Is there a co-payment?', pages: COPAY_PAGES, answer: 'No, there is no co-payment on claims.', pick: /Co-payment/ });
  assert.doesNotMatch(out.answer, LEAD_WORD, out.answer);
  assert.ok(out.answer.includes('There is no co-payment'), out.answer);
});

test('R28 S2: "Does a co-payment apply to our claims?" model "Yes, ..." is served without the Yes lead', async () => {
  const out = await ask({ q: 'Does a co-payment apply to our claims?', pages: COPAY_PAGES, answer: 'Yes, a 10% co-payment applies to every claim.', pick: /Co-payment/ });
  assert.doesNotMatch(out.answer, LEAD_WORD, out.answer);
  assert.ok(out.answer.includes('A 10% co-payment'), out.answer);
});

test('R28 S3: "Is there a limit on room rent?" model "Nahi, ..." is served without the Nahi lead', async () => {
  const out = await ask({ q: 'Is there a limit on room rent?', pages: ROOM_PAGES, answer: 'Nahi, room rent has no cap.', pick: /Room Rent/i });
  assert.doesNotMatch(out.answer, LEAD_WORD, out.answer);
});

test('R28 S4: a limit ask followed by a value question is served without the Yes lead', async () => {
  const out = await ask({ q: 'Is there a limit on room rent? How much per day?', pages: ROOM_PAGES, answer: 'Yes, room rent is limited to 1% of the sum insured per day.', pick: /Room Rent/i });
  assert.doesNotMatch(out.answer, LEAD_WORD, out.answer);
});

test('R28 S5: "No co-payment applies" is a sentence, not a verdict word, and stays', async () => {
  const out = await ask({ q: 'Is there a co-payment?', pages: COPAY_PAGES, answer: 'No co-payment applies to claims under this plan.', pick: /Co-payment/ });
  assert.ok(out.answer.startsWith('No co-payment applies'), out.answer);
});

test('R28 S6: a value question keeps its model answer untouched', async () => {
  const out = await ask({ q: 'What is the co-payment?', pages: COPAY_PAGES, answer: 'No, there is no co-payment on claims.', pick: /Co-payment/ });
  assert.ok(out.answer.startsWith('No,'), out.answer);
});

test('R28 S7: a model headline opening Yes/No is served without it', async () => {
  const out = await ask({ q: 'Is there a co-payment?', pages: COPAY_PAGES, answer: 'No, there is no co-payment on claims.', headline: 'No, there is no co-payment.', pick: /Co-payment/ });
  assert.notEqual(out.card?.headline ?? null, null, 'headline path not reached in harness');
  assert.doesNotMatch(out.card.headline, /^\s*(yes|no)\b/i, out.card.headline);
});

test('R28 S8: a model text that is only "No." is not served as the answer', async () => {
  const out = await ask({ q: 'Is there a co-payment?', pages: COPAY_PAGES, answer: 'No.', pick: /Co-payment/ });
  assert.ok(out.answer.length > 0);
  assert.notEqual(out.answer.trim(), 'No.');
});
