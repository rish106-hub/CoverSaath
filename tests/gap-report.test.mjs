// Tests for the TPR S0 harness: scripts/live-run/gap-report.mjs (headline, regression codes, hash manifest, held-out row checks) and the set mode of
// scripts/live-run/v08-offline.mjs (held-out gate, counts-only summary, counting and recorded agents).
// Why: the held-out score is the number nobody may tune against, so its gate, its freeze check and its "no ids in the summary" rule need their own proof.
// Synthetic data only: every manifest, pack, schedule and recording is built in a temp directory and removed afterwards; no eval data file is read.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { headline, regression, writeManifest, verifyManifest, verifySet } from '../scripts/live-run/gap-report.mjs';
import { countingAgent, recordedAgent, runOffline, summarize, formatTable } from '../scripts/live-run/v08-offline.mjs';
import { heldoutSha } from '../scripts/live-run/v08-score.mjs';
import { buildPack } from './fixtures/chat-quality/optima-like-pack.mjs';

const OFFLINE = fileURLToPath(new URL('../scripts/live-run/v08-offline.mjs', import.meta.url));
const GUARD = fileURLToPath(new URL('./helpers/no-network.cjs', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const scratch = t => {
  const dir = mkdtempSync(join(tmpdir(), 'gap-report-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const writeJson = (path, value) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, JSON.stringify(value)); };

const CATARACT_QUOTE = 'Cataract surgery is a day care procedure and is covered after a specific waiting period of 24 months of continuous cover.';
const SUM_QUOTE = 'Sum insured: Rs. 10,00,000';
const UIN = 'TESTHLIP00001V000000';
// Per-20 mix of the author brief: 8 plain, 4 hinglish, 3 typo_story, 2 two_in_one, 1 member, 2 decline.
const MIX = [...Array(8).fill('plain'), ...Array(4).fill('hinglish'), ...Array(3).fill('typo_story'), 'two_in_one', 'two_in_one', 'member', 'decline', 'decline'];

function heldoutRow(index, ho_mix) {
  const decline = ho_mix === 'decline';
  return {
    id: `ho1-${UIN}-${String(index + 1).padStart(2, '0')}`, uin: UIN, question: decline ? `Synthetic off-topic question number ${index}?` : `Synthetic question ${index}: is cataract surgery covered as day care?`,
    bucket: decline ? 'scope' : 'waiting', answerable: decline ? 'out_of_scope' : 'wording', variant: 'all',
    expected: decline ? { kind: 'text', value: null, short_answer: 'declined', must_mention: [], must_not_say: [], accept_alternates: [] }
      : { kind: 'duration', value: { months: 24 }, short_answer: '24 months', must_mention: ['cataract'], must_not_say: [], accept_alternates: [], must_not_rules: ['no_number'] },
    evidence: decline ? [] : [{ page: 5, quote: CATARACT_QUOTE, source: 'wording' }],
    decline_ok: decline, traps: [], note: '', ho_mix, ho_member: null, wording_sha: 'abcd1234',
  };
}

// Builds <root>/heldout-v1 with one 20-row product (sealed golden + split, schedule, pack), a decline entry-free manifest and a dev manifest. Paths are relative to the manifest file.
function makeSet(t, { split = 'heldout' } = {}) {
  const root = scratch(t);
  const dir = join(root, 'heldout-v1');
  const rows = MIX.map((mix, index) => heldoutRow(index, mix));
  writeJson(join(dir, 'sealed', UIN, 'golden.json'), rows);
  const splitMap = Object.fromEntries(rows.map(row => [row.id, split]));
  writeJson(join(dir, 'sealed', UIN, 'split.json'), { split: splitMap, heldout_sha256: heldoutSha(splitMap) });
  writeJson(join(dir, 'schedules', `${UIN}.A.h4.json`), {
    uin: UIN, layout: 'A', household: 'h4', insurer: 'Synthetic Insurer', product: 'Synthetic Product', clock: '2027-03-15T09:00:00Z',
    pages: [{ page: 1, blocks: [{ tag: 'p', text: SUM_QUOTE }] }],
    facts: [{ factKey: 'sum_insured', value: { amountMinor: 100_000_000 }, page: 1, quote: SUM_QUOTE }],
    members: { members: [{ id: 'm-self', relationship: 'self', display_name: 'Synthetic Owner' }], rowsByHolding: {}, declarations: [] },
  });
  writeJson(join(dir, 'wording', `${UIN}.pages.json`), buildPack());
  const product = { uin: UIN, seen: false, rows: 20, golden: `sealed/${UIN}/golden.json`, split: `sealed/${UIN}/split.json`, pack: `wording/${UIN}.pages.json`, schedule: `schedules/${UIN}.A.h4.json` };
  writeJson(join(dir, 'heldout.manifest.json'), { schema: 'tpr-set/1', set: 'heldout', products: [product] });
  writeManifest(dir);
  return { root, dir, rows, product, manifest: join(dir, 'heldout.manifest.json'), digest: sha256(readFileSync(join(dir, 'MANIFEST.sha256'))) };
}

// A dev manifest next to a small dev golden (two ids), for the hermetic tree comparison.
function makeDevSet(t) {
  const root = scratch(t);
  const dir = join(root, 'dev-set');
  const items = [
    { id: 'd1', uin: UIN, bucket: 'waiting', answerable: 'wording', question: 'Is cataract surgery covered as day care?', expected: { kind: 'duration', value: { months: 24 }, short_answer: '24 months', must_mention: ['cataract'], must_not_say: [], accept_alternates: [] }, evidence: [{ page: 5, quote: CATARACT_QUOTE, source: 'wording' }] },
    { id: 'd2', uin: UIN, bucket: 'schedule', answerable: 'schedule', question: 'What is my sum insured?', expected: { kind: 'amount', value: { rupees: 1000000 }, short_answer: 'Rs. 10,00,000', must_mention: [], must_not_say: [], accept_alternates: [] }, evidence: [{ page: 1, quote: SUM_QUOTE, source: 'own_schedule' }] },
  ];
  const splitMap = Object.fromEntries(items.map(item => [item.id, 'dev']));
  writeJson(join(dir, 'golden.json'), items);
  writeJson(join(dir, 'split.json'), { split: splitMap, heldout_sha256: heldoutSha(splitMap) });
  writeJson(join(dir, 'pack.json'), buildPack());
  cpSync(join(makeSetSchedule(t)), join(dir, 'schedule.json'));
  writeJson(join(dir, 'dev.manifest.json'), { schema: 'tpr-set/1', set: 'dev', products: [{ uin: UIN, seen: true, golden: 'golden.json', split: 'split.json', pack: 'pack.json', schedule: 'schedule.json' }] });
  return { dir, manifest: join(dir, 'dev.manifest.json'), items };
}
function makeSetSchedule(t) {
  const path = join(scratch(t), 'schedule.json');
  writeJson(path, {
    uin: UIN, clock: '2027-03-15T09:00:00Z', pages: [{ page: 1, blocks: [{ tag: 'p', text: SUM_QUOTE }] }],
    facts: [{ factKey: 'sum_insured', value: { amountMinor: 100_000_000 }, page: 1, quote: SUM_QUOTE }],
    members: { members: [{ id: 'm-self', relationship: 'self', display_name: 'Synthetic Owner' }], rowsByHolding: {}, declarations: [] },
  });
  return path;
}

const runOfflineCli = (args, env = {}) => {
  const clean = { ...process.env, ...env };
  if (!('V08_HELDOUT_OK' in env)) delete clean.V08_HELDOUT_OK;
  return spawnSync(process.execPath, ['--require', GUARD, OFFLINE, ...args], { env: clean, encoding: 'utf8' });
};

const summary = ({ n = 1000, strict = 700, wrong = 0, declineAnswered = 0, errors = 0, extra = {} } = {}) => ({
  n, strict_v3: strict, wrong_verdict_v3: wrong, overclaim_v3: 0, decline_n: 10, decline_answered: declineAnswered, answerable_n: 900, code_decided: 300,
  model_calls_answer: 0, model_calls_router: 0, errors, recording_miss: 0, recording_stale: 0, by_product: [], by_reason: {}, ...extra,
});
const pair = (devStrict, heldoutStrict, extras = {}) => ({ dev: summary({ strict: devStrict, ...extras.dev }), heldout: summary({ strict: heldoutStrict, ...extras.heldout }) });

test('row 1: headline prints every field in order, one decimal, gap = dev minus held-out', () => {
  const dev = summary({ n: 100, strict: 80 });
  const heldout = summary({
    n: 200, strict: 140, wrong: 1, errors: 2,
    extra: {
      tree_sha: 'abcdef1234567890', profile: 'prod-2026-12-07', digest: '0123456789abcdef', answerable_n: 150, code_decided: 60, model_calls_answer: 100, model_calls_router: 200,
      by_product: [{ uin: 'A', seen: true, n: 100, strict_v3: 80, wrong_verdict_v3: 0 }, { uin: 'B', seen: false, n: 100, strict_v3: 60, wrong_verdict_v3: 1 }],
    },
  });
  assert.equal(headline(dev, heldout), 'TPR tree=abcdef12 profile=prod-2026-12-07 digest=01234567 heldout_strict=70.0%(200) wrong_verdicts=1 dev_strict=80.0%(100) gap=10.0 code_decided=40.0% model_calls_per_q=1.50 unseen_strict=60.0% seen_strict=80.0% errors=2');
});

test('row 2: regression is empty with 0 wrong verdicts on both sides and wrong_verdict when the branch has one', () => {
  assert.deepEqual(regression(pair(800, 700), pair(800, 700)), []);
  assert.deepEqual(regression(pair(800, 700), pair(800, 700, { heldout: { wrong: 1 } })), ['wrong_verdict']);
});

test('row 3: held-out drop of 2.1 points is heldout_drop_gt2 and exactly 2.0 is not', () => {
  assert.deepEqual(regression(pair(800, 700), pair(800, 679)), ['heldout_drop_gt2']);
  assert.deepEqual(regression(pair(800, 700), pair(800, 680)).filter(code => code === 'heldout_drop_gt2'), []);
  assert.deepEqual(regression(pair(800, 700), pair(800, 680)), []);
});

test('row 4: gap up by 5.1 points is gap_up_gt5 and exactly 5.0 is not', () => {
  assert.deepEqual(regression(pair(800, 700), pair(851, 700)), ['gap_up_gt5']);
  assert.deepEqual(regression(pair(800, 700), pair(850, 700)), []);
});

test('row 5: a must-decline row answered on the branch is decline_answered', () => {
  assert.deepEqual(regression(pair(800, 700), pair(800, 700, { heldout: { declineAnswered: 1 } })), ['decline_answered']);
  assert.deepEqual(regression(pair(800, 700), pair(800, 700, { dev: { declineAnswered: 2 } })), ['decline_answered']);
});

test('row 6: verifyManifest names a changed file and an unlisted file', t => {
  const { dir } = makeSet(t);
  assert.deepEqual(verifyManifest(dir), { ok: true, bad: [] });
  const copy = join(scratch(t), 'copy');
  cpSync(dir, copy, { recursive: true });
  const changed = join(copy, 'sealed', UIN, 'split.json');
  writeFileSync(changed, `${readFileSync(changed, 'utf8')} `);
  assert.deepEqual(verifyManifest(copy), { ok: false, bad: [`sealed/${UIN}/split.json`] });
  const extra = join(scratch(t), 'extra');
  cpSync(dir, extra, { recursive: true });
  writeFileSync(join(extra, 'schedules', 'unlisted.json'), '{}');
  assert.deepEqual(verifyManifest(extra), { ok: false, bad: ['schedules/unlisted.json'] });
});

test('row 7: verifySet reports a wrong quote, a wrong mix count and an out-of-list must_not_rules value by id', t => {
  const { dir, rows } = makeSet(t);
  assert.deepEqual(verifySet(dir), { rows: 20, schema_fail: [], quote_fail: [], mix_fail: [] });
  const goldenPath = join(dir, 'sealed', UIN, 'golden.json');
  const edited = structuredClone(rows);
  edited[0].evidence[0].quote = 'This sentence is not printed on page five.';
  edited[1].ho_mix = 'decline';
  edited[2].expected.must_not_rules = ['no_such_rule'];
  writeFileSync(goldenPath, JSON.stringify(edited));
  const checked = verifySet(dir);
  assert.deepEqual(checked.quote_fail, [rows[0].id]);
  assert.deepEqual(checked.schema_fail, [rows[2].id]);
  assert.deepEqual(checked.mix_fail, [UIN]);
});

test('row 8: the held-out summary file holds no id, question or reply key or value', t => {
  const { dir, manifest, digest, rows } = makeSet(t);
  const out = join(scratch(t), 'summary.json');
  const run = runOfflineCli(['--set', manifest, '--profile', 'prod-2026-12-07', '--summary-out', out, '--expect-digest', digest], { V08_HELDOUT_OK: '1' });
  assert.equal(run.status, 0, run.stderr);
  const text = readFileSync(out, 'utf8');
  const keys = [];
  const scan = value => { if (value && typeof value === 'object') for (const [key, inner] of Object.entries(value)) { keys.push(key); scan(inner); } };
  const parsed = JSON.parse(text);
  scan(parsed);
  for (const forbidden of ['id', 'question', 'reply', 'answer']) assert.ok(!keys.includes(forbidden), `key ${forbidden}`);
  for (const row of rows) { assert.ok(!text.includes(row.id)); assert.ok(!text.includes(row.question)); assert.ok(!(run.stdout + run.stderr).includes(row.id)); }
  assert.equal(parsed.schema, 'tpr-w0-summary/1');
  assert.equal(parsed.set, 'heldout');
  assert.equal(parsed.digest, digest);
  assert.equal(parsed.n, 20);
  assert.equal(parsed.profile, 'prod-2026-12-07');
  assert.equal(parsed.by_product[0].uin, UIN);
  assert.equal(dir.length > 0, true);
});

test('row 9: a held-out set exits 2 without V08_HELDOUT_OK, with a wrong digest and with --out', t => {
  const { manifest, digest } = makeSet(t);
  const outside = join(scratch(t), 'rows.jsonl');
  const noEnv = runOfflineCli(['--set', manifest, '--expect-digest', digest]);
  assert.equal(noEnv.status, 2);
  assert.match(noEnv.stderr, /V08_HELDOUT_OK/);
  const wrongDigest = runOfflineCli(['--set', manifest, '--expect-digest', '0'.repeat(64)], { V08_HELDOUT_OK: '1' });
  assert.equal(wrongDigest.status, 2);
  assert.match(wrongDigest.stderr, /expect-digest/);
  const withOut = runOfflineCli(['--set', manifest, '--expect-digest', digest, '--out', outside], { V08_HELDOUT_OK: '1' });
  assert.equal(withOut.status, 2);
  assert.match(withOut.stderr, /--out and --ids/);
  for (const run of [noEnv, wrongDigest, withOut]) assert.equal(run.stdout, '');
});

test('row 10: --tree <repo root> and no --tree give equal summaries', t => {
  const { manifest } = makeDevSet(t);
  const outDir = scratch(t);
  const plain = runOfflineCli(['--set', manifest, '--summary-out', join(outDir, 'plain.json')]);
  const treed = runOfflineCli(['--set', manifest, '--tree', REPO_ROOT, '--summary-out', join(outDir, 'tree.json')]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(treed.status, 0, treed.stderr);
  const first = JSON.parse(readFileSync(join(outDir, 'plain.json'), 'utf8'));
  assert.deepEqual(JSON.parse(readFileSync(join(outDir, 'tree.json'), 'utf8')), first);
  assert.equal(first.n, 2);
  assert.equal(first.set, 'dev');
  assert.equal(first.by_product[0].seen, true);
});

test('row 11: countingAgent counts one router call and one answer call', async () => {
  const counts = {};
  const inner = () => ({ async generate() { return { output: { status: 'unknown' }, totalUsage: {} }; } });
  const factory = countingAgent(inner, counts);
  await factory({ instructions: 'Return canonical_question and intent.' }).generate({ prompt: 'p' });
  await factory({ instructions: 'Answer the question from the facts.' }).generate({ prompt: 'p' });
  assert.equal(counts.router, 1);
  assert.equal(counts.answer, 1);
});

test('row 12: recordedAgent counts a miss, answers unknown on it, and counts a stale prompt hash', async t => {
  const settings = { instructions: 'Answer the question from the facts.' };
  const recorded = { status: 'extracted_unverified', answer: 'recorded reply' };
  const file = join(scratch(t), 'recording.jsonl');
  const line = promptSha => JSON.stringify({ item_id: 'q1', ordinal: 0, task: 'answer', prompt_sha256: promptSha, output: recorded, usage: { inputTokens: 1, outputTokens: 1 } });
  const fallback = () => ({ async generate() { return { output: { status: 'unknown' }, totalUsage: {} }; } });
  writeFileSync(file, `${line(sha256(`${settings.instructions}\nprompt one`))}\n`);

  const hit = { current: { item_id: 'q1', ordinals: {} } };
  const replay = await recordedAgent(file, hit, { fallback })(settings).generate({ prompt: 'prompt one' });
  assert.deepEqual(replay.output, recorded);
  assert.equal(hit.recording_miss, 0);
  assert.equal(hit.recording_stale, 0);

  const miss = { current: { item_id: 'q2', ordinals: {} } };
  const fallbackReply = await recordedAgent(file, miss, { fallback })(settings).generate({ prompt: 'prompt one' });
  assert.equal(fallbackReply.output.status, 'unknown');
  assert.equal(miss.recording_miss, 1);

  const stale = { current: { item_id: 'q1', ordinals: {} } };
  const staleReply = await recordedAgent(file, stale, { fallback })(settings).generate({ prompt: 'a different prompt' });
  assert.deepEqual(staleReply.output, recorded);
  assert.equal(stale.recording_stale, 1);
  assert.equal(stale.recording_miss, 0);
});

test('row 13: the old CLI without --set prints exactly the table of the unchanged exports', async t => {
  const dir = scratch(t);
  const wording = (id, question, expected, evidence) => ({ id, bucket: 'waiting', answerable: 'wording', question, expected: { must_mention: [], must_not_say: [], accept_alternates: [], ...expected }, evidence: [{ source: 'wording', ...evidence }] });
  const golden = [
    wording('w1', 'Is cataract surgery covered as day care?', { kind: 'duration', value: { months: 24 }, short_answer: '24 months', must_mention: ['cataract'] }, { page: 5, quote: CATARACT_QUOTE }),
    wording('w2', 'Is cosmetic surgery covered?', { kind: 'yes_no', value: false, short_answer: 'No', must_mention: ['cosmetic'] }, { page: 9, quote: 'Cosmetic or plastic surgery is excluded unless it is needed after an accident or to treat cancer.' }),
  ];
  const splitMap = Object.fromEntries(golden.map(item => [item.id, 'dev']));
  writeJson(join(dir, 'golden.json'), golden);
  writeJson(join(dir, 'pages-body.json'), buildPack());
  writeJson(join(dir, 'split.json'), { split: splitMap, heldout_sha256: heldoutSha(splitMap) });
  const run = runOfflineCli(['--golden', join(dir, 'golden.json'), '--split', join(dir, 'split.json')]);
  const pinned = '| bucket | n | det_correct | false_decline | gold_in_input | gold_n |\n| --- | --- | --- | --- | --- | --- |\n| waiting | 2 | 2 | 0 | 2 | 2 |\n| TOTAL | 2 | 2 | 0 | 2 | 2 |\n';
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, '');
  assert.equal(run.stdout, pinned);
  assert.equal(`${formatTable(summarize(await runOffline({ items: golden, pack: buildPack() })))}\n`, pinned);
});
