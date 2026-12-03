// EXCL9 clause verdict through the real chat v1 service (offline, stub model, synthetic wording pages).
// Why: the clause verdict (CHAT_CLAUSE_VERDICT_ENABLED) must give a printed-clause Yes or No when on, and stay byte-equal
// to today's answers when off or when the clause cannot be classified. Each corpus row runs with the flag off and on.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadTree } from './fixtures/chat-quality/clause-verdict-harness.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const corpus = JSON.parse(readFileSync(join(HERE, 'fixtures/chat-quality/clause-verdict-corpus-v1.json'), 'utf8'));
const tree = await loadTree(ROOT);

async function run(row, env) {
  const pages = [...row.pages, ...row.extra].map(n => ({ pageNumber: n, text: corpus.pages[String(n)] }));
  const re = row.model ? new RegExp(row.model.pick) : null;
  const agent = row.model ? tree.stubAgent({ answer: () => ({ pick: re, answer: row.model.answer }) }) : null;
  const chat = tree.createChat({ pages, ownFacts: row.facts, agent, env });
  const r = await chat.ask(row.q);
  const a = r.answer ?? {};
  return { verdict: a.card?.verdict ?? null, rule: a.card?.ruleResultId ?? null, reply: String(a.answer ?? '') };
}

const same = (on, off) => on.reply === off.reply && on.verdict === off.verdict && on.rule === off.rule;
const ON = { CHAT_CLAUSE_VERDICT_ENABLED: 'true' };
const flat = reply => reply.replace(/\n/g, ' | ');
const byId = Object.fromEntries(corpus.rows.map(r => [r.id, r]));

for (const row of corpus.rows) {
  test(`corpus row ${row.id}`, async () => {
    const off = await run(row, {});
    const on = await run(row, ON);
    const e = row.expect;
    if (e.base) {
      assert.equal(on.reply, off.reply);
      assert.equal(on.verdict, off.verdict);
      assert.equal(on.rule, off.rule);
      return;
    }
    assert.equal(on.verdict, e.verdict);
    if (e.rulePrefix) assert.ok(String(on.rule ?? '').startsWith(e.rulePrefix), `rule ${on.rule}`);
    for (const s of e.include ?? []) assert.ok(on.reply.includes(s), `missing "${s}" in ${flat(on.reply)}`);
    for (const s of e.exclude ?? []) assert.ok(!on.reply.includes(s), `unexpected "${s}"`);
    assert.ok(off.verdict !== on.verdict || !String(off.rule ?? '').startsWith('clause_verdict:'), 'flag off must not produce a clause verdict');
  });
}

const TAIL = "Source: the insurer's general wording for your plan, not your uploaded documents.";
const EXCL18_LEAD = `No. The insurer's wording lists this as a standard exclusion (Excl18, page 34), except "ectopic pregnancy". It is covered only if your plan includes an optional maternity cover.`;
const EXACT = {
  dg17: `No. The insurer's wording lists this as a standard exclusion (Excl08, page 33), except "for reconstruction following an Accident, Burn(s) or Cancer or as part of Medically Necessary Treatment to remove a direct and immediate...". |  | The plan wording excludes cosmetic or plastic surgery unless performed for reconstruction following an accident, burns, cancer, or as medically necessary treatment to remove an immediate health risk (policy wording, page 33). |  | ${TAIL}`,
  dg18: `No. The insurer's wording excludes this only when it is done as a professional (Excl09, page 33); amateur participation is not excluded by this clause. |  | The plan wording excludes expenses for any treatment necessitated by participation as a professional in hazardous or adventure sports (policy wording, page 33). |  | ${TAIL}`,
  gr002: `${EXCL18_LEAD} |  | The plan wording excludes medical treatment expenses traceable to childbirth and maternity, except for ectopic pregnancy (policy wording, page 34). |  | ${TAIL}`,
  gr002_comply: `${EXCL18_LEAD} |  | "Maternity: Code - Excl18: i. Medical treatment expenses traceable to childbirth (including complicated deliveries and caesarean sections incurred during…" |  | ${TAIL}`,
  dg12: `Yes. The insurer's wording covers AYUSH treatment, for in-patient care only (page 12). |  | AYUSH treatment: AYUSH treatment is covered (from the insurer's wording).`,
};

for (const id of ['dg17', 'dg18', 'gr002', 'gr002_comply', 'dg12']) {
  test(`exact reply ${id}`, async () => {
    const on = await run(byId[id], ON);
    assert.equal(flat(on.reply), EXACT[id]);
    if (id === 'gr002' || id === 'gr002_comply') assert.ok(!on.reply.includes('fully covered'));
    if (id === 'dg17') assert.equal(on.rule, 'clause_verdict:571ef70f9baa0b1a');
    if (id === 'dg12') assert.equal(on.rule, 'clause_verdict:7540c15fa5d99109');
  });
}

// A member-prefixed turn keeps today's answer: the clause step is gated off for it.
const dg17 = byId.dg17;
test('must stay as flag off: member_prefixed', async () => {
  const row = { ...dg17, q: 'Is cosmetic surgery covered for my wife?' };
  const off = await run(row, {});
  const on = await run(row, ON);
  assert.ok(same(on, off), `${flat(on.reply)} vs ${flat(off.reply)}`);
});

// A printed exclusion No stands with PED context on, the same precedence a fact No already has (the PED turn rule is skipped for a code not_covered).
test('PED context on: printed exclusion No still stands', async () => {
  const PED = { CHAT_PED_CONTEXT_ENABLED: 'true' };
  const off = await run(dg17, PED);
  const on = await run(dg17, { ...PED, ...ON });
  assert.equal(off.verdict, 'depends');
  assert.equal(on.verdict, 'not_covered');
  assert.equal(flat(on.reply), EXACT.dg17);
  assert.equal(on.rule, 'clause_verdict:571ef70f9baa0b1a');
});
