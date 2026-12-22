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
//   Set mode (TPR S0): node scripts/live-run/v08-offline.mjs --set <manifest.json> [--profile none|prod-2026-12-07] [--tree <dir>] [--model off|unknown|recorded]
//          [--recording <jsonl>] [--summary-out <json>] [--expect-digest <sha256>] [--out <rows.jsonl>] [--ids a,b]

import { readFile, writeFile } from 'node:fs/promises';
import { readFileSync, realpathSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { dirname, join, relative, resolve, isAbsolute } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createOfflineChat, stubAgent } from '../lib/chat-quality-harness.mjs';
import { isFactType } from '../../src/features/policy-facts/fact-types.js';
import { norm, scoreRow, verifySplit, filterSplit, isDecline } from './v08-score.mjs';
import { scoreRowV3, summarizeV3 } from './v08-score-v3.mjs';
import { loadWordingPack, resolveManifestPath, verifyManifest, manifestEntries, openedPaths, listedRealPaths, inSealedFolder } from './gap-report.mjs';

// Defined in gap-report.mjs (which verifySet also needs) so the two files never import each other.
export { loadWordingPack, resolveManifestPath };

// Synthetic schedule of the eval policy (matches the own-schedule evidence of the golden set). No own-document clauses: the V08 questions
// are answered from the schedule facts and the insurer wording pack only.
export const V08_SCHEDULE_FACTS = Object.freeze([
  Object.freeze({ factKey: 'sum_insured', value: Object.freeze({ amountMinor: 100_000_000 }) }),
  Object.freeze({ factKey: 'policy_period', value: Object.freeze({ startIso: '2026-11-01', endIso: '2027-10-31' }) }),
  Object.freeze({ factKey: 'premium_total', value: Object.freeze({ amountMinor: 2_450_000 }) }),
]);

const squash = text => norm(text).replace(/\s+/g, ' ').trim();
const QUOTE_PREFIX_CHARS = 60;

// ---- TPR S0 (W0): manifest-driven set runs. Everything below is additive; the old CLI path (no --set) is unchanged. ----
// Usage (set mode): node scripts/live-run/v08-offline.mjs --set <manifest.json> [--profile none|prod-2026-12-07] [--tree <dir>] [--model off|unknown|recorded]
//   [--recording <jsonl>] [--summary-out <json>] [--expect-digest <sha256>] [--out <rows.jsonl>] [--ids a,b]
//   Held-out manifests (set: heldout) need V08_HELDOUT_OK=1 and --expect-digest = sha256 of MANIFEST.sha256 next to the manifest; --out and --ids are refused.

const sha256Of = bytes => createHash('sha256').update(bytes).digest('hex');

// Prod flag list printed in docs/STATE.md (Flags line, read from the host 2026-12-07, claim route since 2026-12-20). Frozen on purpose: both trees of a
// base-vs-branch run get the same flags, and the name is printed in the headline. APP_EVENTS_ENABLED is on unless "false", so it is not listed.
export const PROFILES = Object.freeze({
  none: Object.freeze({}),
  'prod-2026-12-07': Object.freeze(Object.fromEntries([
    'CHAT_ADMISSION_FOCUS_ENABLED', 'CHAT_CASE_RETRIEVAL_ENABLED', 'CHAT_CLAIM_ROUTE_ENABLED', 'CHAT_CLAUSE_VERDICT_ENABLED', 'CHAT_CONTACT_MEMBERS_ENABLED',
    'CHAT_DEPENDS_CONTACT_ENABLED', 'CHAT_ENABLED', 'CHAT_LIMIT_DEPENDS_ENABLED', 'CHAT_MODEL_ENABLED', 'CHAT_PED_CONTEXT_ENABLED', 'CHAT_ROUTER_ENABLED',
    'CHAT_VERDICT_ENABLED', 'DOCUMENT_READBACK_ENABLED', 'FSS_HANDOFF_ENABLED', 'HOLDINGS_ENABLED', 'MEMORY_ENABLED', 'PAYMENTS_ENABLED', 'POLICY_FACTS_ENABLED',
    'REFERENCE_DATA_ENABLED', 'REVIEWED_TERMS_ENABLED', 'SARVAM_OCR_ENABLED',
  ].map(flag => [flag, 'true']))),
});

// Reads one synthetic schedule file and returns what createOfflineChat takes: { facts, household, clock }. A fact key outside the registry, or a quote that is
// not printed on its page, is refused: a fact the schedule does not print would make every answer built on it unprovable.
export function loadSchedule(path) {
  const file = JSON.parse(readFileSync(path, 'utf8'));
  const blocksOn = pageNumber => (file.pages ?? []).filter(page => page.page === pageNumber).flatMap(page => (page.blocks ?? []).map(block => squash(block.text)));
  const facts = (file.facts ?? []).map(fact => {
    if (!isFactType(fact.factKey)) throw new Error(`schedule fact key is not a registered fact type: ${fact.factKey}`);
    if (!blocksOn(fact.page).some(block => block.includes(squash(fact.quote)))) throw new Error(`schedule quote for ${fact.factKey} is not printed on page ${fact.page}`);
    return { factKey: fact.factKey, value: fact.value, page: fact.page, quote: fact.quote };
  });
  if (!file.members || !Array.isArray(file.members.members)) throw new Error('schedule has no members');
  return { facts, household: file.members, clock: file.clock ?? null };
}

// Imports one tree's harness so a base tree and the branch run the same data through their own src. No tree = this tree's harness.
export async function loadTreeHarness(treeDir = null) {
  if (!treeDir) return { createOfflineChat, stubAgent };
  return import(pathToFileURL(join(resolve(treeDir), 'scripts', 'lib', 'chat-quality-harness.mjs')).href);
}

const taskOf = settings => (/canonical_question/.test(String(settings?.instructions)) ? 'router' : 'answer');

// Wraps an agent factory and counts router and answer calls into `counts` (the router is told apart by its output contract, as in the harness).
export function countingAgent(inner, counts) {
  counts.router ??= 0; counts.answer ??= 0;
  return settings => {
    const agent = inner(settings);
    return { ...agent, async generate(args) { counts[taskOf(settings)] += 1; return agent.generate(args); } };
  };
}

// Replays recorded model outputs. A recording row is { item_id, ordinal, task, prompt_sha256, output, usage }; the ordinal counts the calls of one task within
// one item, and the item comes from counts.current ({ item_id, ordinals }), which runProduct sets before each question. A miss answers "unknown" through the
// fallback stub and is counted; a reply whose prompt differs from the recorded one still replays but is counted as stale.
export function recordedAgent(file, counts, { fallback = stubAgent('unknown', [], { taskAware: true }) } = {}) {
  const lookup = new Map();
  counts.recording_miss ??= 0; counts.recording_stale ??= 0; counts.recording_bad ??= 0;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    // A bad line is skipped and counted; its text never reaches an error message (a recording row holds prompts and replies).
    try {
      const row = JSON.parse(line);
      if (row === null || typeof row !== 'object' || typeof row.task !== 'string') throw new TypeError('recording row shape');
      lookup.set(`${row.item_id}|${row.task}|${row.ordinal}`, row);
    } catch { counts.recording_bad += 1; }
  }
  return settings => ({
    async generate(args) {
      const task = taskOf(settings);
      const current = counts.current;
      const ordinal = current ? (current.ordinals[task] = (current.ordinals[task] ?? -1) + 1) : 0;
      const hit = current ? lookup.get(`${current.item_id}|${task}|${ordinal}`) : null;
      if (!hit) { counts.recording_miss += 1; return fallback(settings).generate(args); }
      if (sha256Of(`${settings.instructions}\n${args.prompt}`) !== hit.prompt_sha256) counts.recording_stale += 1;
      return { output: hit.output, totalUsage: hit.usage };
    },
  });
}

// One product of a set: every item goes through the real chat service with the product's own schedule facts, household and clock, one arm per model mode.
// Rows carry v3 scoring plus the call counts summarizeV3 needs. They hold item ids and reply text for the caller only; the summary never does.
export async function runProduct({ items, pack, schedule = null, env = {}, harness = null, model = 'unknown', recording = null, uin = null, seen = null }) {
  const tree = harness ?? await loadTreeHarness();
  const counts = { router: 0, answer: 0, recording_miss: 0, recording_stale: 0, recording_bad: 0, current: null };
  let badReported = 0;
  let agent = null;
  if (model !== 'off') {
    const unknownStub = tree.stubAgent('unknown', [], { taskAware: true });
    agent = countingAgent(model === 'recorded' ? recordedAgent(recording, counts, { fallback: unknownStub }) : unknownStub, counts);
  }
  const chat = tree.createOfflineChat({
    mode: model === 'off' ? 'off' : 'unknown', env: { ...env }, pack, versionId: pack.version.versionId, ownClauses: [], agent,
    ownFacts: schedule ? schedule.facts : V08_SCHEDULE_FACTS, household: schedule ? schedule.household : null, clock: schedule ? schedule.clock : null,
  });
  const rows = [];
  for (const item of items) {
    const before = { router: counts.router, answer: counts.answer, miss: counts.recording_miss, stale: counts.recording_stale };
    counts.current = { item_id: item.id, ordinals: {} };
    const { answer, error } = await chat.ask(item.question);
    counts.current = null;
    const reply = answer?.answer ?? null;
    const row = { answer: reply, status: answer?.status ?? null, answer_source: answer?.answer_source ?? null, model_status: answer?.model_status ?? null, sources: Array.isArray(answer?.sources) ? answer.sources : [] };
    const scored = scoreRowV3(item, row);
    const answerCalls = counts.answer - before.answer;
    const declined = isDecline(reply ?? '', row.status, item);
    const decisionItem = ['unanswerable', 'out_of_scope'].includes(item.answerable);
    rows.push({
      id: item.id, answerable: item.answerable, reply,
      strict_v3: scored.strict_v3, wrong_verdict_v3: scored.wrong_verdict_v3, overclaim_v3: scored.overclaim_v3,
      r1: scored.r1, r2: scored.r2, r3: scored.r3, r4: scored.r4, r5: scored.r5,
      decline_answered: decisionItem && !declined,
      code_decided: !decisionItem && Boolean(answer) && row.status === 'evidence_found' && row.answer_source !== 'model' && answerCalls === 0 && !declined,
      answer_calls: answerCalls, router_calls: counts.router - before.router, error: !answer || Boolean(error),
      recording_miss: counts.recording_miss - before.miss, recording_stale: counts.recording_stale - before.stale, recording_bad: counts.recording_bad - badReported,
      // The bucket tag comes from the manifest entry and is set last: an item field can never move a row into another product or into the seen share.
      uin, seen,
    });
    badReported = counts.recording_bad;
  }
  return rows;
}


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

const SET_USAGE = 'usage: node scripts/live-run/v08-offline.mjs --set <manifest.json> [--profile none|prod-2026-12-07] [--tree <dir>] [--model off|unknown|recorded] [--recording <jsonl>] [--summary-out <json>] [--expect-digest <sha256>] [--out <rows.jsonl>] [--ids a,b]';

const repoRoot = () => resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const insideRepo = path => { const fromRoot = relative(repoRoot(), resolve(path)); return fromRoot === '' || (!fromRoot.startsWith('..') && !isAbsolute(fromRoot)); };

// Scores every product of a set manifest with v3 and writes a counts-only summary. Held-out sets are gated before any golden row is read.
// `ctx.sanitize` stays true until the manifest says the set is dev: a failure on a held-out run (or before we know) prints a bare error code only.
async function runSetMode(arg, usage, ctx) {
  const manifestPath = resolve(arg('set') ?? '');
  const profile = arg('profile') ?? 'none';
  const model = arg('model') ?? 'unknown';
  if (!arg('set') || !Object.hasOwn(PROFILES, profile) || !['off', 'unknown', 'recorded'].includes(model) || (model === 'recorded' && !arg('recording'))) throw new UsageRefusal(usage);
  for (const name of ['out', 'summary-out']) if (arg(name) && insideRepo(arg(name))) throw new UsageRefusal(`--${name} must be outside the repo`);
  const manifestBytes = await readFile(manifestPath);
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  if (manifest?.schema !== 'tpr-set/1' || !['dev', 'heldout'].includes(manifest.set) || !Array.isArray(manifest.products)) throw new UsageRefusal('manifest is not a tpr-set/1 dev or heldout manifest');
  const manifestDir = dirname(manifestPath);
  const heldout = manifest.set === 'heldout';
  ctx.sanitize = heldout;
  // A product entry must say whether its UIN was seen during tuning; the decline set is tagged uin "declines", seen null (set after the spread).
  if (manifest.products.some(product => typeof product.seen !== 'boolean')) throw new UsageRefusal('every product entry needs seen: true or false');
  const entries = manifestEntries(manifest);
  let digest = sha256Of(manifestBytes);
  if (heldout) {
    // Order matters: nothing of the set is read until every gate passed.
    if (arg('out') || arg('ids')) throw new UsageRefusal('refused: --out and --ids are not allowed for a held-out set');
    if (process.env.V08_HELDOUT_OK !== '1') throw new UsageRefusal('refused: a held-out set needs V08_HELDOUT_OK=1 (held-out items are never shown to fix work)');
    let freeze;
    try { freeze = await readFile(join(manifestDir, 'MANIFEST.sha256')); } catch { throw new UsageRefusal('refused: MANIFEST.sha256 is missing next to the held-out manifest'); }
    digest = sha256Of(freeze);
    if (!arg('expect-digest') || arg('expect-digest') !== digest) throw new UsageRefusal('refused: --expect-digest does not match the set digest');
    const checked = verifyManifest(manifestDir);
    if (!checked.ok) throw new UsageRefusal(`refused: ${checked.bad.length} set file(s) differ from MANIFEST.sha256`);
    // The freeze must cover every file this run opens, the manifest included.
    const listed = listedRealPaths(manifestDir);
    const opened = [manifestPath, ...entries.flatMap(entry => openedPaths(manifestDir, entry))];
    const unlisted = opened.filter(path => { try { return !listed.has(realpathSync(path)); } catch { return true; } });
    if (unlisted.length) throw new UsageRefusal(`refused: ${unlisted.length} file(s) read by the run are not listed in MANIFEST.sha256`);
  }
  // A golden or split inside a sealed/ folder is read only once the held-out gate above has passed.
  for (const entry of entries) {
    for (const path of [entry.golden, entry.split].map(file => resolveManifestPath(manifestDir, file))) {
      if (inSealedFolder(path) && !heldout) throw new UsageRefusal('refused: a sealed folder is read only by a held-out run behind the gate');
    }
  }
  // Every split check runs before the first golden file is opened.
  const splits = [];
  for (const entry of entries) {
    const splitFile = JSON.parse(await readFile(resolveManifestPath(manifestDir, entry.split), 'utf8'));
    const verified = verifySplit(splitFile);
    if (!verified.ok) throw new UsageRefusal(`split check failed: ${verified.reason}`);
    splits.push(splitFile);
  }
  const tree = arg('tree') ? resolve(arg('tree')) : repoRoot();
  const harness = await loadTreeHarness(arg('tree') ? tree : null);
  let treeSha = 'unknown';
  try { treeSha = execFileSync('git', ['-C', tree, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); } catch { /* not a git tree: keep "unknown" */ }
  const only = heldout ? 'heldout' : 'dev';
  const rows = [];
  for (const [index, entry] of entries.entries()) {
    const golden = JSON.parse(await readFile(resolveManifestPath(manifestDir, entry.golden), 'utf8'));
    let { kept: items, dropped } = filterSplit(golden, splits[index].split, only, heldout);
    // A held-out run reads held-out rows only: an unmapped or dev-labelled row means the split no longer describes the golden (counts only in the message).
    if (heldout && (dropped.unmapped > 0 || dropped.dev > 0)) throw new UsageRefusal(`refused: split does not cover the golden (unmapped ${dropped.unmapped}, dev ${dropped.dev})`);
    const pack = loadWordingPack(resolveManifestPath(manifestDir, entry.pack ?? entry.wording?.path), { uin: entry.uin });
    const schedule = entry.schedule ? loadSchedule(resolveManifestPath(manifestDir, entry.schedule)) : null;
    if (arg('ids')) { const want = new Set(arg('ids').split(',')); items = items.filter(item => want.has(item.id)); }
    rows.push(...await runProduct({ items, pack, schedule, env: PROFILES[profile], harness, model, recording: arg('recording') ? resolve(arg('recording')) : null, uin: entry.uin, seen: entry.seen }));
  }
  const summary = { schema: 'tpr-w0-summary/1', set: manifest.set, tree_sha: treeSha, profile, model, digest, ...summarizeV3(rows) };
  if (arg('summary-out')) await writeFile(resolve(arg('summary-out')), `${JSON.stringify(summary, null, 2)}\n`);
  if (arg('out')) await writeFile(resolve(arg('out')), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const pct = summary.n ? (Math.round(summary.strict_v3 * 1000 / summary.n) / 10).toFixed(1) : '0.0';
  console.log(`tpr-w0 set=${summary.set} n=${summary.n} strict_v3=${pct}% wrong_verdicts=${summary.wrong_verdict_v3} errors=${summary.errors}`);
}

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
  if (argv.includes('--set')) {
    const ctx = { sanitize: true };
    try { await runSetMode(arg, SET_USAGE, ctx); } catch (error) {
      if (error instanceof UsageRefusal || !ctx.sanitize) throw error;
      // No message text, no stack: an error on a held-out run could quote a row.
      console.error(`error: ${error?.code ?? error?.name ?? 'Error'}`);
      process.exitCode = 1;
    }
    return;
  }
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
