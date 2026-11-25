#!/usr/bin/env node
// V08 failure taxonomy: each wrong eval row gets exactly one cause.
// Retrieval is replayed offline (public pack text, same insurerWording.linesFor the chat uses: floor top 3 + ranked top 8, score >= 4),
// so `retrieval_hit` is an approximation of "gold line in model input" until the eval rows carry chunk traces.
// Usage: node scripts/live-run/v08-taxonomy.mjs --run <eval.jsonl> --pages <pages-body.json> [--split <split.json> --only dev] [--out <taxonomy.json>]
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const arg = name => { const i = process.argv.indexOf(`--${name}`); return i >= 0 ? process.argv[i + 1] : undefined; };
const runPath = arg('run'); const pagesPath = arg('pages');
if (!runPath || !pagesPath) { console.error('usage: --run <eval.jsonl> --pages <pages-body.json> [--split f --only dev|heldout] [--out f]'); process.exit(2); }

const truth = new Map(JSON.parse(readFileSync(arg('gt') ?? path.join(HERE, 'v08-ground-truth.json'), 'utf8')).map(q => [q.id, q]));
const split = arg('split') ? JSON.parse(readFileSync(arg('split'), 'utf8')).split : null;
const only = arg('only');
if (only && !split) { console.error('--only needs --split'); process.exit(2); }
const rows = readFileSync(runPath, 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
  .filter(r => !only || split[r.id] === only);

const mod = await import(pathToFileURL(path.join(ROOT, 'src/backend/services/insurer-wording-service.js')).href);
const chat = await import(pathToFileURL(path.join(ROOT, 'src/backend/services/chat-v1-service.js')).href);
const synonyms = await import(pathToFileURL(path.join(ROOT, 'src/features/insurance-rules/insurance-synonyms.js')).href);
const port = await import(pathToFileURL(path.join(ROOT, 'src/backend/services/reference-data-port.js')).href);
const body = JSON.parse(readFileSync(pagesPath, 'utf8'));
const versionId = body.version.versionId;
const wording = mod.createInsurerWording({
  fssHandoffs: { linkFor: async () => ({ householdId: 'h', versionId }) },
  referenceCache: { get: async key => (key === port.packCacheKey('pages', versionId) ? { body, signature: port.signatureFor(body) } : null) },
  holdingRepository: { getHolding: async () => ({ documentId: 'd' }), readableDocuments: async () => new Set(['d']) },
});
const grams = s => { const w = String(s).toLowerCase().match(/[a-z0-9]+/g) ?? []; const out = new Set(); for (let i = 0; i + 4 <= w.length; i++) out.add(w.slice(i, i + 4).join(' ')); return out; };
const hit = (lines, quotes) => lines.some(item => { const g = grams(item.line); return quotes.some(q => { const qg = grams(q); let n = 0; for (const x of qg) if (g.has(x)) n++; const need = Math.min(2, qg.size); return need > 0 && n >= need; }); });

async function retrievalHit(q) {
  const quotes = (q.evidence ?? []).map(e => e.quote).filter(Boolean);
  if (quotes.length === 0) return null;
  const args = { householdId: 'h', holdingIds: ['x'], question: q.question };
  const floor = await wording.linesFor({ ...args, limit: 3, mode: 'floor' });
  // Same selection as a chat turn: widened ranked query, character budget, score above the minimum.
  const budget = chat.insurerBudgetFromEnv({});
  const lay = synonyms.expandLay(q.question);
  const ranked = await wording.linesFor({ ...args, question: lay ? `${q.question} ${lay}` : q.question, limit: budget.modelCap, mode: 'ranked' });
  return hit(chat.selectInsurerModelLines({ floorLines: floor, ranked, ...budget }), quotes);
}

const CAUSES = ['provider_failure', 'guard_dropped', 'not_called', 'retrieval_miss', 'model_unknown_with_gold', 'model_wrong', 'router_declined', 'scorer_miss', 'gold_wrong'];
function cause(r, q, retrieval) {
  if (r.http !== 200 || r.model_status === 'provider_failure') return 'provider_failure';
  if (r.model_status && /guard|no_citation|unsafe|blocked/.test(r.model_status)) return 'guard_dropped';
  const decline = q.answerable === 'unanswerable' || q.answerable === 'out_of_scope';
  if (decline) return r.answer_source === 'model' ? 'model_wrong' : 'not_called';
  if (r.answer_source === 'model') return retrieval === false ? 'retrieval_miss' : 'model_wrong';
  if (r.model_status === 'model_unknown') return retrieval === false ? 'retrieval_miss' : 'model_unknown_with_gold';
  return 'not_called';
}

const wrong = [];
const all = [];
for (const r of rows) {
  const q = truth.get(r.id);
  if (!q) continue;
  const retrieval = q.answerable === 'wording' ? await retrievalHit(q) : null;
  all.push({ id: r.id, retrieval });
  if (r.correct) continue;
  wrong.push({ id: r.id, bucket: q.bucket, answerable: q.answerable, cause: cause(r, q, retrieval), retrieval_hit_offline: retrieval,
    answer_source: r.answer_source, model_status: r.model_status, status: r.status, key_ok: r.key_ok });
}
const tally = (list, f) => list.reduce((m, x) => { const k = f(x); m[k] = (m[k] ?? 0) + 1; return m; }, {});
const byCause = tally(wrong, w => w.cause);
const byBucketCause = {};
for (const w of wrong) { byBucketCause[w.bucket] ??= {}; byBucketCause[w.bucket][w.cause] = (byBucketCause[w.bucket][w.cause] ?? 0) + 1; }
const wordingAll = all.filter(a => a.retrieval !== null);
const summary = {
  run: path.basename(runPath), filter: only ?? 'all', rows: rows.length, wrong: wrong.length,
  covered: wrong.every(w => CAUSES.includes(w.cause)),
  by_cause: byCause, by_bucket_cause: byBucketCause,
  retrieval_hit_offline_wording: `${wordingAll.filter(a => a.retrieval).length}/${wordingAll.length}`,
  not_called_with_gold_reachable: wrong.filter(w => w.cause === 'not_called' && w.retrieval_hit_offline === true).length,
};
console.log(JSON.stringify(summary, null, 1));
if (arg('out')) writeFileSync(arg('out'), JSON.stringify({ summary, wrong }, null, 1));
