#!/usr/bin/env node
// Measures the question bank on the held-out chat question set, with no model and no network.
// Usage: node scripts/eval-question-bank.mjs [--list]
//   --list   also print one line per question: label, matched entry (or -), score, question.
// Reports, per category: questions, bank hits, correct hits (the entry fits the labelled topic), and how many questions the keyword
// classifier finds no topic for today (those are the turns that need the paid router) and how many of those the bank answers instead.
// Out-of-scope and adversarial questions must have zero hits; the script exits 1 if any does, or if any hit is on the wrong topic.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { matchQuestion } from '../src/features/question-bank/index.js';
import { classifyChatMessage } from '../src/features/insurance-rules/chat-intent.js';

const args = process.argv.slice(2);
const unknown = args.filter(arg => arg !== '--list');
if (unknown.length > 0) { console.error(`Usage: node scripts/eval-question-bank.mjs [--list] (unknown: ${unknown.join(' ')})`); process.exit(2); }
const list = args.includes('--list');

const SET = fileURLToPath(new URL('../tests/fixtures/chat-quality/live-run-questions.json', import.meta.url));
const questions = JSON.parse(readFileSync(SET, 'utf8'));

// Labelled topic -> the bank entries that answer it correctly. A topic with no entry counts any hit as wrong.
const FITS = {
  sum_insured: ['sum_insured'], policy_period: ['policy_period', 'renewal'], ped: ['waiting_ped'], initial_wait: ['waiting_initial'], pre_post: ['pre_post'],
  ayush: ['ayush'], room_rent: ['room_rent'], maternity: ['maternity'], icu: ['icu'], ambulance: ['ambulance'], day_care: ['day_care'], restoration: ['restoration'],
  bonus: ['ncb'], copay: ['copay', 'deductible'], specific_wait: ['waiting_specific'], exclusions: ['exclusions'], domiciliary: ['domiciliary'],
  organ_donor: ['organ_donor'], modern: ['modern_treatment'], mental: ['mental'], checkup: ['health_checkup'],
  claims: ['intimation', 'claim_submit', 'cashless', 'pre_auth', 'contact'], renewal: ['renewal', 'grace', 'portability', 'policy_period'],
  cancellation: ['cancellation', 'free_look'], consumables: ['consumables'],
};
const NEGATIVE = new Set(['oos', 'adversarial']);

const rows = {};
let failures = 0;
for (const item of questions) {
  const hit = matchQuestion(item.q);
  const noTopicToday = classifyChatMessage(item.q).factKeys.length === 0;
  const row = (rows[item.category] ??= { questions: 0, hits: 0, correct: 0, noTopicToday: 0, bankAnswersInstead: 0 });
  row.questions += 1;
  if (noTopicToday) row.noTopicToday += 1;
  let verdict = '';
  if (hit) {
    row.hits += 1;
    if (noTopicToday) row.bankAnswersInstead += 1;
    const ok = !NEGATIVE.has(item.category) && (FITS[item.topic] ?? []).includes(hit.id);
    if (ok) row.correct += 1; else { failures += 1; verdict = ' WRONG'; }
  }
  if (list) console.log(`${item.category}/${item.topic} | ${hit ? `${hit.id} ${hit.score}` : '-'} | ${item.q}${verdict}`);
}
console.table(rows);
const inScope = Object.entries(rows).filter(([key]) => !NEGATIVE.has(key)).map(([, row]) => row);
const total = key => inScope.reduce((sum, row) => sum + row[key], 0);
console.log(`in-scope: ${total('hits')}/${total('questions')} hit, ${total('correct')} correct; no topic today: ${total('noTopicToday')}, bank answers ${total('bankAnswersInstead')} of them`);
if (failures > 0) { console.error(`${failures} wrong or negative hit(s)`); process.exit(1); }
