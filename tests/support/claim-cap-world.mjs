// A synthetic household for the read-cap tests: the real claim-input service, the real claim-route port, the engine and the card, over in-memory
// rows. The row store filters by household and holding exactly as the SQL does, and records what was asked for. No database, no real data.
import { createClaimInputsService } from '../../src/backend/services/claim-inputs-service.js';
import { createClaimRoutePort } from '../../src/backend/services/claim-route-port.js';
import { insurerFactPlaces } from '../../src/backend/services/fss-reference-facts.js';
import { resolvedConfirmedFacts } from '../../src/backend/services/memory-service.js';
import { routeClaim } from '../../src/features/insurance-rules/claim-route.js';
import { buildClaimRouteCard, buildNeedsAnswersCard, buildSingleCoverCard } from '../../src/features/insurance-rules/claim-route-card.js';

export const TODAY = '2026-12-07';
export const HOUSEHOLD = 'hh-a';
const ADULT = 'adult-a';
const rupees = (n) => n.toLocaleString('en-IN');
const plainRows = (deductible, copayBp) => [
  ['sum_insured', { amountMinor: 100000000 }, 'Sum insured: Rs 10,00,000'], ['start_date', { iso: '2019-04-01' }, 'Start date: 01/04/2019'],
  ['copay_percent', { bp: copayBp }, `Co-payment: ${copayBp / 100}%`], ['deductible', { amountMinor: deductible * 100 }, `Deductible: Rs ${rupees(deductible)}`],
  ['ncb_current', { bp: 1000 }, 'Current no-claim bonus: 10%'], ['cashless_non_network', { value: true }, 'Cashless at non-network hospitals: Yes'],
];

/** One stored sub-limit row. `holding` and `household` say whose it is. */
export const subLimit = (holding, scopeKey, amountInr, quote, extra = {}) => ({
  household: HOUSEHOLD, holding, factKey: 'sub_limit', scopeKey, value: { amountMinor: amountInr * 100 }, quote, tier: 'own_pdf', status: 'extracted_unverified', ...extra,
});

/** copayBp: one rate for both covers, or a rate per holding id. rows: extra stored rows. conflicts: { household?, holding, factKey, scopeKey }. onlyHolding: the patient is on this cover alone.
 * sole: one policy on file (the personal one): { members, memberRows, declarations, resolved, today, answered }. answered false leaves the stored answers out. */
export async function askWorld({ rows = [], conflicts = [], message, deductible = 0, copayBp = 0, onlyHolding = null, adultId = ADULT, sole = null }) {
  const holdings = [['h-group', 'group_health'], ['h-retail', 'retail_health']].filter(([id]) => sole === null || id === 'h-retail');
  const today = sole?.today ?? TODAY;
  const memberList = async ({ holdingId }) => ({ members: sole ? sole.memberRows.map((row) => ({ holdingId, ...row })) : [{ holdingId, memberId: onlyHolding === null || onlyHolding === holdingId ? 'm-asha' : 'm-ravi', state: 'confirmed' }] });
  const stored = [...holdings.flatMap(([holding]) => plainRows(deductible, typeof copayBp === 'number' ? copayBp : copayBp[holding]).map(([factKey, value, quote]) => ({ household: HOUSEHOLD, holding, factKey, scopeKey: '', value, quote, tier: 'own_pdf', status: 'extracted_unverified' }))), ...rows]
    .map((row, index) => ({ id: `row-${index}`, alternatives: [], resolvesFactIds: [], reference: row.tier === 'ida_wording' ? { quote: row.quote } : null, policyFactId: `pf-${index}`, ...row }));
  const reads = [];
  const memoryOf = ({ householdId, holdingId }) => stored.filter((row) => row.household === householdId && row.holding === holdingId);
  const conflictsOf = ({ householdId, holdingId, allScopes = false }) => conflicts.filter((item) => (item.household ?? HOUSEHOLD) === householdId && item.holding === holdingId && (allScopes || item.scopeKey === ''));
  const ownPlaces = (list) => new Map(list.filter((row) => row.tier === 'own_pdf').map((row) => [row.id, { documentId: `doc-${row.holding}`, page: 2, quote: row.quote }]));
  const at = '2026-11-01T10:00:00.000Z';
  const answer = (holdingId, factKey, value) => ({ holdingId, factKey, value, scopeKey: 'claim', status: 'user_confirmed', createdAt: at });
  const service = createClaimInputsService({
    database: { many: async (_sql, [householdId]) => (householdId === HOUSEHOLD ? holdings.map(([id, kind]) => ({ id, household_id: householdId, policy_profile_id: null, kind, kind_source: 'owner', claim_primary: null })) : []) },
    households: { listActiveRoles: async (householdId, adult) => (householdId === HOUSEHOLD && adult === ADULT ? [{ role: 'owner' }] : []) },
    holdingRepository: {
      currentMemory: async (input) => { reads.push(['currentMemory', input]); return memoryOf(input); },
      listConflicts: async (input) => { reads.push(['listConflicts', input]); return conflictsOf(input); },
      ownFactSources: async ({ rows: list }) => ownPlaces(list),
    },
    memoryFacts: { listCurrent: async ({ holdingId = null }) => ({ truncated: false, facts: holdingId === null
      ? [answer(null, 'claim_priority', 'money'), answer(null, 'claim_cash_comfort', 'inr_10000')]
      : [answer(holdingId, 'claim_used_this_year', false), answer(holdingId, 'claim_cashless_here', { text: JSON.stringify([{ ref: 'name:city care', cashless: true, at }]) }), answer(holdingId, 'ncb_on_claim', 'kept')] }) },
    holdingMemberRepository: { list: memberList },
    declarations: { list: async () => ({ declarations: [] }) }, hospitalRepository: { byId: async () => null }, insurerOf: async () => null, env: {}, clock: () => new Date(`${today}T06:00:00Z`),
  });
  let answers = null;
  const port = createClaimRoutePort({
    // The no-claim bonus is kept after a claim, so the bonus question never blocks these rows.
    claimInputs: { chatAnswersFor: async (input) => { answers = await service.chatAnswersFor(input); if (sole?.answered === false) return { covers: {}, household: {}, scopedSubLimits: answers.scopedSubLimits, scopedWaits: answers.scopedWaits }; for (const cover of Object.values(answers.covers)) cover.cbOnClaim ??= 'kept'; return answers; } },
    holdingMemberRepository: { list: memberList },
    getDeclarations: () => ({ list: async () => ({ declarations: sole?.declarations ?? [] }) }), clock: () => new Date(`${today}T06:00:00Z`),
  });
  // The chat context: unscoped facts and unscoped conflicts only, as gatherContext builds it.
  const context = { holdingIds: holdings.map(([id]) => id), facts: [], places: new Map(), conflicts: [] };
  for (const holdingId of context.holdingIds) {
    const list = memoryOf({ householdId: HOUSEHOLD, holdingId });
    for (const fact of resolvedConfirmedFacts(list, { includeUnverified: true })) context.facts.push({ ...fact, holdingId });
    for (const [id, place] of [...ownPlaces(list), ...insurerFactPlaces(list)]) context.places.set(id, place);
    for (const item of conflictsOf({ householdId: HOUSEHOLD, holdingId })) context.conflicts.push({ id: 'c', factKey: item.factKey, holdingId, choices: [] });
  }
  const loaded = await port.load({
    householdId: HOUSEHOLD, adultId, message, resolved: sole && 'resolved' in sole ? sole.resolved : { hits: [{ memberId: 'm-asha' }], ambiguous: false },
    members: sole?.members ?? [{ id: 'm-asha', relation: 'self', names: ['Asha'] }, { id: 'm-ravi', relation: 'spouse', names: ['Ravi'] }], context,
  });
  if (sole && loaded.kind !== 'scenario') {
    const card = loaded.kind === 'single_cover' ? buildSingleCoverCard(loaded) : buildNeedsAnswersCard(loaded);
    return { loaded, answers, reads, context, card, lines: card.lines, text: card.lines.map((line) => line.text).join('\n'), amounts: [] };
  }
  if (loaded.kind !== 'scenario') return { loaded, answers, reads, context, lines: [], text: '', amounts: [] };
  const result = routeClaim(loaded.scenario, { asOf: loaded.asOf });
  const card = buildClaimRouteCard({ result, labels: loaded.labels, wording: loaded.wording, exclusionsRead: loaded.exclusionsRead, hospital: loaded.hospital ?? null });
  const money = card.lines.find((line) => line.id === 'money');
  const keys = result.route.coverIds.map((id, index) => (index === 0 ? (id === 'h-group' ? 'groupPaysInr' : 'retailPaysInr') : 'balanceInr'));
  return {
    loaded, answers, reads, context, result, card, lines: card.lines, text: card.lines.map((line) => line.text).join('\n'),
    // What the card says each cover of the route pays, in rupees.
    amounts: money ? keys.filter((key) => key in result.showValues).map((key) => result.showValues[key]) : [],
  };
}
