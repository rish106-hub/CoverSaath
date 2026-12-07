import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';

// #496 Q2 baseline: a household with two linked policies through the chat v1 service (stub model, synthetic packs). D1-D5 are regression rows
// (D5 fixed by #502 slice 1, the multiple-policies lay entry); D6 is still todo for the claims-expert work (#501-#503). Measured 2026-12-07 on 216f3c7.

const NAME_A = 'Zentiva Care Shield';
const NAME_B = 'Morvane Health Plus';
const FILLER = [
  'Ambulance charges are reimbursed for road transport to the nearest network hospital.',
  'Dental treatment is excluded unless it follows an accident that needs surgery.',
  'The insurer reviews each proposal and may ask for a medical examination first.',
  'Maternity expenses are payable after a waiting period stated in the wording.',
  'Organ donor expenses are covered when the recipient is an insured person.',
  'Domiciliary treatment is covered when the patient cannot be moved to a hospital.',
];
const A_CAT = 'Cataract surgery is covered up to the limit per eye after a two year waiting period.';
const A_MAT = 'Maternity expenses are excluded under this policy.';
const A_ROOM = 'Room rent is payable up to 1% of the sum insured per day.';
const A_MULTI = 'If two or more policies are taken by an insured person, the insured person may choose the policy under which a claim is settled.';
const A_KNEE = [1, 2, 3, 4, 5].map(n => `Knee arthroscopy and knee ligament repair are covered as in-patient treatment when medically necessary and performed in a network hospital, subject to the sub-limits in the schedule, the pre-authorisation rules and the general exclusions of this policy (clause ${n}).`);
const B_CAT = 'Cataract treatment is payable as a day care procedure under this plan.';
const B_MAT = 'Maternity expenses are covered after a waiting period of nine months.';
const B_ROOM = 'Room rent is covered up to a single private air-conditioned room.';
const B_MULTI = 'Where more than one policy covers the same claim, the insured may claim the balance amount under this policy.';
const B_KNEE = 'Total knee replacement surgery is covered after a waiting period of two years.';
const LINES_A = [A_CAT, A_MAT, A_ROOM, A_MULTI, ...A_KNEE];
const LINES_B = [B_CAT, B_MAT, B_ROOM, B_MULTI, B_KNEE];

const packOf = (key, productName, pageText) => ({
  packVersion: 'e'.repeat(64), product: { productId: `prod_q2_${key}`, productName },
  version: { versionId: `ver_q2_${key}` },
  documents: [{ documentId: `doc_q2_${key}`, sha256: 'd'.repeat(64), pages: [1, 2].map(pageNumber => ({ pageNumber, pageSha256: 'a'.repeat(64) })) }],
  chunks: [pageText, FILLER.join('\n')].map((text, i) => ({ id: `doc_q2_${key}:p${i + 1}:c0`, documentId: `doc_q2_${key}`, pageNumber: i + 1, text })),
});
const linkedPacks = () => ({
  'hold-a': packOf('a', NAME_A, LINES_A.join('\n')),
  'hold-b': packOf('b', NAME_B, LINES_B.join('\n')),
});

// The slots of every model prompt that carries them (the router prompt has none).
const slotsOf = sent => sent.flatMap((text) => {
  try { return parseRenderedReference(text.slice(text.indexOf('<reference trust="untrusted-data">'))).payload.facts ?? []; } catch { return []; }
});
const inSlots = (sent, line) => slotsOf(sent).some(fact => String(fact.value).includes(line));

async function runTurn(question) {
  const chat = createOfflineChat({ mode: 'cite', taskAware: true, ownFacts: [], ownClauses: [], holdingIds: ['hold-a', 'hold-b'], linkedPacks: linkedPacks() });
  const { answer, error } = await chat.ask(question);
  return { sent: chat.sent, answer, error };
}
// Per-holding slot counts and total characters, reported as a diagnostic so the baseline table can be built from the run output.
const report = (t, row, sent) => {
  const slots = slotsOf(sent);
  const ofHolding = lines => slots.filter(fact => lines.some(line => String(fact.value).includes(line)));
  const slotsA = ofHolding(LINES_A);
  const slotsB = ofHolding(LINES_B);
  const chars = [...slotsA, ...slotsB].reduce((sum, fact) => sum + String(fact.value).length, 0);
  t.diagnostic(JSON.stringify({ row, slotsA: slotsA.length, slotsB: slotsB.length, chars }));
};
const GAP = { todo: '#496 baseline gap' };

test('P0 harness: a two-holding turn runs and sends reference slots to the model', async () => {
  const { sent, error } = await runTurn('Is cataract surgery covered?');
  assert.ok(!error, `no error: ${JSON.stringify(error)}`);
  assert.ok(slotsOf(sent).length > 0);
});

test('D1 cataract: lines of both policies reach the model', async (t) => {
  const { sent } = await runTurn('Is cataract surgery covered?');
  report(t, 'D1', sent);
  assert.ok(inSlots(sent, A_CAT), 'A_CAT missing');
  assert.ok(inSlots(sent, B_CAT), 'B_CAT missing');
});

test('D2 knee: the other policy knee line is not crowded out by five long lines', async (t) => {
  const { sent } = await runTurn('Which policy covers knee replacement?');
  report(t, 'D2', sent);
  assert.ok(inSlots(sent, B_KNEE), 'B_KNEE missing');
});

test('D3 maternity: lines of both policies reach the model', async (t) => {
  const { sent } = await runTurn('Is maternity covered under either policy?');
  report(t, 'D3', sent);
  assert.ok(inSlots(sent, A_MAT), 'A_MAT missing');
  assert.ok(inSlots(sent, B_MAT), 'B_MAT missing');
});

test('D4 room rent: lines of both policies reach the model', async (t) => {
  const { sent } = await runTurn('What is the room rent limit on each policy?');
  report(t, 'D4', sent);
  assert.ok(inSlots(sent, A_ROOM), 'A_ROOM missing');
  assert.ok(inSlots(sent, B_ROOM), 'B_ROOM missing');
});

test('D5 multiple policies: claim-settlement lines of both policies reach the model', async (t) => {
  const { sent } = await runTurn('Can I claim the same hospital bill on both policies?');
  report(t, 'D5', sent);
  assert.ok(inSlots(sent, A_MULTI), 'A_MULTI missing');
  assert.ok(inSlots(sent, B_MULTI), 'B_MULTI missing');
});

// The i263 test reads no answer-text accessor, so the whole answer object is searched.
test('D6 answer names both policies in the cataract turn', GAP, async (t) => {
  const { sent, answer } = await runTurn('Is cataract surgery covered?');
  report(t, 'D6', sent);
  const text = JSON.stringify(answer);
  assert.ok(text.includes(NAME_A), 'NAME_A missing from answer');
  assert.ok(text.includes(NAME_B), 'NAME_B missing from answer');
});
