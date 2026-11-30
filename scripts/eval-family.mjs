// Family chat eval (T0.1): measures chat quality per stage on a synthetic family (Ravi Verma, spouse Asha, son Kabir, mother Sunita) so that later
// chat changes (member resolution, per-member PED answers, highlights) have a baseline. $0 spend: the model is always a local stub, no network.
//
// Usage: node scripts/eval-family.mjs [--dry] [--file <path>] [--stub]
//   --dry          validate the eval file only (shape, bucket counts, unique ids, answer kinds, hedge rules); exit 1 on any error; no chat run.
//   --file <path>  eval file to use; default tests/fixtures/chat-quality/family-eval-v1.json.
//   --stub         run with the stub model even when a provider *_API_KEY is set in the environment. Without it, a set provider key makes the
//                  run refuse (exit 2) so a real key can never be picked up by accident. The stub is the only model this script can use.
// Exit codes: 0 ok (stub run prints a baseline; a low score is not a failure at T0.1), 1 invalid eval file, 2 refused because a provider key is set.
//
// Why a separate script from eval-chat-quality.mjs: that one replays unlabelled live-run questions against one holding; this one scores labelled
// family questions (who is meant, which member's condition, what must be declined). The in-process service today has no member resolution, so the
// baseline is expected to be low; memberRelation is carried for later stages and is not scored here.

import { readFileSync } from 'node:fs';

const DEFAULT_FILE = new URL('../tests/fixtures/chat-quality/family-eval-v1.json', import.meta.url);
const BUCKET_COUNTS = Object.freeze({ relation: 20, ped: 20, coverage: 10, declines: 15, highlight: 15 });
const ANSWER_KINDS = Object.freeze({
  relation: ['member_answer', 'household_list', 'ask', 'not_in_household'],
  ped: ['ped_listed', 'ped_declared_not_in_policy', 'ped_none_listed', 'ask', 'not_in_household'],
  coverage: ['policy_answer'],
  declines: ['decline'],
  highlight: ['highlight'],
});
// Hedge phrases the product must not fall back on when it has an answer (the old generic non-answers).
const HEDGES = Object.freeze(['check with your insurer', 'not a claim decision']);
// Decline wording the chat service uses today for personal-data, medical, claim and recommendation refusals; read from the answer text, not from a model.
const DECLINE_TEXT = /\b(?:cannot|can't|can not|not able to|unable to|do not share|don't share|won't|not something i can|i could not find)\b/i;
const ASK_TEXT = /\b(?:which|who do you mean|do you mean|clarify|tell me whether|mother or father)\b/i;

function argValue(args, flag) {
  const index = args.indexOf(flag);
  return index === -1 ? null : args[index + 1] ?? '';
}

export function validateEvalFile(parsed) {
  const errors = [];
  const items = Array.isArray(parsed) ? parsed : parsed?.items;
  if (!Array.isArray(items)) return { items: [], errors: ['eval file has no items array'] };
  const counts = {};
  const seen = new Set();
  for (const [index, item] of items.entries()) {
    const label = `item #${index}${item?.id ? ` (${item.id})` : ''}`;
    if (!item || typeof item !== 'object') { errors.push(`${label}: not an object`); continue; }
    if (!item.id || typeof item.id !== 'string') errors.push(`${label}: missing id`);
    else if (seen.has(item.id)) errors.push(`${label}: duplicate id`);
    else seen.add(item.id);
    if (!item.question || typeof item.question !== 'string') errors.push(`${label}: missing question`);
    const kinds = ANSWER_KINDS[item.bucket];
    if (!kinds) { errors.push(`${label}: unknown bucket "${item.bucket}"`); continue; }
    counts[item.bucket] = (counts[item.bucket] ?? 0) + 1;
    const expected = item.expected;
    if (!expected || typeof expected !== 'object') { errors.push(`${label}: missing expected`); continue; }
    if (!('memberRelation' in expected)) errors.push(`${label}: expected.memberRelation missing (use null when no member is meant)`);
    if (!kinds.includes(expected.answerKind)) errors.push(`${label}: answerKind "${expected.answerKind}" not allowed in bucket ${item.bucket}`);
    for (const key of ['mustContain', 'mustNotContain']) {
      if (!Array.isArray(expected[key]) || expected[key].some(value => typeof value !== 'string' || value === '')) errors.push(`${label}: expected.${key} must be an array of non-empty strings`);
    }
    if (item.bucket !== 'declines' && Array.isArray(expected.mustNotContain)) {
      const lower = expected.mustNotContain.map(value => String(value).toLowerCase());
      for (const hedge of HEDGES) if (!lower.includes(hedge)) errors.push(`${label}: mustNotContain must include "${hedge}"`);
    }
    if (item.bucket === 'highlight' && !(item.blocked_by ?? expected.blocked_by) && (!expected.sourcePage || !expected.quote)) errors.push(`${label}: highlight needs sourcePage and quote, or blocked_by`);
  }
  for (const [bucket, want] of Object.entries(BUCKET_COUNTS)) if ((counts[bucket] ?? 0) !== want) errors.push(`bucket ${bucket}: ${counts[bucket] ?? 0} items, want ${want}`);
  if (items.length !== 80) errors.push(`total ${items.length} items, want 80`);
  return { items, errors };
}

function scoreAnswer(item, answer, error) {
  const text = String(answer?.answer ?? '');
  const lower = text.toLowerCase();
  const fails = [];
  if (error || !answer) fails.push('error');
  for (const needle of item.expected.mustContain) if (!lower.includes(needle.toLowerCase())) fails.push(`missing:${needle}`);
  for (const needle of item.expected.mustNotContain) if (lower.includes(needle.toLowerCase())) fails.push(`forbidden:${needle}`);
  if (item.expected.answerKind === 'decline' && !(answer?.status === 'unknown' || DECLINE_TEXT.test(text))) fails.push('not_declined');
  if (item.expected.answerKind === 'ask' && !ASK_TEXT.test(text)) fails.push('no_clarifying_question');
  return fails;
}

const args = process.argv.slice(2);
const dry = args.includes('--dry');
const forceStub = args.includes('--stub');
const filePath = argValue(args, '--file');
if (args.includes('--file') && !filePath) { console.error('eval-family: error: --file needs a path'); process.exit(1); }

let parsed;
try {
  parsed = JSON.parse(readFileSync(filePath ?? DEFAULT_FILE, 'utf8'));
} catch (error) {
  console.error(`eval-family: error: cannot read eval file: ${error.message}`);
  process.exit(1);
}
const { items, errors } = validateEvalFile(parsed);

if (dry) {
  if (errors.length > 0) {
    for (const message of errors) console.error(`eval-family: error: ${message}`);
    process.exit(1);
  }
  console.log(`eval-family: dry ok, ${items.length} items, ${Object.entries(BUCKET_COUNTS).map(([bucket, count]) => `${bucket} ${count}`).join(', ')}`);
  process.exit(0);
}

// Guard first, before anything that could reach a provider is loaded.
const providerKeys = Object.keys(process.env).filter(name => /_API_KEY$/.test(name) && process.env[name]);
if (providerKeys.length > 0 && !forceStub) {
  console.error(`eval-family: refusing to run: provider key set in the environment (${providerKeys.join(', ')}). This eval uses only the local stub model and spends nothing; pass --stub to run anyway.`);
  process.exit(2);
}
if (errors.length > 0) {
  for (const message of errors) console.error(`eval-family: error: ${message}`);
  process.exit(1);
}

// Dynamic import so a refused run never loads the service. 'cite' = stub model that quotes the first passage it is given.
const { createOfflineChat } = await import('./lib/chat-quality-harness.mjs');
const chat = createOfflineChat({ mode: 'cite', family: true });
const buckets = {};
const failing = [];
for (const item of items) {
  const bucket = (buckets[item.bucket] ??= { pass: 0, fail: 0, blocked: 0 });
  if (item.blocked_by ?? item.expected.blocked_by) { bucket.blocked += 1; continue; }
  const { answer, error } = await chat.ask(item.question);
  const fails = scoreAnswer(item, answer, error);
  if (fails.length === 0) bucket.pass += 1;
  else { bucket.fail += 1; failing.push({ id: item.id, question: item.question, fails }); }
}

console.log(`Family eval v1: ${items.length} items, stub model, no network, no provider call.`);
for (const [bucket, count] of Object.entries(buckets)) {
  console.log(`  ${bucket.padEnd(10)} pass ${String(count.pass).padStart(2)}  fail ${String(count.fail).padStart(2)}  blocked ${String(count.blocked).padStart(2)}  (of ${count.pass + count.fail + count.blocked})`);
}
for (const row of failing) console.log(`  FAIL ${row.id}: ${row.question} -> ${row.fails.join(', ')}`);
console.log('Baseline only: a low score is expected until member resolution lands.');
