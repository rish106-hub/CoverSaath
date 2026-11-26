// Frozen contract of the Household Cover Memory (ADR 0041): the fixed section list, the line classes and statuses, and the rule
// for which line classes may ever reach a model. It exists so the pure composer, the later service and route, and the chat step
// all agree on one vocabulary. This file holds no personal data.
// Section titles are a draft FOR LEGAL REVIEW.

export const HOUSEHOLD_MEMORY_VERSION = 'household-memory/v1';

export const HOUSEHOLD_MEMORY_SECTIONS = Object.freeze([
  Object.freeze({ key: 'at_a_glance', title: 'At a glance' }),
  Object.freeze({ key: 'policies', title: 'Policies' }),
  Object.freeze({ key: 'people', title: 'People covered' }),
  Object.freeze({ key: 'premiums_renewals', title: 'Premiums and renewals' }),
  Object.freeze({ key: 'cover_limits', title: 'Cover and limits' }),
  Object.freeze({ key: 'waiting_periods', title: 'Waiting periods' }),
  Object.freeze({ key: 'exclusions_terms', title: 'Exclusions, terms and key clauses' }),
  Object.freeze({ key: 'opd_wellness', title: 'OPD, vaccination and wellness' }),
  Object.freeze({ key: 'claims_network', title: 'Claims, TPA and network hospitals' }),
  Object.freeze({ key: 'contacts', title: 'Contacts and helplines' }),
  Object.freeze({ key: 'declarations_consistency', title: 'Declarations and consistency' }),
  Object.freeze({ key: 'differences', title: 'Differences between policies' }),
  Object.freeze({ key: 'open_questions', title: 'Open questions and conflicts' }),
  Object.freeze({ key: 'sources', title: 'Where this comes from' }),
]);

export const LINE_FACT_CLASSES = Object.freeze(['product_term', 'personal_value', 'declaration', 'premium', 'contact', 'location']);
export const LINE_STATUSES = Object.freeze(['extracted_unverified', 'conflicting', 'unknown', 'user_confirmed', 'reviewed_reference']);

// ADR 0040 D7: only product terms may go to a model. Every other class is answered by code.
export const MODEL_ELIGIBLE_CLASSES = Object.freeze(['product_term']);
