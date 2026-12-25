// Tests for the served-answer scorecard: the four-way outcome of each yes/no-keyed reply, its insurer rollup by UIN prefix and the
// production profile that produces it. Why: this score is what the product owner reads, so every outcome and the frozen old profile need proof.
// Synthetic data only; no eval data file is read.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PROFILES, runProduct } from '../scripts/live-run/v08-offline.mjs';
import { scoreRowV3, servedResult, summarizeServed } from '../scripts/live-run/v08-score-v3.mjs';
import { heldoutSha } from '../scripts/live-run/v08-score.mjs';
import { WORDING_NOT_READ_TEXT, wordingNotReadNamed } from '../src/features/insurance-rules/chat-answer.js';
import { buildPack } from './fixtures/chat-quality/optima-like-pack.mjs';

const OFFLINE = fileURLToPath(new URL('../scripts/live-run/v08-offline.mjs', import.meta.url));
const GUARD = fileURLToPath(new URL('./helpers/no-network.cjs', import.meta.url));
const SERVED_ROW_KEYS = ['served_key', 'served_lead', 'served_outcome'];

const yesNo = value => ({ id: 'synthetic', answerable: 'wording', question: 'Is cataract surgery covered?', expected: { kind: 'yes_no', value, must_mention: [], must_not_say: [], accept_alternates: [] }, evidence: [] });
const outcomeOf = (key, reply) => {
  const item = yesNo(key);
  const row = { answer: reply, status: 'evidence_found', sources: [] };
  return servedResult(item, row, scoreRowV3(item, row));
};

test('a served reply is right, wrong, depends or not answered against a yes/no key', () => {
  assert.deepEqual(outcomeOf(true, 'Yes. Cataract surgery is covered.'), { served_lead: 'yes', served_key: 'yes', served_outcome: 'right' });
  assert.equal(outcomeOf(true, 'No. Cataract surgery is not covered.').served_outcome, 'wrong');
  assert.equal(outcomeOf(false, 'Yes. Cataract surgery is covered.').served_outcome, 'wrong');
  assert.equal(outcomeOf(true, 'Depends - check with your insurer. The wording sets a waiting period.').served_outcome, 'depends');
  assert.equal(outcomeOf(true, 'The wording mentions cataract surgery on page 5.').served_outcome, 'not_answered');
  assert.equal(outcomeOf(true, '').served_outcome, 'not_answered');
});

test('a depends key is right when served depends and wrong when served a firm verdict', () => {
  assert.equal(outcomeOf('depends', 'Depends - check with your insurer.').served_outcome, 'right');
  assert.equal(outcomeOf('depends', 'Yes. Cataract surgery is covered.').served_outcome, 'wrong');
  assert.equal(outcomeOf('depends', 'No. Cataract surgery is not covered.').served_outcome, 'wrong');
});

test('a not-read reply is not answered, never a verdict', () => {
  for (const key of [true, false, 'depends']) {
    assert.equal(outcomeOf(key, WORDING_NOT_READ_TEXT).served_outcome, 'not_answered');
    assert.equal(outcomeOf(key, wordingNotReadNamed('cataract')).served_outcome, 'not_answered');
  }
});

test('a verdict lead is judged even when the reply also says the wording was not read', () => {
  assert.equal(outcomeOf(true, `No. ${wordingNotReadNamed('cataract')}`).served_outcome, 'wrong');
});

test('an item without a yes/no key has no outcome', () => {
  const item = { ...yesNo(true), expected: { kind: 'duration', value: { months: 24 }, must_mention: [] } };
  const row = { answer: 'Yes. 24 months.', status: 'evidence_found', sources: [] };
  assert.deepEqual(servedResult(item, row, scoreRowV3(item, row)), { served_lead: 'yes', served_key: null, served_outcome: null });
});

const scored = (uin, outcome, extra = {}) => ({ uin, answerable: 'wording', served_key: 'yes', served_outcome: outcome, r3: null, ...extra });

test('the summary counts outcomes in total and per insurer and keeps value and decline rows apart', () => {
  const rows = [
    scored('AAAHLIP00001V000000', 'right'), scored('AAAHLIP00002V000000', 'wrong'), scored('AAAHLIP00002V000000', 'depends'),
    scored('BBBHLIP00001V000000', 'not_answered'),
    scored('BBBHLIP00001V000000', null, { served_key: null, r3: true }),
    scored('declines', null, { answerable: 'out_of_scope', served_key: null }),
  ];
  const summary = summarizeServed(rows);
  assert.deepEqual(summary.total, { rows: 4, share_pct: 100, right: 1, wrong: 1, depends: 1, not_answered: 1, right_pct: 25, wrong_pct: 25, depends_pct: 25, not_answered_pct: 25 });
  assert.deepEqual(summary.by_insurer, [
    { insurer: 'AAA', rows: 3, share_pct: 75, right: 1, wrong: 1, depends: 1, not_answered: 0, right_pct: 33.3, wrong_pct: 33.3, depends_pct: 33.3, not_answered_pct: 0 },
    { insurer: 'BBB', rows: 1, share_pct: 25, right: 0, wrong: 0, depends: 0, not_answered: 1, right_pct: 0, wrong_pct: 0, depends_pct: 0, not_answered_pct: 100 },
  ]);
  assert.deepEqual(summary.value_rows, { n: 1, r3_pass: 1 });
  assert.equal(summary.decline_rows, 1);
  assert.equal(summary.total.rows + summary.value_rows.n + summary.decline_rows, rows.length);
});

test('a verdict row of the decline set is counted under its own name, not under an insurer', () => {
  assert.deepEqual(summarizeServed([scored('declines', 'depends')]).by_insurer.map(row => row.insurer), ['declines']);
});

test('an empty run has zero percentages', () => {
  assert.equal(summarizeServed([]).total.right_pct, 0);
  assert.deepEqual(summarizeServed([]).by_insurer, []);
});

test('the 2026-12-25 profile adds two flags to the frozen profile and turns reviewed terms off', () => {
  const old = PROFILES['prod-2026-12-07'];
  assert.equal(old.REVIEWED_TERMS_ENABLED, 'true');
  assert.equal(old.CHAT_WORDING_NOT_READ_ENABLED, undefined);
  assert.deepEqual(PROFILES['prod-2026-12-25'], { ...old, CHAT_WORDING_NOT_READ_ENABLED: 'true', CHAT_SLOT_LABEL_FIT_ENABLED: 'true', REVIEWED_TERMS_ENABLED: 'false' });
});

const QUOTE = 'Cosmetic or plastic surgery is excluded unless it is needed after an accident or to treat cancer.';
const ITEM = { id: 'y1', bucket: 'waiting', answerable: 'wording', question: 'Is cosmetic surgery covered?', expected: { kind: 'yes_no', value: false, short_answer: 'No', must_mention: ['cosmetic'], must_not_say: [], accept_alternates: [] }, evidence: [{ page: 9, quote: QUOTE, source: 'wording' }] };

test('rows carry the served columns only when the run asks for them', async () => {
  const args = { items: [ITEM], pack: buildPack(), uin: 'AAAHLIP00001V000000', seen: true };
  const [plain] = await runProduct(args);
  const [served] = await runProduct({ ...args, served: true });
  assert.deepEqual(Object.keys(served).filter(key => !(key in plain)).sort(), SERVED_ROW_KEYS);
  assert.deepEqual(Object.fromEntries(Object.keys(plain).map(key => [key, served[key]])), plain);
  assert.equal(served.served_key, 'no');
});

test('a set run writes the served block for the new profile only', t => {
  const dir = mkdtempSync(join(tmpdir(), 'served-scorecard-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name, value) => writeFileSync(join(dir, name), JSON.stringify(value));
  const split = { [ITEM.id]: 'dev' };
  write('golden.json', [ITEM]);
  write('split.json', { split, heldout_sha256: heldoutSha(split) });
  write('pack.json', buildPack());
  const product = uin => ({ uin, seen: true, golden: 'golden.json', split: 'split.json', pack: 'pack.json' });
  write('dev.manifest.json', { schema: 'tpr-set/1', set: 'dev', products: [product('AAAHLIP00001V000000'), product('BBBHLIP00001V000000')] });
  const run = profile => {
    const out = join(dir, `${profile}.json`);
    const done = spawnSync(process.execPath, ['--require', GUARD, OFFLINE, '--set', join(dir, 'dev.manifest.json'), '--profile', profile, '--summary-out', out], { encoding: 'utf8' });
    assert.equal(done.status, 0, done.stderr);
    return JSON.parse(readFileSync(out, 'utf8'));
  };
  assert.equal(Object.hasOwn(run('prod-2026-12-07'), 'served'), false);
  const { served } = run('prod-2026-12-25');
  assert.equal(served.total.rows, 2);
  assert.deepEqual(served.by_insurer.map(row => [row.insurer, row.rows, row.share_pct]), [['AAA', 1, 50], ['BBB', 1, 50]]);
});
