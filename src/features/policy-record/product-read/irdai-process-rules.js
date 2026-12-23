// IRDAI regulator process rules (free look, grace, moratorium, cashless and portability clocks) held as cited notes.
// Why it exists: later chat stages must cite the regulator's limit with its circular id and paragraph instead of
// paraphrasing it from memory.
//
// Source: IRDAI "Master Circular on Health Insurance Business", circular IRDAI/HLT/CIR/PRO/84/5/2024 dated 29 May 2024,
// Chapter I. Official English PDF from irdai.gov.in (documentId 4942918),
// sha256 fdc70264ce307e0c0ead2de442881c907a03a638477c03a7aaf473d3cc139134, fetched 2026-12-23.
// FOR LEGAL REVIEW: regulator text committed as data; wording is not final.
//
// Data only, no caller yet. Each value is the regulator's own limit, never a per-product reading: a plan may give more than a
// minimum or promise less time than a maximum, so nothing here returns or holds a Yes/No.

const LEGAL_REVIEW = 'FOR LEGAL REVIEW';
const CIRCULAR_ID = 'IRDAI/HLT/CIR/PRO/84/5/2024';
const CIRCULAR_YEAR = 2024;

const MINIMUM_NOTE = `${LEGAL_REVIEW}: The regulator sets this as the least a plan must give; a plan may give more.`;
const MAXIMUM_NOTE = `${LEGAL_REVIEW}: The regulator sets this as the longest the insurer may take; a plan may promise less.`;
const MORATORIUM_NOTE = `${LEGAL_REVIEW}: After this period of continuous coverage the regulator bars contesting a policy or claim for non-disclosure or misrepresentation, except established fraud.`;

export const IRDAI_HEALTH_MASTER_CIRCULAR = Object.freeze({
  id: CIRCULAR_ID,
  title: 'Master Circular on Health Insurance Business',
  date: '2024-05-29',
  year: CIRCULAR_YEAR,
  documentId: '4942918',
  sha256: 'fdc70264ce307e0c0ead2de442881c907a03a638477c03a7aaf473d3cc139134',
});

function cite(rule) {
  return Object.freeze({
    ...rule,
    source: CIRCULAR_ID,
    year: CIRCULAR_YEAR,
    legalReview: LEGAL_REVIEW,
  });
}

const RULES = [
  {
    id: 'free_look_period', topic: 'free_look', value: 30, unit: 'days', sense: 'regulator_minimum',
    appliesWhen: 'policy term of one year or more', startsFrom: 'receipt of the policy document',
    note: MINIMUM_NOTE, paragraph: 'Chapter I para 5',
  },
  {
    id: 'grace_period_monthly', topic: 'grace_period', value: 15, unit: 'days', sense: 'regulator_minimum',
    appliesWhen: 'premium paid in monthly instalments', startsFrom: 'premium due date',
    note: MINIMUM_NOTE, paragraph: 'Chapter I para 8(a)',
  },
  {
    id: 'grace_period_other', topic: 'grace_period', value: 30, unit: 'days', sense: 'regulator_minimum',
    appliesWhen: 'premium paid in quarterly, half-yearly or annual instalments', startsFrom: 'premium due date',
    note: MINIMUM_NOTE, paragraph: 'Chapter I para 8(a)',
  },
  {
    id: 'moratorium_period', topic: 'moratorium', value: 60, unit: 'months', sense: 'regulator_maximum',
    appliesWhen: 'continuous coverage, ported and migrated credits counted', startsFrom: 'inception of the first policy',
    note: MORATORIUM_NOTE, paragraph: 'Chapter I para 13',
  },
  {
    id: 'cashless_decision_time', topic: 'cashless', value: 1, unit: 'hours', sense: 'regulator_maximum',
    appliesWhen: 'cashless authorisation request', startsFrom: 'receipt of the request',
    note: MAXIMUM_NOTE, paragraph: 'Chapter I para 15(b)',
  },
  {
    id: 'discharge_authorisation_time', topic: 'cashless', value: 3, unit: 'hours', sense: 'regulator_maximum',
    appliesWhen: 'final authorisation for discharge', startsFrom: 'receipt of the discharge request from the hospital',
    note: MAXIMUM_NOTE, paragraph: 'Chapter I para 16(a)',
  },
  {
    id: 'portability_existing_insurer_reply', topic: 'portability', value: 72, unit: 'hours', sense: 'regulator_maximum',
    appliesWhen: 'porting to another insurer', startsFrom: 'receipt of the acquiring insurer request through IIB',
    note: MAXIMUM_NOTE, paragraph: 'Chapter I para 12(b)',
  },
  {
    id: 'portability_acquiring_insurer_decision', topic: 'portability', value: 5, unit: 'days', sense: 'regulator_maximum',
    appliesWhen: 'porting to another insurer', startsFrom: 'receipt of information from the existing insurer',
    note: MAXIMUM_NOTE, paragraph: 'Chapter I para 12(c)',
  },
];

export const IRDAI_PROCESS_RULES = Object.freeze(Object.fromEntries(RULES.map((rule) => [rule.id, cite(rule)])));
