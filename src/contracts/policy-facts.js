// Fact-key registry for the personal memory layer. One key names one question about a policy or a household
// ("what is the sum insured?", "how long is the PED waiting period?"). It is APPEND-ONLY: never rename, reorder or remove a key;
// add new keys at the end and bump nothing (the version only changes for a breaking reading rule).
//
// This registry does not replace src/features/policy-facts/fact-types.js (the closed list of facts read from ONE document).
// It maps onto it: every fact type there is named by exactly one key here (`factType`), with the same value type, and a key that has
// no fact type is a memory-only key (insurer wording, user declarations). tests/policy-facts-registry.test.mjs fails on drift.
//
//   key        stable id, [a-z][a-z0-9_]{2,63}; equals the fact type name when `factType` is set
//   type       value type (VALUE_TYPES of fact-types.js): money date date_range duration percent number enum bool text
//   unit       unit of the sealed value: paise (INR minor units) iso_date iso_date_range days basis_points count years none
//   group      screen / chat grouping
//   label      the question as asked of a person
//   factClass  personal_value | product_term | household_declaration (which tier is primary)
//   factType   fact-types.js name, or null
//   registryKey policy parameter registry key (a.. to k..) the key informs, or null
//
// Values live only sealed in household_memory_facts.value_enc. This file holds no personal data.

export const POLICY_FACT_REGISTRY_VERSION = 'policy-facts/v1';
export const DECLARATION_KEY_SCHEMA = 'declarations/v1';

export const FACT_CLASSES = Object.freeze(['personal_value', 'product_term', 'household_declaration']);
export const MEMBER_SCOPES = Object.freeze(['policy', 'policyholder', 'dependent', 'household']);
export const SOURCE_TIERS = Object.freeze(['own_pdf', 'ida_wording', 'user_declaration']);
export const CAPTURE_METHODS = Object.freeze(['typed', 'voice_transcript', 'box_confirm', 'conflict_resolution', 'reading_confirm']);
export const KEY_SCHEMAS = Object.freeze([POLICY_FACT_REGISTRY_VERSION, DECLARATION_KEY_SCHEMA]);
export const FACT_KEY_PATTERN = /^[a-z][a-z0-9_]{2,63}$/;

// Status vocabulary per tier. Machine rows never reach user_confirmed or reviewed_reference by model output: reviewed_reference is
// written by deterministic code from the IDA reference, user_confirmed only from a household adult's own statement. The word
// "confirmed" alone is never a status (AGENTS.md,).
export const TIER_STATUSES = Object.freeze({
  own_pdf: Object.freeze(['extracted_unverified', 'conflicting', 'unknown']),
  ida_wording: Object.freeze(['reviewed_reference', 'extracted_unverified', 'conflicting', 'unknown']),
  user_declaration: Object.freeze(['user_confirmed']),
});
export const MEMORY_STATUSES = Object.freeze([...new Set(Object.values(TIER_STATUSES).flat())]);

const key = (name, type, unit, group, label, factClass, factType, registryKey) =>
  Object.freeze({ key: name, type, unit, group, label, factClass, factType, registryKey });
const mapped = (name, type, unit, group, label, factClass, registryKey = null) => key(name, type, unit, group, label, factClass, name, registryKey);
const memory = (name, type, unit, group, label, factClass, registryKey = null) => key(name, type, unit, group, label, factClass, null, registryKey);

export const POLICY_FACT_KEYS = Object.freeze([
  // ---- Cover and money (one per fact type of fact-types.js, in its order) ----
  mapped('sum_insured', 'money', 'paise', 'cover', 'What is the sum insured?', 'personal_value', 'd.sum_insured'),
  mapped('premium_total', 'money', 'paise', 'premium', 'What is the total premium you pay?', 'personal_value', 'i.premium_now'),
  mapped('premium_base', 'money', 'paise', 'premium', 'What is the premium before tax?', 'personal_value'),
  mapped('premium_gst', 'money', 'paise', 'premium', 'How much GST is in the premium?', 'personal_value'),
  mapped('deductible', 'money', 'paise', 'limits', 'What deductible applies before the policy pays?', 'personal_value', 'd.deductible'),
  mapped('room_rent_limit', 'money', 'paise', 'limits', 'What is the room rent limit per day?', 'product_term', 'd.room_rent_limit'),
  mapped('sub_limit', 'money', 'paise', 'limits', 'What is the sub-limit for this treatment or disease?', 'product_term', 'd.procedure_and_disease_sub_limits'),
  // ---- Dates and periods ----
  mapped('policy_period', 'date_range', 'iso_date_range', 'dates', 'From when to when does the policy run?', 'personal_value', 'b.policy_period'),
  mapped('issue_date', 'date', 'iso_date', 'dates', 'When was the policy issued?', 'personal_value'),
  mapped('start_date', 'date', 'iso_date', 'dates', 'When did the cover start?', 'personal_value', 'b.policy_period'),
  mapped('end_date', 'date', 'iso_date', 'dates', 'When does the cover end?', 'personal_value', 'b.policy_period'),
  mapped('renewal_date', 'date', 'iso_date', 'dates', 'When is the policy due for renewal?', 'personal_value'),
  mapped('grace_period', 'duration', 'days', 'dates', 'How many days of grace are allowed to pay the renewal?', 'product_term', 'b.grace_period_and_lapse'),
  mapped('free_look_period', 'duration', 'days', 'dates', 'How many days do you have to cancel after buying?', 'product_term', 'b.free_look_period'),
  mapped('continuous_coverage_since', 'date', 'iso_date', 'dates', 'Since when have you had cover without a break?', 'personal_value'),
  // ---- Waiting periods ----
  mapped('waiting_initial', 'duration', 'days', 'waiting', 'How long is the initial waiting period?', 'product_term', 'f.initial_waiting_period'),
  mapped('waiting_ped', 'duration', 'days', 'waiting', 'How long is the waiting period for pre-existing diseases?', 'product_term', 'f.ped_waiting_period'),
  mapped('waiting_maternity', 'duration', 'days', 'waiting', 'How long is the waiting period for maternity?', 'product_term', 'f.maternity_waiting_period'),
  mapped('waiting_specific', 'duration', 'days', 'waiting', 'How long is the waiting period for this named disease or procedure?', 'product_term'),
  mapped('claim_submission_deadline', 'duration', 'days', 'claims', 'By how many days must a reimbursement claim be filed?', 'product_term', 'h.reimbursement_submission_deadline'),
  // ---- Co-payment and bonus ----
  mapped('copay_percent', 'percent', 'basis_points', 'limits', 'What share of each claim do you pay as co-payment?', 'product_term', 'd.co_pay_general'),
  mapped('ncb_tier', 'percent', 'basis_points', 'bonus', 'What no-claim bonus is added for this year of no claims?', 'product_term', 'd.cumulative_no_claim_bonus'),
  mapped('ncb_max', 'percent', 'basis_points', 'bonus', 'What is the most no-claim bonus the policy can add?', 'product_term', 'd.cumulative_no_claim_bonus'),
  mapped('ncb_current', 'percent', 'basis_points', 'bonus', 'How much no-claim bonus have you built up now?', 'personal_value', 'd.cumulative_no_claim_bonus'),
  mapped('loyalty_bonus', 'percent', 'basis_points', 'bonus', 'Is there a loyalty bonus, and how much?', 'product_term', 'd.guaranteed_loyalty_bonus'),
  // ---- Payments ----
  mapped('payment_mode_last', 'enum', 'none', 'payment', 'How did you pay the last premium?', 'personal_value', 'i.payment_mode'),
  mapped('payment_frequency', 'enum', 'none', 'payment', 'How often do you pay the premium?', 'personal_value'),
  mapped('payment_date_last', 'date', 'iso_date', 'payment', 'When did you last pay the premium?', 'personal_value'),
  mapped('payment_count', 'number', 'count', 'payment', 'How many premium payments have you made?', 'personal_value'),
  mapped('payment_total', 'money', 'paise', 'payment', 'How much premium have you paid in total?', 'personal_value'),
  // ---- Seller (never inferred) ----
  mapped('seller_type', 'enum', 'none', 'seller', 'Who sold you this policy: the insurer, an agent, a broker or a bank?', 'personal_value'),
  mapped('seller_name', 'text', 'none', 'seller', 'What is the name of the person or firm who sold it?', 'personal_value'),
  mapped('seller_code', 'text', 'none', 'seller', 'What is the seller code on the policy?', 'personal_value'),
  mapped('seller_irdai_registration', 'text', 'none', 'seller', 'What is the seller IRDAI registration number?', 'personal_value'),
  // ---- Members ----
  mapped('member_count', 'number', 'count', 'members', 'How many people are covered?', 'personal_value'),
  mapped('member_age', 'number', 'years', 'members', 'How old is this covered person?', 'personal_value'),
  // ---- Clauses read as text ----
  mapped('clause_exclusion', 'text', 'none', 'exclusions', 'What does the policy not cover?', 'product_term', 'f.permanent_exclusions'),
  mapped('clause_restoration', 'text', 'none', 'cover', 'How does the sum insured get restored after a claim?', 'product_term', 'd.restoration_recharge'),
  mapped('clause_ayush', 'text', 'none', 'cover', 'Is AYUSH treatment covered, and how?', 'product_term', 'e.ayush'),
  // ---- Memory-only keys: product terms (insurer wording first, own PDF corroborates) ----
  mapped('pre_hospitalisation_days', 'duration', 'days', 'cover', 'How many days before admission are costs covered?', 'product_term', 'e.pre_and_post_hospitalisation'),
  mapped('post_hospitalisation_days', 'duration', 'days', 'cover', 'How many days after discharge are costs covered?', 'product_term', 'e.pre_and_post_hospitalisation'),
  memory('day_care_covered', 'bool', 'none', 'cover', 'Are day-care procedures covered?', 'product_term', 'e.day_care_procedures'),
  memory('maternity_covered', 'bool', 'none', 'cover', 'Is maternity covered?', 'product_term', 'e.maternity_and_newborn'),
  memory('restoration_available', 'bool', 'none', 'cover', 'Is the sum insured restored after it is used up?', 'product_term', 'd.restoration_recharge'),
  memory('room_category', 'enum', 'none', 'limits', 'Which room category is covered?', 'product_term', 'g.room_category_chosen'),
  memory('network_type', 'enum', 'none', 'network', 'Is it a wide, preferred or restricted hospital network?', 'product_term', 'g.network_status'),
  memory('tpa_name', 'text', 'none', 'network', 'Which TPA or administrator handles claims?', 'product_term', 'a.insurer_tpa_group_administrator'),
  memory('cashless_non_network', 'bool', 'none', 'network', 'Is cashless allowed at hospitals outside the network?', 'product_term', 'g.cashless_at_non_network_hospitals'),
  memory('pre_authorisation_required', 'bool', 'none', 'claims', 'Is approval needed before a planned admission?', 'product_term', 'g.pre_authorisation'),
  memory('claim_intimation_window', 'duration', 'days', 'claims', 'Within how many days must the insurer be told of a claim?', 'product_term', 'h.intimation_deadline'),
  memory('zone', 'enum', 'none', 'limits', 'Which pricing or co-payment zone applies?', 'product_term', 'd.co_pay_zone'),
  memory('copay_zone_percent', 'percent', 'basis_points', 'limits', 'What co-payment applies for this zone?', 'product_term', 'd.co_pay_zone'),
  memory('portability_allowed', 'bool', 'none', 'renewal', 'Can the policy be ported to another insurer?', 'product_term', 'b.portability'),
  memory('lifelong_renewable', 'bool', 'none', 'renewal', 'Can the policy be renewed for life?', 'product_term', 'b.lifelong_renewability'),
  memory('icu_limit', 'money', 'paise', 'limits', 'What is the ICU charge limit per day?', 'product_term', 'd.icu_charge_limit'),
  memory('ambulance_limit', 'money', 'paise', 'limits', 'What is the ambulance cover limit?', 'product_term', 'd.ambulance_and_travel'),
  memory('mental_health_covered', 'bool', 'none', 'cover', 'Is mental health treatment covered?', 'product_term', 'e.mental_health'),
  // ---- Memory-only keys: household declarations (what the household says; the user tier is primary) ----
  memory('declared_ped', 'text', 'none', 'declarations', 'Which pre-existing conditions have you declared?', 'household_declaration', 'c.proposal_form_declarations'),
  memory('declared_prior_claims', 'text', 'none', 'declarations', 'Have you made claims on other policies before?', 'household_declaration'),
  memory('declared_other_cover', 'bool', 'none', 'declarations', 'Do you have other health cover, such as from an employer?', 'household_declaration', 'k.who_has_no_evidenced_cover'),
  memory('declared_dependents_count', 'number', 'count', 'declarations', 'How many people depend on you for health costs?', 'household_declaration'),
  // ---- Question catalogue v1 keys (src/features/question-planner/catalogue-v1.js); values are the catalogue option ids ----
  memory('member_covered', 'bool', 'none', 'declarations', 'Is this person covered under this policy?', 'household_declaration'),
  memory('prior_cover_years', 'enum', 'none', 'declarations', 'When did you first get health cover?', 'household_declaration'),
  memory('member_relationship', 'enum', 'none', 'declarations', 'How is this person related to you?', 'household_declaration'),
  memory('declared_employer_cover', 'bool', 'none', 'declarations', 'Does your employer give you health cover?', 'household_declaration'),
  memory('home_city', 'text', 'none', 'declarations', 'Which city do you live in?', 'household_declaration'),
  memory('preference_cashless', 'enum', 'none', 'declarations', 'In a hospital stay, what matters more to you?', 'household_declaration'),
  memory('preference_language', 'enum', 'none', 'declarations', 'Which language do you prefer?', 'household_declaration'),
  memory('purchase_channel', 'enum', 'none', 'declarations', 'How did you buy this policy?', 'household_declaration'),
  // ---- Text limits as printed in the schedule ("At Actuals"); a fact type each (fact-types.js), deterministic reading only ----
  mapped('room_rent_text', 'text', 'none', 'limits', 'What does the policy print for the room rent limit?', 'product_term'),
  mapped('icu_limit_text', 'text', 'none', 'limits', 'What does the policy print for the ICU charge limit?', 'product_term'),
  // ---- The person's disagreement with a condition the schedule lists (RM2.4 T3). Memory-only, never resolved, shown or embedded as a fact:
  // it sits under the fixed scope key 'listed' and is read only by holding setup and the member answer (src/features/holding-setup/listed-disputes.js).
  // FOR LEGAL REVIEW: the label.
  memory('listed_condition_disputed', 'text', 'none', 'declarations', 'Which conditions printed on the schedule does this person say do not apply?', 'household_declaration'),
  // ---- Claim-route keys (#501 T2). FOR LEGAL REVIEW: every label.
  // Product terms read from the wording, never asked of the household (a household cannot declare a product term).
  memory('ncb_on_claim', 'enum', 'none', 'bonus', 'What happens to the no-claim bonus after a claim?', 'product_term'),
  memory('ncb_reduction_percent', 'percent', 'basis_points', 'bonus', 'By how much is the no-claim bonus reduced after a claim?', 'product_term'),
  memory('room_rent_proportional', 'bool', 'none', 'limits', 'Is the bill cut in proportion when the room costs more than the limit?', 'product_term'),
  // Household answers, stored as user_declaration rows under the fixed scope key 'claim' (they stay out of fact lists and chat).
  // Where a reading of the same term exists, the reading wins; these only fill a gap.
  memory('claim_priority', 'enum', 'none', 'claims', 'In a claim, what matters most to you?', 'household_declaration'),
  memory('claim_cash_comfort', 'enum', 'none', 'claims', 'How much could you pay from your own pocket for a hospital stay and claim back later?', 'household_declaration'),
  memory('claim_group_exit', 'enum', 'none', 'claims', 'Are you likely to leave your employer within the next year?', 'household_declaration'),
  memory('claim_ped_day_one', 'bool', 'none', 'claims', 'Does this cover pay for existing illnesses from day one?', 'household_declaration'),
  memory('claim_ped_wait_band', 'enum', 'none', 'claims', 'How long is the wait for existing illnesses on this cover?', 'household_declaration'),
  memory('claim_maternity_day_one', 'bool', 'none', 'claims', 'Does this cover pay for maternity from day one?', 'household_declaration'),
  memory('claim_maternity_wait_band', 'enum', 'none', 'claims', 'How long is the wait for maternity on this cover?', 'household_declaration'),
  memory('claim_room_limit_applies', 'bool', 'none', 'claims', 'Does this cover limit the room rent?', 'household_declaration'),
  memory('claim_room_cap_band', 'enum', 'none', 'claims', 'What is the room rent limit on this cover?', 'household_declaration'),
  memory('claim_copay_applies', 'bool', 'none', 'claims', 'Do you pay a share of every claim on this cover?', 'household_declaration'),
  memory('claim_copay_band', 'enum', 'none', 'claims', 'What share of every claim do you pay on this cover?', 'household_declaration'),
  memory('claim_used_this_year', 'bool', 'none', 'claims', 'Have you made a claim on this cover this policy year?', 'household_declaration'),
  memory('claim_si_left_band', 'enum', 'none', 'claims', 'How much of the sum insured is left this year?', 'household_declaration'),
  memory('claim_cb_amount_band', 'enum', 'none', 'claims', 'How much bonus has this cover built up?', 'household_declaration'),
  memory('claim_top_up_deductible', 'enum', 'none', 'claims', 'What is the deductible on this top-up cover?', 'household_declaration'),
  // A sealed list of the owner's cashless answers per hospital, written by the claim-input service (T3), never by a tap.
  memory('claim_cashless_here', 'text', 'none', 'claims', 'Is cashless available at this hospital on this cover?', 'household_declaration'),
  // ---- Holding record keys (TPR S2, W4): the holding's own state as printed on its schedule. Memory-only until an extractor
  // (RCA WS2) reads them; FOR LEGAL REVIEW: every label.
  memory('plan_variant', 'text', 'none', 'cover', 'Which plan variant is this policy?', 'personal_value'),
  memory('addons_opted', 'text', 'none', 'cover', 'Which optional add-ons were bought with this policy?', 'personal_value'),
  memory('addons_section_read', 'bool', 'none', 'cover', 'Was the add-on section of the schedule read in full?', 'personal_value'),
  memory('si_basis', 'enum', 'none', 'cover', 'Is the sum insured for each person or shared by the family (floater)?', 'personal_value'),
]);

export const POLICY_FACT_KEY_NAMES = Object.freeze(POLICY_FACT_KEYS.map(entry => entry.key));

// The household's claim answers. They sit under the fixed scope key 'claim' and are read only by the claim-input adapter, so the fact
// lists and the "not yet known" key list leave them out.
export const CLAIM_INPUT_FACT_KEYS = Object.freeze([
  'claim_priority', 'claim_cash_comfort', 'claim_group_exit', 'claim_ped_day_one', 'claim_ped_wait_band', 'claim_maternity_day_one',
  'claim_maternity_wait_band', 'claim_room_limit_applies', 'claim_room_cap_band', 'claim_copay_applies', 'claim_copay_band', 'claim_used_this_year',
  'claim_si_left_band', 'claim_cb_amount_band', 'claim_top_up_deductible', 'claim_cashless_here',
]);
// The holding record keys (TPR S2). They stay out of the "not yet known" key list, so a holding view is unchanged until a reader fills them.
export const HOLDING_RECORD_FACT_KEYS = Object.freeze(['plan_variant', 'addons_opted', 'addons_section_read', 'si_basis']);
// si_basis values; anything else is read as unknown.
export const SI_BASIS_VALUES = Object.freeze(['individual', 'floater']);
// addons_opted value: sorted add-on slugs joined by ',' ('none' = no add-on bought). Each slug matches ADDON_SLUG.
export const ADDON_SLUG = /^[a-z0-9_]{1,60}$/;
const BY_KEY = new Map(POLICY_FACT_KEYS.map(entry => [entry.key, entry]));

export const isPolicyFactKey = name => typeof name === 'string' && BY_KEY.has(name);
export const getPolicyFactKey = name => BY_KEY.get(name) ?? null;

/** Is this (tier, status) pair allowed? Mirrors the household_memory_facts CHECK. */
export const isTierStatus = (tier, status) => TIER_STATUSES[tier]?.includes(status) === true;
