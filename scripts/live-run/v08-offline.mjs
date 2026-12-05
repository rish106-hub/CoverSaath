// Offline V08 accuracy harness: runs the REAL chat v1 service (via scripts/lib/chat-quality-harness.mjs createOfflineChat) over the V08 insurer
// wording pack text for every dev item of the golden set, and prints a per-bucket table of
//   det_correct   the deterministic answer (model gateway off) is scored correct by scripts/live-run/v08-score.mjs scoreRow
//   false_decline the deterministic answer declined although the golden item is answerable
//   gold_in_input the gold wording quote reached the model input (stub model that answers "unknown" and records what it was sent)
// Why it exists: T7-T9 chat fixes must be proven by numbers without a paid model call, a database or a running server. Everything here is
// local: in-memory ports, a stub model, no network. Scoring is reused from v08-score.mjs, never reimplemented.
// Usage: node scripts/live-run/v08-offline.mjs --golden <golden.json> --split <split.json> [--pack <pages-body.json>] [--only dev|heldout]
//          [--out <rows.jsonl>] [--ids a,b]
//   --pack defaults to pages-body.json in the directory of --golden. --only defaults to dev; heldout needs V08_HELDOUT_OK=1.
//   Exit 2 on a usage error, a refused held-out run or a split file whose heldout hash does not verify.

import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createOfflineChat } from '../lib/chat-quality-harness.mjs';
import { norm, scoreRow, verifySplit, filterSplit } from './v08-score.mjs';

// Synthetic schedule of the eval policy (matches the own-schedule evidence of the golden set). No own-document clauses: the V08 questions
// are answered from the schedule facts and the insurer wording pack only.
export const V08_SCHEDULE_FACTS = Object.freeze([
  Object.freeze({ factKey: 'sum_insured', value: Object.freeze({ amountMinor: 100_000_000 }) }),
  Object.freeze({ factKey: 'policy_period', value: Object.freeze({ startIso: '2026-11-01', endIso: '2027-10-31' }) }),
  Object.freeze({ factKey: 'premium_total', value: Object.freeze({ amountMinor: 2_450_000 }) }),
]);

const squash = text => norm(text).replace(/\s+/g, ' ').trim();
const QUOTE_PREFIX_CHARS = 60;

// Gold wording quotes only: schedule evidence is not insurer wording, so an item with none has no "gold in input" question to answer (null).
function goldInInput(item, sentText) {
  const quotes = (item.evidence ?? []).filter(entry => entry.source !== 'own_schedule' && entry.quote).map(entry => squash(entry.quote).slice(0, QUOTE_PREFIX_CHARS)).filter(Boolean);
  if (!quotes.length) return null;
  const haystack = squash(sentText);
  return quotes.some(quote => haystack.includes(quote));
}

export async function runOffline({ items, pack, facts = V08_SCHEDULE_FACTS }) {
  const versionId = pack.version.versionId;
  const deterministic = createOfflineChat({ mode: 'off', pack, versionId, ownFacts: facts, ownClauses: [] });
  const sent = [];
  const stubbed = createOfflineChat({ mode: 'unknown', pack, versionId, ownFacts: facts, ownClauses: [], sent });
  const rows = [];
  for (const item of items) {
    const { answer } = await deterministic.ask(item.question);
    const row = { answer: answer?.answer ?? null, status: answer?.status ?? null, answer_source: answer?.answer_source ?? null, model_status: answer?.model_status ?? null, sources: Array.isArray(answer?.sources) ? answer.sources : [] };
    const scored = scoreRow(item, row, { question: item.question });
    sent.length = 0;
    await stubbed.ask(item.question);
    const sentText = sent.join('\n');
    rows.push({
      id: item.id, bucket: item.bucket, answerable: item.answerable, reply: row.answer, answer_source: row.answer_source,
      det_correct: scored.correct === true, false_decline: scored.false_decline === true, gold_in_input: goldInInput(item, sentText), input_chars: sentText.length,
    });
  }
  return rows;
}

export function summarize(rows) {
  const blank = () => ({ n: 0, det_correct: 0, false_decline: 0, gold_in_input: 0, gold_n: 0 });
  const buckets = new Map();
  const total = blank();
  for (const row of rows) {
    const bucket = buckets.get(row.bucket) ?? blank();
    buckets.set(row.bucket, bucket);
    for (const target of [bucket, total]) {
      target.n += 1;
      if (row.det_correct) target.det_correct += 1;
      if (row.false_decline) target.false_decline += 1;
      if (row.gold_in_input !== null) { target.gold_n += 1; if (row.gold_in_input) target.gold_in_input += 1; }
    }
  }
  return [...[...buckets.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([bucket, counts]) => ({ bucket, ...counts })), { bucket: 'TOTAL', ...total }];
}

export function formatTable(summary) {
  const lines = ['| bucket | n | det_correct | false_decline | gold_in_input | gold_n |', '| --- | --- | --- | --- | --- | --- |'];
  for (const row of summary) lines.push(`| ${row.bucket} | ${row.n} | ${row.det_correct} | ${row.false_decline} | ${row.gold_in_input} | ${row.gold_n} |`);
  return lines.join('\n');
}

// Usage and safety refusals travel as an exception so no argv/env-dependent branch calls process.exit directly (CodeQL js/user-controlled-bypass).
class UsageRefusal extends Error {}

async function main() {
  const argv = process.argv.slice(2);
  const usage = 'usage: node scripts/live-run/v08-offline.mjs --golden <golden.json> --split <split.json> [--pack <pages-body.json>] [--only dev|heldout] [--out <rows.jsonl>] [--ids a,b]';
  // A flag swallowed as a value (e.g. `--golden --split x`) is a usage error, never a path named "--split".
  const arg = name => {
    const i = argv.indexOf(`--${name}`);
    if (i < 0) return undefined;
    const value = argv[i + 1];
    if (typeof value === 'string' && value.startsWith('--')) { throw new UsageRefusal(usage); }
    return value;
  };
  const goldenArg = arg('golden'); const splitArg = arg('split'); const only = arg('only') ?? 'dev';
  if (!goldenArg || !splitArg || !['dev', 'heldout'].includes(only)) { throw new UsageRefusal(usage); }
  // Held-out gate first: nothing is read before it passes.
  const heldoutOk = process.env.V08_HELDOUT_OK === '1';
  if (only === 'heldout' && !heldoutOk) { throw new UsageRefusal('refused: --only heldout needs V08_HELDOUT_OK=1 (held-out items are never shown to fix work)'); }
  // Reply text is insurer wording: it must never be written inside the repo where it could be committed.
  if (arg('out')) {
    const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
    const fromRoot = relative(repoRoot, resolve(arg('out')));
    if (fromRoot === '' || (!fromRoot.startsWith('..') && !isAbsolute(fromRoot))) { throw new UsageRefusal('--out must be outside the repo'); }
  }
  const goldenPath = resolve(goldenArg);
  const splitFile = JSON.parse(await readFile(resolve(splitArg), 'utf8'));
  const verified = verifySplit(splitFile);
  if (!verified.ok) { throw new UsageRefusal(`split check failed: ${verified.reason}`); }
  const golden = JSON.parse(await readFile(goldenPath, 'utf8'));
  const pack = JSON.parse(await readFile(resolve(arg('pack') ?? join(dirname(goldenPath), 'pages-body.json')), 'utf8'));
  let { kept: items } = filterSplit(golden, splitFile.split, only, heldoutOk);
  if (arg('ids')) { const want = new Set(arg('ids').split(',')); items = items.filter(item => want.has(item.id)); }
  const rows = await runOffline({ items, pack });
  console.log(formatTable(summarize(rows)));
  if (arg('out')) await writeFile(resolve(arg('out')), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    if (error instanceof UsageRefusal) { console.error(error.message); process.exitCode = 2; } else { throw error; }
  }
}
