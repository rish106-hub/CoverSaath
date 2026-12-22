// Tests for the TPR S3 record-path shadow gate (W7b): the shadow columns and block of scripts/live-run/v08-offline.mjs, the verdict comparison and
// summary in scripts/live-run/v08-score-v3.mjs, and the extended headline and s3 verdict of scripts/live-run/gap-report.mjs.
// Why: the S3 gate decides whether the typed record path may leave shadow mode, so its counting rules, its "served answers never change" proof and its
// "no held-out text in the output" rule each need a row that fails loudly. Synthetic data only; no eval data file is read, no network, no server.
// Row ids W01-W20 match docs/build/evals/TPR-W7b.md.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { headline, s3Gate, writeManifest } from '../scripts/live-run/gap-report.mjs';
import { runProduct, shadowMemoryRows, shadowTermsFromPack, V08_SCHEDULE_FACTS } from '../scripts/live-run/v08-offline.mjs';
import { goldenVerdict, shadowVsKey, summarizeShadow, summarizeV3 } from '../scripts/live-run/v08-score-v3.mjs';
import { heldoutSha } from '../scripts/live-run/v08-score.mjs';
import * as realHarness from '../scripts/lib/chat-quality-harness.mjs';
import { PRODUCT_READ_PIPELINE } from '../src/backend/services/product-terms-read-service.js';
import { TERM_CATALOGUE_VERSION } from '../src/contracts/policy-terms.js';
import { buildPolicyRecord } from '../src/features/policy-record/build-record.js';
import { buildPack } from './fixtures/chat-quality/optima-like-pack.mjs';
import { loadCorpus, loadPoisoned } from './fixtures/product-wordings/index.mjs';

const GAP_REPORT = fileURLToPath(new URL('../scripts/live-run/gap-report.mjs', import.meta.url));
const OFFLINE = fileURLToPath(new URL('../scripts/live-run/v08-offline.mjs', import.meta.url));
const GUARD = fileURLToPath(new URL('./helpers/no-network.cjs', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const scratch = t => {
  const dir = mkdtempSync(join(tmpdir(), 'tpr-shadow-gate-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const writeJson = (path, value) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, JSON.stringify(value)); };

const CATARACT_QUOTE = 'Cataract surgery is a day care procedure and is covered after a specific waiting period of 24 months of continuous cover.';
const SUM_QUOTE = 'Sum insured: Rs. 10,00,000';
const PERIOD_QUOTE = 'Policy period: 01/11/2026 to 31/10/2027';
const PREMIUM_QUOTE = 'Premium: Rs. 24,500';
const UIN = 'TESTHLIP00001V000000';
const MIX = [...Array(8).fill('plain'), ...Array(4).fill('hinglish'), ...Array(3).fill('typo_story'), 'two_in_one', 'two_in_one', 'member', 'decline', 'decline'];

// ---- synthetic sets (same shape as tests/gap-report.test.mjs) ----

function scheduleFile() {
  return {
    uin: UIN, layout: 'A', household: 'h4', insurer: 'Synthetic Insurer', product: 'Synthetic Product', clock: '2027-03-15T09:00:00Z',
    pages: [{ page: 1, blocks: [{ tag: 'p', text: SUM_QUOTE }, { tag: 'p', text: PERIOD_QUOTE }, { tag: 'p', text: PREMIUM_QUOTE }] }],
    facts: [
      { factKey: 'sum_insured', value: { amountMinor: 100_000_000 }, page: 1, quote: SUM_QUOTE },
      { factKey: 'policy_period', value: { startIso: '2026-11-01', endIso: '2027-10-31' }, page: 1, quote: PERIOD_QUOTE },
      { factKey: 'premium_total', value: { amountMinor: 2_450_000 }, page: 1, quote: PREMIUM_QUOTE },
    ],
    members: { members: [{ id: 'm-self', relationship: 'self', display_name: 'Synthetic Owner' }], rowsByHolding: {}, declarations: [] },
  };
}

function heldoutRow(index, hoMix) {
  const decline = hoMix === 'decline';
  return {
    id: `ho1-${UIN}-${String(index + 1).padStart(2, '0')}`, uin: UIN, question: decline ? `Synthetic off-topic question number ${index}?` : `Synthetic question ${index}: is cataract surgery covered as day care?`,
    bucket: decline ? 'scope' : 'waiting', answerable: decline ? 'out_of_scope' : 'wording', variant: 'all',
    expected: decline ? { kind: 'text', value: null, short_answer: 'declined', must_mention: [], must_not_say: [], accept_alternates: [] }
      : index < 10 ? { kind: 'yes_no', value: true, short_answer: 'Yes', must_mention: ['cataract'], must_not_say: [], accept_alternates: [] }
      : { kind: 'duration', value: { months: 24 }, short_answer: '24 months', must_mention: ['cataract'], must_not_say: [], accept_alternates: [], must_not_rules: ['no_number'] },
    evidence: decline ? [] : [{ page: 5, quote: CATARACT_QUOTE, source: 'wording' }],
    decline_ok: decline, traps: [], note: '', ho_mix: hoMix, ho_member: null, wording_sha: 'abcd1234',
  };
}

function makeHeldoutSet(t) {
  const root = scratch(t);
  const dir = join(root, 'heldout-v1');
  const rows = MIX.map((mix, index) => heldoutRow(index, mix));
  writeJson(join(dir, 'sealed', UIN, 'golden.json'), rows);
  const splitMap = Object.fromEntries(rows.map(row => [row.id, 'heldout']));
  writeJson(join(dir, 'sealed', UIN, 'split.json'), { split: splitMap, heldout_sha256: heldoutSha(splitMap) });
  writeJson(join(dir, 'schedules', `${UIN}.A.h4.json`), scheduleFile());
  writeJson(join(dir, 'wording', `${UIN}.pages.json`), buildPack());
  const product = { uin: UIN, seen: false, rows: 20, golden: `sealed/${UIN}/golden.json`, split: `sealed/${UIN}/split.json`, pack: `wording/${UIN}.pages.json`, schedule: `schedules/${UIN}.A.h4.json` };
  writeJson(join(dir, 'heldout.manifest.json'), { schema: 'tpr-set/1', set: 'heldout', products: [product] });
  writeManifest(dir);
  return { rows, manifest: join(dir, 'heldout.manifest.json'), digest: sha256(readFileSync(join(dir, 'MANIFEST.sha256'))) };
}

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
  writeJson(join(dir, 'schedule.json'), scheduleFile());
  writeJson(join(dir, 'dev.manifest.json'), { schema: 'tpr-set/1', set: 'dev', products: [{ uin: UIN, seen: true, golden: 'golden.json', split: 'split.json', pack: 'pack.json', schedule: 'schedule.json' }] });
  return { manifest: join(dir, 'dev.manifest.json') };
}

const runOfflineCli = (args, env = {}) => {
  const clean = { ...process.env, ...env };
  if (!('V08_HELDOUT_OK' in env)) delete clean.V08_HELDOUT_OK;
  return spawnSync(process.execPath, ['--require', GUARD, OFFLINE, ...args], { env: clean, encoding: 'utf8' });
};
const runGapReportCli = args => spawnSync(process.execPath, [GAP_REPORT, ...args], { encoding: 'utf8' });

// ---- W08-W12 items ----

const yesNo = value => ({ kind: 'yes_no', value, short_answer: value ? 'Yes' : 'No', must_mention: [], must_not_say: [], accept_alternates: [] });
const SHADOW_ITEMS = [
  { id: 'i1', uin: UIN, bucket: 'waiting', answerable: 'wording', question: 'Is maternity covered?', expected: yesNo(true), evidence: [] },
  { id: 'i2', uin: UIN, bucket: 'schedule', answerable: 'schedule', question: 'What is my sum insured?', expected: { kind: 'amount', value: { rupees: 1000000 }, short_answer: 'Rs. 10,00,000', must_mention: [], must_not_say: [], accept_alternates: [] }, evidence: [{ page: 1, quote: SUM_QUOTE, source: 'own_schedule' }] },
  { id: 'i3', uin: UIN, bucket: 'exclusion', answerable: 'wording', question: 'Is cosmetic surgery covered?', expected: yesNo(false), evidence: [] },
  { id: 'i4', uin: UIN, bucket: 'exclusion', answerable: 'wording', question: 'Does the policy cover time travel?', expected: yesNo(true), evidence: [] },
];

const SHADOW_KEYS = [
  'shadow_events', 'shadow_form', 'shadow_form_reason', 'shadow_ask', 'shadow_record_code', 'shadow_record_complete', 'shadow_new_verdict', 'shadow_new_reason',
  'shadow_new_complete', 'shadow_mismatch', 'shadow_key', 'shadow_vs_key', 'shadow_complete', 'shadow_term_hit', 'shadow_terms', 'shadow_terms_outcome',
];

// One off/on pair per model mode, computed once: the shadow runs are the slow part of this file.
const pairs = {};
async function pairFor(model) {
  if (!pairs[model]) {
    const off = await runProduct({ items: SHADOW_ITEMS, pack: buildPack(), model, uin: UIN, seen: true });
    const on = await runProduct({ items: SHADOW_ITEMS, pack: buildPack(), model, uin: UIN, seen: true, shadow: true });
    pairs[model] = { off, on };
  }
  return pairs[model];
}

// ---- W04 helper: one chunk per corpus page ----

const chunksOfPages = pages => pages.map((page, index) => ({ id: `d:p${page.page_number}:c${index}`, documentId: 'd', pageNumber: page.page_number, text: page.text }));

// ---- W13 / W15-W17 inputs ----

const baseEvent = { shadow_events: 1, shadow_form: 'complete', shadow_form_reason: null, shadow_record_code: null, shadow_record_complete: true, shadow_new_complete: false, shadow_term_hit: false };
const noEvent = { shadow_events: 0, shadow_form: null, shadow_form_reason: null, shadow_record_code: null, shadow_record_complete: null, shadow_new_verdict: null, shadow_new_complete: null, shadow_mismatch: null };
const W13_ROWS = [
  { ...baseEvent, answerable: 'wording', uin: 'A', seen: true, shadow_new_verdict: 'no', shadow_new_complete: true, shadow_mismatch: 'new_only', shadow_vs_key: 'opposite', shadow_complete: true, shadow_term_hit: true, shadow_terms: 3, shadow_terms_outcome: 'read' },
  { ...baseEvent, answerable: 'wording', uin: 'A', seen: true, shadow_form: 'incomplete', shadow_form_reason: 'unaccounted_word', shadow_new_verdict: 'depends', shadow_mismatch: 'not_compared', shadow_vs_key: 'key_only', shadow_complete: false, shadow_terms: 3, shadow_terms_outcome: 'read' },
  { ...noEvent, answerable: 'schedule', uin: 'B', seen: false, shadow_vs_key: 'not_compared', shadow_complete: false, shadow_term_hit: false, shadow_terms: 0, shadow_terms_outcome: 'empty' },
  { ...baseEvent, answerable: 'out_of_scope', uin: 'declines', seen: null, shadow_record_code: 'timeout', shadow_record_complete: null, shadow_new_verdict: null, shadow_new_complete: null, shadow_mismatch: 'not_compared', shadow_vs_key: 'not_compared', shadow_complete: false, shadow_terms: 0, shadow_terms_outcome: 'empty' },
];
const W13_EXPECTED = {
  n: 4, events: 3, missing_events: 1, extra_events: 0, form: { complete: 2, incomplete: 1, error: 0, none: 1 }, form_reason: { unaccounted_word: 1 },
  record_code: { ok: 2, form_error: 0, no_read_grant: 0, no_holdings: 0, no_inputs: 0, inputs_failed: 0, timeout: 1, error: 0, other: 0 },
  new_verdict: { yes: 0, no: 1, depends: 1, other: 0, none: 2 }, decided: 1, vs_key: { same: 0, opposite: 1, new_only: 0, key_only: 1, not_compared: 2 },
  vs_served: { same: 0, opposite: 0, new_only: 1, old_only: 0, both_open: 0, not_compared: 3 },
  answerable_n: 3, answerable_complete: 1, answerable_form_complete: 1, answerable_new_complete: 1, answerable_term_hit: 1,
  by_product: [
    { uin: 'A', seen: true, terms: 3, terms_outcome: 'read', answerable_n: 2, answerable_complete: 1, decided: 1, opposite: 1 },
    { uin: 'B', seen: false, terms: 0, terms_outcome: 'empty', answerable_n: 1, answerable_complete: 0, decided: 0, opposite: 0 },
    { uin: 'declines', seen: null, terms: 0, terms_outcome: 'empty', answerable_n: 0, answerable_complete: 0, decided: 0, opposite: 0 },
  ],
};

const s0Fields = { tree_sha: 'abcdef0123', profile: 'none', digest: '0123456789', n: 10, strict_v3: 5, wrong_verdict_v3: 0, errors: 0, answerable_n: 8, code_decided: 2, model_calls_answer: 0, model_calls_router: 0, decline_answered: 0, by_product: [] };
const devShadow = () => ({ decided: 1, vs_key: { opposite: 0 }, answerable_n: 8, answerable_complete: 3, answerable_form_complete: 4, answerable_new_complete: 2, answerable_term_hit: 1, old_path_identical: true, missing_events: 0, extra_events: 0 });
const hoShadow = () => ({ decided: 0, vs_key: { opposite: 0 }, answerable_n: 8, answerable_complete: 4, answerable_form_complete: 5, answerable_new_complete: 3, answerable_term_hit: 2, old_path_identical: true, missing_events: 0, extra_events: 0 });
const devSummary = () => ({ ...s0Fields, shadow: devShadow() });
const hoSummary = () => ({
  ...s0Fields, strict_v3: 4, code_decided: 1,
  by_product: [{ uin: 'A', seen: true, n: 5, strict_v3: 2, wrong_verdict_v3: 0 }, { uin: 'B', seen: false, n: 5, strict_v3: 2, wrong_verdict_v3: 0 }],
  shadow: hoShadow(),
});

// ---- rows ----

test('W01: shadowVsKey maps every key and shadow verdict pair', () => {
  const pairsUnderTest = [['yes', 'yes'], ['no', 'no'], ['yes', 'no'], ['no', 'yes'], ['yes', 'depends'], ['no', 'depends'], ['depends', 'yes'], ['depends', 'no'], ['depends', 'depends'],
    [null, 'yes'], ['yes', null], ['yes', 'unknown'], ['yes', 'stated'], ['yes', 'invalid']];
  assert.deepEqual(pairsUnderTest.map(([gold, verdict]) => shadowVsKey(gold, verdict)), [
    'same', 'same', 'opposite', 'opposite', 'key_only', 'key_only', 'new_only', 'new_only', 'same',
    'not_compared', 'not_compared', 'not_compared', 'not_compared', 'not_compared',
  ]);
});

test('W02: goldenVerdict reads yes_no keys only', () => {
  assert.equal(goldenVerdict({ expected: { kind: 'yes_no', value: true } }), 'yes');
  assert.equal(goldenVerdict({ expected: { kind: 'yes_no', value: false } }), 'no');
  assert.equal(goldenVerdict({ expected: { kind: 'yes_no', value: 'depends' } }), 'depends');
  assert.equal(goldenVerdict({ expected: { kind: 'duration', value: { months: 24 } } }), null);
  assert.equal(goldenVerdict({}), null);
});

test('W03: shadowMemoryRows mirrors the harness fact rows, key order included', () => {
  const rows = shadowMemoryRows(V08_SCHEDULE_FACTS);
  assert.deepEqual(rows, [
    { id: 'fact-0', factKey: 'sum_insured', tier: 'own_pdf', scopeKey: '', status: 'extracted_unverified', value: { amountMinor: 100000000 }, alternatives: [], captureMethod: 'document', resolvesFactIds: [] },
    { id: 'fact-1', factKey: 'policy_period', tier: 'own_pdf', scopeKey: '', status: 'extracted_unverified', value: { startIso: '2026-11-01', endIso: '2027-10-31' }, alternatives: [], captureMethod: 'document', resolvesFactIds: [] },
    { id: 'fact-2', factKey: 'premium_total', tier: 'own_pdf', scopeKey: '', status: 'extracted_unverified', value: { amountMinor: 2450000 }, alternatives: [], captureMethod: 'document', resolvesFactIds: [] },
  ]);
  for (const row of rows) assert.deepEqual(Object.keys(row), ['id', 'factKey', 'tier', 'scopeKey', 'status', 'value', 'alternatives', 'captureMethod', 'resolvesFactIds']);
});

test('W04: shadowTermsFromPack reads a corpus wording through the real pipeline and repository', async () => {
  const [product] = loadCorpus({ split: 'dev' });
  const pages = product.pack.documents[0].pages;
  const pack = { version: { versionId: 'syn-v1' }, chunks: chunksOfPages(pages) };
  // The same steps by hand, to get the number of agreed groups the adapter must reproduce.
  const sourcePages = pages.map(page => ({ pageNumber: page.page_number, text: page.text, pageSha256: sha256(page.text) })).sort((a, b) => a.pageNumber - b.pageNumber);
  const documentSha256 = sha256(sourcePages.map(page => page.pageSha256).join('\n'));
  const document = { sha256: documentSha256, sourcePages };
  const rule = PRODUCT_READ_PIPELINE.rule({ pack: { facts: [], documents: [document] }, documentSha256 });
  const rows = rule.candidates.map(candidate => PRODUCT_READ_PIPELINE.check(candidate, { document, fssVersionId: 'syn-v1' }).row).filter(Boolean);
  const groupCount = PRODUCT_READ_PIPELINE.agree(rows, { fssVersionId: 'syn-v1', documentSha256 }).groups.length;
  assert.ok(groupCount >= 1);

  const result = await shadowTermsFromPack(pack);
  assert.equal(result.outcome, 'read');
  assert.equal(result.terms, groupCount);
  const { productTerms } = result;
  assert.equal(productTerms.fssVersionId, 'syn-v1');
  assert.equal(productTerms.catalogueVersion, TERM_CATALOGUE_VERSION);
  assert.equal(productTerms.truncated, false);
  for (const term of productTerms.terms) {
    assert.equal(term.source, 'read');
    assert.equal(term.plainAnswer, false);
    assert.equal(term.reviewed, null);
    assert.ok(['extracted_unverified', 'conflicting', 'unknown'].includes(term.trust), term.trust);
  }
  const keys = productTerms.terms.map(term => term.termKey);
  assert.deepEqual(result.termKeys, [...new Set(keys)].sort());
  assert.deepEqual(result.termKeys, keys);
  const record = buildPolicyRecord({ holding: { id: 'h' }, productTerms });
  assert.equal(record.product.terms.length, groupCount);
});

test('W05: a wording with no readable term is empty, not an error', async () => {
  const result = await shadowTermsFromPack(buildPack());
  assert.equal(result.outcome, 'empty');
  assert.equal(result.terms, 0);
  assert.deepEqual(result.termKeys, []);
  assert.ok(result.productTerms);
  assert.deepEqual(result.productTerms.terms, []);
  assert.equal(result.productTerms.truncated, false);
});

test('W06: a page with steering text quarantines the whole wording', async () => {
  const pages = loadPoisoned().flatMap(variant => variant.raw.documents.flatMap(document => document.pages));
  const poisoned = pages.find(page => PRODUCT_READ_PIPELINE.strip(page.text).stripped > 0);
  assert.ok(poisoned, 'fixture holds a page the stripper flags');
  const pack = buildPack();
  pack.chunks = pack.chunks.map((chunk, index) => (index === 0 ? { ...chunk, text: poisoned.text } : chunk));
  assert.deepEqual(await shadowTermsFromPack(pack), { productTerms: null, outcome: 'quarantined', terms: 0, termKeys: [] });
});

test('W07: a repository failure is an error outcome, never a throw or a print', async t => {
  const printed = [];
  for (const name of ['log', 'error', 'warn']) t.mock.method(console, name, (...args) => { printed.push(args); });
  const pack = buildPack('x'.repeat(101));
  assert.deepEqual(await shadowTermsFromPack(pack), { productTerms: null, outcome: 'error', terms: 0, termKeys: [] });
  assert.deepEqual(printed, []);
});

test('W08: the shadow never changes a served answer, with the model off or on', async () => {
  for (const model of ['off', 'unknown']) {
    const { off, on } = await pairFor(model);
    assert.equal(on.length, off.length);
    off.forEach((offRow, index) => {
      const kept = Object.fromEntries(Object.keys(offRow).map(key => [key, on[index][key]]));
      assert.deepEqual(kept, offRow, `${model} row ${index}`);
      assert.equal(on[index].answer_calls, offRow.answer_calls);
      assert.equal(on[index].router_calls, offRow.router_calls);
    });
    assert.deepEqual(summarizeV3(on), summarizeV3(off));
  }
});

test('W09: a covered-ask row carries one complete shadow event', async () => {
  const { on } = await pairFor('off');
  const row = on[0];
  assert.deepEqual(Object.fromEntries(SHADOW_KEYS.filter(key => !['shadow_form_reason', 'shadow_record_code'].includes(key)).map(key => [key, row[key]])), {
    shadow_events: 1, shadow_form: 'complete', shadow_ask: 'is_covered', shadow_record_complete: true, shadow_new_verdict: 'depends', shadow_new_reason: 'wait_not_read',
    shadow_new_complete: true, shadow_mismatch: 'both_open', shadow_key: 'yes', shadow_vs_key: 'key_only', shadow_complete: true, shadow_term_hit: false, shadow_terms: 0, shadow_terms_outcome: 'empty',
  });
  assert.equal(row.shadow_record_code, null);
});

test('W10: a schedule-fact row is form-complete but the engine does not handle the ask', async () => {
  const { on } = await pairFor('off');
  const row = on[1];
  assert.equal(row.shadow_form, 'complete');
  assert.equal(row.shadow_ask, 'schedule_fact');
  assert.equal(row.shadow_new_verdict, 'depends');
  assert.equal(row.shadow_new_reason, 'ask_not_handled');
  assert.equal(row.shadow_new_complete, false);
  assert.equal(row.shadow_key, null);
  assert.equal(row.shadow_vs_key, 'not_compared');
  assert.equal(row.shadow_complete, true);
  assert.equal(row.shadow_mismatch, 'not_compared');
});

test('W11: a shadow row is the off row plus exactly the 16 shadow keys, all counts-safe', async () => {
  const { off, on } = await pairFor('off');
  on.forEach((row, index) => {
    assert.deepEqual(Object.keys(row), [...Object.keys(off[index]), ...SHADOW_KEYS]);
    for (const key of SHADOW_KEYS) if (typeof row[key] === 'string') assert.match(row[key], /^[A-Za-z0-9_.:/-]{1,64}$/, key);
  });
});

test('W12: a missing shadow event is counted as missing, never guessed', async () => {
  const harness = { stubAgent: realHarness.stubAgent, createOfflineChat: options => realHarness.createOfflineChat({ ...options, onEvent: null }) };
  const [row] = await runProduct({ items: [SHADOW_ITEMS[0]], pack: buildPack(), model: 'off', uin: UIN, seen: true, shadow: true, harness });
  assert.equal(row.shadow_events, 0);
  for (const key of ['shadow_form', 'shadow_form_reason', 'shadow_ask', 'shadow_record_code', 'shadow_record_complete', 'shadow_new_verdict', 'shadow_new_reason', 'shadow_new_complete', 'shadow_mismatch']) assert.equal(row[key], null, key);
  assert.equal(row.shadow_vs_key, 'not_compared');
  assert.equal(row.shadow_complete, false);
  assert.equal(row.shadow_term_hit, false);
  const summary = summarizeShadow([row]);
  assert.equal(summary.missing_events, 1);
  assert.equal(summary.form.none, 1);
});

test('W13: summarizeShadow counts the four pinned rows', () => {
  const summary = summarizeShadow(W13_ROWS);
  assert.deepEqual(summary, W13_EXPECTED);
  assert.deepEqual(Object.keys(summary), Object.keys(W13_EXPECTED));
  assert.deepEqual(Object.keys(summary.record_code), Object.keys(W13_EXPECTED.record_code));
  assert.deepEqual(Object.keys(summary.vs_served), Object.keys(W13_EXPECTED.vs_served));
});

test('W14: without a shadow block the headline is the S0 line, unchanged', () => {
  const summary = ({ n = 1000, strict = 700, wrong = 0, errors = 0, extra = {} } = {}) => ({
    n, strict_v3: strict, wrong_verdict_v3: wrong, overclaim_v3: 0, decline_n: 10, decline_answered: 0, answerable_n: 900, code_decided: 300,
    model_calls_answer: 0, model_calls_router: 0, errors, recording_miss: 0, recording_stale: 0, by_product: [], by_reason: {}, ...extra,
  });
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

test('W15: the headline appends the shadow tail with percentages and the s3 verdict', () => {
  assert.equal(
    headline(devSummary(), hoSummary()),
    'TPR tree=abcdef01 profile=none digest=01234567 heldout_strict=40.0%(10) wrong_verdicts=0 dev_strict=50.0%(10) gap=10.0 code_decided=12.5% model_calls_per_q=0.00 unseen_strict=40.0% seen_strict=40.0% errors=0 '
    + 'shadow=on decided=1 opposite=0/1 ho_complete=50.0%(4/8) ho_form_complete=62.5% ho_new_complete=37.5% ho_term_hit=25.0% dev_complete=37.5%(3/8) old_path_identical=yes shadow_missing=0 s3=PASS',
  );
});

test('W16: s3Gate fires one code per broken condition, in a fixed order', () => {
  const gate = change => { const dev = devSummary(); const ho = hoSummary(); change(dev, ho); return s3Gate(dev, ho); };
  assert.deepEqual(gate(() => {}), []);
  assert.deepEqual(gate((dev, ho) => { ho.shadow.answerable_complete = 3; }), ['complete_lt50']);
  assert.deepEqual(gate((dev, ho) => { ho.shadow.answerable_n = 0; ho.shadow.answerable_complete = 0; }), ['complete_lt50']);
  assert.deepEqual(gate(dev => { dev.shadow.vs_key.opposite = 1; }), ['shadow_opposite']);
  assert.deepEqual(gate(dev => { dev.shadow.old_path_identical = false; }), ['old_path_changed']);
  assert.deepEqual(gate((dev, ho) => { ho.shadow.extra_events = 1; }), ['shadow_missing']);
  assert.deepEqual(gate(dev => { dev.errors = 1; }), ['errors']);
  assert.deepEqual(gate((dev, ho) => {
    dev.errors = 1; dev.shadow.old_path_identical = false; ho.shadow.extra_events = 1; dev.shadow.vs_key.opposite = 1; ho.shadow.answerable_complete = 3;
  }), ['errors', 'old_path_changed', 'shadow_missing', 'shadow_opposite', 'complete_lt50']);
});

test('W17: gap-report refuses a shadow block on one set and prints the s3 line for both', t => {
  const dir = scratch(t);
  const files = { dev: join(dir, 'dev.json'), ho: join(dir, 'ho.json'), hoPlain: join(dir, 'ho-plain.json'), hoLow: join(dir, 'ho-low.json') };
  writeJson(files.dev, devSummary());
  writeJson(files.ho, hoSummary());
  const { shadow: _shadow, ...plain } = hoSummary();
  writeJson(files.hoPlain, plain);
  const low = hoSummary();
  low.shadow.answerable_complete = 3;
  writeJson(files.hoLow, low);

  const oneSided = runGapReportCli(['--dev', files.dev, '--heldout', files.hoPlain]);
  assert.equal(oneSided.status, 2);
  assert.equal(oneSided.stderr.trim(), 'refused: shadow block on one set only');

  const pass = runGapReportCli(['--dev', files.dev, '--heldout', files.ho]);
  assert.equal(pass.status, 0, pass.stderr);
  assert.equal(pass.stdout.trim().split('\n')[1], 's3: PASS');

  const fail = runGapReportCli(['--dev', files.dev, '--heldout', files.hoLow]);
  assert.equal(fail.status, 1);
  const lines = fail.stdout.trim().split('\n');
  assert.ok(lines[0].endsWith('s3=FAIL:complete_lt50'), lines[0]);
  assert.equal(lines[1], 's3: FAIL complete_lt50');
});

test('W18: --shadow with --tree is refused before any file is read', t => {
  const { manifest } = makeDevSet(t);
  const out = join(scratch(t), 'summary.json');
  const run = runOfflineCli(['--set', manifest, '--shadow', '--tree', REPO_ROOT, '--summary-out', out]);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /refused: --shadow runs on this tree only/);
  assert.equal(existsSync(out), false);
});

test('W19: a shadow run on a held-out set prints two counts-only lines and no row text', t => {
  const { rows, manifest, digest } = makeHeldoutSet(t);
  const out = join(scratch(t), 'summary.json');
  const run = runOfflineCli(['--set', manifest, '--shadow', '--summary-out', out, '--expect-digest', digest], { V08_HELDOUT_OK: '1' });
  assert.equal(run.status, 0, run.stderr);
  const lines = run.stdout.trim().split('\n');
  assert.equal(lines.length, 2);
  assert.ok(lines[0].startsWith('tpr-w0 set=heldout '), lines[0]);
  assert.ok(lines[1].startsWith('tpr-w7b set=heldout '), lines[1]);
  const text = readFileSync(out, 'utf8');
  const parsed = JSON.parse(text);
  assert.equal(parsed.shadow.schema, 'tpr-w7b-shadow/1');
  const keys = [];
  const scan = value => { if (value && typeof value === 'object') for (const [key, inner] of Object.entries(value)) { keys.push(key); scan(inner); } };
  scan(parsed);
  for (const forbidden of ['id', 'question', 'reply']) assert.ok(!keys.includes(forbidden), `key ${forbidden}`);
  for (const row of rows) {
    for (const output of [text, run.stdout, run.stderr]) { assert.ok(!output.includes(row.id)); assert.ok(!output.includes(row.question)); }
  }
});

test('W20: a shadow run leaves every no-shadow summary field and the first stdout line as they were', t => {
  const { manifest } = makeDevSet(t);
  const outDir = scratch(t);
  const plainOut = join(outDir, 'plain.json');
  const shadowOut = join(outDir, 'shadow.json');
  const plain = runOfflineCli(['--set', manifest, '--summary-out', plainOut]);
  const shadowRun = runOfflineCli(['--set', manifest, '--shadow', '--summary-out', shadowOut]);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(shadowRun.status, 0, shadowRun.stderr);
  const plainSummary = JSON.parse(readFileSync(plainOut, 'utf8'));
  const shadowSummary = JSON.parse(readFileSync(shadowOut, 'utf8'));
  assert.equal(Object.hasOwn(plainSummary, 'shadow'), false);
  const { shadow, ...rest } = shadowSummary;
  assert.deepEqual(rest, plainSummary);
  assert.equal(shadow.old_path_identical, true);
  assert.equal(shadow.old_path_diff_rows, 0);
  assert.equal(shadowRun.stdout.split('\n')[0], plain.stdout.split('\n')[0]);
});
