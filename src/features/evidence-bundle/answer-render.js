// Code-written sentences of the bundle answer (EB-B4, #849). Every word comes from a table here or an existing formatter, and every value from a
// typed item field; a quote is never printed. A value that fits no rule renders as null and the caller serves today's answer.
// FOR LEGAL REVIEW: every string in this file.
import { getPolicyFactKey } from '../../contracts/policy-facts.js';
import { isTermKey } from '../../contracts/policy-terms.js';
import { IRDAI_PROCESS_RULES } from '../policy-record/product-read/irdai-process-rules.js';
import { topicName } from '../insurance-rules/chat-answer.js';
import { REASON_SENTENCES, ROUTE_LINES } from '../insurance-rules/claim-route-card.js';
import { factAnswerPhrase } from '../insurance-rules/fact-answer-phrases.js';
import { formatFactValue } from '../insurance-rules/fact-format.js';
import { factSourceName } from '../insurance-rules/fact-source-label.js';
import { ANSWER_TOPICS, topicOfKey } from './answer-pick.js';

// The card cuts an explanation at 280 characters; a cut could hide a limit, so a longer answer is not served.
export const BUNDLE_TEXT_MAX = 280;
const CONNECTIVE_TEXT = Object.freeze({ also: 'Also: ', separately: 'Separately: ' });

// Printed words are document text, so only strings made wholly of these limit words are shown. One other word refuses the string.
const PRINTED_WORDS = new Set(('a ac all and any applicable as actual actuals admissible at available category charges class cover covered day days deluxe eligible expenses '
  + 'family floater for general hospital icu in individual inr insured intensive care unit is limit limits lakh lost kept reduced maximum month months no non not of on one only or per percent policy preferred private '
  + 'restricted room rooms rent rs semi shared sharing single standard sublimit suite sum the to twin up upto ward wide with without year years zone').split(' '));
export const printable = text => {
  const plain = String(text).normalize('NFKC').replace(/_/g, ' ');
  if (plain.length > 120 || !/^[A-Za-z0-9 .,%/()&-]+$/.test(plain)) return false;
  const words = plain.toLowerCase().replace(/a\/c/g, 'ac').match(/[a-z]+/g) ?? [];
  // A run of 7 or more digits can be an identifier, never a limit phrase.
  return words.every(word => PRINTED_WORDS.has(word)) && !/\d{7,}/.test(plain.replace(/[ ,-]/g, '')) && plain.trim() !== '';
};

// A share or a limit outside 0 to 100 percent, or a printed limit whose number has no unit, is a misread and never a sentence.
const SHARE_TOPICS = new Set(['room', 'icu', 'copay', 'share.deductible']);
const SUM_KEYS = new Set(['sum_insured', 'sub_limit', 'ambulance_limit']);
const isShare = key => SHARE_TOPICS.has(topicOfKey(key)) || key === 'ncb_reduction_percent' || /^(?:limit|share|sublimit)\./.test(key);
const soundText = (key, text) => {
  if (!printable(text)) return false;
  if (!isShare(key) || key === 'room_category' || key === 'zone') return true;
  const said = text.normalize('NFKC').toLowerCase();
  // A cell that says only yes, no or "not applicable" is no limit.
  if (/^\s*(?:no|non|not applicable|applicable|(?:not )?covered|available|not available)\W*$/.test(said)) return false;
  if (/(?:^|[^\d\s])\s*-\s*\d/.test(said)) return false;
  return [...said.matchAll(/\d[\d,]*(?:\.\d+)?/g)].every(hit => {
    const after = said.slice(hit.index + hit[0].length);
    if (/^\s*(?:%|per\s?cent)/.test(after)) return Number(hit[0].replace(/,/g, '')) <= 100;
    return /(?:\binr|\brs\.?)\s*$/.test(said.slice(0, hit.index)) || /^\s*lakh/.test(after);
  });
};
const soundNumber = (key, value) => {
  if (typeof value.n !== 'number') return true;
  if (value.n < 0) return false;
  // A limit of under one rupee is a misread cell; only a deductible can be nil.
  if (value.kind === 'amount' && value.n < 100 && (isShare(key) || SUM_KEYS.has(key))) return key === 'deductible' && value.n === 0;
  return !(value.kind.startsWith('percent') && isShare(key) && value.n > 10_000);
};
// The shared formatter prints "1 days".
const singular = text => text.replace(/(?<![\d.,])1 (day|month|year|hour)s\b/g, '1 $1');

const SOURCE = Object.freeze({
  own_schedule: { sourceTier: 'own_pdf', status: 'extracted_unverified' }, insurer_wording: { sourceTier: 'ida_wording', status: 'extracted_unverified' },
  term_read: { sourceTier: 'ida_wording', status: 'extracted_unverified' }, reviewed_term: { sourceTier: 'ida_wording', status: 'reviewed_reference' },
  household_record: { sourceTier: 'user_declaration', status: 'user_confirmed' },
});
// Bundle value kind -> the registry type and the fact-shaped value the existing formatters read.
const FACT_SHAPE = Object.freeze({
  amount: value => ['money', { amountMinor: value.n }], days: value => ['duration', { days: value.n }], percent: value => ['percent', { bp: value.n }],
  count: value => ['number', { n: value.n }], date: value => ['date', { iso: value.iso }], date_range: value => ['date_range', { startIso: value.startIso, endIso: value.endIso }],
  bool: value => ['bool', { value: value.v }],
});
// Facts about people, the seller, or what the household declared are never a policy-term answer.
const HIDDEN_GROUPS = new Set(['members', 'seller', 'declarations']);

const factSentence = item => {
  const entry = getPolicyFactKey(item.key);
  if (!entry || entry.factClass === 'household_declaration' || HIDDEN_GROUPS.has(entry.group) || item.scopeKey !== '') return null;
  let value;
  if (!soundNumber(item.key, item.value)) return null;
  if (item.key.startsWith('clause_')) {
    // The label of clause_exclusion already says "Not covered", so no reading of it makes a clear sentence.
    if (item.key === 'clause_exclusion' || item.value.kind !== 'text' || !/^(?:not )?covered$/i.test(item.value.text.trim())) return null;
  }
  if (item.value.kind === 'text') {
    if (!['text', 'enum'].includes(entry.type) || !soundText(item.key, item.value.text)) return null;
    value = entry.type === 'enum' ? { value: item.value.text } : { text: item.value.text };
  } else {
    const shaped = FACT_SHAPE[item.value.kind]?.(item.value);
    if (!shaped || shaped[0] !== entry.type) return null;
    [, value] = shaped;
  }
  // No question is passed: a leading Yes or No stays with the existing verdict code.
  const phrase = factAnswerPhrase({ factKey: item.key, entry, value });
  const source = SOURCE[item.sourceKind] ? factSourceName(SOURCE[item.sourceKind]) : null;
  return phrase === null || source === null ? null : `${singular(phrase).replace(/\.$/, '')} (${source}).`;
};

const TERM_LABEL = Object.freeze({
  'cover.inpatient': 'Hospital admission', 'cover.daycare': 'Day-care procedures', 'cover.maternity': 'Maternity', 'cover.newborn': 'Newborn cover', 'cover.ayush': 'AYUSH treatment',
  'cover.opd': 'Outpatient (OPD) cover', 'cover.organ_donor': 'Organ donor costs', 'cover.ambulance': 'Ambulance', 'cover.domiciliary': 'Treatment at home', 'cover.modern_treatment': 'Modern treatments',
  'cover.mental_illness': 'Mental health treatment', 'cover.pre_hosp': 'Pre-hospitalisation cover', 'cover.post_hosp': 'Post-hospitalisation cover', 'cover.health_checkup': 'Health check-up',
  'cover.restoration': 'Sum insured restoration', 'cover.bonus': 'No-claim bonus',
  'excl.04': 'Admission only for investigation', 'excl.05': 'Rest cure and respite care', 'excl.06': 'Obesity and weight control', 'excl.07': 'Change of gender treatment', 'excl.08': 'Cosmetic or plastic surgery',
  'excl.09': 'Hazardous or adventure sports', 'excl.10': 'Breach of law', 'excl.11': 'Excluded providers', 'excl.12': 'Treatment for alcohol or drug abuse', 'excl.13': 'Health hydros and spas',
  'excl.14': 'Dietary supplements without prescription', 'excl.15': 'Refractive error correction', 'excl.16': 'Unproven treatments', 'excl.17': 'Sterility and infertility', 'excl.18': 'Maternity',
  'excl.other.war': 'War', 'excl.other.nuclear': 'Nuclear events', 'excl.other.self_inflicted': 'Self-inflicted injury', 'excl.other.dental': 'Dental treatment', 'excl.other.congenital': 'Congenital conditions',
  'excl.other.consumables': 'Consumables',
  'wait.ped': 'Pre-existing diseases', 'wait.specific': 'Named diseases and procedures', 'wait.initial': 'Illness in the first days of cover', 'wait.maternity': 'Maternity',
  'wait.specific.cataract': 'Cataract', 'wait.specific.hernia': 'Hernia', 'wait.specific.joint_replacement': 'Joint replacement', 'wait.specific.hysterectomy': 'Hysterectomy', 'wait.specific.piles': 'Piles',
  'wait.specific.tonsil': 'Tonsil treatment',
  'limit.room_rent': 'Room rent limit', 'limit.icu': 'ICU charge limit',
  'sublimit.cardiac': 'Cardiac treatment limit', 'sublimit.joint_replacement': 'Joint replacement limit', 'sublimit.orthopaedic': 'Orthopaedic treatment limit', 'sublimit.cancer': 'Cancer treatment limit',
  'sublimit.renal': 'Kidney treatment limit', 'sublimit.ophthalmic': 'Eye treatment limit', 'sublimit.digestive': 'Digestive treatment limit', 'sublimit.neurology': 'Neurology treatment limit',
  'share.copay': 'Co-payment', 'share.copay_age': 'Co-payment by age', 'share.copay_zone': 'Co-payment by zone', 'share.deductible': 'Deductible', 'share.voluntary_copay': 'Voluntary co-payment',
  'admin.free_look': 'Free look period', 'admin.grace': 'Grace period to pay the renewal', 'admin.claim_intimation': 'Time to inform the insurer of a claim', 'admin.cashless': 'Cashless treatment',
  'admin.reimbursement_window': 'Reimbursement claim filing deadline', 'admin.portability': 'Portability to another insurer', 'admin.moratorium': 'Moratorium period', 'admin.nominee': 'Nominee',
});
export const LABELLED_TERM_KEYS = Object.freeze(Object.keys(TERM_LABEL));
const PER_TEXT = Object.freeze({ claim: ' per claim', year: ' per policy year', day: ' per day', policy: ' for the policy' });

const termValue = value => {
  const per = value.per ? PER_TEXT[value.per] : '';
  const shaped = FACT_SHAPE[value.kind]?.(value);
  if (shaped) { const text = formatFactValue(...shaped); return text === null ? null : `${text}${per}`; }
  if (value.kind === 'percent_of_si') return `${value.n / 100}% of the sum insured${per}`;
  if (value.kind === 'percent_of_claim') return `${value.n / 100}% of the claim${value.per === 'claim' ? '' : per}`;
  if (value.kind === 'months') return `${value.n} months${per}`;
  if (value.kind === 'text') return printable(value.text) ? value.text.trim() : null;
  return null;
};
const extras = (word, entries) => (entries.every(printable) ? entries.map(entry => ` ${word}: ${entry.trim().replace(/\.$/, '')}.`).join('') : null);

const termSentence = item => {
  if (!isTermKey(item.key) || !TERM_LABEL[item.key]) return null;
  const group = item.key.split('.')[0];
  if (!soundNumber(item.key, item.value) || (item.value.kind === 'text' && !soundText(item.key, item.value.text))) return null;
  const value = item.value.kind === 'none' ? '' : termValue(item.value);
  if (value === null) return null;
  let body = null;
  if (item.status === 'covered_after_wait' && value) body = `covered after ${value}`;
  else if (item.status === 'covered_with_limit' && value) body = group === 'cover' ? `covered up to ${value}` : value;
  else if (item.status === 'covered' && !value && group !== 'share') body = group === 'admin' ? 'available' : 'covered';
  else if (item.status === 'not_covered' && !value) body = group === 'admin' ? 'not available' : 'not covered';
  else if (item.status === 'optional_addon' && !value) body = 'only with an optional add-on';
  else if (item.status === null && value) body = value;
  const conditions = extras('Condition', item.conditions);
  const exceptions = extras('Exception', item.exceptions);
  if (body === null || conditions === null || exceptions === null) return null;
  return `${TERM_LABEL[item.key]}: ${singular(body)} (${factSourceName(SOURCE[item.sourceKind])}).${conditions}${exceptions}`;
};

const RULE_LABEL = Object.freeze({
  free_look_period: 'Free look period', grace_period_monthly: 'Grace period, monthly premium', grace_period_other: 'Grace period, other premium modes', moratorium_period: 'Moratorium period',
  cashless_decision_time: 'Cashless decision', discharge_authorisation_time: 'Discharge approval', portability_existing_insurer_reply: 'Portability, reply of the current insurer',
  portability_acquiring_insurer_decision: 'Portability, decision of the new insurer',
});
const ruleSentence = item => {
  if (item.status === 'not_covered') return item.value.kind === 'none' && TERM_LABEL[item.key] ? `${TERM_LABEL[item.key]}: listed as a standard exclusion in the policy wording.` : null;
  const rule = Object.hasOwn(IRDAI_PROCESS_RULES, item.key) ? IRDAI_PROCESS_RULES[item.key] : null;
  // The words come from the code-owned rule table, and only when the item still carries the same number.
  if (!rule || !RULE_LABEL[item.key] || item.value.kind !== rule.unit || item.value.n !== rule.value) return null;
  const unit = rule.value === 1 ? rule.unit.replace(/s$/, '') : rule.unit;
  return `${RULE_LABEL[item.key]}: ${rule.sense === 'regulator_minimum' ? 'at least' : 'at most'} ${rule.value} ${unit} from ${rule.startsFrom} (general IRDAI rule, not read from your policy).`;
};

const nameOf = (holdingId, tags) => tags.get(holdingId) ?? 'This policy';
const reasonSentence = (item, tags) => {
  const code = item.value.kind === 'text' ? item.value.text : '';
  // This reason speaks about a person, and no bundle item names one yet.
  if (code === 'MEMBER_NOT_COVERED' || `reason.${code.toLowerCase()}` !== item.key || !Object.hasOwn(REASON_SENTENCES, code)) return null;
  return REASON_SENTENCES[code].replace('{X}', nameOf(item.holdingId, tags));
};
const routeSentence = (item, all, tags) => {
  const legs = all.filter(entry => entry.key === 'route' && entry.slot === item.slot);
  const kind = item.value.kind === 'text' ? item.value.text : '';
  const legOf = n => legs.find(entry => entry.conditions[0] === `leg ${n} of ${legs.length}`);
  if (kind === 'cash' && legs.length === 1 && item.holdingId === null) return ROUTE_LINES.cash;
  if (kind === 'cover' && legs.length === 1 && legOf(1)) return ROUTE_LINES.cover.replace('{A}', tags.get(item.holdingId) ?? 'this policy');
  if (kind === 'cover_then_balance' && legs.length === 2 && legOf(1) && legOf(2) && tags.size > 1) {
    return ROUTE_LINES.cover_then_balance.replace('{A}', tags.get(legOf(1).holdingId)).replace('{B}', tags.get(legOf(2).holdingId));
  }
  return null;
};

/** One item as a sentence without its policy tag, or null. all: every bundle item (a route needs its other leg). */
export function renderBundleItem(item, { all = [item], tags = new Map() } = {}) {
  if (item.memberId !== null || item.basis !== null) return null;
  if (item.slot === 'schedule_facts') return factSentence(item);
  if (item.slot === 'policy_terms') return termSentence(item);
  if (item.slot === 'irdai_rules') return ruleSentence(item);
  if (item.slot !== 'insurer_process') return null;
  if (item.key === 'route') return routeSentence(item, all, tags);
  return item.key.startsWith('reason.') ? reasonSentence(item, tags) : factSentence(item);
}

/** lines: from validateBundlePick. tags: Map holdingId -> plan tag, needed for two or more policies. Returns { text, itemIds } or null. */
export function renderBundleAnswer({ bundle, lines, tags = new Map(), holdingIds }) {
  if (lines.length === 0 || (holdingIds.length > 1 && !holdingIds.every(id => tags.has(id)))) return null;
  const all = Object.values(bundle.slots).flatMap(slot => slot.items);
  const out = [];
  const seen = new Set();
  const itemIds = [];
  for (const line of lines) {
    let sentence; let holdingId; let connective = '';
    if (line.kind === 'not_read') {
      const name = topicName(ANSWER_TOPICS.find(entry => entry.id === line.topic)?.factKeys[0] ?? line.topic);
      if (name === 'this') return null;
      ({ holdingId } = line);
      sentence = `I have not read ${name} for this policy yet.`;
    } else {
      const item = all.find(entry => entry.id === line.itemId);
      sentence = item ? renderBundleItem(item, { all, tags }) : null;
      if (sentence === null) return null;
      ({ holdingId } = item);
      itemIds.push(item.id);
      if (line.connective !== null) connective = CONNECTIVE_TEXT[line.connective];
      if (item.key === 'route' || item.key.startsWith('reason.')) holdingId = null;
    }
    const tagged = holdingIds.length > 1 && holdingId !== null ? `${tags.get(holdingId)}: ${sentence}` : sentence;
    if (seen.has(tagged)) continue;
    seen.add(tagged);
    out.push({ connective, tagged });
  }
  // Joining words are the first thing to go when space is short; a fact never is.
  const joined = out.map(({ connective, tagged }) => `${connective}${tagged}`).join('\n');
  const text = joined.length > BUNDLE_TEXT_MAX ? out.map(({ tagged }) => tagged).join('\n') : joined;
  return text.length > BUNDLE_TEXT_MAX ? null : { text, itemIds };
}
