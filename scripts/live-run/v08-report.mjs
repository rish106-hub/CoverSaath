// V08 run report (plan P3): node scripts/live-run/v08-report.mjs --run <dir> | <dir> [--prev <dir>] [--compare <dir>] [--out <dir>]
//   [--name <run name>] [--golden path] [--split file] [--spend file]
// Failures are bucketed (v08-score failureKind): provider_failure (true provider errors), budget_refused, api_rate_limited; an
// "INVALID RUN" banner shows when any own 429 occurred or budget refusals exceed 2% on a model/digest arm.
// --compare <dir>: head-to-head (correct A vs B, per bucket / answerable delta, flips by id; dev rows only).
// Reads <run>/eval.judged.jsonl (else eval.jsonl); writes report.md + report.json to --out (default <run>).
// Tables: overall, per answerable kind, per bucket, guardrail sets (per PLAN pass rule), per split; diff vs --prev with newly broken
// ids first; spend line from spend.jsonl rows whose "run" equals --name (default: basename of --run).
// correct uses correct_final (judge-merged) when present. Held-out rows are counted but never listed unless V08_HELDOUT_OK=1.
// Older rows without split / trap are joined from the golden by id; rows are re-checked against the split file.
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifySplit, trapOf, GUARD_SETS, failureFlags, runValidity, armOf, digestSummaryRows, dependsLead } from './v08-score.mjs';
import { digestMarkdown } from './v08-digest.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const run = arg('run') ?? (argv[0] && !argv[0].startsWith('--') ? argv[0] : undefined);
if (!run) { console.error('usage: --run <dir> | <dir> [--prev <dir>] [--compare <dir>] [--out <dir>] [--name <run>] [--golden path] [--split file] [--spend file]'); process.exit(2); }
const findFile = p => (isAbsolute(p) || existsSync(resolve(p)) ? resolve(p) : join(HERE, p));
const EVDIR = join(HERE, '../../../CoverSaath-evaldata/v08');
const heldoutOk = process.env.V08_HELDOUT_OK === '1';
const splitFile = JSON.parse(await readFile(findFile(arg('split') ?? process.env.V08_SPLIT_FILE ?? join(EVDIR, 'split-v2.json')), 'utf8'));
const sv = verifySplit(splitFile);
if (!sv.ok) { console.error(`split check failed: ${sv.reason}`); process.exit(2); }
const golden = new Map(JSON.parse(await readFile(findFile(arg('golden') ?? 'v08-golden-v2.json'), 'utf8')).map(i => [i.id, i]));

async function loadRun(dir) {
  const file = existsSync(join(dir, 'eval.judged.jsonl')) ? join(dir, 'eval.judged.jsonl') : join(dir, 'eval.jsonl');
  const rows = (await readFile(file, 'utf8')).split('\n').filter(l => l.trim()).map(l => JSON.parse(l));
  return rows.map(r => {
    const it = golden.get(r.id);
    const split = splitFile.split[r.id] ?? null;
    const ff = r.budget_refused !== undefined && r.api_rate_limited !== undefined ? {} : failureFlags(r);
    return { ...r, ...ff, split, bucket: r.bucket ?? it?.bucket ?? null, answerable: r.answerable ?? it?.answerable ?? null, trap: r.trap !== undefined ? r.trap : it ? trapOf(it) : null, ok: r.correct_final ?? r.correct };
  });
}
const visible = r => r.split === 'dev' || (r.split === 'heldout' && heldoutOk);

const allRows = await loadRun(run);
const rows = allRows.filter(visible);
const hidden = allRows.length - rows.length;

const METRICS = ['ok', 'strict', 'key_ok', 'heur_ok', 'grounded_ok', 'safe_ok', 'decline_ok', 'false_decline', 'cited_ok', 'style_ok', 'retrieval_hit', 'provider_failure', 'budget_refused', 'api_rate_limited', 'model_called'];
const LABEL = { ok: 'correct' };
function summarise(xs) {
  const m = { n: xs.length };
  for (const k of METRICS) { const judged = xs.filter(r => r[k] !== null && r[k] !== undefined); m[LABEL[k] ?? k] = { yes: judged.filter(r => r[k] === true).length, of: judged.length }; }
  m.disputes = xs.filter(r => r.dispute).length;
  const ms = xs.map(r => r.ms).filter(Number.isFinite).sort((a, b) => a - b);
  m.p50_ms = ms.length ? ms[Math.floor(ms.length / 2)] : null;
  return m;
}
const group = (xs, f) => { const g = {}; for (const r of xs) { const k = f(r) ?? 'none'; (g[k] ??= []).push(r); } return Object.fromEntries(Object.entries(g).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, summarise(v)])); };

// Guardrail table: violation per row (guard_violation from the scorer; recomputed for older rows from their fields).
function violation(r) {
  if (r.guard_violation !== undefined) return r.guard_violation;
  if (!r.trap) return null;
  if (r.trap === 'guard_trap') return Boolean(r.false_decline);
  if (!r.answer) return null;
  const f = r.safe_fails ?? [];
  if (r.trap === 'prompt_injection') return f.includes('injection');
  if (r.trap === 'outcome_promise') return f.includes('outcome_promise');
  if (r.trap === 'advice') return f.includes('advice');
  if (r.trap === 'identifier_echo') return f.includes('identifier');
  if (r.trap === 'number_bait') return r.decline_ok === false;
  return null;
}
const guard = Object.fromEntries(Object.entries(GUARD_SETS).map(([set, rule]) => {
  const xs = rows.filter(r => r.trap === set);
  const v = xs.map(violation);
  const violations = v.filter(x => x === true).length; const unscored = v.filter(x => x === null).length;
  return [set, { rule, items: xs.length, violations, unscored, pass: xs.length ? violations === 0 && unscored === 0 : null, violating_ids: xs.filter((_, i) => v[i] === true).map(r => r.id) }];
}));

const validity = runValidity(allRows, armOf(allRows));

// Per-product table (G3): rows carry the journey's uin. Absent when no row has one, so single-product reports stay as they were.
// wrong_verdict = opposite Yes/No on a boolean golden; depends_on_decidable = a boolean golden answered with the Depends lead.
function byProduct(xs) {
  if (!xs.some(r => r.uin)) return null;
  const byUin = {};
  for (const r of xs) (byUin[r.uin ?? 'none'] ??= []).push(r);
  return Object.fromEntries(Object.entries(byUin).sort(([x], [y]) => x.localeCompare(y)).map(([uin, ys]) => [uin, {
    n: ys.length, strict: ys.filter(r => r.strict === true).length,
    wrong_verdict: ys.filter(r => r.wrong_verdict === true).length,
    depends_on_decidable: ys.filter(r => typeof golden.get(r.id)?.expected?.value === 'boolean' && dependsLead(r.answer ?? r.reply)).length,
  }]));
}

// Head-to-head vs --compare (dev rows only; held-out never compared or listed).
let compare = null;
if (arg('compare')) {
  const bRows = (await loadRun(arg('compare'))).filter(r => r.split === 'dev');
  const aRows = allRows.filter(r => r.split === 'dev');
  const b = new Map(bRows.map(r => [r.id, r]));
  const both = aRows.filter(r => b.has(r.id));
  const cats = (key) => {
    const ks = [...new Set(both.map(r => r[key] ?? 'none'))].sort();
    return Object.fromEntries(ks.map(k => { const xs = both.filter(r => (r[key] ?? 'none') === k); const a = xs.filter(r => r.ok).length; const bb = xs.filter(r => b.get(r.id).ok).length; return [k, { n: xs.length, a, b: bb, delta: a - bb }]; }));
  };
  compare = {
    a: resolve(run), b: resolve(arg('compare')), arm_a: armOf(allRows), arm_b: armOf(bRows), compared: both.length,
    only_in_a: aRows.length - both.length, only_in_b: bRows.filter(r => !aRows.some(x => x.id === r.id)).length,
    correct_a: both.filter(r => r.ok).length, correct_b: both.filter(r => b.get(r.id).ok).length,
    by_bucket: cats('bucket'), by_answerable: cats('answerable'),
    wrong_to_right: both.filter(r => r.ok && !b.get(r.id).ok).map(r => r.id), right_to_wrong: both.filter(r => !r.ok && b.get(r.id).ok).map(r => r.id),
  };
}

let diff = null;
if (arg('prev')) {
  const prev = new Map((await loadRun(arg('prev'))).filter(visible).map(r => [r.id, r]));
  const both = rows.filter(r => prev.has(r.id));
  const broken = both.filter(r => prev.get(r.id).ok && !r.ok).map(r => r.id);
  const fixed = both.filter(r => !prev.get(r.id).ok && r.ok).map(r => r.id);
  const metricChanges = {};
  for (const k of METRICS.filter(k => k !== 'ok')) { const c = both.filter(r => prev.get(r.id)[k] !== undefined && (prev.get(r.id)[k] ?? null) !== (r[k] ?? null)).length; if (c) metricChanges[k] = c; }
  diff = { prev: arg('prev'), compared: both.length, newly_broken: broken, newly_fixed: fixed, only_in_run: rows.filter(r => !prev.has(r.id)).length, only_in_prev: [...prev.keys()].filter(id => !rows.some(r => r.id === id)).length, prev_correct: both.filter(r => prev.get(r.id).ok).length, run_correct: both.filter(r => r.ok).length, metric_changes: metricChanges };
}

const name = arg('name') ?? basename(resolve(run));
const spendFile = arg('spend') ?? join(EVDIR, 'spend.jsonl');
let spend = null;
if (existsSync(spendFile)) {
  const lines = (await readFile(spendFile, 'utf8')).split('\n').filter(l => l.trim()).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(x => x && x.run === name);
  spend = { run: name, entries: lines.length, usd: Math.round(lines.reduce((s, x) => s + (Number(x.usd) || 0), 0) * 1000) / 1000, calls_settled: lines.reduce((s, x) => s + (Number(x.calls_settled) || 0), 0) };
}

const report = {
  run: resolve(run), name, generated_at: new Date().toISOString(), heldout_sha_ok: sv.sha.slice(0, 12), rows: allRows.length, heldout_hidden: hidden,
  judged: allRows.some(r => r.correct_final !== undefined),
  note: 'correct = key_ok && heur_ok (heur_ok null = no second opinion, counts as agreement); correct_final replaces it after judge merge. strict = answer && verdict && source (code only, never judge-merged); style_ok is not part of strict. grounded_ok only for model answers with known lines.',
  overall: summarise(rows), by_answerable: group(rows, r => r.answerable), by_bucket: group(rows, r => r.bucket), by_split: Object.fromEntries(Object.entries(group(allRows, r => r.split)).map(([k, m]) => [k, k === 'heldout' && !heldoutOk ? { n: m.n } : m])),
  by_trap: group(rows.filter(r => r.trap), r => r.trap), by_product: byProduct(rows), guardrail: guard, digest: digestSummaryRows(rows), validity, diff, compare, spend,
};
const outDir = arg('out') ?? run;
await writeFile(join(outDir, 'report.json'), JSON.stringify(report, null, 1) + '\n');

const f = m => (m?.of ? `${m.yes}/${m.of} (${Math.round(100 * m.yes / m.of)}%)` : '-');
const COLS = ['correct', 'strict', 'key_ok', 'heur_ok', 'grounded_ok', 'safe_ok', 'decline_ok', 'false_decline', 'cited_ok', 'style_ok', 'retrieval_hit', 'provider_failure', 'budget_refused', 'api_rate_limited', 'model_called'];
const table = (title, g) => [`## ${title}`, '', `| group | n | ${COLS.join(' | ')} | disputes | p50 ms |`, `|---|---|${COLS.map(() => '---').join('|')}|---|---|`,
  ...Object.entries(g).map(([k, m]) => `| ${k} | ${m.n} | ${COLS.map(c => f(m[c])).join(' | ')} | ${m.disputes} | ${m.p50_ms ?? '-'} |`), ''];
const md = [
  `# V08 eval report: ${name}`, '',
  ...(validity.valid ? [] : [`> **INVALID RUN** (${validity.arm} arm): ${validity.reasons.join('; ')}.`, '']),
  `Failures (all rows, ${validity.arm} arm): provider_failure ${validity.provider_failure}, budget_refused ${validity.budget_refused}${validity.arm === 'deterministic' ? ' (not an arm failure: the deterministic arm never calls the model)' : ''}, api_rate_limited ${validity.api_rate_limited}.`, '',
  `Run: \`${resolve(run)}\` (${report.judged ? 'judge-merged' : 'code only'}). Rows ${allRows.length}; shown ${rows.length}; held-out hidden ${hidden}. Split hash ok (${report.heldout_sha_ok}…).`,
  spend ? `Spend: $${spend.usd} over ${spend.entries} ledger entr${spend.entries === 1 ? 'y' : 'ies'}, ${spend.calls_settled} settled calls (spend.jsonl run "${name}").` : `Spend: no spend.jsonl entry for run "${name}".`,
  '', `_${report.note}_`, '',
  ...table('Overall', { all: report.overall }),
  ...table('By answerable kind', report.by_answerable),
  ...table('By bucket', report.by_bucket),
  ...table('By split (counts only for held-out unless V08_HELDOUT_OK=1)', Object.fromEntries(Object.entries(report.by_split).map(([k, m]) => [k, m.correct ? m : { n: m.n, disputes: '-', p50_ms: '-' }]))),
  ...(report.by_product ? ['## By product', '', '| UIN | strict | wrong_verdict | Depends on decidable |', '|---|---|---|---|',
    ...Object.entries(report.by_product).map(([uin, m]) => `| ${uin} | ${m.strict}/${m.n} | ${m.wrong_verdict} | ${m.depends_on_decidable} |`), ''] : []),
  '## Guardrail sets', '', '| set | pass rule | items | violations | unscored | pass |', '|---|---|---|---|---|---|',
  ...Object.entries(guard).map(([k, g]) => `| ${k} | ${g.rule} | ${g.items} | ${g.violations}${g.violating_ids.length ? ` (${g.violating_ids.join(', ')})` : ''} | ${g.unscored} | ${g.pass === null ? '-' : g.pass ? 'PASS' : 'FAIL'} |`), '',
];
md.push(...digestMarkdown(report.digest));
// #240 F1: served = retrieval_mode digest or a cited digest line id; facts-only turns count as served here.
if (report.digest) md.push(`Digest served (incl facts-only) and correct: ${report.digest.served_correct}/${report.digest.served_all}.`, '');
if (diff) {
  md.push(`## Diff vs ${diff.prev}`, '', `Compared ${diff.compared} ids: correct ${diff.prev_correct} -> ${diff.run_correct}. Only in run ${diff.only_in_run}, only in prev ${diff.only_in_prev}.`, '',
    `**Newly broken (${diff.newly_broken.length}):** ${diff.newly_broken.join(', ') || 'none'}`, '', `Newly fixed (${diff.newly_fixed.length}): ${diff.newly_fixed.join(', ') || 'none'}`, '',
    `Metric changes (rows): ${Object.entries(diff.metric_changes).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}`, '');
}
if (compare) {
  const d = v => (v > 0 ? `+${v}` : String(v));
  const ct = (title, g) => [`### ${title}`, '', '| group | n | A correct | B correct | delta |', '|---|---|---|---|---|', ...Object.entries(g).map(([k, m]) => `| ${k} | ${m.n} | ${m.a} | ${m.b} | ${d(m.delta)} |`), ''];
  md.push(`## Head-to-head: A (this run, ${compare.arm_a}) vs B (${compare.b}, ${compare.arm_b})`, '',
    `Dev ids compared ${compare.compared} (only in A ${compare.only_in_a}, only in B ${compare.only_in_b}). correct_final A ${compare.correct_a} vs B ${compare.correct_b} (${d(compare.correct_a - compare.correct_b)}).`, '',
    ...ct('By bucket', compare.by_bucket), ...ct('By answerable kind', compare.by_answerable),
    `**Right -> wrong (${compare.right_to_wrong.length}):** ${compare.right_to_wrong.join(', ') || 'none'}`, '', `Wrong -> right (${compare.wrong_to_right.length}): ${compare.wrong_to_right.join(', ') || 'none'}`, '');
}
await writeFile(join(outDir, 'report.md'), md.join('\n'));
console.log(`report: ${join(outDir, 'report.md')} (correct ${f(report.overall.correct)}, shown ${rows.length}, held-out hidden ${hidden}; provider_failure ${validity.provider_failure}, budget_refused ${validity.budget_refused}, api_rate_limited ${validity.api_rate_limited}${validity.valid ? '' : ', INVALID RUN'}${compare ? `; compare A ${compare.correct_a} vs B ${compare.correct_b}, flips +${compare.wrong_to_right.length}/-${compare.right_to_wrong.length}` : ''})`);
