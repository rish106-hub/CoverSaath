// Policy term catalogue v1 for the typed policy record (TPR). One closed list of 70 term keys that every insurer product is read
// onto, so code can answer from a typed record instead of free wording. This contract holds only the frozen vocabulary, the map
// from registry fact keys to term families, and pure validators (no I/O, they never throw). It imports contracts only.
//
//   TERM_KEYS               70 term keys in six groups: cover, exclusion, wait, limit, share, admin
//   TERM_FAMILIES           term keys that one stored fact slot may fill (each key sits in exactly one family)
//   FACT_KEY_TO_TERM_FAMILY every key of policy-facts.js POLICY_FACT_KEY_NAMES (95) mapped to one family, never by scope
//   termKeyFor              fact key + scope key -> { family, termKey }
//   validateTermRead        one machine read of one term: status, value, conditions, provenance
//
// Two invariants: a machine read can never carry trust `reviewed` (only deterministic code or a human review writes that), and the
// IRDAI codes Excl01 to Excl03 are waiting periods, so they never become an exclusion term.
// The catalogue is APPEND-ONLY within a version: never rename or remove a key; a breaking change bumps TERM_CATALOGUE_VERSION.
// Excl10 to Excl14 are real keys whose names are still pending; no insurance meaning is written for them here.
//
// FOR LEGAL REVIEW: term names and meanings are working labels, not final wording.

import { CLAIM_INPUT_FACT_KEYS } from './policy-facts.js';
import { MEMBER_RELATIONSHIPS } from './member-relationships.js';

export const TERM_CATALOGUE_VERSION = 'policy-terms/v1';

const deepFreeze = node => {
  if (node !== null && typeof node === 'object' && !Object.isFrozen(node)) {
    Object.freeze(node);
    for (const child of Object.values(node)) deepFreeze(child);
  }
  return node;
};

// ---- term keys -------------------------------------------------------------------------------------------------------------

export const WAIT_CONDITIONS = deepFreeze(['cataract', 'hernia', 'joint_replacement', 'hysterectomy', 'piles', 'tonsil']);
export const SUBLIMIT_CATEGORIES = deepFreeze(['cardiac', 'joint_replacement', 'orthopaedic', 'cancer', 'renal', 'ophthalmic', 'digestive', 'neurology']);
export const EXCL_OTHER_SLUGS = deepFreeze(['war', 'nuclear', 'self_inflicted', 'dental', 'congenital', 'consumables']);

// Groups are explicit lists, never derived from the key prefix.
export const TERM_GROUPS = deepFreeze({
  cover: [
    'cover.inpatient', // in-patient hospitalisation (room, nursing, surgery) as a category
    'cover.daycare', // day-care procedures under 24 hours
    'cover.maternity', // childbirth and pregnancy expenses as a benefit (its wait lives on wait.maternity)
    'cover.newborn', // newborn baby cover from birth
    'cover.ayush', // Ayurveda, Yoga, Unani, Siddha, Homeopathy in-patient treatment
    'cover.opd', // outpatient consultations, diagnostics, pharmacy
    'cover.organ_donor', // the organ donor's harvesting expenses
    'cover.ambulance', // road ambulance
    'cover.domiciliary', // treatment at home when admission is not possible
    'cover.modern_treatment', // the modern treatments list (robotic surgery, immunotherapy and others)
    'cover.mental_illness', // in-patient mental illness treatment
    'cover.pre_hosp', // expenses in the N days before admission
    'cover.post_hosp', // expenses in the N days after discharge
    'cover.health_checkup', // preventive health check-up
    'cover.restoration', // sum insured refilled after it is used up
    'cover.bonus', // no-claim, cumulative or loyalty bonus added to the sum insured
  ],
  exclusion: [
    'excl.04', // investigation and evaluation
    'excl.05', // rest cure, rehabilitation, respite
    'excl.06', // obesity and weight control
    'excl.07', // change-of-gender treatment
    'excl.08', // cosmetic or plastic surgery
    'excl.09', // hazardous or adventure sports
    'excl.10', // IRDAI standard exclusion code Excl10; name pending owner or legal review
    'excl.11', // IRDAI standard exclusion code Excl11; name pending owner or legal review
    'excl.12', // IRDAI standard exclusion code Excl12; name pending owner or legal review
    'excl.13', // IRDAI standard exclusion code Excl13; name pending owner or legal review
    'excl.14', // IRDAI standard exclusion code Excl14; name pending owner or legal review
    'excl.15', // refractive error
    'excl.16', // unproven treatment
    'excl.17', // sterility and infertility
    'excl.18', // maternity expenses
    'excl.other.war', // war and warlike acts
    'excl.other.nuclear', // nuclear or radiation
    'excl.other.self_inflicted', // intentional self-injury
    'excl.other.dental', // dental treatment
    'excl.other.congenital', // congenital anomalies
    'excl.other.consumables', // non-medical items
  ],
  wait: [
    'wait.ped', // pre-existing disease wait (Excl01)
    'wait.specific', // the specified-disease wait printed for the whole list (Excl02)
    'wait.initial', // first-30-days wait (Excl03)
    'wait.maternity', // maternity wait
    'wait.specific.cataract', // each: that condition's own wait on the Excl02 list
    'wait.specific.hernia',
    'wait.specific.joint_replacement', // knee and hip
    'wait.specific.hysterectomy',
    'wait.specific.piles',
    'wait.specific.tonsil',
  ],
  limit: [
    'limit.room_rent', // room rent cap or category per day
    'limit.icu', // ICU cap per day
    'sublimit.cardiac', // each: a cap on that treatment category
    'sublimit.joint_replacement',
    'sublimit.orthopaedic',
    'sublimit.cancer',
    'sublimit.renal',
    'sublimit.ophthalmic',
    'sublimit.digestive',
    'sublimit.neurology',
  ],
  share: [
    'share.copay', // unconditional co-payment
    'share.copay_age', // co-payment triggered by age
    'share.copay_zone', // co-payment for treatment outside your zone
    'share.deductible', // deductible
    'share.voluntary_copay', // co-payment chosen for a lower premium
  ],
  admin: [
    'admin.free_look', // days to return a new policy
    'admin.grace', // days to pay a renewal late without a break
    'admin.claim_intimation', // window to tell the insurer
    'admin.cashless', // cashless and network rules
    'admin.reimbursement_window', // days to file reimbursement papers
    'admin.portability', // moving the policy to another insurer
    'admin.moratorium', // the 60-month no-contest rule (not a wait)
    'admin.nominee', // naming a nominee
  ],
});

export const TERM_KEYS = deepFreeze([
  ...TERM_GROUPS.cover,
  ...TERM_GROUPS.exclusion,
  ...TERM_GROUPS.wait,
  ...TERM_GROUPS.limit,
  ...TERM_GROUPS.share,
  ...TERM_GROUPS.admin,
]);

// ---- vocabularies ----------------------------------------------------------------------------------------------------------

export const TERM_STATUS = deepFreeze(['covered', 'covered_with_limit', 'covered_after_wait', 'optional_addon', 'not_covered', 'not_stated', 'unclear']);
export const TERM_TRUST = deepFreeze(['reviewed', 'extracted_unverified', 'conflicting', 'unknown']);
// A machine read is never `reviewed`.
export const MACHINE_TRUST = deepFreeze(['extracted_unverified', 'conflicting', 'unknown']);
export const TERM_READERS = deepFreeze(['rule', 'model_a', 'model_b']);
// W3e: an exclusion clause the insurer prints word for word in the IRDAI 2019 standard text is stored by code (reader irdai_match)
// with its own trust, distinct from a human 'reviewed' row and from model reads. Only Excl04 to Excl18 (exclusion keys; Excl01 to
// Excl03 are waits, Excl02 an open list). Not part of TERM_TRUST or TERM_READERS, so agreement and the machine-read rules are unchanged.
// FOR LEGAL REVIEW.
export const REGULATOR_TRUST = 'regulator_standard';
export const REGULATOR_READER = 'irdai_match';
export const REGULATOR_TERM_KEYS = deepFreeze(['excl.04', 'excl.05', 'excl.06', 'excl.07', 'excl.08', 'excl.09', 'excl.10', 'excl.11', 'excl.12',
  'excl.13', 'excl.14', 'excl.15', 'excl.16', 'excl.17', 'excl.18']);
// Cover terms that can pay for what a standard exclusion names (home care, mental illness, AYUSH, eye care, modern treatment, maternity).
// A regulator-standard "excluded" is never trusted while a read of one of these says the policy pays: the policy then both excludes and
// covers the item, which only a person can settle. Checked at write time (matcher) and at read time (buildTerm). FOR LEGAL REVIEW.
export const REGULATOR_RELATED_KEYS = deepFreeze({
  'excl.05': ['cover.domiciliary'], 'excl.12': ['cover.mental_illness'], 'excl.13': ['cover.ayush'], 'excl.15': ['sublimit.ophthalmic'],
  'excl.16': ['cover.modern_treatment'], 'excl.18': ['cover.maternity', 'cover.newborn', 'wait.maternity'],
});
export const GUARD_FLAGS = deepFreeze(['waiver_line', 'buyback_line', 'variant_qualifier', 'exception_list', 'negation_near', 'narrowing_line']);

// What each status means per group, so two readers do not split one line. `value`: none = kind none; any_value = any kind but none;
// days_or_months = kind days or months. `requires` = guard flag the read must carry.
const status = (meaning, value = 'none', requires = null) => ({ meaning, value, requires });
const NOT_STATED = status('the policy does not print this term');
const UNCLEAR = status('the wording is printed but cannot be read to one status');
export const TERM_STATUS_BY_GROUP = deepFreeze({
  cover: {
    covered: status('paid, no cap printed'),
    covered_with_limit: status('paid up to value', 'any_value'),
    optional_addon: status('only with an add-on'),
    not_covered: status('not paid'),
    not_stated: NOT_STATED,
    unclear: UNCLEAR,
  },
  exclusion: {
    not_covered: status('the exclusion applies'),
    covered: status('printed waiver lifts it', 'none', 'waiver_line'),
    optional_addon: status('an add-on buys it back', 'none', 'buyback_line'),
    not_stated: NOT_STATED,
    unclear: UNCLEAR,
  },
  wait: {
    covered_after_wait: status('the wait, n >= 0 (n 0 = no wait or waived; a printed waiver adds waiver_line)', 'days_or_months'),
    not_stated: NOT_STATED,
    unclear: UNCLEAR,
  },
  limit: {
    covered_with_limit: status('cap in value', 'any_value'),
    covered: status('printed "no cap"'),
    not_stated: NOT_STATED,
    unclear: UNCLEAR,
  },
  share: {
    covered_with_limit: status('you pay the value', 'any_value'),
    covered: status('printed "no co-pay or deductible"'),
    not_stated: NOT_STATED,
    unclear: UNCLEAR,
  },
  admin: {
    covered_with_limit: status('rule with a value (15 days)', 'any_value'),
    covered: status('available, no value'),
    not_covered: status('not available'),
    not_stated: NOT_STATED,
    unclear: UNCLEAR,
  },
});

export const TERM_VALUE = deepFreeze({
  kinds: ['amount', 'percent_of_si', 'percent_of_claim', 'days', 'months', 'count', 'enum', 'none'],
  unitByKind: { amount: 'paise', percent_of_si: 'basis_points', percent_of_claim: 'basis_points', days: 'days', months: 'months', count: 'count', enum: 'enum', none: 'none' },
  per: ['claim', 'year', 'day', 'policy'],
});
// No enum value ids exist in v1; room-category questions stay on the old path.
export const TERM_ENUM_VALUES = deepFreeze([]);

export const TERM_CONDITION_KEYS = deepFreeze(['plan_variant', 'si_band', 'age_band', 'zone', 'member_type', 'addon_required']);
export const TERM_PROVENANCE = deepFreeze({
  keys: ['fss_version_id', 'document_sha256', 'page_number', 'page_sha256', 'quote', 'char_start', 'char_end'],
  quoteMin: 12,
  quoteMax: 200,
});

// IRDAI standard exclusion codes as printed (two digits). Excl01 to Excl03 are waits, so they map to wait keys.
export const EXCL_CODE_TO_TERM_KEY = deepFreeze({
  '01': 'wait.ped',
  '02': 'wait.specific',
  '03': 'wait.initial',
  '04': 'excl.04', '05': 'excl.05', '06': 'excl.06', '07': 'excl.07', '08': 'excl.08', '09': 'excl.09',
  '10': 'excl.10', '11': 'excl.11', '12': 'excl.12', '13': 'excl.13', '14': 'excl.14', '15': 'excl.15',
  '16': 'excl.16', '17': 'excl.17', '18': 'excl.18',
});

// ---- families --------------------------------------------------------------------------------------------------------------

// One family per unscoped term key (id = key), plus three scoped families.
const SCOPED_FAMILY_KEYS = {
  excl: TERM_GROUPS.exclusion,
  'wait.specific': TERM_GROUPS.wait.filter(key => key === 'wait.specific' || key.startsWith('wait.specific.')),
  sublimit: TERM_GROUPS.limit.filter(key => key.startsWith('sublimit.')),
};
const SCOPED_MEMBERS = new Set(Object.values(SCOPED_FAMILY_KEYS).flat());
export const TERM_FAMILIES = deepFreeze({
  ...Object.fromEntries(TERM_KEYS.filter(key => !SCOPED_MEMBERS.has(key)).map(key => [key, [key]])),
  ...SCOPED_FAMILY_KEYS,
});
// Fact keys that carry no product term: the holding's own state, household declarations, one wording with no key in v1.
export const NON_TERM_FAMILIES = deepFreeze(['holding', 'declaration', 'unkeyed_term']);

// ---- registry fact key -> family (all 95 keys, one family each, never by scope) --------------------------------------------

const family = (name, factKeys) => factKeys.map(factKey => [factKey, name]);
export const FACT_KEY_TO_TERM_FAMILY = deepFreeze(Object.fromEntries([
  ...family('cover.daycare', ['day_care_covered']),
  ...family('cover.maternity', ['maternity_covered']),
  ...family('cover.ayush', ['clause_ayush']),
  ...family('cover.ambulance', ['ambulance_limit']),
  ...family('cover.mental_illness', ['mental_health_covered']),
  ...family('cover.pre_hosp', ['pre_hospitalisation_days']),
  ...family('cover.post_hosp', ['post_hospitalisation_days']),
  ...family('cover.restoration', ['clause_restoration', 'restoration_available']),
  ...family('cover.bonus', ['ncb_tier', 'ncb_max', 'loyalty_bonus', 'ncb_on_claim', 'ncb_reduction_percent']),
  ...family('excl', ['clause_exclusion']),
  ...family('wait.ped', ['waiting_ped']),
  ...family('wait.initial', ['waiting_initial']),
  ...family('wait.maternity', ['waiting_maternity']),
  ...family('wait.specific', ['waiting_specific']),
  ...family('limit.room_rent', ['room_rent_limit', 'room_rent_text', 'room_category', 'room_rent_proportional']),
  ...family('limit.icu', ['icu_limit', 'icu_limit_text']),
  ...family('sublimit', ['sub_limit']),
  ...family('share.copay', ['copay_percent']),
  ...family('share.copay_zone', ['copay_zone_percent']),
  ...family('share.deductible', ['deductible']),
  ...family('admin.free_look', ['free_look_period']),
  ...family('admin.grace', ['grace_period']),
  ...family('admin.claim_intimation', ['claim_intimation_window']),
  ...family('admin.reimbursement_window', ['claim_submission_deadline']),
  ...family('admin.cashless', ['network_type', 'cashless_non_network', 'pre_authorisation_required']),
  ...family('admin.portability', ['portability_allowed']),
  // ncb_current, zone and tpa_name are the holding's own state or a condition input, so they sit here: otherwise the
  // "own schedule differs -> conflicting" rule would fire on every bonus row.
  ...family('holding', [
    'sum_insured', 'premium_total', 'premium_base', 'premium_gst', 'policy_period', 'issue_date', 'start_date', 'end_date', 'renewal_date',
    'continuous_coverage_since', 'ncb_current', 'payment_mode_last', 'payment_frequency', 'payment_date_last', 'payment_count', 'payment_total',
    'seller_type', 'seller_name', 'seller_code', 'seller_irdai_registration', 'member_count', 'member_age', 'member_covered', 'tpa_name', 'zone',
    'plan_variant', 'addons_opted', 'addons_section_read', 'si_basis',
  ]),
  // The claim answers stay out of fact lists and chat, so they can never be compared with or override a product term.
  ...family('declaration', [
    'declared_ped', 'declared_prior_claims', 'declared_other_cover', 'declared_dependents_count', 'member_relationship', 'prior_cover_years',
    'declared_employer_cover', 'home_city', 'preference_cashless', 'preference_language', 'purchase_channel', 'listed_condition_disputed',
    ...CLAIM_INPUT_FACT_KEYS,
  ]),
  // No renewal term key in v1 (renewal, migration and cancellation wait for v2).
  ...family('unkeyed_term', ['lifelong_renewable']),
]));

// Words in the treatment-category question lists, slugged, copied as a literal from the claim route inputs (a drift test pins the
// category ids). Only the 8 categories that have a sublimit term appear here.
export const SUBLIMIT_WORD_TO_CATEGORY = deepFreeze({
  heart_attack: 'cardiac', heart: 'cardiac', cardiac: 'cardiac', bypass: 'cardiac', angioplasty: 'cardiac', stent: 'cardiac',
  knee_replacement: 'joint_replacement', hip_replacement: 'joint_replacement', joint_replacement: 'joint_replacement',
  fracture: 'orthopaedic', ligament: 'orthopaedic',
  cancer: 'cancer', chemotherapy: 'cancer', chemo: 'cancer',
  dialysis: 'renal',
  cataract: 'ophthalmic',
  gallbladder: 'digestive', hernia: 'digestive', appendix: 'digestive',
  stroke: 'neurology',
});

// ---- error codes -----------------------------------------------------------------------------------------------------------

export const TERM_ERROR_CODES = deepFreeze([
  'UNKNOWN_TERM_KEY', 'BAD_STATUS', 'STATUS_GROUP_MISMATCH', 'STATUS_VALUE_MISMATCH', 'STATUS_FLAG_MISSING', 'BAD_TRUST', 'MACHINE_TRUST_REVIEWED',
  'BAD_READER', 'BAD_AGREE_COUNT', 'BAD_GUARD_FLAG', 'DUPLICATE_GUARD_FLAG', 'BAD_VALUE', 'BAD_VALUE_KIND', 'BAD_VALUE_N', 'BAD_VALUE_UNIT',
  'BAD_VALUE_PER', 'BAD_CONDITION_KEY', 'BAD_CONDITION_VALUE', 'BAD_PROVENANCE', 'BAD_QUOTE', 'BAD_PAGE', 'BAD_SHA', 'BAD_FSS_VERSION',
  'BAD_SPAN', 'EXTRA_FIELD', 'MISSING_FIELD',
]);

// ---- lookups ---------------------------------------------------------------------------------------------------------------

const TERM_KEY_SET = new Set(TERM_KEYS);
const TERM_KEY_TO_GROUP = new Map(Object.entries(TERM_GROUPS).flatMap(([group, keys]) => keys.map(key => [key, group])));
const TERM_KEY_TO_FAMILY = new Map(Object.entries(TERM_FAMILIES).flatMap(([name, keys]) => keys.map(key => [key, name])));
const EXCL_SCOPE = /^excl(0[4-9]|1[0-8])$/;

const isKnownTermKey = key => typeof key === 'string' && TERM_KEY_SET.has(key);
// Every exported function is wrapped so hostile input (throwing getters, proxies) can never throw out of the contract.
const neverThrow = (inner, onError) => (...args) => {
  try { return inner(...args); } catch { return typeof onError === 'function' ? onError() : onError; }
};
export const isTermKey = neverThrow(isKnownTermKey, false);
export const termFamilyOf = neverThrow(termKey => (isKnownTermKey(termKey) ? TERM_KEY_TO_FAMILY.get(termKey) : null), null);

// Fact key + scope key -> { family, termKey }. `family` always equals FACT_KEY_TO_TERM_FAMILY[factKey]; `termKey` is a key of that
// family or null. Excl01 to Excl03 never resolve to an exclusion key: waits come only from the waiting_* fact keys.
function resolveTermKey(factKey, scopeKey) {
  if (typeof factKey !== 'string' || !Object.hasOwn(FACT_KEY_TO_TERM_FAMILY, factKey)) return null;
  const familyName = FACT_KEY_TO_TERM_FAMILY[factKey];
  const result = termKey => ({ family: familyName, termKey });
  // A scope that is neither undefined nor a string cannot name a term.
  if (scopeKey !== undefined && typeof scopeKey !== 'string') return result(null);
  const scope = scopeKey ?? '';
  if (NON_TERM_FAMILIES.includes(familyName)) return result(null);
  if (factKey === 'waiting_specific') {
    if (scope === '' || scope === 'specific_diseases') return result('wait.specific');
    if (WAIT_CONDITIONS.includes(scope)) return result(`wait.specific.${scope}`);
    if (scope === 'knee_replacement' || scope === 'hip_replacement') return result('wait.specific.joint_replacement');
    return result(null);
  }
  if (factKey === 'sub_limit') {
    if (SUBLIMIT_CATEGORIES.includes(scope)) return result(`sublimit.${scope}`);
    if (Object.hasOwn(SUBLIMIT_WORD_TO_CATEGORY, scope)) return result(`sublimit.${SUBLIMIT_WORD_TO_CATEGORY[scope]}`);
    return result(null);
  }
  if (factKey === 'clause_exclusion') {
    if (EXCL_SCOPE.test(scope)) return result(`excl.${scope.slice(4)}`);
    if (EXCL_OTHER_SLUGS.includes(scope)) return result(`excl.other.${scope}`);
    return result(null);
  }
  return result(TERM_FAMILIES[familyName]?.length === 1 ? TERM_FAMILIES[familyName][0] : null);
}

export const termKeyFor = neverThrow(resolveTermKey, null);

// ---- validators (pure, never throw) ----------------------------------------------------------------------------------------

const isPlainObject = value => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};
// -0 is rejected everywhere: it prints as 0 but is a different value to compare and store.
const isInt = value => Number.isInteger(value) && !Object.is(value, -0);
const inRange = (value, min, max) => isInt(value) && value >= min && value <= max;
const SHA256 = /^[0-9a-f]{64}$/;

// Errors are deduplicated and returned in TERM_ERROR_CODES order.
const outcome = codes => {
  if (codes.size === 0) return { ok: true };
  return { ok: false, errors: TERM_ERROR_CODES.filter(code => codes.has(code)) };
};

// Exact key set: any key outside `allowed` is EXTRA_FIELD, any allowed key missing is MISSING_FIELD.
const checkExactKeys = (object, allowed, codes) => {
  const own = Object.keys(object);
  if (own.some(key => !allowed.includes(key))) codes.add('EXTRA_FIELD');
  if (allowed.some(key => !own.includes(key))) codes.add('MISSING_FIELD');
};

const VALUE_N_LIMITS = { percent_of_si: [0, 10000], percent_of_claim: [0, 10000], days: [0, 3650], months: [0, 120], count: [0, 1000] };

function checkTermValue(value) {
  const codes = new Set();
  if (!isPlainObject(value)) return outcome(codes.add('BAD_VALUE'));
  checkExactKeys(value, ['kind', 'n', 'unit', 'per'], codes);
  const { kind, n, unit, per } = value;
  // enum has no value ids in v1, so it is rejected like an unknown kind; n, unit and per are not judged against a bad kind.
  if (!TERM_VALUE.kinds.includes(kind) || kind === 'enum') {
    codes.add('BAD_VALUE_KIND');
  } else {
    if (kind === 'none') {
      if (n !== null) codes.add('BAD_VALUE_N');
      if (per !== null) codes.add('BAD_VALUE_PER');
    } else {
      const limits = VALUE_N_LIMITS[kind];
      const nOk = kind === 'amount' ? Number.isSafeInteger(n) && !Object.is(n, -0) && n >= 0 : inRange(n, limits[0], limits[1]);
      if (!nOk) codes.add('BAD_VALUE_N');
      if (per !== null && !TERM_VALUE.per.includes(per)) codes.add('BAD_VALUE_PER');
    }
    if (unit !== TERM_VALUE.unitByKind[kind]) codes.add('BAD_VALUE_UNIT');
  }
  return outcome(codes);
}

// A band holds two bounds, each an integer in range or null; not both null; min <= max.
const validBand = (band, minKey, maxKey, ceiling) => {
  if (!isPlainObject(band)) return false;
  const own = Object.keys(band);
  if (own.length !== 2 || !own.includes(minKey) || !own.includes(maxKey)) return false;
  const [min, max] = [band[minKey], band[maxKey]];
  const boundOk = bound => bound === null || inRange(bound, 0, ceiling);
  if (!boundOk(min) || !boundOk(max) || (min === null && max === null)) return false;
  return min === null || max === null || min <= max;
};
const CONTROL_CHARS = /[\p{Cc}\p{Cf}]/u;
const CONDITION_CHECKS = {
  plan_variant: value => typeof value === 'string' && value === value.trim() && value.length >= 1 && value.length <= 60 && !CONTROL_CHARS.test(value),
  si_band: value => validBand(value, 'min_paise', 'max_paise', Number.MAX_SAFE_INTEGER),
  age_band: value => validBand(value, 'min_years', 'max_years', 120),
  zone: value => typeof value === 'string' && value.length >= 1 && value.length <= 20 && /^[A-Za-z0-9 -]+$/.test(value),
  member_type: value => MEMBER_RELATIONSHIPS.includes(value),
  addon_required: value => typeof value === 'string' && /^[a-z0-9_]{1,60}$/.test(value),
};

function checkTermConditions(conditions) {
  const codes = new Set();
  if (!isPlainObject(conditions)) return outcome(codes.add('BAD_CONDITION_VALUE'));
  for (const [name, value] of Object.entries(conditions)) {
    if (!TERM_CONDITION_KEYS.includes(name)) codes.add('BAD_CONDITION_KEY');
    else if (!CONDITION_CHECKS[name](value)) codes.add('BAD_CONDITION_VALUE');
  }
  return outcome(codes);
}

// Lengths and offsets are counted in Unicode code points, the way PostgreSQL length() counts: char_start and char_end are code point offsets into the page text.
function checkProvenance(provenance) {
  const codes = new Set();
  if (!isPlainObject(provenance)) return outcome(codes.add('BAD_PROVENANCE'));
  checkExactKeys(provenance, TERM_PROVENANCE.keys, codes);
  const { fss_version_id: fssVersionId, document_sha256: documentSha, page_number: pageNumber, page_sha256: pageSha, quote, char_start: charStart, char_end: charEnd } = provenance;
  if (typeof fssVersionId !== 'string' || fssVersionId.length < 1 || fssVersionId.length > 100) codes.add('BAD_FSS_VERSION');
  if (typeof documentSha !== 'string' || !SHA256.test(documentSha)) codes.add('BAD_SHA');
  if (typeof pageSha !== 'string' || !SHA256.test(pageSha)) codes.add('BAD_SHA');
  if (!isInt(pageNumber) || pageNumber <= 0) codes.add('BAD_PAGE');
  const quoteLength = typeof quote === 'string' ? [...quote].length : -1;
  const quoteOk = quoteLength >= TERM_PROVENANCE.quoteMin && quoteLength <= TERM_PROVENANCE.quoteMax;
  if (!quoteOk) codes.add('BAD_QUOTE');
  // The span is judged against the quote only when the quote itself is valid, so one fault reports one code.
  if (!isInt(charStart) || charStart < 0 || !isInt(charEnd)) codes.add('BAD_SPAN');
  else if (quoteOk && charEnd - charStart !== quoteLength) codes.add('BAD_SPAN');
  return outcome(codes);
}

const READ_KEYS = ['term_key', 'status', 'trust', 'reader', 'agree_count', 'guard_flags', 'value', 'conditions', 'provenance'];

function checkTermRead(row) {
  const codes = new Set();
  if (!isPlainObject(row)) return outcome(codes.add('MISSING_FIELD'));
  checkExactKeys(row, READ_KEYS, codes);
  const absorb = result => { if (!result.ok) result.errors.forEach(code => codes.add(code)); };
  const present = key => Object.hasOwn(row, key);

  if (present('trust')) {
    if (row.trust === 'reviewed') codes.add('MACHINE_TRUST_REVIEWED');
    else if (!MACHINE_TRUST.includes(row.trust)) codes.add('BAD_TRUST');
  }
  if (present('reader') && !TERM_READERS.includes(row.reader)) codes.add('BAD_READER');
  if (present('agree_count') && !inRange(row.agree_count, 1, 3)) codes.add('BAD_AGREE_COUNT');

  let flags = null;
  if (present('guard_flags')) {
    if (!Array.isArray(row.guard_flags)) codes.add('BAD_GUARD_FLAG');
    else {
      flags = row.guard_flags;
      if (flags.some(flag => !GUARD_FLAGS.includes(flag))) codes.add('BAD_GUARD_FLAG');
      if (new Set(flags).size !== flags.length) codes.add('DUPLICATE_GUARD_FLAG');
    }
  }

  let valueResult = null;
  if (present('value')) { valueResult = checkTermValue(row.value); absorb(valueResult); }
  if (present('conditions')) absorb(checkTermConditions(row.conditions));
  if (present('provenance')) absorb(checkProvenance(row.provenance));

  if (present('term_key') && !isKnownTermKey(row.term_key)) codes.add('UNKNOWN_TERM_KEY');
  if (present('status') && !TERM_STATUS.includes(row.status)) codes.add('BAD_STATUS');
  if (isKnownTermKey(row.term_key) && TERM_STATUS.includes(row.status)) {
    const rule = TERM_STATUS_BY_GROUP[TERM_KEY_TO_GROUP.get(row.term_key)][row.status];
    if (!rule) codes.add('STATUS_GROUP_MISMATCH');
    else {
      const kind = isPlainObject(row.value) ? row.value.kind : undefined;
      // Only a recognised kind is compared with the status; an unknown kind is already reported as BAD_VALUE_KIND.
      if (TERM_VALUE.kinds.includes(kind) && kind !== 'enum') {
        const kindOk = rule.value === 'none' ? kind === 'none' : rule.value === 'days_or_months' ? kind === 'days' || kind === 'months' : kind !== 'none';
        if (!kindOk) codes.add('STATUS_VALUE_MISMATCH');
      }
      if (rule.requires && flags && !flags.includes(rule.requires)) codes.add('STATUS_FLAG_MISSING');
    }
  }
  return outcome(codes);
}

export const validateTermValue = neverThrow(checkTermValue, () => ({ ok: false, errors: ['BAD_VALUE'] }));
export const validateTermConditions = neverThrow(checkTermConditions, () => ({ ok: false, errors: ['BAD_CONDITION_VALUE'] }));
export const validateProvenance = neverThrow(checkProvenance, () => ({ ok: false, errors: ['BAD_PROVENANCE'] }));
export const validateTermRead = neverThrow(checkTermRead, () => ({ ok: false, errors: ['MISSING_FIELD'] }));
