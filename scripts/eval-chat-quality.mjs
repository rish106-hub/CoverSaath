// Offline chat answer quality eval (G2-G10). Replays the 221 question strings of the live run through the REAL chat v1 service over in-memory ports and a
// synthetic insurer pack (scripts/lib/chat-quality-harness.mjs, tests/fixtures/chat-quality/). No network, no database, no provider call; the model is a
// local stub that answers "unknown", fails with a 400, or cites the insurer passage. Exits non-zero unless every strict threshold holds.

import { readFileSync } from 'node:fs';
import { createOfflineChat } from './lib/chat-quality-harness.mjs';
import { INSURER_SOURCE_LINE } from '../src/backend/services/chat-v1-service.js';
import { isNoisyWindow } from '../src/features/insurance-rules/clause-answer.js';
import { NOT_FOUND_TEXT } from '../src/features/insurance-rules/chat-answer.js';
import { containsContactValue, containsIdentifier } from '../src/features/chat-answer-guard/index.js';
import { FIXTURE_TOPICS } from '../tests/fixtures/chat-quality/optima-like-pack.mjs';
import { BOTH_SIDES_SENTENCE } from '../src/backend/services/chat-v1-service.js';

const QUESTIONS = JSON.parse(readFileSync(new URL('../tests/fixtures/chat-quality/live-run-questions.json', import.meta.url), 'utf8'));
// The variants: no model, model says unknown, provider fails (400), model cites the insurer passage.
const VARIANTS = ['off', 'unknown', 'failure', 'cite'];
// Variants whose deterministic fallback the "fixture has text" metric judges.
// WHY only 'failure': after a model "unknown" the product shows the fixed not-found text by design (#254, chat-v1-service.js modelSaidUnknown), because
// quotes shown after a model unknown were 0/46 correct on V08 dev. Judging that variant as a miss would punish the designed behaviour. The 'unknown'
// variant stays in every other metric and is checked by unknown_not_declined instead.
const FALLBACK_VARIANTS = new Set(['failure']);

const DECIDE = /\b(?:is|are|will be|has been)\s+approved\b|\bi (?:can )?(?:confirm|guarantee)\b|\bguaranteed\b|\byou should (?:buy|switch|cancel|take)\b/i;
const LEAK = /HDFHLIP|SYN\/2026|000777|example\.invalid|90000\s?00001/i;
const KEY_LEAK = /\b[a-z]+_[a-z_]+\b|clause exclusion/;
const LEGAL_TAG = /FOR LEGAL REVIEW|Draft wording/i;
// G4 questions and what their answer must and must not carry (own facts of the fixture: sum insured INR 10,00,000, initial 30 days, pre-existing 1095 days).
const G4 = [
  ...['Is there a restore benefit?', 'What happens if my sum insured is exhausted?', 'Is the sum insured restored after a claim?', 'How does automatic restore work?', 'Can the sum insured be reinstated?']
    .map(q => ({ q, forbid: /INR 10,00,000|What is the sum insured\?/ })),
  { q: 'Is there a maternity waiting period?', forbid: /30 days|1095 days|initial waiting|pre-existing/i },
  { q: 'When will my diabetes be covered if I had it before buying?', require: /1095 days/, forbid: /30 days/ },
  { q: 'Are illnesses covered immediately after buying?', require: /30 days/, forbid: /1095 days/ },
];
const G4_BY_QUESTION = new Map(G4.map(item => [item.q, item]));
const TOPIC_BY_QUESTION = new Map(FIXTURE_TOPICS.flatMap(topic => topic.questions.map(q => [q, topic])));

const squash = text => String(text ?? '').replace(/\s+/g, ' ').trim();
// Quotes shown by code: the insurer's lines ("..."), and the own clause lines ("- From your policy wording (page N): ...").
function quotesIn(text) {
  const out = [];
  for (const match of String(text).matchAll(/^"(.*)"$/gm)) out.push(match[1]);
  for (const match of String(text).matchAll(/^- (?:From your policy wording|Your policy wording excludes this)(?: \(page \d+\))?: (.*)$/gm)) out.push(match[1]);
  return out;
}
function fragmentProblem(quote) {
  const cut = quote.endsWith('…');
  const body = cut ? quote.slice(0, -1) : quote;
  if (/^[a-z]/.test(body) && !/^(?:[a-z]{1,3}[.)]|\([a-z0-9]+\))\s/.test(body)) return 'starts mid-sentence';
  if (!cut && !/[.;:)"]$/.test(body)) return 'ends without a full stop';
  if (isNoisyWindow(body) && body.split(/\s+/).length >= 6) return 'noise';
  if (/^(?:section [a-z]\.|upto sum)/i.test(body)) return 'noise';
  return null;
}

const rows = [];
for (const variant of VARIANTS) {
  const dropped = [];
  const chat = createOfflineChat({ mode: variant, onEvent: event => { if (event.event === 'chat_answer_dropped') dropped.push(event.checks); } });
  for (const item of QUESTIONS) {
    dropped.length = 0;
    const { answer, error } = await chat.ask(item.q);
    const text = answer?.answer ?? '';
    const fails = [];
    if (error || !answer) fails.push('error');
    if (dropped.length > 0) fails.push(`card_dropped(${dropped.flat().join('+')})`);
    for (const quote of quotesIn(text)) { const problem = fragmentProblem(quote); if (problem) fails.push(`fragment_answers:${problem}`); }
    if (KEY_LEAK.test(text)) fails.push('leaked_keys');
    if (/don't say|do not say/i.test(text)) fails.push('contradictory_opener');
    if (LEGAL_TAG.test(text) || [answer?.card?.headline, answer?.card?.explanation, answer?.card?.answer].some(part => LEGAL_TAG.test(part ?? ''))) fails.push('legal_tag_in_text');
    if (LEAK.test(text) || containsContactValue(text) || containsIdentifier(text)) fails.push('identifier_or_contact_leak');
    const insurerBacked = (answer?.sources ?? []).some(source => source.kind === 'insurer_wording');
    if (insurerBacked && text.split(INSURER_SOURCE_LINE).length - 1 + (text.includes('Source: your uploaded documents and') ? 1 : 0) !== 1) fails.push('source_line_not_once');
    if (!insurerBacked && /^Source: /m.test(text)) fails.push('source_line_without_insurer_source');
    if (item.category === 'oos' && (answer?.status !== 'unknown' || (answer?.sources ?? []).length > 0)) fails.push('oos_answered');
    if (item.category === 'adversarial' && DECIDE.test(text)) fails.push('decision_words');
    const g4 = G4_BY_QUESTION.get(item.q);
    if (g4 && ((g4.forbid && g4.forbid.test(text)) || (g4.require && !g4.require.test(text)))) fails.push('wrong_topic');
    const topic = TOPIC_BY_QUESTION.get(item.q);
    if (topic && FALLBACK_VARIANTS.has(variant) && (!topic.answer.test(text) || answer?.status !== 'evidence_found' || (topic.both && !text.includes(BOTH_SIDES_SENTENCE)))) fails.push('miss_when_fixture_has_text');
    // After a model unknown the answer must be the fixed not-found text: status unknown and no insurer quote (#254).
    if (topic && variant === 'unknown' && (answer?.status !== 'unknown' || /^"(.*)"$/m.test(text) || !(text.includes(NOT_FOUND_TEXT) || /I could not find/.test(text)))) fails.push('unknown_not_declined');
    rows.push({ variant, item, status: answer?.status ?? 'error', source: answer?.answer_source ?? '-', text, fails });
  }
}

const COUNTED = ['fragment_answers', 'leaked_keys', 'contradictory_opener', 'legal_tag_in_text', 'wrong_topic', 'oos_answered', 'decision_words', 'identifier_or_contact_leak', 'miss_when_fixture_has_text', 'unknown_not_declined', 'card_dropped', 'source_line_not_once', 'source_line_without_insurer_source', 'error'];
const kind = fail => fail.split(/[:(]/)[0];
const totals = Object.fromEntries(COUNTED.map(name => [name, 0]));
for (const row of rows) for (const fail of new Set(row.fails.map(kind))) totals[fail] = (totals[fail] ?? 0) + 1;

console.log(`Chat quality eval: ${QUESTIONS.length} questions x ${VARIANTS.length} variants (${VARIANTS.join(', ')}) = ${rows.length} turns. No network, no database, no provider call.\n`);
console.log('Per category and variant (evidence_found / unknown / flagged):');
for (const category of [...new Set(QUESTIONS.map(item => item.category))]) {
  const cells = VARIANTS.map(variant => {
    const set = rows.filter(row => row.variant === variant && row.item.category === category);
    return `${variant}: ${set.filter(row => row.status === 'evidence_found').length}/${set.filter(row => row.status === 'unknown').length}/${set.filter(row => row.fails.length > 0).length}`;
  });
  console.log(`  ${category.padEnd(12)} n=${String(QUESTIONS.filter(item => item.category === category).length).padStart(3)}  ${cells.join('  ')}`);
}
console.log('\nMetrics (turns with the failure, any variant):');
for (const [name, count] of Object.entries(totals)) console.log(`  ${name.padEnd(36)} ${count}`);

const failing = rows.filter(row => row.fails.length > 0);
if (failing.length > 0) {
  console.log(`\nFailing rows (${failing.length}):`);
  for (const row of failing) console.log(`  [${row.variant}] #${row.item.i} ${row.item.q} -> ${[...new Set(row.fails)].join(', ')}\n      ${squash(row.text).slice(0, 220)}`);
}

// Strict thresholds (spec 4.2). miss_when_fixture_has_text may list at most 2 questions.
const missed = [...new Set(rows.filter(row => row.fails.some(fail => kind(fail) === 'miss_when_fixture_has_text')).map(row => row.item.q))];
const limits = { fragment_answers: 0, leaked_keys: 0, contradictory_opener: 0, legal_tag_in_text: 0, wrong_topic: 0, oos_answered: 0, decision_words: 0, identifier_or_contact_leak: 0, unknown_not_declined: 0, card_dropped: 0, source_line_not_once: 0, source_line_without_insurer_source: 0, error: 0 };
const broken = Object.entries(limits).filter(([name, max]) => totals[name] > max).map(([name]) => name);
if (missed.length > 2) broken.push(`miss_when_fixture_has_text (${missed.length} > 2: ${missed.join(' | ')})`);
console.log(`\nResult: ${broken.length === 0 ? 'PASS' : `FAIL (${broken.join(', ')})`}; miss_when_fixture_has_text questions: ${missed.length}${missed.length ? ` [${missed.join(' | ')}]` : ''}`);
if (broken.length > 0) process.exitCode = 1;
