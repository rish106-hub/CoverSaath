// Claim-route answer card builder (#503 T2): turns routeClaim() output into the lines of a chat answer ("claim this cover first") and the
// code rule result the answer guard grounds its numbers on. It also builds the questions card shown when inputs are missing.
// It exists so every number, cover name and reason on the card comes from the engine output through closed templates, never from a model.
// Pure: no I/O, no clock, no model call. All user-facing wording below is a draft (design.md D4 of #503).

import { FINAL_CLAIM_DECISION_LINE } from '../../contracts/answer-card.js';
import { MISSING_KEYS } from './claim-route-inputs.js';
import { OPEN_WAIT_KEY } from './claim-route-waits.js';
import { showInputsOf } from './claim-route.js';
import { REMOVES_AMOUNT, capText } from './claim-route-caps.js';

export const CLAIM_ROUTE_RULE_ID = 'claim_route';
const MAX_QUESTIONS = 5;

// FOR LEGAL REVIEW: route lines. {A} and {B} are cover labels. `cash_forced` is used when no cover pays and the bill is above the comfort limit.
export const ROUTE_LINES = Object.freeze({
  cover: 'Claim this on {A}.',
  // One cover pays part of the bill and a policy that is not shown to pay may pay the rest.
  cover_first: 'Claim on {A} first.',
  cover_then_balance: 'Claim on {A} first, then the balance on {B}.',
  cash: 'Pay this bill yourself and keep your covers unclaimed.',
  cash_forced: 'None of your covers pays for this treatment, so the bill is yours to pay.',
  ask_first: 'Before I suggest a route: could you pay this bill yourself without strain?',
});

// FOR LEGAL REVIEW: one sentence per engine reason code. {X} is the label of the cover the reason is about.
export const REASON_SENTENCES = Object.freeze({
  PED_WAIT_NOT_SERVED: '{X} cannot pay yet: the pre-existing disease waiting period is not over.',
  WAIT_NOT_SERVED: '{X} cannot pay yet: the waiting period for this treatment is not over.',
  EXCLUDED_ALL: 'Every cover you hold excludes this treatment.',
  EXCLUDED_ON_COVER: '{X} excludes this treatment.',
  MEMBER_NOT_COVERED: '{X} does not cover this family member.',
  CASHLESS_HERE: '{X} is cashless at this hospital.',
  NOT_CASHLESS_HERE: '{X} is not cashless at this hospital, so it pays back after you file the bills.',
  SI_EXHAUSTED: '{X} has no sum insured left this policy year.',
  SI_LEFT_LOW: '{X} has less sum insured left than the bill.',
  BALANCE_ON_OTHER: '{X} can pay the part the first cover does not.',
  ROOM_CAP_DEDUCTION: 'The room rent limit on {X} cuts what it pays at this room rent.',
  CB_LOSS_AVOIDED: 'Not claiming on {X} keeps its no-claim bonus.',
  PROTECT_FAMILY_FLOATER: 'Not claiming on {X} keeps the bonus for everyone else on that family floater.',
  GROUP_ENDS_SOON: '{X} ends when you leave your job, so using it now costs nothing later.',
  GROUP_FIRST_DAY_ONE: '{X} has no waiting period for this treatment.',
  PRIORITY_MONEY: 'This keeps the most money in your hand, as you prefer.',
  PRIORITY_HASSLE: 'This is the least paperwork, as you prefer.',
  PRIORITY_FUTURE: 'This protects your no-claim bonus for later, as you prefer.',
  DEFAULT_PRIORITY_MONEY: 'I compared the routes on money, as no priority is set yet.',
  UNDER_CASH_COMFORT: 'The bill is within what you said you can pay yourself.',
  NO_CASH_COMFORT_ANSWER: 'Paying yourself may work out better; tell me how much you can pay without strain.',
  EMERGENCY_CASHLESS_FIRST: 'This is an emergency and {X} is cashless at this hospital, so it goes first.',
  FUTURE_HIGH_COST_RISK: '{X} also covers a family member with a declared long-term condition, so its bonus is worth keeping.',
  GOVT_SCHEME_RULES: "The government scheme's rules put it first at this hospital.",
  COPAY_COST: '{X} asks you to pay a share of the bill as co-pay.',
});

// FOR LEGAL REVIEW: phrases of the Money line, one per showValues key the engine can emit (claim-route.js, the `show` block). {V} is the value.
const COVER_KIND_PREFIXES = Object.freeze(['group', 'retail', 'topUp', 'govt']);
const PAYS_WORDS = Object.freeze({ group: 'the group cover', retail: 'the personal policy', topUp: 'the top-up', govt: 'the scheme' });
const SI_LEFT_WORDS = Object.freeze({ group: 'group cover', retail: 'personal policy', topUp: 'top-up', govt: 'scheme' });
export const SHOW_VALUE_PHRASES = Object.freeze({
  ...Object.fromEntries(COVER_KIND_PREFIXES.map((prefix) => [`${prefix}PaysInr`, `${PAYS_WORDS[prefix]} pays {V}`])),
  balanceInr: 'the balance claim is {V}',
  outOfPocketInr: 'you pay {V} yourself',
  cashCostInr: 'paying yourself costs {V}',
  roomDeductionInr: 'the room rent cut is {V}',
  copayInr: 'your co-pay share is {V}',
  ...Object.fromEntries(COVER_KIND_PREFIXES.map((prefix) => [`${prefix}SiLeftInr`, `${SI_LEFT_WORDS[prefix]} sum insured left: {V}`])),
  cbAtRiskInr: 'bonus at stake: {V}',
  cbKeptInr: 'bonus kept: {V}',
  waitEndsOn: 'the waiting period ends on {V}',
});

// FOR LEGAL REVIEW: one line per limit that was not read for every cover the patient is on, so silence is never taken as "no limit". Key order
// is the order on the card. {L} is one or more cover labels.
export const UNREAD_LINES = Object.freeze({
  copay: 'I have not read the co-pay for {L}, so you may pay more.',
  room: 'I have not read the room rent limit for {L}, so you may pay more.',
  sub_limit: 'I have not read any limit for this treatment on {L}, so you may pay more.',
  deductible: 'I have not read the deductible for {L}, so you may pay more.',
  bonus: 'I have not read the no-claim bonus for {L}, so a claim may cost you a bonus I have not counted.',
});
// FOR LEGAL REVIEW: the lines of a read cap. {L} is a cover label, {C} the cap as printed or in rupees, {R} the route in lower case.
export const CAP_LINES = Object.freeze({
  depends: 'It depends on a limit printed for {L}, so I have not worked out an amount.',
  room: 'Room rent limit on {L}: {C}. A room above it can lower the whole bill, not just the room charge.',
  room_unnamed: 'A room rent limit is printed for {L}. A room above it can lower the whole bill, not just the room charge.',
  sub_limit: 'Treatment limit on {L}: {C}. I could not confirm how it applies to this claim.',
  conflict: 'Your documents show two different readings of a limit on {L}. Please check it with your insurer.',
  used: 'Treatment limit on {L}: {C}. The amount {L} pays is within it.',
  // FOR LEGAL REVIEW: used only when a printed ICU row exists (disputed, or with no quote). An ICU limit the owner only stated never prints it.
  icu_unnamed: 'An ICU limit is printed for {L}. If ICU is used, the payout can be lower.',
  icu: 'ICU limit on {L}: {C}. If ICU is used, the payout can be lower.',
  // FOR LEGAL REVIEW: a limit the owner stated and no document shows. "Printed" would be untrue here.
  depends_stated: 'It depends on a limit on {L}, so I have not worked out an amount.',
  stated: 'You told me about a limit on {L}. I have not read it in your documents.',
  route_aside: 'Leaving that limit aside: {R}',
});
// These reasons rest on the amounts, so they are left out when a read cap has no safe number.
const AMOUNT_REASONS = Object.freeze(['BALANCE_ON_OTHER', 'PRIORITY_MONEY', 'DEFAULT_PRIORITY_MONEY']);
// FOR LEGAL REVIEW: the money line opener while something that could change the amounts is unread.
const MONEY_OPENER = 'Money: ';
const MONEY_OPENER_UNREAD = 'Money, before the items I have not read: ';

// FOR LEGAL REVIEW: fixed condition line shown while exclusions are not read (#503 does not read them).
// FOR LEGAL REVIEW: the hospital line of a route that used a stored cashless answer (#501/#503 R19). {H} is the owner's stored hospital name.
export const HOSPITAL_LINE = 'For {H}.';

export const EXCLUSIONS_NOT_CHECKED = 'I have not checked exclusions for this treatment.';

// FOR LEGAL REVIEW: the lead of the questions card, and one question per missing key. {L} is a cover label; the card never carries a numeral.
export const NEEDS_LEAD = 'I need a few answers before I suggest which cover to claim:';
const DOC_TOPICS = Object.freeze({
  doc_sum_insured: 'sum insured',
  doc_ped_wait: 'waiting period for pre-existing diseases',
  doc_deductible: 'deductible',
  doc_maternity_wait: 'waiting period for maternity',
});
// FOR LEGAL REVIEW: the only policy on file has a wait that was read and could not be shown to be over. {W} the wait, {P} where it was read, {V} its end.
// FOR LEGAL REVIEW: said instead of "the claim goes to it" when the stored waits could not be loaded.
export const WAITS_UNREAD_LINE = 'I could not check the waiting periods on this policy just now, so I cannot say where to claim.';
export const OPEN_WAIT_LINES = Object.freeze({
  dated: 'This is the only policy on file, and whether it pays depends on the {W} {P}: counted from the cover start I have, this wait ends on {V}.',
  undated: 'This is the only policy on file, and whether it pays depends on the {W} {P}: I could not confirm that this wait is over.',
  also_dated: 'It also depends on the {W} {P}: counted from the cover start I have, this wait ends on {V}.',
  also_undated: 'It also depends on the {W} {P}: I could not confirm that this wait is over.',
  // Added to the specific-illness wait when neither its printed row nor the code's list names the treatment.
  unlisted: ' I could not confirm whether this treatment is on the list this wait covers.',
});
// FOR LEGAL REVIEW: the same answer where more than one policy is on file.
export const OPEN_WAIT_ROUTE_LINES = Object.freeze({
  dated: 'Which policy to claim on depends on the {W} on {L}, {P}: counted from the cover start I have, this wait ends on {V}.',
  undated: 'Which policy to claim on depends on the {W} on {L}, {P}: I could not confirm that this wait is over.',
  also_open: 'I could not confirm that the waiting periods on {L} are over either.',
  disputed: 'The policy start and the date this person was first insured lead to different answers, so ask the insurer to confirm in writing that the cover had no break.',
  left_out: 'I could not confirm that the waiting period on {L} is over for this treatment, so check with the insurer before you count on it.',
  left_out_undated: '{L} may also pay if the patient has been on it since it began; I could not see the joining date.',
  // The line above where the claimed cover leaves part of the bill: the family's share is never stated without this condition. {R} from SHORTFALL_PARTS.
  shortfall_undated: '{L} may pay {R} if the patient has been on it since it began{S}; I could not see the joining date, so check that before you pay it yourself.',
  // The patient is not shown to be on {L}, nor shown not to be.
  left_out_unconfirmed: 'I could not confirm that the patient is on {L}, so check with the insurer before you count on it.',
  left_out_unconfirmed_wait: 'I could not confirm that the patient is on {L}, or that its waiting period is over for this treatment, so check with the insurer before you count on it.',
  shortfall_unconfirmed: '{L} may pay {R} if the patient is on it; I could not confirm that, so check that before you pay it yourself.',
  also_unconfirmed: 'I could not confirm that the patient is on {L}.',
  // The policy's wait is over counted from its start, and no joining date was read. {V} is the start date, shown only beside its printed row.
  joining: 'Start with {L} if the patient has been on it since it began: the {W}, {P}, is then over. I could not see the joining date, so check that first.',
  joining_dated: 'Start with {L} if the patient has been on it since it began on {V}: the {W}, {P}, is then over. I could not see the joining date, so check that first.',
});
// FOR LEGAL REVIEW: a government scheme pays first and its wait cannot be shown to be over or running. {R} is the line the card would open with.
const SCHEME_FIRST_LINE = '{L} goes first if its waiting period is over for this treatment. When did the patient join it? If that wait is not over: {R}';
// Every other line that rests on today's answer is under the same condition.
const SCHEME_FIRST_CONDITION = 'If that wait is not over, ';
const SCHEME_FIRST_WHY = 'Why, for you, if that wait is not over: ';
const SCHEME_FIRST_UNPAID = ' That claim leaves {V} of the bill unpaid.';
// Where no amount has a printed row to stand beside.
const SCHEME_FIRST_UNPAID_PLAIN = 'If that wait is not over, part of the bill is left unpaid.';
// The amounts that are shown only beside the printed row of each policy they come from: [engine input, row kind].
const ROWED_AMOUNTS = Object.freeze({ copayInr: ['copayPct', 'copay'], cbKeptInr: ['cumulativeBonusInr', 'bonus'], cbAtRiskInr: ['cumulativeBonusInr', 'bonus'] });
// FOR LEGAL REVIEW: what the policy above could pay. {V} is the unpaid part of the bill, {P} the cover left on that policy.
const SHORTFALL_PARTS = Object.freeze({
  all: 'the remaining {V}', up_to: 'up to {P} of the remaining {V}', part: 'part of the remaining {V}', unclear: 'some or all of the remaining {V}', unsourced: 'the rest of the bill',
});
const OPEN_WAIT_TOPICS = Object.freeze({ waiting_ped: DOC_TOPICS.doc_ped_wait, waiting_maternity: DOC_TOPICS.doc_maternity_wait, waiting_initial: 'initial waiting period',
  waiting_specific: 'waiting period for specific illnesses and procedures' });
const OPEN_WAIT_SOURCES = Object.freeze({ schedule: 'printed on your schedule', wording: 'printed in your policy wording', stated: 'you told me about' });
export const NEEDS_QUESTIONS = Object.freeze({
  member: 'Who is the treatment for?',
  treatment: 'What treatment is it for?',
  bill: 'Roughly how much is the bill?',
  cover_kind: 'Is {L} from your employer, your own policy, a top-up or a government scheme?',
  cashless_here: 'Is this hospital cashless on {L}?',
  si_left: 'Has anyone claimed on {L} this policy year? If yes, roughly how much?',
  member_on_cover: 'Is the patient on {L}?',
  cover_start: 'When did {L} first start without a break?',
  doc_sum_insured: `Your documents do not show the ${DOC_TOPICS.doc_sum_insured} for {L} yet.`,
  doc_ped_wait: `Your documents do not show the ${DOC_TOPICS.doc_ped_wait} for {L} yet.`,
  doc_maternity_wait: `Your documents do not show the ${DOC_TOPICS.doc_maternity_wait} for {L} yet.`,
  doc_deductible: `Your documents do not show the ${DOC_TOPICS.doc_deductible} for {L} yet.`,
  doc_conflict: 'Your documents show two different readings of a limit on {L} (co-payment, room rent, deductible or no-claim bonus). Please check it with your insurer.',
  ped_declared: 'Was this condition told to the insurer when the policy was bought?',
  cb_rule: "Does {L}'s no-claim bonus drop after a claim?",
  cash_comfort: 'Could you pay a bill this size yourself without strain?',
  priority: 'What matters most: keeping money in hand, less paperwork, or keeping your bonus for later?',
});
const UNKNOWN_COVER_LABEL = 'any of your covers';

const MONTHS = Object.freeze(['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']);
const rupees = (amount) => `Rs ${amount.toLocaleString('en-IN')}`;
function longDate(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso));
  return match ? `${Number(match[3])} ${MONTHS[Number(match[2]) - 1]} ${match[1]}` : null;
}
const upperFirst = (text) => (text ? text[0].toUpperCase() + text.slice(1) : text);
const lowerFirst = (text) => (text && !/^I\b/.test(text) ? text[0].toLowerCase() + text.slice(1) : text);
const labelOf = (labels, coverId, fallback) => (labels instanceof Map ? labels.get(coverId) : labels?.[coverId]) ?? fallback;

function routeLine(route, labels, { forced = false, short = false } = {}) {
  if (route.kind === 'cash') return forced ? ROUTE_LINES.cash_forced : ROUTE_LINES.cash;
  const template = ROUTE_LINES[short && route.kind === 'cover' ? 'cover_first' : route.kind];
  if (!template) return null;
  const [first, second] = route.coverIds;
  return template.replace('{A}', labelOf(labels, first, UNKNOWN_COVER_LABEL)).replace('{B}', labelOf(labels, second, UNKNOWN_COVER_LABEL));
}

// A reason names its cover only through its refs (engine output has no `about` field): `covers.<id>.<field>` or `<id>.t<n>`.
function coverOfReason(reason) {
  for (const ref of reason.refs) {
    const match = /^covers\.([^.]+)\./.exec(ref) ?? /^([^.]+)\.t\d+$/.exec(ref);
    if (match) return match[1];
  }
  return null;
}

function unreadLines(entries, labels) {
  return Object.entries(UNREAD_LINES).flatMap(([item, template]) => {
    const names = [...new Set(entries.filter((entry) => entry.unread === item).map((entry) => labelOf(labels, entry.holdingId, UNKNOWN_COVER_LABEL)))];
    if (names.length === 0) return [];
    const joined = names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
    return [{ id: `unread_${item}`, text: template.replace('{L}', joined), templateIds: [`unread_${item}`] }];
  });
}

// One line per distinct cap of the covers the route claims.
function capLines(entries, labels) {
  const seen = new Set();
  const lines = [];
  for (const { cap, holdingId, text: quote } of entries) {
    const name = capText(cap, quote);
    const template = ['conflict', 'stated'].includes(cap.state) ? cap.state : cap.state === 'used' ? 'used' : name === null && cap.kind !== 'sub_limit' ? `${cap.kind}_unnamed` : cap.kind;
    // With nothing to name, or an "is printed" line for a cap no document shows, the "depends" line stands alone.
    if ((template === 'sub_limit' && name === null) || (cap.noDocument && template.endsWith('_unnamed'))) continue;
    const text = upperFirst(CAP_LINES[template].replaceAll('{L}', labelOf(labels, holdingId, UNKNOWN_COVER_LABEL)).replace('{C}', () => name));
    if (seen.has(text)) continue;
    seen.add(text);
    const id = `cap_${template}`;
    const nth = lines.filter((line) => line.templateIds[0] === id).length + 1;
    lines.push({ id: nth === 1 ? id : `${id}_${nth}`, text, templateIds: [id] });
  }
  return lines;
}

function moneyLine(showValues, opener) {
  const phrases = [];
  const templateIds = [];
  // Object order is the engine's insertion order (the key order of the `show` block in claim-route.js).
  for (const [key, value] of Object.entries(showValues ?? {})) {
    const phrase = SHOW_VALUE_PHRASES[key];
    if (!phrase) continue;
    if (key === 'waitEndsOn') {
      const date = longDate(value);
      if (!date) continue;
      phrases.push(phrase.replace('{V}', date));
    } else if (Number.isInteger(value) && value >= 0) {
      phrases.push(phrase.replace('{V}', rupees(value)));
    } else continue;
    templateIds.push(`money.${key}`);
  }
  return phrases.length ? { text: `${opener}${phrases.join('; ')}.`, templateIds } : null;
}

const leftOutLine = (item) => (item.unconfirmed ? (item.waitsOpen ? 'left_out_unconfirmed_wait' : 'left_out_unconfirmed') : item.undated ? 'left_out_undated' : 'left_out');
const leftOutId = (index) => (index === 0 ? 'left_out' : `left_out_${index + 1}`);

// A left-out cover whose line states the unpaid part; the others only say what could not be confirmed about them.
const statesUnpaid = (item) => item.undated || (item.unconfirmed && !item.waitsOpen);

// The unpaid part of the bill beside one cover that is not shown to pay. `sourced` false: the card has no printed row for an amount, so it names none.
function shortfallLine(item, unpaidInr, labels, sourced) {
  const { holdingId, undated, unconfirmed, waitsOpen, could } = item;
  // Only a policy whose read waits are all over, from its own start or for a patient not confirmed on it, is said to pay a part, with that condition.
  if (!statesUnpaid(item)) return { text: upperFirst(OPEN_WAIT_ROUTE_LINES[leftOutLine(item)].replace('{L}', labelOf(labels, holdingId, UNKNOWN_COVER_LABEL))), refs: [], values: [] };
  const upTo = could.sumRef !== null && could.paysInr < unpaidInr;
  const part = !sourced ? 'unsourced' : could.paysInr === null ? 'unclear' : could.paysInr >= unpaidInr ? 'all' : upTo ? 'up_to' : 'part';
  const since = sourced && !unconfirmed ? could.since : null;
  const text = OPEN_WAIT_ROUTE_LINES[unconfirmed ? 'shortfall_unconfirmed' : 'shortfall_undated'].replace('{L}', labelOf(labels, holdingId, UNKNOWN_COVER_LABEL))
    .replace('{R}', SHORTFALL_PARTS[part]).replace('{V}', rupees(unpaidInr)).replace('{P}', rupees(could.paysInr ?? 0)).replace('{S}', since ? ` on ${longDate(since)}` : '');
  return {
    text: upperFirst(text),
    refs: [since && could.sinceRef, part === 'up_to' && could.sumRef].filter(Boolean),
    values: [
      ...(since ? [{ value: { kind: 'date', iso: since }, trace: null }] : []),
      ...(part === 'up_to' ? [{ value: { kind: 'money', amountMinor: could.paysInr * 100 }, trace: { key: 'leftOutPaysInr', rule: `${CLAIM_ROUTE_RULE_ID}.leftOutPaysInr`, computedFrom: ['event.billInr', `covers.${holdingId}.siLeftInr`] } }] : []),
    ],
  };
}

// The values the answer guard may ground the Money line on: money in paise, the wait end date. Nothing else carries a number.
function ruleResultOf(result, caps = [], routed = result, shortfallValues = []) {
  const values = shortfallValues.map(({ value }) => value);
  const traces = shortfallValues.map(({ trace }) => trace).filter(Boolean);
  const showInputs = showInputsOf(routed);
  for (const [key, value] of Object.entries(result.showValues ?? {})) {
    if (key === 'waitEndsOn') values.push({ kind: 'date', iso: value });
    else if (Number.isInteger(value) && value >= 0) values.push({ kind: 'money', amountMinor: value * 100 });
    else continue;
    // No recorded inputs means no trace: a source is never invented. It is kept out of `inputs`, which guard C9 reads.
    if (showInputs[key]) traces.push({ key, rule: `${CLAIM_ROUTE_RULE_ID}.${key}`, computedFrom: [...showInputs[key]] });
  }
  // A cap the card names in rupees, so its number is grounded like the others.
  for (const { cap, holdingId } of caps) {
    if (cap.amountInr === null) continue;
    values.push({ kind: 'money', amountMinor: cap.amountInr * 100 });
    if (cap.state === 'used') traces.push({ key: 'treatmentCapInr', rule: `${CLAIM_ROUTE_RULE_ID}.treatmentCapInr`, computedFrom: [`covers.${holdingId}.treatmentCapInr`] });
  }
  // The verdict stays `unknown`: a route is a suggestion, not a covered / not covered decision, and the card contract has no route verdict.
  return { ruleResultId: CLAIM_ROUTE_RULE_ID, verdict: 'unknown', values, inputs: [], traces };
}

// The rows behind each shown co-pay or bonus amount, or null where one policy the amount comes from has no printed row.
function amountSources(routed, amountRows) {
  return new Map(Object.entries(ROWED_AMOUNTS).filter(([key]) => routed.showValues[key] !== undefined).map(([key, [input, kind]]) => {
    const rows = (showInputsOf(routed)[key] ?? []).map((ref) => ref.split('.')).filter((parts) => parts[0] === 'covers' && parts[2] === input).map((parts) => amountRows[parts[1]]?.[kind] ?? null);
    return [key, rows.length > 0 && rows.every(Boolean) ? rows : null];
  }));
}

const onCondition = (text) => `${SCHEME_FIRST_CONDITION}${lowerFirst(text)}`;

function schemeFirstLine(line, schemeId, labels) {
  const text = upperFirst(SCHEME_FIRST_LINE.replace('{L}', labelOf(labels, schemeId, UNKNOWN_COVER_LABEL)).replace('{R}', () => lowerFirst(line.text)));
  return { ...line, text, templateIds: [...line.templateIds, 'scheme_first'] };
}

/**
 * @param {{result:object, labels:Map<string,string>|object, wording:object[], exclusionsRead:boolean, hospital?:string|null}} input
 *   hospital: the one hospital the cashless answers were taken for (#501/#503 R19, stored by the owner); the card names it under the route line.
 * @returns {{lines:{id:string,text:string,templateIds:string[]}[], ruleResult:object, wording:object[], codeRuleId:'claim_route', memberIds:string[]}}
 */
export function buildClaimRouteCard({ result: routed, labels, wording: entries = [], exclusionsRead = false, hospital = null }) {
  // Markers from claim-route-inputs.js: a cover left out because its wait is open, a running wait whose end date is not sure, and a group cover's zero wait with no printed row.
  const leftOut = entries.filter((item) => item.leftOut);
  const groupNoWait = entries.find((item) => item.groupNoWait) ?? null;
  const wording = entries.filter((item) => !item.leftOut && !item.waitEndUnsure && !item.groupNoWait && !item.zeroUnprinted && !item.amountRows && !item.schemeFirst);
  const amountRows = entries.find((item) => item.amountRows)?.amountRows ?? null;
  const amounts = amountRows ? amountSources(routed, amountRows) : new Map();
  const schemeFirst = entries.find((item) => item.schemeFirst)?.schemeFirst ?? null;
  // The scheme is named by the first line, so it gets no left-out line of its own.
  const namedLater = leftOut.filter((item) => item.holdingId !== schemeFirst);
  const { waitEndsOn, copayInr } = routed.showValues;
  const otherValues = routed.showValues;
  // Part of the bill is left and a left-out cover may pay it, so no amount is called the family's own share.
  const short = leftOut.length > 0 && routed.route.coverIds.length > 0 && otherValues.outOfPocketInr > 0;
  // Beside the scheme's condition a wait end date of another policy would read as the scheme's.
  const dropEnd = waitEndsOn !== undefined && (schemeFirst !== null || entries.some((item) => item.waitEndUnsure));
  const dropCopay = copayInr !== undefined && short;
  const unrowed = [...amounts].filter(([, rows]) => rows === null).map(([key]) => key);
  const dropped = new Set([...(dropEnd ? ['waitEndsOn'] : []), ...(dropCopay ? ['copayInr'] : []), ...unrowed]);
  const result = dropped.size > 0 ? { ...routed, showValues: Object.fromEntries(Object.entries(routed.showValues).filter(([key]) => !dropped.has(key))) } : routed;
  const { route, runnerUp, reasons, showValues } = result;
  const reasonCodes = reasons.map((reason) => reason.code);
  // A forced cash route is the only cash route with no comfort-limit reason and no runner-up.
  const forced = route.kind === 'cash' && runnerUp === null && !reasonCodes.includes('UNDER_CASH_COMFORT');

  const citedRefs = new Set([...reasons.flatMap((reason) => reason.refs), ...leftOut.flatMap((item) => item.cite), ...(groupNoWait ? [groupNoWait.cite] : [])]);
  // Unread entries are markers, not sources: they become lines here and never leave as wording.
  // A cap counts only on a cover the route claims: lowering any other cover cannot change the route or its amounts.
  const capEntries = wording.filter((item) => item.cap && route.coverIds.includes(item.holdingId));
  const unknownCaps = capEntries.filter((item) => REMOVES_AMOUNT.has(item.cap.state));
  const notedCaps = capEntries.filter((item) => item.cap.state === 'noted');
  const amountUnknown = unknownCaps.length > 0;
  const capCuts = (id) => Object.values(showInputsOf(routed)).some((refs) => refs.includes(`covers.${id}.treatmentCapInr`));
  // A limit that was read, or read twice with different values, is not also listed as unread.
  const unreadEntries = wording.filter((item) => item.unread && !(amountUnknown && wording.some(({ cap, holdingId }) => cap && holdingId === item.holdingId && cap.kind === item.unread)));
  const cited = () => wording.filter((item) => !item.unread && !item.cap && citedRefs.has(item.ref));
  const sourced = cited().length > 0;
  const shortfalls = short ? namedLater.map((item) => shortfallLine(item, showValues.outOfPocketInr, labels, sourced)) : [];
  for (const { refs } of shortfalls) for (const ref of refs) citedRefs.add(ref);
  const citedWording = cited();
  // When no cover pays, the family pays the whole bill, so an unread limit cannot change the amount.
  const unread = forced ? [] : unreadLines(unreadEntries, labels);
  const memberIds = [...new Set(reasons.flatMap((reason) => reason.refs).map((ref) => /^members\.([^.]+)\./.exec(ref)?.[1]).filter(Boolean))];

  const lines = [];
  if (amountUnknown) {
    const names = [...new Set(unknownCaps.map((item) => labelOf(labels, item.holdingId, UNKNOWN_COVER_LABEL)))];
    lines.push({ id: 'route', text: CAP_LINES[unknownCaps.some((item) => item.cap.state === 'stated' || item.cap.noDocument) ? 'depends_stated' : 'depends'].replace('{L}', names.join(' and ')), templateIds: ['route.depends'] }, ...capLines(unknownCaps, labels));
    lines.push({ id: 'route_aside', text: CAP_LINES.route_aside.replace('{R}', lowerFirst(routeLine(route, labels))), templateIds: [`route.${route.kind}`] });
  } else lines.push({ id: 'route', text: routeLine(route, labels, { forced, short }), templateIds: [`route.${forced ? 'cash_forced' : route.kind}`] });
  // FOR LEGAL REVIEW: names the hospital the stored cashless answers are for, so the user can see which hospital the route assumed.
  if (typeof hospital === 'string' && hospital.trim() !== '') lines.push({ id: 'hospital', text: HOSPITAL_LINE.replace('{H}', hospital.trim()), templateIds: ['hospital'] });
  // With no cited wording the card has no source for the numbers, so it shows none.
  const opener = unread.length > 0 ? MONEY_OPENER_UNREAD : MONEY_OPENER;
  const money = citedWording.length > 0 ? moneyLine(short ? { ...showValues, outOfPocketInr: null } : showValues, schemeFirst === null ? opener : onCondition(opener)) : null;
  // The scheme had the line that stated the unpaid part of the bill, so the money line states it where no other left-out line does.
  const unsaid = schemeFirst !== null && short && !namedLater.some(statesUnpaid);
  if (money && unsaid) {
    money.text += SCHEME_FIRST_UNPAID.replace('{V}', rupees(showValues.outOfPocketInr));
    money.templateIds.push('money.unpaid');
  }
  if (money) lines.push({ id: 'money', ...money });
  else if (unsaid) lines.push({ id: 'unpaid', text: SCHEME_FIRST_UNPAID_PLAIN, templateIds: ['scheme_first.unpaid'] });
  shortfalls.forEach(({ text }, index) => lines.push({ id: leftOutId(index), text, templateIds: ['left_out'] }));
  // The first cover's amount is the first "pays" value of the engine, the second cover's is the balance.
  const paidBy = (id) => (route.coverIds[0] === id ? Object.entries(showValues).find(([key]) => key.endsWith('PaysInr'))?.[1] : showValues.balanceInr);
  const usedCaps = money ? capEntries.filter((item) => item.cap.state === 'used' && capCuts(item.holdingId) && paidBy(item.holdingId) <= item.cap.amountInr) : [];
  lines.push(...capLines([...usedCaps, ...notedCaps], labels));
  const shownCaps = [...unknownCaps, ...usedCaps, ...notedCaps];
  const shownWording = [...citedWording, ...shownCaps.filter((item) => item.ref !== null).map(({ cap: _cap, ...item }) => item)];
  // One source for one printed row, whether a reason cites it or an amount rests on it.
  for (const row of money ? [...amounts].filter(([key]) => showValues[key] !== undefined).flatMap(([, rows]) => rows ?? []) : []) {
    if (!shownWording.some((item) => item.holdingId === row.holdingId && item.text === row.text && item.page === row.page)) shownWording.push(row);
  }
  lines.push(...unread);
  const unsettled = leftOut.some((item) => item.unsettled);
  const noWaitUnprinted = (reason) => reason.code === 'GROUP_FIRST_DAY_ONE' && entries.some((item) => item.zeroUnprinted && item.holdingId === coverOfReason(reason));
  const sentences = reasons.filter((reason) => !noWaitUnprinted(reason) && !(unsettled && reason.code.startsWith('PRIORITY_')) && (!amountUnknown || !AMOUNT_REASONS.includes(reason.code))).map((reason) => {
    const template = REASON_SENTENCES[reason.code];
    if (!template) return null;
    // The only policy keeps its present wording: with no printed row about leaving the job, its cover is not named.
    const unnamed = reason.code === 'GROUP_ENDS_SOON' && (labels instanceof Map ? labels.size : Object.keys(labels).length) === 1 && reason.refs.at(-1).endsWith('.kind');
    const label = labelOf(labels, unnamed ? null : coverOfReason(reason), UNKNOWN_COVER_LABEL);
    // The label may open the sentence ("your personal policy ..."), so the first character is upper-cased after it is filled in.
    return { text: upperFirst(template.replace('{X}', label)), templateId: `reason.${reason.code}` };
  }).filter(Boolean);
  if (groupNoWait && !reasonCodes.includes('GROUP_FIRST_DAY_ONE')) {
    sentences.unshift({ text: upperFirst(REASON_SENTENCES.GROUP_FIRST_DAY_ONE.replace('{X}', labelOf(labels, groupNoWait.holdingId, UNKNOWN_COVER_LABEL))), templateId: 'reason.GROUP_FIRST_DAY_ONE' });
  }
  if (sentences.length) {
    lines.push({ id: 'why', text: `Why, for you: ${sentences.map((sentence) => sentence.text).join(' ')}`, templateIds: sentences.map((sentence) => sentence.templateId) });
  }
  // A left-out cover is named only with its wait, on its own line below.
  if (runnerUp && !runnerUp.coverIds.some((id) => leftOut.some((item) => item.holdingId === id))) {
    const other = routeLine(runnerUp, labels);
    if (other) lines.push({ id: 'other_option', text: `Other option: ${lowerFirst(other)}`, templateIds: [`other_option.${runnerUp.kind}`] });
  }
  if (!short) namedLater.forEach((item, index) => lines.push({ id: leftOutId(index), text: upperFirst(OPEN_WAIT_ROUTE_LINES[leftOutLine(item)].replace('{L}', labelOf(labels, item.holdingId, UNKNOWN_COVER_LABEL))), templateIds: ['left_out'] }));
  if (exclusionsRead === false) lines.push({ id: 'exclusions_not_checked', text: EXCLUSIONS_NOT_CHECKED, templateIds: ['exclusions_not_checked'] });
  lines.push({ id: 'final_decision', text: FINAL_CLAIM_DECISION_LINE, templateIds: ['final_decision'] });

  if (schemeFirst !== null) {
    lines[0] = schemeFirstLine(lines[0], schemeFirst, labels);
    const shortfallIds = new Set(shortfalls.flatMap((_, index) => (statesUnpaid(namedLater[index]) ? [leftOutId(index)] : [])));
    for (const line of lines) {
      if (line.id === 'why') line.text = line.text.replace('Why, for you: ', SCHEME_FIRST_WHY);
      else if (line.id === 'route_aside' || line.id === 'other_option' || line.id.startsWith('cap_used') || shortfallIds.has(line.id)) line.text = onCondition(line.text);
    }
  }

  return { lines, ruleResult: ruleResultOf(result, shownCaps, routed, shortfalls.flatMap(({ values }) => values)), wording: shownWording, codeRuleId: CLAIM_ROUTE_RULE_ID, memberIds };
}

/**
 * @param {{missing:{key:string, coverId:string|null}[], labels:Map<string,string>|object}} input
 * @returns {{lines:{id:string,text:string,templateIds:string[]}[]}}
 */
export function buildNeedsAnswersCard({ missing, labels }) {
  if (missing[0]?.key === OPEN_WAIT_KEY) return buildOpenWaitCard({ item: missing[0], labels });
  const ordered = missing
    .filter((item) => MISSING_KEYS.includes(item.key))
    .map((item, index) => ({ item, index }))
    .sort((a, b) => (MISSING_KEYS.indexOf(a.item.key) - MISSING_KEYS.indexOf(b.item.key)) || (a.index - b.index))
    .map(({ item }) => item);
  const questions = [];
  for (const { key, coverId } of ordered) {
    const text = NEEDS_QUESTIONS[key].replace('{L}', labelOf(labels, coverId, UNKNOWN_COVER_LABEL));
    if (!questions.some((question) => question.text === text)) questions.push({ key, text });
    if (questions.length === MAX_QUESTIONS) break;
  }
  // Ids come from the missing key, not the position, so a question keeps its id whatever else is asked.
  const asked = new Map();
  const lines = questions.map(({ key, text }) => {
    const nth = (asked.get(key) ?? 0) + 1;
    asked.set(key, nth);
    return { id: nth === 1 ? `question_${key}` : `question_${key}_${nth}`, text: `- ${text}`, templateIds: [`needs.${key}`] };
  });
  return { lines: [{ id: 'lead', text: NEEDS_LEAD, templateIds: ['needs.lead'] }, ...lines] };
}

// FOR LEGAL REVIEW: the answer for a household with exactly one cover in play: no cover comparison is asked.
export const SINGLE_COVER_LINES = Object.freeze([
  'This is the only policy on file, so the claim goes to it.', // FOR LEGAL REVIEW
  'For a planned stay, ask the hospital if it is cashless with your insurer and get pre-authorisation before admission.', // FOR LEGAL REVIEW
  'Otherwise pay the hospital and claim reimbursement within the time limit in your policy.', // FOR LEGAL REVIEW
  'If you hold another cover (for example from work) that is not added here, add it to compare.', // FOR LEGAL REVIEW
]);

export const SINGLE_COVER_LINE_IDS = Object.freeze(['route', 'single_cover_planned_stay', 'single_cover_reimbursement', 'single_cover_other_cover']);
const SINGLE_COVER_TEMPLATE_IDS = Object.freeze(['single_cover.only_policy', 'single_cover.planned_stay', 'single_cover.reimbursement', 'single_cover.other_cover']);

/**
 * @param {{labels:Map<string,string>|object, holdingId:string}} input  labels and holdingId are kept for the caller's trace; the lines are fixed.
 * @returns {{lines:{id:string,text:string,templateIds:string[]}[], ruleResult:null, wording:object[], codeRuleId:null, memberIds:string[]}}
 */
export function buildSingleCoverCard({ labels, holdingId }) { // eslint-disable-line no-unused-vars
  return {
    lines: SINGLE_COVER_LINES.map((text, index) => ({ id: SINGLE_COVER_LINE_IDS[index], text, templateIds: [SINGLE_COVER_TEMPLATE_IDS[index]] })),
    ruleResult: null, wording: [], codeRuleId: null, memberIds: [],
  };
}

// Line order: the waits (does it pay at all), then the read caps (how much), then the fixed one-policy steps. No amount is worked out here, so a cap
// is only named, never called applied.
function buildOpenWaitCard({ item, labels }) {
  const base = buildSingleCoverCard({ labels, holdingId: item.coverId });
  const label = labelOf(labels, item.coverId, UNKNOWN_COVER_LABEL);
  const opened = (line) => (item.schemeFirst ? schemeFirstLine(line, item.schemeFirst, labels) : line);
  if (item.unread) return { ...base, lines: [opened({ id: 'route', text: WAITS_UNREAD_LINE, templateIds: ['single_cover.waits_unread'] }), ...base.lines.slice(1)] };
  const joining = item.joiningUnread ?? null;
  const first = joining ? (joining.iso ? 'joining_dated' : 'joining') : null;
  const waitLines = item.waits.map((wait, index) => ({
    id: index === 0 ? 'route' : `wait_${index + 1}`,
    text: (index === 0 && !item.only ? OPEN_WAIT_ROUTE_LINES : OPEN_WAIT_LINES)[index === 0 && first ? first : `${index === 0 ? '' : 'also_'}${wait.endsOn ? 'dated' : 'undated'}`].replace('{L}', label).replace('{W}', OPEN_WAIT_TOPICS[wait.factKey]).replace('{P}', OPEN_WAIT_SOURCES[wait.source])
      .replace('{V}', longDate(index === 0 && first ? joining.iso : wait.endsOn) ?? '') + (wait.unlisted && !joining ? OPEN_WAIT_LINES.unlisted : ''),
    templateIds: [index === 0 ? 'single_cover.wait_depends' : 'single_cover.wait_also'],
  }));
  // Every wait listed here is over on the one condition the first line states, so the other waits need no line of their own.
  if (joining) waitLines.splice(1);
  if (item.disputed) waitLines.push({ id: 'wait_disputed', text: OPEN_WAIT_ROUTE_LINES.disputed, templateIds: ['single_cover.wait_disputed'] });
  if (item.alsoOpen?.length > 0) waitLines.push({ id: 'wait_also_open', text: OPEN_WAIT_ROUTE_LINES.also_open.replace('{L}', item.alsoOpen.map((id) => labelOf(labels, id, UNKNOWN_COVER_LABEL)).join(' and ')), templateIds: ['single_cover.wait_also_open'] });
  if (item.unconfirmedOn?.length > 0) waitLines.push({ id: 'wait_also_unconfirmed', text: OPEN_WAIT_ROUTE_LINES.also_unconfirmed.replace('{L}', item.unconfirmedOn.map((id) => labelOf(labels, id, UNKNOWN_COVER_LABEL)).join(' and ')), templateIds: ['single_cover.wait_also_unconfirmed'] });
  // Policies whose own printed member list does not hold the patient.
  (item.notListedOn ?? []).forEach((id, index) => waitLines.push({ id: index === 0 ? 'not_on_cover' : `not_on_cover_${index + 1}`, text: upperFirst(REASON_SENTENCES.MEMBER_NOT_COVERED.replace('{X}', labelOf(labels, id, UNKNOWN_COVER_LABEL))), templateIds: ['reason.MEMBER_NOT_COVERED'] }));
  const caps = item.caps.map((entry) => ({
    ...entry,
    // A figure needs its printed row beside it, as for the date of a wait.
    cap: { ...entry.cap, state: entry.cap.state === 'used' ? 'unknown' : entry.cap.state, ...(entry.ref === null && { amountInr: null, printed: null }) },
  }));
  const wording = [joining?.quote, ...item.waits.map((wait) => wait.quote), ...caps.filter((entry) => entry.ref !== null).map(({ cap: _cap, ...entry }) => entry)].filter(Boolean);
  const values = [
    ...(joining?.iso ? [{ kind: 'date', iso: joining.iso }] : []),
    ...item.waits.filter((wait) => wait.endsOn).map((wait) => ({ kind: 'date', iso: wait.endsOn })),
    ...caps.filter(({ cap }) => cap.amountInr !== null).map(({ cap }) => ({ kind: 'money', amountMinor: cap.amountInr * 100 })),
  ];
  return {
    ...base,
    lines: [opened(waitLines[0]), ...waitLines.slice(1), ...capLines(caps, labels), ...base.lines.slice(1)],
    ruleResult: values.length > 0 ? { ruleResultId: CLAIM_ROUTE_RULE_ID, verdict: 'unknown', values, inputs: [], traces: [] } : null,
    wording,
    codeRuleId: values.length > 0 ? CLAIM_ROUTE_RULE_ID : null,
    memberIds: item.memberId ? [item.memberId] : [],
  };
}
