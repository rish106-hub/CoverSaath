// Chat path replay (S0, measurement only). Replays the questions of tests/fixtures/chat-quality/verdict-corpus-v1.json through the REAL chat v1 service over the
// in-memory ports of scripts/lib/chat-quality-harness.mjs and prints, per question, which path answered it: a fixed decline, the member table, memory, code
// facts, the model, the fixed not-found text, or a guard drop. It exists so the later verdict and case-question stages are proven base vs branch on the same
// questions: run it on the base tree and on the branch and diff the two outputs.
// Offline: no network, no database, no provider key (the model is a local stub).
// Usage: `node scripts/eval-chat-paths.mjs [--verdict [--facts verdict-v1]] [--case-retrieval]`. With no flag the output is the S0 output, unchanged. `--case-retrieval` switches CHAT_CASE_RETRIEVAL_ENABLED on (S3). `--verdict` switches CHAT_VERDICT_ENABLED on, adds a
// verdict column and a summary line (verdict-shaped / with lead / yes / no / depends); `--facts verdict-v1` replays over the synthetic schedule readings with pages
// (tests/fixtures/chat-quality/verdict-facts-v1.mjs) and its clock, which is where Yes and No can appear.

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createOfflineChat } from './lib/chat-quality-harness.mjs';
import { isVerdictQuestion } from '../src/features/insurance-rules/verdict-question.js';
import { CLAIM_DECISION_ANSWER, NOMINEE_ANSWER, OPTIONAL_COVERS_ANSWER, PAYOUT_CALC_ANSWER, PERSONAL_DATA_ANSWER, REGISTRY_ID_ANSWER } from '../src/features/insurance-rules/chat-intent.js';
import { MEDICAL_ADVICE_ANSWER, PRODUCT_ADVICE_ANSWER, SCOPE_SENTENCE } from '../src/features/insurance-rules/chat-router.js';
import { NOT_FOUND_TEXT, WORDING_PENDING_TEXT, WORDING_UNAVAILABLE_TEXT } from '../src/features/insurance-rules/chat-answer.js';
import { NOT_IN_DOCUMENTS_TEXT } from '../src/features/insurance-rules/clause-answer.js';

export const CORPUS_URL = new URL('../tests/fixtures/chat-quality/verdict-corpus-v1.json', import.meta.url);

// Fixed replies, each with the path label it earns. The labels "claim-decision" and "contact" are reserved: the first only for the claim decision decline,
// the second only when a contact action was served on the answer card.
const FIXED_REPLIES = Object.freeze([
  [CLAIM_DECISION_ANSWER, 'decline-claim-decision'],
  [PERSONAL_DATA_ANSWER, 'decline-personal-data'],
  [REGISTRY_ID_ANSWER, 'decline-registry-id'],
  [SCOPE_SENTENCE, 'decline-scope'],
  [MEDICAL_ADVICE_ANSWER, 'decline-medical-advice'],
  [PRODUCT_ADVICE_ANSWER, 'decline-product-advice'],
  [NOMINEE_ANSWER, 'decline-schedule-pointer'],
  [OPTIONAL_COVERS_ANSWER, 'decline-schedule-pointer'],
  [PAYOUT_CALC_ANSWER, 'decline-schedule-pointer'],
  [NOT_FOUND_TEXT, 'not-found'],
  [NOT_IN_DOCUMENTS_TEXT, 'not-found'],
  [WORDING_PENDING_TEXT, 'wording-pending'],
  [WORDING_UNAVAILABLE_TEXT, 'wording-unavailable'],
]);
// The generic help line (chat-answer.js, last branch of the deterministic answer) is built inline there, so it is matched by its opening words.
const GENERIC_HELP_LINE = /^I can answer from the terms confirmed on your policy/;
const NOT_FOUND_LINE = /^I (?:could not|did not) find /;
const NOT_CONFIRMED_LINE = /^I do not have .* confirmed for your policy yet/;

const text = value => String(value ?? '').replace(/\s+/g, ' ').trim();

/** The corpus: { flags, rows }. */
export function loadCorpus(url = CORPUS_URL) {
  return JSON.parse(readFileSync(url, 'utf8'));
}

/**
 * The path label of one replayed turn.
 * `events` are the SSE events of the turn ([name, data]), `notes` the onEvent names the service logged.
 */
export function pathLabel({ answer, events, notes }) {
  if (!answer) return 'error';
  const reply = text(answer.answer);
  const served = JSON.stringify(answer.card ?? answer);
  const stages = events.filter(([name]) => name === 'stage').map(([, data]) => data.id);
  const suffix = [];
  if (stages.includes('router')) suffix.push('router');
  if (notes.includes('chat_router_failed')) suffix.push('router-failed');
  if (notes.includes('chat_question_bank_hit')) suffix.push('bank');
  if (notes.includes('chat_model_failed')) suffix.push('model-failed');
  if (notes.includes('chat_answer_dropped')) suffix.push('guard-drop');
  let base;
  const fixed = FIXED_REPLIES.find(([line]) => reply === text(line) || reply.startsWith(text(line)));
  if (fixed) base = fixed[1];
  else if (notes.includes('chat_member_served')) base = 'member';
  else if (notes.includes('chat_memory_served')) base = /"kind":"(?:show_contact|grievance_path)"/.test(served) ? 'memory-contact' : 'memory';
  else if (answer.answer_source === 'model') base = 'model';
  else if (NOT_FOUND_LINE.test(reply)) base = 'not-found';
  else if (NOT_CONFIRMED_LINE.test(reply)) base = 'not-confirmed';
  else if (GENERIC_HELP_LINE.test(reply)) base = 'generic-help';
  else if (answer.status === 'evidence_found') base = 'facts';
  else base = 'deterministic-unknown';
  return [base, ...suffix].join('+');
}

/**
 * Replays every corpus row on the current src. `mode` is the model stub mode (ok by default: the stub cites the first passage it is given).
 * Resolves [{ row, path, answer_source, model_status, status }].
 */
export async function replayCorpus({ mode = 'ok', corpus = loadCorpus(), env: extraEnv = {}, facts = null, clock = null } = {}) {
  let notes = [];
  // CHAT_STAGE_EVENTS_ENABLED is forced on here, whatever the corpus pins: stage frames only report progress and change no answer, and the path label reads them.
  // `extraEnv` (for example CHAT_VERDICT_ENABLED) is merged over the corpus flags; the corpus `flags` key set itself stays pinned by tests/chat-paths-replay.test.mjs.
  const env = { ...corpus.flags, CHAT_STAGE_EVENTS_ENABLED: 'true', ...extraEnv };
  const chat = createOfflineChat({ mode, env, householdMemory: true, taskAware: true, onEvent: event => notes.push(event.event), ...(facts ? { ownFacts: facts } : {}), ...(clock ? { clock } : {}) });
  const out = [];
  for (const row of corpus.rows) {
    notes = [];
    const { answer, events } = await chat.ask(row.question);
    out.push({
      row,
      path: pathLabel({ answer, events, notes }),
      answer_source: answer?.answer_source ?? '-',
      // A failed model call keeps model_status provider_failure; the class (schema, timeout, ...) tells the failures apart.
      model_status: answer?.model_status ? `${answer.model_status}${answer.model_error_class ? `/${answer.model_error_class}` : ''}` : '-',
      status: answer?.status ?? 'error',
      answer: answer?.answer ?? '',
      verdict: answer?.card?.verdict ?? '-',
    });
  }
  return out;
}

export function formatLine({ row, path, answer_source, model_status }) {
  return `${row.question.slice(0, 40)} | ${path} | ${answer_source} | ${model_status}`;
}

const DEPENDS_LEAD = 'Depends - check with your insurer. ';

/** The verdict summary line: questions of verdict shape that were answered (not declined), how many carry a lead, and the card verdict counts. */
export function verdictSummary(results) {
  const shaped = results.filter(result => isVerdictQuestion(result.row.question) && !result.path.startsWith('decline'));
  const lead = result => result.answer.startsWith(DEPENDS_LEAD) || /^(?:Yes|No)\. /.test(result.answer);
  const count = verdict => shaped.filter(result => result.verdict === verdict).length;
  return `verdict-shaped: ${shaped.length}, with lead: ${shaped.filter(lead).length}, yes: ${count('covered')}, no: ${count('not_covered')}, depends: ${count('depends')}`;
}

async function main() {
  const args = process.argv.slice(2);
  const verdict = args.includes('--verdict');
  const factsName = args.includes('--facts') ? args[args.indexOf('--facts') + 1] : null;
  if (factsName !== null && factsName !== 'verdict-v1') throw new Error(`Unknown --facts set "${factsName}" (known: verdict-v1).`);
  let facts = null; let clock = null;
  if (factsName === 'verdict-v1') ({ VERDICT_FACTS: facts, VERDICT_CLOCK: clock } = await import('../tests/fixtures/chat-quality/verdict-facts-v1.mjs'));
  const results = await replayCorpus({ env: { ...(verdict ? { CHAT_VERDICT_ENABLED: 'true' } : {}), ...(args.includes('--case-retrieval') ? { CHAT_CASE_RETRIEVAL_ENABLED: 'true' } : {}) }, facts, clock });
  for (const result of results) console.log(verdict ? `${formatLine(result)} | ${result.verdict}` : formatLine(result));
  const counts = new Map();
  for (const { path } of results) counts.set(path, (counts.get(path) ?? 0) + 1);
  console.log(`\n${results.length} questions replayed on current src (model stub ok, no network).`);
  console.log(`path counts: ${[...counts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([path, count]) => `${path}: ${count}`).join(', ')}`);
  if (verdict) console.log(verdictSummary(results));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
