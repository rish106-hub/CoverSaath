// Pre-existing-disease (PED) waiting rule: when does cover for one member's declared or listed
// condition start? Pure code, so chat and setup can answer "mum ka diabetes kab se covered hai?"
// without a model call, and the answer-card guard can ground the date through the rule result.
//
// Why calendar months and years when the policy printed them: the policy fact `waiting_ped` is stored in DAYS
// (src/contracts/policy-facts.js, years x 365), but the insurer counts "3 years" on the calendar, so 17 Jun 2026 + 3 years is
// 17 Jun 2029. Adding 1095 days across a leap day lands one day early (16 Jun 2029) and would promise cover a day too soon.
// The printed unit travels as `original` ([{amount, unit}]). It is trusted only when it reproduces the stored days exactly;
// otherwise, and for any fact without `original` (older rows), the plain day count is used, so legacy dates never move.
// A missing input is never defaulted: a guessed 3-year wait would be a wrong promise about cover, so the verdict stays `unknown`.

const DAY_MS = 86_400_000;
const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

function isoToUtcMs(iso) {
  const match = typeof iso === 'string' ? ISO_DATE.exec(iso) : null;
  if (!match) return null;
  const [year, monthNumber, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const ms = Date.UTC(year, monthNumber - 1, day);
  const back = new Date(ms);
  // Reject impossible dates such as 2025-02-30 that Date.UTC would silently roll over.
  if (back.getUTCFullYear() !== year || back.getUTCMonth() !== monthNumber - 1 || back.getUTCDate() !== day) return null;
  return ms;
}

export function addCalendarDays(isoDate, days) {
  const start = isoToUtcMs(isoDate);
  if (start === null || !Number.isInteger(days)) return null;
  return new Date(start + days * DAY_MS).toISOString().slice(0, 10);
}

const PRINTED_UNITS = new Set(['year', 'month', 'day']);

// Days the fact normaliser stores for a printed duration (src/features/policy-facts/normalisers.js parseDuration).
// Kept here as the consistency check: a printed unit that does not reproduce the stored days is not trusted.
function printedParts(wait) {
  const original = wait?.original;
  if (!Array.isArray(original) || original.length === 0 || original.length > 3) return null;
  let totalMonths = 0;
  let extraDays = 0;
  let hasMonthPart = false;
  for (const part of original) {
    if (!part || !PRINTED_UNITS.has(part.unit) || !Number.isInteger(part.amount) || part.amount < 0) return null;
    if (part.unit === 'year') { totalMonths += part.amount * 12; hasMonthPart = true; }
    else if (part.unit === 'month') { totalMonths += part.amount; hasMonthPart = true; }
    else extraDays += part.amount;
  }
  const storedDays = Math.floor(totalMonths / 12) * 365 + (totalMonths % 12) * 30 + extraDays;
  if (!Number.isInteger(wait.days) || storedDays !== wait.days) return null;
  return { months: totalMonths, extraDays, hasMonthPart };
}

/**
 * Printed calendar parts of a wait: `{ months, extraDays }`, or null when the wait has no consistent printed year or month part
 * (legacy rows, day-only waits, or a printed unit that disagrees with the stored days).
 */
export function waitPartsOf(wait) {
  const parts = printedParts(wait);
  return parts !== null && parts.hasMonthPart ? { months: parts.months, extraDays: parts.extraDays } : null;
}

/** Calendar months added in UTC. The day is clamped to the last day of the target month (31 Aug + 6 months = 28/29 Feb). Null on bad input. */
export function addCalendarMonths(isoDate, months) {
  const start = isoToUtcMs(isoDate);
  if (start === null || !Number.isInteger(months)) return null;
  const from = new Date(start);
  const targetIndex = from.getUTCFullYear() * 12 + from.getUTCMonth() + months;
  const year = Math.floor(targetIndex / 12);
  const month = targetIndex - year * 12;
  const lastDay = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return new Date(Date.UTC(year, month, Math.min(from.getUTCDate(), lastDay))).toISOString().slice(0, 10);
}

/** End date of a wait that starts on `isoDate`: printed months/years on the calendar, then any printed days; otherwise plain days. */
export function addWait(isoDate, wait) {
  const parts = waitPartsOf(wait);
  if (parts === null) return addCalendarDays(isoDate, wait?.days);
  const afterMonths = addCalendarMonths(isoDate, parts.months);
  return afterMonths === null ? null : addCalendarDays(afterMonths, parts.extraDays);
}

const plural = (amount, unit) => `${amount} ${unit}${amount === 1 ? '' : 's'}`;

/** The wait as printed ("3 years", "36 months", "2 years 6 months"), or null when there is no consistent printed unit. */
export function waitText(wait) {
  const parts = printedParts(wait);
  return parts === null ? null : wait.original.map(part => plural(part.amount, part.unit)).join(' ');
}

function unknownResult(ruleResultId, inputs, state = 'unknown') {
  return { ruleResultId, verdict: 'unknown', state, coveredFrom: null, values: [], inputs };
}

/**
 * @param {object} args
 * @param {{days:number, original?:{amount:number, unit:string}[], factId:string, status:string}|null} args.waitingPed  PED wait in days from the policy facts, with the printed unit when known
 * @param {{date:string, factId:string, status:string}|null} args.coverStart  policy period start
 * @param {{date:string, rowId:string}|null} args.insuredSince  member's printed insured-since date (continuous cover)
 * @param {{declaredToInsurer:boolean|null, listed:boolean, declarationId:string, disputedListed?:boolean}|null} args.declaration
 *   `disputedListed`: the person says a condition the schedule lists does not apply to them (RM2.4). The reading stays; the result is `conflicting`.
 * @param {string} args.today  ISO date, passed in so the rule stays pure
 */
export function pedWaitingFor({ waitingPed = null, coverStart = null, insuredSince = null, declaration = null, today } = {}) {
  const ruleResultId = `ped_waiting:${declaration?.declarationId ?? 'none'}`;
  const inputs = [waitingPed, coverStart]
    .filter((fact) => fact && typeof fact.factId === 'string')
    .map((fact) => ({ factId: fact.factId, status: fact.status }));

  const listed = declaration?.listed === true;
  const declaredToInsurer = declaration?.declaredToInsurer ?? null;
  // A listed condition the person disputes: the schedule says yes, the person says no, and code does not pick a side. When the wait is already
  // served, cover holds on either reading, so the normal listed result stands; otherwise the verdict is `depends`.
  if (listed && declaration?.disputedListed === true) {
    const undisputed = pedWaitingFor({ waitingPed, coverStart, insuredSince, declaration: { ...declaration, disputedListed: false }, today });
    if (undisputed.state === 'served') return undisputed;
    const disputedDays = waitingPed?.days;
    return {
      ruleResultId, verdict: 'depends', state: 'conflicting', coveredFrom: null,
      values: Number.isInteger(disputedDays) && disputedDays >= 0 ? [{ kind: 'duration_days', value: disputedDays }] : [], inputs,
    };
  }
  if (!listed && declaredToInsurer === false) return unknownResult(ruleResultId, inputs, 'not_declared');
  // "Not sure", no answer, or no declaration at all: the wait cannot be applied to this condition.
  if (!listed && declaredToInsurer !== true) return unknownResult(ruleResultId, inputs);

  const days = waitingPed?.days;
  if (!Number.isInteger(days) || days < 0) return unknownResult(ruleResultId, inputs);
  const startDate = insuredSince?.date ?? coverStart?.date ?? null;
  const coveredFrom = startDate === null ? null : addWait(startDate, waitingPed);
  const todayMs = isoToUtcMs(today);
  if (coveredFrom === null || todayMs === null) return unknownResult(ruleResultId, inputs);

  const served = isoToUtcMs(coveredFrom) <= todayMs;
  return {
    ruleResultId,
    verdict: served ? 'covered' : 'depends',
    state: served ? 'served' : 'waiting',
    coveredFrom,
    values: [{ kind: 'duration_days', value: days }, { kind: 'date', value: coveredFrom }],
    inputs,
  };
}
