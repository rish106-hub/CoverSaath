// V08 dispute judge plumbing (plan P3). No model calls: a judge subagent (Fable; Opus for final calls) reads the bundle with the
// fixed rubric (scripts/live-run/v08-dispute-rubric.md) and writes one verdict line per id.
//   bundle: node scripts/live-run/v08-judge.mjs --run <dir> [--golden path] [--split file]
//           reads <run>/disputes.jsonl, writes <run>/judge-input.jsonl (question, expected short_answer + value + kind, evidence
//           quotes, reply). Held-out rows are bundled only when V08_HELDOUT_OK=1.
//   merge:  node scripts/live-run/v08-judge.mjs --run <dir> --merge <judge-output.jsonl> [--final <opus-output.jsonl>]
//           verdicts {id, correct, reason, contradicts_evidence, extra_claims} are applied to <run>/eval.jsonl ->
//           <run>/eval.judged.jsonl with correct_final (verdict for disputed rows, code `correct` otherwise). --final verdicts
//           (Opus) override --merge verdicts for the same id. Ids not in disputes are rejected; disputes with no verdict are listed
//           and keep the code value with judge "missing".
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifySplit } from './v08-score.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const run = arg('run');
if (!run) { console.error('usage: --run <dir> [--merge judge-output.jsonl [--final opus-output.jsonl]] [--golden path] [--split file]'); process.exit(2); }
const findFile = p => (isAbsolute(p) || existsSync(resolve(p)) ? resolve(p) : join(HERE, p));
const readJsonl = async p => (await readFile(p, 'utf8')).split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
const writeJsonl = (p, rows) => writeFile(p, rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), { mode: 0o600 });

const heldoutOk = process.env.V08_HELDOUT_OK === '1';
const splitFile = JSON.parse(await readFile(findFile(arg('split') ?? process.env.V08_SPLIT_FILE ?? join(HERE, '../../../CoverSaath-evaldata/v08/split-v2.json')), 'utf8'));
const sv = verifySplit(splitFile);
if (!sv.ok) { console.error(`split check failed: ${sv.reason}`); process.exit(2); }
const allowed = id => { const s = splitFile.split[id]; return s === 'dev' || (s === 'heldout' && heldoutOk); };
const golden = new Map(JSON.parse(await readFile(findFile(arg('golden') ?? 'v08-golden-v2.json'), 'utf8')).map(i => [i.id, i]));
const disputes = existsSync(join(run, 'disputes.jsonl')) ? await readJsonl(join(run, 'disputes.jsonl')) : [];

export const VERDICT_KEYS = ['id', 'correct', 'reason', 'contradicts_evidence', 'extra_claims'];
export function validVerdict(v) {
  return v && typeof v.id === 'string' && typeof v.correct === 'boolean' && typeof v.reason === 'string' && typeof v.contradicts_evidence === 'boolean' && typeof v.extra_claims === 'boolean';
}

if (!arg('merge')) {
  const bundle = []; let held = 0; let unknown = 0;
  for (const d of disputes) {
    if (!allowed(d.id)) { held++; continue; }
    const it = golden.get(d.id);
    if (!it) { unknown++; continue; }
    bundle.push({
      id: d.id, question: it.question,
      expected: { kind: it.expected?.kind ?? null, short_answer: it.expected?.short_answer ?? null, value: it.expected?.value ?? null },
      evidence: (it.evidence ?? []).map(e => ({ page: e.page, quote: e.quote })),
      reply: d.reply ?? null,
      rubric: 'scripts/live-run/v08-dispute-rubric.md',
    });
  }
  await writeJsonl(join(run, 'judge-input.jsonl'), bundle);
  console.log(`judge-input: ${bundle.length} bundled, ${held} held-out skipped${heldoutOk ? '' : ' (V08_HELDOUT_OK unset)'}, ${unknown} not in golden`);
  process.exit(0);
}

const verdicts = new Map();
const disputed = new Set(disputes.map(d => d.id));
const rejected = [];
for (const [file, tier] of [[arg('merge'), 'fable'], [arg('final'), 'opus']]) {
  if (!file) continue;
  for (const v of await readJsonl(file)) {
    if (!validVerdict(v)) { rejected.push({ id: v?.id ?? null, why: 'shape' }); continue; }
    if (!disputed.has(v.id)) { rejected.push({ id: v.id, why: 'not a dispute' }); continue; }
    if (!allowed(v.id)) { rejected.push({ id: v.id, why: 'held-out' }); continue; }
    verdicts.set(v.id, { ...v, tier });
  }
}
const rows = await readJsonl(join(run, 'eval.jsonl'));
const missing = [];
const judged = rows.map(r => {
  if (!disputed.has(r.id)) return { ...r, correct_final: r.correct, judge: null };
  const v = verdicts.get(r.id);
  if (!v) { missing.push(r.id); return { ...r, correct_final: r.correct, judge: 'missing' }; }
  return { ...r, correct_final: v.correct, judge: v.tier, judge_reason: v.reason, judge_contradicts_evidence: v.contradicts_evidence, judge_extra_claims: v.extra_claims };
});
await writeJsonl(join(run, 'eval.judged.jsonl'), judged);
const flipped = judged.filter(r => r.judge && r.judge !== 'missing' && r.correct_final !== r.correct).length;
console.log(`merged ${verdicts.size} verdicts into ${judged.length} rows (${flipped} flipped to correct); rejected ${rejected.length}${rejected.length ? ` ${JSON.stringify(rejected.slice(0, 10))}` : ''}; disputes with no verdict ${missing.length}${missing.length ? `: ${missing.filter(allowed).join(' ')}` : ''}`);
