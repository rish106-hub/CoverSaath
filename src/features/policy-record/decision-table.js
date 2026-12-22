// Decision table data for the policy verdict engine (TPR S3, W5): closed vocabularies, reason and gap codes, derived-status lines and
// the ordered row list that decide.js evaluates. It exists so that every list the engine, the holdings combine and the wording read
// lives in one frozen place and can be checked against the spec. Data only: no logic, no I/O, no clock. Imports contracts only.
import { MEMBER_RELATIONSHIPS } from '../../contracts/member-relationships.js';

const deepFreeze = node => {
  if (node !== null && typeof node === 'object' && !Object.isFrozen(node)) {
    Object.freeze(node);
    for (const child of Object.values(node)) deepFreeze(child);
  }
  return node;
};
const list = (...items) => deepFreeze([...items]);

export const DECISION_TABLE_VERSION = 'decision-table/v3';
export const VERDICTS = list('yes', 'no', 'depends', 'stated');
export const FORM_KEYS = list('ask', 'term_keys', 'item', 'member', 'holding', 'setting', 'confidence', 'signals');
export const FORM_ASKS = list('is_covered', 'how_much', 'waiting', 'cost_share', 'process', 'schedule_fact', 'other');
export const ASKS_HANDLED = list('is_covered', 'how_much', 'waiting', 'cost_share');
export const VALUE_ASKS = list('how_much', 'waiting', 'cost_share');
export const ASK_TERM_GROUPS = deepFreeze({
  is_covered: ['cover', 'exclusion', 'wait', 'limit'],
  how_much: ['cover', 'limit', 'share', 'admin'],
  waiting: ['wait'],
  cost_share: ['share'],
});
// Literal copy of the W6 router form items, in the W6 order (P19). A drift test belongs to W7.
export const ITEM_CATEGORIES = list(
  'cardiac', 'joint_replacement', 'orthopaedic', 'maternity', 'endocrine', 'cancer', 'renal', 'ophthalmic', 'digestive',
  'infectious_disease', 'dermatology', 'cosmetic', 'neurology', 'other', 'none',
);
export const FORM_MEMBERS = list(...MEMBER_RELATIONSHIPS, 'all', 'unspecified');
export const FORM_SETTINGS = list('cashless', 'reimbursement', 'unspecified');
export const FORM_CONFIDENCE = list('high', 'low');
export const SIGNAL_KEYS = list('negation', 'full_ask', 'amount_named');

export const NEGATION_WORDS = list(
  'no', 'not', 'never', 'none', 'nothing', 'neither', 'nor', 'without', 'wo', 'non', 'except', 'excluding', 'excluded', 'exclude',
  'excludes', 'exclusion', 'unless', 'besides', 'barring', 'cannot',
  'dont', 'doesnt', 'didnt', 'isnt', 'arent', 'wasnt', 'werent', 'wont', 'cant', 'couldnt', 'shouldnt', 'wouldnt', 'havent', 'hasnt',
  'hadnt', 'aint',
  'doesn', 'don', 'isn', 'wasn', 'aren', 'won', 'can',
  'nahi', 'nahin', 'nahee', 'nhi', 'nhin', 'nai', 'na', 'naa', 'mat', 'bina', 'bagair', 'bagaer', 'alawa', 'alava', 'siwa', 'siwaay',
  'sivay', 'chhodkar', 'chodke',
  '\u0928\u0939\u0940\u0902', '\u0928\u0939\u0940', '\u0928', '\u092E\u0924', '\u092C\u093F\u0928\u093E', '\u0938\u093F\u0935\u093E',
  '\u0905\u0932\u093E\u0935\u093E',
);
export const NEGATION_PHRASES = list('other than', 'but not', 'instead of', 'apart from', 'save for', 'aside from', 'ke alawa', 'ke siva');
export const NEGATION_RAW = list('w/o');
export const APOSTROPHES = list("'", '\u2019', '\u2018', '`', '\u00B4', '\u02BC', '\u2032');
export const NIL_TOKENS = list(
  'nil', 'nill', 'null', 'na', 'n/a', 'n.a', 'n. a', 'not applicable', 'not available', 'none', 'not opted', '-', '--', '---', '\u2014', '\u2013', '',
);
export const COLUMN_BAR_CHARACTERS = list('|', '\uFF5C', '\u2502', '\u00A6');
export const WAIT_CONDITION_PHRASES = deepFreeze({
  cataract: 'cataract', hernia: 'hernia', joint_replacement: 'joint replacement', hysterectomy: 'hysterectomy', piles: 'piles', tonsil: 'tonsil',
});
export const BOOL_STATUS_FACT_KEYS = list(
  'cashless_non_network', 'portability_allowed', 'restoration_available', 'day_care_covered', 'maternity_covered', 'mental_health_covered',
);
export const PER_BY_FACT_KEY = deepFreeze({ room_rent_limit: 'day', icu_limit: 'day' });
export const SHARE_TERM_KEYS = list('share.copay', 'share.copay_age', 'share.copay_zone', 'share.deductible', 'share.voluntary_copay');
export const SHARE_MAY_KEYS = list('share.copay_age', 'share.copay_zone');
export const WAITS_FOR_TERM = deepFreeze({ 'cover.maternity': ['wait.maternity'], 'cover.newborn': ['wait.maternity'] });
export const REQUIRED_WAIT = deepFreeze({ 'cover.maternity': 'wait.maternity' });
export const ANCHOR_FACT_KEY = 'continuous_coverage_since';
export const NEVER_ANCHOR_FACT_KEYS = list('start_date', 'issue_date', 'renewal_date', 'policy_period', 'end_date');

const ANY = ['cover', 'exclusion', 'wait', 'limit', 'share', 'admin'];
// First matching line wins. `shape` names a value shape that decide.js recognises; `status` is the derived term status.
export const DERIVED_STATUS = deepFreeze([
  { groups: ANY, shape: 'text', status: 'unclear' },
  { groups: ANY, shape: 'bool_unlisted', status: 'unclear' },
  { groups: ['cover', 'admin'], shape: 'bool_true', status: 'covered' },
  { groups: ['cover', 'admin'], shape: 'bool_false', status: 'not_covered' },
  { groups: ['cover'], shape: 'amount_pos', status: 'covered_with_limit' },
  { groups: ['cover'], shape: 'days_pos', status: 'covered_with_limit' },
  { groups: ['wait'], shape: 'days_nonneg', status: 'covered_after_wait' },
  { groups: ['limit'], shape: 'amount_pos', status: 'covered_with_limit' },
  { groups: ['limit'], shape: 'bp_pos', status: 'covered_with_limit' },
  { groups: ['share'], shape: 'bp_pos', status: 'covered_with_limit' },
  { groups: ['share'], shape: 'amount_pos', status: 'covered_with_limit' },
  { groups: ['share'], shape: 'bp_zero', status: 'covered' },
  { groups: ['share'], shape: 'amount_zero', status: 'covered' },
  { groups: ['admin'], shape: 'days_pos', status: 'covered_with_limit' },
  { groups: ['exclusion'], shape: 'any', status: 'unclear' },
  { groups: ANY, shape: 'any', status: 'unclear' },
]);

export const REASON_CODES = list(
  'form_invalid', 'ask_not_handled', 'bad_today', 'record_incomplete', 'ask_term_mismatch', 'member_ambiguous', 'member_not_on_holding',
  'conflict', 'guarded', 'unverified', 'member_excluded', 'excluded', 'addon_not_bought', 'addon_unknown', 'wait_running', 'wait_date_unknown',
  'limit_needs_plan_variant', 'limit_needs_si_band', 'limit_needs_age_band', 'limit_needs_zone', 'limit_needs_member_type',
  'limit_needs_addon_required', 'covered_limit', 'covered', 'category_not_item', 'not_stated',
  'wait_not_read', 'wait_anchor_unconfirmed', 'ped_listed', 'limit_needs_condition', 'covered_with_share', 'limit_vs_amount', 'value_stated', 'no_rule',
  'mixed_terms', 'multi_holding', 'no_holding', 'holding_missing',
);
export const GUARD_DETAILS = list(
  'negation_signal_missing', 'negation_question', 'negation_item_text', 'waiver_status', 'buyback_status', 'exception_list',
  'guard_flag_waiver_line', 'guard_flag_buyback_line', 'guard_flag_variant_qualifier', 'guard_flag_exception_list', 'guard_flag_negation_near',
  'guard_flag_narrowing_line', 'guard_flags_unseen',
);
export const UNVERIFIED_DETAILS = list(
  'read_unverified', 'read_unknown', 'reviewed_not_plain', 'status_not_derived', 'schedule_uncited', 'schedule_insurer', 'schedule_reference',
);
export const CONFLICT_DETAILS = list('schedule_conflicting', 'term_conflicting', 'sibling_slots', 'schedule_vs_term');
export const WAIT_DETAILS = list('anchor_confirmed', 'anchor_printed', 'anchor_missing', 'wait_unverified', 'wait_n_unknown');
export const VALUE_DETAILS = list(
  'share_percent', 'share_amount', 'share_none', 'wait_value', 'wait_none', 'limit_value', 'limit_none', 'admin_value',
);
export const LIMIT_DETAILS = list('amount_named', 'full_ask');
export const GAP_CODES = list(
  'no_term_row', 'schedule_uncited', 'guard_flags_unseen', 'negation_signal_missing', 'reviewed_status_derived', 'exclusion_unclear',
  'conditions_untyped', 'ped_list_unknown', 'anchor_missing', 'wait_unverified',
);

// Ordered per-term rows (C.7). Predicates live in decide.js keyed by id; this list fixes the order and the outcome of each row.
export const ROWS = deepFreeze([
  { id: 'R1', planRow: 1, verdict: 'depends', reason: 'conflict' },
  { id: 'R2', planRow: 2, verdict: 'depends', reason: 'guarded' },
  { id: 'R3', planRow: 3, verdict: 'depends', reason: 'unverified' },
  { id: 'R4', planRow: 4, verdict: 'no', reason: 'member_excluded' },
  { id: 'R5', planRow: 5, verdict: 'no', reason: 'excluded' },
  { id: 'R5n', planRow: null, verdict: 'depends', reason: 'category_not_item' },
  { id: 'R6', planRow: 6, verdict: 'no', reason: 'addon_not_bought' },
  { id: 'R7', planRow: 7, verdict: 'depends', reason: 'addon_unknown' },
  { id: 'R8a', planRow: null, verdict: 'depends', reason: 'wait_not_read' },
  { id: 'R8', planRow: 8, verdict: 'depends', reason: 'wait_running' },
  { id: 'R8p', planRow: null, verdict: 'depends', reason: 'ped_listed' },
  { id: 'R9', planRow: 9, verdict: 'depends', reason: 'limit_needs_condition' },
  { id: 'R9s', planRow: null, verdict: 'depends', reason: 'covered_with_share' },
  { id: 'R9n', planRow: null, verdict: 'depends', reason: 'category_not_item' },
  { id: 'R9a', planRow: null, verdict: 'depends', reason: 'limit_vs_amount' },
  { id: 'R9f', planRow: null, verdict: 'depends', reason: 'limit_vs_amount' },
  { id: 'R10', planRow: 10, verdict: 'yes', reason: 'covered_limit' },
  { id: 'R11', planRow: 11, verdict: 'yes', reason: 'covered' },
  { id: 'R12', planRow: 12, verdict: 'depends', reason: 'category_not_item' },
  { id: 'RV', planRow: null, verdict: 'stated', reason: 'value_stated' },
  { id: 'R13', planRow: 13, verdict: 'depends', reason: 'not_stated' },
  { id: 'R14', planRow: null, verdict: 'depends', reason: 'no_rule' },
]);
