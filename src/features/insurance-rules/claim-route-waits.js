// Open waits of the only policy on file: a waiting period that was read and cannot be shown to be over for the patient.
// It exists because the one-policy answer said "the claim goes to it" while the policy's own schedule printed a wait that was still running.
// Default deny: a wait counts as over only when the insured person's own start date and the wait prove it; anything else keeps the answer open.
// Pure: no I/O, no clock, no model call.

import { WAIT_CONDITIONS, termKeyFor } from '../../contracts/policy-terms.js';
import { ADDRESS_WORDS, RELATION_WORDS } from '../household-reasoning/member-resolve.js';
import { FAMILY_RELATION_WORDS, treatmentWordsIn } from './chat-intent.js';
import { messageNegated } from './condition-link.js';
import { addCalendarMonths, addWait, waitPartsOf, waitText } from './ped-waiting.js';

// Not a missing input: it carries the open waits to the needs-answers card, so it stays out of MISSING_KEYS.
export const OPEN_WAIT_KEY = 'open_wait';

const OVER = Object.freeze({ open: false });
const UNPROVEN = Object.freeze({ open: true, running: false, endsOn: null });
// WHY: an unnamed "delivery" is an adult's, so a child added last month does not raise the question of who it is for.
const CHILD_RELATIONS = new Set(['son', 'daughter']);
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
  const { factKey, readings, quotesOf, conflicted, rival } = wait;
  if (rival) {
    // The own schedule row wins, but another length in the insurer wording leaves the end unproven while either one is still running.
    const open = [{ ...wait, rival: null }, { factKey, readings: [rival], quotesOf, conflicted: false }].map((item) => stateOf(item, start, today)).filter((state) => state.open);
    return open.length === 0 ? OVER : { open: true, running: open.some((state) => state.running), endsOn: null };
  }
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

const normal = (message) => String(message ?? '').normalize('NFKC').toLowerCase();
// Whole words, with a plural or possessive ending whether or not the apostrophe is typed ("daughters", "daughter's").
const personWord = (words) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.join('|')})(?:['’]?s['’]?)?(?![\\p{L}\\p{N}])`, 'giu');
const wordsFor = (lists, relations) => lists.flat().filter((item) => relations.includes(item.relation)).flatMap((item) => item.words);
// "Child delivery" is the treatment, not a child.
const CHILDREN = ['child(?!\\s+(?:birth|delivery))', 'children', 'kid'];
const CHILD_WORD = personWord([...wordsFor([RELATION_WORDS, ADDRESS_WORDS], [...CHILD_RELATIONS]), ...CHILDREN]);
// In-laws first, so "mother-in-law" is not also read as "mother". The group words name either of two relations.
const PERSON_WORDS = [
  ...RELATION_WORDS.map(({ relation, words }) => ({ relations: [relation], pattern: personWord(relation === 'in_law' ? [...words, 'in[\\s-]*law'] : words) })),
  { relations: ['spouse'], pattern: personWord(['spouse']) }, { relations: ['sibling'], pattern: personWord(['sibling']) },
  { relations: ['mother', 'father'], pattern: personWord(['parent']) }, { relations: [...CHILD_RELATIONS], pattern: personWord(CHILDREN) },
];
// "Beta, which policy ..." only addresses the reader; the member resolver reports these words when they name a person.
const ADDRESSED = personWord(ADDRESS_WORDS.flatMap((item) => item.words));
const OTHER_RELATIVE = personWord([FAMILY_RELATION_WORDS, 'grand(?:mother|father|ma|pa|son|daughter|parent)', 'uncle', 'aunt', 'nani', 'nana', 'dadi', 'dada']);

/** True when the question names a person no household member fits: that person's dates and conditions are not known here. */
export function namesUnknownPerson({ message, resolved, members }) {
  const known = (relation) => members.some((member) => member.relation === relation);
  if ((resolved?.hits ?? []).some((hit) => !known(hit?.relation))) return true;
  let rest = normal(message);
  for (const { relations, pattern } of PERSON_WORDS) {
    const left = rest.replace(pattern, ' ');
    if (left !== rest && !relations.some(known)) return true;
    rest = left;
  }
  return rest.replace(ADDRESSED, ' ').search(OTHER_RELATIVE) !== -1;
}

const slug = (word) => word.replace(/[\s-]+/g, '_');
const listedWordsIn = (text) => WAIT_CONDITIONS.map((id) => id.replaceAll('_', ' ')).filter((word) => text.includes(word));
// Words that say where the person is treated or how it began, not for what.
const CARE_WORD = /^(?:admi\w*|hospitali\w*|room|accident)$/;
const SURGERY_WORD = /surger|operat|procedure/;
// An injury or a generic word next to "accident" names no illness.
const INJURY_WORD = /^(?:surgery|operation|procedure|admi\w*|hospitali\w*|room|accident|fracture|knee)$/;
// "Personal accident policy" names a product, not what happened.
const ACCIDENT_PRODUCT = /personal\s+accident(?:al)?|accident(?:al)?(?:\s+(?:death|disability|benefit|care|health|medical|wal[aie]))?[\s-]+(?:polic(?:y|ies)|covers?|coverage|insurances?|plans?)(?!\p{L})/giu;

// An accident is the cause only when it is said of the person and no illness is named with it. No sentence is parsed: "hernia or accident" and
// "my wife's hernia and my accident" name an illness, so nothing is lifted.
function accidentIsCause(message, categories) {
  const text = normal(message);
  if (!/accident/u.test(text.replace(ACCIDENT_PRODUCT, ' ')) || messageNegated(message)) return false;
  return categories.every((name) => name === 'orthopaedic') && listedWordsIn(text).length === 0 && treatmentWordsIn(text).every((word) => INJURY_WORD.test(word));
}

/**
 * Does a read specific-illness wait count for the asked treatment? 'listed': the row or the code's closed list (WAIT_CONDITIONS) names the treatment.
 * 'unlisted': it may be on the insurer's list. null: infections are the only treatment named and the row names none of them.
 * WHY 'unlisted' counts: the insurer's list is longer than the code's and is not known here, so absence from the code's list proves nothing.
 *   asked: the known treatment words of the question   scopeKey: the illness the row was read for, '' or 'specific_diseases' for the general row
 */
export function specificWaitApplies({ scopeKey, quotes, asked, categories, message }) {
  const text = normal(message);
  const listed = listedWordsIn(text);
  const printed = [...quotes, scopeKey.replaceAll('_', ' ')].join(' ').toLowerCase();
  if ([...asked, ...listed].some((word) => printed.includes(word))) return 'listed';
  const termOf = (scope) => termKeyFor('waiting_specific', scope)?.termKey ?? null;
  const askedTerms = [...asked, ...listed].map((word) => termOf(slug(word))).filter(Boolean);
  const rowTerm = termOf(scopeKey);
  // A row read for one listed illness does not show that another one is on the list.
  if (rowTerm === null || rowTerm === 'wait.specific' ? askedTerms.length > 0 : askedTerms.includes(rowTerm)) return 'listed';
  const rest = asked.reduce((left, word) => left.replaceAll(word, ' '), text);
  const onlyInfections = categories.length > 0 && categories.every((name) => name === 'infectious_disease') && listed.length === 0
    && !SURGERY_WORD.test(rest) && treatmentWordsIn(rest).every((word) => CARE_WORD.test(word));
  return onlyInfections ? null : 'unlisted';
}

/**
 * The waits of the only policy that stay open for the patient, for the needs-answers card. Null when nothing is open, so the caller answers as before.
 * @returns {null | { ask: 'member' } | { waits: { factKey: string, fact: object, endsOn: string|null, unlisted: boolean }[], memberId: string|null }}
 *   patientId: null when nobody is named or the person named is not known   unknownPerson: see namesUnknownPerson   rows: every member row of the policy
 *   waits: { factKey, readings, quotesOf, conflicted, rival?, applies? }   categories: treatments named in the question
 */
export function openWaits({ patientId, unknownPerson, rows, members, declarations, waits, categories, message, coverStart, today }) {
  const groups = new Map();
  rows.forEach((row, index) => {
    if (row.state === 'not_on_policy' || (patientId !== null && row.memberId !== patientId)) return;
    // A printed person not yet linked to a member stands alone.
    const key = typeof row.memberId === 'string' ? row.memberId : `row:${index}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  });
  const isChild = (id) => CHILD_RELATIONS.has(members.find((member) => member.id === id)?.relation);
  const maternity = categories.includes('maternity');
  const childNamed = normal(message).search(CHILD_WORD) !== -1;
  // Nobody is skipped because a row or a member could not be matched. A member with no row on the policy may be one of the unlinked printed people;
  // when there are more such members than unlinked people, or the person named is unknown, one more person of unknown date stands in.
  const matched = new Set(rows.map((row) => row.memberId));
  const absent = patientId === null ? members.filter((member) => !matched.has(member.id)) : [];
  const unlinked = [...groups.keys()].filter((id) => id.startsWith('row:')).length;
  const skipChildren = patientId === null && maternity && !childNamed && [...groups.keys()].some((id) => !isChild(id));
  if (groups.size === 0 || unknownPerson || absent.filter((member) => !(skipChildren && isChild(member.id))).length > unlinked) groups.set('', [{}]);
  // A condition declared for a member with no row counts for every unlinked person and for the stand-in.
  const loose = declarations.filter((item) => absent.some((member) => member.id === item?.memberId));
  const people = [...groups].map(([id, own]) => ({ id, starts: own.map((row) => row.insuredSince ?? null),
    // Nobody has been asked about the conditions of an unknown person, so none is assumed absent.
    condition: (id === '' && unknownPerson) || hasCondition(own, id === '' || id.startsWith('row:') ? loose : declarations.filter((item) => item?.memberId === id)) }));
  const accident = accidentIsCause(message, categories);

  const openFor = (person) => waits.flatMap((wait) => {
    const { factKey } = wait;
    if (factKey === 'waiting_maternity' && !categories.includes('maternity')) return [];
    if (factKey === 'waiting_ped' && !person.condition) return [];
    // An accident lifts the initial wait, and the specific-illness wait unless its row names the injury; never the pre-existing or the maternity one.
    if (accident && (factKey === 'waiting_initial' || (factKey === 'waiting_specific' && wait.applies !== 'listed'))) return [];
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
  const open = people.filter((person) => !(skipChildren && isChild(person.id))).map(openFor);
  if (open.every((list) => list.length === 0)) return null;
  // "My daughter's delivery" with several children on file: which one is asked, never assumed.
  if (patientId === null && maternity && childNamed && members.filter((member) => isChild(member.id)).length > 1) return { ask: 'member' };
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
  return { waits: out.filter((item, at) => at === out.findIndex((other) => other.factKey === item.factKey)).sort(byEnd), memberId: unknownPerson ? null : patientId };
}
