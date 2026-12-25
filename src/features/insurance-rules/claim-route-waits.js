// Open waits of the only policy on file: a waiting period that was read and cannot be shown to be over for the patient.
// It exists because the one-policy answer said "the claim goes to it" while the policy's own schedule printed a wait that was still running.
// Default deny: a wait counts as over only when the insured person's own start date and the wait prove it; anything else keeps the answer open.
// Pure: no I/O, no clock, no model call.

import { WAIT_CONDITIONS, termKeyFor } from '../../contracts/policy-terms.js';
import { treatmentWordsIn } from './chat-intent.js';
import { messageNegated } from './condition-link.js';
import { addCalendarMonths, addWait, waitPartsOf, waitText } from './ped-waiting.js';

// Not a missing input: it carries the open waits to the needs-answers card, so it stays out of MISSING_KEYS.
export const OPEN_WAIT_KEY = 'open_wait';

const OVER = Object.freeze({ open: false });
const UNPROVEN = Object.freeze({ open: true, running: false, endsOn: null });
// WHY: an unnamed "delivery" is an adult's, so a child added last month does not raise the question of who it is for.
const CHILD_RELATIONS = new Set(['son', 'daughter', 'child']);
const NO_CONDITION = new Set(['', 'none', 'nil', 'no', 'na', 'n/a', 'not applicable']);

// Same rule as the other printed zeros of this route: a zero is "no wait" only when the whole row is the wait's label and a zero.
const zeroRow = (labels) => new RegExp(`^(?:${labels})\\s*[:=|\\-–—]?\\s*0(?:\\.0+)?\\s*(?:days?|months?|years?)?\\s*\\.?$`, 'iu');
const PED_WORDS = 'pre[- ]?existing\\s+(?:diseases?|conditions?)|ped';
const ZERO_ROW = Object.freeze({
  waiting_ped: zeroRow(`(?:${PED_WORDS})\\s+wait(?:ing)?\\s+period|waiting\\s+period\\s+(?:for\\s+)?\\(?(?:${PED_WORDS})\\)?`),
  waiting_specific: zeroRow('specifi(?:c|ed)(?:\\s+(?:disease|illness)(?:es)?)?(?:\\s*/\\s*procedures?)?\\s+waiting\\s+period'),
  waiting_maternity: zeroRow('maternity\\s+waiting\\s+period|waiting\\s+period\\s+for\\s+maternity'),
});

// The last day a wait can end on. A row stored without a trusted printed unit takes the unit of its quote; with neither, days and calendar months are
// both possible, so the later one is used and no date is shown.
function endOf(start, value, quote) {
  const end = addWait(start, value);
  if (end === null) return null;
  const inMonths = /month|year/iu.test(quote);
  const inDays = /days?(?![\p{L}])/iu.test(quote);
  if (waitPartsOf(value) !== null || waitText(value) !== null || (inDays && !inMonths)) return { iso: end, exact: true };
  const months = value.days % 365 === 0 ? (value.days / 365) * 12 : value.days % 30 === 0 ? value.days / 30 : null;
  const byMonths = months === null ? null : addCalendarMonths(start, months);
  return { iso: byMonths !== null && byMonths > end ? byMonths : end, exact: byMonths === end || (byMonths !== null && inMonths && !inDays && byMonths > end) };
}

function stateOf(wait, start, today) {
  const { factKey, readings, quotesOf, conflicted } = wait;
  const days = new Set(readings.map((fact) => fact.value?.days));
  // Two rows that disagree prove neither length.
  if (conflicted || days.size !== 1 || readings.some((fact) => fact.status === 'conflicting' || !Number.isInteger(fact.value?.days) || fact.value.days < 0)) return UNPROVEN;
  if (days.has(0)) {
    const quotes = readings.flatMap(quotesOf);
    return quotes.length > 0 && quotes.every((quote) => ZERO_ROW[factKey]?.test(quote.normalize('NFKC').replace(/\s+/g, ' ').trim())) ? OVER : UNPROVEN;
  }
  const ends = readings.map((fact) => endOf(start, fact.value, quotesOf(fact).join(' ').normalize('NFKC')));
  // An impossible stored date gives no end, so it counts as missing.
  if (ends.includes(null)) return UNPROVEN;
  const last = ends.reduce((a, b) => (b.iso > a.iso ? b : a));
  return last.iso <= today ? OVER : { open: true, running: true, endsOn: last.exact ? last.iso : null };
}

// WHY any condition: this code must not judge which condition causes which treatment, so a declared or listed one makes the pre-existing wait count
// for every treatment. Only "None" and its spellings are no condition.
function hasCondition(rows, declarations) {
  const named = (text) => !NO_CONDITION.has(String(text ?? '').normalize('NFKC').trim().toLowerCase());
  return declarations.some((item) => named(item.label)) || rows.some((row) => [row.listedConditions?.ids, row.listedConditions?.raw].some((list) => Array.isArray(list) && list.some(named)));
}

const slug = (word) => word.toLowerCase().replace(/[\s-]+/g, '_');
// Words that say how the person is treated, not for what.
const GENERIC_TREATMENT = /^(?:surgery|operation|procedure|admi\w*|hospitali\w*|room|accident)$/;

/**
 * Does a read specific-illness wait count for the asked treatment? 'listed': the row or the code's closed list (WAIT_CONDITIONS) names the treatment.
 * 'unlisted': it may be on the insurer's list. null: only infections are asked about and the row names none of them.
 * WHY 'unlisted' counts: the insurer's list is longer than the code's and is not known here, so absence from the code's list proves nothing.
 *   asked: the known treatment words of the question   scopeKey: the illness the row was read for, '' or 'specific_diseases' for the general row
 */
export function specificWaitApplies({ scopeKey, quotes, asked, categories, message }) {
  const text = String(message ?? '').normalize('NFKC').toLowerCase();
  const listed = WAIT_CONDITIONS.map((id) => id.replaceAll('_', ' ')).filter((word) => text.includes(word));
  const printed = [...quotes, scopeKey.replaceAll('_', ' ')].join(' ').toLowerCase();
  if ([...asked, ...listed].some((word) => printed.includes(word))) return 'listed';
  const termOf = (scope) => termKeyFor('waiting_specific', scope)?.termKey ?? null;
  const askedTerms = [...asked, ...listed].map((word) => termOf(slug(word))).filter(Boolean);
  const rowTerm = termOf(scopeKey);
  // A row read for one listed illness does not show that another one is on the list.
  if (rowTerm === null || rowTerm === 'wait.specific' ? askedTerms.length > 0 : askedTerms.includes(rowTerm)) return 'listed';
  const rest = asked.reduce((left, word) => left.replaceAll(word, ' '), text);
  const onlyInfections = categories.length > 0 && categories.every((name) => name === 'infectious_disease') && listed.length === 0
    && !treatmentWordsIn(rest).some((word) => !GENERIC_TREATMENT.test(word));
  return onlyInfections ? null : 'unlisted';
}

/**
 * The waits of the only policy that stay open for the patient, for the needs-answers card. Null when nothing is open, so the caller answers as before.
 * @returns {null | { ask: 'member' } | { waits: { factKey: string, fact: object, endsOn: string|null, unlisted: boolean }[], memberId: string|null }}
 *   rows: the policy's member rows that are not `not_on_policy`   waits: { factKey, readings, quotesOf, conflicted, applies? }   categories: treatments named in the question
 */
export function openWaits({ patientId, rows, members, declarations, waits, categories, message, coverStart, today }) {
  const groups = new Map();
  rows.forEach((row, index) => {
    if (patientId !== null && row.memberId !== patientId) return;
    // A printed person not yet linked to a member stands alone.
    const key = typeof row.memberId === 'string' ? row.memberId : `row:${index}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  });
  // With no person read, one person of unknown date stands in.
  if (groups.size === 0) groups.set('', [{}]);
  const relationOf = (id) => members.find((member) => member.id === id)?.relation;
  const people = [...groups].map(([id, own]) => ({ id, child: CHILD_RELATIONS.has(relationOf(id)), starts: own.map((row) => row.insuredSince ?? null),
    condition: hasCondition(own, declarations.filter((item) => item?.memberId === id)) }));
  const accident = /accident/iu.test(String(message ?? '')) && !messageNegated(message);
  const adultsOnly = patientId === null && categories.includes('maternity') && people.some((person) => !person.child);

  const openFor = (person) => waits.flatMap((wait) => {
    const { factKey } = wait;
    if (factKey === 'waiting_maternity' && !categories.includes('maternity')) return [];
    if (factKey === 'waiting_ped' && !person.condition) return [];
    // An accident lifts the initial and the specific-illness wait, never the pre-existing or the maternity one.
    if (accident && (factKey === 'waiting_initial' || factKey === 'waiting_specific')) return [];
    if (factKey === 'waiting_specific' && !wait.applies) return [];
    let starts = person.starts;
    if (factKey === 'waiting_initial') {
      // It is short, so it counts only when a start date shows it running: a missing date on an old policy keeps the usual answer.
      starts = starts.map((start) => start ?? coverStart).filter((start) => start !== null);
    }
    const states = starts.map((start) => stateOf(wait, start, today)).filter((state) => state.open && (factKey !== 'waiting_initial' || state.running));
    if (states.length === 0) return [];
    return [{ factKey, wait, endsOn: new Set(states.map((state) => state.endsOn)).size === 1 ? states[0].endsOn : null }];
  });
  const open = people.filter((person) => !(adultsOnly && person.child)).map(openFor);
  if (open.every((list) => list.length === 0)) return null;
  // Over for one insured person and not for another: who the patient is decides it. With no treatment named either, one question would not settle it.
  if (categories.length > 0 && open.some((list) => list.length === 0)) return { ask: 'member' };

  const out = waits.flatMap((wait) => {
    const found = open.map((list) => list.find((item) => item.wait === wait));
    const [first] = found.filter(Boolean);
    if (!first) return [];
    // With several people a date is named only when it is the same for all of them.
    return [{ factKey: wait.factKey, fact: wait.readings[0] ?? null, endsOn: found.every((item) => item?.endsOn === first.endsOn) ? first.endsOn : null, unlisted: wait.applies === 'unlisted' }];
  });
  // The wait that ends last leads; a wait with no date follows the dated ones.
  const byEnd = (a, b) => String(b.endsOn ?? '').localeCompare(String(a.endsOn ?? ''));
  // Several specific-illness rows are one wait to the reader: a row that names the treatment is shown before one that may not, then the later end.
  out.sort((a, b) => Number(a.unlisted) - Number(b.unlisted) || byEnd(a, b));
  return { waits: out.filter((item, at) => at === out.findIndex((other) => other.factKey === item.factKey)).sort(byEnd), memberId: patientId };
}
