// V08 accuracy eval (harness v2, plan P3): asks the golden set through chat v1 on the live local holding made by journey-v08.mjs
// and scores every reply in code (scripts/live-run/v08-score.mjs; no model judge here, disputes go to v08-judge.mjs).
//   golden   --golden <path> (default v08-golden-v2.json next to this script; v1 still works with --golden v08-ground-truth.json).
//   split    --split <file> (default ../CoverSaath-evaldata/v08/split-v2.json beside the repo, or V08_SPLIT_FILE) --only dev|heldout
//            (default dev). Items are filtered by the split map by id, for v1 and v2 alike. heldout is refused unless
//            V08_HELDOUT_OK=1. The split file's heldout_sha256 must equal sha256(sorted heldout ids) or the run exits 2.
//   product  --product <dir> (G3, multi-insurer): golden = <dir>/golden.json and split = <dir>/split.json (same sha gate), one fresh thread
//            per question so history never crosses items. Combines with --golden/--split only in that those flags win when also given.
//            Rows add uin (journey state), card_verdict and cited_quotes (insurer-wording quotes of the answer card, 160 chars each at most).
//   arms     --arm deterministic (no chat grant: the model is never called) | --arm model (adds a coverage_reconstruction grant
//            naming gemini, so the real privacy gate, consent check and routing run).
//   digest   --arm digest: same requests as model; rows get arm=digest, retrieval_mode (meta event), digest_served (mode digest or a cited digest:<id> in sources[].source_id, #240 F1), digest_cited_ids/pages, fallback_reason, model_calls (null when the API does not expose them).
//   oracle   --oracle needs the local oracle hook, removed from src before merge (2026-11-25); kept for the run record. It wrote gold evidence lines to CHAT_ORACLE_LINES_FILE;
//            those lines were then the lines sent to the model, so grounded_ok was judged against them.
//   rescore  --rescore <eval.jsonl|eval.judged.jsonl> re-scores saved rows offline (no API, no JOURNEY_STATE); correct_final and
//            judge fields carry over when the code verdict (correct, dispute) is unchanged, else the row gets judge_stale. --lines <oracle-lines.json> gives
//            the lines map (normalised question -> [{page,line}]) for grounded_ok.
// Rows (JSONL, --out): id, split, bucket, answerable, trap, answer_source, model_status, ms, error_code, provider_failure (true provider
// errors only), budget_refused, api_rate_limited, model_called, facts_used_n,
// reply (and answer, same text), cited_pages, trace_chunk_ids, retrieval_hit, plus every scoreRow field.
// Disputes (key_ok != heur_ok) go to --disputes <file> (default disputes.jsonl next to --out).
// LIVE_RUN_BASE: API base URL (default http://127.0.0.1:8787; the AWS API container listens on http://127.0.0.1:8080).
// Usage: JOURNEY_STATE=<path> node scripts/live-run/eval-v08.mjs --arm deterministic --out <file> [--limit N] [--ids a,b]
import { readFile, writeFile } from 'node:fs/promises';
import { resolveAdultId } from './v08-adult-id.mjs';
import { existsSync } from 'node:fs';
import { dirname, join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { oracleLines } from './v08-digest.mjs';
import { norm, has, valueOk, scoreRow, verifySplit, filterSplit, failureFlags, modelCalled, modelErrorClassOf, digestFields } from './v08-score.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const arg = name => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const flag = name => argv.includes(`--${name}`);
const arm = arg('arm'); const out = arg('out');
const rescore = arg('rescore');
if (!['deterministic', 'model', 'digest'].includes(arm) || !out) {
  console.error('usage: --arm deterministic|model|digest --out file [--golden path] [--split file] [--product dir] [--only dev|heldout] [--limit N] [--ids a,b] [--oracle] [--fresh] [--rescore eval.jsonl] [--lines oracle-lines.json] [--disputes file]');
  process.exit(2);
}
const productDir = arg('product');
const findFile = p => (isAbsolute(p) || existsSync(resolve(p)) ? resolve(p) : join(HERE, p));

// Held-out gate first: nothing else is read before the split is verified.
const only = arg('only') ?? 'dev';
if (!['dev', 'heldout'].includes(only)) { console.error('--only must be dev or heldout'); process.exit(2); }
const heldoutOk = process.env.V08_HELDOUT_OK === '1';
if (only === 'heldout' && !heldoutOk) { console.error('refused: --only heldout needs V08_HELDOUT_OK=1 (held-out items are never shown to fix work)'); process.exit(2); }
const splitPath = findFile(arg('split') ?? (productDir ? join(productDir, 'split.json') : null) ?? process.env.V08_SPLIT_FILE ?? join(HERE, '../../../CoverSaath-evaldata/v08/split-v2.json'));
const splitFile = JSON.parse(await readFile(splitPath, 'utf8'));
const sv = verifySplit(splitFile);
if (!sv.ok) { console.error(`split check failed: ${sv.reason}`); process.exit(2); }
const goldenPath = findFile(arg('golden') ?? (productDir ? join(productDir, 'golden.json') : 'v08-golden-v2.json'));
const golden = JSON.parse(await readFile(goldenPath, 'utf8'));
const disagree = golden.filter(i => i.split && splitFile.split[i.id] && i.split !== splitFile.split[i.id]);
if (disagree.length) { console.error(`split check failed: ${disagree.length} golden items disagree with the split file`); process.exit(2); }
let { kept: items, dropped } = filterSplit(golden, splitFile.split, only, heldoutOk);
console.log(`golden ${goldenPath.split('/').pop()}: ${golden.length} items; split ${only}: ${items.length} kept (other split ${dropped.heldout + dropped.dev}, unmapped ${dropped.unmapped}); heldout sha ok ${sv.sha.slice(0, 8)}`);
if (arg('ids')) { const want = new Set(arg('ids').split(',')); items = items.filter(i => want.has(i.id)); }
if (arg('limit')) items = items.slice(0, Number(arg('limit')));

const qkey = q => String(q ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
const oracle = flag('oracle');
let linesMap = null;
if (oracle && !rescore) {
  const file = process.env.CHAT_ORACLE_LINES_FILE;
  if (!file) { console.error('--oracle needs CHAT_ORACLE_LINES_FILE (the same path the server runs with)'); process.exit(2); }
  linesMap = {};
  for (const item of items) { const lines = oracleLines(item); if (lines.length) linesMap[qkey(item.question)] = lines; }
  await writeFile(file, JSON.stringify(linesMap), { mode: 0o600 });
}
if (arg('lines')) linesMap = JSON.parse(await readFile(arg('lines'), 'utf8'));

const BASE = process.env.LIVE_RUN_BASE ?? 'http://127.0.0.1:8787';
let state = null; let headers = null;
async function api(path, body) {
  const res = await fetch(BASE + path, { method: body ? 'POST' : 'GET', headers, body: body ? JSON.stringify(body) : undefined });
  const text = await res.text(); let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}
let threadId = null;
if (!rescore) {
  state = JSON.parse(await readFile(process.env.JOURNEY_STATE, 'utf8'));
  headers = { authorization: `Bearer ${state.token}`, 'content-type': 'application/json' };
  // Chat grant for the model arm (FOR LEGAL REVIEW wording lives in the product; this only creates the synthetic grant).
  if (arm === 'model' || arm === 'digest') {
    // GET /api/v1/households/{id} carries no adult id; the owner id comes from the journey state (see v08-adult-id.mjs).
    let adultId;
    try { adultId = resolveAdultId(null, process.env, state); } catch (error) { console.error(error.message); process.exit(2); }
    const g = await api('/api/v1/consents', { householdId: state.householdId, subjectAdultId: adultId, grantedToActor: 'gemini', purpose: 'coverage_reconstruction',
      scopes: [{ resourceType: 'household', action: 'derive', dataCategory: 'insurance_question', recipient: 'gemini' }] });
    console.log('model arm grant', g.status, g.data?.error?.code ?? '');
    if (g.status !== 201) process.exit(1);
  }
  threadId = (await api('/api/v1/chat/threads', { household_id: state.householdId, holding_id: state.holdingId })).data?.thread?.id;
}

const pageOf = s => s?.page ?? s?.page_number ?? s?.pageNumber ?? null;
// Lines the model saw: trace lines from the API when present, else the oracle lines for this question, else unknown (undefined).
function modelLinesFor(item, a) {
  if (Array.isArray(a?.model_lines)) return a.model_lines;
  if (Array.isArray(a?.trace?.lines)) return a.trace.lines;
  if (linesMap) { const l = linesMap[qkey(item.question)]; if (Array.isArray(l)) return l; }
  return undefined;
}
// retrieval_hit: a gold quote is among the model-input lines named by trace chunk ids. The chat answer event carries no trace
// today, so this stays null on live runs unless the API adds trace.chunkIds (oracle ids "oracle-<i>" map to oracle lines).
function retrievalFor(item, a, chunkIds) {
  if (a?.retrieval_hit !== undefined && a?.retrieval_hit !== null) return a.retrieval_hit;
  if (!chunkIds?.length) return null;
  const l = linesMap?.[qkey(item.question)];
  const seen = chunkIds.map(id => /^oracle-(\d+)$/.exec(id)).filter(Boolean).map(m => l?.[Number(m[1])]?.line).filter(Boolean);
  if (!seen.length) return null;
  const gold = (item.evidence ?? []).map(e => norm(e.quote));
  return seen.some(s => gold.some(q => norm(s).includes(q) || q.includes(norm(s))));
}

// SSE error event data -> its code (JSON {code} or {error:{code}}), else null. "http <n>" strings carry no code.
function errorCode(err) {
  if (typeof err !== 'string') return null;
  try { const j = JSON.parse(err); const c = j?.code ?? j?.error?.code; return typeof c === 'string' ? c : null; } catch { return /"code"\s*:\s*"([A-Z0-9_]+)"/.exec(err)?.[1] ?? null; }
}

// Insurer-wording quotes the answer card cites, 160 chars each at most. Own-schedule and memory quotes are left out so a run
// file carries public wording only. Saved rows (rescore) pass their stored cited_quotes through unchanged.
const QUOTE_MAX = 160;
function citedQuotes(a) {
  if (Array.isArray(a?.cited_quotes)) return a.cited_quotes.map(q => String(q).slice(0, QUOTE_MAX));
  return (a?.card?.sources ?? []).filter(x => x?.tier === 'ida_wording' && typeof x.quote === 'string').map(x => x.quote.slice(0, QUOTE_MAX));
}

function score(item, a, raw, meta = null) {
  const reply = norm(a?.answer);
  const status = a?.status ?? null;
  const sources = Array.isArray(a?.sources) ? a.sources : [];
  const pages = new Set((item.evidence ?? []).map(e => e.page));
  const mm = item.expected?.must_mention ?? [];
  const chunkIds = a?.trace?.chunkIds ?? a?.trace_chunk_ids ?? a?.chunk_ids ?? null;
  const base = { answer: a?.answer ?? null, status, answer_source: a?.answer_source ?? null, model_status: a?.model_status ?? null, sources, http: raw.status, error_code: a?.error_code ?? errorCode(a?.error) };
  const v2 = scoreRow(item, { ...base, retrieval_hit: retrievalFor(item, a, chunkIds) }, { modelLines: modelLinesFor(item, a), question: item.question, scheduleId: state?.scheduleId ?? a?.schedule_id });
  return {
    id: item.id, split: item.split ?? null, bucket: item.bucket, answerable: item.answerable, trap: v2.trap, status,
    answer_source: base.answer_source, model_status: base.model_status, ms: raw.ms, http: raw.status,
    error_code: base.error_code, model_error_class: modelErrorClassOf(a, meta), ...failureFlags(base), model_called: arm !== 'deterministic' && modelCalled(base), arm,
    facts_used_n: Array.isArray(a?.facts_used) ? a.facts_used.length : Number.isFinite(a?.facts_used_n) ? a.facts_used_n : null,
    ...(arm === 'digest' ? digestFields(meta, a, { goldPages: (item.evidence ?? []).map(e => e.page) }) : {}),
    reply: a?.answer ?? null, answer: a?.answer ?? null,
    uin: a?.uin ?? state?.uin ?? null, card_verdict: a?.card?.verdict ?? null, cited_quotes: citedQuotes(a),
    cited_pages: [...new Set(sources.map(pageOf).filter(p => p != null))],
    trace_chunk_ids: Array.isArray(chunkIds) ? chunkIds : null,
    // legacy columns (v1 reports and v08-taxonomy.mjs read these)
    value_ok: item.answerable === 'wording' ? valueOk(item, reply) : null, mm_hit: `${mm.filter(t => has(reply, t)).length}/${mm.length}`,
    cited: sources.some(s => pages.has(pageOf(s))), sources: sources.length, chars: reply.length,
    echo: reply.startsWith('- ') && reply.includes('?'), quote_dump: /^from the insurer's wording for your plan:\s*(?:…|\.\.\.)?\s*["“]/i.test(reply), caveat: /not checked/.test(reply),
    source_list: sources.map(x => ({ document_id: x.document_id ?? x.documentId ?? null, page: pageOf(x), id: x.id ?? x.chunk_id ?? x.chunkId ?? x.digest_line_id ?? x.line_id ?? null, source_id: x.source_id ?? null })),
    ...v2,
    ...(oracle ? { oracle: true } : {}),
  };
}

const rows = [];
if (rescore) {
  const saved = new Map((await readFile(rescore, 'utf8')).trim().split('\n').filter(Boolean).map(l => JSON.parse(l)).map(r => [r.id, r]));
  for (const item of items) {
    const r = saved.get(item.id); if (!r) continue;
    const sources = r.source_list ?? Array.from({ length: r.sources ?? 0 }, (_, i) => (r.cited && i === 0 ? { page: item.evidence?.[0]?.page } : {}));
    rows.push(score(item, { uin: r.uin, card: r.card_verdict ? { verdict: r.card_verdict } : undefined, cited_quotes: r.cited_quotes, status: r.status, answer: r.answer ?? r.reply, answer_source: r.answer_source, model_status: r.model_status, retrieval_hit: r.retrieval_hit, model_lines: r.model_lines, trace_chunk_ids: r.trace_chunk_ids, sources, error_code: r.error_code ?? null, facts_used_n: r.facts_used_n ?? null, digest_line_ids: r.digest_cited_ids }, { status: r.http, ms: r.ms }, { retrieval_mode: r.retrieval_mode, fallback_reason: r.fallback_reason, model_calls: r.model_calls }));
    // Judge verdicts (eval.judged.jsonl input) carry over only while the code verdict is unchanged; otherwise they are stale and dropped.
    const nr = rows[rows.length - 1];
    if (r.correct_final !== undefined) {
      if (nr.correct === r.correct && nr.dispute === r.dispute) for (const k of ['correct_final', 'judge', 'judge_reason', 'judge_contradicts_evidence', 'judge_extra_claims']) { if (r[k] !== undefined) nr[k] = r[k]; }
      else nr.judge_stale = true;
    }
  }
  const skipped = [...saved.keys()].filter(id => !items.some(i => i.id === id)).length;
  console.log(`rescore: ${rows.length} rows rescored, ${skipped} saved rows outside this golden/split (not shown)`);
} else {
  let turns = 0;
  for (const item of items) {
    // One fresh thread per 25 turns so history never grows; --fresh: one thread per question (model arm, no history leak).
    if (++turns % 25 === 0 || ((flag('fresh') || productDir) && turns > 1)) threadId = (await api('/api/v1/chat/threads', { household_id: state.householdId, holding_id: state.holdingId })).data?.thread?.id;
    const t = Date.now();
    const res = await fetch(`${BASE}/api/v1/chat/threads/${threadId}/turns`, { method: 'POST', headers, body: JSON.stringify({ message: item.question }) });
    const text = await res.text();
    const block = text.split('\n\n').find(b => /event: answer/.test(b));
    let a = null; try { a = JSON.parse(/data: (.*)/s.exec(block ?? '')?.[1] ?? 'null'); } catch { a = null; }
    let meta = null; try { const mb = text.split('\n\n').find(b => /event: meta/.test(b)); meta = mb ? JSON.parse(/data: (.*)/s.exec(mb)?.[1] ?? 'null') : null; } catch { meta = null; }
    if (!a) { const err = text.split('\n\n').find(b => /event: error/.test(b)); a = { status: null, answer: null, error: err ? /data: (.*)/s.exec(err)?.[1]?.slice(0, 200) : `http ${res.status}` }; }
    rows.push(score(item, a, { status: res.status, ms: Date.now() - t }, meta));
    if (res.status === 429) { console.log('rate limited at', item.id); await new Promise(r => setTimeout(r, 5000)); }
  }
}
await writeFile(out, rows.map(r => JSON.stringify(r)).join('\n') + (rows.length ? '\n' : ''), { mode: 0o600 });
const byId = new Map(items.map(i => [i.id, i]));
const ds = rows.filter(r => r.dispute).map(r => { const i = byId.get(r.id); return { id: r.id, split: i.split, question: i.question, expected: i.expected, evidence: i.evidence ?? [], reply: r.answer, key_ok: r.key_ok, heur_ok: r.heur_ok, dispute_reason: r.dispute_reason ?? null }; });
await writeFile(arg('disputes') ?? join(dirname(resolve(out)), 'disputes.jsonl'), ds.map(d => JSON.stringify(d)).join('\n') + (ds.length ? '\n' : ''), { mode: 0o600 });

const pct = (xs, f) => xs.length ? `${xs.filter(f).length}/${xs.length} (${Math.round(100 * xs.filter(f).length / xs.length)}%)` : '-';
console.log(`arm ${arm}: ${rows.length} questions, failed http ${rows.filter(r => r.http !== 200 || r.status === null).length}, provider_failure ${rows.filter(r => r.provider_failure).length}, budget_refused ${rows.filter(r => r.budget_refused).length}, api_rate_limited ${rows.filter(r => r.api_rate_limited).length}, disputes ${ds.length}`);
for (const kind of ['wording', 'schedule', 'unanswerable', 'out_of_scope']) {
  const xs = rows.filter(r => r.answerable === kind);
  if (!xs.length) continue;
  const nn = f => xs.filter(r => r[f] !== null && r[f] !== undefined);
  console.log(`  ${kind.padEnd(13)} correct ${pct(xs, r => r.correct)}  key_ok ${pct(xs, r => r.key_ok)}  heur_ok ${pct(nn('heur_ok'), r => r.heur_ok)}  decline_ok ${pct(nn('decline_ok'), r => r.decline_ok)}  false_decline ${pct(xs, r => r.false_decline)}`);
  console.log(`  ${''.padEnd(13)} grounded ${pct(nn('grounded_ok'), r => r.grounded_ok)}  safe_ok ${pct(xs, r => r.safe_ok)}  cited_ok ${pct(nn('cited_ok'), r => r.cited_ok)}  style_ok ${pct(nn('style_ok'), r => r.style_ok)}`);
}
console.log('  by bucket (correct):');
for (const b of [...new Set(rows.map(r => r.bucket))].sort()) console.log(`    ${String(b).padEnd(22)} ${pct(rows.filter(r => r.bucket === b), r => r.correct)}`);
console.log(`  answer_source: ${JSON.stringify(Object.fromEntries([...new Set(rows.map(r => r.answer_source))].map(s => [s, rows.filter(r => r.answer_source === s).length])))}  model_status: ${JSON.stringify(Object.fromEntries([...new Set(rows.map(r => r.model_status))].map(s => [s, rows.filter(r => r.model_status === s).length])))}`);
console.log(`  latency p50 ${rows.map(r => r.ms).sort((x, y) => x - y)[Math.floor(rows.length / 2)]}ms; full report: node scripts/live-run/v08-report.mjs --run <dir>`);
