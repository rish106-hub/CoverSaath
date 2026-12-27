// Claim-route input adapter (#503 T2): turns what chat already holds about a household (holding facts, member rows, declarations, the
// question text and any answers the user gave) into the scenario that routeClaim() takes, or into the ordered list of answers still missing.
// It exists so the route card is built only from complete inputs: a missing or conflicting value is listed, never defaulted or guessed.
// Pure: no I/O, no clock, no model call. The mapping table is design.md D3 of #503.

import { TREATMENT_CATEGORY } from './treatment-category.js';
import { extractNumbers } from '../chat-answer-guard/number-normaliser.js';
import { FAMILY_RELATION_WORDS } from './chat-intent.js';
import { CONDITION_LABELS } from '../../contracts/holding-setup.js';
import { CB_ON_CLAIM, CLAIM_COVER_KINDS, CLAIM_PRIORITIES, payoutOn, routeClaim, waitBlock } from './claim-route.js';
import { termKeyFor } from '../../contracts/policy-terms.js';
import { asksAboutIcu, readCaps } from './claim-route-caps.js';
import { OPEN_WAIT_KEY, SPOUSE_WORD, chainsPeople, firstUnproven, namesSomeoneBeside, namesSomeoneElse, plainWaitRow } from './claim-route-waits.js';
import { quoteHoldsValue } from './quote-holds-value.js';

// Closed, ordered list of the answers a route can be missing (design.md D3). Order inside one key follows the order of `holdingIds`.
export const MISSING_KEYS = Object.freeze([
  'member', 'treatment', 'bill', 'cover_kind', 'cashless_here', 'si_left', 'member_on_cover', 'cover_start',
  'doc_sum_insured', 'doc_ped_wait', 'doc_maternity_wait', 'doc_deductible', 'doc_conflict', 'ped_declared', 'cb_rule', 'cash_comfort', 'priority',
]);
// Listed in the questions card but never block a route: the engine has a rule for each (D1 money first, D2 no cash route without a comfort limit).
const NON_BLOCKING_KEYS = Object.freeze(['cash_comfort', 'priority']);
// Longer than any policy: a cover with this wait never pays, which is one of the two cases an open wait is tried with.
const NEVER_OVER_MONTHS = 1200;

// Holding kind (policy-holding-repository.js HOLDING_KINDS) to engine cover kind. `null` leaves the cover out: a critical-illness or other
// holding pays a fixed sum or something else, not an indemnity claim, so routing a bill over it would be wrong.
// `govt_scheme` is a holding kind that a parallel change adds; the key is pinned here so the adapter needs no edit when it lands.
export const HOLDING_KIND_TO_COVER_KIND = Object.freeze({
  retail_health: 'retail',
  group_health: 'group',
  top_up: 'top_up',
  govt_scheme: 'govt',
  critical_illness: null,
  other: null,
});

export { TREATMENT_CATEGORY };

// PROVISIONAL, same claims-expert review. Condition ids come from src/contracts/holding-setup.js; `other` has no category and is skipped.
export const CONDITION_CATEGORY = Object.freeze({
  diabetes: 'endocrine',
  thyroid: 'endocrine',
  heart_disease: 'cardiac',
  hypertension: 'cardiac',
  kidney: 'renal',
  cancer_history: 'cancer',
  asthma: 'respiratory',
  mental_health: 'mental_health',
  other: null,
});

const EMERGENCY_WORDS = /\b(?:emergency|urgent|accident|turant)\b/i;
export const CONDITION_DECLARATION_KINDS = Object.freeze(['pre_existing_disease', 'prior_condition']);
// Fact key to the engine term topic it can quote. One term per fact with a stored quote; the ref is `${holdingId}.t${n}`.
const TERM_TOPIC_BY_FACT_KEY = Object.freeze([
  ['sum_insured', 'sum_insured'],
  ['waiting_ped', 'ped_wait'],
  ['waiting_maternity', 'category_wait'],
  ['ncb_current', 'cumulative_bonus'],
  ['room_rent_limit', 'room_cap'],
  ['cashless_non_network', 'cashless'],
]);
const TERM_TEXT_MAX = 2000;

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const WORD_PATTERNS = Object.freeze(Object.entries(TREATMENT_CATEGORY).map(([category, words]) => [
  category,
  new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.map(escapeRegExp).join('|')})(?:s|es)?(?![\\p{L}\\p{N}])`, 'iu'),
]));
const LABEL_TO_CONDITION_ID = Object.freeze(Object.fromEntries(Object.entries(CONDITION_LABELS).map(([id, label]) => [label.toLowerCase(), id])));

const toRupees = (paise) => (Number.isFinite(paise) && paise >= 0 ? Math.floor(paise / 100) : null);

// Days to calendar months only when the conversion is exact (design.md D3): whole years first, then whole 30-day months.
function daysToMonths(days) {
  if (!Number.isInteger(days) || days < 0) return null;
  if (days === 0) return 0;
  if (days % 365 === 0) return (days / 365) * 12;
  if (days % 30 === 0) return days / 30;
  return null;
}

function categoriesInQuestion(message) {
  const text = String(message ?? '').normalize('NFKC');
  return WORD_PATTERNS.filter(([, pattern]) => pattern.test(text)).map(([category]) => category);
}

// The treatment words of one category in the question, longest first so "heart attack" is not also read as "heart".
function treatmentWordsInQuestion(message, category) {
  let text = String(message ?? '').normalize('NFKC').toLowerCase();
  const found = [];
  for (const word of [...(TREATMENT_CATEGORY[category] ?? [])].sort((a, b) => b.length - a.length)) {
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(word)}(?:s|es)?(?![\\p{L}\\p{N}])`, 'gu');
    if (!pattern.test(text)) continue;
    found.push(word);
    text = text.replace(pattern, ' ');
  }
  return found;
}

function categoryOfConditionLabel(label) {
  const clean = String(label ?? '').normalize('NFKC').trim().toLowerCase();
  if (!clean) return null;
  const id = LABEL_TO_CONDITION_ID[clean];
  if (id) return CONDITION_CATEGORY[id] ?? null;
  const hits = categoriesInQuestion(clean);
  return hits.length === 1 ? hits[0] : null;
}

// Holding member rows arrive as a Map or object keyed by holding id (rows or { members }), or as one flat list of rows that carry `holdingId`.
function rowsOf(memberRows, holdingId) {
  const raw = memberRows instanceof Map ? memberRows.get(holdingId)
    : Array.isArray(memberRows) ? memberRows.filter((row) => row?.holdingId === holdingId)
      : memberRows?.[holdingId];
  const list = Array.isArray(raw) ? raw : Array.isArray(raw?.members) ? raw.members : [];
  return list.filter((row) => row && typeof row === 'object');
}

// A usable fact: present and not under an open conflict. A conflicting fact counts as missing (never picked between).
function factReader({ facts, conflicts }) {
  const list = Array.isArray(facts) ? facts : [];
  const open = Array.isArray(conflicts) ? conflicts : [];
  return (holdingId, factKey) => {
    const conflicted = open.some((c) => c?.factKey === factKey && (c.holdingId == null || c.holdingId === holdingId));
    const fact = list.find((f) => f?.factKey === factKey && (f.holdingId == null || f.holdingId === holdingId));
    if (!fact) return { fact: null, usable: false };
    return { fact, usable: !conflicted && fact.status !== 'conflicting' && fact.value != null };
  };
}

// WHY: a stored zero is what an extractor also produces from "Nil applicable", a table cell, a condition or an age band, so a zero counts as read
// only when the whole quote is the item's label and a zero. Default deny: an extra warning is cheaper than a hidden charge, and listing the bad
// wordings instead kept letting new ones through.
const zeroOnlyQuote = (labels) => new RegExp(
  '^(?:(?:current|accrued|voluntary|compulsory|mandatory|aggregate|annual|base|policy|your|the|earned)[ \\t]+)*'
  + `(?:${labels})(?![\\p{L}\\p{N}])`
  + '(?:[ \\t]*\\((?:%|₹|rs\\.?|inr)\\)|[ \\t]+(?:percentage|percent|amount|rate|applicable|is|of)(?![\\p{L}\\p{N}]))*'
  + '[ \\t]*(?:[:=\\-–—][ \\t]*)?(?:(?:rs\\.?|inr|₹)[ \\t]*)?0(?:\\.0+)?'
  + '(?:[ \\t]*(?:%|/-|(?:percent|per cent|only|rs|inr)(?![\\p{L}\\p{N}])))*'
  + '[ \\t.]*$',
  'iu',
);
const ZERO_ONLY_QUOTE = Object.freeze({
  copay: zeroOnlyQuote('co-payment|co payment|copayment|co-pay|co pay|copay'),
  deductible: zeroOnlyQuote('deductible|excess'),
  bonus: zeroOnlyQuote('no-claim bonus|no claim bonus|cumulative bonus|ncb'),
});
const zeroPrinted = (item, quote) => typeof quote === 'string' && ZERO_ONLY_QUOTE[item].test(quote.normalize('NFKC').trim());

// A zero-day wait quoted with one of these words says the wait was not stated, not that there is none.
const WAIT_REFUSAL = /(?<![\p{L}\p{N}])(?:nil|na|n\/a|none|not\s+applicable|nahi)(?![\p{L}\p{N}])/iu;
// The only policy: a wait is "Nil" only when the whole row is the wait's label and the nil word, the same rule as a printed zero. Any other word ("NA for
// new members", "Nil except for cataract") limits the Nil, so it proves nothing.
const NIL_ROW = /^(?:(?:waiting|wait|period|for|of|the|initial|pre[-\s]*existing|diseases?|conditions?|illness(?:es)?|ailments?|ped|specific|specified|named|listed|procedures?|maternity|and|from\s+policy\s+start|before\s+maternity|benefits?)(?![\p{L}\p{N}])[\s\/(),:\-]*)+[:=|\-–—]?\s*(?:0\s*(?:days?|months?|years?)?\s*[,(]?\s*)?(?:nil|na|n\/a|none|not\s+applicable|nahi)\s*(?:days?|months?|years?)?\s*\)?\s*\.?$/iu;
// With more than one policy: the whole row says there is no wait. A condition or a named exception after it proves nothing, so the row must end there.
const WAIVED_ROW = /^(?:initial|maternity|specific(?:\s+(?:disease|illness)(?:es)?)?|specified\s+disease|pre[- ]?existing\s+diseases?|ped)\s+(?:waiting\s+period\s*[:=|\-–—]?\s*(?:0\s*(?:days?|months?|years?)?|waived(?:\s+off)?|no\s+waiting\s+period)|covered\s+from\s+day\s+(?:one|1))\s*\.?$/iu;

// WHY: every sub-limit fact of the holding is scanned, not just the first: a cataract limit says nothing about a knee claim.
function subLimitRead({ facts, conflicts }, holdingId, category) {
  const onHolding = (entry) => entry?.factKey === 'sub_limit' && (entry.holdingId == null || entry.holdingId === holdingId);
  if ((Array.isArray(conflicts) ? conflicts : []).some(onHolding)) return false;
  return (Array.isArray(facts) ? facts : []).some((fact) => onHolding(fact) && fact.status !== 'conflicting'
    // A zero or unreadable amount names no limit, so it must not silence the unread line.
    && Number.isFinite(fact.value?.amountMinor) && fact.value.amountMinor > 0
    && (!fact.scopeKey || termKeyFor('sub_limit', fact.scopeKey)?.termKey === `sublimit.${category}`));
}

function letterLabel(index) {
  return `Policy ${index < 26 ? String.fromCharCode(65 + index) : index + 1}`;
}

const KIND_LABEL = Object.freeze({
  group: 'your group cover',
  retail: 'your personal policy',
  top_up: 'your top-up',
  govt: 'the govt scheme',
});

// FOR LEGAL REVIEW: cover labels. Plan names are never read, so no sealed name reaches chat. A neutral letter stands in until the kind is known.
function buildLabels(holdingIds, kindByHolding, includedIds) {
  const kindCount = new Map();
  for (const id of includedIds) {
    const kind = kindByHolding.get(id);
    if (kind) kindCount.set(kind, (kindCount.get(kind) ?? 0) + 1);
  }
  const labels = new Map();
  holdingIds.forEach((id, index) => {
    if (!includedIds.includes(id)) return;
    const kind = kindByHolding.get(id);
    if (!kind) labels.set(id, letterLabel(index));
    else labels.set(id, kindCount.get(kind) > 1 ? `${KIND_LABEL[kind]} (${letterLabel(index)})` : KIND_LABEL[kind]);
  });
  return labels;
}

// The kind comes from the answers only while the holding row's kind is a hard-coded default (#501 replaces that). Either an engine cover
// kind or a holding kind is accepted so #501 can store the holding kind unchanged.
function resolveKind(raw) {
  if (CLAIM_COVER_KINDS.includes(raw)) return { kind: raw };
  if (typeof raw === 'string' && Object.hasOwn(HOLDING_KIND_TO_COVER_KIND, raw)) {
    const mapped = HOLDING_KIND_TO_COVER_KIND[raw];
    return mapped ? { kind: mapped } : { leftOut: true };
  }
  return { unknown: true };
}

// WHY: "my <treatment>" and "for me" name the asker as the patient, and the asker is the household's one `self` member. A bare "I" is only the
// speaker ("I want to know which policy...") and a bare "my bill" names no patient, so neither resolves; those still ask who it is for.
const escapeForRegExp = (phrase) => phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Maternity words are left out: in a two-adult household "my delivery" does not say which adult, so those ask "who" as before.
const SELF_TREATMENT_WORDS = [
  ...Object.entries(TREATMENT_CATEGORY).filter(([category]) => category !== 'maternity').flatMap(([, words]) => words).map((phrase) => `${escapeForRegExp(phrase)}(?:s|es)?`),
  'surgery', 'operation', 'treatment', 'admission', 'hospitalisation', 'hospitalization',
].sort((a, b) => b.length - a.length);
const SELF_PATIENT = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:for\\s+(?:me|myself)|(?:my|meri|mera|mere)(?:\\s+own)?(?:\\s+(?:emergency|planned|urgent))?\\s+(?:${SELF_TREATMENT_WORDS.join('|')}))(?![\\p{L}\\p{N}])`,
  'iu',
);

// The asker next to another named person ("my wife's surgery and my accident", "my wife and me"): two people.
const SELF_TOO = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:(?:my|meri|mera|mere)(?:\\s+own)?\\s+(?:${[...SELF_TREATMENT_WORDS, ...TREATMENT_CATEGORY.maternity.map(escapeForRegExp), 'accident'].join('|')})|(?:and|or|aur)\\s+(?:for\\s+)?(?:me|myself|mine)|(?:me|myself)\\s+(?:and|or|aur))(?![\\p{L}\\p{N}])`,
  'iu',
);

// WHY: "my <treatment>" names the asker only when no one else is mentioned anywhere in the message; any other person word or possessive
// ("my bypass for my spouse", "Sunita's bypass ... for my surgery") keeps today's "who is it for". Whole message, never per clause (fail-safe).
const OTHER_PERSON = new RegExp(
  `(?<![\\p{L}\\p{N}])(?:${FAMILY_RELATION_WORDS}|parents?|in-?laws?|spouse|sibling|relatives?|family|friend|colleague|nani|nana|dadi|dada)(?![\\p{L}\\p{N}])|[\\p{L}\\p{N}]'s(?![\\p{L}\\p{N}])`,
  'iu',
);

function patientIdOf({ resolved, members, message }) {
  const hits = Array.isArray(resolved?.hits) ? resolved.hits : [];
  const ids = [...new Set(hits.map((hit) => hit?.memberId).filter((id) => typeof id === 'string'))];
  const unresolvedHit = hits.some((hit) => hit?.memberId == null) || resolved?.ambiguous === true;
  if (ids.length === 1 && !unresolvedHit) return members.some((m) => m.id === ids[0]) ? ids[0] : null;
  // The only member is not the patient when the question names the asker and that member is somebody else.
  if (hits.length === 0 && members.length === 1 && (members[0].relation === 'self' || ![SELF_TOO, SELF_PATIENT].some((asker) => asker.test(String(message ?? ''))))) return members[0].id;
  if (hits.length === 0 && resolved?.ambiguous !== true && SELF_PATIENT.test(String(message ?? '')) && !OTHER_PERSON.test(String(message ?? ''))) {
    const selves = members.filter((m) => m.relation === 'self');
    if (selves.length === 1) return selves[0].id;
  }
  return null;
}

// "Spouse" and "parents" are not linked to a member by the resolver. They name nobody unknown when those members are confirmed on the policy.
// The "parents" of "grand-parents" stays.
const PARENT_WORD = /(?<![\p{L}\p{N}]|grand[\s-])parents?(?:['’]s?)?(?![\p{L}\p{N}])/giu;
function withoutCoveredWords(message, members, coveredIds) {
  const covered = (relation) => members.some((m) => m.relation === relation && coveredIds.includes(m.id));
  let text = String(message ?? '').normalize('NFKC');
  if (members.filter((m) => m.relation === 'spouse').length === 1 && covered('spouse')) text = text.replace(SPOUSE_WORD, ' ');
  if (covered('mother') && covered('father')) text = text.replace(PARENT_WORD, ' ');
  return text;
}

function conditionsOf({ memberId, holdingIds, memberRows, declarations }) {
  const out = [];
  const seen = new Set();
  // A condition listed on the policy schedule is known to the insurer, so it counts as declared; it wins over a declaration of the same category.
  for (const holdingId of holdingIds) {
    for (const row of rowsOf(memberRows, holdingId)) {
      if (row.memberId !== memberId || row.state === 'not_on_policy') continue;
      for (const id of Array.isArray(row.listedConditions?.ids) ? row.listedConditions.ids : []) {
        const category = CONDITION_CATEGORY[id] ?? null;
        if (category && !seen.has(category)) { seen.add(category); out.push({ category, declaredToInsurer: true }); }
      }
    }
  }
  for (const declaration of Array.isArray(declarations) ? declarations : []) {
    if (declaration?.memberId !== memberId || !CONDITION_DECLARATION_KINDS.includes(declaration.kind)) continue;
    const category = categoryOfConditionLabel(declaration.label);
    if (!category || seen.has(category)) continue;
    seen.add(category);
    out.push({ category, declaredToInsurer: typeof declaration.declaredToInsurer === 'boolean' ? declaration.declaredToInsurer : null });
  }
  return out;
}

/**
 * @returns {{kind:'scenario', scenario:object, asOf:string, wording:object[], labels:Map<string,string>, exclusionsRead:false}
 *   | {kind:'single_cover', holdingId:string, labels:Map<string,string>}
 *   | {kind:'needs_answers', missing:{key:string, coverId:string|null}[], labels:Map<string,string>}}
 */
export function buildClaimRouteScenario({
  holdingIds = [], facts = [], places = new Map(), conflicts = [], memberRows = null, declarations = [],
  members = [], resolved = null, message = '', answers = {}, scopedSubLimits = [], scopedWaits = [], waitsUnread = false, today,
}) {
  const answered = answers && typeof answers === 'object' ? answers : {};
  const read = factReader({ facts, conflicts });
  const missing = [];
  const need = (key, coverId = null) => missing.push({ key, coverId });

  // ---- the event: who, what, how much ----
  const matchedId = patientIdOf({ resolved, members, message });
  const selves = members.filter((m) => m.relation === 'self');
  const selfConfirmedOn = (holdingId) => selves.length === 1 && rowsOf(memberRows, holdingId).some((row) => row.state === 'confirmed' && row.memberId === selves[0].id);
  const selfToo = SELF_TOO.test(String(message ?? ''));
  // WHY: one matched person does not settle the patient while the question also names somebody else, or the asker. Both on the only policy is fine.
  const unclearPerson = matchedId !== null && (namesSomeoneElse({ patientId: matchedId, resolved, members, message, selfNamed: false })
    || (resolved?.hits?.length > 0 && members.find((m) => m.id === matchedId).relation !== 'self' && selfToo && !(holdingIds.length === 1 && selfConfirmedOn(holdingIds[0]))));
  const patientId = unclearPerson ? null : matchedId;
  if (patientId === null) need('member');
  const categories = categoriesInQuestion(message);
  const category = categories.length === 1 ? categories[0] : null;
  if (category === null) need('treatment');
  const billValues = [...new Set(extractNumbers(message).filter((n) => n.kind === 'money').map((n) => n.value))];
  const billInr = billValues.length === 1 ? toRupees(billValues[0]) : null;
  if (!(billInr > 0)) need('bill');

  // ---- who is insured on what, and their conditions ----
  const memberIds = members.map((m) => m.id);
  const engineMembers = members.map((m) => ({ id: m.id, conditions: conditionsOf({ memberId: m.id, holdingIds, memberRows, declarations }) }));
  const patient = engineMembers.find((m) => m.id === patientId) ?? null;
  const patientConditions = patient && category ? patient.conditions.filter((c) => c.category === category) : [];

  // ---- covers ----
  const kindByHolding = new Map();
  const includedIds = [];
  const covers = [];
  const amountRows = {};
  const wording = [];
  for (const holdingId of holdingIds) {
    const cover = answered.covers?.[holdingId] ?? {};
    const resolvedKind = resolveKind(cover.kind);
    if (resolvedKind.leftOut) continue;
    includedIds.push(holdingId);
    const kind = resolvedKind.kind ?? null;
    kindByHolding.set(holdingId, kind);
    // The stored waits and the stored answers are read together, so with more than one policy an unread wait is always behind this question.
    if (kind === null || (waitsUnread && holdingIds.length > 1)) need('cover_kind', holdingId);
    if (typeof cover.cashlessHere !== 'boolean') need('cashless_here', holdingId);
  }

  // Keys below are asked per cover, in holdingIds order inside each key (the final sort is stable).
  for (const holdingId of includedIds) {
    const cover = answered.covers?.[holdingId] ?? {};
    const kind = kindByHolding.get(holdingId);
    const sumInsured = read(holdingId, 'sum_insured');
    const sumInsuredInr = sumInsured.usable ? toRupees(sumInsured.fact.value.amountMinor) : null;
    if (sumInsuredInr === null) need('doc_sum_insured', holdingId);
    // Sum insured left this policy year is not on any document; it must be told. Above the sum insured it cannot be right, so it is asked again.
    const siLeftInr = Number.isInteger(cover.siLeftInr) && cover.siLeftInr >= 0 && (sumInsuredInr === null || cover.siLeftInr <= sumInsuredInr) ? cover.siLeftInr : null;
    if (siLeftInr === null) need('si_left', holdingId);

    const continuous = read(holdingId, 'continuous_coverage_since');
    const started = read(holdingId, 'start_date');
    // A present-but-conflicting continuous date is not replaced by the start date: that would be picking a reading for the user.
    const startFact = continuous.fact ? continuous : started;
    const coverStart = startFact.usable && /^\d{4}-\d{2}-\d{2}$/.test(startFact.fact.value.iso ?? '') ? startFact.fact.value.iso : null;
    if (coverStart === null) need('cover_start', holdingId);

    const quoteOf = (reading) => places?.get?.(reading.fact?.sourceIds?.[0])?.quote;
    const waitMonths = (reading) => {
      if (!reading.usable) return null;
      const { days } = reading.fact.value;
      if (days === 0 && WAIT_REFUSAL.test(String(quoteOf(reading) ?? '').normalize('NFKC'))) return null;
      return daysToMonths(days);
    };
    const ped = read(holdingId, 'waiting_ped');
    const pedMonths = waitMonths(ped);
    const pedRelevant = patientConditions.length > 0;
    if (pedRelevant && pedMonths === null) need('doc_ped_wait', holdingId);

    const deductible = read(holdingId, 'deductible');
    const deductibleInr = deductible.usable ? toRupees(deductible.fact.value.amountMinor) : null;
    const deductibleRead = deductibleInr !== null && (deductibleInr > 0 || zeroPrinted('deductible', quoteOf(deductible)));
    // A top-up pays only above its deductible, so an unread one blocks the route instead of adding a warning line.
    if (kind === 'top_up' && !deductibleRead) need('doc_deductible', holdingId);

    const ncb = read(holdingId, 'ncb_current');
    const bonusBp = ncb.usable && Number.isFinite(ncb.fact.value.bp) ? ncb.fact.value.bp : 0;
    const cumulativeBonusInr = sumInsuredInr === null ? 0 : Math.floor((sumInsuredInr * bonusBp) / 10000);
    const cbOnClaim = CB_ON_CLAIM.includes(cover.cbOnClaim) ? cover.cbOnClaim : null;
    if (cumulativeBonusInr > 0 && cbOnClaim === null) need('cb_rule', holdingId);

    const copay = read(holdingId, 'copay_percent');
    const roomCap = read(holdingId, 'room_rent_limit');
    // A present-but-conflicting limit must not fall back to the favourable default (no co-pay, no cap, no bonus loss): ask once per cover.
    // An absent or unprinted-zero limit keeps the same scenario value, but is named as unread on the card so it never passes for "none".
    if ([deductible, ncb, copay, roomCap].some((reading) => reading.fact != null && !reading.usable)) need('doc_conflict', holdingId);
    const maternity = read(holdingId, 'waiting_maternity');
    const maternityMonths = waitMonths(maternity);

    const rows = rowsOf(memberRows, holdingId);
    const onCover = [...new Set(rows.filter((row) => row.state === 'confirmed' && typeof row.memberId === 'string' && memberIds.includes(row.memberId)).map((row) => row.memberId))];
    // With no wait read the engine would let a maternity claim through on day one, so it is asked, never assumed to be nil. Maternity named
    // next to another treatment still counts. It is skipped only where the patient is not on the cover: an unconfirmed row may still be on it.
    // An unmatched person (read, not yet linked to a member) may be the patient, and a cover with no rows has not had its people read, so both ask.
    const mayCoverPatient = patientId === null || rows.length === 0 || rows.some((row) => row.state !== 'not_on_policy'
      && (row.memberId === patientId || (row.state === 'read' && row.memberId == null)));
    if (categories.includes('maternity') && maternityMonths === null && mayCoverPatient) {
      need('doc_maternity_wait', holdingId);
    }

    const terms = [];
    for (const [factKey, topic] of TERM_TOPIC_BY_FACT_KEY) {
      const { fact, usable } = read(holdingId, factKey);
      const place = usable ? places?.get?.(fact.sourceIds?.[0]) : null;
      const quote = typeof place?.quote === 'string' ? place.quote.trim() : '';
      if (!quote) continue;
      const ref = `${holdingId}.t${terms.length + 1}`;
      const text = quote.slice(0, TERM_TEXT_MAX);
      terms.push({ ref, topic, text });
      wording.push({ ref, documentId: place.documentId ?? null, page: place.page ?? null, text, tier: fact.sourceTier ?? 'own_pdf', holdingId });
    }

    // The printed row a co-pay or bonus amount of this policy rests on. An owner's choice has no row of its own, so the row it confirms is used
    // when it prints the same rate.
    const amountRow = ({ fact, usable }, name) => {
      const place = usable ? (fact.sourceIds ?? []).map((id) => places?.get?.(id)).find((item, at) => item?.quote?.trim() && (at === 0 || quoteHoldsValue('percent', fact.value, item.quote))) : null;
      return place ? { ref: `${holdingId}.${name}`, documentId: place.documentId ?? null, page: place.page ?? null, text: place.quote.trim().slice(0, TERM_TEXT_MAX), tier: fact.sourceTier ?? 'own_pdf', holdingId } : null;
    };
    amountRows[holdingId] = { copay: amountRow(copay, 'copay'), bonus: amountRow(ncb, 'bonus') };

    const readCap = readCaps({
      facts, scopedSubLimits, conflicts, places, holdingId, category, categoryWords: treatmentWordsInQuestion(message, category), vocabulary: TREATMENT_CATEGORY, billInr,
      hasDeductible: deductibleInr > 0, icuAsked: asksAboutIcu(message),
    });

    // Unread items ride on `wording` (no ref, so never shown as a source) to reach the card without a change to the chat service. Only the
    // patient's covers can pay this claim, and a conflicting reading is already asked about above.
    if (onCover.includes(patientId)) {
      const conflicting = (reading) => reading.fact != null && !reading.usable;
      const positive = (value) => Number.isFinite(value) && value > 0;
      const unread = [
        !conflicting(copay) && !(copay.usable && Number.isFinite(copay.fact.value.bp) && (copay.fact.value.bp > 0 || zeroPrinted('copay', quoteOf(copay)))) && 'copay',
        !conflicting(roomCap) && !(roomCap.usable && positive(toRupees(roomCap.fact.value.amountMinor))) && 'room',
        !readCap.subLimitMatched && !subLimitRead({ facts, conflicts }, holdingId, category) && 'sub_limit',
        kind !== 'top_up' && !conflicting(deductible) && !deductibleRead && 'deductible',
        (kind === 'retail' || kind === 'top_up') && !conflicting(ncb)
          && !(ncb.usable && Number.isFinite(ncb.fact.value.bp) && (ncb.fact.value.bp > 0 || zeroPrinted('bonus', quoteOf(ncb)))) && 'bonus',
      ].filter(Boolean);
      for (const item of unread) wording.push({ ref: null, unread: item, holdingId });
    }

    // Read caps ride on `wording` like the unread items, so the card gets them without a change to the chat service.
    readCap.caps.forEach(({ fact, ...cap }, index) => {
      const place = fact?.quote != null ? fact : fact ? places?.get?.(fact.sourceIds?.[0]) : null;
      const quote = typeof place?.quote === 'string' ? place.quote.trim() : '';
      // Printed words that hold a figure are named only next to their quote: without it the answer guard cannot ground the figure and drops the card.
      if (cap.printed && /\p{N}/u.test(cap.printed) && !quote.normalize('NFKC').replace(/\s+/g, ' ').toLowerCase().includes(cap.printed.toLowerCase())) cap.printed = null;
      wording.push({
        ref: quote ? `${holdingId}.cap${index + 1}` : null, documentId: place?.documentId ?? null, page: place?.page ?? null,
        text: quote.slice(0, TERM_TEXT_MAX), tier: fact?.sourceTier ?? 'own_pdf', holdingId, cap,
      });
    });

    covers.push({
      id: holdingId,
      kind,
      primary: kind === 'govt' && cover.primary === true,
      memberIds: onCover,
      sumInsuredInr,
      siLeftInr,
      cumulativeBonusInr,
      cbOnClaim,
      copayPct: copay.usable && Number.isFinite(copay.fact.value.bp) ? copay.fact.value.bp / 100 : 0,
      roomCapInrPerDay: roomCap.usable ? toRupees(roomCap.fact.value.amountMinor) : null,
      proportionalDeduction: false,
      coverStart,
      pedWaitMonths: pedMonths ?? 0,
      waits: maternityMonths === null ? [] : [{ category: 'maternity', months: maternityMonths }],
      exclusions: [],
      cashlessHere: cover.cashlessHere,
      deductibleInr: deductibleInr ?? 0,
      ...(readCap.treatmentCapInr !== null ? { treatmentCapInr: readCap.treatmentCapInr } : {}),
      ...(readCap.amountUnknown ? { amountUnknown: true } : {}),
      terms,
    });
  }

  if (includedIds.length === 0) need('cover_kind');
  if (patientId !== null && includedIds.length > 0 && !covers.some((c) => c.memberIds.includes(patientId))) need('member_on_cover');
  if (patientConditions.some((c) => c.declaredToInsurer == null)) need('ped_declared');

  const household = answered.household ?? {};
  const cashComfortInr = Number.isInteger(household.cashComfortInr) && household.cashComfortInr >= 0 ? household.cashComfortInr : null;
  const priority = CLAIM_PRIORITIES.includes(household.priority) ? household.priority : null;
  const groupExitWithinMonths = Number.isInteger(household.groupExitWithinMonths) && household.groupExitWithinMonths >= 0 ? household.groupExitWithinMonths : null;
  if (cashComfortInr === null) need('cash_comfort');
  if (priority === null) need('priority');

  const labels = buildLabels(holdingIds, kindByHolding, includedIds);

  const only = holdingIds.length === 1;

  // A choice of the owner that rests on no document row has only its own id as source.
  const waitSource = (fact) => (fact?.sourceTier === 'user_declaration' && (fact.sourceIds?.length ?? 0) < 2 ? 'stated' : fact?.sourceTier === 'ida_wording' ? 'wording' : 'schedule');

  const selfNamed = SELF_PATIENT.test(String(message ?? '')) || (resolved?.hits?.length > 0 && selfToo);

  // The waits of one policy that were read and are not shown to be over, as one item for the needs-answers card. For the only policy on file it comes
  // before every question and before the engine: the engine counts from the policy's start, never from the member's own date.
  // `patientSince` (two or more policies): the date the patient's rows are checked with, null for "no date"; people with no date take the policy's.
  // `notBefore` (one policy): no person's date counts as earlier than this one.
  function coverWaits(holdingId, { policyStart = null, patientSince = null, notBefore = null } = {}) {
    const several = policyStart !== null;
    const clamped = (row) => (notBefore !== null && row.insuredSince != null && row.insuredSince < notBefore ? { ...row, insuredSince: notBefore } : row);
    const onHolding = (entry, key) => entry?.factKey === key && (entry.holdingId == null || entry.holdingId === holdingId);
    const quotesOf = (fact) => (fact.quote !== undefined ? [fact.quote] : (fact.sourceIds ?? []).map((id) => places?.get?.(id)?.quote)).filter((quote) => typeof quote === 'string');
    const found = ['waiting_ped', 'waiting_maternity', 'waiting_specific', 'waiting_initial'].map((factKey) => ({
      factKey, scopeKey: '', quotesOf, readings: (Array.isArray(facts) ? facts : []).filter((fact) => onHolding(fact, factKey)), conflicted: (Array.isArray(conflicts) ? conflicts : []).some((conflict) => onHolding(conflict, factKey)),
    })).filter((wait) => wait.readings.length > 0 || wait.conflicted);
    // Rows kept apart from `facts` by claim-inputs-service.js: a specific-illness wait is stored under the illness it was read for, and a wait the
    // same document prints twice is dropped by the shared resolver.
    for (const fact of (Array.isArray(scopedWaits) ? scopedWaits : []).filter((item) => item.holdingId === holdingId)) {
      // `rival`: the insurer wording prints another length for a wait whose own-schedule row is the one read.
      const own = fact.scopeKey === '' ? found.find((wait) => wait.factKey === fact.factKey) : null;
      if (own && fact.rival) own.rival = fact.rival;
      else found.push({ factKey: fact.factKey, scopeKey: fact.scopeKey, quotesOf, readings: [fact], conflicted: fact.status === 'conflicting', rival: fact.rival ?? null });
    }
    // With more than one policy, a zero stored with no printed row is taken as the engine takes it: no wait.
    const nil = (wait) => !wait.conflicted && wait.readings.every((fact) => fact.value?.days === 0 && ((several && quotesOf(fact).length === 0) || quotesOf(fact).map((quote) => quote.normalize('NFKC').replace(/\s+/g, ' ').trim()).some((quote) => NIL_ROW.test(quote) || (several && WAIVED_ROW.test(quote)))));
    // WHY: words beside the length may shorten or lift the wait, so only a plain row gives a firm "still running" or, beside another policy, an end date.
    const plain = (factKey) => found.filter((wait) => wait.factKey === factKey).every(({ readings }) => readings.every((fact) => {
      const quotes = quotesOf(fact);
      return quotes.length === 0 ? fact.sourceTier === 'user_declaration' : quotes.every((quote) => plainWaitRow({ factKey, days: fact.value?.days, quote }));
    }));
    // A wait that was not read, or reads "Nil", is still asked about first; a printed length the engine cannot turn into months is a read wait.
    const readLength = (factKey) => { const { fact, usable } = read(holdingId, factKey); return usable && fact.value.days > 0; };
    if (missing.some(({ key }) => (key === 'doc_ped_wait' && !readLength('waiting_ped')) || (key === 'doc_maternity_wait' && !readLength('waiting_maternity')))) return null;
    const open = firstUnproven({
      patientId, resolved, members, categories, message, today, unread: waitsUnread,
      rows: rowsOf(memberRows, holdingId).map((row) => (!several ? clamped(row) : { ...row, insuredSince: row.memberId === patientId ? patientSince : row.insuredSince ?? policyStart })),
      selfNamed,
      waits: found.map((wait) => ({ ...wait, nil: nil(wait) })), asked: categories.flatMap((name) => treatmentWordsInQuestion(message, name)),
      // The engine also counts a condition of this treatment that another policy lists, so the guard is told about it too.
      declarations: [...(Array.isArray(declarations) ? declarations : []).filter((item) => CONDITION_DECLARATION_KINDS.includes(item?.kind)), ...(several && patientConditions.length > 0 ? [{ memberId: patientId, label: category }] : [])],
    });
    if (open === null) return null;
    if (open.ask) return { key: open.ask, coverId: null };
    if (open.unread) return { key: OPEN_WAIT_KEY, coverId: holdingId, only, unread: true };
    return {
      key: OPEN_WAIT_KEY, coverId: holdingId, only, memberId: open.memberId, caps: wording.filter((item) => item.cap && item.holdingId === holdingId),
      waits: open.waits.map(({ factKey, fact, endsOn, unlisted }, index) => {
        // An owner's choice is the first source and has no printed row, so the row it confirms is used when it prints the same length.
        const place = fact?.quote !== undefined ? fact : (fact?.sourceIds ?? []).map((id) => places?.get?.(id)).find((item, at) => item?.quote && (at === 0 || quoteHoldsValue('duration', fact.value, item.quote)));
        const quote = typeof place?.quote === 'string' ? place.quote.trim() : '';
        const end = !['waiting_ped', 'waiting_maternity'].includes(factKey) || plain(factKey) ? endsOn : null;
        return {
          factKey, source: waitSource(fact), unlisted,
          // A date is shown only next to its printed row: without that source the answer guard drops the card.
          endsOn: quote ? (several ? end : endsOn) : null, exact: end !== null,
          quote: quote ? { ref: `${holdingId}.wait${index + 1}`, documentId: place.documentId ?? null, page: place.page ?? null, text: quote.slice(0, TERM_TEXT_MAX), tier: fact.sourceTier ?? 'own_pdf', holdingId } : null,
        };
      }),
    };
  }

  // The only policy, where the patient's own date shows every wait over: the item to ask about when the policy's later start does not show it too.
  function disputedItem() {
    const { coverStart } = covers[0];
    const item = coverStart === null ? null : coverWaits(onlyId, { notBefore: coverStart });
    if (item?.key !== OPEN_WAIT_KEY) return item;
    return { ...item, disputed: true, waits: item.waits.map((wait) => ({ ...wait, endsOn: null })) };
  }

  const order = (key) => MISSING_KEYS.indexOf(key);
  // Array.prototype.sort is stable, so the cover order inside a key is kept.
  const ordered = missing.map((item, index) => ({ item, index })).sort((a, b) => (order(a.item.key) - order(b.item.key)) || (a.index - b.index)).map(({ item }) => item);
  // Review R8: "the only policy" needs ONE holding in total. A left-out holding (critical illness, a parallel claim) is still a second policy, so the raw
  // list must hold exactly one; and a sole top-up is not a cover that can be claimed alone (its deductible has to be crossed first), so it keeps its questions.
  const onlyId = includedIds.length === 1 && holdingIds.length === 1 ? includedIds[0] : null;
  const soleTopUp = onlyId !== null && kindByHolding.get(onlyId) === 'top_up';
  const soleHoldingId = soleTopUp ? null : onlyId;
  const patientOnSoleCover = patientId === null || covers.some((c) => c.id === onlyId && c.memberIds.includes(patientId));
  const blocked = ordered.some((item) => !NON_BLOCKING_KEYS.includes(item.key));
  // A sole top-up is checked after its questions, and only for a bill above its deductible: at or below it nothing is payable, wait or no wait.
  if (onlyId !== null && patientOnSoleCover && (soleTopUp ? !blocked && billInr > covers[0].deductibleInr : true)) {
    const open = coverWaits(onlyId);
    if (open) return { kind: 'needs_answers', missing: [open], labels };
  }
  if (blocked) {
    // With one cover in play there is nothing to route between, so cover-comparison questions (kind, cashless, bill) are noise. This applies only
    // where the builder would otherwise ask them: complete answers still build a scenario. The patient must be unresolved or confirmed on that
    // cover (same confirmed-row rule as `onCover`); otherwise member_on_cover is asked as before.
    if (soleHoldingId !== null && patientOnSoleCover) {
      // WHY: "the claim goes to it" on an unread wait reads as a firm yes, so the wait is asked instead. Only the wait keys are returned:
      // cover-comparison questions (kind, cashless, bill) stay noise with one cover.
      const waits = ordered.filter((item) => item.key === 'doc_ped_wait' || item.key === 'doc_maternity_wait');
      if (waits.length > 0) return { kind: 'needs_answers', missing: waits, labels };
      if (unclearPerson) return { kind: 'needs_answers', missing: [{ key: 'member', coverId: null }], labels };
      const named = [...new Set((resolved?.hits ?? []).map((hit) => hit?.memberId ?? null))];
      const allOnCover = named.length > 1 && resolved.ambiguous !== true && named.every((id) => covers[0].memberIds.includes(id));
      const uncovered = withoutCoveredWords(message, members, covers[0].memberIds);
      // Everyone resolved is on the policy, yet a word the resolver does not match ("sibling") may still name someone else.
      if (patientId === null && (allOnCover ? chainsPeople(message) || namesSomeoneBeside({ memberIds: named, members, resolved, message: uncovered })
        : namesSomeoneElse({ patientId, resolved, members, message: uncovered, selfNamed }))) return { kind: 'needs_answers', missing: [{ key: 'member', coverId: null }], labels };
      if (patientId === null && selfToo && !selfConfirmedOn(onlyId)) return { kind: 'needs_answers', missing: [{ key: 'member_on_cover', coverId: null }], labels };
      const disputed = disputedItem();
      if (disputed) return { kind: 'needs_answers', missing: [disputed], labels };
      return { kind: 'single_cover', holdingId: soleHoldingId, labels };
    }
    return { kind: 'needs_answers', missing: ordered, labels };
  }

  const event = { memberId: patientId, category, billInr, roomRentInrPerDay: null, emergency: EMERGENCY_WORDS.test(String(message ?? '')) };
  const scenarioOf = (list) => ({ household: { priority, cashComfortInr, groupExitWithinMonths }, members: engineMembers, covers: list, event });

  const patientRows = (holdingId) => rowsOf(memberRows, holdingId).filter((row) => row.memberId === patientId && row.state !== 'not_on_policy');
  const blockedFrom = (cover, coverStart) => waitBlock({ ...cover, coverStart }, engineMembers.find((m) => m.id === patientId), event, today);
  const factKeyOf = (block) => (block.code === 'PED_WAIT_NOT_SERVED' ? 'waiting_ped' : 'waiting_maternity');

  /**
   * One cover's read waits for this patient, by one rule: the one-policy guard is run with the earliest and with the latest date printed for the patient
   * or the policy. 'clear': no wait applies, or each is over by the latest date. 'running': the wait for this very treatment still runs from the earliest
   * date. 'undated': over by the policy's date, but no joining date was read. 'open': anything else, so the dates or the match to the treatment settle nothing.
   */
  function waitState(cover) {
    const guard = (patientSince) => coverWaits(cover.id, { policyStart: cover.coverStart, patientSince });
    // With no date every read wait that could apply is open.
    const relevant = guard(null);
    if (!relevant) return { state: 'clear' };
    if (relevant.key !== OPEN_WAIT_KEY) return { state: 'ask', item: relevant };
    const known = patientRows(cover.id).map((row) => row.insuredSince ?? null).filter((date) => date !== null);
    const dated = known.length > 0 || read(cover.id, 'continuous_coverage_since').usable;
    const dates = [...new Set([cover.coverStart, ...known])].sort();
    const [early, late] = [guard(dates[0]), guard(dates.at(-1))];
    if (!late) return dated ? { state: 'clear' } : { state: 'undated', item: { ...relevant, joiningUnread: startOf(cover) } };
    const block = blockedFrom(cover, dates[0]);
    if (dated && block && early?.waits.find((wait) => wait.factKey === factKeyOf(block))?.exact) return { state: 'running', endUnsure: dates.length > 1 };
    // An end date is shown only when every date gives the same one.
    const endOf = (item, factKey) => item?.waits.find((wait) => wait.factKey === factKey)?.endsOn ?? null;
    return { state: 'open', dated, item: {
      ...late, disputed: late.waits.some(({ factKey }) => !early?.waits.some((wait) => wait.factKey === factKey)),
      waits: late.waits.map((wait) => ({ ...wait, endsOn: endOf(early, wait.factKey) === wait.endsOn ? wait.endsOn : null })),
    } };
  }

  // The claimed group cover whose own printed row says it has no wait of the kind that, counted from its start, still runs on a cover that is left out.
  function groupWithoutWait(routeIds) {
    const group = covers.find((cover) => cover.kind === 'group' && routeIds.includes(cover.id));
    if (!group || coverWaits(group.id, { policyStart: group.coverStart }) !== null) return null;
    const topics = new Map(TERM_TOPIC_BY_FACT_KEY);
    for (const id of openIds) {
      const cover = covers.find((item) => item.id === id);
      const block = blockedFrom(cover, cover.coverStart);
      if (!block) continue;
      const { fact, usable } = read(group.id, factKeyOf(block));
      const term = group.terms.find((item) => item.topic === topics.get(factKeyOf(block)));
      const row = String(term?.text ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim();
      if (usable && fact.value.days === 0 && (NIL_ROW.test(row) || WAIVED_ROW.test(row))) return { ref: null, groupNoWait: true, cite: term.ref, holdingId: group.id };
    }
    return null;
  }

  // Policies whose own printed member list holds only other people. A printed person not matched to a member may be the patient, so nothing is said then.
  function printedWithoutPatient() {
    return includedIds.filter((holdingId) => {
      const rows = rowsOf(memberRows, holdingId);
      return rows.some((row) => row.source !== 'owner_added' && Number.isInteger(row.page))
        && rows.every((row) => row.state === 'not_on_policy' || (row.memberId !== patientId && memberIds.includes(row.memberId)));
    });
  }

  // The policy's start with its printed row: the answer guard lets a date through only beside its source.
  function startOf(cover) {
    const { fact } = read(cover.id, 'start_date');
    const place = places?.get?.(fact?.sourceIds?.[0]);
    const quote = typeof place?.quote === 'string' ? place.quote.trim() : '';
    return { iso: quote ? cover.coverStart : null, quote: quote ? { ref: `${cover.id}.start`, documentId: place.documentId ?? null, page: place.page ?? null, text: quote.slice(0, TERM_TEXT_MAX), tier: fact.sourceTier ?? 'own_pdf', holdingId: cover.id } : null };
  }

  const waitOver = (cover) => ({ ...cover, pedWaitMonths: 0, waits: [] });

  // The only policy keeps its answer, but for one case: the patient's own date shows a wait over and the policy's later start does not.
  if (only) {
    const [cover] = covers;
    const item = disputedItem();
    if (item) {
      const { route, runnerUp } = routeClaim(scenarioOf([waitOver(cover)]), { asOf: today });
      if (route.coverIds.length > 0) return { kind: 'needs_answers', missing: [item], labels };
      if (item.key === OPEN_WAIT_KEY && runnerUp?.coverIds.includes(cover.id)) {
        // Paying yourself is first either way, so only the policy named as the other option carries the open wait.
        const waitRows = item.waits.map((wait) => wait.quote).filter(Boolean);
        wording.push(...waitRows, { ref: null, leftOut: true, unsettled: false, undated: false, cite: waitRows.map((row) => row.ref), holdingId: cover.id, could: { paysInr: null, sumRef: null, since: null, sinceRef: null } });
        return { kind: 'scenario', scenario: scenarioOf([waitOver(cover)]), asOf: today, wording, labels, exclusionsRead: false };
      }
    }
    // A disputed wait is not shown to run, so it is never the reason given.
    return { kind: 'scenario', scenario: scenarioOf(item ? [waitOver(cover)] : covers), asOf: today, wording, labels, exclusionsRead: false };
  }

  // With two or more policies the card shows a co-pay or bonus amount only beside the row of the policy it comes from. The rows ride apart from
  // `wording`'s sources, so a policy left out below keeps them.
  if (covers.some((cover) => cover.copayPct > 0 || cover.cumulativeBonusInr > 0)) wording.push({ ref: null, amountRows });

  // A policy that is not shown to hold the patient, nor shown not to, is tried as if it did and stays out of the firm answer like an open wait.
  const withoutPatient = printedWithoutPatient();
  function holdsOthersOnly(holdingId) {
    const rows = rowsOf(memberRows, holdingId);
    const own = rows.filter((row) => row.memberId === patientId);
    if (own.length > 0 && own.every((row) => row.state === 'not_on_policy')) return true;
    // A list the owner typed may be incomplete, so on its own it does not leave the patient out.
    return rows.some((row) => row.source !== 'owner_added') && rows.every((row) => row.state === 'not_on_policy' || (row.memberId !== patientId && memberIds.includes(row.memberId)));
  }
  const unconfirmed = new Set(covers.filter((cover) => !cover.memberIds.includes(patientId) && !holdsOthersOnly(cover.id)).map((cover) => cover.id));
  const joined = covers.map((cover) => (unconfirmed.has(cover.id) ? { ...cover, memberIds: [...cover.memberIds, patientId] } : cover));
  function patientState(cover) {
    const found = waitState(cover);
    if (!unconfirmed.has(cover.id) || found.state === 'running') return found;
    return { state: 'unconfirmed', item: found.item, waitsOpen: found.state !== 'clear' || (categories.includes('maternity') && cover.waits.length === 0) };
  }
  const states = new Map(joined.filter((cover) => cover.memberIds.includes(patientId)).map((cover) => [cover.id, patientState(cover)]));
  const ask = [...states.values()].find(({ state }) => state === 'ask');
  if (ask) return { kind: 'needs_answers', missing: [ask.item], labels };
  for (const [holdingId, { endUnsure }] of states) if (endUnsure) wording.push({ ref: null, waitEndUnsure: true, holdingId });

  const stateIs = (id, ...names) => names.includes(states.get(id)?.state);
  // A cover that pays nothing on this bill even with its waits over (a bill below a top-up's deductible) cannot change the answer. Its wait is taken as
  // over, so the reason given is the deductible and not a wait that was never shown to run.
  const canPay = (cover) => { const { route, runnerUp } = routeClaim(scenarioOf([waitOver(cover)]), { asOf: today }); return [route, runnerUp].some((item) => item?.coverIds.includes(cover.id)); };
  const openIds = joined.filter((cover) => stateIs(cover.id, 'open', 'undated', 'unconfirmed') && canPay(cover)).map((cover) => cover.id);
  const base = joined.map((cover) => (stateIs(cover.id, 'open', 'undated', 'unconfirmed') ? waitOver(cover) : cover));
  const settled = base.filter((cover) => !openIds.includes(cover.id));
  let routed = base;
  if (openIds.length > 0) {
    // Tried with none of the open covers paying, with each one, and with all of them.
    const routeWith = (ids) => routeClaim(scenarioOf(base.map((cover) => (!openIds.includes(cover.id) || ids.includes(cover.id) ? cover : { ...cover, waits: [{ category, months: NEVER_OVER_MONTHS }] }))), { asOf: today });
    const none = routeWith([]);
    const tried = [...openIds.map((id) => [id]), openIds].map(routeWith);
    const cash = [none, ...tried].every(({ route }) => route.kind === 'cash');
    // A government scheme that pays first, with its wait neither shown over nor running for want of the patient's joining date: no other policy is
    // then named as the first payer without that condition.
    const scheme = openIds.find((id) => (stateIs(id, 'undated') || (stateIs(id, 'open') && !states.get(id).dated))
      && covers.some((cover) => cover.id === id && cover.primary && cover.cashlessHere) && routeWith([id]).route.coverIds[0] === id) ?? null;
    if (none.route.coverIds.length === 0 && !cash) {
      const unconfirmedOn = openIds.filter((id) => stateIs(id, 'unconfirmed'));
      const waiting = openIds.filter((id) => !stateIs(id, 'unconfirmed'));
      if (waiting.length === 0) return { kind: 'needs_answers', missing: unconfirmedOn.map((coverId) => ({ key: 'member_on_cover', coverId })), labels };
      // No cover is shown to pay. With only a joining date missing, a policy is named together with that condition; otherwise the wait is asked about.
      const byStart = routeWith(openIds.filter((id) => stateIs(id, 'undated'))).route.coverIds[0];
      const lead = byStart ?? routeWith(waiting).route.coverIds.find((id) => waiting.includes(id)) ?? waiting[0];
      return { kind: 'needs_answers', missing: [{ ...states.get(lead).item, schemeFirst: lead === scheme ? null : scheme, alsoOpen: waiting.filter((id) => id !== lead), unconfirmedOn, notListedOn: withoutPatient }], labels };
    }
    // The best cover that is shown to pay is named, or cash where it is first either way. Every open cover is named with its wait.
    const shown = ({ route, showValues: { waitEndsOn: _end, cashCostInr: _cash, cbKeptInr: _kept, cbAtRiskInr: _risk, ...amounts } }) => JSON.stringify([route.kind, route.coverIds, amounts]);
    const unsettled = tried.some((result) => shown(result) !== shown(none));
    if (none.route.coverIds.length > 0 || none.runnerUp) routed = settled;
    // The left-out covers took their cited rows with them. The chosen cover's own sum insured row is the source of its amount, and the printed wait of
    // each left-out cover is the source of the line that names it.
    const cite = none.route.coverIds.map((id) => covers.find((cover) => cover.id === id).terms.find((term) => term.topic === 'sum_insured')?.ref).filter(Boolean);
    const noWait = groupWithoutWait(none.route.coverIds);
    const sumRows = new Map(openIds.map((id) => [id, wording.find((item) => item.ref === covers.find((cover) => cover.id === id).terms.find((term) => term.topic === 'sum_insured')?.ref)]));
    for (let i = wording.length - 1; i >= 0; i -= 1) if (openIds.includes(wording[i].holdingId)) wording.splice(i, 1);
    for (const holdingId of openIds) {
      const { item, waitsOpen = false } = states.get(holdingId);
      const notConfirmed = stateIs(holdingId, 'unconfirmed');
      const waitRows = notConfirmed && !waitsOpen ? [] : (item?.waits ?? []).map((wait) => wait.quote).filter(Boolean);
      const undated = stateIs(holdingId, 'undated');
      // What this cover could pay with its waits over: the card states a shortfall only together with this cover's condition.
      const cover = covers.find((item) => item.id === holdingId);
      const { pays } = payoutOn(cover, billInr, null);
      const start = undated ? startOf(cover) : null;
      const sumRow = pays === cover.siLeftInr ? sumRows.get(holdingId) ?? null : null;
      wording.push(...waitRows, ...[start?.quote, sumRow].filter(Boolean), {
        ref: null, leftOut: true, unsettled, undated, unconfirmed: notConfirmed, waitsOpen, cite: [...cite, ...waitRows.map((row) => row.ref)], holdingId,
        could: { paysInr: cover.amountUnknown ? null : pays, sumRef: sumRow?.ref ?? null, since: start?.iso ?? null, sinceRef: start?.quote?.ref ?? null },
      });
    }
    if (noWait) wording.push(noWait);
    if (scheme !== null) wording.push({ ref: null, schemeFirst: scheme });
  }
  // WHY: the engine calls a stored zero "no waiting period"; with no printed row the card must not say so.
  const zeroKey = patientConditions.length > 0 ? 'waiting_ped' : 'waiting_maternity';
  for (const { id, kind } of covers) {
    const { fact, usable } = read(id, zeroKey);
    if (kind !== 'group' || !usable || fact.value.days !== 0 || fact.sourceTier === 'user_declaration') continue;
    if (!(fact.sourceIds ?? []).some((source) => places?.get?.(source)?.quote)) wording.push({ ref: null, zeroUnprinted: true, holdingId: id });
  }

  return {
    kind: 'scenario',
    scenario: scenarioOf(routed),
    asOf: today,
    wording,
    labels,
    // Exclusions are not read in #503: the card adds a fixed "not checked" line instead of an empty exclusion list that would read as "none".
    exclusionsRead: false,
  };
}
