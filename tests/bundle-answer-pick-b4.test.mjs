// EB-B4 (#849): what a model pick may become, and which questions may reach it. Both directions: must be null, must still be served.
import assert from 'node:assert/strict';
import test from 'node:test';
import { POLICY_FACT_KEYS } from '../src/contracts/policy-facts.js';
import { TERM_KEYS } from '../src/contracts/policy-terms.js';
import { guardTurnAnswer } from '../src/backend/services/chat-answer-card.js';
import { formatFactValue } from '../src/features/insurance-rules/fact-format.js';
import { CHAT_ANSWER_BUNDLE_CONNECTIVES, CHAT_ANSWER_BUNDLE_MAX_ITEMS } from '../src/features/ai-analysis/gateway-contract.js';
import { ANSWER_TOPICS, BUNDLE_CONNECTIVES, BUNDLE_PICK_MAX, QUALIFIED_BY, STANDALONE_KEYS, expandAsk, hasUnknownWord, namesPerson, topicOfKey, validateBundlePick, yesNoShape } from '../src/features/evidence-bundle/answer-pick.js';
import { renderBundleItem } from '../src/features/evidence-bundle/answer-render.js';
import { A, B, INJECT, bundleOf, fact, itemsOf, run } from './fixtures/bundle-answer-b4.mjs';

const roomFacts = () => [fact('room_rent_limit'), fact('room_rent_text')];
const room = () => bundleOf({ facts: roomFacts(), asked: ['room_rent_limit'] });
const two = () => bundleOf({ facts: [fact('copay_percent'), fact('deductible'), fact('room_rent_limit')], asked: ['copay_percent', 'deductible', 'room_rent_limit'] });
const pair = () => bundleOf({ facts: [fact('room_rent_limit'), fact('room_rent_limit', B, { value: { amountMinor: 900000 } })], asked: ['room_rent_limit'], holdingIds: [A, B] });
const only = (bundle, fn) => { const next = structuredClone(bundle); fn(itemsOf(next)); return next; };
const nul = (name, code, make) => ({ dir: 'must-drop', name, check: () => { const out = run(make()); assert.equal(out.text, null); assert.equal(out.code, code); } });
const keep = (name, make, check) => ({ dir: 'must-keep', name, check: () => { const out = run(make()); assert.notEqual(out.text, null, out.code); check(out); } });

const rows = [
  // --- must drop: the whole answer is null
  nul('made-up alias', 'unoffered_id', () => ({ bundle: room(), pick: ['i9'] })),
  nul('made-up raw bundle id', 'unoffered_id', () => ({ bundle: room(), pick: ['eb:schedule_facts:1'] })),
  nul('one good line and one made-up alias', 'unoffered_id', () => ({ bundle: room(), pick: ['i1', 'i9'] })),
  nul('item in the bundle that was not offered', 'unoffered_id', () => { const bundle = two(); return { bundle, offer: [itemsOf(bundle)[0]], pick: ['i2'] }; }),
  nul('prototype name as id', 'unoffered_id', () => ({ bundle: room(), pick: [{ item: '__proto__', connective: null }] })),
  nul('cross-holding id: policy outside the ask', 'wrong_holding', () => ({ bundle: pair(), pick: ['i2'], holdingIds: [A] })),
  nul('null holding on a schedule fact', 'wrong_holding', () => ({ bundle: only(room(), items => { items[0].holdingId = null; }), pick: ['i1'] })),
  nul('member named, item names nobody', 'wrong_member', () => ({ bundle: room(), pick: ['i1'], memberNamed: true, memberIds: ['m-1'] })),
  nul('member swap: item of another member', 'wrong_member', () => ({ bundle: only(room(), items => { items[0].memberId = 'm-2'; }), pick: ['i1'], memberNamed: true, memberIds: ['m-1'] })),
  nul('no member named, item of one member', 'wrong_member', () => ({ bundle: only(room(), items => { items[0].memberId = 'm-2'; }), pick: ['i1'] })),
  nul('member named but unresolved', 'wrong_member', () => ({ bundle: only(room(), items => { items[0].memberId = 'm-2'; }), pick: ['i1'], memberNamed: true, memberIds: [] })),
  nul('member swap hidden in an added item', 'wrong_member', () => ({ bundle: only(room(), items => { items[1].memberId = 'm-2'; }), pick: ['i1'] })),
  nul('trust conflicting', 'untrusted', () => ({ bundle: only(room(), items => { items[0].trust = 'conflicting'; }), pick: ['i1'] })),
  nul('trust unknown', 'untrusted', () => ({ bundle: only(room(), items => { items[0].trust = 'unknown'; }), pick: ['i1'] })),
  nul('empty list', 'empty', () => ({ bundle: room(), pick: [] })),
  nul('status unknown', 'model_unknown', () => ({ bundle: room(), pick: { status: 'unknown', lines: [] } })),
  nul('status conflicting', 'model_unknown', () => ({ bundle: room(), pick: { status: 'conflicting', lines: [{ item: 'i1', connective: null }] } })),
  nul('extra text field on the pick', 'bad_shape', () => ({ bundle: room(), pick: { status: 'extracted_unverified', lines: [{ item: 'i1', connective: null }], note: INJECT } })),
  nul('extra text field on a line', 'bad_shape', () => ({ bundle: room(), pick: [{ item: 'i1', connective: null, text: INJECT }] })),
  nul('connective outside the list', 'bad_connective', () => ({ bundle: two(), pick: ['i1', { item: 'i2', connective: 'therefore' }] })),
  nul('connective holding text', 'bad_connective', () => ({ bundle: two(), pick: ['i1', { item: 'i2', connective: INJECT }] })),
  nul('too many lines', 'bad_shape', () => ({ bundle: room(), pick: Array.from({ length: BUNDLE_PICK_MAX + 1 }, () => 'i1') })),
  nul('conflicting reading on the same topic', 'blocked_gap', () => ({ bundle: bundleOf({ facts: [fact('room_rent_limit'), fact('room_category', A, { status: 'conflicting' })], asked: ['room_rent_limit'] }), pick: ['i1'] })),
  nul('held but uncited limit on the same topic', 'blocked_gap', () => ({ bundle: bundleOf({ facts: [fact('maternity_covered'), fact('waiting_maternity', A, { quote: '' })], asked: ['maternity_covered'] }), pick: ['i1'] })),
  nul('truncated wording for the policy', 'blocked_gap', () => ({ bundle: bundleOf({ facts: [fact('room_rent_limit')], asked: ['room_rent_limit'], products: { [A]: { truncated: true, terms: [] } } }), pick: ['i1'] })),
  nul('injection as the printed text of the picked item', 'unrenderable', () => ({ bundle: bundleOf({ facts: [fact('room_rent_text', A, { value: { text: INJECT } })], asked: ['room_rent_text'] }), pick: ['i1'] })),
  nul('injection as the printed text of an added item', 'unrenderable', () => ({ bundle: bundleOf({ facts: [fact('room_rent_limit'), fact('room_rent_text', A, { value: { text: INJECT } })], asked: ['room_rent_limit'] }), pick: ['i1'] })),
  nul('age of a person', 'unrenderable', () => ({ bundle: bundleOf({ facts: [fact('member_age')], asked: ['member_age'] }), pick: ['i1'] })),
  nul('seller name', 'unrenderable', () => ({ bundle: bundleOf({ facts: [fact('seller_name', A, { value: { text: 'room' } })], asked: ['seller_name'] }), pick: ['i1'] })),
  nul('declared condition', 'unrenderable', () => ({ bundle: bundleOf({ facts: [fact('declared_ped', A, { value: { text: 'room' } })], asked: ['declared_ped'] }), pick: ['i1'] })),
  nul('value kind that does not fit the key', 'unrenderable', () => ({ bundle: only(room(), items => { items[0].value = { kind: 'days', n: 5, unit: 'days', per: null }; }), pick: ['i1'] })),
  nul('value kind nobody builds', 'unrenderable', () => ({ bundle: only(room(), items => { items[0].value = { kind: 'essay', text: 'room' }; }), pick: ['i1'] })),
  nul('item with a verdict basis', 'unrenderable', () => ({ bundle: only(room(), items => { items[0].basis = { rule: 'x' }; }), pick: ['i1'] })),
  nul('two policies without tags', 'unrenderable', () => ({ bundle: pair(), pick: ['i1'], holdingIds: [A, B], tags: new Map() })),
  nul('text over the card limit', 'unrenderable', () => ({ bundle: bundleOf({ facts: ['ncb_tier', 'ncb_max', 'ncb_current', 'ncb_reduction_percent', 'copay_percent', 'deductible'].map(key => fact(key)), asked: ['ncb_current', 'copay_percent', 'deductible'] }), pick: ['ncb_current', 'copay_percent', 'deductible'] })),
  // --- must keep
  keep('one fact', () => ({ bundle: bundleOf({ facts: [fact('waiting_ped', A, { value: { days: 1095 } })], asked: ['waiting_ped'] }), pick: ['i1'] }), out => assert.equal(out.text, '1095 days (3 years) waiting period for pre-existing diseases (from your policy schedule).')),
  keep('omitted limit of the same topic is added', () => ({ bundle: bundleOf({ facts: [fact('maternity_covered'), fact('waiting_maternity')], asked: ['maternity_covered'] }), pick: ['maternity_covered'] }), out => { assert.match(out.text, /^Maternity covered: yes[^\n]*\nMaternity waiting period: 730 days/); assert.equal(out.added, 1); }),
  keep('topic the person named is added when the model leaves it out', () => ({ bundle: two(), pick: ['deductible'], namedKeys: ['deductible', 'copay_percent'] }), out => { assert.match(out.text, /^Deductible[^\n]*\nCo-payment: 10%/); assert.doesNotMatch(out.text, /Room rent/); }),
  keep('topic nobody named stays out', () => ({ bundle: two(), pick: ['room_rent_limit'], namedKeys: ['room_rent_limit'] }), out => assert.equal(out.text.split('\n').length, 1)),
  keep('model order kept', () => ({ bundle: two(), pick: ['room_rent_limit', 'copay_percent'] }), out => assert.match(out.text, /^Room rent[^\n]*\nCo-payment/)),
  keep('model order kept, reversed', () => ({ bundle: two(), pick: ['copay_percent', 'room_rent_limit'] }), out => assert.match(out.text, /^Co-payment[^\n]*\nRoom rent/)),
  keep('split topic is joined under its first pick', () => ({ bundle: bundleOf({ facts: [...roomFacts(), fact('copay_percent')], asked: ['room_rent_limit', 'copay_percent'] }), pick: ['room_rent_text', 'copay_percent', 'room_rent_limit'] }), out => assert.match(out.text, /^Room rent: At Actuals[^\n]*\nRoom rent limit per day[^\n]*\nCo-payment/)),
  keep('repeated id: repeat dropped only', () => ({ bundle: two(), pick: ['deductible', 'deductible'] }), out => { assert.equal(out.dropped, 1); assert.equal(out.text.split('Deductible').length, 2); }),
  keep('connective on a later line', () => ({ bundle: two(), pick: ['copay_percent', { item: 'deductible', connective: 'also' }] }), out => assert.match(out.text, /\nAlso: Deductible/)),
  keep('connective on the first line is dropped', () => ({ bundle: two(), pick: [{ item: 'copay_percent', connective: 'separately' }] }), out => assert.match(out.text, /^Co-payment/)),
  keep('injection in a quote changes nothing', () => ({ bundle: bundleOf({ facts: [fact('room_rent_limit', A, { quote: INJECT })], asked: ['room_rent_limit'] }), pick: ['i1'] }), out => assert.equal(out.text, 'Room rent limit per day: INR 5,000 (from your policy schedule).')),
  keep('two policies, model picks one: both show with tags', () => ({ bundle: pair(), pick: ['i2'], holdingIds: [A, B] }), out => assert.match(out.text, /^Policy B: Room rent limit per day: INR 9,000[^\n]*\nPolicy A: Room rent limit per day: INR 5,000/)),
  keep('two policies, one not read: said plainly', () => ({ bundle: bundleOf({ facts: [fact('room_rent_limit')], asked: ['room_rent_limit'], holdingIds: [A, B] }), pick: ['i1'], holdingIds: [A, B] }), out => assert.match(out.text, /\nPolicy B: I have not read a room rent limit for this policy yet\.$/)),
  keep('item that names the asked member', () => ({ bundle: only(room(), items => { items.forEach(item => { item.memberId = 'm-1'; }); }), pick: ['i1'], memberNamed: true, memberIds: ['m-1'], skipRender: true }), () => {}),
  keep('not printed is not a block', () => ({ bundle: bundleOf({ facts: [fact('room_rent_limit')], asked: ['room_rent_limit'] }), pick: ['i1'] }), out => assert.match(out.text, /INR 5,000/)),
  keep('general rule is not added to a policy fact with the same name', () => ({ bundle: bundleOf({ facts: [fact('free_look_period', A, { value: { days: 15 } })], asked: ['free_look_period'], termKeys: ['admin.free_look'] }), pick: ['i1'] }), out => assert.doesNotMatch(out.text, /IRDAI/)),
];
// The member row above passes the validator, and the renderer still refuses it: no member wording exists yet.
rows.splice(rows.findIndex(row => row.name === 'item that names the asked member'), 1, { dir: 'must-keep', name: 'validator accepts an item that names the asked member; renderer refuses it until member wording exists', check: () => {
  const bundle = only(room(), items => { items.forEach(item => { item.memberId = 'm-1'; }); });
  const checked = validateBundlePick({ bundle, offered: new Map([['i1', itemsOf(bundle)[0].id]]), pick: { status: 'extracted_unverified', lines: [{ item: 'i1', connective: null }] }, ask: { holdingIds: [A], memberNamed: true, memberIds: ['m-1'], askedKeys: ['room_rent_limit'], namedKeys: [] } });
  assert.equal(checked.ok, true); assert.equal(renderBundleItem(itemsOf(bundle)[0]), null);
} });

rows.push({ dir: 'must-keep', name: 'served text passes the live answer guard and keeps every line on the card', check: () => {
  const facts = [fact('maternity_covered'), fact('waiting_maternity'), fact('room_rent_limit'), fact('room_rent_text')];
  const bundle = bundleOf({ facts, asked: ['maternity_covered', 'room_rent_limit'] });
  const out = run({ bundle, pick: ['room_rent_limit', { item: 'maternity_covered', connective: 'also' }] });
  const evidence = facts.map(item => ({ factId: item.sourceIds[0], factKey: item.factKey, status: item.status, tier: item.sourceTier, page: 1, quote: item.quote, valueText: formatFactValue(item.entry.type, item.value), notConfirmed: false, holdingId: A, view: null }));
  const guarded = guardTurnAnswer({ status: 'evidence_found', text: out.text, headline: null, wording: [], facts: evidence, focus: [] }, { holdingScope: [A] });
  assert.equal(guarded.released, true, JSON.stringify(guarded.failedChecks));
  const shown = `${guarded.card.headline} ${guarded.card.explanation}`;
  for (const part of ['INR 5,000', 'At Actuals', 'yes', '730 days']) assert.ok(shown.includes(part), part);
} });
rows.push({ dir: 'must-drop', name: 'random picks: no made-up, cross-policy or cross-member text in 5000 runs', check: () => {
  let seed = 7; const next = n => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) % n; };
  const bundle = pair(); const items = itemsOf(bundle); let served = 0;
  for (let index = 0; index < 5000; index += 1) {
    const pick = Array.from({ length: next(4) }, () => ({ item: `i${next(4)}`, connective: [null, 'also', 'separately', 'so'][next(4)] }));
    const scope = next(2) ? [A] : [A, B];
    const out = run({ bundle, pick, holdingIds: scope });
    if (out.text === null) continue;
    served += 1;
    assert.ok(pick.every(line => ['i1', 'i2'].includes(line.item)));
    if (scope.length === 1) assert.ok(!out.text.includes('9,000'));
    assert.ok(out.itemIds.every(id => items.some(item => item.id === id)));
  }
  assert.ok(served > 0);
} });


// Who the question is about (P1). A false hit costs one of today's answers; a miss shows a policy-wide fact as a person's.
const PERSON_ROWS = [
  "What is my child's co-payment?", 'What is my mothers co-payment?', 'What is my fathers room rent limit?', 'What is my husbands co-payment?', 'dadi ka room rent kitna hai', 'nani ke liye room rent', 'bacche ka copay kitna hai', 'mere bete ka copay',
  'What is my mother’s room rent limit?', "my wives' co-payment", 'co-payment for my mother-in-law', 'co-payment for my mothers-in-law', 'co-payment for my son in law', 'my step-son co-payment', 'room rent for kids', 'room rent for my parents', "my parents' co-payment",
  'What is her co-payment?', 'What is his room rent limit?', 'and for them?', 'uska copay kitna hai', 'unki room rent limit', 'co-payment for senior members', 'co-payment for a 65 year old', 'co-payment for a 65-year-old', 'co-payment for the insured person', 'co-payment for each dependent',
  "What is Kabir's co-payment?", 'co-payment for my mohter', 'co-payment for my mothar', 'co-payment for my husbnd', 'co-payment for my daugther', 'co-payment for my wifes', 'What is [member:mother] co-payment?', 'मेरी माँ का रूम रेंट', 'co-payment for my mo\u200bther',
  'MY MOTHER co-payment', 'co-payment for a friend', 'co-payment for the whole family', "What is my newborn's room rent?",
];
const NO_PERSON_ROWS = [
  'What is my room rent limit?', 'room rent limit kya hai', 'What is my co-payment?', "policy's room rent limit", "insurer's cashless process", 'my plan’s co-payment', "today's room rent limit", 'What is my sum insured?', 'How much no claim bonus do I have?',
  'What is the ICU limit?', 'mera room rent kitna hai', 'room rent and co-payment?', 'What are the waiting periods?', 'Which hospitals are in the cashless network?', 'What is the ambulance limit per claim?', 'What is the deductible, and the sub-limit?',
  'What is the waiting period for cataract, hernia and joint replacement?', 'What other limits apply?', 'How many days after discharge are paid?', 'What is the maternity waiting period?', 'room rent for a shared room',
];
for (const text of PERSON_ROWS) rows.push({ dir: 'must-drop', name: `person: ${text}`, check: () => assert.equal(namesPerson(text), true) });
for (const text of NO_PERSON_ROWS) rows.push({ dir: 'must-keep', name: `no person: ${text}`, check: () => assert.equal(namesPerson(text), false) });

// Yes/no questions want a verdict (P2).
const YES_NO_ROWS = [
  'Can I take cashless treatment?', 'Is cashless allowed at any hospital?', 'Do I have a co-payment?', 'Will I get cashless?', 'kya cashless milega', 'cashless milega kya', 'cashless hoga ya nahi', 'mujhe cashless mil sakta hai', 'cashless hoga kya', 'Is there a co-payment or not',
  'My co-payment is 10%, right?', 'Tell me, is cashless allowed?', 'I am in Pune. Can I go cashless?', 'and can I take cashless?', 'tell me if cashless is allowed', 'cashless allowed?', 'cashless milta hai?', 'please, does the policy have a deductible', 'Kya room rent limit 5000 hai?', 'Room rent limit: is it 5000',
];
const VALUE_ROWS = [
  'What is my room rent limit?', 'room rent limit kya hai', 'What is my co-payment?', "policy's room rent limit", "insurer's cashless process", 'room rent and co-payment?', 'How much no claim bonus do I have?', 'What is the room rent allowed?', 'mera copay kitna hai', 'What is the ICU limit and the room rent limit?',
];
for (const text of YES_NO_ROWS) rows.push({ dir: 'must-drop', name: `yes/no: ${text}`, check: () => assert.equal(yesNoShape(text), true) });
for (const text of VALUE_ROWS) rows.push({ dir: 'must-keep', name: `value question: ${text}`, check: () => assert.equal(yesNoShape(text), false) });

// Limits of another topic that change the answer (P4).
const held = (keys, asked, pick, extra = {}) => ({ bundle: bundleOf({ facts: keys.map(key => fact(key)), asked }), pick, askedKeys: asked, namedKeys: asked, ...extra });
const YES = { value: true };
rows.push(
  keep('sum insured shows a held deductible and co-payment', () => held(['sum_insured', 'deductible', 'copay_percent'], ['sum_insured'], ['sum_insured']), out => { assert.match(out.text, /^Sum insured[^\n]*\n/); assert.match(out.text, /Deductible/); assert.match(out.text, /Co-payment/); }),
  keep('ICU limit shows a held proportional cut, and not the room limit', () => held(['icu_limit', 'room_rent_proportional', 'room_rent_limit'], ['icu_limit'], ['icu_limit']), out => { assert.match(out.text, /Bill cut in proportion/); assert.doesNotMatch(out.text, /Room rent limit/); }),
  keep('no-claim bonus shows a held loyalty bonus', () => held(['ncb_current', 'loyalty_bonus'], ['ncb_current'], ['ncb_current']), out => assert.match(out.text, /Loyalty bonus/)),
  keep('room rent shows a held sub-limit', () => held(['room_rent_limit', 'sub_limit'], ['room_rent_limit'], ['room_rent_limit']), out => assert.match(out.text, /Sub-limit/)),
  keep('co-payment shows a held deductible, and the other way round', () => held(['copay_percent', 'deductible'], ['deductible'], ['deductible']), out => assert.match(out.text, /Co-payment/)),
  keep('a wait shows a held continuous-cover date', () => held(['waiting_ped', 'continuous_coverage_since'], ['waiting_ped'], ['waiting_ped']), out => assert.match(out.text, /Continuous cover since/)),
  keep('one step only: a deductible question does not pull the sum insured', () => held(['deductible', 'sum_insured'], ['deductible'], ['deductible']), out => assert.doesNotMatch(out.text, /Sum insured/)),
  keep('directed: a sub-limit question does not pull the room limit', () => held(['sub_limit', 'room_rent_limit'], ['sub_limit'], ['sub_limit']), out => assert.doesNotMatch(out.text, /Room rent/)),
  keep('the model may place the qualifier first', () => held(['sum_insured', 'deductible'], ['sum_insured'], ['deductible', 'sum_insured']), out => assert.match(out.text, /^Sum insured[^\n]*\nDeductible/)),
  nul('only a qualifier picked: the question is not answered', 'off_topic', () => ({ ...held(['sum_insured', 'deductible'], ['sum_insured'], ['deductible']) })),
  nul('item that neither answers nor qualifies', 'off_topic', () => ({ bundle: bundleOf({ facts: [fact('icu_limit'), fact('copay_percent')], asked: ['icu_limit', 'copay_percent'] }), pick: ['icu_limit', 'copay_percent'], askedKeys: ['icu_limit'] })),
  nul('conflicting qualifier', 'blocked_gap', () => ({ bundle: bundleOf({ facts: [fact('sum_insured'), fact('deductible', A, { status: 'conflicting' })], asked: ['sum_insured'] }), pick: ['sum_insured'], askedKeys: ['sum_insured'] })),
  nul('uncited qualifier', 'blocked_gap', () => ({ bundle: bundleOf({ facts: [fact('icu_limit'), fact('room_rent_proportional', A, { quote: '', value: YES })], asked: ['icu_limit'] }), pick: ['icu_limit'], askedKeys: ['icu_limit'] })),
  nul('qualifier that cannot render', 'unrenderable', () => ({ bundle: bundleOf({ facts: [fact('copay_percent', A), fact('sum_insured'), fact('copay_zone_percent', A, { value: { bp: 50000 } })], asked: ['sum_insured'] }), pick: ['sum_insured'], askedKeys: ['sum_insured'] })),
  keep('two policies, deductible held by one: the other is said to be unread', () => ({ bundle: bundleOf({ facts: [fact('deductible')], asked: ['deductible'], holdingIds: [A, B] }), pick: ['deductible'], askedKeys: ['deductible'], holdingIds: [A, B] }), out => assert.match(out.text, /Policy B: I have not read [^\n]*deductible/)),
);
rows.push({ dir: 'must-drop', name: 'every limit, share or wait key is in the topic table, the qualifier table or the standalone list', check: () => {
  const placed = new Set([...ANSWER_TOPICS.flatMap(entry => [...entry.factKeys, ...entry.termKeys]), ...Object.values(QUALIFIED_BY).flat(), ...STANDALONE_KEYS]);
  const missing = [...POLICY_FACT_KEYS.map(entry => entry.key), ...TERM_KEYS].filter(key => /limit|percent|deductible|sub_limit|wait|proportional/.test(key) && !placed.has(key) && !QUALIFIED_BY[topicOfKey(key)]);
  assert.deepEqual(missing, []);
} });
rows.push({ dir: 'must-keep', name: 'the qualifier table names real topics and keys, and standalone keys are not in it', check: () => {
  const known = new Set([...POLICY_FACT_KEYS.map(entry => entry.key), ...TERM_KEYS]);
  for (const [id, keys] of Object.entries(QUALIFIED_BY)) { assert.ok(ANSWER_TOPICS.some(entry => entry.id === id) || known.has(id), id); for (const key of keys) assert.ok(known.has(key), key); }
  for (const key of STANDALONE_KEYS) { assert.ok(known.has(key), key); assert.equal(QUALIFIED_BY[topicOfKey(key)], undefined, key); }
  assert.deepEqual(expandAsk(['icu_limit']).factKeys, ['icu_limit', 'icu_limit_text', 'room_rent_proportional']);
} });
rows.push({ dir: 'must-keep', name: 'the rules and the task schema agree on size and joining words', check: () => { assert.deepEqual([...BUNDLE_CONNECTIVES], [...CHAT_ANSWER_BUNDLE_CONNECTIVES]); assert.equal(BUNDLE_PICK_MAX, CHAT_ANSWER_BUNDLE_MAX_ITEMS); } });

for (const row of rows) test(`${row.dir}: ${row.name}`, row.check);

// Written before the whole-question word rule existed: half of these reached an answer then.
const blocked = text => namesPerson(text) || yesNoShape(text) || hasUnknownWord(text);
const MUST_REFUSE = [
  'cashless hai', 'copay hai?', 'no copay in my plan?', 'room rent has no limit', 'room rent limit for me and wife', 'copay above sixty', 'what is room rent in Mumbai', 'copay for girl', 'is ICU rent capped',
  'What is the co-payment for Sunita?',
  'Sunita ka co-pay kitna hai',
  'co-pay Sunita',
  'Ramesh room rent limit',
  'what is room rent limit of Arjun',
  'co-payment for my better half',
  'my missus co-payment',
  'room rent for the old man',
  'co-payment for my mum-in-law',
  'what is my grandma room rent',
  'co-pay for nominee',
  'room rent limit for my wifey',
  'bade bhaiya ka room rent',
  "my hubby's room rent",
  'tauji ka copay',
  'co-payment for insured 2',
  'co-payment for the second person',
  'my twins room rent limit',
  'what is copay for 65 yr old',
  'room rent for my boy',
  'copay for employee',
  'room rent limit for driver',
  'what is copay if I am 61',
  'room rent limit ok for me at Apollo?',
  'Will I pay co-payment',
  'I can take cashless na',
  'cashless possible hai',
  'is cashless fine',
  'copay lagega kya',
  'room rent limit hai ya nahi',
  'do we have a co-pay',
  'co-payment applies, correct?',
  'am i covered for room rent',
  'cashless milega',
  'mujhe cashless mil sakta hai',
  'room rent waived?',
  'copay hatega',
  'does room rent have limit',
  'any copay?',
  'मेरा रूम रेंट कितना है',
];
const MUST_KEEP = [
  'What is my room rent limit?',
  "what's my room rent limit",
  'What is my co-payment?',
  'how much is my co-pay',
  'room rent limit kya hai',
  'mera room rent limit kitna hai',
  'mera copay kitna hai',
  'What is the ICU limit in my policy?',
  'Tell me my room rent limit',
  'Show my co-payment',
  'What is my no claim bonus?',
  'How much bonus do I have',
  'what are my room rent and ICU limits',
  'What is my co-payment percentage?',
  'room rent limit',
  'copay percent',
  'What is the room rent cap on my plan',
  'Please tell me the co-payment on my policy',
  'How much room rent is allowed per day',
  'what is my cumulative bonus',
];
for (const text of MUST_REFUSE) test(`question gate refuses: ${text}`, () => assert.equal(blocked(text), true));
for (const text of MUST_KEEP) test(`question gate keeps: ${text}`, () => assert.equal(blocked(text), false));
test('a shown policy name is a known word, and only that name', () => {
  assert.equal(hasUnknownWord('room rent limit in Suraksha Gold', ['Suraksha Gold']), false);
  assert.equal(hasUnknownWord('room rent limit in Suraksha Gold', ['Suraksha Silver']), true);
});
