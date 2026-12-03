// Regression rows for the five prod retest failures of issue #393 (who-is-covered before setup, room rent at actuals, admission and listed-wait lines,
// over-cap bill fallback, chat evidence trim). Synthetic wording and facts only. Modules are imported inside each test so a missing export fails that
// row alone instead of the whole file.
import test from 'node:test';
import assert from 'node:assert/strict';
import { getPolicyFactKey } from '../src/contracts/policy-facts.js';
import { CHAT_EVIDENCE_MAX, CHAT_EVIDENCE_SPAN_MAX } from '../src/features/ai-analysis/gateway-contract.js';

const PROD_FLAGS = { CHAT_ROUTER_ENABLED: 'true', CHAT_VERDICT_ENABLED: 'true', CHAT_CONTACT_MEMBERS_ENABLED: 'true', CHAT_CASE_RETRIEVAL_ENABLED: 'true', CHAT_PED_CONTEXT_ENABLED: 'true', CHAT_STAGE_EVENTS_ENABLED: 'true' };
const OVER_CAP_LEAD = 'The bill you named is above your sum insured. What your policy prints on the sum insured, restoration and bonus:';
const flat = value => String(value ?? '').replace(/\s+/g, ' ');

test('E1 printed members answer: read rows, no rows, confirmed row', async () => {
  const { buildPrintedMembersAnswer, PRINTED_MEMBERS_NUDGE, NO_MEMBERS_READ_LINE } = await import('../src/backend/services/member-answer.js');
  const read = buildPrintedMembersAnswer({ rows: [{ state: 'read', relationPrinted: 'mother', page: 2, holdingId: 'h1' }] });
  assert.equal(read.lines[0].text, 'Your policy schedule lists 1 person, not yet confirmed by you.');
  assert.equal(read.lines.at(-1).text, PRINTED_MEMBERS_NUDGE);
  assert.deepEqual(buildPrintedMembersAnswer({ rows: [] }).lines.map(line => line.text), [NO_MEMBERS_READ_LINE, PRINTED_MEMBERS_NUDGE]);
  assert.equal(buildPrintedMembersAnswer({ rows: [{ state: 'confirmed', memberId: 'm1', relationPrinted: 'self', page: 2, holdingId: 'h1' }, { state: 'read', relationPrinted: 'mother', page: 2, holdingId: 'h1' }] }), null);
});

test('E2 room rent at actuals with a limit label or a table bar', async () => {
  const { factVerdict } = await import('../src/features/insurance-rules/fact-verdict.js');
  for (const quote of ['Room Rent | At Actuals', 'Room Rent Limit: At Actuals']) {
    const fact = { factKey: 'room_rent_text', entry: getPolicyFactKey('room_rent_text'), status: 'extracted_unverified', value: { text: 'At Actuals' }, sourceIds: ['id-room'], sourceTier: 'own_pdf', checkWithInsurer: false, holdingId: 'h1' };
    const places = new Map([['id-room', { documentId: 'doc-1', page: 6, quote }]]);
    const result = factVerdict({ question: 'Will the full room rent be paid?', topicGroups: [{ keys: ['room_rent_text'], allOf: false, alternatives: false }], facts: [fact], conflictKeys: new Set(), places, today: '2026-12-02', beyondFacts: false });
    assert.equal(result.ruleResult.verdict, 'covered', quote);
  }
});

test('E3 trimChatEvidence bounds the item count and span length, and never hides a made-up quote', async () => {
  const { trimChatEvidence } = await import('../src/features/ai-analysis/schemas.js');
  const original = Array.from({ length: 40 }, (_, i) => `word${i}`).join(' ');
  const facts = [{ fact_id: 'f1', value: `Knee replacement is covered after 24 months. ${original}` }, { fact_id: 'f2', value: 'Cataract is covered after 24 months.' }];
  const four = trimChatEvidence({ evidence: [...Array.from({ length: 3 }, () => ({ fact_id: 'f1', span: 'Knee replacement' })), { fact_id: 'f2', span: 'Cataract' }], factsUsed: ['f1', 'f2'] }, facts);
  assert.equal(four.evidence.length, CHAT_EVIDENCE_MAX);
  assert.deepEqual(four.factsUsed, ['f1']);
  const long = trimChatEvidence({ evidence: [{ fact_id: 'f1', span: original }], factsUsed: ['f1'] }, facts);
  assert.ok(long.evidence[0].span.length <= CHAT_EVIDENCE_SPAN_MAX);
  assert.ok(original.includes(long.evidence[0].span));
  assert.equal(trimChatEvidence({ evidence: Array.from({ length: 3 }, () => ({ fact_id: 'f1', span: 'Knee' })), factsUsed: ['f1'] }, facts), null);
  // Any original item that is not an exact substring of a supplied fact: no trim, so the validator rejects the output as on base.
  assert.equal(trimChatEvidence({ evidence: [...Array.from({ length: 3 }, () => ({ fact_id: 'f1', span: 'Knee' })), { fact_id: 'f2', span: 'covered with no waiting period at all' }], factsUsed: ['f1', 'f2'] }, facts), null);
  assert.equal(trimChatEvidence({ evidence: [...Array.from({ length: 3 }, () => ({ fact_id: 'f1', span: 'Knee' })), { fact_id: 'f9', span: 'Knee' }], factsUsed: ['f1'] }, facts), null);
  assert.equal(trimChatEvidence({ evidence: [{ fact_id: 'f1', span: `${original} plus an invented tail that is not in the fact` }], factsUsed: ['f1'] }, facts), null);
  assert.equal(trimChatEvidence({ evidence: Array.from({ length: 4 }, () => ({ fact_id: 'f1', span: 'Knee' })), factsUsed: ['f1'] }), null);
  // A repeated fact id: the first entry wins, as in the validator's facts.find().
  const twice = [{ fact_id: 'f1', value: 'Knee replacement is covered after 24 months.' }, { fact_id: 'f1', value: 'Cataract is covered after 24 months.' }];
  assert.equal(trimChatEvidence({ evidence: Array.from({ length: 6 }, () => ({ fact_id: 'f1', span: 'Knee replacement' })), factsUsed: ['f1'] }, twice).evidence.length, CHAT_EVIDENCE_MAX);
  assert.equal(trimChatEvidence({ evidence: Array.from({ length: 6 }, () => ({ fact_id: 'f1', span: 'Cataract' })), factsUsed: ['f1'] }, twice), null);
});

test('E10 room rent label never reads an ICU or intensive care row', async () => {
  const { factVerdict } = await import('../src/features/insurance-rules/fact-verdict.js');
  const rows = [
    ['ICU: At Actuals; Room Rent | Single room', 'depends'],
    ['Room Rent Eligibility | At Actuals', 'covered'],
    ['Intensive Care Unit Room Rent | At Actuals', 'depends'],
    ['ICU Room Rent: At Actuals', 'depends'],
    ['Room Rent Cap - At Actuals', 'covered'],
    ['Intensive Care Unit (ICU) Room Rent | At Actuals', 'depends'],
    ['ICU-Room Rent | At Actuals', 'depends'],
    ['CCU Room Rent | At Actuals', 'depends'],
    ['ICCU Room Rent | At Actuals', 'depends'],
    ['ICU/Room Rent: At Actuals', 'depends'],
    ['ICURoom Rent: At Actuals', 'depends'],
    ['ICU - Room Rent: At Actuals', 'depends'],
    // Fail safe: an ICU-type word anywhere earlier in the same cell (cells end at ; | or a line break) refuses the room rent label.
    ['ICU charges at actuals, Room Rent: At Actuals', 'depends'],
    ['ICU charges at actuals / Room Rent: At Actuals', 'depends'],
    ['ICU: At Actuals; Room Rent: At Actuals', 'covered'],
    ['ICU\u2013Room Rent | At Actuals', 'depends'],
    ['Intensive-Care Room Rent | At Actuals', 'depends'],
    ['NICU Room Rent | At Actuals', 'depends'],
    ['I.C.U. Room Rent | At Actuals', 'depends'],
    ['Critical Care Unit Room Rent | At Actuals', 'depends'],
    ['ICU Ward Room Rent | At Actuals', 'depends'],
    ['ICU: Room Rent | At Actuals', 'depends'],
    ['HDU Room Rent | At Actuals', 'depends'],
    ['Particular room rent: At Actuals', 'covered'],
    ['ICU charges as per actuals. Room Rent: At Actuals', 'depends'],
    ['ICU\nRoom Rent | At Actuals', 'depends'],
    ['ICU\r\nRoom Rent | At Actuals', 'depends'],
    ['Intensive Care Unit\nRoom Rent: At Actuals', 'depends'],
    ['CICU Room Rent | At Actuals', 'depends'],
    ['CTICU Room Rent | At Actuals', 'depends'],
    ['ITU Room Rent | At Actuals', 'depends'],
    ['Intensive Therapy Unit Room Rent | At Actuals', 'depends'],
    ['I-C-U Room Rent | At Actuals', 'depends'],
    ['I\u200bCU Room Rent | At Actuals', 'depends'],
    ['SI Cumulative Bonus 50%, Room Rent: At Actuals', 'covered'],
    ['S.I. cumulative bonus 10% / Room Rent: At Actuals', 'covered'],
    ['Basic SI cum bonus, Room Rent: At Actuals', 'covered'],
    ['Hi Cure plan, Room Rent: At Actuals', 'covered'],
    ['Circular 12, Room Rent | At Actuals', 'covered'],
    ['Occupancy: single, Room Rent: At Actuals', 'covered'],
    ['I C U Room Rent | At Actuals', 'depends'],
    ['I. C. U. Room Rent | At Actuals', 'depends'],
    ['ICUs Room Rent | At Actuals', 'depends'],
    ['ICUs/Room Rent | At Actuals', 'depends'],
    ['I\ufeffCU Room Rent | At Actuals', 'depends'],
    ['I\u200cCU Room Rent | At Actuals', 'depends'],
    ['I\u00adCU Room Rent | At Actuals', 'depends'],
    ['ICU:\nRoom Rent | At Actuals', 'depends'],
    ['ICU,\nRoom Rent | At Actuals', 'depends'],
    ['ICU &\nRoom Rent | At Actuals', 'depends'],
    ['ICU and\nRoom Rent | At Actuals', 'depends'],
    ['Intensive Care Unit:\nRoom Rent: At Actuals', 'depends'],
    ['I_C_U Room Rent | At Actuals', 'depends'],
    ['I\u2013C\u2013U Room Rent | At Actuals', 'depends'],
    ['I.T.U. Room Rent | At Actuals', 'depends'],
    ['H.D.U. Room Rent | At Actuals', 'depends'],
    ['C.C.U. Room Rent | At Actuals', 'depends'],
    ['CVTICU Room Rent | At Actuals', 'depends'],
    ['NeuroICU Room Rent | At Actuals', 'depends'],
    ['S I Cum bonus, Room Rent: At Actuals', 'covered'],
    ['Institution, Room Rent: At Actuals', 'covered'],
    ['Ritual, Room Rent: At Actuals', 'covered'],
    ['ICICI Lombard, Room Rent: At Actuals', 'covered'],
    ['Accurate, Room Rent: At Actuals', 'covered'],
    ['Vehicular, Room Rent: At Actuals', 'covered'],
    ['Ventricular, Room Rent: At Actuals', 'covered'],
    ['Accu-check Room Rent: At Actuals', 'covered'],
    ['Room rent | At Actuals', 'covered'],
    ['Room Rent: At Actuals', 'covered'],
  ];
  for (const [quote, verdict] of rows) {
    const fact = { factKey: 'room_rent_text', entry: getPolicyFactKey('room_rent_text'), status: 'extracted_unverified', value: { text: 'At Actuals' }, sourceIds: ['id-room'], sourceTier: 'own_pdf', checkWithInsurer: false, holdingId: 'h1' };
    const places = new Map([['id-room', { documentId: 'doc-1', page: 6, quote }]]);
    const result = factVerdict({ question: 'Will the full room rent be paid?', topicGroups: [{ keys: ['room_rent_text'], allOf: false, alternatives: false }], facts: [fact], conflictKeys: new Set(), places, today: '2026-12-02', beyondFacts: false });
    assert.equal(result.ruleResult.verdict, verdict, quote);
  }
});

test('E14 room rent label: complete ICU rows do not refuse, ICU words that are part of the label do', async () => {
  const { factVerdict } = await import('../src/features/insurance-rules/fact-verdict.js');
  const rows = [
    ['\u0406CU Room Rent | At Actuals', 'depends'],
    ['\u0406\u0421U Room Rent | At Actuals', 'depends'],
    ['\u0399CU Room Rent | At Actuals', 'depends'],
    ['\ua4f2\ua4da\ua4f4 Room Rent | At Actuals', 'depends'],
    ['\u041dDU Room Rent | At Actuals', 'depends'],
    ['I.C. Unit Room Rent | At Actuals', 'depends'],
    ['IC Unit Room Rent | At Actuals', 'depends'],
    ['ICU | Room Rent | At Actuals', 'depends'],
    ['ICU | Room Rent: At Actuals', 'depends'],
    ['Intensive Care Unit | Room Rent | At Actuals', 'depends'],
    ['ICU ;\nRoom Rent: At Actuals', 'covered'],
    ['ICU sub-limit\nRoom Rent | At Actuals', 'depends'],
    ['ICU |\nRoom Rent: At Actuals', 'depends'],
    ['ICU charges\nRoom Rent: At Actuals', 'depends'],
    ['HDU / ICU\nRoom Rent | At Actuals', 'depends'],
    ['ICU: At Actuals; HDU\nRoom Rent | At Actuals', 'depends'],
    ['ICU: At Actuals\nHDU\nRoom Rent | At Actuals', 'depends'],
    ['ICU\n12\nRoom Rent | At Actuals', 'depends'],
    ['ICU\nRoom Rent: At Actuals; Room Rent | At Actuals', 'depends'],
    ['Intensive Care\nUnit\nRoom Rent | At Actuals', 'depends'],
    ['ICUcharges, Room Rent: At Actuals', 'depends'],
    ['High Dependency Unit Room Rent | At Actuals', 'depends'],
    ['I\u00b7C\u00b7U Room Rent | At Actuals', 'depends'],
    ['I\u034fCU Room Rent | At Actuals', 'depends'],
    ['ICU\u201d\nRoom Rent | At Actuals', 'depends'],
    ['ICU sub-limit 5%\nRoom Rent: At Actuals', 'covered'],
    ['ICU: At Actuals\nRoom Rent: At Actuals', 'covered'],
    ['ICU | 2%\nRoom Rent | At Actuals', 'covered'],
    ['ICU: Rs 5,000 per day\nRoom Rent | At Actuals', 'covered'],
    ['ICU charges at actuals\nRoom Rent | At Actuals', 'covered'],
    ['ICU: At Actuals; Ambulance: Rs 2,000\nRoom Rent: At Actuals', 'covered'],
    ['ICU: At Actuals\r\nRoom Rent | At Actuals', 'covered'],
    ['Room Rent | At Actuals\nICU', 'covered'],
    ['ICU | 2% | Room Rent | At Actuals', 'covered'],
    ['ICU Room Rent: Rs 9,000; Room Rent | At Actuals', 'covered'],
    ['ICU; Room Rent: At Actuals', 'covered'],
    ['ICU\nSum Insured: Rs 5 lakh\nRoom Rent | At Actuals', 'covered'],
    ['ICU\nNotes\nRoom Rent | At Actuals', 'covered'],
    ['HDU\nICU: At Actuals\nRoom Rent | At Actuals', 'covered'],
    ['Day Care Unit\nRoom Rent | At Actuals', 'covered'],
    ['Healthcare Unit Room Rent | At Actuals', 'covered'],
    ['Clinic Unit Room Rent | At Actuals', 'covered'],
    ['ab icuab icuab Room Rent | At Actuals', 'covered'],
    // #405 review round 2: line-wrapped ICU letters (B1), dash, tab and column-space values (F1), "=" and lone CR (N2), a ; that starts the label line (N3).
    ['I\nC\nU Room Rent | At Actuals', 'depends'],
    ['I\nCU Room Rent | At Actuals', 'depends'],
    ['IC\nU Room Rent | At Actuals', 'depends'],
    ['I C\nU Room Rent | At Actuals', 'depends'],
    ['I.\nC.\nU. Room Rent | At Actuals', 'depends'],
    ['I\r\nC\r\nU Room Rent | At Actuals', 'depends'],
    ['H\nD\nU Room Rent | At Actuals', 'depends'],
    ['I\nT\nU Room Rent | At Actuals', 'depends'],
    ['I\nC\nU\nRoom Rent | At Actuals', 'depends'],
    ['I\nC\nRoom Rent | At Actuals', 'covered'],
    ['Plan A\nC\nRoom Rent | At Actuals', 'covered'],
    ['I | C\nU Room Rent | At Actuals', 'covered'],
    ['ICU Charges - Up to SI\nRoom Rent: At Actuals', 'covered'],
    ['ICU Charges - No Limit\nRoom Rent | At Actuals', 'covered'],
    ['ICU Charges - No Limit | Room Rent | At Actuals', 'covered'],
    ['ICU Charges\tUp to Sum Insured\nRoom Rent\tAt Actuals', 'covered'],
    ['ICU Charges    No capping\nRoom Rent    At Actuals', 'covered'],
    ['ICU Charges \u2013 Single Private Room\nRoom Rent: At Actuals', 'covered'],
    ['ICU Charges \u2014 Shared Room\nRoom Rent: At Actuals', 'covered'],
    ['ICU Charges No Limit\nRoom Rent | At Actuals', 'covered'],
    ['ICU Charges any room\nRoom Rent | At Actuals', 'covered'],
    ['ICU Charges -\nRoom Rent: At Actuals', 'depends'],
    ['ICU Charges \u2013\nRoom Rent | At Actuals', 'depends'],
    ['ICU sub-limit\nRoom Rent: At Actuals', 'depends'],
    ['ICU Charges\t\nRoom Rent | At Actuals', 'depends'],
    ['ICU    \nRoom Rent | At Actuals', 'depends'],
    ['ICU 5%\rRoom Rent: At Actuals', 'covered'],
    ['ICU=\nRoom Rent | At Actuals', 'depends'],
    ['ICU = At Actuals\nRoom Rent | At Actuals', 'covered'],
    ['ICU\n;Room Rent: At Actuals', 'covered'],
    ['ICU\n; Room Rent: At Actuals', 'covered'],
    ['ICU\nICU;Room Rent: At Actuals', 'covered'],
    ['ICU\nPlan: Basic; Room Rent | At Actuals', 'depends'],
  ];
  for (const [quote, verdict] of rows) {
    const fact = { factKey: 'room_rent_text', entry: getPolicyFactKey('room_rent_text'), status: 'extracted_unverified', value: { text: 'At Actuals' }, sourceIds: ['id-room'], sourceTier: 'own_pdf', checkWithInsurer: false, holdingId: 'h1' };
    const places = new Map([['id-room', { documentId: 'doc-1', page: 6, quote }]]);
    const result = factVerdict({ question: 'Will the full room rent be paid?', topicGroups: [{ keys: ['room_rent_text'], allOf: false, alternatives: false }], facts: [fact], conflictKeys: new Set(), places, today: '2026-12-02', beyondFacts: false });
    assert.equal(result.ruleResult.verdict, verdict, quote);
  }
});

test('E11 listedConditionWait gives the same result whatever ran before it', async () => {
  const { listedConditionWait } = await import('../src/features/insurance-rules/listed-wait.js');
  const question = 'is cataract covered for mum?';
  const L1 = [{ line: 'Specific waiting period: a) Cataract after 24 months waiting; b) Hernia after 24 months waiting.' }];
  const L2 = [{ line: 'a) Cataract waiting of 24 months; ' }];
  const L3 = [{ line: 'x (a) Hernia 24 months waiting. (b) Cataract 24 months waiting.' }];
  const show = result => (result ? result.lines.map(item => item.line) : null);
  assert.equal(show(listedConditionWait({ question, lines: L2 })), null);
  assert.deepEqual(show(listedConditionWait({ question, lines: L1 })), ['Specific waiting period: a) Cataract after 24 months waiting;']);
  for (let i = 0; i < 3; i += 1) {
    assert.equal(show(listedConditionWait({ question, lines: L2 })), null, `L2 call ${i}`);
    assert.equal(show(listedConditionWait({ question, lines: L3 })), null, `L3 call ${i}`);
  }
});

async function listWordingChat({ env = {}, mode = 'ok', pagesOf = 'list', agent = null, ownFacts = null, clock = null, extraPages = [] } = {}) {
  const H = await import('../scripts/lib/chat-quality-harness.mjs');
  const { buildPack, PACK_PAGES } = await import('./fixtures/chat-quality/optima-like-pack.mjs');
  const LIST_PAGES = [
    { pageNumber: 3, text: ['SECTION B. BENEFITS', '1. In-patient Treatment', 'The Company will pay the medical expenses for in-patient care of the Insured Person', 'when hospitalised for more than 24 consecutive hours for an illness or injury that occurs', 'during the policy period, up to the sum insured.'].join('\n') },
    { pageNumber: 10, text: ['Specific Waiting Period (Code - Excl02)', 'The expenses related to the treatment of the listed conditions, surgeries and treatments shall be excluded until the expiry of 24 months of continuous coverage:', 'a. Cataract', 'b. Hernia of all types', 'c. Benign prostatic hypertrophy', 'd. Joint replacement surgery unless due to accident', 'e. Gall stones'].join('\n') },
  ];
  const pages = pagesOf === 'list' ? LIST_PAGES : [...PACK_PAGES.slice(0, 2), ...extraPages, ...PACK_PAGES.slice(2)];
  const pack = buildPack();
  pack.documents[0].pages = pages.map(page => ({ pageNumber: page.pageNumber, pageSha256: 'a'.repeat(64) }));
  pack.chunks = pages.map((page, index) => ({ id: `doc_${pack.version.versionId}:p${page.pageNumber}:c${index}`, documentId: pack.documents[0].documentId, pageNumber: page.pageNumber, text: page.text }));
  const notes = [];
  const { VERDICT_FACTS, VERDICT_CLOCK } = await import('./fixtures/chat-quality/verdict-facts-v1.mjs');
  const chat = H.createOfflineChat({ mode, env: { ...PROD_FLAGS, ...env }, pack, ...(agent ? { agent } : {}), ownFacts: ownFacts ?? VERDICT_FACTS, clock: clock ?? VERDICT_CLOCK, householdMemory: true, taskAware: true, onEvent: event => notes.push(event.event) });
  const { pathLabel } = await import('../scripts/eval-chat-paths.mjs');
  return { ask: async question => { notes.length = 0; const { answer, events } = await chat.ask(question); return { answer, path: pathLabel({ answer, events, notes }) }; } };
}

test('E4 four cited evidence items still give a cited model answer', async () => {
  const { parseRenderedReference } = await import('../src/features/ai-analysis/prompt-pack.js');
  const extra = { pageNumber: 7, text: ['Non-medical items such as knee caps, walking aids and braces used during a knee replacement', 'stay are not payable and are listed in Annexure I of this policy.'].join('\n') };
  const unknown = { output: { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] }, totalUsage: { inputTokens: 50, outputTokens: 10 } };
  const agent = () => ({
    async generate({ prompt }) {
      if (!/Insurer wording|Policy passage|fact_id/.test(prompt) && /canonical_question/.test(prompt)) return unknown;
      let facts = [];
      try { facts = parseRenderedReference(prompt).payload.facts ?? []; } catch { return unknown; }
      const knee = facts.find(fact => /knee replacement is covered|Joint replacement surgery, including/.test(fact.value)) ?? facts[0];
      const words = String(knee.value).split(/\s+/);
      const evidence = Array.from({ length: 4 }, (_, i) => ({ fact_id: knee.fact_id, span: words.slice(i * 3, i * 3 + 3).join(' ') }));
      return { output: { status: 'extracted_unverified', headline: 'Knee replacement has a 24-month wait.', member: null, evidence, answer: 'Knee replacement is covered after a specific waiting period of 24 months.', factsUsed: [knee.fact_id] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
    },
  });
  const chat = await listWordingChat({ pagesOf: 'fixture', agent, extraPages: [extra] });
  const { answer, path } = await chat.ask('What is the waiting period for knee replacement?');
  assert.equal(path, 'model');
  assert.equal(flat(answer.answer), "Knee replacement is covered after a specific waiting period of 24 months (policy wording, page 6). Source: the insurer's general wording for your plan, not your uploaded documents.");
});

test('E5 admission and listed-wait lines behind CHAT_ADMISSION_FOCUS_ENABLED', async () => {
  const listedBase = `Depends - check with your insurer. It says: "Specific Waiting Period (Code - Excl02) The expenses related…" (policy wording, page 10). Source: the insurer's general wording for your plan, not your uploaded documents.`;
  const questions = ['Is cataract covered?', 'Hospitalised for dengue, how much will I pay?', 'Papa ko diabetes hai, foot ulcer ka admission covered hai?', 'Mummy ko cataract hai, covered hai?'];
  const on = await listWordingChat({ env: { CHAT_ADMISSION_FOCUS_ENABLED: 'true' } });
  const off = await listWordingChat();
  const results = { on: [], off: [] };
  for (const question of questions) { results.on.push(await on.ask(question)); results.off.push(await off.ask(question)); }
  // Flag off: the foot-ulcer question keeps the not-found line (byte-identical to base).
  assert.equal(results.off[2].path, 'not-found+router');
  assert.equal(flat(results.off[2].answer.answer), "This isn't in your documents or the insurer's wording.");
  // Flag on: the admission questions answer from the in-patient line.
  for (const index of [1, 2]) {
    assert.equal(results.on[index].path, 'model+router', questions[index]);
    assert.ok(flat(results.on[index].answer.answer).includes('The Company will pay the medical expenses for in-patient'), questions[index]);
  }
  // The listed-wait rows keep the quoted wording line in both modes with the stub model (same text as before the change).
  for (const index of [0, 3]) {
    assert.equal(results.on[index].path, results.off[index].path, questions[index]);
    assert.equal(flat(results.on[index].answer.answer), flat(results.off[index].answer.answer), questions[index]);
    assert.ok(flat(results.on[index].answer.answer).includes('Specific Waiting Period'), questions[index]);
  }
  assert.equal(flat(results.off[0].answer.answer), listedBase);
});

test('E6 over-cap bill keeps the held sum insured facts instead of the not-found line', async () => {
  const { NOT_FOUND_TEXT } = await import('../src/features/insurance-rules/chat-answer.js');
  const chat = await listWordingChat({ mode: 'unknown', pagesOf: 'fixture' });
  const { answer } = await chat.ask('My bill is 15 lakh and my sum insured is 10 lakh, how much will I pay?');
  const text = String(answer.answer);
  assert.ok(text.startsWith(OVER_CAP_LEAD), text);
  assert.ok(text.includes('10,00,000'), text);
  assert.ok(!text.includes(NOT_FOUND_TEXT), text);
});

const { NOT_FOUND_TEXT: NOT_FOUND } = await import('../src/features/insurance-rules/chat-answer.js');

// E12/E13: a claim-style admission case question answered by a stub model from the in-patient line (flag on).
const ADMISSION_PAGES = [
  { pageNumber: 3, text: ['SECTION B. BENEFITS', '1. In-patient Treatment', 'The Company will pay the medical expenses for in-patient care of the Insured Person', 'when hospitalised for more than 24 consecutive hours for an illness or injury that occurs', 'during the policy period, up to the sum insured.'].join('\n') },
  { pageNumber: 10, text: ['Specific Waiting Period (Code - Excl02)', 'The expenses related to the treatment of the listed conditions, surgeries and treatments shall be excluded until the expiry of 24 months of continuous coverage:', 'a. Cataract', 'b. Hernia of all types'].join('\n') },
];
async function admissionChat(style, notes, { pages = ADMISSION_PAGES, pick = /in-patient care/i, env = {} } = {}) {
  const H = await import('../scripts/lib/chat-quality-harness.mjs');
  const { buildPack } = await import('./fixtures/chat-quality/optima-like-pack.mjs');
  const { parseRenderedReference } = await import('../src/features/ai-analysis/prompt-pack.js');
  const { VERDICT_FACTS, VERDICT_CLOCK } = await import('./fixtures/chat-quality/verdict-facts-v1.mjs');
  const unknown = { output: { status: 'unknown', intent: 'unknown', canonical_question: '', sources: [] }, totalUsage: { inputTokens: 50, outputTokens: 10 } };
  const agent = () => ({ async generate({ prompt }) {
    if (!/Insurer wording|Policy passage|fact_id/.test(prompt) && /canonical_question/.test(prompt)) return unknown;
    let facts = []; try { facts = parseRenderedReference(prompt).payload.facts ?? []; } catch { return unknown; }
    const ip = facts.find(fact => pick.test(fact.value));
    if (!ip) return unknown;
    const start = ip.value.indexOf('The Company'); const span = ip.value.slice(start, start + 80);
    const answer = style === 'quote' ? `It says: "${span}".` : style === 'four-filler' ? 'Admission for an illness is paid up to the sum insured. It is described in the policy wording. Please see your policy schedule for the details.' : 'Admission for an illness is paid up to the sum insured.';
    const evidence = style.startsWith('four') ? Array.from({ length: 4 }, () => ({ fact_id: ip.fact_id, span })) : [{ fact_id: ip.fact_id, span }];
    return { output: { status: 'extracted_unverified', headline: 'Admission is covered.', member: null, evidence, answer, factsUsed: [ip.fact_id] }, totalUsage: { inputTokens: 100, outputTokens: 20 } };
  } });
  const pack = buildPack();
  pack.documents[0].pages = pages.map(page => ({ pageNumber: page.pageNumber, pageSha256: 'a'.repeat(64) }));
  pack.chunks = pages.map((page, i) => ({ id: `doc_${pack.version.versionId}:p${page.pageNumber}:c${i}`, documentId: pack.documents[0].documentId, pageNumber: page.pageNumber, text: page.text }));
  return H.createOfflineChat({ mode: 'ok', env: { ...PROD_FLAGS, CHAT_ADMISSION_FOCUS_ENABLED: 'true', ...env }, pack, agent, ownFacts: VERDICT_FACTS, clock: VERDICT_CLOCK, householdMemory: true, taskAware: true, onEvent: event => notes.push(event) });
}

test('E12 an evidence trim is logged as a chat_answer_repaired event', async () => {
  const notes = [];
  const chat = await admissionChat('four', notes);
  const { answer } = await chat.ask('Will my claim for dengue admission be paid?');
  assert.ok(!String(answer.answer).includes(NOT_FOUND), String(answer.answer));
  assert.ok(notes.some(event => event.event === 'chat_answer_repaired' && event.schemaField === 'evidence_bounds'), JSON.stringify(notes.map(event => event.event)));
});

test('E13 a model answer from the in-patient line keeps its reply on claim-style admission questions', async () => {
  for (const style of ['quote', 'paraphrase']) {
    const chat = await admissionChat(style, []);
    for (const question of ['Will my claim for dengue admission be paid?', 'Hospitalised for dengue, will my claim be approved?', 'Will the insurer pay my claim for typhoid admission?']) {
      const { answer } = await chat.ask(question);
      const text = flat(answer.answer);
      assert.ok(!text.includes(NOT_FOUND), `${style} | ${question} | ${text}`);
      assert.ok(text.includes('(policy wording, page 3)'), `${style} | ${question} | ${text}`);
    }
  }
});

test('E12b both repairs on one answer log two events, trim first', async () => {
  const notes = [];
  const chat = await admissionChat('four-filler', notes, { env: { CHAT_ANSWER_REPAIR_ENABLED: 'true' } });
  const { answer } = await chat.ask('Will my claim for dengue admission be paid?');
  assert.ok(!String(answer.answer).includes(NOT_FOUND), String(answer.answer));
  assert.deepEqual(notes.filter(event => event.event === 'chat_answer_repaired').map(event => event.schemaField), ['evidence_bounds', 'answer_sentences']);
});

test('E13b a model answer citing another clause with the same opening words still meets the case floor', async () => {
  const ambulance = { pageNumber: 7, text: ['5. Road Ambulance', 'The Company will pay the medical expenses incurred on road ambulance on admission; the claim is paid up to Rs 2,000 per hospitalisation.'].join('\n') };
  const chat = await admissionChat('quote', [], { pages: [...ADMISSION_PAGES, ambulance], pick: /road ambulance/i });
  for (const question of ['Will my claim for dengue admission be paid?', 'Will the insurer pay my claim for typhoid admission?']) {
    const { answer } = await chat.ask(question);
    assert.ok(flat(answer.answer).startsWith(NOT_FOUND), `${question} | ${flat(answer.answer)}`);
  }
});
