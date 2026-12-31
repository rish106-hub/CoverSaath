// PED context for chat (S7): joins the printed and declared conditions of every insured member with the policy's waiting-period facts and
// writes the code-owned block that follows a disease or case answer. Pure join and wording, no I/O, no model call.
// Why it exists: "Papa ko diabetes hai, foot ulcer ka admission covered hai?" is a disease question about one family member, but the member-table
// path answers only questions made of member words, so the pre-existing disease (PED) wait was never applied to the right person. This block
// names each relevant member, says what the policy schedule and the owner's setup answers hold, and gives the PED date from the same rule the
// setup summary uses (pedWaitingFor). A condition nobody listed or declared gets both cases (started before or after the policy start) and a
// fixed line about declaring it, because code cannot know when it began.
// Lives in the service layer, like listed-disputes-join.js: the join needs holding setup (condition ids, disputes) and policy members (printed-label
// reader), and features never import each other.
// Verdict rule: every per-line rule result is handed to the card as `unknown`; the only decided result is the turn rule. It is `depends`, except
// the #736 case: a plain "is it covered now" question where every line is a known condition still inside its wait (ped-lead.js P5). Then it is
// `not_covered` and `leadLines` hold the reason with the covered-from date, which the chat service shows instead of the body. Guard C9 still
// downgrades it to Depends when its inputs are unverified.
// FOR LEGAL REVIEW: every sentence below that is shown to the person. Wording is policy voice: never "you have", "diagnosed", "suffers from",
// and never an outcome promise.

import { pedWaitingFor } from '../../features/insurance-rules/index.js';
import { admissionIllnessWords } from '../../features/insurance-rules/admission-focus.js';
import { waitText } from '../../features/insurance-rules/ped-waiting.js';
import { PED_NO_LEAD_MIN_DAYS, pedNoLeadBlocked } from '../../features/insurance-rules/ped-lead.js';
import { chronicConditionIdsIn, pedUnknownCases } from '../../features/insurance-rules/ped-unknown.js';
import { conditionLinkedToQuestion, conditionNamedInQuestion, messageNegated } from '../../features/insurance-rules/condition-link.js';
import { listedItemKey, parseListedConditions } from '../../features/policy-members/index.js';
import { CONDITIONS, CONDITION_LABELS } from '../../contracts/holding-setup.js';
import { formatDay, labelOfRelation } from './member-answer.js';
import { disputesByMember } from './listed-disputes-join.js';

export const PED_BLOCK_HEADING = 'What we know about this illness on your policy:'; // FOR LEGAL REVIEW
export const PED_NOT_DECLARED_LINE = 'If this condition was not declared when the policy was bought, the insurer can reject the claim.'; // owner wording, FOR LEGAL REVIEW
export const PED_SETUP_NUDGE_LINE = 'Finish setup so answers can use the conditions printed on your policy and the ones you tell us.'; // FOR LEGAL REVIEW
export const PED_TRACE_ID = 'ped-context';

const MAX_CONDITION_LINES = 3;
const DISPUTED_PREFIX = 'listed on the policy schedule, but you said it does not apply - ';
const CONDITION_KINDS = new Set(['pre_existing_disease', 'prior_condition']);
// Same statuses setup reads (holding-setup-service.js): a fact the model only suggested or a conflicting one never sets a date.
const USABLE_FACT_STATUSES = new Set(['extracted_unverified', 'user_confirmed', 'reviewed_reference']);

const isConfirmedRow = row => row?.state === 'confirmed' && typeof row.memberId === 'string';
const words = text => String(text ?? '').normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

// The policy facts of one holding that may carry a date: usable status and not in conflict.
function policyTermsOf(facts, holdingId, conflictKeys) {
  const own = (Array.isArray(facts) ? facts : []).filter(fact => fact.holdingId === holdingId && USABLE_FACT_STATUSES.has(fact.status) && !conflictKeys.has(fact.factKey));
  const find = key => own.find(fact => fact.factKey === key);
  const ped = find('waiting_ped');
  const initial = find('waiting_initial');
  const start = find('start_date');
  const period = find('policy_period');
  const startIso = start?.value?.iso ?? period?.value?.startIso ?? null;
  const asDays = fact => (Number.isInteger(fact?.value?.days) && fact.value.days >= 0 ? { days: fact.value.days, ...(Array.isArray(fact.value.original) ? { original: fact.value.original } : {}), factId: fact.sourceIds?.[0], status: fact.status } : null);
  return {
    waitingPed: asDays(ped),
    waitingInitial: asDays(initial),
    coverStart: typeof startIso === 'string' ? { date: startIso, factId: (start ?? period).sourceIds?.[0], status: (start ?? period).status } : null,
  };
}

// Exported for the claim-input service (#501 T3), which reads the same join; no behaviour change.
// The conditions of one member, keyed by setup condition id (or "other:<label>"). Printed wins over declared: a condition on the schedule is
// `listedRow`; a declaration for the same condition adds the insurer check.
export function conditionsOfMember(memberId, { rows, declarations, disputeFacts }) {
  const byKey = new Map();
  const entry = (id, label) => {
    const key = id === 'other' ? `other:${words(label).join(' ')}` : id;
    if (!byKey.has(key)) byKey.set(key, { key, id, label: id === 'other' ? String(label).trim() : (CONDITION_LABELS[id] ?? id), listedRow: null, declaration: null, disputedFactId: null });
    return byKey.get(key);
  };
  for (const row of rows.filter(item => isConfirmedRow(item) && item.memberId === memberId)) {
    const dispute = typeof row.holdingId === 'string' ? disputesByMember(disputeFacts, { holdingId: row.holdingId }).get(memberId) : undefined;
    const mark = (condition) => {
      condition.listedRow ??= row;
      // A keyed dispute (#504) names one unknown printed item as "other:<words>"; a legacy dispute names the bare id.
      const disputed = dispute?.ids.has(condition.id) || (condition.id === 'other' && dispute?.ids.has(listedItemKey(condition.label)));
      if (condition.listedRow === row && disputed) condition.disputedFactId ??= dispute.factId;
    };
    const covered = new Set();
    for (const raw of row.listedConditions?.raw ?? []) {
      for (const id of parseListedConditions(raw).ids) {
        const condition = entry(id, raw);
        if (!covered.has(condition.key)) condition.label = id === 'other' ? String(raw).trim() : raw;
        covered.add(condition.key);
        mark(condition);
      }
    }
    for (const id of row.listedConditions?.ids ?? []) if (id !== 'other' && CONDITIONS.includes(id) && !covered.has(id)) mark(entry(id, ''));
  }
  for (const declaration of declarations.filter(item => item.memberId === memberId && CONDITION_KINDS.has(item.kind) && typeof item.label === 'string' && item.label.trim() !== '')) {
    const ids = CONDITIONS.includes(declaration.label) ? [declaration.label] : parseListedConditions(declaration.label).ids;
    for (const id of ids) entry(id, declaration.label).declaration ??= declaration;
  }
  return [...byKey.values()];
}

// Day arithmetic for the unknown case: the member's own insured-since date first, else the holding's cover start.
function twoCaseText(result, waitingPed = null) {
  const { startDay, pedEnd, initialEnd, pedDays, initialDays } = result;
  if (startDay === null) {
    const ped = `the pre-existing disease wait${pedDays !== null ? ` of ${waitText(waitingPed) ?? `${pedDays} days`}` : ''} applies`;
    const initial = `the initial waiting period${initialDays !== null ? ` of ${initialDays} days` : ''} applies`;
    return `If it started before the policy start date, ${ped}. If it started after, ${initial}; other waiting periods in the policy may still apply.`;
  }
  const first = pedEnd !== null
    ? `If it started before ${formatDay(startDay)}, the pre-existing disease wait applies: covered from ${formatDay(pedEnd)}.`
    : `If it started before ${formatDay(startDay)}, the pre-existing disease wait applies; its length was not found in your policy.`;
  // The after-case always names other waits: a specific-disease wait (cataract, hernia, ...) or an unknown initial wait can still apply.
  const second = initialEnd !== null
    ? `If it started after, the initial waiting period applies: covered from ${formatDay(initialEnd)}; other waiting periods in the policy may still apply.`
    : 'If it started after, the initial waiting period applies; other waiting periods in the policy may still apply.';
  return `${first} ${second}`;
}

const DAY_MS = 86_400_000;
const dayNumber = iso => (/^\d{4}-\d{2}-\d{2}$/.test(String(iso ?? '')) ? Date.parse(`${iso}T00:00:00Z`) / DAY_MS : null);

function dedupeInputs(inputs) {
  const seen = new Set();
  return inputs.filter(input => (seen.has(input.factId) ? false : seen.add(input.factId)));
}

/**
 * @returns {null | { lines, evidence, conditions, lineRules, turnRule, leadLines, kind, trace }}
 *   members: [{ id, relation, names }]   rows: holding_members rows of holdingIds   declarations: owner declarations   disputeFacts: current dispute facts
 *   facts: resolved facts with holdingId   conflictKeys: Set of fact keys in conflict   today: ISO day
 */
export function buildPedContext({ message, resolved, members = [], rows = [], declarations = [], disputeFacts = [], facts = [], conflictKeys = new Set(), holdingIds = [], today, tags = new Map() } = {}) {
  const hits = Array.isArray(resolved?.hits) ? resolved.hits : [];
  // R12: a relation word that no household member has ("bhai" with no sibling) must not invent a person.
  if (hits.length > 0 && hits.every(hit => hit.memberId === null) && !hits.some(hit => members.some(member => member.relation === hit.relation))) return null;

  const confirmedIds = new Set(rows.filter(isConfirmedRow).map(row => row.memberId));
  const byId = new Map(members.map(member => [member.id, member]));
  const conditionsByMember = new Map(members.filter(member => confirmedIds.has(member.id)).map(member => [member.id, conditionsOfMember(member.id, { rows, declarations, disputeFacts })]));

  // Questions words -> setup ids; a free-text ("other") condition matches when all its words of 4+ letters appear in the question, or when condition-link.js links its label to a related question word (eye -> cataract).
  const questionWords = new Set(words(message));
  const asked = chronicConditionIdsIn(message).map(id => ({ key: id, id, label: CONDITION_LABELS[id], strict: !messageNegated(message) }));
  for (const list of conditionsByMember.values()) {
    for (const condition of list) {
      const significant = words(condition.label).filter(word => word.length >= 4);
      if (condition.id === 'other' && ((significant.length > 0 && significant.every(word => questionWords.has(word))) || conditionLinkedToQuestion(condition.label, message)) && !asked.some(item => item.key === condition.key)) asked.push({ key: condition.key, id: 'other', label: condition.label, strict: (significant.length > 0 && significant.every(word => questionWords.has(word)) && !messageNegated(message)) || conditionNamedInQuestion(condition.label, message) });
    }
  }
  const has = (memberId, key) => (conditionsByMember.get(memberId) ?? []).find(condition => condition.key === key) ?? null;

  const named = [];
  for (const hit of hits) if (typeof hit.memberId === 'string' && confirmedIds.has(hit.memberId) && !named.includes(hit.memberId)) named.push(hit.memberId);
  const ambiguousRelations = new Set(hits.filter(hit => hit.memberId === null).map(hit => hit.relation));
  const ambiguousCandidates = resolved?.ambiguous === true
    ? members.filter(member => confirmedIds.has(member.id) && ambiguousRelations.has(member.relation)).map(member => member.id) : [];

  const lines = [];
  const lineRules = [];
  const conditionItems = [];
  const trace = { memberIds: new Set(), holdingIds: new Set(), factIds: new Set(), chunkIds: new Set([PED_TRACE_ID]) };
  const flags = { unknown: false, known: false, notServed: false, needsLegal: false };
  // One entry per known condition line: what the #736 No lead needs (state, date, label, whether the schedule prints it).
  const knownLines = [];
  let conditionLineCount = 0;
  let serial = 0;
  const whose = holdingId => (tags.has(holdingId) ? `${tags.get(holdingId)}: ` : '');
  const addLine = (text, extra = {}) => { serial += 1; const line = { id: `${PED_TRACE_ID}:${serial}`, text: `${whose(extra.holdingId)}${text}`, page: extra.page ?? null, holdingId: extra.holdingId ?? null }; lines.push(line); return line; };
  const holdingOfRow = row => row?.holdingId ?? holdingIds[0] ?? null;
  const who = member => `${labelOfRelation(member.relation)} (${member.names?.[0] ?? ''})`;
  const rememberMember = (member, row, declaration) => {
    trace.memberIds.add(member.id);
    trace.chunkIds.add(`member:${member.id}`);
    if (declaration) trace.chunkIds.add(`decl:${declaration.id}`);
    if (row?.holdingId) trace.holdingIds.add(row.holdingId);
  };
  const noteInputs = result => { for (const input of result.inputs ?? []) if (input.factId) trace.factIds.add(input.factId); };
  const asUnknown = result => ({ ...result, verdict: 'unknown' });

  const knownLine = (member, condition, strict = false) => {
    const row = condition.listedRow ?? rows.find(item => isConfirmedRow(item) && item.memberId === member.id) ?? null;
    const terms = policyTermsOf(facts, holdingOfRow(row), conflictKeys);
    const declaration = condition.declaration;
    const result = pedWaitingFor({
      waitingPed: terms.waitingPed, coverStart: terms.coverStart,
      insuredSince: typeof row?.insuredSince === 'string' ? { date: row.insuredSince, rowId: row.id } : null,
      declaration: { declaredToInsurer: declaration?.declaredToInsurer ?? null, listed: condition.listedRow !== null, declarationId: declaration?.id ?? `listed-${row?.id ?? 'none'}`, disputedListed: condition.disputedFactId !== null },
      today,
    });
    const days = result.values.find(item => item.kind === 'duration_days')?.value;
    const date = formatDay(result.coveredFrom);
    let phrase;
    if (result.state === 'waiting') phrase = `PED wait ${waitText(terms.waitingPed) ?? `${days} days`}, covered from ${date}`;
    else if (result.state === 'served') phrase = `PED wait ended, covered since ${date}`;
    else if (result.state === 'conflicting') phrase = Number.isInteger(days) ? `if the insurer has it on record, PED wait ${waitText(terms.waitingPed) ?? `${days} days`}` : 'waiting period depends on what the insurer has on record';
    else if (result.state === 'not_declared') phrase = 'not declared to the insurer';
    else if (terms.waitingPed !== null && terms.coverStart === null && typeof row?.insuredSince !== 'string') phrase = `PED wait ${waitText(terms.waitingPed) ?? `${terms.waitingPed.days} days`} from the policy start date, which was not found`;
    else phrase = 'waiting period not found';
    if (condition.disputedFactId !== null) { phrase = `${DISPUTED_PREFIX}${phrase}`; trace.factIds.add(condition.disputedFactId); }
    noteInputs(result);
    rememberMember(member, row, declaration);
    const line = addLine(`${who(member)}: ${condition.label} - ${phrase}.`, { page: row?.page, holdingId: row?.holdingId });
    conditionItems.push({ kind: 'waiting_period', text: phrase, ref: line.id, ruleResultId: result.ruleResultId });
    lineRules.push({ result, asUnknown: asUnknown(result) });
    knownLines.push({ strict, result, label: condition.label, listed: condition.listedRow !== null, who: `${whose(row?.holdingId)}${who(member)}` });
    flags.known = true;
    if (result.state !== 'served') flags.notServed = true;
    if (result.state === 'not_declared') flags.needsLegal = true;
    conditionLineCount += 1;
  };

  const twoCaseLine = ({ key, holdingId, startDate, startFact }) => {
    const terms = policyTermsOf(facts, holdingId, conflictKeys);
    const start = startDate ? { date: startDate, factId: startFact?.factId, status: startFact?.status } : null;
    const result = pedUnknownCases({ waitingPed: terms.waitingPed, waitingInitial: terms.waitingInitial, start, key });
    noteInputs(result);
    const line = addLine(twoCaseText(result, terms.waitingPed), { holdingId });
    lineRules.push({ result, asUnknown: asUnknown(result) });
    flags.notServed = true;
    return { line, result };
  };
  const startOf = (row, holdingId) => {
    const terms = policyTermsOf(facts, holdingId, conflictKeys);
    if (typeof row?.insuredSince === 'string') return { startDate: row.insuredSince, startFact: null };
    return { startDate: terms.coverStart?.date ?? null, startFact: terms.coverStart };
  };

  const unknownLine = (member, condition) => {
    const row = condition.row ?? rows.find(item => isConfirmedRow(item) && item.memberId === member.id) ?? null;
    const holdingId = holdingOfRow(row);
    rememberMember(member, row, condition.declaration ?? null);
    const text = condition.notSure
      ? `${who(member)}: ${condition.label} - you were not sure it was declared to the insurer.`
      : `${who(member)}: ${condition.label} - not listed on the policy schedule or declared in setup.`;
    const line = addLine(text, { page: row?.page, holdingId: row?.holdingId });
    const { startDate, startFact } = startOf(row, holdingId);
    const { result } = twoCaseLine({ key: `${member.id}:${condition.key}`, holdingId, startDate, startFact });
    conditionItems.push({ kind: 'waiting_period', text: condition.notSure ? 'you were not sure it was declared to the insurer' : 'not listed on the policy schedule or declared in setup', ref: line.id, ruleResultId: result.ruleResultId });
    flags.unknown = true;
    flags.needsLegal = true;
    conditionLineCount += 1;
  };

  const diseaseAsked = asked.length > 0;
  let informational = false;
  addLine(PED_BLOCK_HEADING);

  if (diseaseAsked) {
    const targets = [...named];
    for (const id of ambiguousCandidates) if (!targets.includes(id) && asked.some(item => has(id, item.key))) targets.push(id);
    if (named.length === 0 && ambiguousCandidates.length === 0) {
      for (const member of members) if (confirmedIds.has(member.id) && asked.some(item => has(member.id, item.key))) targets.push(member.id);
    }
    outer: for (const memberId of targets) {
      const member = byId.get(memberId);
      for (const item of asked) {
        if (conditionLineCount >= MAX_CONDITION_LINES) break outer;
        const condition = has(memberId, item.key);
        if (condition === null) { unknownLine(member, { key: item.key, label: item.label }); continue; }
        // Declared, not listed, and the person was not sure the insurer was told: no wait can be applied, so both cases are shown.
        if (condition.listedRow === null && condition.declaration && (condition.declaration.declaredToInsurer ?? null) === null) unknownLine(member, { key: item.key, label: condition.label, declaration: condition.declaration, notSure: true });
        else knownLine(member, condition, item.strict === true);
      }
    }
    if (conditionLineCount === 0) {
      // Nobody on the policy has it (or no member is confirmed): one unnamed line. The cover start is used only when the household has one holding.
      const item = asked[0];
      addLine(`${item.label} is not listed on the policy schedule or declared in setup for anyone on this policy.`);
      const holdingId = holdingIds.length === 1 ? holdingIds[0] : (holdingIds[0] ?? null);
      const startDate = holdingIds.length === 1 ? (policyTermsOf(facts, holdingIds[0], conflictKeys).coverStart?.date ?? null) : null;
      const startFact = holdingIds.length === 1 ? policyTermsOf(facts, holdingIds[0], conflictKeys).coverStart : null;
      const { result } = twoCaseLine({ key: `unnamed:${item.key}`, holdingId, startDate, startFact });
      conditionItems.push({ kind: 'waiting_period', text: 'not listed on the policy schedule or declared in setup', ref: lines.at(-2).id, ruleResultId: result.ruleResultId });
      for (const id of holdingIds.slice(0, 1)) trace.holdingIds.add(id);
      flags.unknown = true;
      flags.needsLegal = true;
      conditionLineCount += 1;
    }
  } else if (named.length > 0 && admissionIllnessWords(message).length === 0) {
    informational = true;
    outerInfo: for (const memberId of named) {
      for (const condition of conditionsByMember.get(memberId) ?? []) {
        if (conditionLineCount >= MAX_CONDITION_LINES) break outerInfo;
        knownLine(byId.get(memberId), condition);
      }
    }
    if (conditionLineCount === 0) return null;
  } else return null;

  if (flags.needsLegal) {
    addLine(PED_NOT_DECLARED_LINE);
    const unfinished = rows.some(row => row.state === 'read' || (isConfirmedRow(row) && !row.conditionsAnsweredAt));
    if (unfinished) addLine(PED_SETUP_NUDGE_LINE);
  }

  const results = lineRules.map(item => item.result);
  // #736 (P5): the No needs a disease question, only known lines, every one still waiting with its date more than PED_NO_LEAD_MIN_DAYS away, and a
  // question that names no later date, accident or other illness. Any miss keeps Depends.
  const todayDay = dayNumber(today);
  const noLead = !informational && diseaseAsked && flags.known && !flags.unknown && knownLines.length > 0 && todayDay !== null
    && knownLines.every(line => line.strict && line.result.state === 'waiting' && dayNumber(line.result.coveredFrom) !== null && dayNumber(line.result.coveredFrom) - todayDay > PED_NO_LEAD_MIN_DAYS)
    && !pedNoLeadBlocked(message, knownLines.map(line => line.label));
  const leadLines = noLead
    ? knownLines.map(line => `${line.who}: ${line.label} ${line.listed ? 'is listed on your policy schedule' : 'was declared to the insurer'} as a pre-existing condition. Its waiting period has not ended: cover for it starts on ${formatDay(line.result.coveredFrom)}.`) // FOR LEGAL REVIEW
    : [];
  const turnRule = !informational && flags.notServed
    ? {
      ruleResultId: 'ped_context:turn', verdict: noLead ? 'not_covered' : 'depends',
      values: results.flatMap(result => result.values),
      inputs: dedupeInputs(results.flatMap(result => result.inputs ?? [])),
    } : null;
  const kind = informational ? 'informational' : flags.known && flags.unknown ? 'mixed' : flags.unknown ? 'unknown' : 'known';
  return {
    lines: lines.map(line => ({ id: line.id, text: line.text })),
    evidence: lines.map(line => ({ documentId: 'household-memory', page: line.page, ref: line.id, text: line.text, tier: 'user_declaration', holdingId: line.holdingId })),
    conditions: conditionItems,
    lineRules: lineRules.map(item => item.asUnknown),
    turnRule,
    leadLines,
    // Round 3 (C08): known lines still inside their PED wait (strict or loosely linked), so a named-procedure lead never shows an earlier date than this block.
    waiting: informational ? [] : knownLines.filter(line => line.result.state === 'waiting' && typeof line.result.coveredFrom === 'string')
      .map(line => ({ who: line.who, label: line.label, coveredFrom: line.result.coveredFrom, values: line.result.values ?? [], inputs: line.result.inputs ?? [] })),
    kind,
    conditionLines: conditionLineCount,
    trace: { memberIds: [...trace.memberIds], holdingIds: [...trace.holdingIds], factIds: [...trace.factIds], chunkIds: [...trace.chunkIds] },
  };
}
