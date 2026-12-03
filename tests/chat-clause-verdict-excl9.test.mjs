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
