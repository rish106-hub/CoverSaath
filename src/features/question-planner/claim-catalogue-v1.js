// claim-catalogue/v1: the tap questions that feed the claim-route engine (#501). It exists because the engine needs a few facts no document
// states (what the household can pay up front, what matters most, whether a group cover has a room limit), and every one is a fixed,
// reviewed question: the model never writes one. All wording is FOR LEGAL REVIEW (legalReview 'pending'); hi is null until a human translates it.
//
// Two kinds of item live here:
//   * Memory items (CLAIM_CATALOGUE_V1): the answer becomes a sealed user_declaration memory fact under the fixed scope key 'claim'. Per-cover
//     items (memberScope 'policy') carry the holding id; household items (memberScope 'household') carry none. A group tap only fills a gap:
//     a real reading of the same term always wins, and the answer is user-stated, never a product term.
//   * Holding items (CLAIM_HOLDING_QUESTIONS): the cover kind and the government-scheme primary flag. They are columns of the holding, not
//     memory facts, so they have their own pure recorder (recordHoldingAnswer).
//
// Each memory item names a GROUP_HEALTH_BUCKETS key (`bucket`) and the matching group-health definition (`groupFact`, for traceability only),
// and `kinds`: the engine cover kinds the question is shown for (retail, group, top_up, govt).
import { assertCatalogue, NOT_SURE } from '../../contracts/question-catalogue.js';
import { GROUP_HEALTH_BUCKETS } from '../../agents/group-health-agent.js';

export const CLAIM_CATALOGUE_VERSION = 'claim-catalogue/v1';
export const CLAIM_SCOPE_KEY = 'claim';
export const CLAIM_ENGINE_KINDS = Object.freeze(['retail', 'group', 'top_up', 'govt']);

const BUCKET_KEYS = new Set(GROUP_HEALTH_BUCKETS.map(bucket => bucket.key));
const t = en => Object.freeze({ en, hi: null });
const opt = (id, en) => Object.freeze({ id, label: t(en) });
const NS = opt(NOT_SURE, 'Not sure');
const YES_NO = Object.freeze([opt('yes', 'Yes'), opt('no', 'No'), NS]);
const ALL_KINDS = CLAIM_ENGINE_KINDS;
const GROUP_ONLY = Object.freeze(['group']);

const q = (id, factKey, memberScope, prompt, why, input, extra) => {
  if (!BUCKET_KEYS.has(extra.bucket)) throw new Error(`${id}: unknown bucket ${extra.bucket}`);
  return Object.freeze({
    id, slot: Object.freeze({ factKey, scopeKey: CLAIM_SCOPE_KEY, memberScope }), prompt: t(prompt), why: t(why), input: Object.freeze(input),
    followups: Object.freeze(extra.followups ?? {}), perMember: false, sensitivity: 'money', phase: 'strip',
    requiredInputOf: Object.freeze([]), coverageRelevant: false,
    valueOfInformation: Object.freeze({ unlocksTiles: Object.freeze([]), weight: extra.weight ?? 0.5 }),
    legalReview: 'pending',
    bucket: extra.bucket, groupFact: extra.groupFact, kinds: Object.freeze([...extra.kinds]),
  });
};
const yesNo = (id, factKey, prompt, why, extra) => q(id, factKey, 'policy', prompt, why, { kind: 'yes_no_unsure', options: YES_NO }, extra);
const choice = (id, factKey, memberScope, prompt, why, options, extra) => q(id, factKey, memberScope, prompt, why, { kind: 'single_choice', options: [...options, NS] }, extra);

export const CLAIM_CATALOGUE_V1 = assertCatalogue(Object.freeze([
  // G1 to G4: group-cover terms, asked only when no reading of the term exists. The band follows the restrictive answer.
  yesNo('claim.group.ped_day_one', 'claim_ped_day_one', 'Does this cover pay for illnesses you already had from day one?',
    'A waiting period for existing illnesses changes which claims are paid.',
    { bucket: 'policyConstraints', groupFact: 'waiting_period', kinds: GROUP_ONLY, followups: { no: ['claim.group.ped_wait_band'] }, weight: 0.8 }),
  choice('claim.group.ped_wait_band', 'claim_ped_wait_band', 'policy', 'How long is the wait for illnesses you already had?',
    'We use it to tell you whether a claim for an existing illness is paid now.',
    [opt('months_12', '12 months'), opt('months_24', '24 months'), opt('months_36', '36 months'), opt('months_48', '48 months')],
    { bucket: 'policyConstraints', groupFact: 'waiting_period', kinds: GROUP_ONLY, weight: 0.7 }),
  yesNo('claim.group.maternity_day_one', 'claim_maternity_day_one', 'Does this cover pay for maternity from day one?',
    'A maternity waiting period changes whether a delivery claim is paid.',
    { bucket: 'policyConstraints', groupFact: 'waiting_period', kinds: GROUP_ONLY, followups: { no: ['claim.group.maternity_wait_band'] }, weight: 0.6 }),
  choice('claim.group.maternity_wait_band', 'claim_maternity_wait_band', 'policy', 'How long is the wait for maternity?',
    'We use it to tell you whether a maternity claim is paid now.',
    [opt('months_9', '9 months'), opt('months_24', '24 months'), opt('months_36', '36 months'), opt('not_covered', 'Maternity is not covered')],
    { bucket: 'policyConstraints', groupFact: 'waiting_period', kinds: GROUP_ONLY, weight: 0.5 }),
  yesNo('claim.group.room_limit', 'claim_room_limit_applies', 'Does this cover limit how much room rent it pays?',
    'A room limit can cut the whole bill, not only the room charge.',
    { bucket: 'policyConstraints', groupFact: 'room_rent_limit', kinds: GROUP_ONLY, followups: { yes: ['claim.group.room_cap_band'] }, weight: 0.7 }),
  choice('claim.group.room_cap_band', 'claim_room_cap_band', 'policy', 'What is the room rent limit?',
    'We use it to estimate how much of a bill is paid.',
    [opt('inr_3000', 'Rs 3,000 a day'), opt('inr_5000', 'Rs 5,000 a day'), opt('inr_10000', 'Rs 10,000 a day'), opt('pct_1_si', '1% of the sum insured a day'), opt('pct_2_si', '2% of the sum insured a day')],
    { bucket: 'policyConstraints', groupFact: 'room_rent_limit', kinds: GROUP_ONLY, weight: 0.6 }),
  yesNo('claim.group.copay', 'claim_copay_applies', 'Do you pay a share of every claim on this cover?',
    'A co-payment is deducted from every claim.',
    { bucket: 'policyConstraints', groupFact: 'copay', kinds: GROUP_ONLY, followups: { yes: ['claim.group.copay_band'] }, weight: 0.7 }),
  choice('claim.group.copay_band', 'claim_copay_band', 'policy', 'What share of every claim do you pay?',
    'We use it to estimate how much you would pay.',
    [opt('pct_10', '10%'), opt('pct_20', '20%'), opt('pct_30', '30%'), opt('pct_50', '50%')],
    { bucket: 'policyConstraints', groupFact: 'copay', kinds: GROUP_ONLY, weight: 0.6 }),
  // G5: how much of the sum insured is left. Asked for every cover kind.
  yesNo('claim.used_this_year', 'claim_used_this_year', 'Have you made a claim on this cover this policy year?',
    'An earlier claim leaves less sum insured for this one.',
    { bucket: 'policyProtection', groupFact: 'sum_insured', kinds: ALL_KINDS, followups: { yes: ['claim.si_left_band'] }, weight: 0.8 }),
  choice('claim.si_left_band', 'claim_si_left_band', 'policy', 'How much of the sum insured is left this year?',
    'We use the lower end of your answer, so we never promise more than is left.',
    [opt('most', 'Most of it'), opt('half', 'About half'), opt('little', 'Only a little'), opt('none', 'None')],
    { bucket: 'policyProtection', groupFact: 'sum_insured', kinds: ALL_KINDS, weight: 0.7 }),
  // G7 and the household answers: one row per household, not per cover.
  choice('claim.group.exit', 'claim_group_exit', 'household', 'Are you likely to leave your employer soon?',
    'Employer cover usually ends when the job ends.',
    [opt('months_3', 'Within 3 months'), opt('months_12', 'Within 12 months'), opt('no_plan', 'No plan to leave')],
    { bucket: 'userRelevance', groupFact: 'employee_enrolment', kinds: GROUP_ONLY, weight: 0.5 }),
  choice('claim.cash_comfort', 'claim_cash_comfort', 'household', 'How much could you pay up front for a hospital stay and claim back later?',
    'It decides whether we point you to a cashless hospital or a claim later.',
    [opt('inr_0', 'Nothing up front'), opt('inr_50000', 'Up to Rs 50,000'), opt('inr_100000', 'Up to Rs 1,00,000'), opt('inr_200000', 'Up to Rs 2,00,000'), opt('inr_500000', 'Rs 5,00,000 or more')],
    { bucket: 'userRelevance', groupFact: 'employee_enrolment', kinds: ALL_KINDS, weight: 0.6 }),
  choice('claim.priority', 'claim_priority', 'household', 'In a claim, what matters most to you?',
    'It decides which route we show first.',
    [opt('money', 'Paying the least'), opt('hassle', 'Least running around'), opt('future', 'Keeping my cover and bonus safe')],
    { bucket: 'userRelevance', groupFact: 'employee_enrolment', kinds: ALL_KINDS, weight: 0.5 }),
  // Retail and top-up only.
  choice('claim.cb_amount', 'claim_cb_amount_band', 'policy', 'How much bonus has this cover built up?',
    'Bonus adds to the sum insured, and some covers lose it after a claim.',
    [opt('inr_0', 'None'), opt('inr_100000', 'About Rs 1,00,000'), opt('inr_250000', 'About Rs 2,50,000'), opt('inr_500000', 'About Rs 5,00,000'), opt('inr_1000000', 'Rs 10,00,000 or more')],
    { bucket: 'policyProtection', groupFact: 'sum_insured', kinds: ['retail', 'top_up'], weight: 0.4 }),
  choice('claim.top_up_deductible', 'claim_top_up_deductible', 'policy', 'What is the deductible on this top-up cover?',
    'A top-up pays only after the deductible is used up.',
    [opt('inr_300000', 'Rs 3,00,000'), opt('inr_500000', 'Rs 5,00,000'), opt('inr_1000000', 'Rs 10,00,000'), opt('inr_2000000', 'Rs 20,00,000')],
    { bucket: 'policyConstraints', groupFact: 'deductible', kinds: ['top_up'], weight: 0.6 }),
]));

const holdingQuestion = (id, prompt, why, options, kinds) => Object.freeze({
  id, prompt: t(prompt), why: t(why), input: Object.freeze({ kind: 'single_choice', options: Object.freeze([...options, NS]) }),
  kinds: Object.freeze([...kinds]), sensitivity: 'money', phase: 'strip', perMember: false, followups: Object.freeze({}), legalReview: 'pending',
});

// FOR LEGAL REVIEW: both questions. The answer is written to the holding (kind, claim_primary), under the same profile_intake grant as a memory tap.
export const CLAIM_HOLDING_QUESTIONS = Object.freeze([
  holdingQuestion('claim.cover_kind', 'What kind of cover is this?', 'The route for a claim depends on the kind of cover.',
    [opt('retail_health', 'A health policy I bought'), opt('group_health', 'Cover from my employer'), opt('top_up', 'A top-up cover'), opt('govt_scheme', 'A government scheme')], ALL_KINDS),
  holdingQuestion('claim.govt_primary', 'Do you claim on this scheme first?', 'A government scheme that you claim on first changes the order of steps.',
    [opt('yes', 'Yes'), opt('no', 'No')], ['govt']),
]);

/**
 * Turns a tap on a holding question into the value to store (no DB write). Value: the kind id for claim.cover_kind, a boolean for
 * claim.govt_primary, or null for "not sure" (nothing is stored). Each refusal is a 400 QUESTION_ANSWER_INVALID.
 */
export function recordHoldingAnswer({ questionId, memberId = null, optionIds, catalogueVersion }) {
  const bad = message => Object.assign(new Error(message), { code: 'QUESTION_ANSWER_INVALID', statusCode: 400 });
  if (catalogueVersion !== CLAIM_CATALOGUE_VERSION) throw bad('Catalogue version does not match.');
  const item = CLAIM_HOLDING_QUESTIONS.find(entry => entry.id === questionId);
  if (!item) throw bad('Unknown question.');
  if (memberId !== null && memberId !== undefined) throw bad('This question is not per member.');
  if (!Array.isArray(optionIds) || optionIds.length !== 1) throw bad('Pick one option.');
  const [picked] = optionIds;
  if (!item.input.options.some(option => option.id === picked)) throw bad('Option is not valid for this question.');
  if (picked === NOT_SURE) return Object.freeze({ questionId, value: null });
  return Object.freeze({ questionId, value: questionId === 'claim.govt_primary' ? picked === 'yes' : picked });
}
