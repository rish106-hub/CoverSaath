// Stage 3 claim-route engine (#502): which cover to claim first, the balance cover, or cash. Pure: no I/O, no clock, no model call.
// The expected answers are the #500 answer key (tests/fixtures/claims-expert/scenarios.mjs); its header states the ranking rules.
// Rules marked "ADDED Rn" go beyond that header (R14's high-cost category list is provisional, for claims-expert review).

import {
  InsuranceRulesValidationError,
  freeze,
  isRecord,
  optionalMoney,
  requireEnum,
  requireString,
} from './contracts.js';

export const CLAIM_REASON_CODES = Object.freeze([
  'PED_WAIT_NOT_SERVED', 'WAIT_NOT_SERVED', 'EXCLUDED_ALL', 'EXCLUDED_ON_COVER', 'MEMBER_NOT_COVERED',
  'CASHLESS_HERE', 'NOT_CASHLESS_HERE', 'SI_EXHAUSTED', 'SI_LEFT_LOW', 'BALANCE_ON_OTHER', 'ROOM_CAP_DEDUCTION',
  'CB_LOSS_AVOIDED', 'PROTECT_FAMILY_FLOATER', 'GROUP_ENDS_SOON', 'GROUP_FIRST_DAY_ONE', 'PRIORITY_MONEY',
  'PRIORITY_HASSLE', 'PRIORITY_FUTURE', 'DEFAULT_PRIORITY_MONEY', 'UNDER_CASH_COMFORT', 'NO_CASH_COMFORT_ANSWER',
  'EMERGENCY_CASHLESS_FIRST', 'FUTURE_HIGH_COST_RISK', 'GOVT_SCHEME_RULES', 'COPAY_COST',
]);
export const CLAIM_ROUTE_KINDS = Object.freeze(['cover', 'cover_then_balance', 'cash', 'ask_first']);
export const CLAIM_COVER_KINDS = Object.freeze(['group', 'retail', 'top_up', 'govt']);
export const CLAIM_PRIORITIES = Object.freeze(['money', 'hassle', 'future']);
export const CB_ON_CLAIM = Object.freeze(['lost', 'kept', 'reduced']);
// ADDED R14: future lens code table. A declared condition of another member on an unclaimed bonus-bearing cover
// is a future high-cost risk only when its category is in this list. Needs a claims-expert pin before launch.
export const HIGH_COST_CATEGORIES = Object.freeze([
  'cardiac', 'cancer', 'oncology', 'renal', 'dialysis', 'neurology', 'transplant', 'joint_replacement',
]);
// Key v2 header: closed term-topic list and the code -> topics table (R5).
export const TERM_TOPICS = Object.freeze([
  'cashless', 'membership', 'ped_wait', 'category_wait', 'exclusion', 'sum_insured', 'balance', 'cumulative_bonus',
  'floater', 'room_cap', 'group_exit', 'govt_primary',
]);
export const REASON_TERM_TOPICS = Object.freeze({
  CASHLESS_HERE: ['cashless'], NOT_CASHLESS_HERE: ['cashless'], EMERGENCY_CASHLESS_FIRST: ['cashless'],
  MEMBER_NOT_COVERED: ['membership'], PED_WAIT_NOT_SERVED: ['ped_wait'], WAIT_NOT_SERVED: ['category_wait'],
  EXCLUDED_ON_COVER: ['exclusion'], EXCLUDED_ALL: ['exclusion'], SI_EXHAUSTED: ['sum_insured'], SI_LEFT_LOW: ['sum_insured'],
  BALANCE_ON_OTHER: ['balance', 'ped_wait', 'category_wait'], ROOM_CAP_DEDUCTION: ['room_cap'],
  CB_LOSS_AVOIDED: ['cumulative_bonus'], PROTECT_FAMILY_FLOATER: ['floater', 'cumulative_bonus'],
  GROUP_ENDS_SOON: ['group_exit'], GROUP_FIRST_DAY_ONE: ['category_wait', 'ped_wait'], GOVT_SCHEME_RULES: ['govt_primary'],
});
const MAX_REASONS = 5;
const SHOW_PREFIX = Object.freeze({ group: 'group', retail: 'retail', govt: 'govt', top_up: 'topUp' });
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

// ---------- validation ----------

function fail(message, path) {
  throw new InsuranceRulesValidationError(message, path);
}

function isoParts(value, path) {
  const match = typeof value === 'string' ? ISO_DATE.exec(value) : null;
  if (!match) fail('must be an ISO date (YYYY-MM-DD)', path);
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const probe = new Date(Date.UTC(y, m - 1, d));
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== m - 1 || probe.getUTCDate() !== d) fail('must be a real calendar date', path);
  return { y, m, d };
}

function requireMoney(value, path) {
  if (value == null) fail('is required', path);
  return optionalMoney(value, path);
}

function requireBool(value, path) {
  if (typeof value !== 'boolean') fail('must be true or false', path);
  return value;
}

function optionalBool(value, path) {
  if (value == null) return null;
  return requireBool(value, path);
}

function requireInt(value, path, { min = 0, max = 1200 } = {}) {
  if (!Number.isInteger(value) || value < min || value > max) fail(`must be an integer from ${min} to ${max}`, path);
  return value;
}

function requireArray(value, path) {
  if (!Array.isArray(value)) fail('must be an array', path);
  return value;
}

function requireObject(value, path) {
  if (!isRecord(value)) fail('must be an object', path);
  return value;
}

function validate(scenario, asOf) {
  requireObject(scenario, 'scenario');
  isoParts(asOf, 'options.asOf');
  const h = requireObject(scenario.household, 'household');
  const household = {
    priority: h.priority == null ? null : requireEnum(h.priority, CLAIM_PRIORITIES, 'household.priority'),
    cashComfortInr: optionalMoney(h.cashComfortInr, 'household.cashComfortInr'),
    groupExitWithinMonths: h.groupExitWithinMonths == null ? null : requireInt(h.groupExitWithinMonths, 'household.groupExitWithinMonths'),
  };

  const memberIds = new Set();
  const members = requireArray(scenario.members, 'members').map((m, i) => {
    const p = `members.${i}`;
    requireObject(m, p);
    const id = requireString(m.id, `${p}.id`, { max: 64 });
    if (memberIds.has(id)) fail('duplicate member id', `${p}.id`);
    memberIds.add(id);
    const conditions = requireArray(m.conditions ?? [], `${p}.conditions`).map((c, j) => {
      const cp = `${p}.conditions.${j}`;
      requireObject(c, cp);
      return {
        category: requireString(c.category, `${cp}.category`, { max: 64 }),
        declaredToInsurer: optionalBool(c.declaredToInsurer, `${cp}.declaredToInsurer`),
      };
    });
    return { id, conditions };
  });
  if (members.length === 0) fail('must list at least one member', 'members');

  const coverIds = new Set();
  const covers = requireArray(scenario.covers, 'covers').map((c, i) => {
    const p = `covers.${i}`;
    requireObject(c, p);
    const id = requireString(c.id, `${p}.id`, { max: 64 });
    if (coverIds.has(id)) fail('duplicate cover id', `${p}.id`);
    coverIds.add(id);
    const kind = requireEnum(c.kind, CLAIM_COVER_KINDS, `${p}.kind`);
    const coverMembers = requireArray(c.memberIds, `${p}.memberIds`).map((mid, j) => {
      if (!memberIds.has(mid)) fail('must name a listed member', `${p}.memberIds.${j}`);
      return mid;
    });
    const sumInsuredInr = requireMoney(c.sumInsuredInr, `${p}.sumInsuredInr`);
    const siLeftInr = requireMoney(c.siLeftInr, `${p}.siLeftInr`);
    if (siLeftInr > sumInsuredInr) fail('must not exceed sumInsuredInr', `${p}.siLeftInr`);
    const copayPct = c.copayPct ?? 0;
    if (!Number.isFinite(copayPct) || copayPct < 0 || copayPct > 100) fail('must be a percentage from 0 to 100', `${p}.copayPct`);
    const roomCapInrPerDay = optionalMoney(c.roomCapInrPerDay, `${p}.roomCapInrPerDay`);
    isoParts(c.coverStart, `${p}.coverStart`);
    const waitCats = new Set();
    const waits = requireArray(c.waits ?? [], `${p}.waits`).map((w, j) => {
      requireObject(w, `${p}.waits.${j}`);
      const category = requireString(w.category, `${p}.waits.${j}.category`, { max: 64 });
      if (waitCats.has(category)) fail('duplicate wait category', `${p}.waits.${j}.category`);
      waitCats.add(category);
      return { category, months: requireInt(w.months, `${p}.waits.${j}.months`) };
    });
    const exclusions = requireArray(c.exclusions ?? [], `${p}.exclusions`)
      .map((x, j) => requireString(x, `${p}.exclusions.${j}`, { max: 64 }));
    const refPattern = new RegExp(`^${id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.t\\d+$`);
    const termRefs = new Set();
    const terms = requireArray(c.terms ?? [], `${p}.terms`).map((t, j) => {
      requireObject(t, `${p}.terms.${j}`);
      const ref = requireString(t.ref, `${p}.terms.${j}.ref`, { max: 80 });
      // The term ref prefix is the only cover-id reference in the input: it must name this cover.
      if (!refPattern.test(ref)) fail(`must be '${id}.t<n>' (a ref to this cover)`, `${p}.terms.${j}.ref`);
      if (termRefs.has(ref)) fail('duplicate term ref', `${p}.terms.${j}.ref`);
      termRefs.add(ref);
      const topic = requireEnum(t.topic, TERM_TOPICS, `${p}.terms.${j}.topic`);
      requireString(t.text, `${p}.terms.${j}.text`, { max: 2000 });
      return { ref, topic };
    });
    return {
      id, kind, memberIds: coverMembers, sumInsuredInr, siLeftInr,
      cumulativeBonusInr: requireMoney(c.cumulativeBonusInr ?? 0, `${p}.cumulativeBonusInr`),
      cbOnClaim: c.cbOnClaim == null ? null : requireEnum(c.cbOnClaim, CB_ON_CLAIM, `${p}.cbOnClaim`),
      copayPct,
      roomCapInrPerDay,
      proportionalDeduction: requireBool(c.proportionalDeduction ?? false, `${p}.proportionalDeduction`),
      coverStart: c.coverStart,
      pedWaitMonths: requireInt(c.pedWaitMonths ?? 0, `${p}.pedWaitMonths`),
      waits, exclusions,
      cashlessHere: requireBool(c.cashlessHere, `${p}.cashlessHere`),
      primary: requireBool(c.primary ?? false, `${p}.primary`) && (kind === 'govt' || fail('only a govt scheme may be primary', `${p}.primary`)),
      deductibleInr: requireMoney(c.deductibleInr ?? 0, `${p}.deductibleInr`),
      // A printed limit in rupees for this treatment, and a flag for a read limit that has no safe number (claim-route-caps.js).
      treatmentCapInr: optionalMoney(c.treatmentCapInr, `${p}.treatmentCapInr`),
      amountUnknown: requireBool(c.amountUnknown ?? false, `${p}.amountUnknown`),
      // A wait that is not in `waits` was read on this cover, so it is never said to have none.
      otherWaitRead: requireBool(c.otherWaitRead ?? false, `${p}.otherWaitRead`),
      terms,
    };
  });

  if (covers.filter((c) => c.primary).length > 1) fail('at most one cover may be primary', 'covers');

  const e = scenario.event;
  if (e == null) fail('is required', 'event');
  requireObject(e, 'event');
  const eventMemberId = requireString(e.memberId, 'event.memberId', { max: 64 });
  if (!memberIds.has(eventMemberId)) fail('must name a listed member', 'event.memberId');
  const billInr = requireMoney(e.billInr, 'event.billInr');
  if (billInr <= 0) fail('must be above 0', 'event.billInr');
  const event = {
    memberId: eventMemberId,
    category: requireString(e.category, 'event.category', { max: 64 }),
    billInr,
    roomRentInrPerDay: optionalMoney(e.roomRentInrPerDay, 'event.roomRentInrPerDay'),
    emergency: requireBool(e.emergency ?? false, 'event.emergency'),
  };
  return { household, members, covers, event };
}

// ---------- dates and money ----------

// ADDED R1: waits are calendar months; the end date keeps the start day, clamped to the month's last day.
function addCalendarMonths(iso, months) {
  const { y, m, d } = isoParts(iso, 'date');
  const total = (m - 1) + months;
  const year = y + Math.floor(total / 12);
  const month = total % 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(d, lastDay))).toISOString().slice(0, 10);
}

// Header payout: bill x roomCap/roomRent (proportional deduction), less copay %, less deductible, capped at SI left.
// ADDED R2: every multiply is floored to whole rupees (the payout never rounds up in the user's favour).
export function payoutOn(cover, billInr, roomRentInrPerDay) {
  const uncapped = payoutBeforeCap(cover, billInr, roomRentInrPerDay);
  if (cover.treatmentCapInr == null || cover.treatmentCapInr >= billInr) return uncapped;
  // The co-pay share comes off the capped amount: the lower of the two possible orders, so the result is never above the cap.
  const capped = payoutBeforeCap(cover, cover.treatmentCapInr, null);
  return capped.pays < uncapped.pays ? { ...capped, roomDeductionInr: uncapped.roomDeductionInr, capCuts: true } : uncapped;
}

function payoutBeforeCap(cover, billInr, roomRentInrPerDay) {
  let admitted = billInr;
  let roomDeductionInr = 0;
  if (cover.proportionalDeduction && cover.roomCapInrPerDay != null && roomRentInrPerDay != null
    && roomRentInrPerDay > cover.roomCapInrPerDay) {
    admitted = Math.floor((billInr * cover.roomCapInrPerDay) / roomRentInrPerDay);
    roomDeductionInr = billInr - admitted;
  }
  const afterCopay = Math.floor((admitted * (100 - cover.copayPct)) / 100);
  const copayInr = admitted - afterCopay;
  const afterDeductible = Math.max(0, afterCopay - cover.deductibleInr);
  const pays = Math.min(afterDeductible, cover.siLeftInr);
  return { pays, roomDeductionInr, copayInr, siCapped: afterDeductible > cover.siLeftInr };
}

// cbOnClaim 'lost' -> full cumulativeBonusInr. 'kept' -> 0. 'reduced' -> unknown, counted as 0 and never cited (ADDED R12).
function cbLostOnClaim(cover) {
  return cover.cbOnClaim === 'lost' ? cover.cumulativeBonusInr : 0;
}

// ---------- eligibility gate ----------

/** The wait that blocks this cover for this event, counted from `cover.coverStart`, or null. Also read by claim-route-inputs.js. */
export function waitBlock(cover, member, event, asOf) {
  const conditionIndex = member.conditions.findIndex((c) => c.category === event.category && c.declaredToInsurer === true);
  if (conditionIndex >= 0) {
    const waitEndsOn = addCalendarMonths(cover.coverStart, cover.pedWaitMonths);
    // ADDED R1: a wait that ends on asOf is served (same comparison as pedWaitingFor).
    if (waitEndsOn > asOf) return { code: 'PED_WAIT_NOT_SERVED', conditionIndex, waitEndsOn };
  }
  const wait = cover.waits.find((w) => w.category === event.category);
  if (wait) {
    const waitEndsOn = addCalendarMonths(cover.coverStart, wait.months);
    if (waitEndsOn > asOf) return { code: 'WAIT_NOT_SERVED', waitEndsOn };
  }
  return null;
}

function gate(cover, member, event, asOf) {
  if (!cover.memberIds.includes(member.id)) return { code: 'MEMBER_NOT_COVERED' };
  if (cover.exclusions.includes(event.category)) return { code: 'EXCLUDED_ON_COVER' };
  const waiting = waitBlock(cover, member, event, asOf);
  if (waiting) return waiting;
  if (cover.siLeftInr <= 0) return { code: 'SI_EXHAUSTED' };
  if (payoutOn(cover, event.billInr, event.roomRentInrPerDay).pays <= 0) return { code: null, paysNothing: true };
  return null;
}

// ---------- routes and ranking ----------

function makeRoute(kind, legs, extra, index) {
  const claims = legs.length;
  const reimbursements = (legs[0] && !legs[0].cover.cashlessHere ? 1 : 0) + (legs.length > 1 ? 1 : 0);
  const cbLost = legs.reduce((sum, leg) => sum + cbLostOnClaim(leg.cover), 0);
  return {
    kind, legs, index, ...extra,
    coverIds: legs.map((leg) => leg.cover.id),
    claims,
    money: extra.oop + cbLost,
    hassle: claims + reimbursements,
    future: cbLost,
    cbLost,
    groupFirst: legs[0]?.cover.kind === 'group' ? 0 : 1,
  };
}

function rankKey(route, axis) {
  // With equal money, a route whose amount is known goes before one with a read cap that has no safe number.
  return [route[axis], route.money, route.legs.some((leg) => leg.cover.amountUnknown) ? 1 : 0, route.groupFirst, route.claims, route.index];
}

function compareRoutes(axis) {
  return (a, b) => {
    const ka = rankKey(a, axis);
    const kb = rankKey(b, axis);
    for (let i = 0; i < ka.length; i += 1) if (ka[i] !== kb[i]) return ka[i] - kb[i];
    return 0;
  };
}

// ---------- reasons ----------

const TIER = Object.freeze({ override: 1, cut: 2, leg: 3, alternative: 4, priority: 5 });
// ADDED R7: truncation to MAX_REASONS drops from the end of the lowest-value tier first; priority is never dropped.
const DROP_ORDER = [TIER.alternative, TIER.cut, TIER.leg, TIER.override];

function field(path) { return { field: path }; }
function termsOf(coverId, fallback = null) { return { terms: coverId, fallback }; }

function assignRefs(reasons, coversById, termApplies) {
  // R5 (v2): a reason about a cover cites only that cover's terms whose topic maps to the reason code
  // (REASON_TERM_TOPICS). A terms part with no matching term falls back to its field, when it has one.
  return reasons.map((reason) => {
    const topics = REASON_TERM_TOPICS[reason.code] ?? [];
    const refs = [];
    for (const part of reason.parts) {
      if (part.field) { refs.push(part.field); continue; }
      const cover = coversById.get(part.terms);
      const hits = cover.terms.filter((t) => topics.includes(t.topic) && termApplies(reason.code, cover, t)).map((t) => t.ref);
      if (hits.length) refs.push(...hits);
      else if (part.fallback) refs.push(part.fallback);
    }
    return { code: reason.code, refs };
  });
}

// The trace rides beside the frozen output so the output shape stays exactly as is; a result the engine did not make has no trace.
const SHOW_INPUTS = new WeakMap();

export function showInputsOf(result) {
  return SHOW_INPUTS.get(result) ?? Object.freeze({});
}

/**
 * @param {object} scenario household, members, covers, event (the #500 key shape without `expected`)
 * @param {{asOf:string}} options asOf is the event date, passed in so the function stays pure
 */
export function routeClaim(scenario, { asOf } = {}) {
  const { household, members, covers, event } = validate(scenario, asOf);
  const coversById = new Map(covers.map((c) => [c.id, c]));
  const patient = members.find((m) => m.id === event.memberId);
  const bill = event.billInr;
  const axis = household.priority ?? 'money'; // D1

  // Eligibility gate per cover.
  const gates = covers.map((cover) => ({ cover, block: gate(cover, patient, event, asOf) }));
  const eligible = gates.filter((g) => g.block === null).map((g) => g.cover);
  const payouts = new Map(covers.map((c) => [c.id, payoutOn(c, bill, event.roomRentInrPerDay)]));

  // Primacy override. R9 (v2): the cover flagged `primary: true` leads every route when it is eligible and cashless
  // here (empanelled). Validation allows at most one primary cover.
  const primaryCover = eligible.find((c) => c.primary && c.cashlessHere) ?? null;
  const firstLegs = primaryCover ? [primaryCover] : eligible;

  // Candidate routes: singles, then ordered pairs, then cash (ADDED R8: this order is the final tie-break).
  const candidates = [];
  for (const a of firstLegs) {
    const pa = payouts.get(a.id);
    candidates.push(makeRoute('cover', [{ cover: a, pays: pa.pays }], { oop: bill - pa.pays }, candidates.length));
  }
  for (const a of firstLegs) {
    const pa = payouts.get(a.id);
    const unpaid = bill - pa.pays;
    if (unpaid <= 0) continue;
    for (const b of eligible) {
      if (b === a) continue;
      const balance = Math.min(unpaid, payouts.get(b.id).pays);
      if (balance <= 0) continue;
      candidates.push(makeRoute('cover_then_balance', [{ cover: a, pays: pa.pays }, { cover: b, pays: balance }],
        { oop: unpaid - balance }, candidates.length));
    }
  }
  // D2: cash only when the household gave a comfort limit and the bill is within it.
  const cashAllowed = household.cashComfortInr != null && bill <= household.cashComfortInr;
  if (cashAllowed) candidates.push(makeRoute('cash', [], { oop: bill }, candidates.length));

  const ranked = [...candidates].sort(compareRoutes(axis));
  const normalBest = ranked[0] ?? null;

  // D4 emergency: the best route whose first cover is cashless here. ADDED R10: when no cover is cashless here,
  // D4 does not apply and the normal ranking stands.
  let route = normalBest;
  let d4Applied = false;
  if (event.emergency) {
    const cashlessFirst = ranked.find((r) => r.legs[0]?.cover.cashlessHere);
    if (cashlessFirst) { route = cashlessFirst; d4Applied = true; }
  }

  const askFirst = [];
  let askCash = false;
  if (!route) {
    if (household.cashComfortInr == null) {
      route = { kind: 'ask_first', coverIds: [], legs: [], oop: bill, cbLost: 0 };
      askCash = true;
    } else {
      // ADDED R11: nothing pays and the bill is above the comfort limit: the route is still cash (the only way
      // to pay); no UNDER_CASH_COMFORT reason is given.
      route = { kind: 'cash', coverIds: [], legs: [], oop: bill, cbLost: 0, forced: true };
    }
  } else if (household.cashComfortInr == null && !d4Applied) {
    // ADDED R11: comfort unknown but covers pay: keep the best cover route and ask first only when cash
    // would have ranked first had it been allowed.
    const probe = makeRoute('cash', [], { oop: bill }, candidates.length);
    if (compareRoutes(axis)(probe, route) < 0) askCash = true;
  }
  if (askCash) askFirst.push('CASH_COMFORT');
  const runnerUp = route.kind === 'ask_first' || route.forced ? null : (ranked.find((r) => r !== route) ?? null);

  const routeCoverIds = new Set(route.coverIds);
  const firstLeg = route.legs[0]?.cover ?? null;
  const reasons = [];
  const add = (code, tier, about, parts) => reasons.push({ code, tier, about, parts });

  // Tier 1: overrides and group facts that pick the route.
  if (primaryCover) add('GOVT_SCHEME_RULES', TIER.override, primaryCover.id, [termsOf(primaryCover.id), field(`covers.${primaryCover.id}.cashlessHere`)]);
  if (d4Applied) {
    add('EMERGENCY_CASHLESS_FIRST', TIER.override, firstLeg.id,
      [field('event.emergency'), field(`covers.${firstLeg.id}.cashlessHere`), termsOf(firstLeg.id)]);
    // "NOT_CASHLESS_HERE when D4 put another cover first": the cover the normal ranking would have put first.
    const displaced = route !== normalBest ? runnerUp?.legs[0]?.cover : null;
    if (displaced && !displaced.cashlessHere) {
      add('NOT_CASHLESS_HERE', TIER.override, displaced.id, [field(`covers.${displaced.id}.cashlessHere`), termsOf(displaced.id)]);
    }
  }
  const routeGroup = route.legs.map((l) => l.cover).find((c) => c.kind === 'group') ?? null;
  // ADDED R13: GROUP_ENDS_SOON when the household gave a job-exit horizon and the route claims a group cover.
  if (routeGroup && household.groupExitWithinMonths != null) {
    add('GROUP_ENDS_SOON', TIER.override, routeGroup.id, [field('household.groupExitWithinMonths'), termsOf(routeGroup.id, `covers.${routeGroup.id}.kind`)]);
  }
  // ADDED R13: GROUP_FIRST_DAY_ONE when the route claims a group cover with no wait for this event while another
  // cover is blocked by a wait (category wait the group lacks, or a PED wait the group sets to 0).
  if (routeGroup) {
    const groupHasCategoryWait = routeGroup.waits.some((w) => w.category === event.category && w.months > 0);
    const waitBlockedElsewhere = gates.some((g) => g.cover !== routeGroup && (
      (g.block?.code === 'WAIT_NOT_SERVED' && !groupHasCategoryWait)
      || (g.block?.code === 'PED_WAIT_NOT_SERVED' && routeGroup.pedWaitMonths === 0)));
    if (waitBlockedElsewhere && !routeGroup.otherWaitRead) add('GROUP_FIRST_DAY_ONE', TIER.override, routeGroup.id, [termsOf(routeGroup.id, `covers.${routeGroup.id}.waits`)]);
  }

  // Tier 2: what each cover can pay (gate failures, then payout cuts on covers in the route or runner-up).
  const blocked = gates.filter((g) => g.block?.code);
  const allExcluded = covers.length > 0 && gates.every((g) => g.block?.code === 'EXCLUDED_ON_COVER');
  if (allExcluded) {
    // ADDED R6: EXCLUDED_ALL replaces per-cover exclusions when every cover excludes the category.
    add('EXCLUDED_ALL', TIER.cut, null, covers.map((c) => termsOf(c.id, `covers.${c.id}.exclusions`)));
  } else {
    for (const { cover, block } of blocked) {
      const id = cover.id;
      if (block.code === 'MEMBER_NOT_COVERED') add(block.code, TIER.cut, id, [termsOf(id), field(`covers.${id}.memberIds`)]);
      if (block.code === 'EXCLUDED_ON_COVER') add(block.code, TIER.cut, id, [termsOf(id), field(`covers.${id}.exclusions`)]);
      if (block.code === 'PED_WAIT_NOT_SERVED') add(block.code, TIER.cut, id, [termsOf(id), field(`members.${patient.id}.conditions.${block.conditionIndex}`)]);
      if (block.code === 'WAIT_NOT_SERVED') add(block.code, TIER.cut, id, [termsOf(id), field(`covers.${id}.waits`)]);
      if (block.code === 'SI_EXHAUSTED') add(block.code, TIER.cut, id, [termsOf(id), field(`covers.${id}.siLeftInr`)]);
    }
  }
  const decidingCovers = [];
  for (const c of [...route.legs, ...(runnerUp?.legs ?? [])].map((l) => l.cover)) if (!decidingCovers.includes(c)) decidingCovers.push(c);
  decidingCovers.sort((a, b) => covers.indexOf(a) - covers.indexOf(b));
  // ADDED R6: a payout cut (room cap, copay) is cited only where it reduced what a leg of the route or runner-up paid:
  // the leg would have paid more with that cut removed (a balance leg is compared on the same unpaid amount).
  const paysWithout = (cover, cut) => payoutOn({
    ...cover,
    copayPct: cut === 'copay' ? 0 : cover.copayPct,
    proportionalDeduction: cut === 'room' ? false : cover.proportionalDeduction,
  }, bill, event.roomRentInrPerDay).pays;
  const cutBites = (cover, cut) => [route, runnerUp].filter(Boolean).some((r) => r.legs.some((leg, i) => {
    if (leg.cover !== cover) return false;
    const unpaid = i === 0 ? bill : bill - r.legs[0].pays;
    return Math.min(unpaid, paysWithout(cover, cut)) > leg.pays;
  }));
  const roomCapCovers = [];
  for (const c of decidingCovers) {
    if (payouts.get(c.id).roomDeductionInr <= 0 || !cutBites(c, 'room')) continue;
    roomCapCovers.push(c);
    // ADDED R6: the contrast cover is the other side's first cover (route vs runner-up) when it has no deduction.
    const inRoute = routeCoverIds.has(c.id);
    const inRunner = runnerUp?.coverIds.includes(c.id) ?? false;
    const other = inRoute && !inRunner ? runnerUp?.legs[0]?.cover : (!inRoute && inRunner ? firstLeg : null);
    const parts = [termsOf(c.id), field(`covers.${c.id}.roomCapInrPerDay`), field('event.roomRentInrPerDay'), field('event.billInr')];
    if (other && other !== c && payouts.get(other.id).roomDeductionInr === 0) parts.push(termsOf(other.id));
    add('ROOM_CAP_DEDUCTION', TIER.cut, c.id, parts);
  }
  const copayCovers = decidingCovers.filter((c) => payouts.get(c.id).copayInr > 0 && cutBites(c, 'copay'));
  for (const c of copayCovers) add('COPAY_COST', TIER.cut, c.id, [termsOf(c.id), field(`covers.${c.id}.copayPct`)]);

  // Tier 3: the route's own legs.
  if (firstLeg && !reasons.some((r) => r.tier === TIER.override && r.about === firstLeg.id)) {
    // ADDED R3: the first cover's cashless status is a reason unless a tier-1 reason already explains that cover.
    add(firstLeg.cashlessHere ? 'CASHLESS_HERE' : 'NOT_CASHLESS_HERE', TIER.leg, firstLeg.id,
      [field(`covers.${firstLeg.id}.cashlessHere`), termsOf(firstLeg.id)]);
  }
  if (route.kind === 'cash' && !route.forced) add('UNDER_CASH_COMFORT', TIER.leg, null, [field('household.cashComfortInr'), field('event.billInr')]);
  if (firstLeg && payouts.get(firstLeg.id).siCapped) {
    add('SI_LEFT_LOW', TIER.leg, firstLeg.id, [field(`covers.${firstLeg.id}.siLeftInr`), field('event.billInr'), termsOf(firstLeg.id)]);
  }
  if (route.kind === 'cover_then_balance') {
    const b = route.legs[1].cover;
    add('BALANCE_ON_OTHER', TIER.leg, b.id, [termsOf(b.id, `covers.${b.id}.siLeftInr`)]);
  }
  if (askCash) add('NO_CASH_COMFORT_ANSWER', TIER.leg, null, [field('household.cashComfortInr')]);

  // Tier 4: bonus kept on eligible covers the route does not claim.
  const routeCovers = route.legs.map((l) => l.cover);
  const patientOnlyRoute = routeCovers.length > 0 && routeCovers.every((c) => c.memberIds.length === 1 && c.memberIds[0] === patient.id);
  const keptCovers = eligible.filter((c) => !routeCoverIds.has(c.id) && c.cbOnClaim === 'lost' && c.cumulativeBonusInr > 0);
  for (const c of keptCovers) {
    // ADDED R4: PROTECT_FAMILY_FLOATER replaces CB_LOSS_AVOIDED when the unclaimed cover also lists other members and
    // every cover the route claims lists the patient alone.
    if (patientOnlyRoute && c.memberIds.length > 1) {
      add('PROTECT_FAMILY_FLOATER', TIER.alternative, c.id, [termsOf(c.id), field(`covers.${c.id}.memberIds`), field(`covers.${c.id}.cumulativeBonusInr`)]);
    } else {
      add('CB_LOSS_AVOIDED', TIER.alternative, c.id, [termsOf(c.id), field(`covers.${c.id}.cumulativeBonusInr`)]);
    }
    // ADDED R14: future lens: other members on that cover with a condition in a high-cost category.
    const riskRefs = [];
    for (const m of members) {
      if (m.id === patient.id || !c.memberIds.includes(m.id)) continue;
      m.conditions.forEach((cond, i) => { if (HIGH_COST_CATEGORIES.includes(cond.category)) riskRefs.push(field(`members.${m.id}.conditions.${i}`)); });
    }
    if (riskRefs.length) add('FUTURE_HIGH_COST_RISK', TIER.alternative, c.id, [...riskRefs, field(`covers.${c.id}.memberIds`)]);
  }

  // Tier 5: priority.
  if (household.priority == null) add('DEFAULT_PRIORITY_MONEY', TIER.priority, null, [field('household.priority')]);
  else if (candidates.length >= 2 && !d4Applied) add(`PRIORITY_${household.priority.toUpperCase()}`, TIER.priority, null, [field('household.priority')]);

  // Order: tier, then the order added (R7), then truncate.
  const ordered = reasons.map((r, seq) => ({ ...r, seq })).sort((a, b) => (a.tier - b.tier) || (a.seq - b.seq));
  for (const tier of DROP_ORDER) {
    while (ordered.length > MAX_REASONS) {
      const idx = ordered.map((r) => r.tier).lastIndexOf(tier);
      if (idx < 0) break;
      ordered.splice(idx, 1);
    }
  }
  // ADDED R5b: under BALANCE_ON_OTHER a wait clause is cited only when that wait applied to this event (the patient has
  // a declared condition in the event category, or the cover has a wait for the event category).
  const pedApplies = patient.conditions.some((c) => c.category === event.category && c.declaredToInsurer === true);
  const termApplies = (code, cover, term) => {
    if (code !== 'BALANCE_ON_OTHER') return true;
    if (term.topic === 'ped_wait') return pedApplies;
    if (term.topic === 'category_wait') return cover.waits.some((w) => w.category === event.category);
    return true;
  };
  const outReasons = assignRefs(ordered, coversById, termApplies);

  // showValues (ADDED R16: which values show, see design.md).
  const show = {};
  const showInputs = {};
  // First write wins, so the recorded inputs always belong to the cover whose value is shown.
  // A read cap with no safe number on any leg of the route takes every amount away: the balance and the family's share depend on it too.
  const amountUnknown = route.legs.some((leg) => leg.cover.amountUnknown);
  const put = (key, value, refs) => {
    if (key in show || (amountUnknown && key !== 'waitEndsOn')) return;
    show[key] = value;
    showInputs[key] = [...new Set(refs)];
  };
  // A cut is listed only when it took part: an input that changed nothing must not appear in a trace.
  const roomRefs = (c) => (payouts.get(c.id).roomDeductionInr <= 0 ? [] : [`covers.${c.id}.proportionalDeduction`, `covers.${c.id}.roomCapInrPerDay`, 'event.roomRentInrPerDay']);
  const copayRefs = (c) => (c.copayPct === 0 ? [] : [`covers.${c.id}.copayPct`]);
  const deductibleRefs = (c) => (c.deductibleInr === 0 ? [] : [`covers.${c.id}.deductibleInr`]);
  const capRefs = (c) => (payouts.get(c.id).capCuts ? [`covers.${c.id}.treatmentCapInr`] : []);
  const payRefs = (c) => ['event.billInr', ...roomRefs(c), ...capRefs(c), ...copayRefs(c), ...deductibleRefs(c), `covers.${c.id}.siLeftInr`];
  const legRefs = () => route.legs.flatMap((leg) => payRefs(leg.cover));
  const bonusRefs = (list) => list.flatMap((c) => [`covers.${c.id}.cbOnClaim`, `covers.${c.id}.cumulativeBonusInr`]);
  if (firstLeg) put(`${SHOW_PREFIX[firstLeg.kind]}PaysInr`, route.legs[0].pays, payRefs(firstLeg));
  if (route.kind === 'cover_then_balance') { put('balanceInr', route.legs[1].pays, legRefs()); put('outOfPocketInr', route.oop, legRefs()); }
  else if (route.kind === 'cover' && route.oop > 0) put('outOfPocketInr', route.oop, legRefs());
  if (route.kind === 'cash' || runnerUp?.kind === 'cash') put('cashCostInr', bill, ['event.billInr']);
  for (const c of roomCapCovers) {
    put('roomDeductionInr', payouts.get(c.id).roomDeductionInr, ['event.billInr', ...roomRefs(c)]);
    put(`${SHOW_PREFIX[c.kind]}PaysInr`, payouts.get(c.id).pays, payRefs(c));
  }
  for (const c of copayCovers) if (!c.amountUnknown) put('copayInr', payouts.get(c.id).copayInr, ['event.billInr', ...roomRefs(c), ...capRefs(c), ...copayRefs(c)]);
  // Stable sort: on equal end dates the first gate wins.
  const waiting = gates.filter((g) => g.block?.waitEndsOn).sort((a, b) => a.block.waitEndsOn.localeCompare(b.block.waitEndsOn));
  if (waiting.length) {
    const { cover, block } = waiting[0];
    const months = block.code === 'PED_WAIT_NOT_SERVED'
      ? `covers.${cover.id}.pedWaitMonths`
      : `covers.${cover.id}.waits.${cover.waits.findIndex((w) => w.category === event.category)}.months`;
    put('waitEndsOn', block.waitEndsOn, [`covers.${cover.id}.coverStart`, months]);
  }
  for (const { cover, block } of gates) {
    if (block?.code === 'SI_EXHAUSTED') put(`${SHOW_PREFIX[cover.kind]}SiLeftInr`, cover.siLeftInr, [`covers.${cover.id}.siLeftInr`]);
    if (block?.paysNothing) put(`${SHOW_PREFIX[cover.kind]}PaysInr`, 0, payRefs(cover));
  }
  const keptSum = keptCovers.reduce((sum, c) => sum + c.cumulativeBonusInr, 0);
  const cashInvolved = route.kind === 'cash' || runnerUp?.kind === 'cash';
  if (cashInvolved && keptSum > 0) put('cbAtRiskInr', keptSum, bonusRefs(keptCovers));
  else if (!cashInvolved && keptSum > 0) put('cbKeptInr', keptSum, bonusRefs(keptCovers));
  if (!('cbAtRiskInr' in show) && route.cbLost > 0 && runnerUp && runnerUp.oop > 0) {
    put('cbAtRiskInr', route.cbLost, bonusRefs(route.legs.map((leg) => leg.cover).filter((c) => cbLostOnClaim(c) > 0)));
  }

  const output = freeze({
    route: { kind: route.kind, coverIds: [...route.coverIds] },
    runnerUp: runnerUp ? { kind: runnerUp.kind, coverIds: [...runnerUp.coverIds] } : null,
    reasons: outReasons,
    askFirst,
    showValues: show,
  });
  SHOW_INPUTS.set(output, freeze(showInputs));
  return output;
}
