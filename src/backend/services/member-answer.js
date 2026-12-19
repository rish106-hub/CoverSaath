// Member answers for chat: "mummy ka diabetes kab se cover hai?", "is my wife covered?", "which member has diabetes?" answered by code from the
// household's own member table (holding_members), the owner's declarations and the policy's PED waiting fact. No model, no provider call.
// Why it exists: the chat model never sees a family name (T3.1), so a question about one family member needs a code path that names the right
// member, states the PED date from the rule result and never answers for the wrong person. The path runs only after every existing decline
// (personal data, scope, medical, schedule, claim outcome, identity, history), so it can only add answers, never replace a refusal.
//
// Three parts: classifyMemberQuestion (what the question is about, from the resolver's hits), buildMemberAnswer (the lines, rule results and
// source ids) and scrubMemberPlaceholders (a safety net so "[member:...]" never reaches a released answer).
// FOR LEGAL REVIEW: every sentence below that is shown to the person. Wording is policy voice: never "you have", "diagnosed", "suffers from",
// and never an outcome promise.

import { pedWaitingFor, waitText } from '../../features/insurance-rules/ped-waiting.js';
import { disputesByMember, isDisputedLabel } from './listed-disputes-join.js';

const MAX_HEADLINE = 90;
const DISPUTED_PREFIX = 'listed on the policy schedule, but you said it does not apply - ';

export const RELATION_LABELS = Object.freeze({
  self: 'You', spouse: 'Spouse', son: 'Son', daughter: 'Daughter', mother: 'Mother', father: 'Father', sibling: 'Sibling', in_law: 'In-law', other: 'Member',
});
const RELATION_WORD_FOR_ABSENT = Object.freeze({ in_law: 'in-law' });
const MONTHS = Object.freeze(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);

/** "2028-03-31" -> "31 Mar 2028"; null for anything that is not an ISO day. */
export function formatDay(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof iso === 'string' ? iso : '');
  if (!match) return null;
  const month = MONTHS[Number(match[2]) - 1];
  return month ? `${Number(match[3])} ${month} ${match[1]}` : null;
}

// Safety net (T3.2): a placeholder that survives to a released answer is replaced by the plain relation word, so a raw token is never shown.
// A "{{PERSON_n}}" token (the privacy gate's own form) carries no relation, so it becomes "that member".
export function scrubMemberPlaceholders(text) {
  if (typeof text !== 'string' || (!text.includes('[member:') && !text.includes('{{PERSON_'))) return text;
  return text
    .replace(/\[member:([a-z_]+)\]/g, (_token, relation) => (RELATION_WORD_FOR_ABSENT[relation] ?? relation.replace(/_/g, ' ')))
    .replace(/\{\{PERSON_[A-Za-z0-9_]*\}\}/g, 'that member');
}

// ---- Question shape ----------------------------------------------------------------------------------------------------------------------

// What the person may name as a condition. A stored label joins a group when the same pattern matches it, so "Diabetes Mellitus" (schedule) and
// "sugar" (question) meet. A label no group knows keeps its own lower-case text as the key.
const CONDITION_GROUPS = Object.freeze([
  { key: 'diabetes', name: 'Diabetes', pattern: /\bdiabet\w*|\bsugar\b/i },
  { key: 'hypertension', name: 'Hypertension', pattern: /\bhypertensi\w*|\bblood\s+pressure\b|\bbp\b/i },
  { key: 'asthma', name: 'Asthma', pattern: /\basthma\w*/i },
  { key: 'thyroid', name: 'Thyroid', pattern: /\bthyroid\w*/i },
  { key: 'cholesterol', name: 'Cholesterol', pattern: /\bcholesterol\b|\blipid\w*/i },
  { key: 'heart', name: 'Heart disease', pattern: /\bheart\b|\bcardiac\b/i },
]);
const conditionKeyOf = label => CONDITION_GROUPS.find(group => group.pattern.test(label))?.key ?? String(label).trim().toLowerCase();

/** True when the question asks whether something is covered (the only non-member-shaped question that earns the relation label, E9). */
export const asksAboutCover = message => /\bcover(?:ed)?\b/i.test(String(message ?? ''));

const SELF_PATTERN = /\b(?:am\s+i|do\s+i|have\s+i|i\s+am|i\s+have)\b/i;
const GROUP_PATTERN = /\b(?:parents?|maa[\s-]*baap|in[\s-]*laws|children|kids|siblings)\b/i;
const EVERYONE_PATTERN = /\bwho\s+all\b|\bwho\b|\bkaun\b|\bkiska\b|\bkisko\b|\bwhich\s+(?:family\s+)?(?:member|person|one)\b|\ball\s+(?:the\s+)?members\b/i;
const PED_PATTERN = /\bpre[\s-]?existing\b|\bped\b|\bpehle\s+se\b|\bbimari\b|\bwaiting\b|\bcondition\w*\b|\bdisease\w*\b|\billness\w*\b/i;
const LISTED_PATTERN = /\bcover(?:ed)?\b|\blisted\b|\bnaam\b|\binsured\b|\bpolicy\s+(?:mein|me)\b/i;
// An address word ("beta") is a relation only when something marks it; "wife aur beta dono" pairs it with an already resolved relation.
const PAIRED_ADDRESS = /\b(?:aur|and)\s+(beta|beti|bhai|didi)\b|\b(beta|beti|bhai|didi)\s+(?:aur|and)\b/gi;
const ADDRESS_RELATION = Object.freeze({ beta: 'son', beti: 'daughter', bhai: 'sibling', didi: 'sibling' });

// Words that may stand in a member question without asking anything else. A word outside every set means the person asked about something
// more (a knee surgery, a maternity benefit): the question is no member answer and goes through the normal pipeline instead.
const RELATION_TERMS = ['mum', 'mom', 'mummy', 'mother', 'maa', 'amma', 'ammi', 'mataji', 'dad', 'papa', 'father', 'pitaji', 'abbu', 'wife', 'wifey', 'husband', 'hubby', 'biwi',
  'patni', 'pati', 'missus', 'son', 'daughter', 'brother', 'sister', 'behen', 'behan', 'beta', 'beti', 'ladka', 'ladki', 'bhai', 'didi', 'baba', 'ma', 'parent', 'parents', 'saas', 'sasur',
  'in', 'law', 'laws', 'children', 'kids', 'siblings', 'maabaap', 'baap', 'family', 'member', 'members', 'people', 'person', 'one', 'ones', 'dono', 'sab', 'sabhi'];
// WHY no amount or hospital words (kitna, hospital, stay, hospitalisation, admission): "mummy ka kitna cover hai" asks for an amount, which the
// member table cannot answer; a member line there is a wrong answer (R3 F3). Such a question falls to the normal fact and wording answer.
const INTENT_TERMS = ['cover', 'covered', 'covers', 'listed', 'list', 'naam', 'insured', 'policy', 'plan', 'pre', 'existing', 'ped', 'pehle', 'bimari', 'waiting', 'period', 'condition', 'conditions',
  'disease', 'diseases', 'illness', 'mellitus', 'blood', 'pressure', 'sugar', 'kab', 'start', 'starts', 'begin', 'begins'];
const FILLER_TERMS = ['is', 'are', 'am', 'was', 'be', 'do', 'does', 'did', 'have', 'has', 'had', 'there', 'any', 'a', 'an', 'the', 'this', 'that', 'it', 'its', 'my', 'our', 'me', 'i', 'under', 'in', 'for',
  'of', 'on', 'at', 'to', 'as', 'by', 'with', 'and', 'or', 'also', 'when', 'what', 'which', 'who', 'all', 'from', 'since', 'now', 'yet', 'still', 'then', 'please', 'tell', 'hai', 'hain', 'ho', 'hoga',
  'hogi', 'kya', 'ka', 'ki', 'ke', 'ko', 'ne', 'mein', 'me', 'se', 'koi', 'aur', 'ya', 'likha', 'hua', 'mera', 'meri', 'mere', 'apna', 'apni', 'uska', 'uski', 'kaun', 'kiska', 'kisko', 'hota', 'hoti', 'kab'];
// "kitna" (how much / how long) belongs to a member question only beside a condition or waiting word ("maa ki diabetes ka waiting period kitna hai");
// alone it asks for an amount ("mummy ka kitna cover hai"), which the member table cannot answer.
const CONDITION_ONLY_TERMS = new Set(['kitna']);
const ALLOWED_TERMS = new Set([...RELATION_TERMS, ...INTENT_TERMS, ...FILLER_TERMS]);

const plainText = message => String(message ?? '').normalize('NFKC').toLowerCase()
  .replace(/\[member:[a-z_]+\](?:['’]s|s['’])?/g, ' ')
  .replace(/['’]s\b/g, ' ');

// Every word is allowed or part of a named condition; a leftover word is something else the person asked.
function hasOnlyMemberWords(message, conditionAsked) {
  const words = plainText(message).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return words.every(word => ALLOWED_TERMS.has(word) || (conditionAsked && CONDITION_ONLY_TERMS.has(word)) || CONDITION_GROUPS.some(group => group.pattern.test(word)));
}

/**
 * What a question asks of the member table, or null when it is not a member question (the normal pipeline then answers).
 * `resolved` is resolveMembers' result on the person's own words; `members` the household members { id, relation, names }.
 * Returns { kind: 'ask', candidateIds } | { kind: 'targets', targets: [{ memberId, relation }], conditionKeys, conditionAsked }
 *  | { kind: 'everyone', conditionKeys, conditionAsked } | { kind: 'condition_all', conditionKeys }.
 */
export function classifyMemberQuestion(message, resolved, members = []) {
  const text = plainText(message);
  const conditionKeys = CONDITION_GROUPS.filter(group => group.pattern.test(text)).map(group => group.key);
  const conditionAsked = conditionKeys.length > 0 || PED_PATTERN.test(text);
  const listedAsked = LISTED_PATTERN.test(text);
  if (!conditionAsked && !listedAsked) return null;
  if (!hasOnlyMemberWords(message, conditionAsked)) return null;

  const hits = [...(resolved?.hits ?? [])];
  if (hits.length > 0) {
    for (const match of String(message).toLowerCase().matchAll(PAIRED_ADDRESS)) {
      const relation = ADDRESS_RELATION[match[1] ?? match[2]];
      if (relation && !hits.some(hit => hit.relation === relation)) hits.push({ memberId: members.find(member => member.relation === relation)?.id ?? null, relation, matchedBy: 'relation_word' });
    }
  }
  const several = relation => members.filter(member => member.relation === relation);
  if (resolved?.ambiguous === true) {
    const relations = new Set(hits.filter(hit => hit.memberId === null && several(hit.relation).length > 1).map(hit => hit.relation));
    if (hits.length === 0 || relations.size === 0) {
      const group = /\bin[\s-]*laws\b/i.test(text) ? ['in_law'] : /\bchildren\b|\bkids\b/i.test(text) ? ['son', 'daughter'] : /\bsiblings\b/i.test(text) ? ['sibling'] : ['mother', 'father'];
      return { kind: 'ask', candidateIds: members.filter(member => group.includes(member.relation)).map(member => member.id) };
    }
    return { kind: 'ask', candidateIds: members.filter(member => relations.has(member.relation)).map(member => member.id) };
  }
  if (hits.length === 0 && GROUP_PATTERN.test(text)) return { kind: 'ask', candidateIds: members.filter(member => ['mother', 'father'].includes(member.relation)).map(member => member.id) };
  if (hits.length > 0) return { kind: 'targets', targets: hits.map(hit => ({ memberId: hit.memberId, relation: hit.relation })), conditionKeys, conditionAsked };
  if (SELF_PATTERN.test(text)) {
    const self = members.find(member => member.relation === 'self');
    return self ? { kind: 'targets', targets: [{ memberId: self.id, relation: 'self' }], conditionKeys, conditionAsked } : null;
  }
  if (EVERYONE_PATTERN.test(text)) return conditionKeys.length > 0 ? { kind: 'condition_all', conditionKeys } : listedAsked ? { kind: 'everyone', conditionKeys, conditionAsked } : null;
  return null;
}

// ---- Answer ------------------------------------------------------------------------------------------------------------------------------

export const labelOfRelation = relation => RELATION_LABELS[relation] ?? RELATION_LABELS.other;
const labelOf = relation => RELATION_LABELS[relation] ?? RELATION_LABELS.other;
const who = member => `${labelOf(member.relation)} (${member.name})`;
const isConfirmedRow = row => row.state === 'confirmed' && typeof row.memberId === 'string';
const CONDITION_KINDS = new Set(['pre_existing_disease', 'prior_condition']);

// The conditions of one member: what the schedule lists for the member and what the owner declared. A condition is "listed" when the schedule row
// names it; a declaration for the same condition carries the insurer check. Two spellings of one condition meet through conditionKeyOf.
// `disputeFacts` are the current listed_condition_disputed rows: a listed label the person says does not apply carries `disputed` (the fact id),
// so the line shows both the schedule's listing and the person's statement and the PED rule answers `conflicting`.
function conditionsOf(member, { rows, declarations, disputeFacts = [] }) {
  const byKey = new Map();
  const entry = (label) => {
    const key = conditionKeyOf(label);
    if (!byKey.has(key)) byKey.set(key, { key, label: String(label).trim(), listedRow: null, declaration: null, disputedFactId: null });
    return byKey.get(key);
  };
  for (const row of rows.filter(item => isConfirmedRow(item) && item.memberId === member.id)) {
    // Fail closed: a row with no holding cannot say which holding a dispute belongs to, so it takes none.
    const dispute = typeof row.holdingId === 'string' ? disputesByMember(disputeFacts, { holdingId: row.holdingId }).get(member.id) : undefined;
    for (const label of row.listedConditions?.raw ?? []) {
      const condition = entry(label);
      condition.listedRow ??= row;
      // One entry merges the same condition across holdings, and its line cites the first row: only that row's own holding's dispute applies.
      if (condition.listedRow === row && dispute && isDisputedLabel(label, dispute.ids)) condition.disputedFactId ??= dispute.factId;
    }
  }
  for (const declaration of declarations.filter(item => item.memberId === member.id && CONDITION_KINDS.has(item.kind) && typeof item.label === 'string' && item.label.trim() !== '')) {
    entry(declaration.label).declaration ??= declaration;
  }
  return [...byKey.values()];
}

function waitingPedOf(facts, holdingId) {
  const own = facts.filter(fact => fact.holdingId === holdingId || holdingId === null);
  const ped = own.find(fact => fact.factKey === 'waiting_ped');
  const start = own.find(fact => fact.factKey === 'start_date');
  const period = own.find(fact => fact.factKey === 'policy_period');
  const startIso = start?.value?.iso ?? period?.value?.startIso ?? null;
  return {
    waitingPed: Number.isInteger(ped?.value?.days) ? { days: ped.value.days, ...(Array.isArray(ped.value.original) ? { original: ped.value.original } : {}), factId: ped.sourceIds[0], status: ped.status } : null,
    coverStart: typeof startIso === 'string' ? { date: startIso, factId: (start ?? period).sourceIds[0], status: (start ?? period).status } : null,
  };
}

/**
 * Builds the member answer. Resolves { lines, actions, contacts, trace, ruleResults, conditions, kind } or null when the member table cannot answer
 * (no confirmed row at all: the setup was never done, so "not listed" would be a guess and the normal pipeline answers instead).
 *   members: [{ id, relation, name }]   rows: holding_members rows of the holdings in scope   declarations: the owner's declarations
 *   facts: the holdings' resolved facts (with holdingId)   today: ISO day
 */
export function buildMemberAnswer({ plan, members, rows, declarations, facts, today, disputeFacts = [] }) {
  if (!plan || !rows.some(isConfirmedRow)) return null;
  const lines = [];
  const actions = [];
  const ruleResults = [];
  const conditionList = [];
  const trace = { factIds: new Set(), chunkIds: new Set(), holdingIds: new Set() };
  const tableHolding = rows.find(isConfirmedRow)?.holdingId ?? null;
  const byId = new Map(members.map(member => [member.id, member]));
  let serial = 0;
  const add = (text, source, ids = {}) => { serial += 1; lines.push({ id: `member-answer:${serial}`, text, source, page: ids.page ?? null }); };

  const cite = (member, row, declaration) => {
    if (row) trace.chunkIds.add(`member:${member.id}`);
    if (declaration) trace.chunkIds.add(`decl:${declaration.id}`);
    if (!row && !declaration) trace.chunkIds.add(`member:${member.id}`);
  };
  const sourceOf = (row, declaration) => (row ? 'own_pdf' : declaration ? 'owner statement' : 'own_pdf');

  if (plan.kind === 'ask') {
    const candidates = plan.candidateIds.map(id => byId.get(id)).filter(Boolean);
    const names = candidates.map(who);
    add(names.length > 0 ? `Which one? ${names.join(' or ')}.` : 'Which one do you mean?', 'own_pdf');
    for (const member of candidates) { trace.chunkIds.add(`member:${member.id}`); if (actions.length < 3) actions.push({ kind: 'ask_followup', label: who(member) }); }
    if (candidates.length === 0 && tableHolding) trace.holdingIds.add(tableHolding);
    return finish('ask');
  }

  const listedLine = member => `${who(member)} ${member.relation === 'self' ? 'are' : 'is'} listed on this policy.`;
  const absentLine = relation => (relation === 'self' ? 'You are not listed on this policy.' : `No ${RELATION_WORD_FOR_ABSENT[relation] ?? relation.replace(/_/g, ' ')} is listed on this policy.`);

  // One standard condition line for one condition of one member.
  const conditionLine = (member, condition) => {
    const row = condition.listedRow;
    const declaration = condition.declaration;
    const holdingId = row?.holdingId ?? tableHolding;
    const { waitingPed, coverStart } = waitingPedOf(facts, holdingId);
    const result = pedWaitingFor({
      waitingPed, coverStart,
      insuredSince: typeof row?.insuredSince === 'string' ? { date: row.insuredSince, rowId: row.id } : null,
      declaration: { declaredToInsurer: declaration?.declaredToInsurer ?? null, listed: row !== null, declarationId: declaration?.id ?? `listed-${row?.id ?? 'none'}`, disputedListed: condition.disputedFactId !== null },
      today,
    });
    ruleResults.push(result);
    const days = result.values.find(item => item.kind === 'duration_days')?.value;
    const date = formatDay(result.coveredFrom);
    const baseWaiting = result.state === 'waiting' ? `PED wait ${waitText(waitingPed) ?? `${days} days`}, covered from ${date}`
      : result.state === 'served' ? `PED wait ended, covered since ${date}`
        : result.state === 'conflicting' ? (Number.isInteger(days) ? `if the insurer has it on record, PED wait ${waitText(waitingPed) ?? `${days} days`}` : 'waiting period depends on what the insurer has on record')
          : result.state === 'not_declared' ? 'not declared to the insurer' : 'waiting period not found';
    // FOR LEGAL REVIEW. A disputed condition always opens with the dispute, whatever the PED state, so it is never hidden or silently resolved.
    const phrase = condition.disputedFactId !== null ? `${DISPUTED_PREFIX}${baseWaiting}` : baseWaiting;
    if (condition.disputedFactId !== null) trace.factIds.add(condition.disputedFactId);
    for (const input of result.inputs) trace.factIds.add(input.factId);
    cite(member, row, declaration);
    conditionList.push({ kind: 'waiting_period', text: phrase, memberId: member.id, ruleResultId: result.ruleResultId });
    add(`${who(member)}: ${condition.label} - ${phrase}.`, sourceOf(row, declaration), { page: row?.page });
  };

  const conditionLinesFor = (member, conditionKeys, conditionAsked) => {
    const own = conditionsOf(member, { rows, declarations, disputeFacts });
    const wanted = conditionKeys.length > 0 ? own.filter(condition => conditionKeys.includes(condition.key)) : own;
    if (wanted.length === 0) {
      cite(member, rows.find(row => isConfirmedRow(row) && row.memberId === member.id) ?? null, null);
      if (conditionKeys.length > 0) add(`${who(member)}: ${CONDITION_GROUPS.find(group => group.key === conditionKeys[0]).name} - not listed or declared.`, 'own_pdf');
      else add(`${who(member)}: no pre-existing condition listed or declared.`, 'own_pdf');
      return;
    }
    for (const condition of wanted) conditionLine(member, condition);
  };

  if (plan.kind === 'condition_all') {
    const found = members.filter(member => conditionsOf(member, { rows, declarations, disputeFacts }).some(condition => plan.conditionKeys.includes(condition.key)));
    if (found.length === 0) {
      add(`${CONDITION_GROUPS.find(group => group.key === plan.conditionKeys[0]).name} is not listed or declared for anyone on this policy.`, 'own_pdf');
      if (tableHolding) trace.holdingIds.add(tableHolding);
    } else for (const member of found) conditionLinesFor(member, plan.conditionKeys, true);
    return finish('condition_all');
  }

  if (plan.kind === 'everyone') {
    const listed = members.filter(member => rows.some(row => isConfirmedRow(row) && row.memberId === member.id));
    add(`${listed.length} ${listed.length === 1 ? 'person is' : 'people are'} listed on this policy.`, 'own_pdf');
    if (tableHolding) trace.holdingIds.add(tableHolding);
    for (const member of listed) { add(who(member), 'own_pdf'); trace.chunkIds.add(`member:${member.id}`); }
    return finish('everyone');
  }

  // targets: one answer per resolved relation or name, in question order.
  const targets = plan.targets.filter((target, index, all) => all.findIndex(other => other.memberId === target.memberId && other.relation === target.relation) === index);
  const present = [];
  const body = [];
  for (const target of targets) {
    const member = target.memberId ? byId.get(target.memberId) : null;
    if (!member) { body.push({ text: absentLine(target.relation), source: 'own_pdf' }); if (tableHolding) trace.holdingIds.add(tableHolding); continue; }
    present.push(member);
    body.push({ member });
  }
  const standard = [];
  for (const item of body) {
    if (!item.member) { standard.push(() => add(item.text, item.source)); continue; }
    standard.push(() => {
      const member = item.member;
      if (plan.conditionAsked) { conditionLinesFor(member, plan.conditionKeys, plan.conditionAsked); return; }
      const row = rows.find(candidate => isConfirmedRow(candidate) && candidate.memberId === member.id) ?? null;
      cite(member, row, null);
      add(row ? listedLine(member) : `${who(member)} ${member.relation === 'self' ? 'are' : 'is'} not listed on this policy.`, 'own_pdf', { page: row?.page });
    });
  }
  // Two or more people asked about without a condition: one headline for all of them, then one standard line each.
  if (!plan.conditionAsked && targets.length >= 2 && present.length === targets.length) {
    const names = present.map(who);
    const joined = `${names.slice(0, -1).join(', ')} and ${names.at(-1)} are listed on this policy.`;
    add(joined.length <= MAX_HEADLINE ? joined : `${present.length} people are listed on this policy.`, 'own_pdf');
  }
  for (const run of standard) run();
  return finish('targets');

  function finish(kind) {
    if (lines.length === 0) return null;
    return {
      kind, intent: 'member', lines, actions, contacts: {}, ruleResults, conditions: conditionList,
      trace: { factIds: [...trace.factIds], chunkIds: [...trace.chunkIds], holdingIds: [...trace.holdingIds] },
    };
  }
}

// #393 F1: "who is covered" before the owner has confirmed anyone. The schedule rows read from the upload (state 'read') are listed by their printed
// relation and page only (never the printed name: an undecided name stays out of chat), labelled as not yet confirmed, with the setup nudge.
// No row at all: one fixed line. Null when a confirmed row exists (the member table answers that) or every row is not_on_policy.
export const PRINTED_MEMBERS_NUDGE = 'Confirm who is covered in your policy setup.'; // FOR LEGAL REVIEW
export const NO_MEMBERS_READ_LINE = 'The list of people covered has not been read from your policy schedule yet.'; // FOR LEGAL REVIEW
export function buildPrintedMembersAnswer({ rows = [] } = {}) {
  if (rows.some(isConfirmedRow)) return null;
  const printed = rows.filter(row => row.state === 'read');
  if (rows.length > 0 && printed.length === 0) return null;
  const lines = [];
  let serial = 0;
  const add = (text, page = null) => { serial += 1; lines.push({ id: `member-answer:${serial}`, text, source: 'own_pdf', page }); };
  const holdingIds = [...new Set(rows.map(row => row.holdingId).filter(Boolean))];
  if (printed.length === 0) { add(NO_MEMBERS_READ_LINE); add(PRINTED_MEMBERS_NUDGE); }
  else {
    add(`Your policy schedule lists ${printed.length} ${printed.length === 1 ? 'person' : 'people'}, not yet confirmed by you.`); // FOR LEGAL REVIEW
    // FOR LEGAL REVIEW: the relation label and page line.
    for (const row of printed) add(`${row.relationPrinted ? labelOfRelation(row.relationPrinted) : 'Person'}${Number.isInteger(row.page) ? `, page ${row.page}` : ''}`, Number.isInteger(row.page) ? row.page : null);
    add(PRINTED_MEMBERS_NUDGE);
  }
  return { kind: 'printed', intent: 'member', lines, actions: [], contacts: {}, ruleResults: [], conditions: [], trace: { factIds: [], chunkIds: ['member-table'], holdingIds } };
}
