import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolveMembers } from '../src/features/household-reasoning/member-resolve.js';
import { PED_NO_LEAD_MIN_DAYS, pedNoLeadBlocked } from '../src/features/insurance-rules/ped-lead.js';
import { buildPedContext, PED_BLOCK_HEADING } from '../src/backend/services/ped-context.js';
import { guardTurnAnswer } from '../src/backend/services/chat-answer-card.js';
import { encodeDisputes } from '../src/features/holding-setup/index.js';
import { OUTCOME_PROMISE_PHRASES, ADVICE_PHRASES, firstMatch } from '../src/features/chat-answer-guard/banned-phrases.js';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { loadCorpus } from '../scripts/eval-chat-paths.mjs';

// #736 rows C1-C22: PED "No" lead with reason and covered-from date. Synthetic data only.
const HOLDING = 'hold-1';
const FACTS = [
  { id: 'f1', factKey: 'waiting_ped', holdingId: HOLDING, status: 'extracted_unverified', value: { days: 1095 }, sourceIds: ['src-ped'] },
  { id: 'f3', factKey: 'start_date', holdingId: HOLDING, status: 'extracted_unverified', value: { iso: '2025-04-01' }, sourceIds: ['src-start'] },
];
const MEMBERS = [
  { id: 'm-mother', relation: 'mother', names: ['Sunita Verma'] },
  { id: 'm-father', relation: 'father', names: ['Ramesh Verma'] },
  { id: 'm-son', relation: 'son', names: ['Kabir Verma'] },
  { id: 'm-wife', relation: 'wife', names: ['Asha Verma'] },
];
const row = (memberId, extra = {}) => ({ id: `row-${memberId}`, holdingId: HOLDING, memberId, state: 'confirmed', page: 2, insuredSince: null, listedConditions: null, conditionsAnsweredAt: '2026-11-01T00:00:00.000Z', ...extra });
const diabetesRow = (memberId, extra = {}) => row(memberId, { listedConditions: { ids: ['diabetes'], raw: ['Diabetes Mellitus'] }, ...extra });
const build = ({ message, rows = [diabetesRow('m-mother')], declarations = [], disputeFacts = [], facts = FACTS, conflictKeys = new Set(), today = '2026-11-30' }) => buildPedContext({
  message, resolved: resolveMembers(message, MEMBERS), members: MEMBERS, rows, declarations, disputeFacts, facts, conflictKeys, holdingIds: [HOLDING], today,
});
const C1_QUESTION = 'If my mother needs hospital treatment for her diabetes next month, will it be covered?';
const C1_BODY = 'Mother (Sunita Verma): Diabetes Mellitus is listed on your policy schedule as a pre-existing condition. Its waiting period has not ended: cover for it starts on 31 Mar 2028.';

const harnessAnswer = async (question, options = {}) => {
  const env = { ...loadCorpus().flags, CHAT_ROUTER_ENABLED: 'true', CHAT_VERDICT_ENABLED: 'true', CHAT_CASE_RETRIEVAL_ENABLED: 'true', CHAT_CONTACT_MEMBERS_ENABLED: 'true', CHAT_PED_CONTEXT_ENABLED: 'true' };
  const chat = createOfflineChat({ mode: 'ok', env, householdMemory: true, taskAware: true, family: true, pedFamily: true, ...options });
  return (await chat.ask(question)).answer;
};

test('C1: the declared-condition question gets the reason body with the covered-from date, the block follows, card is Depends (unverified inputs)', async () => {
  const answer = await harnessAnswer(C1_QUESTION);
  assert.ok(answer.answer.includes(C1_BODY), answer.answer);
  assert.ok(!answer.answer.includes("This isn't in your documents"), answer.answer);
  assert.ok(answer.answer.includes(`\n\n${PED_BLOCK_HEADING}\nMother (Sunita Verma): Diabetes Mellitus - PED wait 1095 days, covered from 31 Mar 2028.`), answer.answer);
  assert.equal(answer.card.verdict, 'depends');
});

test('C2: pure, turn rule not_covered with the lead line', () => {
  const ctx = build({ message: C1_QUESTION });
  assert.equal(ctx.turnRule.verdict, 'not_covered');
  assert.equal(ctx.turnRule.ruleResultId, 'ped_context:turn');
  assert.deepEqual(ctx.leadLines, [C1_BODY]);
});

test('C3: with verified inputs the guard releases not_covered and the answer starts with No.', () => {
  const ctx = build({ message: C1_QUESTION });
  const inputs = ctx.turnRule.inputs.map(input => ({ ...input, status: 'user_confirmed' }));
  const text = `${ctx.leadLines.join('\n')}\n\n${ctx.lines.map(line => line.text).join('\n')}`;
  const guarded = guardTurnAnswer({ status: 'evidence_found', text, headline: null, verdictLead: true, wording: ctx.evidence, ruleResults: [{ ...ctx.turnRule, inputs }, ...ctx.lineRules], conditions: ctx.conditions });
  assert.equal(guarded.released, true, JSON.stringify(guarded.failedChecks));
  assert.equal(guarded.card.verdict, 'not_covered');
  assert.ok(guarded.card.answer.startsWith('No. Mother (Sunita Verma): Diabetes Mellitus is listed'), guarded.card.answer);
});

test('C4: a declared-only condition says it was declared to the insurer', () => {
  const declarations = [{ id: 'decl-1', memberId: 'm-mother', kind: 'pre_existing_disease', label: 'sciatica', declaredToInsurer: true }];
  const ctx = build({ message: 'mummy ki sciatica ka treatment agle mahine covered hoga?', rows: [row('m-mother')], declarations });
  assert.equal(ctx.turnRule.verdict, 'not_covered');
  assert.equal(ctx.leadLines[0], 'Mother (Sunita Verma): sciatica was declared to the insurer as a pre-existing condition. Its waiting period has not ended: cover for it starts on 31 Mar 2028.');
});

test('C5: "abhi" is an allowed horizon', () => {
  assert.equal(build({ message: 'Mummy ki diabetes ka ilaaj abhi covered hai?' }).turnRule.verdict, 'not_covered');
});

test('C6-C10, C12: explicit times, counted periods, accidents and later words keep Depends with no lead', () => {
  for (const message of [
    "Is my mother's diabetes treatment covered after 2029?",
    'Is diabetes treatment for mum covered in July 2028?',
    "Will mum's diabetes be covered in 3 months?",
    'Mummy ka accident ho gaya, diabetes hai, kya covered hai?',
    'Mother fell and has an injury, she has diabetes, is it covered?',
    "Will my mother's diabetes treatment be covered next year?",
  ]) {
    const ctx = build({ message });
    assert.equal(ctx.turnRule.verdict, 'depends', message);
    assert.deepEqual(ctx.leadLines, [], message);
  }
});

test('C11: another illness named keeps Depends and the base block (pure and harness)', async () => {
  const message = 'Mummy ko diabetes hai, foot ulcer ka admission covered hai?';
  const ctx = build({ message });
  assert.equal(ctx.turnRule.verdict, 'depends');
  assert.deepEqual(ctx.leadLines, []);
  const answer = await harnessAnswer(message);
  assert.ok(answer.answer.includes('\n\nWhat we know about this illness on your policy:\nMother (Sunita Verma): Diabetes Mellitus - PED wait 1095 days, covered from 31 Mar 2028.'), answer.answer);
  assert.ok(!answer.answer.includes('is listed on your policy schedule as a pre-existing condition'), answer.answer);
});

test('C13: cover starting within 62 days keeps Depends', () => {
  assert.equal(PED_NO_LEAD_MIN_DAYS, 62);
  assert.equal(build({ message: C1_QUESTION, today: '2028-02-15' }).turnRule.verdict, 'depends');
});

test('C14: a served wait gives no turn rule and no lead', () => {
  const ctx = build({ message: C1_QUESTION, rows: [diabetesRow('m-mother', { insuredSince: '2019-04-01' })] });
  assert.equal(ctx.turnRule, null);
  assert.deepEqual(ctx.leadLines, []);
});

test('C15: not every line waiting keeps Depends', () => {
  const ctx = build({ message: 'diabetes ka admission covered hai?', rows: [diabetesRow('m-mother'), diabetesRow('m-father', { insuredSince: '2019-04-01' })] });
  assert.equal(ctx.turnRule.verdict, 'depends');
  assert.deepEqual(ctx.leadLines, []);
});

test('C16: a disputed listed condition keeps Depends', () => {
  const dispute = { id: 'fact-d', factKey: 'listed_condition_disputed', scopeKey: 'listed', tier: 'user_declaration', memberId: 'm-mother', holdingId: HOLDING, value: encodeDisputes(['diabetes']) };
  const ctx = build({ message: 'Sunita ka diabetes admission covered hai?', disputeFacts: [dispute] });
  assert.equal(ctx.turnRule.verdict, 'depends');
  assert.deepEqual(ctx.leadLines, []);
});

test('C17: a conflicting waiting_ped keeps Depends with the not-found line', () => {
  const ctx = build({ message: C1_QUESTION, conflictKeys: new Set(['waiting_ped']) });
  assert.ok(ctx.lines.some(line => line.text.endsWith('waiting period not found.')), JSON.stringify(ctx.lines));
  assert.equal(ctx.turnRule.verdict, 'depends');
  assert.deepEqual(ctx.leadLines, []);
});

test('C18: a condition not declared to the insurer keeps Depends', () => {
  const declarations = [{ id: 'decl-a', memberId: 'm-wife', kind: 'pre_existing_disease', label: 'hypertension', declaredToInsurer: false }];
  const ctx = build({ message: 'Asha ka BP treatment covered hai?', rows: [row('m-wife')], declarations });
  assert.ok(ctx.lines.some(line => line.text.includes('not declared to the insurer')), JSON.stringify(ctx.lines));
  assert.equal(ctx.turnRule.verdict, 'depends');
  assert.deepEqual(ctx.leadLines, []);
});

test('C19: a condition nobody listed or declared keeps the two-case lines and Depends', () => {
  const ctx = build({ message: "Is my son's asthma treatment covered?", rows: [row('m-son')] });
  assert.equal(ctx.turnRule.verdict, 'depends');
  assert.deepEqual(ctx.leadLines, []);
});

test('C20: no disease asked is informational with no turn rule', () => {
  const ctx = build({ message: 'Is Sunita covered?' });
  assert.equal(ctx.kind, 'informational');
  assert.equal(ctx.turnRule, null);
  assert.deepEqual(ctx.leadLines, []);
});

test('C21: the chat service keeps a code or clause not_covered answer (no lead then)', () => {
  const source = readFileSync(new URL('../src/backend/services/chat-v1-service.js', import.meta.url), 'utf8');
  assert.match(source, /const pedLead = pedContext\?\.leadLines\?\.length > 0 && !digestAnswer && \(codeVerdict\?\.ruleResult \?\? clauseRule\)\?\.verdict !== 'not_covered';/);
});

test('C22: the model answer is replaced by the lead; its quote is not on the card', async () => {
  const answer = await harnessAnswer(C1_QUESTION);
  assert.ok(answer.answer.includes(C1_BODY));
  assert.ok(!/AYUSH/i.test(answer.answer));
  assert.ok(!answer.card.sources.some(source => /AYUSH/i.test(source.quote ?? '')));
  const quotes = answer.card.sources.map(source => source.quote ?? '');
  assert.ok(quotes.some(quote => quote.startsWith(PED_BLOCK_HEADING)), JSON.stringify(quotes));
});

test('P6: pedNoLeadBlocked allows the plain horizons and blocks the rest', () => {
  for (const message of ['Is diabetes covered now?', 'diabetes abhi covered hai?', 'Is diabetes covered this month?', 'diabetes covered soon?']) assert.equal(pedNoLeadBlocked(message, ['Diabetes Mellitus']), false, message);
  for (const message of ['diabetes covered on 12/05/2027', 'diabetes covered 5 may', 'diabetes cover 2 saal baad', 'diabetes covered in the future', 'diabetes and accident covered?', 'diabetes covered 1 jan']) assert.equal(pedNoLeadBlocked(message, ['Diabetes Mellitus']), true, message);
});

test('P7: the lead lines pass the banned-phrase lists', () => {
  for (const line of [C1_BODY, 'Mother (Sunita Verma): sciatica was declared to the insurer as a pre-existing condition. Its waiting period has not ended: cover for it starts on 31 Mar 2028.']) {
    assert.equal(firstMatch(OUTCOME_PROMISE_PHRASES, line), null, line);
    assert.equal(firstMatch(ADVICE_PHRASES, line), null, line);
  }
});

// #743 review round 1.
test('C23: slipped, broke and hit accident wording keeps Depends with no lead', () => {
  for (const message of [
    'If mum slips and breaks her hip, is her diabetes treatment covered?',
    'Dad got hit by a bike and has diabetes, is it covered?',
    'Mother was burnt in the kitchen and has diabetes, is it covered?',
  ]) {
    const ctx = build({ message });
    assert.equal(ctx.turnRule.verdict, 'depends', message);
    assert.deepEqual(ctx.leadLines, [], message);
  }
});

test('C24: a PED lead turn saves the facts shown on the card as facts_used', async () => {
  const reply = await harnessAnswer(C1_QUESTION);
  assert.ok(reply.answer.includes(C1_BODY), reply.answer);
  assert.ok((reply.facts_used ?? []).length > 0, JSON.stringify(reply.facts_used));
});

// Chat fix 2026-12-20 (F1 / C09 and base false-No class B1): a code No lead needs the condition named in the question; "slip disc" is a condition, not an accident.
// Mother's condition wait ends 28 Feb 2029 (start 2026-03-01, 1095 days); today 2026-12-20. Synthetic names only.
const F1_FACTS = [
  { id: 'g1', factKey: 'waiting_ped', holdingId: HOLDING, status: 'extracted_unverified', value: { days: 1095 }, sourceIds: ['src-ped'] },
  { id: 'g3', factKey: 'start_date', holdingId: HOLDING, status: 'extracted_unverified', value: { iso: '2026-03-01' }, sourceIds: ['src-start'] },
];
const f1Build = (label, message) => build({
  message, rows: [row('m-mother')], facts: F1_FACTS, today: '2026-12-20',
  declarations: [{ id: 'decl-f1', memberId: 'm-mother', kind: 'pre_existing_disease', label, declaredToInsurer: true }],
});
const F1_ROWS = [
  ['pivd', 'PIVD', 'Mom needs slip disc surgery, will insurance pay?', 'lead'],
  ['slip disc', 'Slip disc', 'Mom needs slip disc surgery, will insurance pay?', 'lead'],
  ['slip disc / neck lump', 'Slip disc', 'Mom neck lump operation, will insurance pay?', 'depends'],
  ['slip disc / spine surgery', 'Slip disc', 'Is mom spine surgery covered?', 'depends'],
  ['slip disc / back pain', 'Slip disc', 'Will insurance pay for mom back pain physiotherapy?', 'depends'],
  ['cataract / eye checkup', 'Cataract', 'Is mom eye checkup covered?', 'depends'],
  ['cataract / lens for glasses', 'Cataract', 'Mom lens for glasses, covered?', 'depends'],
  ['cataract / cataract surgery', 'Cataract', 'Is mom cataract surgery covered?', 'lead'],
  ['pivd / back injury after a fall', 'PIVD', 'Mom back injury after a fall, covered?', 'depends'],
  ['pivd / disc slipped while lifting', 'PIVD', 'Mom disc slipped while lifting, is surgery covered?', 'depends'],
  ['pivd / slipped disc in the bathroom', 'PIVD', 'Mom slipped disc in the bathroom, covered?', 'depends'],
  ['pivd / slipped disc surgery (cautious miss)', 'PIVD', 'Is mom slipped disc surgery covered?', 'depends'],
  ['pivd / cervical cancer surgery', 'PIVD', 'Is mom cervical cancer surgery covered?', 'depends'],
  ['slip disc / slipped and needs disc surgery', 'Slip disc', 'Mom slipped and needs disc surgery, covered?', 'depends'],
  ['slip disc / fell then slip disc surgery', 'Slip disc', 'Mom fell, slip disc surgery covered?', 'depends'],
  // Review R4: a negated mention of the declared condition never backs a No lead (the all-words path and the strict-name path both negate).
  ['slip disc / negated English', 'Slip disc', 'Mom says it is not slip disc, just back pain. Covered?', 'depends'],
  ['slip disc / negated Hinglish', 'Slip disc', 'Mom ko slip disc nahi hai, back pain hai, covered?', 'depends'],
  ['slip disc / positive keeps the lead', 'Slip disc', 'Is slip disc surgery covered for mom?', 'lead'],
];

for (const [name, label, message, expected] of F1_ROWS) {
  test(`F1: ${name} -> ${expected}`, () => {
    const ctx = f1Build(label, message);
    if (expected === 'lead') {
      assert.equal(ctx.turnRule?.verdict, 'not_covered', message);
      assert.equal(ctx.leadLines.length, 1, message);
      assert.ok(ctx.leadLines[0].includes('28 Feb 2029'), ctx.leadLines[0]);
    } else {
      assert.notEqual(ctx.turnRule?.verdict, 'not_covered', message);
      assert.deepEqual(ctx.leadLines, [], message);
    }
  });
}

test('F1: pedNoLeadBlocked treats the condition name "slip disc" as no accident but "slipped" still blocks', () => {
  assert.equal(pedNoLeadBlocked('Mom needs slip disc surgery, will insurance pay?'), false);
  assert.equal(pedNoLeadBlocked('Mom slipped disc in the bathroom, covered?'), true);
  assert.equal(pedNoLeadBlocked('Mom slipped and needs disc surgery, covered?'), true);
});

// Review round 2 (R4 fail safe, N6/K3): a negation word anywhere in the question keeps the chronic-condition question at Depends with no No lead.
test('N6: a negated chronic mention ("not diabetes related") gives no No lead', () => {
  for (const message of [
    'Mother has diabetes but it is not diabetes related, just a fracture; hospital treatment next month covered?',
    'If my mother needs hospital treatment for her diabetes next month, will it not be covered?',
  ]) {
    const ctx = build({ message });
    assert.deepEqual(ctx.leadLines, [], message);
    assert.equal(ctx.turnRule.verdict, 'depends', message);
  }
});

test('K3 keep: the same diabetes question with no negation keeps the No lead', () => {
  const ctx = build({ message: C1_QUESTION });
  assert.equal(ctx.turnRule.verdict, 'not_covered');
  assert.deepEqual(ctx.leadLines, [C1_BODY]);
});
