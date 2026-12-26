// One invented household asked through the real chat service with a stubbed model, for the claim-route waiting-period rows (#844).
import assert from 'node:assert/strict';
import { createClaimRoutePort } from '../../src/backend/services/claim-route-port.js';
import { chatAnswersOf } from '../../src/features/insurance-rules/claim-inputs.js';
import { createOfflineChat } from '../../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../../scripts/live-run/v08-offline.mjs';

const CLOCK = '2026-12-26T10:00:00.000Z';
const AT = '2026-12-20T10:00:00.000Z';
export const MEMBERS = [['m-self', 'self', 'Ravi Verma'], ['m-wife', 'spouse', 'Asha Verma'], ['m-mum', 'mother', 'Sunita Verma']]
  .map(([id, relationship, display_name]) => ({ id, relationship, display_name }));
export const OLD = '2015-04-01';
export const THIS_YEAR = '2026-04-01';
export const LAST_YEAR = '2025-04-01';

export const fact = (factKey, value, quote, scopeKey = '') => ({ factKey, scopeKey, value, page: 1, quote });
export const wait = (factKey, amount, unit, label, scopeKey = '') => fact(factKey, { days: amount * { day: 1, month: 30, year: 365 }[unit], original: [{ amount, unit }] }, `${label}: ${amount} ${unit}s`, scopeKey);
export const INITIAL = wait('waiting_initial', 30, 'day', 'Initial waiting period');
export const CATARACT = wait('waiting_specific', 2, 'year', 'Cataract waiting period', 'cataract');
export const GENERIC = wait('waiting_specific', 2, 'year', 'Specified disease waiting period');
export const PED = wait('waiting_ped', 3, 'year', 'Pre-existing disease waiting period');
export const MATERNITY = wait('waiting_maternity', 3, 'year', 'Maternity waiting period');

/** One policy. `since` is the date printed for each member; an object gives a date per member id. */
export const policy = ({ kind = 'retail_health', start = OLD, since = start, waits = [], listed = null, state = 'confirmed', continuous = null, sum = 500000, more = [], startQuote = true, people = null, answers = {} } = {}) => ({ people, answers, kind, start, since, waits, listed, state, continuous, sum, more, startQuote });
export const pair = (shared, group = {}) => [policy(shared), policy({ ...shared, kind: 'group_health', ...group })];

export async function ask(policies, question, { stored: failStored = false, household = {}, members = MEMBERS } = {}) {
  const idOf = (index) => `hold-${index}`;
  const factsOf = (p) => [
    fact('sum_insured', { amountMinor: p.sum * 100 }, `Sum insured: Rs ${p.sum.toLocaleString('en-IN')}`),
    p.startQuote ? fact('start_date', { iso: p.start }, `Start date: ${p.start}`) : { factKey: 'start_date', value: { iso: p.start } },
    ...[fact('copay_percent', { bp: 0 }, 'Co-payment: 0%'), fact('deductible', { amountMinor: 0 }, 'Deductible: Rs 0')].filter((item) => !p.more.some((other) => other.factKey === item.factKey)), ...p.more,
    ...(p.continuous ? [fact('continuous_coverage_since', { iso: p.continuous }, `Continuous coverage since: ${p.continuous}`)] : []),
    ...(p.waits.some((item) => item.factKey === 'waiting_ped') ? [] : [wait('waiting_ped', 1, 'day', 'Pre-existing disease waiting period')]),
    ...p.waits.filter((item) => item.scopeKey === ''),
  ];
  const rowsOf = (p, index) => p.people?.(idOf(index)) ?? members.map(({ id }) => ({
    id: `${idOf(index)}-${id}`, holdingId: idOf(index), memberId: id, state: p.state, page: 2, ageBand: '31-45', conditionsAnsweredAt: AT,
    insuredSince: p.since !== null && typeof p.since === 'object' ? p.since[id] ?? null : p.since, listedConditions: p.listed,
  }));
  const stored = policies.map((p, index) => ({
    id: idOf(index), kind: p.kind, kindSource: 'owner', claimPrimary: null, memberRows: rowsOf(p, index),
    facts: factsOf(p).map(({ factKey, value }) => ({ factKey, value, status: 'extracted_unverified', sourceTier: 'own_pdf', quote: null })),
    answers: { claim_used_this_year: { value: false, createdAt: AT }, ncb_on_claim: { value: 'kept', createdAt: AT }, ...p.answers },
    cashlessList: [{ ref: 'name:city care', cashless: true }], directoryCashless: null,
  }));
  const rowsByHolding = Object.fromEntries(policies.map((p, index) => [idOf(index), rowsOf(p, index)]));
  // Rows the shared resolver keeps apart from the other facts, as claim-inputs-service.js returns them.
  const scopedWaits = policies.flatMap((p, index) => p.waits.filter((item) => item.scopeKey !== '')
    .map((item) => ({ ...item, holdingId: idOf(index), sourceIds: [`${idOf(index)}-${item.scopeKey}`], documentId: `doc-${index}`, status: 'extracted_unverified', sourceTier: 'own_pdf' })));
  const port = createClaimRoutePort({
    claimInputs: { async chatAnswersFor({ asOf }) {
      if (failStored) throw new Error('stored answers not loaded');
      return { ...chatAnswersOf({ asOf, holdings: stored, household: { answers: { claim_priority: 'money', claim_cash_comfort: 'inr_50000', ...household } } }), hospitalName: 'city care', scopedWaits };
    } },
    holdingMemberRepository: { async list({ holdingId }) { return { truncated: false, members: rowsByHolding[holdingId] ?? [] }; } },
    getDeclarations: () => ({ async list() { return { truncated: false, declarations: [] }; } }), clock: () => new Date(CLOCK),
  });
  const events = [];
  const chat = createOfflineChat({
    mode: 'failure', taskAware: true, clock: CLOCK, onEvent: (event) => events.push(event), env: { ...PROFILES['prod-2026-12-07'], CHAT_CLAIM_ROUTE_ENABLED: 'true' },
    factsByHolding: Object.fromEntries(policies.map((p, index) => [idOf(index), factsOf(p)])), household: { members, rowsByHolding }, holdingIds: policies.map((_, index) => idOf(index)), claimRouteInputs: port,
  });
  const { answer, error } = await chat.ask(question);
  assert.equal(error ?? null, null);
  assert.ok(events.some((event) => event.event === 'chat_claim_route' && event.outcome !== 'load_failed'), `not a claim-route answer: ${answer?.answer}`);
  return answer.answer;
}
