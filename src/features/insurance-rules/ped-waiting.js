// Pre-existing-disease (PED) waiting rule: when does cover for one member's declared or listed
// condition start? Pure code, so chat and setup can answer "mum ka diabetes kab se covered hai?"
// without a model call, and the answer-card guard can ground the date through the rule result.
//
// Why days and UTC day arithmetic: the policy fact `waiting_ped` is stored in DAYS
// (src/contracts/policy-facts.js). Calendar-unit arithmetic would shift the answer across leap years
// (1 Apr 2025 + 1095 days = 31 Mar 2028, not 1 Apr 2028). A missing input is never defaulted:
// a guessed 3-year wait would be a wrong promise about cover, so the verdict stays `unknown`.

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

function unknownResult(ruleResultId, inputs, state = 'unknown') {
  return { ruleResultId, verdict: 'unknown', state, coveredFrom: null, values: [], inputs };
}

/**
 * @param {object} args
 * @param {{days:number, factId:string, status:string}|null} args.waitingPed  PED wait in days from the policy facts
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
  const coveredFrom = startDate === null ? null : addCalendarDays(startDate, days);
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
