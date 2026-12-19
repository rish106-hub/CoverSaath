// Holding setup contract (chat-quality plan T2.1): the fixed step order, button kinds, wording and answer limits that the backend
// setup machine (src/features/holding-setup) and, later, the routes (T2.2) and the app share. It exists so the backend owns the
// setup logic and the frontend only renders a step and its buttons; no step order or wording is repeated in the frontend.
//
// All user wording below is FOR LEGAL REVIEW (legalReview: 'pending'): it asks about health conditions and what was told to the
// insurer, so it must not be treated as final.
import { MEMBER_RELATIONSHIPS } from './member-relationships.js';
import { RECORD_TYPES } from './capture-registry.js';

export const HOLDING_SETUP_VERSION = 'holding-setup/v2';

// v2 (RM2.4): the declared-conditions step (told to the insurer, with the schedule's own listing prefilled) and the optional step for
// conditions the insurer was not told about. other_conditions exists only when SETUP_OTHER_CONDITIONS_ENABLED is exactly "true"
// (FOR LEGAL REVIEW, roadmap risk K); the machine skips it otherwise.
export const SETUP_STEPS = Object.freeze(['confirm_policy', 'confirm_people', 'declared_conditions', 'other_conditions', 'ready']);
export const OTHER_CONDITIONS_FLAG = 'SETUP_OTHER_CONDITIONS_ENABLED';

// The state of one background job of the setup view (`jobs.reading`, `jobs.wording`): a closed set, so the app renders a status and never
// invents one. `off` = the job is switched off for this environment or holding; no error text or timestamp ever rides with a state.
export const SETUP_JOB_STATES = Object.freeze(['queued', 'running', 'done', 'failed', 'off']);

export const BUTTON_KINDS = Object.freeze(['confirm', 'choose_one', 'choose_many']);

// The only two places a person may type. Every other answer is a tap on a button the backend offered.
export const TYPED_INPUTS = Object.freeze({
  other_condition_label: Object.freeze({ min: 2, max: 60 }),
  member_name_fix: Object.freeze({ min: 1, max: 80 }),
});

export const SETUP_INPUT_KINDS = Object.freeze(['tap', 'typed', 'voice']);

// Coded results of an answer check. T2.2 registers these in src/contracts/error-codes.js.
export const SETUP_RESULT_CODES = Object.freeze({
  stepInvalid: 'SETUP_STEP_INVALID',
  answerInvalid: 'SETUP_ANSWER_INVALID',
  revisionConflict: 'SETUP_REVISION_CONFLICT',
});

export const SETUP_LEGAL_REVIEW = 'pending';

// The consent the setup steps need, served to the app so it holds no scope of its own: the app posts this body unchanged to
// POST /api/v1/consents. Owner decision Q1 (2026-12-01): one scope for the profile_intake purpose, the same form person records use.
// Naming who is covered and what they have is the owner's statement about family members, children included.
// FOR LEGAL REVIEW: the notice version, the scope values and the evidence method are drafts, never final wording.
export const SETUP_CONSENT_PURPOSE = 'profile_intake';
export const SETUP_CONSENT_REQUEST = Object.freeze({
  purpose: SETUP_CONSENT_PURPOSE,
  noticeVersion: 'profile-intake-notice/v1-draft',
  evidenceMethod: 'typed',
  scopes: Object.freeze([Object.freeze({ resourceType: 'profile_field', action: 'collect', dataCategory: 'health_or_policy_content', recipient: null })]),
});

export const RELATION_LABELS = Object.freeze({
  self: 'Me', spouse: 'Spouse', son: 'Son', daughter: 'Daughter', mother: 'Mother', father: 'Father',
  sibling: 'Brother or sister', in_law: 'In-law', other: 'Someone else',
});

// Read from the capture registry so the chip list never drifts from the health-context vocabulary.
export const CONDITIONS = RECORD_TYPES.health_context.fields.conditions.item.fields.condition.values;

export const CONDITION_LABELS = Object.freeze({
  diabetes: 'Diabetes', hypertension: 'Hypertension', asthma: 'Asthma', heart_disease: 'Heart disease', thyroid: 'Thyroid',
  kidney: 'Kidney disease', cancer_history: 'Cancer history', mental_health: 'Mental health', other: 'Other',
});

// The key of a listed condition the lexicon could not name: "other:" plus the printed words (see listedItemKey in policy-members).
export const OTHER_CONDITION_KEY = /^other:[a-z0-9][a-z0-9 ]{0,39}$/;

export const NO_CONDITION_VALUE = 'none';
export const NO_CONDITION_LABEL = 'None';

export const OTHER_CONDITIONS_CHOICES = Object.freeze(['save', 'skip']);
export const PEOPLE_ACTIONS = Object.freeze(['confirm', 'not_on_policy']);

// FOR LEGAL REVIEW: every string a person reads in setup.
export const SETUP_WORDING = Object.freeze({
  legalReview: 'pending',
  confirm_policy: Object.freeze({
    prompt: 'Is this the right policy?',
    why: 'We read this from your policy document. Please check it before we go on.',
    confirmLabel: 'Yes, this is my policy',
    somethingElseLabel: 'Something else',
  }),
  confirm_people: Object.freeze({
    prompt: 'Who is covered on this policy?',
    why: 'We read these names from your policy schedule. Tell us who each person is to you.',
    promptNoPeople: 'We could not read any names from your policy. Who is covered?',
    confirmLabel: 'Yes, this person is covered',
    notOnPolicyLabel: 'Not on this policy',
    addPersonLabel: 'Add a person',
    fixNameLabel: 'Fix the name',
    relationQuestion: name => `How is ${name} related to you?`,
    selfQuestion: name => `Is ${name} you?`,
  }),
  declared_conditions: Object.freeze({
    prompt: name => `Which health conditions did you tell the insurer about for ${name}?`,
    promptNothingListed: name => `Which health conditions did you tell the insurer about for ${name}?`,
    why: 'Pick the conditions you told the insurer about when you bought the policy. Untick a listed condition that does not apply. We do not diagnose anything.',
    otherLabel: 'Other condition',
    notSureLabel: 'Not sure',
    // FOR LEGAL REVIEW: the heading of the conditions the person already declared, shown read-only when the step is reopened.
    alreadyToldLabel: 'Already told us',
  }),
  other_conditions: Object.freeze({
    prompt: 'Is there anything else you did not tell the insurer about?',
    why: 'These are conditions you have not told the insurer. We use them to work out waiting periods.',
    otherLabel: 'Other condition',
    saveLabel: 'Save',
    skipLabel: 'Skip',
  }),
  ready: Object.freeze({
    prompt: 'You are all set.',
    why: 'Here is what we have. You can ask about your cover now.',
    noConditions: 'no conditions declared',
    line: (relationLabel, name, conditionText) => `${relationLabel} (${name}): ${conditionText}`,
    listedDisputedSuffix: ' (listed in your policy; you said it does not apply)',
    // FOR LEGAL REVIEW: the action that opens a person's conditions again after setup.
    reviewLabel: 'Review conditions',
  }),
});

// Fixed list; the machine picks three from it. FOR LEGAL REVIEW.
export const SUGGESTED_QUESTIONS = Object.freeze([
  'When does cover start for the conditions we noted?',
  'What is the waiting period for pre-existing conditions?',
  'Is a hospital stay covered without paying first?',
  'Who on this policy is covered for hospital stays?',
  'What is the room rent limit?',
  'What is not covered on this policy?',
]);
export const SUGGESTED_QUESTIONS_COUNT = 3;

export const relationButtons = () => MEMBER_RELATIONSHIPS.map(value => ({ value, label: RELATION_LABELS[value] }));

export const conditionChips = () => [
  ...CONDITIONS.map(value => ({ value, label: CONDITION_LABELS[value] })),
  { value: NO_CONDITION_VALUE, label: NO_CONDITION_LABEL },
];

// The step-5 chips: the same conditions, without "None" (an empty save says the same).
export const otherConditionChips = () => CONDITIONS.map(value => ({ value, label: CONDITION_LABELS[value] }));

// Length is counted in characters after trimming, so a name made of spaces never passes.
export function validateTypedInput(inputName, text) {
  const limits = TYPED_INPUTS[inputName];
  if (!limits || typeof text !== 'string') return { ok: false, text: null };
  const trimmed = text.trim();
  const length = [...trimmed].length;
  return length >= limits.min && length <= limits.max ? { ok: true, text: trimmed } : { ok: false, text: null };
}
