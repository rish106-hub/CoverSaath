import { formatFactValue } from './fact-format.js';
import { isYesNoQuestion } from './yes-no-polarity.js';
import { DAY_ONE_QUESTION, waitMayAnswerNo } from './day-one-question.js';

// Answer-first phrases for the deterministic fact line (plan T3.6b). The fact line used to start with the registry label, which is the question
// as asked of a person, so the card headline repeated the question back. A phrase states the fact instead ("1095 days (3 years) waiting period
// for pre-existing diseases."), and a yes/no question leads with the polarity the fact gives ("No: 1095 days ..."). Pure and code-owned: every
// number is the formatted fact value, the only figure added is the whole-years form of a pre-existing waiting period. Wording is DRAFT and FOR LEGAL REVIEW.
//
// A mapped key without a phrase fails tests/fact-answer-phrases.test.mjs, so a new registry key cannot reach chat without a statement.

const DAYS_PER_YEAR = 365;

// One statement stem per registry key (src/contracts/policy-facts.js). Stems carry no question mark and never address the reader as "you have".
const STATEMENT_STEM = Object.freeze({
  sum_insured: 'Sum insured', premium_total: 'Total premium', premium_base: 'Premium before tax', premium_gst: 'GST in the premium',
  deductible: 'Deductible', room_rent_limit: 'Room rent limit per day', sub_limit: 'Sub-limit',
  policy_period: 'Policy period', issue_date: 'Policy issued on', start_date: 'Cover started on', end_date: 'Cover ends on', renewal_date: 'Renewal due on',
  grace_period: 'Grace period to pay the renewal', free_look_period: 'Free look period', continuous_coverage_since: 'Continuous cover since',
  waiting_initial: 'Initial waiting period', waiting_ped: 'Waiting period for pre-existing diseases', waiting_maternity: 'Maternity waiting period',
  waiting_specific: 'Waiting period for the named disease or procedure', claim_submission_deadline: 'Reimbursement claim filing deadline',
  copay_percent: 'Co-payment', ncb_tier: 'No-claim bonus added for this year', ncb_max: 'Maximum no-claim bonus', ncb_current: 'No-claim bonus built up',
  loyalty_bonus: 'Loyalty bonus',
  payment_mode_last: 'Last premium paid by', payment_frequency: 'Premium payment frequency', payment_date_last: 'Last premium paid on',
  payment_count: 'Premium payments made', payment_total: 'Total premium paid',
  seller_type: 'Policy sold by', seller_name: 'Seller name', seller_code: 'Seller code', seller_irdai_registration: 'Seller IRDAI registration',
  member_count: 'People covered', member_age: 'Age of this covered person',
  clause_exclusion: 'Not covered', clause_restoration: 'Sum insured restoration', clause_ayush: 'AYUSH treatment',
  pre_hospitalisation_days: 'Pre-hospitalisation cover', post_hospitalisation_days: 'Post-hospitalisation cover',
  day_care_covered: 'Day-care procedures covered', maternity_covered: 'Maternity covered', restoration_available: 'Sum insured restored after it is used up',
  room_category: 'Room category covered', network_type: 'Hospital network', tpa_name: 'Claims administrator',
  cashless_non_network: 'Cashless at non-network hospitals', pre_authorisation_required: 'Approval before a planned admission',
  claim_intimation_window: 'Time to inform the insurer of a claim', zone: 'Pricing zone', copay_zone_percent: 'Co-payment for this zone',
  portability_allowed: 'Portability to another insurer', lifelong_renewable: 'Renewable for life', icu_limit: 'ICU charge limit per day',
  ambulance_limit: 'Ambulance cover limit', mental_health_covered: 'Mental health treatment covered',
  declared_ped: 'Pre-existing conditions declared', declared_prior_claims: 'Claims on other policies declared',
  declared_other_cover: 'Other health cover declared', declared_dependents_count: 'People who depend on the policyholder for health costs',
  member_covered: 'This person is covered under this policy', prior_cover_years: 'First health cover', member_relationship: 'Relationship to the policyholder',
  declared_employer_cover: 'Employer health cover', home_city: 'City of residence', preference_cashless: 'Preference in a hospital stay',
  preference_language: 'Preferred language', purchase_channel: 'Bought through',
  room_rent_text: 'Room rent', icu_limit_text: 'ICU charge limit',
  // FOR LEGAL REVIEW: the stem. The key is memory-only and never reaches chat as a fact line.
  listed_condition_disputed: 'Conditions on the schedule that this person says do not apply',
  // FOR LEGAL REVIEW: the stems below. The claim_* household answers are memory-only (scope 'claim') and never reach chat as a fact line; the stems keep
  // the "every registry key has a phrase" rule true.
  ncb_on_claim: 'No-claim bonus after a claim', ncb_reduction_percent: 'No-claim bonus reduction after a claim', room_rent_proportional: 'Bill cut in proportion to the room limit',
  claim_priority: 'What matters most in a claim', claim_cash_comfort: 'Amount the household can pay and claim back', claim_group_exit: 'Likely to leave the employer',
  claim_ped_day_one: 'Existing illnesses covered from day one', claim_ped_wait_band: 'Stated wait for existing illnesses',
  claim_maternity_day_one: 'Maternity covered from day one', claim_maternity_wait_band: 'Stated wait for maternity',
  claim_room_limit_applies: 'Room rent limited on this cover', claim_room_cap_band: 'Stated room rent limit',
  claim_copay_applies: 'Share of every claim paid by the household', claim_copay_band: 'Stated share of every claim paid by the household',
  claim_used_this_year: 'Claim made this policy year', claim_si_left_band: 'Stated sum insured left this year',
  claim_cb_amount_band: 'Stated bonus built up', claim_top_up_deductible: 'Stated top-up deductible', claim_cashless_here: 'Stated cashless answers by hospital',
  // FOR LEGAL REVIEW: the stems below (holding record keys, TPR S2).
  plan_variant: 'Plan variant', addons_opted: 'Add-ons bought', addons_section_read: 'Add-on section read in full', si_basis: 'Sum insured basis',
});

// Keys the plan names that are not registry keys: the same statements under the names the plan and the evals use.
const KEY_ALIAS = Object.freeze({ base_sum_insured: 'sum_insured', room_rent: 'room_rent_text' });

// A waiting-period fact answers a "from day one" question with a plain No, because any waiting period above zero days means cover does not start on day one.
const WAITING_KEYS = new Set(['waiting_initial', 'waiting_ped', 'waiting_maternity', 'waiting_specific']);
// Not for an accident or a subject the code does not know (day-one-question.js): the wait is then stated without a No.
export { DAY_ONE_QUESTION };

/** The registry keys that have a phrase, aliases included. */
export const PHRASED_FACT_KEYS = Object.freeze([...Object.keys(STATEMENT_STEM), ...Object.keys(KEY_ALIAS)]);

const wholeYears = days => (Number.isInteger(days) && days > 0 && days % DAYS_PER_YEAR === 0 ? days / DAYS_PER_YEAR : null);

function daysPhrase(key, days, text) {
  if (key === 'waiting_ped') {
    const years = wholeYears(days);
    if (years === null) return `${text} waiting period for pre-existing diseases.`;
    let unit = 'years';
    if (years === 1) unit = 'year';
    return `${text} (${years} ${unit}) waiting period for pre-existing diseases.`;
  }
  if (key === 'waiting_initial') return `${text} initial waiting period.`;
  return null;
}

/**
 * The statement for one fact, ending in a full stop, or null when the value does not format (the caller then prints nothing for it).
 * fact: { factKey, entry: { type }, value }. question: the person's words, used only to choose a leading Yes or No.
 */
export function factAnswerPhrase(fact, { question = '' } = {}) {
  const key = KEY_ALIAS[fact.factKey] ?? fact.factKey;
  const stem = STATEMENT_STEM[key];
  if (!stem) return null;
  const text = formatFactValue(fact.entry.type, fact.value);
  if (text === null) return null;
  const days = fact.entry.type === 'duration' ? fact.value.days : null;
  const special = days === null ? null : daysPhrase(key, days, text);
  let statement = special;
  if (statement === null) statement = `${stem}: ${text}.`;
  if (WAITING_KEYS.has(key) && days !== null && days > 0 && isYesNoQuestion(question) && DAY_ONE_QUESTION.test(String(question)) && waitMayAnswerNo(key, question)) return `No: ${statement}`;
  return statement;
}
