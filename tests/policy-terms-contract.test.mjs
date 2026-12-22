// Contract tests for src/contracts/policy-terms.js (term catalogue v1, TPR W1). Row ids T1-T30 follow the W1 design; each test name
// starts with its row id. The drift rows (T5, T14) import feature modules on purpose; the contract itself imports contracts only.
import test from 'node:test';
import assert from 'node:assert/strict';
import * as terms from '../src/contracts/policy-terms.js';
import { POLICY_FACT_KEY_NAMES, CLAIM_INPUT_FACT_KEYS } from '../src/contracts/policy-facts.js';
import { FACT_TYPES } from '../src/features/policy-facts/fact-types.js';
import { TREATMENT_CATEGORY } from '../src/features/insurance-rules/claim-route-inputs.js';
import { askedListedCondition } from '../src/features/insurance-rules/listed-wait.js';
import { chronicConditionIdsIn } from '../src/features/insurance-rules/ped-unknown.js';

const {
  TERM_KEYS, TERM_GROUPS, TERM_FAMILIES, NON_TERM_FAMILIES, TERM_STATUS, TERM_TRUST, TERM_READERS, GUARD_FLAGS, TERM_CONDITION_KEYS,
  TERM_STATUS_BY_GROUP, EXCL_CODE_TO_TERM_KEY, FACT_KEY_TO_TERM_FAMILY, SUBLIMIT_CATEGORIES, WAIT_CONDITIONS, EXCL_OTHER_SLUGS,
  termKeyFor, validateTermValue, validateTermConditions, validateProvenance, validateTermRead, isTermKey, termFamilyOf,
} = terms;

const KEY_SHAPE = /^[a-z]+(\.[a-z0-9_]+){1,2}$/;
const SHA_A = 'a'.repeat(64);
const SHA_B = 'b'.repeat(64);

const EXPECTED_GROUPS = {
  cover: [
    'cover.inpatient', 'cover.daycare', 'cover.maternity', 'cover.newborn', 'cover.ayush', 'cover.opd', 'cover.organ_donor', 'cover.ambulance',
    'cover.domiciliary', 'cover.modern_treatment', 'cover.mental_illness', 'cover.pre_hosp', 'cover.post_hosp', 'cover.health_checkup',
    'cover.restoration', 'cover.bonus',
  ],
  exclusion: [
    'excl.04', 'excl.05', 'excl.06', 'excl.07', 'excl.08', 'excl.09', 'excl.10', 'excl.11', 'excl.12', 'excl.13', 'excl.14', 'excl.15', 'excl.16',
    'excl.17', 'excl.18', 'excl.other.war', 'excl.other.nuclear', 'excl.other.self_inflicted', 'excl.other.dental', 'excl.other.congenital',
    'excl.other.consumables',
  ],
  wait: [
    'wait.ped', 'wait.specific', 'wait.initial', 'wait.maternity', 'wait.specific.cataract', 'wait.specific.hernia',
    'wait.specific.joint_replacement', 'wait.specific.hysterectomy', 'wait.specific.piles', 'wait.specific.tonsil',
  ],
  limit: [
    'limit.room_rent', 'limit.icu', 'sublimit.cardiac', 'sublimit.joint_replacement', 'sublimit.orthopaedic', 'sublimit.cancer', 'sublimit.renal',
    'sublimit.ophthalmic', 'sublimit.digestive', 'sublimit.neurology',
  ],
  share: ['share.copay', 'share.copay_age', 'share.copay_zone', 'share.deductible', 'share.voluntary_copay'],
  admin: [
    'admin.free_look', 'admin.grace', 'admin.claim_intimation', 'admin.cashless', 'admin.reimbursement_window', 'admin.portability',
    'admin.moratorium', 'admin.nominee',
  ],
};

const validValue = (overrides = {}) => ({ kind: 'months', n: 24, unit: 'months', per: null, ...overrides });
const NONE_VALUE = { kind: 'none', n: null, unit: 'none', per: null };
const validProvenance = (overrides = {}) => ({
  fss_version_id: '12', document_sha256: SHA_A, page_number: 3, page_sha256: SHA_B, quote: 'Room rent: 1% of SI', char_start: 10, char_end: 29, ...overrides,
});
const validRead = (overrides = {}) => ({
  term_key: 'wait.maternity', status: 'covered_after_wait', trust: 'extracted_unverified', reader: 'model_a', agree_count: 2, guard_flags: [],
  value: validValue(), conditions: {}, provenance: validProvenance(), ...overrides,
});

const isDeepFrozen = node => {
  if (node === null || typeof node !== 'object') return true;
  return Object.isFrozen(node) && Object.values(node).every(isDeepFrozen);
};
const errorsOf = result => (result.ok ? [] : result.errors);

test('T1 TERM_KEYS has 70 unique well-formed keys equal to the catalogue', () => {
  assert.equal(TERM_KEYS.length, 70);
  assert.equal(new Set(TERM_KEYS).size, 70);
  for (const key of TERM_KEYS) assert.match(key, KEY_SHAPE);
  assert.deepEqual([...TERM_KEYS], Object.values(EXPECTED_GROUPS).flat());
  assert.equal(terms.TERM_CATALOGUE_VERSION, 'policy-terms/v1');
});

test('T2 groups partition the keys and families cover each key once', () => {
  assert.deepEqual(Object.keys(TERM_GROUPS), ['cover', 'exclusion', 'wait', 'limit', 'share', 'admin']);
  assert.deepEqual(Object.fromEntries(Object.entries(TERM_GROUPS).map(([group, keys]) => [group, [...keys]])), EXPECTED_GROUPS);
  const grouped = Object.values(TERM_GROUPS).flat();
  assert.equal(grouped.length, new Set(grouped).size);
  assert.deepEqual([...grouped].sort(), [...TERM_KEYS].sort());
  const familied = Object.values(TERM_FAMILIES).flat();
  assert.equal(familied.length, new Set(familied).size);
  assert.deepEqual([...familied].sort(), [...TERM_KEYS].sort());
  assert.equal(WAIT_CONDITIONS.length, 6);
  assert.equal(SUBLIMIT_CATEGORIES.length, 8);
  assert.equal(EXCL_OTHER_SLUGS.length, 6);
  for (const key of TERM_KEYS) assert.ok(TERM_FAMILIES[termFamilyOf(key)].includes(key));
  assert.equal(isTermKey('cover.opd'), true);
  assert.equal(isTermKey('cover.nothing'), false);
  assert.equal(termFamilyOf('excl.other.war'), 'excl');
});

test('T3 every export is deep frozen and rejects change', () => {
  for (const [name, exported] of Object.entries(terms)) {
    assert.ok(isDeepFrozen(exported), `${name} is not deep frozen`);
  }
  assert.throws(() => terms.TERM_KEYS.push('x'), TypeError);
  assert.throws(() => { terms.TERM_GROUPS.cover.length = 0; }, TypeError);
  assert.throws(() => { terms.TERM_VALUE.unitByKind.amount = 'rupees'; }, TypeError);
  assert.throws(() => { terms.FACT_KEY_TO_TERM_FAMILY.sum_insured = 'cover.opd'; }, TypeError);
});

test('T4 status, trust, reader, flag, condition and status-by-group vocabularies match the literals', () => {
  assert.deepEqual([...TERM_STATUS], ['covered', 'covered_with_limit', 'covered_after_wait', 'optional_addon', 'not_covered', 'not_stated', 'unclear']);
  assert.deepEqual([...TERM_TRUST], ['reviewed', 'extracted_unverified', 'conflicting', 'unknown']);
  assert.deepEqual([...terms.MACHINE_TRUST], ['extracted_unverified', 'conflicting', 'unknown']);
  assert.deepEqual([...TERM_READERS], ['rule', 'model_a', 'model_b']);
  assert.deepEqual([...GUARD_FLAGS], ['waiver_line', 'buyback_line', 'variant_qualifier', 'exception_list', 'negation_near', 'narrowing_line']);
  assert.deepEqual([...TERM_CONDITION_KEYS], ['plan_variant', 'si_band', 'age_band', 'zone', 'member_type', 'addon_required']);
  const notStated = { meaning: 'the policy does not print this term', value: 'none', requires: null };
  const unclear = { meaning: 'the wording is printed but cannot be read to one status', value: 'none', requires: null };
  assert.deepEqual(JSON.parse(JSON.stringify(TERM_STATUS_BY_GROUP)), {
    cover: {
      covered: { meaning: 'paid, no cap printed', value: 'none', requires: null },
      covered_with_limit: { meaning: 'paid up to value', value: 'any_value', requires: null },
      optional_addon: { meaning: 'only with an add-on', value: 'none', requires: null },
      not_covered: { meaning: 'not paid', value: 'none', requires: null },
      not_stated: notStated,
      unclear,
    },
    exclusion: {
      not_covered: { meaning: 'the exclusion applies', value: 'none', requires: null },
      covered: { meaning: 'printed waiver lifts it', value: 'none', requires: 'waiver_line' },
      optional_addon: { meaning: 'an add-on buys it back', value: 'none', requires: 'buyback_line' },
      not_stated: notStated,
      unclear,
    },
    wait: {
      covered_after_wait: { meaning: 'the wait, n >= 0 (n 0 = no wait or waived; a printed waiver adds waiver_line)', value: 'days_or_months', requires: null },
      not_stated: notStated,
      unclear,
    },
    limit: {
      covered_with_limit: { meaning: 'cap in value', value: 'any_value', requires: null },
      covered: { meaning: 'printed "no cap"', value: 'none', requires: null },
      not_stated: notStated,
      unclear,
    },
    share: {
      covered_with_limit: { meaning: 'you pay the value', value: 'any_value', requires: null },
      covered: { meaning: 'printed "no co-pay or deductible"', value: 'none', requires: null },
      not_stated: notStated,
      unclear,
    },
    admin: {
      covered_with_limit: { meaning: 'rule with a value (15 days)', value: 'any_value', requires: null },
      covered: { meaning: 'available, no value', value: 'none', requires: null },
      not_covered: { meaning: 'not available', value: 'none', requires: null },
      not_stated: notStated,
      unclear,
    },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(terms.TERM_VALUE)), {
    kinds: ['amount', 'percent_of_si', 'percent_of_claim', 'days', 'months', 'count', 'enum', 'none'],
    unitByKind: { amount: 'paise', percent_of_si: 'basis_points', percent_of_claim: 'basis_points', days: 'days', months: 'months', count: 'count', enum: 'enum', none: 'none' },
    per: ['claim', 'year', 'day', 'policy'],
  });
  assert.deepEqual([...terms.TERM_ENUM_VALUES], []);
  assert.deepEqual(JSON.parse(JSON.stringify(terms.TERM_PROVENANCE)), {
    keys: ['fss_version_id', 'document_sha256', 'page_number', 'page_sha256', 'quote', 'char_start', 'char_end'], quoteMin: 12, quoteMax: 200,
  });
  assert.equal(terms.TERM_ERROR_CODES.length, 26);
});

test('T5 family map keys equal the registry (95) and include every fact type (43)', () => {
  assert.equal(POLICY_FACT_KEY_NAMES.length, 95);
  assert.deepEqual(Object.keys(FACT_KEY_TO_TERM_FAMILY).sort(), [...POLICY_FACT_KEY_NAMES].sort());
  const mapped = new Set(Object.keys(FACT_KEY_TO_TERM_FAMILY));
  assert.equal(Object.keys(FACT_TYPES).length, 43);
  for (const factType of Object.keys(FACT_TYPES)) assert.ok(mapped.has(factType), `fact type ${factType} has no family`);
});

test('T6 every family value is known and termKeyFor reports the same family for any scope', () => {
  const known = new Set([...Object.keys(TERM_FAMILIES), ...NON_TERM_FAMILIES]);
  for (const [factKey, familyName] of Object.entries(FACT_KEY_TO_TERM_FAMILY)) {
    assert.ok(known.has(familyName), `${factKey} -> ${familyName}`);
    for (const scope of ['', 'specific_diseases', 'cataract', 'excl08', 'anything_else', undefined]) {
      assert.equal(termKeyFor(factKey, scope).family, familyName);
    }
  }
});

test('T7 every claim answer key sits in declaration', () => {
  assert.equal(CLAIM_INPUT_FACT_KEYS.length, 16);
  for (const factKey of CLAIM_INPUT_FACT_KEYS) assert.equal(FACT_KEY_TO_TERM_FAMILY[factKey], 'declaration');
});

test('T8 printed exclusion codes map 01-03 to waits and 04-18 to exclusions', () => {
  // Numeric-looking keys ('10'-'18') enumerate before '01'-'09', so compare sorted.
  assert.deepEqual(Object.keys(EXCL_CODE_TO_TERM_KEY).sort(), Array.from({ length: 18 }, (_, i) => String(i + 1).padStart(2, '0')));
  assert.deepEqual([EXCL_CODE_TO_TERM_KEY['01'], EXCL_CODE_TO_TERM_KEY['02'], EXCL_CODE_TO_TERM_KEY['03']], ['wait.ped', 'wait.specific', 'wait.initial']);
  for (const code of ['01', '02', '03']) assert.ok(TERM_GROUPS.wait.includes(EXCL_CODE_TO_TERM_KEY[code]));
  for (let number = 4; number <= 18; number += 1) {
    const code = String(number).padStart(2, '0');
    assert.equal(EXCL_CODE_TO_TERM_KEY[code], `excl.${code}`);
    assert.ok(TERM_GROUPS.exclusion.includes(EXCL_CODE_TO_TERM_KEY[code]));
  }
});

test('T9 waiting_specific scopes resolve to the list wait and each condition wait', () => {
  assert.deepEqual(termKeyFor('waiting_specific', 'specific_diseases'), { family: 'wait.specific', termKey: 'wait.specific' });
  assert.deepEqual(termKeyFor('waiting_specific', ''), { family: 'wait.specific', termKey: 'wait.specific' });
  assert.deepEqual(termKeyFor('waiting_specific', 'cataract'), { family: 'wait.specific', termKey: 'wait.specific.cataract' });
  assert.deepEqual(termKeyFor('waiting_specific', 'knee_replacement'), { family: 'wait.specific', termKey: 'wait.specific.joint_replacement' });
  assert.deepEqual(termKeyFor('waiting_specific', 'hip_replacement'), { family: 'wait.specific', termKey: 'wait.specific.joint_replacement' });
});

test('T10 an unlisted waiting_specific scope has a family and no term key', () => {
  assert.deepEqual(termKeyFor('waiting_specific', 'hernia_and_hydrocele'), { family: 'wait.specific', termKey: null });
  assert.deepEqual(termKeyFor('waiting_specific', 42), { family: 'wait.specific', termKey: null });
  assert.deepEqual(termKeyFor('waiting_specific', null), { family: 'wait.specific', termKey: null });
});

test('T11 sub_limit resolves a treatment word to its category and drops maternity', () => {
  assert.deepEqual(termKeyFor('sub_limit', 'cataract'), { family: 'sublimit', termKey: 'sublimit.ophthalmic' });
  assert.deepEqual(termKeyFor('sub_limit', 'renal'), { family: 'sublimit', termKey: 'sublimit.renal' });
  assert.deepEqual(termKeyFor('sub_limit', 'maternity'), { family: 'sublimit', termKey: null });
});

test('T12 clause_exclusion scopes: Excl04-18 and named slugs resolve, Excl01-03 and free text do not', () => {
  assert.deepEqual(termKeyFor('clause_exclusion', 'excl08'), { family: 'excl', termKey: 'excl.08' });
  assert.deepEqual(termKeyFor('clause_exclusion', 'excl02'), { family: 'excl', termKey: null });
  assert.deepEqual(termKeyFor('clause_exclusion', 'obesity'), { family: 'excl', termKey: null });
  assert.deepEqual(termKeyFor('clause_exclusion', 'war'), { family: 'excl', termKey: 'excl.other.war' });
  for (const code of ['excl01', 'excl02', 'excl03', 'excl19', 'excl00']) assert.equal(termKeyFor('clause_exclusion', code).termKey, null);
});

test('T13 holding facts have no term key and an unknown fact key is null', () => {
  assert.deepEqual(termKeyFor('sum_insured'), { family: 'holding', termKey: null });
  assert.equal(termKeyFor('not_a_key'), null);
  assert.equal(termKeyFor(42), null);
  assert.deepEqual(termKeyFor('copay_percent'), { family: 'share.copay', termKey: 'share.copay' });
});

test('T14 drift: category ids, listed-wait conditions and chronic ids still line up', () => {
  for (const category of SUBLIMIT_CATEGORIES) assert.ok(Object.hasOwn(TREATMENT_CATEGORY, category), `TREATMENT_CATEGORY lost ${category}`);
  for (const [word, category] of Object.entries(terms.SUBLIMIT_WORD_TO_CATEGORY)) {
    assert.ok(TREATMENT_CATEGORY[category].some(printed => printed.replace(/ /g, '_') === word), `${word} is not a ${category} word`);
  }
  for (const category of SUBLIMIT_CATEGORIES) {
    for (const printed of TREATMENT_CATEGORY[category]) {
      assert.equal(terms.SUBLIMIT_WORD_TO_CATEGORY[printed.replace(/ /g, '_')], category, `${printed} missing from SUBLIMIT_WORD_TO_CATEGORY`);
    }
  }
  for (const question of ['cataract', 'hernia', 'knee replacement', 'hysterectomy', 'piles', 'tonsil']) {
    assert.notEqual(askedListedCondition(question), null, question);
  }
  const chronic = chronicConditionIdsIn('diabetes and asthma');
  assert.ok(chronic.length >= 2);
  assert.deepEqual(chronic.filter(id => WAIT_CONDITIONS.includes(id)), []);
});

test('T15 valid value shapes pass', () => {
  assert.deepEqual(validateTermValue({ kind: 'amount', n: 5000000, unit: 'paise', per: 'year' }), { ok: true });
  assert.deepEqual(validateTermValue({ kind: 'percent_of_claim', n: 2000, unit: 'basis_points', per: 'claim' }), { ok: true });
  assert.deepEqual(validateTermValue(NONE_VALUE), { ok: true });
  assert.deepEqual(validateTermValue(validValue()), { ok: true });
});

test('T16 bad value shapes report one code each', () => {
  assert.deepEqual(errorsOf(validateTermValue({ kind: 'amount', n: 100, unit: 'rupees', per: null })), ['BAD_VALUE_UNIT']);
  assert.deepEqual(errorsOf(validateTermValue({ kind: 'amount', n: -1, unit: 'paise', per: null })), ['BAD_VALUE_N']);
  assert.deepEqual(errorsOf(validateTermValue({ kind: 'amount', n: 1.5, unit: 'paise', per: null })), ['BAD_VALUE_N']);
  assert.deepEqual(errorsOf(validateTermValue({ kind: 'days', n: -0, unit: 'days', per: null })), ['BAD_VALUE_N']);
  assert.deepEqual(errorsOf(validateTermValue({ kind: 'percent', n: 10, unit: 'basis_points', per: null })), ['BAD_VALUE_KIND']);
  assert.deepEqual(errorsOf(validateTermValue({ kind: 'enum', n: 1, unit: 'enum', per: null })), ['BAD_VALUE_KIND']);
  assert.deepEqual(errorsOf(validateTermValue({ kind: 'percent_of_si', n: 10001, unit: 'basis_points', per: null })), ['BAD_VALUE_N']);
  assert.deepEqual(errorsOf(validateTermValue({ kind: 'days', n: 3651, unit: 'days', per: null })), ['BAD_VALUE_N']);
  assert.deepEqual(errorsOf(validateTermValue({ kind: 'months', n: 121, unit: 'months', per: null })), ['BAD_VALUE_N']);
  assert.deepEqual(errorsOf(validateTermValue({ kind: 'count', n: 1001, unit: 'count', per: null })), ['BAD_VALUE_N']);
  assert.deepEqual(errorsOf(validateTermValue(validValue({ per: 'fortnight' }))), ['BAD_VALUE_PER']);
  assert.deepEqual(errorsOf(validateTermValue({ kind: 'none', n: 5, unit: 'none', per: null })), ['BAD_VALUE_N']);
  assert.deepEqual(errorsOf(validateTermValue({ ...validValue(), extra: 1 })), ['EXTRA_FIELD']);
  assert.ok(errorsOf(validateTermValue({ kind: 'days', n: 30, unit: 'days' })).includes('MISSING_FIELD'));
});

test('T17 a valid condition set passes', () => {
  assert.deepEqual(validateTermConditions({ plan_variant: 'Gold', age_band: { min_years: 61, max_years: null } }), { ok: true });
  assert.deepEqual(validateTermConditions({}), { ok: true });
  assert.deepEqual(validateTermConditions({ si_band: { min_paise: 0, max_paise: 50000000 }, zone: 'Zone 1', member_type: 'spouse', addon_required: 'maternity_cover' }), { ok: true });
});

test('T18 bad conditions report their code', () => {
  assert.deepEqual(errorsOf(validateTermConditions({ city: 'x' })), ['BAD_CONDITION_KEY']);
  assert.deepEqual(errorsOf(validateTermConditions({ member_type: 'cousin' })), ['BAD_CONDITION_VALUE']);
  assert.deepEqual(errorsOf(validateTermConditions({ si_band: { min_paise: null, max_paise: null } })), ['BAD_CONDITION_VALUE']);
  assert.deepEqual(errorsOf(validateTermConditions({ si_band: { min_paise: 10, max_paise: 5 } })), ['BAD_CONDITION_VALUE']);
  assert.deepEqual(errorsOf(validateTermConditions({ age_band: { min_years: 0, max_years: 121 } })), ['BAD_CONDITION_VALUE']);
  assert.deepEqual(errorsOf(validateTermConditions({ plan_variant: ' Gold' })), ['BAD_CONDITION_VALUE']);
  assert.deepEqual(errorsOf(validateTermConditions({ plan_variant: 'Gold\u0085Plus' })), ['BAD_CONDITION_VALUE']);
  assert.deepEqual(errorsOf(validateTermConditions({ plan_variant: 'Gold\u202ePlus' })), ['BAD_CONDITION_VALUE']);
  assert.deepEqual(errorsOf(validateTermConditions({ age_band: { min_years: -0, max_years: 10 } })), ['BAD_CONDITION_VALUE']);
  assert.deepEqual(errorsOf(validateTermConditions({ zone: 'a'.repeat(21) })), ['BAD_CONDITION_VALUE']);
  assert.deepEqual(errorsOf(validateTermConditions({ addon_required: 'Has Space' })), ['BAD_CONDITION_VALUE']);
});

test('T19 valid provenance passes', () => {
  assert.equal('Room rent: 1% of SI'.length, 19);
  assert.deepEqual(validateProvenance(validProvenance()), { ok: true });
  assert.deepEqual(validateProvenance(validProvenance({ quote: '😀'.repeat(150), char_start: 0, char_end: 150 })), { ok: true });
});

test('T20 bad provenance reports one code each', () => {
  assert.deepEqual(errorsOf(validateProvenance(validProvenance({ quote: '😀'.repeat(6) + 'a', char_end: 17 }))), ['BAD_QUOTE']);
  assert.deepEqual(errorsOf(validateProvenance(validProvenance({ char_start: -0, char_end: 19 }))), ['BAD_SPAN']);
  assert.deepEqual(errorsOf(validateProvenance(validProvenance({ quote: 'x'.repeat(11), char_end: 21 }))), ['BAD_QUOTE']);
  assert.deepEqual(errorsOf(validateProvenance(validProvenance({ quote: 'x'.repeat(201), char_end: 211 }))), ['BAD_QUOTE']);
  assert.deepEqual(errorsOf(validateProvenance(validProvenance({ char_end: 30 }))), ['BAD_SPAN']);
  assert.deepEqual(errorsOf(validateProvenance(validProvenance({ document_sha256: 'A'.repeat(64) }))), ['BAD_SHA']);
  assert.deepEqual(errorsOf(validateProvenance(validProvenance({ page_number: 0 }))), ['BAD_PAGE']);
  assert.deepEqual(errorsOf(validateProvenance({ ...validProvenance(), extra: 1 })), ['EXTRA_FIELD']);
  assert.deepEqual(errorsOf(validateProvenance(validProvenance({ fss_version_id: '' }))), ['BAD_FSS_VERSION']);
});

test('T21 a valid maternity wait read passes', () => {
  assert.deepEqual(validateTermRead(validRead()), { ok: true });
});

test('T22 a waived wait of zero months with a waiver line passes', () => {
  assert.deepEqual(validateTermRead(validRead({ term_key: 'wait.ped', value: validValue({ n: 0 }), guard_flags: ['waiver_line'] })), { ok: true });
});

test('T23 a machine read can never carry trust reviewed', () => {
  assert.deepEqual(errorsOf(validateTermRead(validRead({ trust: 'reviewed' }))), ['MACHINE_TRUST_REVIEWED']);
  assert.deepEqual(errorsOf(validateTermRead(validRead({ trust: 'confirmed' }))), ['BAD_TRUST']);
});

test('T24 reader, agree count and guard flags are checked', () => {
  assert.deepEqual(errorsOf(validateTermRead(validRead({ reader: 'model_c' }))), ['BAD_READER']);
  assert.deepEqual(errorsOf(validateTermRead(validRead({ agree_count: 0 }))), ['BAD_AGREE_COUNT']);
  assert.deepEqual(errorsOf(validateTermRead(validRead({ agree_count: 4 }))), ['BAD_AGREE_COUNT']);
  assert.deepEqual(errorsOf(validateTermRead(validRead({ guard_flags: ['waiver_line', 'waiver_line'] }))), ['DUPLICATE_GUARD_FLAG']);
  assert.deepEqual(errorsOf(validateTermRead(validRead({ guard_flags: ['typo'] }))), ['BAD_GUARD_FLAG']);
});

test('T25 a status outside its group is a group mismatch', () => {
  assert.deepEqual(errorsOf(validateTermRead(validRead({ term_key: 'cover.maternity' }))), ['STATUS_GROUP_MISMATCH']);
  assert.deepEqual(errorsOf(validateTermRead(validRead({ term_key: 'wait.ped', status: 'covered', value: NONE_VALUE }))), ['STATUS_GROUP_MISMATCH']);
  assert.deepEqual(errorsOf(validateTermRead(validRead({ term_key: 'excl.08', status: 'covered_with_limit', value: validValue({ kind: 'amount', n: 100, unit: 'paise' }) }))), ['STATUS_GROUP_MISMATCH']);
  assert.deepEqual(errorsOf(validateTermRead(validRead({ term_key: 'cover.opd', status: 'bogus' }))), ['BAD_STATUS']);
  assert.deepEqual(errorsOf(validateTermRead(validRead({ term_key: 'cover.nothing' }))), ['UNKNOWN_TERM_KEY']);
});

test('T26 exclusion applies and add-on buy-back reads pass', () => {
  assert.deepEqual(validateTermRead(validRead({ term_key: 'excl.08', status: 'not_covered', value: NONE_VALUE })), { ok: true });
  assert.deepEqual(validateTermRead(validRead({ term_key: 'excl.18', status: 'optional_addon', value: NONE_VALUE, guard_flags: ['buyback_line'] })), { ok: true });
  assert.deepEqual(validateTermRead(validRead({ term_key: 'excl.08', status: 'covered', value: NONE_VALUE, guard_flags: ['waiver_line'] })), { ok: true });
});

test('T27 a waiver or buy-back status without its flag is rejected', () => {
  assert.deepEqual(errorsOf(validateTermRead(validRead({ term_key: 'excl.08', status: 'covered', value: NONE_VALUE }))), ['STATUS_FLAG_MISSING']);
  assert.deepEqual(errorsOf(validateTermRead(validRead({ term_key: 'excl.18', status: 'optional_addon', value: NONE_VALUE }))), ['STATUS_FLAG_MISSING']);
});

test('T28 limit-style statuses with a value pass', () => {
  assert.deepEqual(validateTermRead(validRead({ term_key: 'admin.free_look', status: 'covered_with_limit', value: { kind: 'days', n: 15, unit: 'days', per: null } })), { ok: true });
  assert.deepEqual(validateTermRead(validRead({ term_key: 'share.copay', status: 'covered_with_limit', value: { kind: 'percent_of_claim', n: 2000, unit: 'basis_points', per: 'claim' } })), { ok: true });
});

test('T29 a status and a value kind that disagree are rejected', () => {
  const amount = { kind: 'amount', n: 100, unit: 'paise', per: 'year' };
  assert.deepEqual(errorsOf(validateTermRead(validRead({ term_key: 'cover.opd', status: 'not_stated', value: amount }))), ['STATUS_VALUE_MISMATCH']);
  assert.deepEqual(errorsOf(validateTermRead(validRead({ term_key: 'cover.opd', status: 'covered_with_limit', value: NONE_VALUE }))), ['STATUS_VALUE_MISMATCH']);
  assert.deepEqual(errorsOf(validateTermRead(validRead({ term_key: 'wait.ped', value: NONE_VALUE }))), ['STATUS_VALUE_MISMATCH']);
  assert.deepEqual(errorsOf(validateTermRead(validRead({ term_key: 'wait.ped', value: amount }))), ['STATUS_VALUE_MISMATCH']);
});

test('T30 every validator rejects null, a string and an array without throwing', () => {
  for (const validator of [validateTermValue, validateTermConditions, validateProvenance, validateTermRead]) {
    for (const input of [null, 'x', [], undefined, 7]) {
      let result;
      assert.doesNotThrow(() => { result = validator(input); });
      assert.equal(result.ok, false);
      assert.ok(Array.isArray(result.errors) && result.errors.length > 0);
    }
  }
  assert.equal(isTermKey(null), false);
  assert.equal(termFamilyOf('x'), null);
  const throwing = new Proxy({}, { get() { throw new Error('hostile getter'); }, getPrototypeOf() { throw 1; }, ownKeys() { throw 1; } });
  const getterObject = { get kind() { throw new Error('boom'); }, get quote() { throw new Error('boom'); }, get term_key() { throw new Error('boom'); }, get plan_variant() { throw new Error('boom'); } };
  for (const validator of [validateTermValue, validateTermConditions, validateProvenance, validateTermRead]) {
    for (const input of [getterObject, throwing, new Proxy({}, { getPrototypeOf() { throw 1; } })]) {
      let result;
      assert.doesNotThrow(() => { result = validator(input); });
      assert.equal(result.ok, false);
    }
  }
  assert.doesNotThrow(() => { assert.equal(isTermKey(throwing), false); assert.equal(termFamilyOf(throwing), null); });
  assert.doesNotThrow(() => { assert.equal(termKeyFor(throwing), null); });
});

test('K1 the four holding record keys are the last keys, in the holding family, and map to no term key', () => {
  assert.deepEqual(POLICY_FACT_KEY_NAMES.slice(-4), ['plan_variant', 'addons_opted', 'addons_section_read', 'si_basis']);
  for (const key of POLICY_FACT_KEY_NAMES.slice(-4)) {
    assert.equal(terms.FACT_KEY_TO_TERM_FAMILY[key], 'holding', key);
    assert.deepEqual({ ...terms.termKeyFor(key, '') }, { family: 'holding', termKey: null }, key);
  }
});
