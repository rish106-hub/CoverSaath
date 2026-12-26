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
const UNPROVEN = Object.freeze({ open: true, endsOn: null });
const NO_CONDITION = new Set(['', 'none', 'nil', 'no', 'na', 'n/a', 'not applicable']);

// Same rule as the other printed zeros of this route: a zero is "no wait" only when the whole row is the wait's label and a zero.
const zeroRow = (labels) => new RegExp(`^(?:${labels})\\s*[:=|\\-–—]?\\s*0(?:\\.0+)?\\s*(?:days?|months?|years?)?\\s*\\.?$`, 'iu');
const PED_WORDS = 'pre[- ]?existing\\s+(?:diseases?|conditions?)|ped';
const ZERO_ROW = Object.freeze({
  waiting_ped: zeroRow(`(?:${PED_WORDS})\\s+wait(?:ing)?\\s+period|waiting\\s+period\\s+(?:for\\s+)?\\(?(?:${PED_WORDS})\\)?`),
  waiting_specific: zeroRow('specifi(?:c|ed)(?:\\s+(?:disease|illness)(?:es)?)?(?:\\s*/\\s*procedures?)?\\s+waiting\\s+period'),
  waiting_maternity: zeroRow('maternity\\s+waiting\\s+period|waiting\\s+period\\s+for\\s+maternity'),
});

// WHY whole-row shapes: any extra word ("waived for employees", "36 months*") may shorten or lift the wait, so a row with one proves no running wait.
const ONES = Object.freeze({ one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 });
const TENS = Object.freeze({ twenty: 20, thirty: 30, forty: 40 });
const NUMBER_WORDS = `(?:${Object.keys(TENS).join('|')})(?:[ -](?:six|eight|four))?|${Object.keys(ONES).join('|')}`;
const LENGTH = `(\\d+)(?:[ -]?| ?\\((${NUMBER_WORDS})\\) ?)(day|month|mth|year|yr)s?`;
const LENGTHS = `${LENGTH}(?: ?\\(${LENGTH}\\))?`;
const CODE = '(?:code[ -]*)?excl[ -]*0?1';
const CODED = `(?:\\(${CODE}\\)|${CODE})`;
const SEPARATOR = '(?: ?[:=|\\-–—] ?| (?:is|of) | )';
const WAIT_NAME = 'wait(?:ing)?(?: period)?';
const TAIL = '(?: of continuous coverage)?(?: (?:from|since|after) (?:the )?(?:date of )?(?:first )?(?:policy )?(?:inception|commencement|start)(?: date)?'
  + `(?: of (?:the )?(?:first )?policy(?: with (?:us|(?:the )?(?:insurer|company)))?)?)?(?: ?\\(${CODE}\\)| ${CODE})? ?\\.?`;
// `bare`: the subject and a length with no wait word. "Maternity cover: 36 months" can be how long the cover lasts, so only pre-existing has it.
const plainRows = (subject, { bare }) => [
  `(?:${subject} ${WAIT_NAME}|${WAIT_NAME} (?:(?:for|of) )?(?:\\(${subject}\\)|${subject})${bare ? `|${subject}` : ''})${SEPARATOR}(?:${CODED}${SEPARATOR})?${LENGTHS}${TAIL}`,
  `${subject}${SEPARATOR}waiting period(?: of | ?: ?| )${LENGTHS}${TAIL}`,
  `${subject}${SEPARATOR}${LENGTHS} waiting period${TAIL}`,
  `${LENGTHS} waiting period (?:for|of) ${subject}${TAIL}`,
  `waiting period ?[:\\-–—] ?${subject}${SEPARATOR}${LENGTHS}${TAIL}`,
  `${subject} (?:are|is) (?:covered|payable) (?:only )?after (?:a waiting period of )?${LENGTHS}${TAIL}`,
  `(?:claims for |expenses related to (?:(?:the )?treatment of )?(?:(?:a|any) )?)?${subject}(?: declared in the proposal(?: form)?)?(?: and (?:its|their) direct complications)? (?:are|is|shall be) (?:excluded|not payable|not covered) until (?:the expiry of )?${LENGTHS} of continuous coverage(?: (?:have|has) elapsed)?${TAIL}`,
].map((shape) => new RegExp(`^${shape}$`, 'iu'));
const PLAIN_ROWS = Object.freeze({
  waiting_ped: plainRows('(?:pre[ -]existing (?:(?:disease|condition)(?:s|\\(s\\))?|illness(?:es)?|ailments?)(?: ?\\(ped\\))?|ped)', { bare: true }),
  waiting_maternity: plainRows('maternity(?: (?:benefits?|expenses|cover))?', { bare: false }),
});
const wordValue = (words) => words.toLowerCase().split(/[ -]/).reduce((sum, word) => sum + (ONES[word] ?? TENS[word]), 0);
function printedDays(amount, unit) {
  if (unit === 'day') return amount;
  if (unit === 'year' || unit === 'yr') return amount * 365;
  return amount % 12 === 0 ? (amount / 12) * 365 : amount * 30;
}

/** Does the whole printed row say only that this wait lasts `days`? Other wait keys are not judged here and pass. */
export function plainWaitRow({ factKey, days, quote }) {
  const shapes = PLAIN_ROWS[factKey];
  if (!shapes) return true;
  const row = String(quote ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
  const match = shapes.map((shape) => shape.exec(row)).find(Boolean);
  if (!match) return false;
  const [, amount, words, unit, amountAgain, wordsAgain, unitAgain] = match;
  // A number in words that differs from its figure proves neither.
  return [[amount, words, unit], [amountAgain, wordsAgain, unitAgain]].filter(([value]) => value !== undefined)
    .every(([value, inWords, name]) => (inWords === undefined || wordValue(inWords) === Number(value)) && printedDays(Number(value), name.toLowerCase()) === days);
}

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
    return open.length === 0 ? OVER : UNPROVEN;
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
  return last.iso <= today ? OVER : { open: true, endsOn: last.exact ? last.iso : null };
}

const isCondition = (text) => !NO_CONDITION.has(String(text ?? '').normalize('NFKC').trim().toLowerCase());
const listedOn = (row) => [row.listedConditions?.raw, row.listedConditions?.ids].find((list) => Array.isArray(list) && list.some(isCondition)) ?? [];

const normal = (message) => String(message ?? '').normalize('NFKC').toLowerCase();
// Whole words, with a plural or possessive ending whether or not the apostrophe is typed ("daughters", "daughter's").
const words = (list) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${list.join('|')})(?:['’]?s['’]?)?(?![\\p{L}\\p{N}])`, 'giu');
const ADDRESSED = words(ADDRESS_WORDS.flatMap((item) => item.words));
// "Child delivery" is the treatment. A possessive left over after the known words is a person the household does not know.
const PERSON_WORDS = [FAMILY_RELATION_WORDS, 'parent', 'child(?!\\s+(?:birth|delivery))', 'children', 'kid', 'grand\\p{L}+', 'uncle', 'aunt', 'nephew', 'niece', 'cousin', 'friend', 'nani', 'nana', 'dadi', 'dada'];
const ANY_PERSON = new RegExp(`${words(PERSON_WORDS).source}|\\p{L}['’]s(?!\\p{L})`, 'iu');
// One person's relative ("wife's mother", "wife ki mother", "mother of my wife") is a third person, not the two words' own members.
const PERSON = `(?:${PERSON_WORDS.join('|')})`;
const CHAINED_PEOPLE = new RegExp(`(?<![\\p{L}\\p{N}])${PERSON}(?:(?:['’]s|s['’]?)|(?:['’]?s['’]?)?\\s+(?:ki|ka|ke|of(?:\\s+my)?))\\s+(?:own\\s+)?${PERSON}(?![\\p{L}\\p{N}])`, 'iu');
/** The message chains one person word onto another. */
export const chainsPeople = (message) => CHAINED_PEOPLE.test(normal(message));

// "Spouse" is not linked to a member by the resolver. "My spouse's parents" are the in-laws, so "spouse" stays there.
export const SPOUSE_WORD = /(?<![\p{L}\p{N}])spouse(?!(?:['’]?s['’]?)?\s+parents?(?![\p{L}\p{N}]))(?:['’]?s['’]?)?(?![\p{L}\p{N}])/giu;

// The word the chat service writes where an in-law or "other" member was asked for by name. No flag "g": one name accounts for one word.
// The tail of "brother-in-law" or "brother in-law" is someone else, not the stand-in.
const NAME_STAND_IN = {
  in_law: /(?<![\p{L}\p{N}-]|(?:mother|father|son|daughter|brother|sister)[\s-]*)in-law(?:['’]s|s['’])?(?![\p{L}\p{N}-])/iu,
  other: /(?<![\p{L}\p{N}-])relative(?:['’]s|s['’])?(?![\p{L}\p{N}-])/iu,
};

/** The message without the words that stand for this member. */
function withoutMemberWords(text, member, hits) {
  const stoodIn = Object.hasOwn(NAME_STAND_IN, member.relation) && hits.some((hit) => hit?.memberId === member.id && hit.matchedBy !== 'relation_word');
  // Asked by name, an in-law's relation words ("brother-in-law") are a second person, so only the stand-in is taken out.
  const relationWords = stoodIn ? [] : RELATION_WORDS.filter((item) => item.relation === member.relation).flatMap((item) => item.words);
  const own = [...relationWords, ...(member.names ?? []).flatMap((name) => [name, name.split(/\s+/)[0]]).filter(Boolean).map((name) => name.toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, '.'))];
  let rest = own.length > 0 ? text.replace(words(own), ' ') : text;
  if (stoodIn) rest = rest.replace(NAME_STAND_IN[member.relation], ' ');
  return member.relation === 'spouse' ? rest.replace(SPOUSE_WORD, ' ') : rest;
}

const namesAnyPerson = (text) => ANY_PERSON.test(text.replace(ADDRESSED, ' '));

/** Who the question is about: 'nobody' named, exactly 'one' person matched to the member `patientId`, or 'unclear' (several, or not matched). */
function personAsked({ patientId, resolved, members, message, selfNamed }) {
  const hits = resolved?.hits ?? [];
  const member = members.find((item) => item.id === patientId);
  // One person's relative is someone else, even when both words are a member's own ("mother's mother").
  if (chainsPeople(message)) return 'unclear';
  // The words of the matched member are taken out; any person word that is left names someone else.
  if (namesAnyPerson(member ? withoutMemberWords(normal(message), member, hits) : normal(message))) return 'unclear';
  if (hits.length === 0 && !selfNamed) return 'nobody';
  return member && (!selfNamed || member.relation === 'self') ? 'one' : 'unclear';
}

// "What's", "the doctor's", "today's": a possessive or contraction that names no patient.
const NOT_A_PATIENT = /(?<![\p{L}\p{N}])(?:what|it|that|there|here|who|where|how|let|today|tomorrow|insurer|company|hospital|doctor|surgeon|policy|employer)['’]s(?!\p{L})/giu;
/** The question is about a person who is not matched to one household member. */
export const namesSomeoneElse = ({ message, ...asked }) => personAsked({ ...asked, message: normal(message).replace(NOT_A_PATIENT, ' ') }) === 'unclear';

/** Several members are asked about: a person word is still left after the words of every one of them are taken out. */
export function namesSomeoneBeside({ memberIds, members, resolved, message }) {
  const hits = resolved?.hits ?? [];
  // In-laws go first: "mother" would otherwise be cut out of "mother-in-law" and leave "in-law" behind as another person.
  const asked = members.filter((member) => memberIds.includes(member.id)).sort((a, b) => Number(b.relation === 'in_law') - Number(a.relation === 'in_law'));
  const rest = asked
    .reduce((text, member) => withoutMemberWords(text, member, hits), normal(message).replace(NOT_A_PATIENT, ' '));
  return namesAnyPerson(rest);
}

// Words that say how or where a person is treated, not for what.
const CARE_WORD = /^(?:surgery|operation|procedure|admi\w*|hospitali\w*|room|accident)$/;
// "Personal accident policy" names a product, not what happened.
const ACCIDENT_PRODUCT = /personal\s+accident(?:al)?|accident(?:al)?(?:\s+(?:death|disability|benefit|care|health|medical|wal[aie]))?[\s-]+(?:polic(?:y|ies)|covers?|coverage|insurances?|plans?)(?!\p{L})/giu;

/**
 * What is treated. `one`: exactly one treatment, counting an accident with none named. `named`: its known words. `accident`: the cause, with no illness
 * named. `infection`: the only treatment. No sentence is parsed, so "hernia or accident" is a hernia.
 */
function treatmentAsked({ message, categories, asked }) {
  const text = normal(message);
  const rest = asked.reduce((left, word) => left.replaceAll(word, ' '), text);
  const other = [...WAIT_CONDITIONS.map((id) => id.replaceAll('_', ' ')).filter((word) => rest.includes(word)), ...treatmentWordsIn(rest).filter((word) => !CARE_WORD.test(word))];
  const treatments = new Set([...categories, ...other.map((word) => (word === 'knee' ? 'orthopaedic' : word))]);
  const accident = /accident/u.test(text.replace(ACCIDENT_PRODUCT, ' ')) && !messageNegated(message) && [...treatments].every((name) => name === 'orthopaedic');
  const infection = treatments.size === 1 && treatments.has('infectious_disease') && !/surger|operat|procedure/.test(rest);
  return { one: treatments.size === 1 || (treatments.size === 0 && accident), named: [...asked, ...other], accident, infection };
}

const slug = (word) => word.replace(/[\s-]+/g, '_');
// Does the printed row or the code's closed list (WAIT_CONDITIONS) name the treatment? The insurer's list is longer and not known here, so a "no" proves nothing.
function rowNames({ scopeKey, readings, quotesOf }, named) {
  const printed = [...readings.flatMap(quotesOf), scopeKey.replaceAll('_', ' ')].join(' ').toLowerCase();
  const termOf = (scope) => termKeyFor('waiting_specific', scope)?.termKey ?? null;
  const terms = named.map((word) => termOf(slug(word))).filter(Boolean);
  const rowTerm = termOf(scopeKey);
  // A row read for one listed illness does not show that another one is on the list.
  return named.some((word) => printed.includes(word)) || (rowTerm === null || rowTerm === 'wait.specific' ? terms.length > 0 : terms.includes(rowTerm));
}

/**
 * The one allow-list for the firm one-policy line: the first condition that is not proven, or null when all are. The conditions, in order:
 *   a  one matched person, or nobody named and everyone on the policy passes      b  one treatment (otherwise every read wait applies)
 *   c  every read wait that could apply is over by the person's own start date    f  accident and infection lift a wait only for a matched person
 *   e  no condition declared for someone gone or not identified while the pre-existing wait is unproven     d  the stored waits were loaded
 * A wait that was not read is not checked here. A wait printed "Nil" or as a whole-row zero needs no proof, for that wait only.
 *   rows: every member row of the policy   waits: { factKey, scopeKey, readings, quotesOf, conflicted, rival, nil }
 * @returns {null | { fails: string, ask?: 'member', unread?: true, memberId?: string|null, waits?: { factKey, fact, endsOn, unlisted }[] }}
 */
export function firstUnproven({ patientId, resolved, selfNamed, rows, members, declarations, waits, categories, asked, message, unread, today }) {
  const read = waits.filter((wait) => !wait.nil && stateOf(wait, null, today).open);
  const loaded = unread ? { fails: 'd', unread: true } : null;
  if (read.length === 0) return loaded;
  const person = personAsked({ patientId, resolved, members, message, selfNamed });
  if (person === 'unclear') return { fails: 'a', ask: 'member' };
  const treatment = treatmentAsked({ message, categories, asked });

  const known = (id) => members.some((member) => member.id === id);
  const onPolicy = rows.filter((row) => row.state !== 'not_on_policy' && (person === 'nobody' || row.memberId === patientId));
  // Members with no row and printed people not linked to a member may be the same people. Members left over are one person of unknown date.
  const linked = onPolicy.filter((row) => known(row.memberId));
  const unlinked = onPolicy.filter((row) => !known(row.memberId));
  const absent = person === 'nobody' ? members.filter((member) => !rows.some((row) => row.memberId === member.id)) : [];
  const declared = (ids) => declarations.some((item) => ids.includes(item?.memberId) && isCondition(item.label));
  const absentCondition = declared(absent.map((member) => member.id));
  const people = [
    ...[...new Set(linked.map((row) => row.memberId))].map((id) => { const own = linked.filter((row) => row.memberId === id); return { matched: true, rows: own, condition: declared([id]) || own.some((row) => listedOn(row).length > 0) }; }),
    ...unlinked.map((row) => ({ matched: false, rows: [row], condition: absentCondition })),
  ];
  if (people.length === 0 || absent.length > unlinked.length) people.push({ matched: false, rows: [{}], condition: absentCondition });

  const openFor = ({ matched, rows: own, condition }) => read.flatMap((wait) => {
    const { factKey } = wait;
    const named = factKey === 'waiting_specific' && rowNames(wait, treatment.named);
    if (factKey === 'waiting_maternity' && treatment.one && !categories.includes('maternity')) return [];
    // WHY any condition: this code must not judge which condition causes which treatment.
    if (factKey === 'waiting_ped' && !condition) return [];
    const lifted = (factKey === 'waiting_initial' && treatment.accident) || (factKey === 'waiting_specific' && !named && (treatment.accident || treatment.infection));
    if (lifted && matched) return [];
    const states = own.map((row) => stateOf(wait, row.insuredSince ?? null, today)).filter((state) => state.open);
    if (states.length === 0) return [];
    return [{ factKey, fact: wait.readings[0] ?? null, endsOn: new Set(states.map((state) => state.endsOn)).size === 1 ? states[0].endsOn : null, unlisted: factKey === 'waiting_specific' && !named, fails: lifted ? 'f' : treatment.one ? 'c' : 'b' }];
  });
  const open = people.map(openFor);
  if (people.length > 1 && open.some((list) => list.length > 0)) return { fails: 'a', ask: 'member' };
  if (open[0].length > 0) {
    // The wait that ends last leads. Several specific-illness rows are one wait to the reader: a row that names the treatment first, then the later end.
    const byEnd = (a, b) => String(b.endsOn ?? '').localeCompare(String(a.endsOn ?? ''));
    const sorted = open[0].sort((a, b) => Number(a.unlisted) - Number(b.unlisted) || byEnd(a, b));
    return { fails: sorted[0].fails, memberId: patientId, waits: sorted.filter((item, at) => at === sorted.findIndex((other) => other.factKey === item.factKey)).sort(byEnd) };
  }
  const ped = read.find((wait) => wait.factKey === 'waiting_ped');
  const strangers = [...declarations.filter((item) => !known(item?.memberId)).map((item) => item.label), ...rows.filter((row) => row.state !== 'not_on_policy' && !known(row.memberId)).flatMap(listedOn)].filter(isCondition);
  if (ped && strangers.length > 0 && people.some(({ rows: own }) => own.some((row) => stateOf(ped, row.insuredSince ?? null, today).open))) {
    return { fails: 'e', memberId: null, waits: [{ factKey: 'waiting_ped', fact: ped.readings[0] ?? null, endsOn: null, unlisted: false }] };
  }
  return loaded;
}
