// Synthetic schedule readings for the S1 verdict evals (arm B): every entry is an own-document reading with the printed page and a verbatim quote,
// which is what the code verdict needs to say "As printed on your policy schedule, page N". Synthetic data only. Used with scripts/lib/chat-quality-harness.mjs
// (an ownFacts entry may carry `page` and `quote`).

export const VERDICT_CLOCK = '2026-12-02T09:00:00Z';

export const VERDICT_FACTS = Object.freeze([
  { factKey: 'sum_insured', value: { amountMinor: 100_000_000 }, page: 1, quote: 'Sum Insured: Rs. 10,00,000' },
  { factKey: 'policy_period', value: { startIso: '2026-01-01', endIso: '2026-12-31' }, page: 1, quote: 'Period of Insurance: 01/01/2026 to 31/12/2026' },
  { factKey: 'room_rent_text', value: { text: 'At Actuals' }, page: 6, quote: 'Room Rent: At Actuals' },
  { factKey: 'maternity_covered', value: { value: true }, page: 6, quote: 'Maternity Cover: Yes' },
  { factKey: 'waiting_maternity', value: { days: 730 }, page: 6, quote: 'Maternity waiting period: 730 days' },
  { factKey: 'waiting_initial', value: { days: 30 }, page: 6, quote: 'Initial waiting period: 30 days' },
  { factKey: 'waiting_ped', value: { days: 1095 }, page: 6, quote: 'Pre-existing disease waiting period: 1095 days' },
  { factKey: 'day_care_covered', value: { value: true }, page: 6, quote: 'Day Care Procedures: Covered' },
]);

/** A copy of the verdict facts with some entries replaced or removed: `replace` maps factKey to a partial entry, `drop` lists factKeys, `add` appends entries. */
export function withVerdictFacts({ replace = {}, drop = [], add = [] } = {}) {
  return [
    ...VERDICT_FACTS.filter(fact => !drop.includes(fact.factKey)).map(fact => (replace[fact.factKey] ? { ...fact, ...replace[fact.factKey] } : fact)),
    ...add,
  ];
}
