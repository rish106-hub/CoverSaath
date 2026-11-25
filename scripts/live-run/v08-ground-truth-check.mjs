#!/usr/bin/env node
// Validator for v08-ground-truth.json.
// Page text comes from the FSS pdfplumber text layer (schema fss.text_layer.v1). pdftotext is not installed here.
// Usage: node scripts/live-run/v08-ground-truth-check.mjs [--write]   (--write stores the computed verified flags)
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const LAYER_PATH = process.env.V08_LAYER;
if (!LAYER_PATH) {
  console.error('Set V08_LAYER to the FSS text layer (e.g. <evaldata>/v08/fss-pack/layer-v1.clean.json).');
  process.exit(2);
}
const GT_PATH = process.env.V08_GT || join(HERE, 'v08-ground-truth.json');

const BUCKETS = ['waiting_periods', 'room_rent', 'procedure_planning', 'sum_insured_bonus', 'copay_deductible', 'exclusions', 'claims',
  'renewal_portability', 'cancellation_freelook', 'definitions', 'schedule_dependent', 'unanswerable', 'out_of_scope', 'paraphrase'];
const ANSWERABLE = ['wording', 'schedule', 'unanswerable', 'out_of_scope'];
const TOPICS = ['cataract', 'knee_replacement', 'hernia', 'bariatric', 'maternity', 'mental_illness', 'modern_treatments', 'day_care', 'ayush',
  'domiciliary', 'organ_donor', 'pre_post_hosp', 'ambulance', 'restore', 'plus_secure', 'cumulative_bonus'];

export function norm(s) {
  return String(s).toLowerCase()
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„]/g, '"')
    .replace(/[‐-―−]/g, '-')
    .replace(/\s+/g, ' ').trim();
}

const layer = JSON.parse(readFileSync(LAYER_PATH, 'utf8'));
const pages = new Map(layer.pages.map((p) => [p.page_number, norm(p.text)]));
const allText = [...pages.values()].join(' ');
const items = JSON.parse(readFileSync(GT_PATH, 'utf8'));

const failures = [];
const fail = (m) => failures.push(m);
const count = (arr, f) => arr.reduce((m, x) => { const k = f(x); m[k] = (m[k] || 0) + 1; return m; }, {});

// ---- per item ----
const seen = new Set();
const ids = new Set(items.map((i) => i.id));
for (const it of items) {
  if (seen.has(it.id)) fail(`duplicate id ${it.id}`);
  seen.add(it.id);
  if (!BUCKETS.includes(it.bucket)) fail(`unknown bucket ${it.bucket} (${it.id})`);
  if (!ANSWERABLE.includes(it.answerable)) fail(`unknown answerable ${it.answerable} (${it.id})`);
  const ev = it.evidence || [];
  if (it.answerable === 'wording' && ev.length === 0) fail(`wording item without evidence ${it.id}`);
  const v = it.expected?.value;
  const numeric = typeof v === 'number' || ['duration', 'amount', 'percent'].includes(it.expected?.kind);
  if ((it.answerable === 'unanswerable' || it.answerable === 'schedule' || it.bucket === 'unanswerable' || it.bucket === 'schedule_dependent') && numeric) {
    fail(`unanswerable/schedule item with numeric expected.value ${it.id}`);
  }
  if (it.bucket === 'paraphrase' && !(it.paraphrase_of && ids.has(it.paraphrase_of))) fail(`paraphrase without valid paraphrase_of ${it.id}`);
  if (it.answerable === 'wording' && (v === undefined || v === null || v === '')) fail(`wording item without expected.value ${it.id}`);
  let ok = true;
  for (const e of ev) {
    const p = pages.get(e.page);
    if (p === undefined || !e.quote || !p.includes(norm(e.quote))) ok = false;
  }
  for (const t of it.absence_check || []) if (allText.includes(norm(t))) ok = false;
  it.verified = ok;
}

// ---- counts ----
const byBucket = count(items, (i) => i.bucket);
const byAnswerable = count(items, (i) => i.answerable);
const byVerified = count(items, (i) => String(i.verified));
const nonPara = items.filter((i) => i.bucket !== 'paraphrase');

// ---- quotas ----
const q = (name, actual, min) => { if (actual < min) fail(`quota miss ${name}: ${actual} < ${min}`); };
q('total', items.length, 210);
q('waiting_periods', byBucket.waiting_periods || 0, 20);
q('waiting_periods whole-section questions', items.filter((i) => i.bucket === 'waiting_periods' && /waiting periods?\s+section|section c\.1/i.test(i.question)).length, 3);
q('room_rent', byBucket.room_rent || 0, 15);
q('procedure_planning', byBucket.procedure_planning || 0, 40);
const topicCounts = count(items.filter((i) => i.bucket === 'procedure_planning' && i.topic), (i) => i.topic);
for (const t of TOPICS) q(`procedure_planning topic ${t}`, topicCounts[t] || 0, 2);
q('schedule_dependent (bucket)', byBucket.schedule_dependent || 0, 12);
q('schedule_dependent (answerable)', byAnswerable.schedule || 0, 12);
q('unanswerable (bucket)', byBucket.unanswerable || 0, 20);
q('unanswerable (answerable)', byAnswerable.unanswerable || 0, 20);
q('out_of_scope (bucket)', byBucket.out_of_scope || 0, 6);
q('out_of_scope (answerable)', byAnswerable.out_of_scope || 0, 6);
q('paraphrase', byBucket.paraphrase || 0, 30);
q('reused existing ids (q###, wording)', items.filter((i) => /^q\d{3}$/.test(i.id) && i.answerable === 'wording').length, 100);

const wording = items.filter((i) => i.answerable === 'wording');
const wordingVerified = wording.filter((i) => i.verified).length;
const pct = wording.length ? (100 * wordingVerified / wording.length) : 0;
if (pct < 95) fail(`verified wording items ${pct.toFixed(1)}% < 95%`);
for (const i of items) if (i.expected?.value !== undefined && i.expected?.value !== null && i.answerable === 'wording' && !(i.evidence || []).length) fail(`value without quote ${i.id}`);

const crosscheck = count(items, (i) => i.fss_crosscheck);
console.log('total items:', items.length, '(non-paraphrase:', nonPara.length + ')');
console.log('by bucket:', JSON.stringify(byBucket));
console.log('by answerable:', JSON.stringify(byAnswerable));
console.log('by verified:', JSON.stringify(byVerified));
console.log('by fss_crosscheck:', JSON.stringify(crosscheck));
console.log('procedure_planning topics:', JSON.stringify(topicCounts));
console.log(`verified wording items: ${wordingVerified}/${wording.length} (${pct.toFixed(1)}%)`);
const unver = items.filter((i) => !i.verified).map((i) => i.id);
console.log('unverified ids:', unver.length ? unver.join(', ') : '(none)');
if (process.argv.includes('--write')) { writeFileSync(GT_PATH, JSON.stringify(items, null, 1) + '\n'); console.log('wrote verified flags to', GT_PATH); }
if (failures.length) { console.log('FAIL'); for (const f of failures) console.log(' -', f); process.exit(1); }
console.log('PASS');
