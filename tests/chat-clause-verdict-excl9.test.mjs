// EXCL9 clause verdict through the real chat v1 service (offline, stub model, synthetic wording pages).
// Why: the clause verdict (CHAT_CLAUSE_VERDICT_ENABLED) must give a printed-clause Yes or No when on, and stay byte-equal
// to today's answers when off or when the clause cannot be classified. Each corpus row runs with the flag off and on.
// Corpus v2 = the 57 round-1 rows + one regression row per PR #404 review finding (B1-B3, F1-F5), both directions,
// and the owner's Excl17 optional-infertility pin (2026-12-03).
// Round 3 (PR #411 review, rules R1-R5): rows the fail-safe rules leave to today's reply carry expect.base (their round-2 expectation is kept in
// r2expect), plain-question twins keep the F3/F4 coverage, and one row per rule runs both ways (finding R1..R5).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadTree } from './fixtures/chat-quality/clause-verdict-harness.mjs';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { loadCorpus } from '../scripts/eval-chat-paths.mjs';
import { PED_BLOCK_HEADING } from '../src/backend/services/ped-context.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const corpus = JSON.parse(readFileSync(join(HERE, 'fixtures/chat-quality/clause-verdict-corpus-v2.json'), 'utf8'));
const tree = await loadTree(ROOT);
const PROD_FLAGS = loadCorpus().flags;

// Offline rows (PED context, family members) use the shared quality harness with a pack built from the row's pages.
const packOf = pages => ({ packVersion: 'f'.repeat(64), product: { productId: 'prod_quality' }, version: { versionId: 'ver_q' },
  documents: [{ documentId: 'doc_ver_q', sha256: 'd'.repeat(64), pages: pages.map(p => ({ pageNumber: p.pageNumber, pageSha256: 'a'.repeat(64) })) }],
  chunks: pages.map((p, i) => ({ id: `doc_ver_q:p${p.pageNumber}:c${i}`, documentId: 'doc_ver_q', pageNumber: p.pageNumber, text: p.text })) });

async function run(row, env) {
  const pages = [...row.pages, ...row.extra].map(n => ({ pageNumber: n, text: corpus.pages[String(n)] }));
  const agent = row.model ? tree.stubAgent({ answer: () => ({ pick: new RegExp(row.model.pick), answer: row.model.answer }) }) : null;
  let r;
  if (row.harness === 'offline') {
    const fullEnv = { ...PROD_FLAGS, CHAT_ROUTER_ENABLED: 'true', CHAT_VERDICT_ENABLED: 'true', ...(row.env ?? {}), ...env };
    r = await createOfflineChat({ mode: 'ok', env: fullEnv, householdMemory: true, family: true, pedFamily: true, pack: packOf(pages), versionId: 'ver_q', ownFacts: [], ownClauses: [], agent }).ask(row.q);
  } else {
    const chat = tree.createChat({ pages, ownFacts: row.facts, ownClauses: row.clauses ?? [], agent, env: { ...(row.env ?? {}), ...env }, holdingIds: row.holdings ?? null });
    r = await chat.ask(row.q, row.body ?? {});
  }
  const a = r.answer ?? {};
  // #570: no row here is a limit question, so no card carries a limit class.
  assert.equal(Object.hasOwn(a.card ?? {}, 'limit'), false, `unexpected card.limit ${a.card?.limit}`);
  return { verdict: a.card?.verdict ?? null, rule: a.card?.ruleResultId ?? null, reply: String(a.answer ?? '') };
}

const ON = { CHAT_CLAUSE_VERDICT_ENABLED: 'true' };
const flat = reply => reply.replace(/\n/g, ' | ');
const byId = Object.fromEntries(corpus.rows.map(r => [r.id, r]));

for (const row of corpus.rows) {
  test(`corpus row ${row.id}${row.finding ? ` (${row.finding})` : ''}`, async () => {
    const off = await run(row, {});
    const on = await run(row, ON);
    const e = row.expect;
    assert.ok(!String(off.rule ?? '').startsWith('clause_verdict:'), 'flag off must not produce a clause verdict');
    if (e.base) {
      assert.equal(flat(on.reply), flat(off.reply));
      assert.equal(on.verdict, off.verdict);
      assert.equal(on.rule, off.rule);
      return;
    }
    assert.equal(on.verdict, e.verdict, flat(on.reply));
    if (e.rule) assert.equal(on.rule, e.rule);
    if (e.rulePrefix) assert.ok(String(on.rule ?? '').startsWith(e.rulePrefix), `rule ${on.rule}`);
    for (const s of e.include ?? []) assert.ok(on.reply.includes(s), `missing "${s}" in ${flat(on.reply)}`);
    for (const s of e.exclude ?? []) assert.ok(!on.reply.includes(s), `unexpected "${s}" in ${flat(on.reply)}`);
  });
}

const TAIL = "Source: the insurer's general wording for your plan, not your uploaded documents.";
const EXACT = JSON.parse(readFileSync(join(HERE, 'fixtures/chat-quality/clause-verdict-exact-v2.json'), 'utf8'));

// REV404 F3: on the model path the code body (reason + printed clause quote + source line) replaces the model text, whatever the model said.
for (const id of Object.keys(EXACT.replies)) {
  test(`exact reply ${id}`, async () => {
    const on = await run(byId[id], ON);
    assert.equal(flat(on.reply), EXACT.replies[id]);
    if (EXACT.rules[id]) assert.equal(on.rule, EXACT.rules[id]);
    assert.ok(!/fully covered|in full|reimbursable/.test(on.reply));
  });
}

test('exact replies end with the insurer source line on the wording path', () => {
  for (const id of ['dg17', 'dg18', 'r3_f3_comply_plain', 'infert', 'r3_r1_ectopic_yes']) assert.ok(EXACT.replies[id].endsWith(TAIL), id);
});

// REV404 F4: a printed exclusion No stands with PED context on (the same precedence a fact No has), and the PED block is still shown.
// The family harness has a member with diabetes, so the PED turn rule fires on the flag-off arm.
// EXCL9-R3 R3: "Mujhe diabetes hai." is a story sentence, so the Excl08 row (a clause with a carve-out) keeps today's reply; the precedence is proven on
// Excl17, which has no carve-out (R3 does not apply).
test('PED context on: printed exclusion No stands and the PED block stays', async () => {
  const row = byId.r3_f4_ped_x17;
  const off = await run(row, {});
  const on = await run(row, ON);
  assert.equal(off.rule, 'ped_context:turn', 'the PED step must be reached on the flag-off arm');
  assert.equal(on.verdict, 'not_covered');
  assert.ok(on.rule.startsWith('clause_verdict:'));
  assert.ok(on.reply.includes(PED_BLOCK_HEADING), flat(on.reply));
});

test('PED context on: a printed benefit Yes still falls to Depends', async () => {
  const on = await run(byId.f4_ped_yes, ON);
  assert.equal(on.verdict, 'depends');
  assert.equal(on.rule, 'ped_context:turn');
  assert.ok(on.reply.includes(PED_BLOCK_HEADING));
});

// FIX-GR002 / FIX-N036 (issue #400): through the real service with synthetic pages and a stub model that cites the given line.
const corpusPage = n => ({ pageNumber: n, text: corpus.pages[String(n)] });
const askService = async ({ pages, env, question, pick, answer, ownFacts = [] }) => {
  const agent = tree.stubAgent({ answer: () => ({ pick, answer }) });
  const chat = tree.createChat({ pages, ownFacts, agent, env });
  const r = await chat.ask(question);
  const a = r.answer ?? {};
  // #570: no row here is a limit question, so no card carries a limit class.
  assert.equal(Object.hasOwn(a.card ?? {}, 'limit'), false, `unexpected card.limit ${a.card?.limit}`);
  return { verdict: a.card?.verdict ?? null, rule: a.card?.ruleResultId ?? null, reply: String(a.answer ?? '') };
};

const ADD_ON_LIST_PAGE = { pageNumber: 90, text: 'The Policy offers following Add on Covers:\n1. Hospital Cash: Pays a fixed amount for each day of hospitalisation.\n8. Parenthood: Covers Maternity Expenses and New Born baby expenses up to the limit shown in the Policy Schedule.' };
const BASE_PLAN_COVER_PAGE = { pageNumber: 90, text: 'Gold plan benefits. 8. Parenthood: We will cover Maternity Expenses and New Born baby expenses up to the limit shown in the Policy Schedule.' };

test('FIX-GR002: an Excl18 No stands next to an add-on list cover line; the same line outside an add-on list keeps the old answer', async () => {
  const base = { question: 'Is maternity covered?', pick: /Excl18|childbirth/, answer: 'Maternity is excluded unless the optional cover is bought.' };
  const withAddOn = await askService({ ...base, pages: [corpusPage(33), corpusPage(34), ADD_ON_LIST_PAGE], env: ON });
  assert.equal(withAddOn.verdict, 'not_covered', flat(withAddOn.reply));
  assert.ok(withAddOn.rule.startsWith('clause_verdict:'), withAddOn.rule);
  const flagOff = await askService({ ...base, pages: [corpusPage(33), corpusPage(34), ADD_ON_LIST_PAGE], env: {} });
  assert.ok(!String(flagOff.rule ?? '').startsWith('clause_verdict:'));
  const basePlan = await askService({ ...base, pages: [corpusPage(33), corpusPage(34), BASE_PLAN_COVER_PAGE], env: ON });
  assert.ok(!String(basePlan.rule ?? '').startsWith('clause_verdict:'), `${basePlan.rule} ${flat(basePlan.reply)}`);
});

const APPLY_PAGES = [
  { pageNumber: 8, text: "Proportionate deduction shall not be applicable to 'ICU charges' under this policy for the insured person." },
  { pageNumber: 12, text: 'If the insured chooses a higher room, then Proportionate deduction as stated above shall only apply on ICU / ICCU room charges of the insured person.' },
];

test('FIX-N036: an apply question the model answers from one printed side shows both printed lines', async () => {
  const got = await askService({ question: 'Does proportionate deduction apply in ICU?', pages: APPLY_PAGES, env: ON, pick: /not be applicable/, answer: 'No, proportionate deduction does not apply to ICU charges.' });
  assert.match(got.reply, /not be applicable/, flat(got.reply));
  assert.match(got.reply, /shall only apply/, flat(got.reply));
});

test('FIX-N036: a question with no apply word keeps the one-sided model answer', async () => {
  const got = await askService({ question: 'What is proportionate deduction in ICU?', pages: APPLY_PAGES, env: ON, pick: /not be applicable/, answer: 'Proportionate deduction shall not be applicable to ICU charges.' });
  assert.doesNotMatch(got.reply, /shall only apply/, flat(got.reply));
});

// T1.4 (issue #418): printed-anchor and merged-clause rows through the real service (synthetic and public IRDAI wording).
const SPACED_COSMETIC_PAGE = { pageNumber: 93, text: 'Cosmetic or plastic Surgery: Code - Excl 08: Expenses for cosmetic or plastic surgery or any treatment to change appearance unless for reconstruction following an Accident, Burn(s) or Cancer.' };
const MERGED_PAGE = { pageNumber: 91, text: '7.6 Hazardous or Adventure sports: (Code- Excl09) (iv) Reversal of sterilization Expenses related to any treatment necessitated due to 7.15 Maternity: (Code Excl18) participation as a professional in hazardous or adventure sports, including scuba diving.' };

test('T1.4: a printed "Excl 08" anchor passes the guard, so the code No stands through the service; flag off keeps the old answer', async () => {
  const row = { question: 'Is cosmetic or plastic surgery covered?', pages: [SPACED_COSMETIC_PAGE, corpusPage(41), corpusPage(49)], pick: /Excl 08/, answer: 'Cosmetic surgery is excluded unless for reconstruction.' };
  const on = await askService({ ...row, env: ON });
  assert.equal(on.verdict, 'not_covered', flat(on.reply));
  assert.ok(on.rule.startsWith('clause_verdict:'), on.rule);
  const off = await askService({ ...row, env: {} });
  assert.ok(!String(off.rule ?? '').startsWith('clause_verdict:'), String(off.rule));
  const plain = await askService({ question: row.question, pages: [corpusPage(33), corpusPage(34), corpusPage(41), corpusPage(49)], pick: /Excl08/, answer: row.answer, env: ON });
  assert.equal(plain.verdict, 'not_covered', flat(plain.reply));
});

test('T1.4: a page that merged an Excl09 and an Excl18 clause gives no code verdict, for either topic', async () => {
  for (const [question, pick, answer] of [
    ['Is maternity covered?', /Maternity/, 'Maternity is not covered under this plan.'],
    ['Is scuba diving covered?', /scuba/, 'Scuba diving is excluded for professionals.'],
  ]) {
    const got = await askService({ question, pages: [MERGED_PAGE, corpusPage(41), corpusPage(49)], pick, answer, env: ON });
    assert.ok(!String(got.rule ?? '').startsWith('clause_verdict:'), `${question}: ${got.rule} ${flat(got.reply)}`);
    assert.ok(!/professional/i.test(got.reply) || got.verdict !== 'not_covered', `${question}: ${flat(got.reply)}`);
  }
});

// C05 (F3): the person's own schedule row "Cumulative Bonus: Not Covered" answers the bonus question with No and shows the row.
// Synthetic insurer wording page (the generic "10% or 25%" text that used to win with a Depends) and a synthetic own schedule clause.
const GENERIC_BONUS_PAGE = { pageNumber: 11, text: 'Cumulative Bonus: Base sum insured is increased by 10% or 25% for each claim free year, subject to a maximum of 100% of the base sum insured regardless of claims.' };
const BONUS_ROW_CLAUSE = { clauseId: 'clause-bonus-row', page: 2, kind: 'schedule', text: 'Cumulative Bonus: Not Covered' };
const askBonus = ({ ownClauses = [], holdingIds = null, env = ON, question = 'Do I get a no-claim bonus?' } = {}) => {
  const chat = tree.createChat({ pages: [GENERIC_BONUS_PAGE], ownFacts: [], ownClauses, env, holdingIds });
  return chat.ask(question).then(r => ({ verdict: r.answer?.card?.verdict ?? null, rule: r.answer?.card?.ruleResultId ?? null, reply: String(r.answer?.answer ?? ''), card: r.answer?.card }));
};

test('C05: an own schedule "Cumulative Bonus: Not Covered" row gives a not_covered card that shows the row', async () => {
  const got = await askBonus({ ownClauses: [BONUS_ROW_CLAUSE] });
  assert.equal(got.verdict, 'not_covered', flat(got.reply));
  assert.ok(got.rule.startsWith('clause_verdict:'), got.rule);
  assert.ok(got.reply.includes('Cumulative Bonus: Not Covered'), flat(got.reply));
  assert.ok(!/10% or 25%/.test(got.reply), flat(got.reply));
});

test('C05: the same question without the schedule row keeps today\'s Depends', async () => {
  const got = await askBonus({ ownClauses: [] });
  assert.equal(got.verdict, 'depends', flat(got.reply));
  assert.ok(!String(got.rule).startsWith('clause_verdict:'), got.rule);
});

test('C05: a schedule row that prints a percentage keeps today\'s answer', async () => {
  const got = await askBonus({ ownClauses: [{ ...BONUS_ROW_CLAUSE, text: 'Cumulative Bonus: 10% per year, max 100%' }] });
  assert.notEqual(got.verdict, 'not_covered', flat(got.reply));
});

test('C05: two holdings keep today\'s answer', async () => {
  const got = await askBonus({ ownClauses: [BONUS_ROW_CLAUSE], holdingIds: ['holding-a', 'holding-b'] });
  assert.notEqual(got.verdict, 'not_covered', flat(got.reply));
});

test('C05: a bonus-protection question (other topic) keeps today\'s answer', async () => {
  const got = await askBonus({ ownClauses: [{ ...BONUS_ROW_CLAUSE, text: 'No claim bonus protection: Not Covered' }], question: 'Is there no-claim bonus protection?' });
  assert.notEqual(got.verdict, 'not_covered', flat(got.reply));
});

test('C05: with the clause verdict flag off, an own "Not Covered" row keeps today\'s answer', async () => {
  const got = await askBonus({ ownClauses: [BONUS_ROW_CLAUSE], env: {} });
  assert.notEqual(got.verdict, 'not_covered', flat(got.reply));
  assert.ok(!String(got.rule ?? '').startsWith('clause_verdict:'), String(got.rule));
});

// Review R3: the schedule-row seed carries the same turn exclusions as the clause-verdict block (a member-prefixed or case turn has its own answer).
// Runs on the family harness, where "Dad" resolves to a household member (the plain harness has no members, so the member prefix never applies there).
const askBonusFamily = question => createOfflineChat({ mode: 'ok', env: { ...PROD_FLAGS, CHAT_ROUTER_ENABLED: 'true', CHAT_VERDICT_ENABLED: 'true', ...ON }, householdMemory: true, family: true, pedFamily: true,
  pack: packOf([GENERIC_BONUS_PAGE]), versionId: 'ver_q', ownFacts: [], ownClauses: [BONUS_ROW_CLAUSE], agent: null }).ask(question)
  .then(r => ({ verdict: r.answer?.card?.verdict ?? null, rule: r.answer?.card?.ruleResultId ?? null, reply: String(r.answer?.answer ?? '') }));

test('review R3: a member-prefixed bonus question ("Is dad covered for the no-claim bonus?") gets no schedule-row No', async () => {
  const got = await askBonusFamily('Is dad covered for the no-claim bonus?');
  assert.ok(!got.reply.includes('Your policy schedule shows'), flat(got.reply));
  assert.ok(!String(got.rule ?? '').startsWith('clause_verdict:'), String(got.rule));
});

test('review R3 control: the same family harness with no person named keeps the schedule-row No', async () => {
  const got = await askBonusFamily('Do I get a no-claim bonus?');
  assert.equal(got.verdict, 'not_covered', flat(got.reply));
});

// Review R1 / R2 through the service: Nil and a bar-separated heading row never back a No.
test('review R1/R2: "Cumulative Bonus: Nil" and a bar-separated row keep today\'s answer', async () => {
  for (const text of ['Cumulative Bonus: Nil', 'Cumulative Bonus | Not Applicable | 50%']) {
    const got = await askBonus({ ownClauses: [{ ...BONUS_ROW_CLAUSE, text }] });
    assert.notEqual(got.verdict, 'not_covered', `${text}: ${flat(got.reply)}`);
  }
});
