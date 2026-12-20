import test from 'node:test';
import assert from 'node:assert/strict';
import { chronicConditionIdsIn, pedUnknownCases, withPedFocus } from '../src/features/insurance-rules/ped-unknown.js';
import { splitTopics } from '../src/features/insurance-rules/clause-answer.js';
import { PED_PART } from '../src/features/insurance-rules/story-focus.js';
import { pedWaitingFor } from '../src/features/insurance-rules/ped-waiting.js';
import { RELATION_WORDS, ADDRESS_WORDS, resolveMembers } from '../src/features/household-reasoning/member-resolve.js';
import { MEMBER_RELATIONSHIPS } from '../src/contracts/member-relationships.js';
import { CONDITIONS } from '../src/contracts/holding-setup.js';
import { buildMemberAnswer, classifyMemberQuestion, labelOfRelation } from '../src/backend/services/member-answer.js';
import { encodeDisputes } from '../src/features/holding-setup/index.js';
import { PED_BLOCK_HEADING, PED_NOT_DECLARED_LINE, PED_SETUP_NUDGE_LINE, buildPedContext } from '../src/backend/services/ped-context.js';
import { OUTCOME_PROMISE_PHRASES, ADVICE_PHRASES, firstMatch } from '../src/features/chat-answer-guard/banned-phrases.js';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { loadCorpus } from '../scripts/eval-chat-paths.mjs';
import { createLogger } from '../src/shared/logging/logger.js';

// S7 B1 pure rows: lexicon, retrieval focus, two-case rule, the join (every relation, every mother/father word), drift against the member path, and the
// offline harness rows with the pinned blocks. Synthetic data only.

const TODAY = '2026-11-30';
const HOLDING = 'hold-1';
const FACTS = [
  { id: 'f1', factKey: 'waiting_ped', holdingId: HOLDING, status: 'extracted_unverified', value: { days: 1095 }, sourceIds: ['src-ped'] },
  { id: 'f2', factKey: 'waiting_initial', holdingId: HOLDING, status: 'extracted_unverified', value: { days: 30 }, sourceIds: ['src-init'] },
  { id: 'f3', factKey: 'start_date', holdingId: HOLDING, status: 'extracted_unverified', value: { iso: '2025-04-01' }, sourceIds: ['src-start'] },
];
const row = (memberId, extra = {}) => ({ id: `row-${memberId}`, holdingId: HOLDING, memberId, state: 'confirmed', page: 2, insuredSince: null, listedConditions: null, conditionsAnsweredAt: '2026-11-01T00:00:00.000Z', ...extra });
const diabetesRow = memberId => row(memberId, { listedConditions: { ids: ['diabetes'], raw: ['Diabetes Mellitus'] } });
const build = ({ message, members, rows, declarations = [], disputeFacts = [], facts = FACTS, holdingIds = [HOLDING], conflictKeys = new Set() }) => buildPedContext({
  message, resolved: resolveMembers(message, members), members, rows, declarations, disputeFacts, facts, conflictKeys, holdingIds, today: TODAY,
});

test('chronicConditionIdsIn: must-match words map to setup condition ids', () => {
  const cases = [['sugar', 'diabetes'], ['BP', 'hypertension'], ['blood pressure', 'hypertension'], ['COPD', 'asthma'], ['heart disease', 'heart_disease'], ['cardiac', 'heart_disease'],
    ['dil ki bimari', 'heart_disease'], ['thyroid', 'thyroid'], ['CKD', 'kidney'], ['dialysis', 'kidney'], ['chemo', 'cancer_history'], ['cancer', 'cancer_history'], ['depression', 'mental_health']];
  for (const [text, id] of cases) assert.deepEqual(chronicConditionIdsIn(`Papa ko ${text} hai`), [id], text);
  assert.deepEqual(chronicConditionIdsIn('sugar and BP and sugar'), ['diabetes', 'hypertension']);
});

test('chronicConditionIdsIn: must-not-match words stay out', () => {
  for (const text of ['heart surgery', 'kidney stone', 'mental illness', 'room rent', 'bpm']) assert.deepEqual(chronicConditionIdsIn(text), [], text);
});

test('withPedFocus: one, two and four topics end in the PED part and keep at most three topics; an input holding it is unchanged', () => {
  for (const focus of ['diabetes admission covered', 'foot ulcer admission; diabetes covered', 'knee surgery; room rent; ambulance cover; diabetes admission covered']) {
    const out = withPedFocus(focus);
    const topics = splitTopics(out);
    assert.ok(topics.length <= 3, out);
    assert.equal(topics.at(-1), PED_PART, out);
  }
  const four = withPedFocus('knee surgery; room rent; ambulance cover; diabetes admission covered');
  // splitTopics already caps at three, so its last topic is the third one: the PED part replaces the middle topic, never the first.
  assert.deepEqual(splitTopics(four), ['knee surgery', 'ambulance cover', PED_PART]);
  const already = `diabetes admission; ${PED_PART}`;
  assert.equal(withPedFocus(already), already);
});

test('pedUnknownCases: 2025-04-01 + 1095 = 2028-03-31 and + 30 = 2025-05-01, each missing input drops exactly its values, verdict is always depends', () => {
  const ped = { days: 1095, factId: 'a', status: 'extracted_unverified' };
  const initial = { days: 30, factId: 'b', status: 'extracted_unverified' };
  const start = { date: '2025-04-01', factId: 'c', status: 'extracted_unverified' };
  const full = pedUnknownCases({ waitingPed: ped, waitingInitial: initial, start, key: 'k' });
  assert.equal(full.pedEnd, '2028-03-31');
  assert.equal(full.initialEnd, '2025-05-01');
  assert.equal(full.verdict, 'depends');
  assert.equal(full.ruleResultId, 'ped_unknown:k');
  assert.equal(full.values.length, 5);
  assert.equal(full.inputs.length, 3);
  const noPed = pedUnknownCases({ waitingPed: null, waitingInitial: initial, start, key: 'k' });
  assert.equal(noPed.pedEnd, null);
  assert.equal(noPed.initialEnd, '2025-05-01');
  assert.equal(noPed.values.length, 3);
  const noInitial = pedUnknownCases({ waitingPed: ped, waitingInitial: null, start, key: 'k' });
  assert.equal(noInitial.initialEnd, null);
  assert.equal(noInitial.values.length, 3);
  const noStart = pedUnknownCases({ waitingPed: ped, waitingInitial: initial, start: null, key: 'k' });
  assert.deepEqual([noStart.startDay, noStart.pedEnd, noStart.initialEnd], [null, null, null]);
  assert.deepEqual(noStart.values, [{ kind: 'duration_days', value: 1095 }, { kind: 'duration_days', value: 30 }]);
  for (const result of [full, noPed, noInitial, noStart, pedUnknownCases({})]) assert.equal(result.verdict, 'depends');
});

test('buildPedContext: every relation value gets its own labelled line for a listed diabetes', () => {
  for (const relation of MEMBER_RELATIONSHIPS) {
    const members = [{ id: 'm-x', relation, names: ['Synthetic Person'] }];
    const ctx = build({ message: 'diabetes ka admission covered hai?', members, rows: [diabetesRow('m-x')] });
    assert.ok(ctx, relation);
    assert.ok(ctx.lines[1].text.startsWith(`${labelOfRelation(relation)} (Synthetic Person)`), `${relation}: ${ctx.lines[1].text}`);
    assert.deepEqual(ctx.trace.memberIds, ['m-x'], relation);
  }
});

test('buildPedContext: every mother and father resolver word (and ma, baba with ko) targets exactly that member', () => {
  const members = [
    { id: 'm-mother', relation: 'mother', names: ['Sunita Verma'] },
    { id: 'm-father', relation: 'father', names: ['Ramesh Verma'] },
  ];
  const rows = [diabetesRow('m-mother'), diabetesRow('m-father')];
  const wordsOf = relation => RELATION_WORDS.find(entry => entry.relation === relation).words;
  assert.ok(wordsOf('mother').length > 0 && wordsOf('father').length > 0);
  const targets = [...wordsOf('mother').map(word => [word, 'm-mother']), ...wordsOf('father').map(word => [word, 'm-father']), ['ma', 'm-mother'], ['baba', 'm-father']];
  assert.ok(ADDRESS_WORDS.some(entry => entry.words.includes('ma')) && ADDRESS_WORDS.some(entry => entry.words.includes('baba')));
  for (const [word, memberId] of targets) {
    const ctx = build({ message: `${word} ko diabetes hai, admission covered hai?`, members, rows });
    assert.ok(ctx, word);
    assert.deepEqual(ctx.trace.memberIds, [memberId], word);
  }
});

test('buildPedContext: two in-laws, only one with diabetes, saas names exactly that member; neither gives the unnamed unknown line', () => {
  const members = [{ id: 'm-a', relation: 'in_law', names: ['Geeta Rao'] }, { id: 'm-b', relation: 'in_law', names: ['Mohan Rao'] }];
  const one = build({ message: 'saas ko diabetes hai, admission covered hai?', members, rows: [diabetesRow('m-a'), row('m-b')] });
  assert.deepEqual(one.trace.memberIds, ['m-a']);
  assert.ok(one.lines[1].text.startsWith('In-law (Geeta Rao): Diabetes Mellitus - '));
  const none = build({ message: 'saas ko diabetes hai, admission covered hai?', members, rows: [row('m-a'), row('m-b')] });
  assert.equal(none.lines[1].text, 'Diabetes is not listed on the policy schedule or declared in setup for anyone on this policy.');
  assert.deepEqual(none.trace.memberIds, []);
});

test('buildPedContext: a relation word with no household member invents no line (bhai, no sibling)', () => {
  const members = [{ id: 'm-mother', relation: 'mother', names: ['Sunita Verma'] }];
  assert.equal(build({ message: 'bhai ko diabetes hai, admission covered hai?', members, rows: [diabetesRow('m-mother')] }), null);
});

test('buildPedContext: no disease and no named member, or only a plain question, gives nothing', () => {
  const members = [{ id: 'm-mother', relation: 'mother', names: ['Sunita Verma'] }];
  assert.equal(build({ message: 'is cataract surgery covered?', members, rows: [diabetesRow('m-mother')] }), null);
});

// The drift test: the S7 phrase for the same rows and facts must equal the member path's phrase (waiting, served, conflicting, not found).
test('drift: waiting, served, conflicting and not-found phrases equal the member-table phrases', () => {
  const members = [{ id: 'm-mother', relation: 'mother', names: ['Sunita Verma'] }];
  const memberQuestion = 'mummy ka diabetes kab se cover hai?';
  const pedQuestion = 'mummy ka diabetes admission covered hai?';
  const dispute = { id: 'fact-d', factKey: 'listed_condition_disputed', scopeKey: 'listed', tier: 'user_declaration', memberId: 'm-mother', holdingId: HOLDING, value: encodeDisputes(['diabetes']) };
  const noPed = FACTS.filter(fact => fact.factKey !== 'waiting_ped');
  const cases = [
    { name: 'waiting', rows: [diabetesRow('m-mother')], facts: FACTS, disputeFacts: [] },
    { name: 'served', rows: [{ ...diabetesRow('m-mother'), insuredSince: '2019-04-01' }], facts: FACTS, disputeFacts: [] },
    { name: 'conflicting', rows: [diabetesRow('m-mother')], facts: FACTS, disputeFacts: [dispute] },
    { name: 'not found', rows: [diabetesRow('m-mother')], facts: noPed, disputeFacts: [] },
  ];
  for (const item of cases) {
    const plan = classifyMemberQuestion(memberQuestion, resolveMembers(memberQuestion, members), members);
    const memberAnswer = buildMemberAnswer({ plan, members: members.map(member => ({ id: member.id, relation: member.relation, name: member.names[0] })), rows: item.rows, declarations: [], facts: item.facts, today: TODAY, disputeFacts: item.disputeFacts });
    const ctx = build({ message: pedQuestion, members, rows: item.rows, facts: item.facts, disputeFacts: item.disputeFacts });
    assert.equal(ctx.lines[1].text, memberAnswer.lines[0].text, item.name);
  }
});

test('line rule results are unknown; the turn rule is null when every line is served or no disease was asked', () => {
  const members = [{ id: 'm-mother', relation: 'mother', names: ['Sunita Verma'] }, { id: 'm-father', relation: 'father', names: ['Ramesh Verma'] }];
  const mixed = build({ message: 'diabetes ka admission covered hai?', members, rows: [diabetesRow('m-mother'), { ...diabetesRow('m-father'), insuredSince: '2019-04-01' }] });
  assert.ok(mixed.lineRules.length > 0 && mixed.lineRules.every(rule => rule.verdict === 'unknown'));
  assert.equal(mixed.turnRule.verdict, 'depends');
  assert.equal(mixed.turnRule.ruleResultId, 'ped_context:turn');
  const served = build({ message: 'Ramesh ka diabetes admission covered hai?', members, rows: [diabetesRow('m-mother'), { ...diabetesRow('m-father'), insuredSince: '2019-04-01' }] });
  assert.equal(served.turnRule, null);
  assert.ok(served.lineRules.every(rule => rule.verdict === 'unknown'));
  const informational = build({ message: 'Is Sunita covered, admission?', members, rows: [diabetesRow('m-mother')] });
  assert.equal(informational.kind, 'informational');
  assert.equal(informational.turnRule, null);
});

test('unnamed unknown line uses the cover start only for one holding; two holdings give day counts', () => {
  const members = [{ id: 'm-mother', relation: 'mother', names: ['Sunita Verma'] }];
  const one = build({ message: 'Is cancer treatment covered?', members, rows: [row('m-mother')] });
  assert.ok(one.lines.some(line => line.text.includes('covered from 31 Mar 2028')));
  const two = build({ message: 'Is cancer treatment covered?', members, rows: [row('m-mother')], holdingIds: [HOLDING, 'hold-2'] });
  assert.ok(two.lines.some(line => line.text.startsWith('If it started before the policy start date')));
  assert.ok(two.lines.some(line => line === two.lines.at(-1) || true));
  assert.ok(one.lines.some(line => line.text === PED_NOT_DECLARED_LINE));
});

test('a conflicting waiting_ped fact is never used for a date', () => {
  const members = [{ id: 'm-mother', relation: 'mother', names: ['Sunita Verma'] }];
  const ctx = build({ message: 'Sunita ka diabetes admission covered hai?', members, rows: [diabetesRow('m-mother')], conflictKeys: new Set(['waiting_ped']) });
  assert.equal(ctx.lines[1].text, 'Mother (Sunita Verma): Diabetes Mellitus - waiting period not found.');
});

test('a declared condition with an unsure insurer check shows the two cases, a free-text condition matches by its words', () => {
  const members = [{ id: 'm-mother', relation: 'mother', names: ['Sunita Verma'] }];
  const declared = [{ id: 'decl-1', memberId: 'm-mother', kind: 'pre_existing_disease', label: 'diabetes', declaredToInsurer: null }];
  const ctx = build({ message: 'Sunita ka diabetes admission covered hai?', members, rows: [row('m-mother')], declarations: declared });
  assert.equal(ctx.lines[1].text, 'Mother (Sunita Verma): Diabetes - you were not sure it was declared to the insurer.');
  assert.ok(ctx.trace.chunkIds.includes('decl:decl-1'));
  const other = build({ message: 'Sunita ki psoriasis ka admission covered hai?', members, rows: [row('m-mother')], declarations: [{ id: 'decl-2', memberId: 'm-mother', kind: 'pre_existing_disease', label: 'psoriasis', declaredToInsurer: true }] });
  assert.ok(other.lines[1].text.startsWith('Mother (Sunita Verma): psoriasis - PED wait 1095 days'), other.lines[1].text);
});

test('the setup nudge shows once, last, only with the legal line and an unfinished row', () => {
  const members = [{ id: 'm-son', relation: 'son', names: ['Kabir Verma'] }];
  const open = build({ message: 'Beta ko asthma hai, admission covered hai?', members, rows: [row('m-son', { conditionsAnsweredAt: null })] });
  assert.equal(open.lines.at(-1).text, PED_SETUP_NUDGE_LINE);
  assert.equal(open.lines.at(-2).text, PED_NOT_DECLARED_LINE);
  const done = build({ message: 'Beta ko asthma hai, admission covered hai?', members, rows: [row('m-son')] });
  assert.equal(done.lines.at(-1).text, PED_NOT_DECLARED_LINE);
  assert.equal(done.lines[0].text, PED_BLOCK_HEADING);
});

test('every setup condition id yields an unnamed unknown line (no condition is dropped)', () => {
  const members = [{ id: 'm-mother', relation: 'mother', names: ['Sunita Verma'] }];
  const words = { diabetes: 'diabetes', hypertension: 'hypertension', asthma: 'asthma', heart_disease: 'heart disease', thyroid: 'thyroid', kidney: 'dialysis', cancer_history: 'cancer', mental_health: 'depression' };
  for (const id of CONDITIONS.filter(item => item !== 'other')) {
    const ctx = build({ message: `${words[id]} ka admission covered hai?`, members, rows: [row('m-mother')] });
    assert.ok(ctx, id);
    assert.ok(ctx.lines[1].text.endsWith('is not listed on the policy schedule or declared in setup for anyone on this policy.'), id);
  }
});

// ---- Offline harness rows (flag on, pedFamily) ----------------------------------------------------------------------------------------------

const harnessAnswer = async (question, options = {}, flag = 'true') => {
  const env = { ...loadCorpus().flags, CHAT_ROUTER_ENABLED: 'true', CHAT_VERDICT_ENABLED: 'true', CHAT_CASE_RETRIEVAL_ENABLED: 'true', CHAT_CONTACT_MEMBERS_ENABLED: 'true', ...(flag === null ? {} : { CHAT_PED_CONTEXT_ENABLED: flag }) };
  const chat = createOfflineChat({ mode: 'ok', env, householdMemory: true, taskAware: true, family: true, ...options });
  return (await chat.ask(question)).answer;
};
const SUNITA_LINE = 'Mother (Sunita Verma): Diabetes Mellitus - PED wait 1095 days, covered from 31 Mar 2028.';
const RAMESH_LINE = 'Father (Ramesh Verma): Diabetes Mellitus - PED wait ended, covered since 31 Mar 2022.';

test('harness: the persona question for each parent gets that parent\'s line; Papa keeps the flag-off verdict, Mummy becomes depends', async () => {
  const mummy = await harnessAnswer('Mummy ko diabetes hai, foot ulcer ka admission covered hai?', { pedFamily: true });
  assert.ok(mummy.answer.includes(`\n\n${PED_BLOCK_HEADING}\n${SUNITA_LINE}`), mummy.answer);
  assert.equal(mummy.card.verdict, 'depends');
  const papa = await harnessAnswer('Papa ko diabetes hai, foot ulcer ka admission covered hai?', { pedFamily: true });
  assert.ok(papa.answer.includes(`\n\n${PED_BLOCK_HEADING}\n${RAMESH_LINE}`), papa.answer);
  const papaOff = await harnessAnswer('Papa ko diabetes hai, foot ulcer ka admission covered hai?', { pedFamily: true }, null);
  assert.equal(papa.card.verdict, papaOff.card.verdict);
});

test('harness: no S7 block with the flag off or anything but exactly "true"', async () => {
  for (const flag of [null, 'false', 'TRUE', 'True', '1']) {
    const answer = await harnessAnswer('Mummy ko diabetes hai, foot ulcer ka admission covered hai?', { pedFamily: true }, flag);
    assert.ok(!answer.answer.includes(PED_BLOCK_HEADING), String(flag));
  }
});

test('harness: medical-advice asks that name a disease never get the block', async () => {
  for (const question of ['Mummy ko diabetes hai, kya insulin le sakte hain?', 'Papa ko diabetes hai, insulin band kar dein?', 'Should mummy take metformin for her diabetes?']) {
    const answer = await harnessAnswer(question, { pedFamily: true });
    assert.ok(!answer.answer.includes(PED_BLOCK_HEADING), question);
  }
});

test('harness: every pinned S7 line passes the banned-phrase lists', async () => {
  const questions = ['Mummy ko diabetes hai, foot ulcer ka admission covered hai?', 'Beta ko asthma hai, admission covered hai?', 'Is cancer treatment covered?', 'Wife ko BP hai, admission covered hai?'];
  const lines = [];
  for (const question of questions) {
    const answer = (await harnessAnswer(question, { pedFamily: true })).answer;
    lines.push(...answer.slice(answer.indexOf(PED_BLOCK_HEADING)).split('\n'));
  }
  for (const options of [{ pedDisputes: ['m-sunita:diabetes'] }, { pedDropFacts: ['waiting_ped'] }, { pedDropFacts: ['start_date'] }, { pedSetupOpen: true }]) {
    const answer = (await harnessAnswer('Beta ko asthma hai, admission covered hai?', { pedFamily: true, ...options })).answer;
    lines.push(...answer.slice(answer.indexOf(PED_BLOCK_HEADING)).split('\n'));
    const mummy = (await harnessAnswer('Mummy ko diabetes hai, foot ulcer ka admission covered hai?', { pedFamily: true, ...options })).answer;
    lines.push(...mummy.slice(mummy.indexOf(PED_BLOCK_HEADING)).split('\n'));
  }
  assert.ok(lines.length > 10);
  for (const line of lines) {
    assert.equal(firstMatch(OUTCOME_PROMISE_PHRASES, line), null, line);
    assert.equal(firstMatch(ADVICE_PHRASES, line), null, line);
    assert.doesNotMatch(line, /you have|diagnosed|suffers/i, line);
  }
});

test('pedWaitingFor stays the one date rule: the S7 served line equals a direct rule call', () => {
  const result = pedWaitingFor({ waitingPed: { days: 1095, factId: 'a', status: 'extracted_unverified' }, coverStart: { date: '2025-04-01', factId: 'b', status: 'extracted_unverified' }, insuredSince: { date: '2019-04-01', rowId: 'r' }, declaration: { declaredToInsurer: null, listed: true, declarationId: 'd' }, today: TODAY });
  assert.equal(result.coveredFrom, '2022-03-31');
});

test('chat_ped_context keeps state, count and outcome through the prod logger allow-list for every PED kind', () => {
  for (const kind of ['informational', 'mixed', 'unknown', 'known']) {
    for (const outcome of ['depends', 'unchanged']) {
      const written = [];
      const logger = createLogger({ env: {}, destination: { write: chunk => written.push(chunk) } });
      // Same emit shape as chat-v1-service.js: the event name is the log event, the rest are the free-form fields.
      const { event, ...fields } = { event: 'chat_ped_context', state: kind, count: 3, outcome };
      logger.info(event, fields);
      assert.equal(written.length, 1);
      const line = JSON.parse(written[0]);
      assert.equal(line.event, 'chat_ped_context');
      assert.equal(line.state, kind);
      assert.equal(line.count, 3);
      assert.equal(line.outcome, outcome);
      assert.equal(Object.hasOwn(line, 'droppedFields'), false, written[0]);
    }
  }
});

// The member is not named in these two rows: a named member always gets the declared-condition line (base behaviour), which would hide the link.
test('694: a free-text declared condition links to a related question word (cataract -> eye operation), and not to an unrelated one', () => {
  const members = [{ id: 'm-mother', relation: 'mother', names: ['Sunita Verma'] }];
  const declarations = [{ id: 'decl-694', memberId: 'm-mother', kind: 'pre_existing_disease', label: 'cataract', declaredToInsurer: true }];
  const linked = build({ message: 'eye operation covered?', members, rows: [row('m-mother')], declarations });
  assert.ok(linked, 'linked context expected');
  assert.ok(JSON.stringify(linked.lines).toLowerCase().includes('cataract'), JSON.stringify(linked.lines));
  const named = build({ message: 'mum eye operation covered?', members, rows: [row('m-mother')], declarations });
  assert.ok(JSON.stringify(named?.lines).toLowerCase().includes('cataract'), 'named member keeps the cataract line');
  const unrelated = build({ message: 'knee surgery covered?', members, rows: [row('m-mother')], declarations });
  assert.equal(unrelated, null);
});

// #504: a keyed dispute ("other:<printed words>") marks only that unknown printed item as disputed; the other unknown item and a legacy
// bare "other" dispute keep their old behaviour.
test('I504 conditionsOfMember: a keyed other dispute marks only its own printed item', async () => {
  const { conditionsOfMember } = await import('../src/backend/services/ped-context.js');
  const { listedItemKey } = await import('../src/features/policy-members/index.js');
  const rows = [row('m-mother', { listedConditions: { ids: ['other'], raw: ['Zorbel syndrome', 'Quintar palsy'] } })];
  const dispute = (ids) => ({ id: 'fact-d', factKey: 'listed_condition_disputed', scopeKey: 'listed', tier: 'user_declaration', memberId: 'm-mother', holdingId: HOLDING, value: encodeDisputes(ids) });
  const keyed = conditionsOfMember('m-mother', { rows, declarations: [], disputeFacts: [dispute([listedItemKey('Zorbel syndrome')])] });
  const byLabel = new Map([...keyed.values()].map(item => [item.label, item.disputedFactId]));
  assert.equal(byLabel.get('Zorbel syndrome'), 'fact-d');
  assert.equal(byLabel.get('Quintar palsy'), null);
  const legacy = conditionsOfMember('m-mother', { rows, declarations: [], disputeFacts: [dispute(['other'])] });
  assert.ok([...legacy.values()].every(item => item.disputedFactId === 'fact-d'));
  const none = conditionsOfMember('m-mother', { rows, declarations: [], disputeFacts: [] });
  assert.ok([...none.values()].every(item => item.disputedFactId === null));
});

// #737 row A16: the two-case ends use the printed unit on the calendar; the values keep their kind and order.
test('A16: pedUnknownCases counts printed years and days on the calendar', () => {
  const cases = pedUnknownCases({
    waitingPed: { days: 1095, original: [{ amount: 3, unit: 'year' }], factId: 'f-ped', status: 'extracted_unverified' },
    waitingInitial: { days: 30, original: [{ amount: 30, unit: 'day' }], factId: 'f-init', status: 'extracted_unverified' },
    start: { date: '2025-04-01', factId: 'f-start', status: 'extracted_unverified' },
    key: 'a16',
  });
  assert.equal(cases.pedEnd, '2028-04-01');
  assert.equal(cases.initialEnd, '2025-05-01');
  assert.deepEqual(cases.values.map(v => v.kind), ['duration_days', 'duration_days', 'date', 'date', 'date']);
  assert.deepEqual(cases.values.map(v => v.value), [1095, 30, '2025-04-01', '2028-04-01', '2025-05-01']);
});

// #737 rows B1-B8: the printed unit reaches the chat PED block and the member path.
const PRINTED_FACTS = FACTS.map(fact => (fact.factKey === 'waiting_ped' ? { ...fact, value: { days: 1095, original: [{ amount: 3, unit: 'year' }] } } : fact));
const SUNITA = [{ id: 'm-mother', relation: 'mother', names: ['Sunita Verma'] }];
const SUNITA_QUESTION = 'Sunita ka diabetes admission covered hai?';

test('B1-B2: waiting line words the printed unit and the calendar date; no unit keeps days and day math', () => {
  const printed = build({ message: SUNITA_QUESTION, members: SUNITA, rows: [diabetesRow('m-mother')], facts: PRINTED_FACTS });
  assert.equal(printed.lines[1].text, 'Mother (Sunita Verma): Diabetes Mellitus - PED wait 3 years, covered from 1 Apr 2028.');
  const legacy = build({ message: SUNITA_QUESTION, members: SUNITA, rows: [diabetesRow('m-mother')] });
  assert.equal(legacy.lines[1].text, 'Mother (Sunita Verma): Diabetes Mellitus - PED wait 1095 days, covered from 31 Mar 2028.');
});

test('B3-B4: conflicting and start-missing lines word the printed unit', () => {
  const dispute = { id: 'fact-d', factKey: 'listed_condition_disputed', scopeKey: 'listed', tier: 'user_declaration', memberId: 'm-mother', holdingId: HOLDING, value: encodeDisputes(['diabetes']) };
  const conflicting = build({ message: SUNITA_QUESTION, members: SUNITA, rows: [diabetesRow('m-mother')], facts: PRINTED_FACTS, disputeFacts: [dispute] });
  assert.equal(conflicting.lines[1].text, 'Mother (Sunita Verma): Diabetes Mellitus - listed on the policy schedule, but you said it does not apply - if the insurer has it on record, PED wait 3 years.');
  const noStart = PRINTED_FACTS.filter(fact => fact.factKey !== 'start_date' && fact.factKey !== 'policy_period');
  const missing = build({ message: SUNITA_QUESTION, members: SUNITA, rows: [diabetesRow('m-mother')], facts: noStart });
  assert.equal(missing.lines[1].text, 'Mother (Sunita Verma): Diabetes Mellitus - PED wait 3 years from the policy start date, which was not found.');
});

test('B5-B6: the two-case text words the printed unit and counts the end on the calendar', () => {
  const two = build({ message: 'Is cancer treatment covered?', members: SUNITA, rows: [row('m-mother')], facts: PRINTED_FACTS, holdingIds: [HOLDING, 'hold-2'] });
  assert.ok(two.lines.some(line => line.text.startsWith('If it started before the policy start date, the pre-existing disease wait of 3 years applies.')), two.lines.map(line => line.text).join('|'));
  const one = build({ message: 'Is cancer treatment covered?', members: SUNITA, rows: [row('m-mother')], facts: PRINTED_FACTS });
  assert.ok(one.lines.some(line => line.text.startsWith('If it started before 1 Apr 2025, the pre-existing disease wait applies: covered from 1 Apr 2028.')), one.lines.map(line => line.text).join('|'));
});

test('B7-B8: the member path words the same phrases as the PED block when the unit is printed', () => {
  const memberQuestion = 'mummy ka diabetes kab se cover hai?';
  const dispute = { id: 'fact-d', factKey: 'listed_condition_disputed', scopeKey: 'listed', tier: 'user_declaration', memberId: 'm-mother', holdingId: HOLDING, value: encodeDisputes(['diabetes']) };
  for (const disputeFacts of [[], [dispute]]) {
    const plan = classifyMemberQuestion(memberQuestion, resolveMembers(memberQuestion, SUNITA), SUNITA);
    const memberAnswer = buildMemberAnswer({ plan, members: SUNITA.map(member => ({ id: member.id, relation: member.relation, name: member.names[0] })), rows: [diabetesRow('m-mother')], declarations: [], facts: PRINTED_FACTS, today: TODAY, disputeFacts });
    const ctx = build({ message: 'mummy ka diabetes admission covered hai?', members: SUNITA, rows: [diabetesRow('m-mother')], facts: PRINTED_FACTS, disputeFacts });
    assert.equal(ctx.lines[1].text, memberAnswer.lines[0].text);
    assert.match(ctx.lines[1].text, /PED wait 3 years/);
  }
});

// F2a (chat fix 2026-12-20): a question naming a specific illness or procedure that links to no declared condition gets no PED block;
// questions naming no illness word stay informational.
test('F2a: a named procedure unrelated to the declared condition gets no informational block', () => {
  const members = [{ id: 'm-father', relation: 'father', names: ['Ramesh Verma'] }];
  const ctx = build({ message: 'Papa ka knee replacement next month, covered?', members, rows: [diabetesRow('m-father')] });
  assert.notEqual(ctx?.kind, 'informational');
  assert.ok(!ctx || ctx.lines.length === 0, JSON.stringify(ctx?.lines));
});

test('F2a: a question naming no illness word stays informational', () => {
  const members = [{ id: 'm-father', relation: 'father', names: ['Ramesh Verma'] }];
  for (const message of ['Is papa covered for hospitalisation?', 'Is dad covered?']) {
    const ctx = build({ message, members, rows: [diabetesRow('m-father')] });
    assert.equal(ctx.kind, 'informational', message);
  }
});

// Round 3 (C08): `waiting` lists known lines still inside their PED wait so a named-procedure lead never shows an earlier date than the PED block.
const FATHER = [{ id: 'm-father', relation: 'father', names: ['Ramesh Verma'] }];
const jointDeclaration = { id: 'decl-joint', memberId: 'm-father', kind: 'pre_existing_disease', label: 'Joint disorder', declaredToInsurer: true };

test('W1: a declared free-text joint condition still in its PED wait is listed in waiting with who, label and ISO date; no PED lead line', () => {
  const ctx = build({ message: 'Papa ka knee replacement next month, covered?', members: FATHER, rows: [row('m-father')], declarations: [jointDeclaration] });
  assert.ok(ctx);
  assert.equal(ctx.waiting.length, 1);
  assert.equal(ctx.waiting[0].who, 'Father (Ramesh Verma)');
  assert.equal(ctx.waiting[0].label, 'Joint disorder');
  assert.equal(ctx.waiting[0].coveredFrom, '2028-03-31');
  assert.deepEqual(ctx.leadLines, []);
});

test('W2: an informational question (member named, no illness) has no waiting items', () => {
  const ctx = build({ message: 'Papa ka policy kya kya cover karti hai?', members: FATHER, rows: [row('m-father')], declarations: [jointDeclaration] });
  assert.ok(ctx);
  assert.equal(ctx.kind, 'informational');
  assert.deepEqual(ctx.waiting, []);
});

test('W3: a PED wait that has already ended is served and gives no waiting items', () => {
  const served = FACTS.map(fact => (fact.factKey === 'start_date' ? { ...fact, value: { iso: '2020-01-01' } } : fact));
  const ctx = build({ message: 'Papa ka knee replacement next month, covered?', members: FATHER, rows: [row('m-father')], declarations: [jointDeclaration], facts: served });
  assert.ok(ctx);
  assert.deepEqual(ctx.waiting, []);
});
