// #736: decides whether a pre-existing disease (PED) question may get a code-owned "No" lead with the covered-from date. Pure, no I/O.
// Why it exists: a member's declared condition still inside its PED wait used to get a not-found body; the answer is a reasoned No with the date.
// The No is only safe for the plain "is it covered now / next month" question. Anything that could change the answer (an explicit later date, an
// accident, a different illness) keeps the cautious Depends. The test is fail-safe: a false block only costs a Depends, a false pass costs a wrong No.

import { admissionIllnessWords } from './admission-focus.js';

// A condition whose cover starts sooner than this is not a "No": the person may mean the day it ends ("next month" with 45 days left).
export const PED_NO_LEAD_MIN_DAYS = 62;

const EXPLICIT_YEAR = /\b(19|20)\d{2}\b/;
const NUMERIC_DATE = /\b\d{1,2}[/.-]\d{1,2}([/.-]\d{2,4})?\b/;
// "may" is left out of the full-name list: it is a common English word. A short month still blocks next to a number ("5 may", "may 2028").
const FULL_MONTH = /\b(january|february|march|april|june|july|august|september|october|november|december)\b/;
const SHORT_MONTH_WITH_NUMBER = /\b\d{1,2}\s*(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)\b|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)\w*\s*\d{1,4}\b/;
const COUNTED_PERIOD = /\b\d+\s*(days?|weeks?|months?|years?|yrs?|din|mahine|saal)\b/;
const LATER_WORD = /\b(after|baad|later|next\s+year|agle\s+saal|future)\b/;
const ACCIDENT_WORD = /\b(accident\w*|injur\w*|durghatna|chot|fell|fall(en)?|fracture\w*|slip(?:s|ped|ping)?|broke|broken|breaks|hit|burn(?:s|ed|t)?)\b/;

/**
 * True when the question must keep Depends instead of the PED No lead.
 * @param {string} message the person's question
 * @param {string[]} labels labels of the matched condition lines (their words never count as "another illness")
 */
export function pedNoLeadBlocked(message, labels = []) {
  const text = String(message ?? '').normalize('NFKC').toLowerCase();
  if (EXPLICIT_YEAR.test(text) || NUMERIC_DATE.test(text) || FULL_MONTH.test(text) || SHORT_MONTH_WITH_NUMBER.test(text)
    || COUNTED_PERIOD.test(text) || LATER_WORD.test(text)) return true;
  // a slipped disc is a condition name, not a fall
  if (ACCIDENT_WORD.test(text.replace(/\bslip\s*-?\s*discs?\b/g, ' '))) return true;
  const labelWords = new Set((Array.isArray(labels) ? labels : [])
    .flatMap(label => String(label ?? '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])
    .filter(word => word.length >= 4));
  return admissionIllnessWords(message).some(word => !labelWords.has(String(word).toLowerCase()));
}
