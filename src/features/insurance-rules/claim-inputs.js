// Claim-input adapter (#501 T3): turns what the family file holds (policy facts, setup rows, stored claim answers) into the scenario that
// routeClaim() takes, and lists what is still missing. It exists because the engine defaults every unknown cover field in the claimant's favour
// (copay 0, no room cap, no waits, bonus never lost), so an unknown input must be named here as blocking or as a caveat and never passed as a known fact.
// Pure: no I/O, no clock, no model call. The rules are design.md "Field map" and "Group taps" of #501.
//
// Result: { ready, scenario, missing, unknown, assumptions, provenance }.
//   ready      false while any blocking input is missing; the scenario is null then, so a half-known scenario can never be routed.
//   missing    blocking items { coverId | null, field, questionId | null } (questionId names the claim question that answers it).
//   unknown    caveats { coverId | null, field, reason }: the engine default was passed and the card must say so.
//   assumptions a rule the adapter applied on its own (never a user fact), for the claims-expert review.
//   provenance { '<coverId>.<field>' | 'household.<field>': 'own_pdf' | 'ida_wording' | 'reviewed' | 'user_stated' | 'directory' | 'derived' | 'default' | 'not_needed' }.

import { CLAIM_PRIORITIES, CB_ON_CLAIM, HIGH_COST_CATEGORIES } from './claim-route.js';
import { TREATMENT_CATEGORY } from './claim-route-inputs.js';

// Holding kind (policy_holdings.kind) to engine cover kind. null leaves the cover out: a critical-illness or other holding pays a fixed sum or
// something else, so routing a bill over it would be wrong.
const ENGINE_KIND_OF = Object.freeze({ retail_health: 'retail', group_health: 'group', top_up: 'top_up', govt_scheme: 'govt', critical_illness: null, other: null });

// PROVISIONAL, for claims-expert review. Setup condition ids (src/contracts/holding-setup.js CONDITIONS) to the engine's event categories.
// No setup id maps to orthopaedic, dermatology, digestive or maternity; `other` has no category and is counted as unknown, never guessed.
export const CONDITION_CATEGORY = Object.freeze({
  diabetes: 'endocrine',
  thyroid: 'endocrine',
  hypertension: 'cardiac',
  heart_disease: 'cardiac',
  kidney: 'renal',
  cancer_history: 'cancer',
  asthma: 'respiratory',
  mental_health: 'mental_health',
  other: null,
});

// PROVISIONAL, for claims-expert review. The categories an event may carry: the treatment vocabulary, the condition categories and the
// engine's high-cost list. Only used to recognise a maternity event; an unknown category is never blocking.
export const CLAIM_EVENT_CATEGORIES = Object.freeze([...new Set([
  ...Object.keys(TREATMENT_CATEGORY), ...Object.values(CONDITION_CATEGORY).filter(Boolean), ...HIGH_COST_CATEGORIES,
])].sort());

// Fact key to the engine's term topic (claim-route.js TERM_TOPICS). A user-stated tap gives no term: the engine falls back to field refs.
export const FACT_TERM_TOPICS = Object.freeze({
  waiting_ped: 'ped_wait',
  waiting_maternity: 'category_wait',
  room_rent_limit: 'room_cap',
  room_rent_text: 'room_cap',
  sum_insured: 'sum_insured',
  clause_exclusion: 'exclusion',
  ncb_current: 'cumulative_bonus',
  ncb_on_claim: 'cumulative_bonus',
});

const MAX_TERM_TEXT = 2000;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const SI_LEFT_FRACTION = Object.freeze({ most: 0.75, half: 0.5, little: 0.25, none: 0 });
const AT_ACTUALS = /^\s*at\s+actuals?\s*\.?\s*$/i;

// ---------- units ----------

/** Rupees = floor(amountMinor / 100). Null for anything that is not a non-negative whole number of paise. */
export const rupeesOf = amountMinor => (Number.isSafeInteger(amountMinor) && amountMinor >= 0 ? Math.floor(amountMinor / 100) : null);

/**
 * Months = days / 365 * 12 when days is a whole number of years, else ceil(days / 30). Rounding up is the safe side: a wait is never shortened.
 * 730 days is 24 months, 90 is 3, 270 is 9, 1 is 1.
 */
export function daysToMonths(days) {
  if (!Number.isSafeInteger(days) || days < 0) return null;
  return days % 365 === 0 ? (days / 365) * 12 : Math.ceil(days / 30);
}

/** `inr_200000` to 200000. Null for any other id. */
export function bandToInr(band) {
  const match = typeof band === 'string' ? /^inr_(\d+)$/.exec(band) : null;
  return match ? Number(match[1]) : null;
}

/** `pct_20` to 20, and a basis-points value `{ bp: 50 }` to 0.5. Null for any other input. */
export function bandToPct(input) {
  if (typeof input === 'string') {
    const match = /^pct_(\d+)$/.exec(input);
    return match ? Number(match[1]) : null;
  }
  return Number.isInteger(input?.bp) && input.bp >= 0 ? input.bp / 100 : null;
}

const monthsOfBand = band => {
  const match = typeof band === 'string' ? /^months_(\d+)$/.exec(band) : null;
  return match ? Number(match[1]) : null;
};

// ---------- reading helpers ----------

const PROVENANCE_OF_TIER = Object.freeze({ own_pdf: 'own_pdf', ida_wording: 'ida_wording', user_declaration: 'user_stated' });

function provenanceOfFact(fact) {
  if (fact.status === 'reviewed_reference') return 'reviewed';
  return PROVENANCE_OF_TIER[fact.sourceTier] ?? 'default';
}

const dayOf = value => {
  const day = value instanceof Date ? value.toISOString().slice(0, 10) : String(value ?? '').slice(0, 10);
  return ISO_DAY.test(day) ? day : null;
};

function buildCover({ holding, engineKind, asOf, eventMemberId, eventCategory, hospitalRefs, sink }) {
  const id = holding.id;
  const prov = (field, source) => { sink.provenance[`${id}.${field}`] = source; };
  const block = (field, questionId = null) => sink.missing.push({ coverId: id, field, questionId });
  const caveat = (field, reason) => sink.unknown.push({ coverId: id, field, reason });
  const facts = new Map((holding.facts ?? []).map(fact => [fact.factKey, fact]));
  const answers = holding.answers ?? {};
  const answer = key => answers[key]?.value;
  // A group tap only fills a gap for a group cover. A retail holding with stale group rows (the kind was changed) ignores them, so they can never
  // turn into a known copay 0 or no room cap.
  const tapsApply = engineKind === 'group';
  const tap = key => (tapsApply ? answer(key) : undefined);
  const usedTerms = [];
  const useTerm = fact => { if (fact && FACT_TERM_TOPICS[fact.factKey] && typeof fact.quote === 'string' && fact.quote.trim()) usedTerms.push(fact); };

  const memberRows = (holding.memberRows ?? []).filter(row => typeof row.memberId === 'string');
  const memberIds = [...new Set(memberRows.map(row => row.memberId))];
  if (memberIds.length === 0) block('memberIds');
  prov('memberIds', 'own_pdf');

  // Sum insured
  const siFact = facts.get('sum_insured');
  const sumInsuredInr = rupeesOf(siFact?.value?.amountMinor);
  if (sumInsuredInr === null) block('sumInsuredInr');
  else { prov('sumInsuredInr', provenanceOfFact(siFact)); useTerm(siFact); }

  // SI left: the owner's two taps. Stale after the policy year turns over or after the policy ended.
  const startFact = facts.get('start_date');
  const periodFact = facts.get('policy_period');
  const policyYearStart = dayOf(startFact?.value?.iso) ?? dayOf(periodFact?.value?.startIso);
  const endDay = dayOf(facts.get('end_date')?.value?.iso) ?? dayOf(periodFact?.value?.endIso);
  let siLeftInr = null;
  const used = answer('claim_used_this_year');
  if (used === undefined) block('siLeftInr', 'claim.used_this_year');
  else {
    const fraction = used === true ? SI_LEFT_FRACTION[answer('claim_si_left_band')] : 1;
    const answeredDays = [answers.claim_used_this_year, ...(used === true && answers.claim_si_left_band ? [answers.claim_si_left_band] : [])].map(item => dayOf(item?.createdAt));
    const stale = (policyYearStart !== null && answeredDays.some(day => day === null || day < policyYearStart)) || (endDay !== null && asOf > endDay);
    if (stale) block('siLeftInr', 'claim.used_this_year');
    else if (fraction === undefined) block('siLeftInr', 'claim.si_left_band');
    else if (sumInsuredInr !== null) {
      // The lower bound of the band, so the card never promises more than is left.
      siLeftInr = used === true ? Math.floor(sumInsuredInr * fraction) : sumInsuredInr;
      prov('siLeftInr', 'user_stated');
    }
    if (!stale && policyYearStart === null) sink.assumptions.push({ coverId: id, field: 'siLeftInr', assumption: 'policy_year_start_unknown_answer_not_checked_for_age' });
  }

  // Cumulative bonus
  const ncbFact = facts.get('ncb_current');
  let cumulativeBonusInr = 0;
  let bonusKnown = true;
  if (ncbFact && sumInsuredInr !== null && Number.isInteger(ncbFact.value?.bp)) {
    cumulativeBonusInr = Math.floor((sumInsuredInr * ncbFact.value.bp) / 10000);
    prov('cumulativeBonusInr', provenanceOfFact(ncbFact));
    useTerm(ncbFact);
  } else if (engineKind === 'retail' || engineKind === 'top_up') {
    const band = bandToInr(answer('claim_cb_amount_band'));
    if (band !== null) { cumulativeBonusInr = band; prov('cumulativeBonusInr', 'user_stated'); } else { bonusKnown = false; caveat('cumulativeBonusInr', 'not_known'); prov('cumulativeBonusInr', 'default'); }
  } else if (engineKind === 'group' || engineKind === 'govt') {
    prov('cumulativeBonusInr', 'derived');
  } else { bonusKnown = false; caveat('cumulativeBonusInr', 'not_known'); prov('cumulativeBonusInr', 'default'); }

  // Bonus rule on a claim: a product term, never asked.
  const onClaimFact = facts.get('ncb_on_claim');
  let cbOnClaim = null;
  if (CB_ON_CLAIM.includes(onClaimFact?.value?.value)) { cbOnClaim = onClaimFact.value.value; prov('cbOnClaim', provenanceOfFact(onClaimFact)); useTerm(onClaimFact); }
  else if (bonusKnown && cumulativeBonusInr === 0) prov('cbOnClaim', 'not_needed');
  else { caveat('cbOnClaim', 'not_read'); prov('cbOnClaim', 'default'); }

  // Copay: a reading wins, then the group tap, else a caveat.
  let copayPct = 0;
  const copayFact = facts.get('copay_percent');
  if (bandToPct(copayFact?.value) !== null) { copayPct = bandToPct(copayFact.value); prov('copayPct', provenanceOfFact(copayFact)); }
  else if (tap('claim_copay_applies') === false) { prov('copayPct', 'user_stated'); }
  else if (tap('claim_copay_applies') === true) {
    const band = bandToPct(tap('claim_copay_band'));
    if (band === null) block('copayPct', 'claim.group.copay_band');
    else { copayPct = band; prov('copayPct', 'user_stated'); }
  } else { caveat('copayPct', 'not_known'); prov('copayPct', 'default'); }

  // Room cap per day: a printed amount, "at actuals", the group tap, else a caveat. null means no cap.
  let roomCapInrPerDay = null;
  const roomLimitFact = facts.get('room_rent_limit');
  const roomTextFact = facts.get('room_rent_text');
  if (rupeesOf(roomLimitFact?.value?.amountMinor) !== null) { roomCapInrPerDay = rupeesOf(roomLimitFact.value.amountMinor); prov('roomCapInrPerDay', provenanceOfFact(roomLimitFact)); useTerm(roomLimitFact); }
  else if (typeof roomTextFact?.value?.text === 'string' && AT_ACTUALS.test(roomTextFact.value.text)) { prov('roomCapInrPerDay', provenanceOfFact(roomTextFact)); useTerm(roomTextFact); }
  else if (tap('claim_room_limit_applies') === false) { prov('roomCapInrPerDay', 'user_stated'); }
  else if (tap('claim_room_limit_applies') === true) {
    const band = tap('claim_room_cap_band');
    const percentOfSi = typeof band === 'string' ? /^pct_(\d+)_si$/.exec(band) : null;
    const cap = percentOfSi && sumInsuredInr !== null ? Math.floor((sumInsuredInr * Number(percentOfSi[1])) / 100) : bandToInr(band);
    if (cap === null) block('roomCapInrPerDay', 'claim.group.room_cap_band');
    else { roomCapInrPerDay = cap; prov('roomCapInrPerDay', 'user_stated'); }
  } else { caveat('roomCapInrPerDay', 'not_known'); prov('roomCapInrPerDay', 'default'); }

  // Proportionate deduction only matters when a cap applies. Unknown means the standard clause is assumed (claims-expert review).
  const proportionalFact = facts.get('room_rent_proportional');
  let proportionalDeduction = false;
  if (roomCapInrPerDay === null) prov('proportionalDeduction', 'not_needed');
  else if (typeof proportionalFact?.value?.value === 'boolean') { proportionalDeduction = proportionalFact.value.value; prov('proportionalDeduction', provenanceOfFact(proportionalFact)); }
  else {
    proportionalDeduction = true;
    sink.assumptions.push({ coverId: id, field: 'proportionalDeduction', assumption: 'standard_proportionate_deduction_clause' });
    prov('proportionalDeduction', 'default');
  }

  // PED wait
  let pedWaitMonths = 0;
  const pedFact = facts.get('waiting_ped');
  if (daysToMonths(pedFact?.value?.days) !== null) { pedWaitMonths = daysToMonths(pedFact.value.days); prov('pedWaitMonths', provenanceOfFact(pedFact)); useTerm(pedFact); }
  else if (tap('claim_ped_day_one') === true) { prov('pedWaitMonths', 'user_stated'); }
  else if (tap('claim_ped_day_one') === false) {
    const months = monthsOfBand(tap('claim_ped_wait_band'));
    if (months === null) block('pedWaitMonths', 'claim.group.ped_wait_band');
    else { pedWaitMonths = months; prov('pedWaitMonths', 'user_stated'); }
  } else { caveat('pedWaitMonths', 'not_known'); prov('pedWaitMonths', 'default'); }

  // Category waits and exclusions. The engine has no field for a specific-disease or initial wait, and no category reading of an exclusion exists.
  const waits = [];
  const exclusions = [];
  const maternityFact = facts.get('waiting_maternity');
  const maternityEvent = eventCategory === 'maternity' && CLAIM_EVENT_CATEGORIES.includes(eventCategory);
  if (daysToMonths(maternityFact?.value?.days) !== null) { waits.push({ category: 'maternity', months: daysToMonths(maternityFact.value.days) }); prov('waits', provenanceOfFact(maternityFact)); useTerm(maternityFact); }
  else if (tap('claim_maternity_day_one') === true) prov('waits', 'user_stated');
  else if (tap('claim_maternity_day_one') === false) {
    const band = tap('claim_maternity_wait_band');
    if (band === 'not_covered') { exclusions.push('maternity'); prov('waits', 'user_stated'); }
    else if (monthsOfBand(band) !== null) { waits.push({ category: 'maternity', months: monthsOfBand(band) }); prov('waits', 'user_stated'); }
    else if (maternityEvent) block('waits', 'claim.group.maternity_wait_band');
    else { caveat('waits', 'maternity_wait_not_known'); prov('waits', 'default'); }
  } else { caveat('waits', 'maternity_wait_not_known'); prov('waits', 'default'); }
  caveat('waits', 'specific_and_initial_waits_not_modelled');
  caveat('exclusions', 'no_category_reading');
  prov('exclusions', exclusions.length > 0 ? 'user_stated' : 'default');
  const exclusionFact = facts.get('clause_exclusion');
  useTerm(exclusionFact);

  // Cover start. Needed only when a wait could apply; otherwise asOf is passed and the field is marked not needed.
  const eventRow = memberRows.find(row => row.memberId === eventMemberId);
  const startCandidates = [
    [dayOf(eventRow?.insuredSince), 'own_pdf'],
    [dayOf(facts.get('continuous_coverage_since')?.value?.iso), provenanceOfFact(facts.get('continuous_coverage_since') ?? {})],
    [dayOf(startFact?.value?.iso), startFact ? provenanceOfFact(startFact) : 'default'],
    [dayOf(periodFact?.value?.startIso), periodFact ? provenanceOfFact(periodFact) : 'default'],
  ];
  const [coverStartDay, coverStartSource] = startCandidates.find(([day]) => day !== null) ?? [null, null];
  let coverStart = asOf;
  if (coverStartDay !== null) { coverStart = coverStartDay; prov('coverStart', coverStartSource); }
  else if (pedWaitMonths > 0 || waits.length > 0) block('coverStart');
  else prov('coverStart', 'not_needed');

  // Cashless here: the owner's stated answer, then the public directory for a retail or top-up cover only (a group or government network is the
  // TPA's or the scheme's, not the directory's), else blocking.
  const stated = hospitalRefs.map(ref => (holding.cashlessList ?? []).find(item => item.ref === ref)).find(Boolean);
  let cashlessHere = false;
  if (typeof stated?.cashless === 'boolean') { cashlessHere = stated.cashless; prov('cashlessHere', 'user_stated'); }
  else if ((engineKind === 'retail' || engineKind === 'top_up') && typeof holding.directoryCashless === 'boolean') { cashlessHere = holding.directoryCashless; prov('cashlessHere', 'directory'); }
  else block('cashlessHere');

  // Government scheme primary flag. NULL means never asked: false, with a caveat.
  let primary = false;
  if (engineKind === 'govt') {
    if (holding.claimPrimary === true) { primary = true; prov('primary', 'user_stated'); }
    else if (holding.claimPrimary === false) prov('primary', 'user_stated');
    else { caveat('primary', 'not_asked'); prov('primary', 'default'); }
  } else prov('primary', 'not_needed');

  // Deductible: a top-up has no default.
  let deductibleInr = 0;
  const deductibleFact = facts.get('deductible');
  if (rupeesOf(deductibleFact?.value?.amountMinor) !== null) { deductibleInr = rupeesOf(deductibleFact.value.amountMinor); prov('deductibleInr', provenanceOfFact(deductibleFact)); }
  else if (engineKind === 'top_up') {
    const band = bandToInr(answer('claim_top_up_deductible'));
    if (band === null) block('deductibleInr', 'claim.top_up_deductible');
    else { deductibleInr = band; prov('deductibleInr', 'user_stated'); }
  } else { caveat('deductibleInr', 'not_known'); prov('deductibleInr', 'default'); }

  const terms = usedTerms.map((fact, index) => ({ ref: `${id}.t${index + 1}`, topic: FACT_TERM_TOPICS[fact.factKey], text: fact.quote.trim().slice(0, MAX_TERM_TEXT) }));

  return {
    id, kind: engineKind, memberIds, sumInsuredInr, siLeftInr, cumulativeBonusInr, cbOnClaim, copayPct, roomCapInrPerDay, proportionalDeduction, coverStart,
    pedWaitMonths, waits, exclusions, cashlessHere, primary, deductibleInr, terms,
  };
}

// The category of one setup condition across the holdings that cover the member. Listed on the schedule or declared to the insurer on any of
// them is true; every declaration saying "not told" is false; anything else is null (the engine then does not apply the wait, so it is a caveat).
function conditionsOfMember(member, sink) {
  const byCondition = new Map();
  for (const observation of member.observations ?? []) {
    if (!byCondition.has(observation.conditionId)) byCondition.set(observation.conditionId, []);
    byCondition.get(observation.conditionId).push(observation);
  }
  const out = [];
  for (const [conditionId, observations] of byCondition) {
    const category = CONDITION_CATEGORY[conditionId] ?? null;
    if (category === null) { sink.unknown.push({ coverId: null, field: `members.${member.id}.conditions`, reason: 'condition_has_no_category' }); continue; }
    let declaredToInsurer = null;
    if (observations.some(item => item.listed === true || item.declaredToInsurer === true)) declaredToInsurer = true;
    else if (observations.every(item => item.declaredToInsurer === false)) declaredToInsurer = false;
    else sink.unknown.push({ coverId: null, field: `members.${member.id}.conditions`, reason: 'declared_to_insurer_not_known' });
    out.push({ category, declaredToInsurer });
  }
  return out;
}

/**
 * @param {{ asOf: string, eventMemberId: string, eventCategory?: string|null, hospitalRef?: string|string[]|null, household: object, members: object[], holdings: object[] }} input
 *   eventCategory is optional: the maternity band is blocking only for a maternity event, and the event itself belongs to the chat card (#503).
 *   household: { answers: { claim_priority, claim_cash_comfort, claim_group_exit } as option ids }
 *   members: [{ id, observations: [{ conditionId, listed, declaredToInsurer }] }]
 *   holdings: [{ id, kind, kindSource, claimPrimary, memberRows: [{ memberId, insuredSince }], facts: [{ factKey, status, sourceTier, value, quote }],
 *     answers: { <claim key>: { value, createdAt } }, cashlessList: [{ ref, cashless }], directoryCashless: boolean | null }]
 */
export function buildScenario({ asOf, eventMemberId, eventCategory = null, hospitalRef = null, household = {}, members = [], holdings = [] } = {}) {
  const sink = { missing: [], unknown: [], assumptions: [], provenance: {} };
  const hospitalRefs = [hospitalRef].flat().filter(ref => typeof ref === 'string' && ref !== '');
  const covers = [];

  for (const holding of holdings) {
    if (holding.kindSource === 'default') { sink.missing.push({ coverId: holding.id, field: 'kind', questionId: 'claim.cover_kind' }); continue; }
    const engineKind = ENGINE_KIND_OF[holding.kind] ?? null;
    if (engineKind === null) { sink.unknown.push({ coverId: holding.id, field: 'kind', reason: 'not_a_claim_cover' }); continue; }
    covers.push(buildCover({ holding, engineKind, asOf, eventMemberId, eventCategory, hospitalRefs, sink }));
  }
  if (covers.length === 0 && sink.missing.length === 0) sink.missing.push({ coverId: null, field: 'covers', questionId: null });

  const answers = household.answers ?? {};
  const priority = CLAIM_PRIORITIES.includes(answers.claim_priority) ? answers.claim_priority : null;
  const cashComfortInr = bandToInr(answers.claim_cash_comfort);
  sink.provenance['household.priority'] = priority === null ? 'default' : 'user_stated';
  sink.provenance['household.cashComfortInr'] = cashComfortInr === null ? 'default' : 'user_stated';
  const groupCovers = covers.filter(cover => cover.kind === 'group');
  let groupExitWithinMonths = null;
  if (groupCovers.length > 0) {
    const exit = monthsOfBand(answers.claim_group_exit);
    if (answers.claim_group_exit === undefined || answers.claim_group_exit === null) { sink.unknown.push({ coverId: null, field: 'groupExitWithinMonths', reason: 'not_known' }); sink.provenance['household.groupExitWithinMonths'] = 'default'; }
    else { groupExitWithinMonths = exit; sink.provenance['household.groupExitWithinMonths'] = 'user_stated'; }
    if (groupCovers.length > 1) sink.unknown.push({ coverId: null, field: 'groupExitWithinMonths', reason: 'one_answer_for_several_group_covers' });
  } else sink.provenance['household.groupExitWithinMonths'] = 'not_needed';

  // The patient is always listed so the engine can say "not covered"; the other members are the people on a cover.
  const listed = new Set([eventMemberId, ...covers.flatMap(cover => cover.memberIds)]);
  const scenarioMembers = [...listed].map(id => ({ id, conditions: conditionsOfMember(members.find(member => member.id === id) ?? { id }, sink) }));

  const ready = sink.missing.length === 0;
  const scenario = ready ? { household: { priority, cashComfortInr, groupExitWithinMonths }, members: scenarioMembers, covers } : null;
  return { ready, scenario, missing: sink.missing, unknown: sink.unknown, assumptions: sink.assumptions, provenance: sink.provenance };
}

/**
 * #501/#503 R19: the stored claim answers in the shape the chat card's input adapter takes (buildClaimRouteScenario `answers`), read with the same
 * rules buildScenario applies (one copy of the SI-left staleness rule, the bands and the bonus rule). It never decides a route: a value that
 * buildCover would block or leave unread is simply left out, so the chat adapter keeps asking for it.
 * Hospital: chat reads no hospital from the message. When the stored cashless answers of the household hold exactly ONE hospital ref and every
 * cover the route can use has an answer for that ref, that ref is the turn's hospital and each cover's cashless answer for it is passed on.
 * With 0 refs, 2+ refs or a cover missing the ref, no cover gets a cashless answer and `hospitalRef` is null.
 * Same input shapes as buildScenario. Pure.
 * @returns {{ covers: Object<string, { kind?: string, cashlessHere?: boolean, siLeftInr?: number, cbOnClaim?: string, primary?: boolean }>,
 *   household: { cashComfortInr?: number, priority?: string, groupExitWithinMonths?: number }, hospitalRef: string|null }}
 */
export function chatAnswersOf({ asOf, holdings = [], household = {} } = {}) {
  const usable = holdings.filter(holding => holding.kindSource !== 'default' && (ENGINE_KIND_OF[holding.kind] ?? null) !== null);
  const refs = new Set(holdings.flatMap(holding => (holding.cashlessList ?? []).map(item => item.ref)));
  const [onlyRef] = refs;
  const hospitalRef = refs.size === 1 && usable.length > 0 && usable.every(holding => (holding.cashlessList ?? []).some(item => item.ref === onlyRef)) ? onlyRef : null;

  const covers = {};
  for (const holding of holdings) {
    const cover = {};
    if (usable.includes(holding)) {
      cover.kind = holding.kind;
      const sink = { missing: [], unknown: [], assumptions: [], provenance: {} };
      const built = buildCover({ holding, engineKind: ENGINE_KIND_OF[holding.kind], asOf, eventMemberId: null, eventCategory: null, hospitalRefs: hospitalRef ? [hospitalRef] : [], sink });
      if (Number.isInteger(built.siLeftInr)) cover.siLeftInr = built.siLeftInr;
      if (built.cbOnClaim !== null) cover.cbOnClaim = built.cbOnClaim;
      if (hospitalRef && sink.provenance[`${holding.id}.cashlessHere`] === 'user_stated') cover.cashlessHere = built.cashlessHere;
      // Only a govt scheme has a primary answer; a never-asked (null) answer is left out so the chat adapter keeps its default of not primary.
      if (ENGINE_KIND_OF[holding.kind] === 'govt' && typeof holding.claimPrimary === 'boolean') cover.primary = holding.claimPrimary;
    }
    // A kind the owner set that is not an indemnity cover is passed on so the adapter leaves it out instead of asking again; with no ordinary
    // policy beside it nothing changes.
    else if (holding.kindSource !== 'default' && usable.length > 0) cover.kind = holding.kind;
    covers[holding.id] = cover;
  }

  const answers = household.answers ?? {};
  const out = {};
  const cashComfortInr = bandToInr(answers.claim_cash_comfort);
  if (cashComfortInr !== null) out.cashComfortInr = cashComfortInr;
  if (CLAIM_PRIORITIES.includes(answers.claim_priority)) out.priority = answers.claim_priority;
  const exit = monthsOfBand(answers.claim_group_exit);
  if (exit !== null && usable.some(holding => ENGINE_KIND_OF[holding.kind] === 'group')) out.groupExitWithinMonths = exit;
  return { covers, household: out, hospitalRef };
}
