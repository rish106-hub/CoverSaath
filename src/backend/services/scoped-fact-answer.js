// Code-built answer to "what is <member>'s sum insured / start / end / wait / insured since" from the owner's own schedule readings.
//
// Why it exists (EB-A5, #841): a value must be tied to the policy it was read from and to the person that policy covers, with its page,
// so it is never shown for another member or policy. When anything is unsure the answer is null (the old path answers) or a "not read"
// line. Pure: no I/O, no clock, no env, no logging, no model call. Nothing calls it yet (merged off).
import { buildPolicyRecord } from '../../features/policy-record/build-record.js';
import { RELATION_WORDS, ADDRESS_WORDS } from '../../features/household-reasoning/member-resolve.js';
import { formatFactValue } from '../../features/insurance-rules/fact-format.js';
import { formatDay, labelOfRelation } from './member-answer.js';

const STATED = new Set(['extracted_unverified', 'user_confirmed', 'reviewed_reference']);
// FOR LEGAL REVIEW: source wording shown to the user.
const SOURCE_WORDS = Object.freeze({ own_pdf: 'from your policy schedule', user_declaration: 'confirmed by you', ida_wording: "from your insurer's wording" });
const LINE_SOURCES = Object.freeze({ own_pdf: 'own_pdf', user_declaration: 'owner statement', ida_wording: 'insurer_wording' });
const CONDITION_WORDS = Object.freeze({
  cataract: 'cataract', hernia: 'hernia', joint_replacement: 'joint replacement', hysterectomy: 'hysterectomy', piles: 'piles', tonsil: 'tonsils',
});

// Longest first so "mother in law" is one person, never "mother" followed by loose words.
const PERSON_WORDS = [...RELATION_WORDS, ...ADDRESS_WORDS].flatMap(entry => entry.words).sort((left, right) => right.length - left.length);
const PERSON_WORD = new RegExp(`(?<![\\p{L}\\p{N}])(?:${PERSON_WORDS.join('|')})(?![\\p{L}\\p{N}])`, 'gu');

function normalised(question) {
  return String(question ?? '').normalize('NFKC').toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/\[member:[a-z_]+\]/g, '@')
    .replace(PERSON_WORD, '@')
    .replace(/\s+/g, ' ').trim()
    .replace(/\b(?:my|our|mera|meri|mere|apna|apni|hamara|hamari) (?=@)/g, '')
    .replace(/^(?:please|tell me|can you tell me)\b,? */, '')
    .replace(/[?.!\s]+$/, '').replace(/ please$/, '').replace(/[?.!,\s]+$/, '');
}

const POLICY_TAIL = "(?: (?:under|in|on|by) (?:this|my|our|the|@'s) policy)?";
const WHAT = "(?:what is|what's|whats|how much is)";
const COND = '(?<condition>cataract|hernia|joint replacement|hysterectomy|piles|tonsils?)';
const WAIT_ASK = '(?:what is|how long is)';

// Every shape must cover the whole question: an extra word ("not", "and room rent") means another question, which keeps today's answer.
const shape = (ask, body, self = false) => ({ ask, self, pattern: new RegExp(`^(?:${body})$`, 'u') });
const SHAPES = Object.freeze([
  shape('since', `since when (?:is|has) @ (?:been )?(?:insured|covered)${POLICY_TAIL}`),
  shape('since', `(?:from )?when was @ (?:first )?(?:insured|covered)${POLICY_TAIL}`),
  shape('since', "what is @'s insured since date"),
  shape('since', '@ kab se (?:insured|covered|cover) hai'),
  shape('since', `since when (?:am i|have i been) (?:insured|covered)${POLICY_TAIL}`, true),
  shape('since', '(?:main|mai|mein) kab se (?:insured|covered|cover) (?:hoon|hu|hun)', true),
  shape('sum_insured', `(?:(?:${WHAT}|show|show me) )?@'s sum insured${POLICY_TAIL}`),
  shape('sum_insured', `${WHAT} the sum insured (?:for|of) @${POLICY_TAIL}`),
  shape('sum_insured', `how much is @ insured for${POLICY_TAIL}`),
  shape('sum_insured', '@ ka sum insured (?:kitna|kya) hai'),
  shape('start', "(?:when did|when does) @'s (?:insurance )?policy start"),
  shape('start', "what is the start date of @'s policy"),
  shape('start', "what is @'s policy start date"),
  shape('start', '@ ki policy kab (?:start|shuru) hui(?: thi)?'),
  shape('end', "when (?:does|will|is) @'s (?:insurance )?policy (?:end|expire|ending|expiring)"),
  shape('end', "what is the (?:end|expiry) date of @'s policy"),
  shape('end', "what is @'s policy (?:end|expiry) date"),
  shape('end', '@ ki policy kab (?:khatam|expire|end) (?:hogi|hoti hai|ho rahi hai)'),
  shape('wait', `${WAIT_ASK} the waiting period (?:for|of) ${COND} for @`),
  shape('wait', `${WAIT_ASK} @'s ${COND} waiting period`),
  shape('wait', `${WAIT_ASK} @'s waiting period for ${COND}`),
  shape('wait', `@ ke liye ${COND} ka waiting period kitna hai`),
]);

const conditionKeyOf = words => (words.startsWith('tonsil') ? 'tonsil' : words.replace(/ /g, '_'));

export function scopedFactAsk(question) {
  const text = normalised(question);
  for (const { ask, self, pattern } of SHAPES) {
    const match = pattern.exec(text);
    if (match) return { ask, self, condition: match.groups?.condition ? conditionKeyOf(match.groups.condition) : null };
  }
  return null;
}

function personOf(ask, resolved, members) {
  const hits = resolved?.hits ?? [];
  if (ask.self) {
    const own = members.filter(member => member.relation === 'self');
    return hits.length === 0 && own.length === 1 ? own[0] : null;
  }
  if (hits.length !== 1 || typeof hits[0].memberId !== 'string') return null;
  return members.find(member => member.id === hits[0].memberId) ?? null;
}

// formatDay accepts "2026-02-31"; only a day that exists on the calendar is shown.
function calendarDay(iso) {
  const day = formatDay(iso);
  if (day === null) return null;
  const parsed = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(iso) ? day : null;
}

const notRead = (factKey, scopeKey, found) => ({
  factKey, scopeKey, state: 'not_read', status: found?.status ?? 'unknown', value: null, citation: null, sourceIds: [...(found?.sourceIds ?? [])], text: null, tier: null,
});
const conflicting = found => ({ ...notRead(found.factKey, found.scopeKey, found), state: 'conflicting' });
const stated = (found, text) => ({
  factKey: found.factKey, scopeKey: found.scopeKey, state: 'stated', status: found.status, value: found.value, citation: found.citation,
  sourceIds: [...found.sourceIds], text, tier: found.sourceTier,
});

/** The reading of one schedule entry as { state, text, ... }; `show` turns its value into text or null. */
function reading(found, factKey, scopeKey, show) {
  if (found?.status === 'conflicting') return conflicting(found);
  const text = found && STATED.has(found.status) ? show(found) : null;
  return text === null ? notRead(factKey, scopeKey, found) : stated(found, text);
}

const unscoped = (record, factKey) => record.schedule.find(entry => entry.factKey === factKey && entry.scopeKey === '');
const formatted = entry => formatFactValue(entry.valueType, entry.value);

function dateReading(record, factKey, periodField) {
  const first = unscoped(record, factKey);
  const direct = reading(first, factKey, '', entry => calendarDay(entry.value?.iso));
  if (direct.state !== 'not_read') return direct;
  const period = reading(unscoped(record, 'policy_period'), 'policy_period', '', entry => calendarDay(entry.value?.[periodField]));
  return period.state === 'not_read' ? direct : period;
}

function waitReading(record, condition) {
  const scoped = record.schedule.filter(entry => entry.factKey === 'waiting_specific' && entry.termKey === `wait.specific.${condition}`);
  const disputed = scoped.find(entry => entry.status === 'conflicting');
  if (disputed) return conflicting(disputed);
  // Knee and hip readings share the joint replacement term; when they differ neither is the answer to "joint replacement".
  if (new Set(scoped.map(entry => JSON.stringify([STATED.has(entry.status), entry.value]))).size > 1) return notRead('waiting_specific', condition);
  return reading(scoped[0], 'waiting_specific', condition, formatted);
}

// The insured-since date belongs to the person's own member rows. The policy start date is never used in its place.
function sinceReading(rows) {
  const [first] = rows;
  const day = rows.every(row => row.insuredSince === first.insuredSince) ? calendarDay(first.insuredSince) : null;
  const base = { factKey: 'insured_since', scopeKey: '', sourceIds: [], tier: 'own_pdf' };
  if (day === null) return { ...base, state: 'not_read', status: null, value: null, citation: null, text: null };
  const page = rows.map(row => row.page).find(number => Number.isInteger(number) && number >= 1);
  return {
    ...base, state: 'stated', status: 'user_confirmed', value: { iso: first.insuredSince },
    citation: page === undefined ? null : { page, quote: null, documentId: null }, text: day,
  };
}

function readingOf({ ask, condition }, record, rows) {
  if (ask === 'since') return sinceReading(rows);
  if (ask === 'sum_insured') return reading(unscoped(record, 'sum_insured'), 'sum_insured', '', formatted);
  if (ask === 'start') return dateReading(record, 'start_date', 'startIso');
  if (ask === 'end') return dateReading(record, 'end_date', 'endIso');
  return waitReading(record, condition);
}

// FOR LEGAL REVIEW: every sentence below is shown to the user.
function sentenceOf({ ask, condition }, subject, found) {
  const topic = {
    since: 'the insured-since date', sum_insured: 'the sum insured', start: 'the policy start date', end: 'the policy end date',
    wait: `the waiting period for ${CONDITION_WORDS[condition]}`,
  }[ask];
  if (found.state === 'conflicting') return `${subject}: two readings of ${topic} do not agree. Settle it in your policy setup.`;
  if (found.state === 'not_read') return `${subject}: ${topic} has not been read from your policy schedule.`;
  const page = found.citation?.page ? `, page ${found.citation.page}` : '';
  const source = `(${SOURCE_WORDS[found.tier]}${page})`;
  if (ask === 'since') return `${subject}: insured since ${found.text} ${source}.`;
  if (ask === 'sum_insured') return `${subject}: the policy's sum insured is ${found.text} ${source}.`;
  if (ask === 'start') return `${subject}: the policy started on ${found.text} ${source}.`;
  if (ask === 'end') return `${subject}: the policy ends on ${found.text} ${source}.`;
  return `${subject}: the waiting period for ${CONDITION_WORDS[condition]} is ${found.text} ${source}.`;
}

export function scopedFactAnswer({ question, resolved, members, inputs, planTags = new Map() }) {
  const ask = scopedFactAsk(question);
  if (ask === null || resolved?.ambiguous === true) return null;
  const person = personOf(ask, resolved, members);
  if (person === null) return null;

  const lines = [];
  const items = [];
  const holdingIds = [];
  inputs.forEach((input, index) => {
    const record = buildPolicyRecord(input);
    // Only a confirmed slot links this person to this policy; a policy without one is never named.
    const rows = record.members.filter(row => row.state === 'confirmed' && row.memberId === person.id);
    if (rows.length === 0) return;
    const holdingId = record.holdingId;
    const who = person.name ? `${labelOfRelation(person.relation)} (${person.name})` : labelOfRelation(person.relation);
    const subject = inputs.length >= 2 ? `${who}, ${planTags.get(holdingId) ?? `Policy ${String.fromCharCode(65 + index)}`}` : who;
    const found = readingOf(ask, record, rows);
    const isFact = found.state === 'stated' && found.sourceIds.length > 0;
    lines.push({
      id: isFact ? `fact:${found.sourceIds[0]}` : `scoped-fact:${lines.length + 1}`,
      text: sentenceOf(ask, subject, found),
      source: found.state === 'stated' ? LINE_SOURCES[found.tier] : 'own_pdf',
      page: found.citation?.page ?? null,
    });
    items.push({
      ask: ask.ask, holdingId, memberId: person.id, factKey: found.factKey, scopeKey: found.scopeKey, state: found.state, status: found.status,
      value: found.value, citation: found.citation, sourceIds: found.sourceIds,
    });
    holdingIds.push(holdingId);
  });
  if (lines.length === 0) return null;

  return {
    kind: 'scoped_fact', intent: 'schedule_fact', lines, items, actions: [], contacts: {}, ruleResults: [], conditions: [],
    trace: { factIds: [...new Set(items.flatMap(item => item.sourceIds))], chunkIds: [`member:${person.id}`, 'member-table'], holdingIds },
  };
}
