// Pure rules of the bundle answer (EB-B4, #849): which items may be offered, and what a model pick is allowed to become.
// The model only orders ids. Anything outside the offer nulls the whole answer, because null keeps today's answer.
import { BUNDLE_FAILED_REASONS } from '../../contracts/evidence-bundle.js';
import { POLICY_FACT_KEYS, getPolicyFactKey } from '../../contracts/policy-facts.js';
import { TERM_KEYS, termKeyFor } from '../../contracts/policy-terms.js';
import { ADDRESS_WORDS, RELATION_WORDS } from '../household-reasoning/member-resolve.js';
import * as form from '../policy-record/question-form.js';

export const BUNDLE_PICK_MAX = 24;
export const BUNDLE_CONNECTIVES = Object.freeze(['also', 'separately']);

// Keys that qualify each other. An answer that shows one member of a topic always shows every held member of it.
const topic = (id, factKeys, termKeys) => Object.freeze({ id, factKeys: Object.freeze(factKeys), termKeys: Object.freeze(termKeys) });
export const ANSWER_TOPICS = Object.freeze([
  topic('room', ['room_rent_limit', 'room_rent_text', 'room_category', 'room_rent_proportional'], ['limit.room_rent']),
  topic('icu', ['icu_limit', 'icu_limit_text'], ['limit.icu']),
  topic('copay', ['copay_percent', 'copay_zone_percent', 'zone'], ['share.copay', 'share.copay_age', 'share.copay_zone', 'share.voluntary_copay']),
  topic('maternity', ['maternity_covered', 'waiting_maternity'], ['cover.maternity', 'wait.maternity', 'excl.18']),
  topic('bonus', ['ncb_tier', 'ncb_max', 'ncb_current', 'loyalty_bonus', 'ncb_on_claim', 'ncb_reduction_percent'], ['cover.bonus']),
  topic('restoration', ['restoration_available', 'clause_restoration'], ['cover.restoration']),
  topic('cashless', ['network_type', 'cashless_non_network', 'pre_authorisation_required'], ['admin.cashless']),
  topic('pre_post', ['pre_hospitalisation_days', 'post_hospitalisation_days'], ['cover.pre_hosp', 'cover.post_hosp']),
  topic('claim_time', ['claim_intimation_window', 'claim_submission_deadline'], ['admin.claim_intimation', 'admin.reimbursement_window']),
  topic('ayush', ['clause_ayush'], ['cover.ayush', 'excl.13']),
  topic('mental', ['mental_health_covered'], ['cover.mental_illness', 'excl.12']),
  topic('modern', [], ['cover.modern_treatment', 'excl.16']),
  topic('domiciliary', [], ['cover.domiciliary', 'excl.05']),
  topic('joint', [], ['wait.specific.joint_replacement', 'sublimit.joint_replacement', 'sublimit.orthopaedic']),
  topic('eye', [], ['wait.specific.cataract', 'sublimit.ophthalmic', 'excl.15']),
]);
const TOPIC_BY_KEY = new Map(ANSWER_TOPICS.flatMap(entry => [...entry.factKeys, ...entry.termKeys].map(key => [key, entry.id])));

/** The topic of a fact key or term key. A key outside the table shares a topic only with the term it maps to. */
export function topicOfKey(key) {
  if (key === null) return null;
  const known = TOPIC_BY_KEY.get(key);
  if (known) return known;
  if (key === 'route' || key.startsWith('reason.')) return 'claim_route';
  const termKey = getPolicyFactKey(key) ? termKeyFor(key, '')?.termKey : null;
  return termKey ? TOPIC_BY_KEY.get(termKey) ?? termKey : key;
}

/** The topic of an item. A general regulator rule is its own topic: it is a note, never a limit of this policy, and code never adds one. */
export const topicOfItem = item => (item.slot === 'irdai_rules' && item.holdingId === null ? `rule:${item.key}` : topicOfKey(item.key));

// Directed: the left topic is misleading without the right keys, but not the other way round. One step only, so an answer never pulls in the whole policy.
const keysOfTopic = id => { const entry = ANSWER_TOPICS.find(item => item.id === id); return [...entry.factKeys, ...entry.termKeys]; };
const withTerm = key => { const term = getPolicyFactKey(key) ? termKeyFor(key, '')?.termKey : null; return term ? [key, term] : [key]; };
const WAIT_TOPICS = [...POLICY_FACT_KEYS.map(entry => entry.key).filter(key => key.startsWith('waiting_')), ...TERM_KEYS.filter(key => key.startsWith('wait.'))].map(topicOfKey);
const qualified = new Map();
const qualify = (topicId, keys) => qualified.set(topicId, Object.freeze([...new Set([...(qualified.get(topicId) ?? []), ...keys.flatMap(withTerm)])]));
qualify(topicOfKey('sum_insured'), ['deductible', 'copay_percent', 'copay_zone_percent', 'sub_limit', 'si_basis']);
qualify('icu', ['room_rent_proportional']);
qualify('room', ['sub_limit']);
qualify('copay', ['deductible']);
qualify(topicOfKey('deductible'), keysOfTopic('copay'));
for (const id of [topicOfKey('ambulance_limit'), 'maternity', 'ayush']) qualify(id, ['sub_limit']);
for (const id of new Set(WAIT_TOPICS)) qualify(id, ['continuous_coverage_since']);
export const QUALIFIED_BY = Object.freeze(Object.fromEntries(qualified));

// Keys whose name says limit, share or wait and that change no other answer here. tests/bundle-answer-pick-b4.test.mjs fails on a key in neither place.
export const STANDALONE_KEYS = Object.freeze(['sublimit.cardiac', 'sublimit.cancer', 'sublimit.renal', 'sublimit.digestive', 'sublimit.neurology',
  'claim_ped_wait_band', 'claim_maternity_wait_band', 'claim_room_limit_applies', 'claim_top_up_deductible']);

/** The keys that must be shown with these topics when the policy holds them. */
export const qualifierKeys = topics => new Set([...topics].flatMap(id => QUALIFIED_BY[id] ?? []));

/** The asked keys, every key of their topics and one step of QUALIFIED_BY, so a held limit is in the bundle even when the question did not name it. */
export function expandAsk(factKeys) {
  const topics = new Set(factKeys.map(topicOfKey));
  const rows = ANSWER_TOPICS.filter(entry => topics.has(entry.id));
  const extra = [...qualifierKeys(topics)];
  return {
    factKeys: [...new Set([...factKeys, ...rows.flatMap(entry => entry.factKeys), ...extra.filter(key => getPolicyFactKey(key))])],
    termKeys: [...new Set([...rows.flatMap(entry => entry.termKeys), ...extra.filter(key => !getPolicyFactKey(key))])],
  };
}

// A question about a person gets a member answer or today's answer, never a policy-wide fact. Every doubt here counts as a person.
const wordsOf = value => (typeof value === 'string' ? [value] : Array.isArray(value) ? value.flatMap(wordsOf) : Object.values(value).flatMap(wordsOf));
const FAMILY = [...new Set([
  ...wordsOf([...RELATION_WORDS, ...ADDRESS_WORDS].map(entry => entry.words)), ...wordsOf([form.RELATION_WORDS, form.MULTI_MEMBER_WORDS, form.OTHER_PERSON_WORDS, form.ADDRESS_WORDS]),
  'child', 'children', 'kid', 'baby', 'babies', 'newborn', 'infant', 'toddler', 'parent', 'spouse', 'sibling', 'wives', 'partner', 'fiance', 'fiancee', 'nephew', 'niece', 'grandparent', 'grandchild', 'grandchildren',
  'step[\\s-]*(?:mother|father|mom|mum|dad|son|daughter|brother|sister|child|children|parent)', '(?:mothers|fathers|sons|daughters|brothers|sisters|parents)[\\s-]*in[\\s-]*law',
  'dadi', 'dada', 'nani', 'nana', 'bacche', 'bachche', 'baccha', 'bachcha', 'bachhe', 'bachha', 'bacchi', 'bachchi', 'bacho', 'baccho', 'bachcho', 'bachon', 'bacchon', 'bachchon', 'beta', 'bete', 'beton', 'beti', 'betiyon', 'ladke',
  'pati', 'patni', 'biwi', 'saas', 'sasur', 'bhai', 'behen', 'bahen', 'behan', 'maa', 'mummy', 'papa', 'pitaji', 'mataji', 'appa', 'chacha', 'chachi', 'mama', 'mami', 'mausi', 'bua', 'bhabhi', 'jija', 'bahu', 'damad', 'pota', 'poti',
])];
const PEOPLE = [...wordsOf(form.ALL_MEMBER_PHRASES), 'he', 'she', 'his', 'her', 'him', 'hers', 'himself', 'herself', 'they', 'them', 'their', 'theirs', 'themselves', 'uska', 'uski', 'uske', 'unka', 'unki', 'unke', 'usko', 'unko',
  'iska', 'iski', 'iske', 'inka', 'inki', 'inke', 'member', 'insured', 'person', 'people', 'someone', 'anyone', 'dependant', 'dependent', 'senior', 'elderly', 'aged', 'years?[\\s-]*old'];
// "sum insured" is a policy value, "the insured" is a person.
const personSource = word => (word === 'insured' ? '(?<!sum[\\s-]*)insured' : word.replace(/ /g, '[\\s-]+'));
const PERSON = new RegExp(`(?<![\\p{L}\\p{N}])(?:${[...FAMILY, ...PEOPLE].map(personSource).join('|')})(?:e?s)?(?:'s?)?(?![\\p{L}\\p{N}])`, 'u');
const POSSESSIVE_THINGS = new Set(['what', 'that', 'it', 'policy', 'plan', 'insurer', 'company', 'hospital', 'today', 'year']);
const FAMILY_WORDS = FAMILY.filter(word => /^[a-z]{4,}$/.test(word));
const VOCABULARY = new Set(wordsOf([form.TOPIC_PHRASES, form.COVERAGE_TOPIC_PHRASES, Object.keys(form.ITEM_PHRASES), form.ASK_CUES, form.COVERAGE_ASK_CUES, form.FULL_ASK_WORDS, form.AMOUNT_WORDS, form.FILLER_WORDS,
  form.NEGATION_WORDS, form.NEGATION_SIGNAL_WORDS, form.NEGATION_SIGNAL_PHRASES, form.HOLDING_ALL_PHRASES, form.HOLDING_NAMED_WORDS, Object.keys(form.WAIT_CONDITION_BY_PHRASE)]).flatMap(phrase => phrase.toLowerCase().match(/[a-z]+/g) ?? []));
const plain = text => String(text).normalize('NFKC').toLowerCase().normalize('NFD').replace(/[\p{M}\p{Cf}]/gu, '').replace(/[\u2018\u2019\u02bc\u2032`\u00b4]/g, "'");
// One wrong, missing, extra or swapped letter.
const oneEdit = (a, b) => {
  if (Math.abs(a.length - b.length) > 1 || a === b) return false;
  let start = 0; while (start < Math.min(a.length, b.length) && a[start] === b[start]) start += 1;
  const restA = a.slice(start); const restB = b.slice(start);
  return restA.slice(1) === restB.slice(1) || restA.slice(1) === restB || restA === restB.slice(1)
    || (restA.length > 1 && restA[0] === restB[1] && restA[1] === restB[0] && restA.slice(2) === restB.slice(2));
};

/** True when the text may be about a person, by a family word, a pronoun, a member word, a possessive, a near miss of a family word, or a script this list cannot read. */
export function namesPerson(text) {
  // Marks are removed only after this check, or a Hindi word would lose its vowels and still not be read.
  if (/[^\p{Script=Latin}\P{L}]/u.test(String(text).normalize('NFKC'))) return true;
  const said = plain(text);
  if (PERSON.test(said)) return true;
  for (const [, before] of said.matchAll(/([\p{L}\p{N}]+)(?:'s|s')(?![\p{L}\p{N}])/gu)) if (!POSSESSIVE_THINGS.has(before)) return true;
  return (said.match(/[a-z]{5,}/g) ?? []).some(word => !VOCABULARY.has(word) && [word, word.replace(/s$/, '')].some(tried => FAMILY_WORDS.some(known => oneEdit(tried, known))));
}

// Every word a plain value question on these topics needs. One other word (a name, an age, a hospital, a condition) may change who or what is asked,
// so it keeps today's answer. Widen this list only from refusals counted in the log; never add a word that can mean a person.
const ASK_WORDS = new Set(`a an the my our mine your this that it its i we me is are was be am do does did have has had get gets got
  what whats which how much many when where tell show give explain please pls hi hello and or also of in on for from to per under with by at as
  mera meri mere hamara hamari hamare mujhe humein kya hai hain ho kitna kitni kitne kaisa kaise ka ki ke ko mein me par aur batao bataiye bata do dikhao
  policy policies plan plans insurance health cover coverage schedule insurer company insurers
  limit limits cap caps capping maximum max minimum amount value number percent percentage rate total current currently now allowed eligible day days daily year yearly annual
  room rooms rent category type charge charges icu intensive care unit proportionate proportional deduction deductions
  copay copayment co pay payment pays share zone voluntary deductible sum insured
  bonus no claim claims cumulative ncb loyalty restoration restore restored refill recharge benefit
  cashless treatment network non hospital hospitals pre authorisation authorization process work works`.split(/\s+/));

/** True when a question holds a word outside ASK_WORDS and the shown policy names, or any digit: this path cannot tell what that word changes. */
export function hasUnknownWord(text, tags = []) {
  const said = plain(text);
  // "no" is known only inside "no claim": anywhere else it denies something.
  if (/\p{N}/u.test(said) || /\bno\b(?![\s-]+claims?\b)/.test(said)) return true;
  const named = new Set(tags.flatMap(tag => plain(tag).match(/\p{L}+/gu) ?? []));
  return (said.replace(/'s(?![\p{L}])/gu, '').match(/\p{L}+/gu) ?? []).some(word => !ASK_WORDS.has(word) && !named.has(word));
}

// A yes/no question wants a verdict, and this path writes facts only. Same openers as the ones chat-v1-service.js keeps inside one block (not importable).
const YES_NO_OPENER = /^(?:is|are|was|were|will|would|does|do|did|can|could|shall|should|am|has|have|may|kya|isn't|aren't|won't|doesn't|don't|can't|if|whether)\b/;
const LEAD_IN = /^(?:(?:and|so|but|also|then|now|please|pls|hi|hello|hey|ok|okay|well|tell me|aur|to|toh|phir|acha|achha)\s+)+/;
const YES_NO_END = /(?:\bkya|\bya nahi|\bya nahin|\bor not|\bright|\bcorrect|\byes or no|\bisn't it|\bna)$/;
const YES_NO_INSIDE = /\b(?:milega|milegi|sakta|sakte|sakti|hoga kya|whether|yes or no)\b/;
const ALLOW_WORD = /\b(?:allowed|permitted|possible|eligible|entitled|covered|available|applicable|payable|milta|milti|milte)\b/;
const VALUE_WORD = /\b(?:what|whats|how|which|when|where|who|kitna|kitni|kitne|kab|kaun|kaunsa|konsa|kya)\b/;

/** True when any sentence or clause of the text reads as a yes/no question. */
export function yesNoShape(text) {
  const said = plain(text);
  // "copay hai" asks whether, "copay kitna hai" asks how much.
  if (/\bhain?[\s?.!]*$/.test(said) && !VALUE_WORD.test(said)) return true;
  if (YES_NO_INSIDE.test(said) || (ALLOW_WORD.test(said) && !VALUE_WORD.test(said))) return true;
  return said.split(/[.?!,;:\n()"]+|\s[-\u2013\u2014]\s/).map(part => part.trim().replace(LEAD_IN, '')).some(part => YES_NO_OPENER.test(part) || YES_NO_END.test(part));
}

const ALLOWED_TRUST = new Set(['extracted_unverified', 'user_confirmed', 'reviewed', 'regulator_standard']);
const BLOCKING_GAPS = new Set(['conflicting', 'unreadable', 'uncited', 'truncated', ...BUNDLE_FAILED_REASONS]);
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const hasExactly = (value, keys) => isRecord(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const no = code => Object.freeze({ ok: false, code, lines: Object.freeze([]), dropped: 0, added: 0 });

/** null when the item may show for this ask, else the closed code of the first rule it breaks. */
export function itemRefusal(item, { holdingIds, memberNamed, memberIds }) {
  // Only a general regulator rule and a cash route belong to no policy.
  if (item.holdingId === null) {
    const general = item.slot === 'irdai_rules' || (item.slot === 'insurer_process' && item.key === 'route');
    if (!general) return 'wrong_holding';
  } else if (!holdingIds.includes(item.holdingId)) return 'wrong_holding';
  if (memberNamed ? item.memberId === null || !memberIds.includes(item.memberId) : item.memberId !== null) return 'wrong_member';
  return ALLOWED_TRUST.has(item.trust) ? null : 'untrusted';
}

/**
 * offered: Map alias -> item id. ask: { holdingIds, memberNamed, memberIds, askedKeys, namedKeys }.
 * Returns { ok, code, lines: [{ kind: 'item', itemId, connective } | { kind: 'not_read', holdingId, topic }], dropped, added }.
 */
export function validateBundlePick({ bundle, offered, pick, ask }) {
  if (!hasExactly(pick, ['status', 'lines']) || !Array.isArray(pick.lines)) return no('bad_shape');
  if (pick.status !== 'extracted_unverified') return no('model_unknown');
  if (pick.lines.length === 0) return no('empty');
  if (pick.lines.length > BUNDLE_PICK_MAX) return no('bad_shape');
  const items = Object.values(bundle.slots).flatMap(slot => slot.items);
  const byId = new Map(items.map(item => [item.id, item]));
  const picked = [];
  let dropped = 0;
  for (const line of pick.lines) {
    if (!hasExactly(line, ['item', 'connective'])) return no('bad_shape');
    if (line.connective !== null && !BUNDLE_CONNECTIVES.includes(line.connective)) return no('bad_connective');
    const item = typeof line.item === 'string' && offered.has(line.item) ? byId.get(offered.get(line.item)) : undefined;
    if (!item) return no('unoffered_id');
    const refusal = itemRefusal(item, ask);
    if (refusal !== null) return no(refusal);
    if (picked.some(entry => entry.item === item)) dropped += 1;
    else picked.push({ item, connective: line.connective });
  }

  // Asked topics in the order the model first touched them, then the topics the person named that the model left out.
  const askedTopics = new Set([...ask.askedKeys, ...ask.namedKeys].map(topicOfKey));
  const topics = [...new Set(picked.map(entry => topicOfItem(entry.item)))].filter(id => askedTopics.has(id));
  if (topics.length === 0) return no('off_topic');
  const heldTopics = new Set(items.map(topicOfItem));
  for (const key of ask.namedKeys) {
    const id = topicOfKey(key);
    if (heldTopics.has(id) && !topics.includes(id)) topics.push(id);
  }
  const qualifiers = qualifierKeys(topics);
  const qualifies = item => item.holdingId !== null && qualifiers.has(item.key) && !topics.includes(topicOfItem(item));
  if (!picked.every(({ item }) => topics.includes(topicOfItem(item)) || qualifies(item))) return no('off_topic');
  // A reading that exists but cannot be shown could be the limit that changes the answer.
  for (const gap of bundle.gaps) {
    if (BLOCKING_GAPS.has(gap.reason) && (gap.key === null || topics.includes(topicOfKey(gap.key)) || qualifiers.has(gap.key))) return no('blocked_gap');
  }

  const lines = [];
  let added = 0;
  // One group shows every held item of it for every policy, the model's picks first, and says which policy has none.
  const groups = [...topics.map(id => ({ members: items.filter(item => topicOfItem(item) === id), id, perPolicy: id !== 'claim_route' })),
    ...[...new Set(items.filter(qualifies).map(item => item.key))].map(key => ({ members: items.filter(item => qualifies(item) && item.key === key), id: key, perPolicy: true }))];
  for (const { members, id, perPolicy } of groups) {
    const chosen = picked.filter(entry => members.includes(entry.item));
    const chosenHoldings = [...new Set(chosen.map(entry => entry.item.holdingId))];
    const holdingOrder = [...chosenHoldings, ...[null, ...ask.holdingIds].filter(holdingId => !chosenHoldings.includes(holdingId))];
    for (const holdingId of holdingOrder) {
      const first = chosen.filter(entry => entry.item.holdingId === holdingId);
      const rest = members.filter(item => item.holdingId === holdingId && !first.some(entry => entry.item === item));
      for (const { item, connective } of first) lines.push({ kind: 'item', itemId: item.id, connective: lines.length === 0 ? null : connective });
      for (const item of rest) {
        const refusal = itemRefusal(item, ask);
        if (refusal !== null) return no(refusal);
        added += 1;
        lines.push({ kind: 'item', itemId: item.id, connective: null });
      }
      if (perPolicy && members.some(item => item.holdingId !== null) && holdingId !== null && ask.holdingIds.length > 1 && first.length + rest.length === 0) {
        // The table names its own topics; any other topic is named by its key.
        lines.push({ kind: 'not_read', holdingId, topic: ANSWER_TOPICS.some(entry => entry.id === id) ? id : members[0].key });
      }
    }
  }
  return Object.freeze({ ok: true, code: 'ok', lines: Object.freeze(lines), dropped, added });
}
