// PED context rules for chat (S7): the closed chronic-condition lexicon, the retrieval focus that carries the pre-existing waiting period,
// and the two-case rule for a condition that is neither printed on the policy nor declared in setup. Pure code, no I/O, no model call.
// Why it exists: a family member asking "Papa ko diabetes hai, foot ulcer ka admission covered hai?" needs the pre-existing disease (PED)
// wait applied to the right person. When code cannot tell whether the condition pre-dates the policy, it must not guess one answer, so it
// states both cases with their own dates and returns a `depends` result. Dates come from policy facts only; a missing input is never defaulted.
// Why a lexicon here and not the member-path groups: setup stores condition ids (diabetes, heart_disease, kidney, ...), and the member-path
// groups miss several of them; the closed lexicon below maps question words to the same ids.

import { addCalendarDays, addWait } from './ped-waiting.js';
import { splitTopics } from './clause-answer.js';
import { PED_PART } from './story-focus.js';

export const PED_CONTEXT_FLAG = 'CHAT_PED_CONTEXT_ENABLED';

// Whole words only. Not matched on purpose: bare "heart" ("heart surgery"), "kidney stone", "mental illness".
export const CHRONIC_LEXICON = Object.freeze([
  ['diabetes', /\bdiabet\w*|\bsugar\b/],
  ['hypertension', /\bhypertensi\w*|\bblood\s+pressure\b|\bbp\b/],
  ['asthma', /\basthma\w*|\bcopd\b/],
  ['heart_disease', /\bheart\s+(?:disease|patient|problem|condition)s?\b|\bcardiac\b|\bcad\b|\bdil\s+ki\s+bimari\b/],
  ['thyroid', /\bthyroid\w*/],
  ['kidney', /\bckd\b|\bchronic\s+kidney\b|\bkidney\s+(?:disease|failure)\b|\brenal\s+failure\b|\bdialysis\b/],
  ['cancer_history', /\bcancer\b|\bcarcinoma\b|\bmalignan\w*|\bchemo(?:therapy)?\b/],
  ['mental_health', /\bdepression\b|\banxiety\b|\bbipolar\b|\bschizophreni\w*/],
]);

/** Chronic-condition ids (setup CONDITIONS ids) named in the text, in order of first match, no repeats. */
export function chronicConditionIdsIn(text) {
  const lower = String(text ?? '').normalize('NFKC').toLowerCase();
  return CHRONIC_LEXICON
    .map(([id, pattern]) => ({ id, at: lower.search(pattern) }))
    .filter(hit => hit.at >= 0)
    .sort((a, b) => a.at - b.at)
    .map(hit => hit.id);
}

/**
 * The retrieval focus plus the pre-existing waiting period as one topic. retrieval keeps at most three topics, so with three or more the PED part
 * takes the third slot (first and last topic stay); the vector floor and insurer question keep reading the plain question.
 */
export function withPedFocus(focus) {
  const text = String(focus ?? '');
  if (text.includes(PED_PART)) return text;
  const topics = splitTopics(text);
  if (topics.length >= 3) return `${topics[0]}; ${topics.at(-1)}; ${PED_PART}`;
  return `${text}; ${PED_PART}`;
}

const usable = fact => fact !== null && typeof fact === 'object';
const inputOf = fact => (usable(fact) && typeof fact.factId === 'string' ? { factId: fact.factId, status: fact.status } : null);

/**
 * Two-case result for a condition with no known history. Verdict is always `depends`: before the start date the PED wait applies, after it the
 * initial wait applies. Each missing input drops exactly its own values.
 * @param {{waitingPed:{days:number,original?:{amount:number,unit:string}[],factId?:string,status?:string}|null, waitingInitial:{days:number,original?:{amount:number,unit:string}[],factId?:string,status?:string}|null,
 *   start:{date:string,factId?:string,status?:string}|null, key:string}} args
 */
export function pedUnknownCases({ waitingPed = null, waitingInitial = null, start = null, key = 'none' } = {}) {
  const pedDays = Number.isInteger(waitingPed?.days) && waitingPed.days >= 0 ? waitingPed.days : null;
  const initialDays = Number.isInteger(waitingInitial?.days) && waitingInitial.days >= 0 ? waitingInitial.days : null;
  const startDay = typeof start?.date === 'string' && addCalendarDays(start.date, 0) !== null ? start.date : null;
  const pedEnd = startDay !== null && pedDays !== null ? addWait(startDay, waitingPed) : null;
  const initialEnd = startDay !== null && initialDays !== null ? addWait(startDay, waitingInitial) : null;
  const values = [];
  if (pedDays !== null) values.push({ kind: 'duration_days', value: pedDays });
  if (initialDays !== null) values.push({ kind: 'duration_days', value: initialDays });
  for (const date of [startDay, pedEnd, initialEnd]) if (date !== null) values.push({ kind: 'date', value: date });
  const inputs = [pedDays !== null ? inputOf(waitingPed) : null, initialDays !== null ? inputOf(waitingInitial) : null, startDay !== null ? inputOf(start) : null]
    .filter(Boolean);
  return {
    ruleResultId: `ped_unknown:${key}`, verdict: 'depends', state: 'unknown_history', coveredFrom: null,
    values, inputs, startDay, pedEnd, initialEnd, pedDays, initialDays,
  };
}
