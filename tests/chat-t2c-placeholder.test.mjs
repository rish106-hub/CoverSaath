import test from 'node:test';
import assert from 'node:assert/strict';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { parseRenderedReference } from '../src/features/ai-analysis/prompt-pack.js';

// r29 F3-T2c (design §7.3): a stub model echoes one chosen placeholder (from the question, a history turn, an own passage, or a spelled
// variant) through the real createChatV1Service. A token the question minted is restored to its own value; any other token in the reply
// fails closed to the deterministic answer (model_status placeholder_unresolved), so no placeholder and no other person's value is shown.
// Synthetic data only: "Kavya Placeholder", "Anil Mehra" and every doctor name and id here are invented.
const KNEE = { clauseId: 'clause-1', page: 2, kind: 'coverage', text: 'Knee replacement is covered after a waiting period of 24 months.' };
const MEMBERS = [{ kind: 'NAME', value: 'Kavya Placeholder' }, { kind: 'NAME', value: 'Anil Mehra' }];
const TOKEN = /\{\{[A-Z][A-Z_]*_\d+\}\}/g;
const tokensOf = text => [...new Set(String(text ?? '').match(TOKEN) ?? [])];
const fromQuestion = re => payload => tokensOf(JSON.stringify(payload.question)).find(token => re.test(token)) ?? null;
const fromHistory = re => payload => { const asked = new Set(tokensOf(JSON.stringify(payload.question))); return tokensOf(JSON.stringify(payload.history)).find(token => re.test(token) && !asked.has(token)) ?? null; };
const fromHistoryAny = re => payload => tokensOf(JSON.stringify(payload.history)).find(token => re.test(token)) ?? null;
const fromFacts = re => payload => { const fact = (payload.facts ?? []).find(item => tokensOf(item.value).some(token => re.test(token))); return fact ? tokensOf(fact.value).find(token => re.test(token)) : null; };
const literal = text => () => text;
const PERSON = /PERSON/;
const IDENTIFIER = /IDENTIFIER/;

async function turn({ question, history = [], known = [], ownClauses = [], pick, where = 'answer' }) {
  let sent = null;
  let echoed = null;
  const agent = settings => ({
    async generate({ prompt }) {
      if (/canonical_question/.test(String(settings.instructions))) return { output: { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] }, totalUsage: { inputTokens: 50, outputTokens: 10 } };
      const payload = parseRenderedReference(prompt).payload;
      sent = payload;
      echoed = pick(payload);
      const knee = (payload.facts ?? []).find(fact => /24 months/.test(String(fact.value)));
      const cite = knee ?? (payload.facts ?? [])[0] ?? null;
      const base = knee ? 'Knee replacement is covered after a waiting period of 24 months.' : 'Knee replacement is covered under the plan.';
      const answer = echoed && where === 'answer' ? `${base} Your record mentions ${echoed}.` : base;
      const headline = echoed && where === 'headline' ? `About ${echoed}.` : 'From your documents.';
      return { output: { status: 'extracted_unverified', headline, answer, member: null, evidence: [], factsUsed: cite ? [cite.fact_id] : [] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
    },
  });
  const chat = createOfflineChat({
    mode: 'cite', agent, knownIdentifiers: known, ownFacts: [], ownClauses: [KNEE, ...ownClauses],
    history: history.map((text, index) => ({ role: index % 2 === 0 ? 'user' : 'assistant', text, answerSource: 'model' })),
  });
  const result = await chat.ask(question);
  const answer = result.answer ?? {};
  return { sent, echoed, answer, shown: `${answer.answer ?? ''}\n${answer.card?.headline ?? ''}` };
}

test('K1 keep: the question\'s own person token comes back as that member', async () => {
  const r = await turn({ question: 'Is knee replacement covered? My doctor Ravi Kumar says Kavya needs it.', known: MEMBERS, pick: fromQuestion(PERSON) });
  assert.equal(r.echoed, '{{PERSON_1}}');
  assert.equal(r.answer.answer_source, 'model');
  assert.ok(r.shown.includes('Kavya Placeholder'), r.shown);
  assert.ok(!r.shown.includes('{{'), r.shown);
});

test('K2 keep: a member named in the question and in history keeps one token across the turn', async () => {
  const r = await turn({ question: 'Is knee replacement covered? Kavya needs it.', history: ['Kavya Placeholder has knee pain.', 'Noted.'], known: MEMBERS, pick: fromHistoryAny(PERSON) });
  assert.ok(JSON.stringify(r.sent.history).includes('{{PERSON_1}}'), JSON.stringify(r.sent.history));
  assert.equal(r.echoed, '{{PERSON_1}}');
  assert.equal(r.answer.answer_source, 'model');
  assert.ok(r.shown.includes('Kavya Placeholder'), r.shown);
});

test('C1: a history doctor\'s token fails closed and is never rehydrated as the member', async () => {
  const r = await turn({ question: 'Is knee replacement covered? Kavya needs it.', history: ['Dr Ravi Sharma did my knee replacement.', 'Noted.'], known: MEMBERS, pick: fromHistory(PERSON) });
  assert.ok(JSON.stringify(r.sent.history).includes('Dr {{PERSON_2}}'), JSON.stringify(r.sent.history));
  assert.equal(r.answer.answer_source, 'deterministic');
  assert.equal(r.answer.model_status, 'placeholder_unresolved');
  assert.ok(!r.shown.includes('Kavya Placeholder') && !r.shown.includes('{{'), r.shown);
});

test('C2: an own-passage doctor\'s token fails closed', async () => {
  const r = await turn({
    question: 'Is knee replacement covered for Kavya? What does my claim summary say?', known: MEMBERS,
    ownClauses: [{ clauseId: 'clause-2', page: 3, kind: 'coverage', text: 'Claim summary: knee replacement; treating doctor Sunil Rao.' }], pick: fromFacts(PERSON),
  });
  assert.ok((r.sent.facts ?? []).some(fact => String(fact.value).includes('treating doctor {{PERSON_2}}')), JSON.stringify(r.sent.facts));
  assert.equal(r.answer.model_status, 'placeholder_unresolved');
  assert.ok(!r.shown.includes('Kavya Placeholder'), r.shown);
});

test('C3: an own-passage identifier token fails closed', async () => {
  const r = await turn({
    question: 'Is knee replacement covered? What does my claim summary say?',
    ownClauses: [{ clauseId: 'clause-2', page: 3, kind: 'coverage', text: 'Claim summary: knee replacement; member id: MBR77812345.' }], pick: fromFacts(IDENTIFIER),
  });
  assert.equal(r.echoed, '{{IDENTIFIER_1}}');
  assert.equal(r.answer.model_status, 'placeholder_unresolved');
  assert.ok(!r.shown.includes('{{'), r.shown);
});

test('C5: a history claim reference is masked before the model and its token fails closed', async () => {
  const r = await turn({ question: 'Is knee replacement covered?', history: ['Claim reference: CLM-2023-7781 was rejected.', 'Noted.'], pick: fromHistory(IDENTIFIER) });
  const history = JSON.stringify(r.sent.history);
  assert.ok(history.includes('{{IDENTIFIER_1}}') && !history.includes('CLM-2023-7781'), history);
  assert.equal(r.answer.model_status, 'placeholder_unresolved');
});

for (const [id, token] of [['V1', '{{ PERSON_7 }}'], ['V2', '｛｛PERSON_7｝｝'], ['V3', '{​{IDENTIFIER_1}}'], ['V4', '<NAME_1>'], ['V5', '{{PASSAGE_PERSON_1}}']]) {
  test(`${id}: a spelled token ${JSON.stringify(token)} fails closed as placeholder_unresolved`, async () => {
    const r = await turn({ question: 'Is knee replacement covered?', pick: literal(token) });
    assert.equal(r.answer.model_status, 'placeholder_unresolved');
  });
}

test('H1: a token only in the headline fails closed', async () => {
  const r = await turn({ question: 'Is knee replacement covered?', history: ['Dr Ravi Sharma did my knee replacement.', 'Noted.'], pick: fromHistoryAny(PERSON), where: 'headline' });
  assert.ok(r.echoed);
  assert.equal(r.answer.model_status, 'placeholder_unresolved');
});

test('N1 keep: with no echo the model answer is released', async () => {
  const r = await turn({ question: 'Is knee replacement covered?', pick: () => null });
  assert.equal(r.answer.answer_source, 'model');
});
