// D-02 (b): when the model says unknown but a printed clause decides, the chat keeps the code's clause verdict and quote.
// Why: the fixed not-found text ("This isn't in your documents...") was shown for questions the no-model path answers with a printed
// exclusion No (or a Depends), because the unknown decline ran before the clause verdict. Offline, stub model, synthetic wording pages only.
// Rows: K1-K3 kept (three clause shapes), S1 sweep over the whole clause corpus (kept equals no-model, everything else equals today),
// D1 Depends kept with its reason, M1-M5 must-not-change (true absence, own fact, multi-holding, flag off, metric).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadTree } from './fixtures/chat-quality/clause-verdict-harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const corpus = JSON.parse(readFileSync(join(HERE, 'fixtures/chat-quality/clause-verdict-corpus-v2.json'), 'utf8'));
const tree = await loadTree(ROOT);

const ON = { CHAT_CLAUSE_VERDICT_ENABLED: 'true' };
const ABSENCE = "This isn't in your documents or the insurer's wording.";
// Same wording as tests/clause-verdict-excl9.test.mjs:10 (EXCL09).
const EXCL09 = 'Hazardous or Adventure Sports: Code – Excl09: Expenses related to any treatment necessitated due to participation as a professional in Hazardous or Adventure sports, including but not limited to, para-jumping, rock climbing, mountaineering, rafting, motor racing, horse racing or scuba diving, hand gliding, sky diving, deep-sea diving.';
const INPATIENT_LINE = 'In-patient Care: The Company shall indemnify the Medical Expenses incurred by the Insured Person for hospitalisation of at least twenty four consecutive hours during the Policy Period.';
const SHAPE_A = [{ pageNumber: 24, text: EXCL09 }, { pageNumber: 5, text: INPATIENT_LINE }];
const pagesOf = numbers => numbers.map(n => ({ pageNumber: n, text: corpus.pages[String(n)] }));

const unknownAgent = log => tree.stubAgent({ answer: null, log });

async function run(pages, q, { env = {}, agent = null, facts = [], holdingIds = null, events = [], body = {}, clauses = [] } = {}) {
  const chat = tree.createChat({ pages, ownFacts: facts, ownClauses: clauses, agent, env, holdingIds, events });
  const r = await chat.ask(q, body);
  const a = r.answer ?? {};
  return { verdict: a.card?.verdict ?? null, rule: a.card?.ruleResultId ?? null, reply: String(a.answer ?? ''), card: a.card ?? null };
}

const isClauseRule = rule => String(rule ?? '').startsWith('clause_verdict:');

async function keptRow(pages, q) {
  const log = [];
  const unknown = await run(pages, q, { env: ON, agent: unknownAgent(log) });
  const noModel = await run(pages, q, { env: ON });
  return { unknown, noModel, log };
}

function assertKept({ unknown, noModel, log }) {
  assert.ok(isClauseRule(noModel.rule), `no-model run must carry a clause rule, got ${noModel.rule}`);
  assert.ok(isClauseRule(unknown.rule), `unknown run rule ${unknown.rule}: ${unknown.reply}`);
  assert.equal(unknown.verdict, noModel.verdict);
  assert.equal(unknown.rule, noModel.rule);
  assert.equal(unknown.reply, noModel.reply);
  assert.ok(log.some(entry => entry.task === 'answer'), 'the model must have been called');
}

test('K1 insurer shape A (Excl09, page 24): unknown model keeps the clause No', async () => {
  const row = await keptRow(SHAPE_A, 'Are treatments for hazardous or adventure sports injuries covered?');
  assert.equal(row.noModel.verdict, 'not_covered');
  assert.equal(row.unknown.verdict, 'not_covered');
  assertKept(row);
});

test('K2 insurer shape B (Excl08, corpus page 33): unknown model keeps the clause No', async () => {
  const row = await keptRow(pagesOf([33]), 'Is cosmetic or plastic surgery covered?');
  assertKept(row);
});

test('K3 insurer shape C (Excl17, corpus page 38): unknown model keeps the clause verdict', async () => {
  const row = await keptRow(pagesOf([38]), 'Is IVF covered?');
  assertKept(row);
});

// S1: every non-offline corpus row, three arms. Computed once and shared with D1.
let sweepPromise = null;
function sweep() {
  sweepPromise ??= (async () => {
    const out = [];
    for (const row of corpus.rows.filter(r => r.harness !== 'offline')) {
      const pages = pagesOf([...row.pages, ...row.extra]);
      const args = { facts: row.facts, clauses: row.clauses ?? [], holdingIds: row.holdings ?? null, body: row.body ?? {} };
      const log = [];
      const unknownOn = await run(pages, row.q, { ...args, env: { ...(row.env ?? {}), ...ON }, agent: unknownAgent(log) });
      const noModelOn = await run(pages, row.q, { ...args, env: { ...(row.env ?? {}), ...ON } });
      const unknownOff = await run(pages, row.q, { ...args, env: { ...(row.env ?? {}) }, agent: unknownAgent([]) });
      out.push({ id: row.id, unknownOn, noModelOn, unknownOff, modelCalled: log.some(entry => entry.task === 'answer') });
    }
    return out;
  })();
  return sweepPromise;
}

test('S1 sweep: kept rows equal the no-model answer, every other row equals today', async t => {
  const rows = await sweep();
  const kept = rows.filter(r => isClauseRule(r.unknownOn.rule));
  const byVerdict = {};
  let unchanged = 0;
  let modelCalledUnchanged = 0;
  for (const r of rows) {
    if (isClauseRule(r.unknownOn.rule)) {
      byVerdict[r.unknownOn.verdict] = (byVerdict[r.unknownOn.verdict] ?? 0) + 1;
      assert.equal(r.unknownOn.reply, r.noModelOn.reply, `${r.id} reply`);
      assert.equal(r.unknownOn.verdict, r.noModelOn.verdict, `${r.id} verdict`);
      assert.equal(r.unknownOn.rule, r.noModelOn.rule, `${r.id} rule`);
    } else {
      unchanged += 1;
      if (r.modelCalled) modelCalledUnchanged += 1;
      assert.equal(r.unknownOn.reply, r.unknownOff.reply, `${r.id} reply`);
      assert.equal(r.unknownOn.verdict, r.unknownOff.verdict, `${r.id} verdict`);
      assert.equal(r.unknownOn.rule, r.unknownOff.rule, `${r.id} rule`);
    }
  }
  const summary = `S1 kept=${kept.length} byVerdict=${JSON.stringify(byVerdict)} unchanged=${unchanged} modelCalledUnchanged=${modelCalledUnchanged} total=${rows.length}`;
  t.diagnostic(summary);
  console.log(summary);
  assert.ok(kept.length >= 40, summary);
  assert.ok(modelCalledUnchanged >= 1, `no unchanged row had the model called: ${summary}`);
});

test('D1 Depends: a kept Depends row keeps its reason, same as the no-model answer', async () => {
  const rows = await sweep();
  const depends = rows.filter(r => isClauseRule(r.unknownOn.rule) && r.unknownOn.verdict === 'depends');
  assert.ok(depends.length >= 1, `no kept depends row in the sweep (kept verdicts: ${rows.filter(r => isClauseRule(r.unknownOn.rule)).map(r => r.unknownOn.verdict).join(',')})`);
  for (const r of depends) assert.equal(r.unknownOn.reply, r.noModelOn.reply, r.id);
});

test('M1 true absence: no clause line, the not-found text stands', async () => {
  const pages = [{ pageNumber: 5, text: INPATIENT_LINE }];
  const r = await run(pages, 'Is cord blood banking covered?', { env: ON, agent: unknownAgent([]) });
  assert.equal(r.reply, ABSENCE);
  assert.equal(r.verdict, 'unknown');
});

// M2 uses maternity: its primary keys are waiting_maternity and maternity_covered (the cosmetic topic has none).
const MATERNITY_PAGES = [33, 34, 35, 36, 37, 38, 41, 49];
const MATERNITY_Q = 'Is maternity covered?';
const OWN_WAIT = { factKey: 'waiting_maternity', tier: 'own_pdf', status: 'extracted_unverified', value: { days: 730 } };

test('M2a maternity, no own facts: unknown model keeps the no-model clause answer', async () => {
  const pages = pagesOf(MATERNITY_PAGES);
  const unknown = await run(pages, MATERNITY_Q, { env: ON, agent: unknownAgent([]) });
  const noModel = await run(pages, MATERNITY_Q, { env: ON });
  assert.notEqual(unknown.verdict, 'unknown', unknown.reply);
  assert.equal(unknown.reply, noModel.reply);
  assert.equal(unknown.verdict, noModel.verdict);
  assert.equal(unknown.rule, noModel.rule);
});

test('M2b maternity with an own primary fact: unchanged from the flag-off run', async () => {
  const pages = pagesOf(MATERNITY_PAGES);
  const on = await run(pages, MATERNITY_Q, { env: ON, agent: unknownAgent([]), facts: [OWN_WAIT] });
  const off = await run(pages, MATERNITY_Q, { env: {}, agent: unknownAgent([]), facts: [OWN_WAIT] });
  assert.equal(on.reply, off.reply);
  assert.deepEqual(on.card, off.card);
});

test('M3 multi-holding: unknown model with two holdings is unchanged from the flag-off run', async () => {
  const q = 'Are treatments for hazardous or adventure sports injuries covered?';
  const holdingIds = ['hold-a', 'hold-b'];
  const on = await run(SHAPE_A, q, { env: ON, agent: unknownAgent([]), holdingIds });
  const off = await run(SHAPE_A, q, { env: {}, agent: unknownAgent([]), holdingIds });
  assert.equal(on.reply, off.reply);
  assert.equal(on.verdict, off.verdict);
  assert.equal(on.rule, off.rule);
});

test('M4 flag off: unknown model still gets the not-found text', async () => {
  const r = await run(SHAPE_A, 'Are treatments for hazardous or adventure sports injuries covered?', { env: {}, agent: unknownAgent([]) });
  assert.equal(r.reply, ABSENCE);
});

test('M5 metric: a kept turn still reports one model_unknown event', async () => {
  const events = [];
  await run(SHAPE_A, 'Are treatments for hazardous or adventure sports injuries covered?', { env: ON, agent: unknownAgent([]), events });
  const failed = events.filter(e => e.event === 'chat_model_failed' || e.name === 'chat_model_failed' || e.type === 'chat_model_failed');
  assert.equal(failed.length, 1, JSON.stringify(events).slice(0, 600));
  assert.equal(failed[0].code, 'model_unknown');
});
