// #844: firm claim answers that the printed facts do not back become open answers. Frozen before the fix: every row in MUST_SOFTEN was a firm answer
// on main (2a890c40), and every row in MUST_STAY pins a right firm answer that has to survive it. All people, policies and amounts are invented.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { plainWaitRow } from '../src/features/insurance-rules/claim-route-waits.js';
import { ask, CATARACT, fact, INITIAL, LAST_YEAR, MATERNITY, MEMBERS, OLD, pair, PED, policy, THIS_YEAR, wait } from './support/claim-waits-household.mjs';

const CATARACT_ASK = 'Which policy should I claim on for my wife cataract surgery, the bill is Rs 90,000?';
const DELIVERY_ASK = 'Which policy should I claim on for my wife delivery, the bill is Rs 90,000?';
const HEART_ASK = 'Which policy should I claim on for my wife angioplasty surgery, the bill is Rs 90,000?';
const HYPERTENSION = { ids: ['hypertension'], raw: ['Hypertension'] };
const NO_PED = fact('waiting_ped', { days: 0 }, 'Pre-existing disease waiting period: Nil');
const TOP_UP = policy({ kind: 'top_up', more: [fact('deductible', { amountMinor: 30000000 }, 'Deductible: Rs 3,00,000')] });
const SMALL_GROUP = policy({ kind: 'group_health', sum: 50000 });

const printed = (factKey, quote, amount = 3, unit = 'year') => ({ ...wait(factKey, amount, unit, ''), quote });
const running = (factKey, quote, amount, unit) => pair({ start: LAST_YEAR, listed: factKey === 'waiting_ped' ? HYPERTENSION : null, waits: [printed(factKey, quote, amount, unit)] });
const unprinted = (factKey, days) => ({ factKey, scopeKey: '', value: { days, ...(days > 0 && { original: [{ amount: days / 365, unit: 'year' }] }) } });
const people = (...list) => (holdingId) => list.map((row, index) => ({
  id: `${holdingId}-${index}`, holdingId, memberId: null, state: 'confirmed', page: 2, ageBand: '31-45', conditionsAnsweredAt: null, insuredSince: OLD, listedConditions: null, ...row,
}));

const FIRM = /^(?:Claim this|Claim on|Pay this bill)|None of your covers pays|bill is yours to pay|the claim goes to it/m;
const open = (text) => assert.doesNotMatch(text, FIRM);
const openWait = (topic) => (text) => { open(text); assert.match(text, /depends on the/); assert.match(text, topic); };
/** An extra word on the row may shorten the wait, so the end date counted from the full length is not shown either. */
const noEnd = (topic) => (text) => { openWait(topic)(text); assert.doesNotMatch(text, /(?<!dep)ends on/); };
const disagree = (topic) => (text) => { openWait(topic)(text); assert.match(text, /lead to different answers/); };
const asksWho = (text) => { open(text); assert.match(text, /Who is the treatment for\?/); };
const asksOnCover = (label) => (text) => { open(text); assert.match(text, new RegExp(`Is the patient on your ${label}\\?`)); };
const notDenied = (text) => { assert.doesNotMatch(text, /does not cover this family member/); assert.match(text, /could not confirm that the patient is on your personal policy|if the patient is on it/); };
const groupFirst = (text) => { assert.match(text, /^Claim (?:this )?on your group cover/m); notDenied(text); assert.doesNotMatch(text, /you pay Rs/); };
const claimOn = (cover) => (text) => assert.match(text, new RegExp(`^Claim this on your ${cover}`, 'm'));
const denied = (text) => assert.match(text, /None of your covers pays/);

const MUST_SOFTEN = [
  // The printed wait row says more than its length.
  ['maternity wait waived for this policy', running('waiting_maternity', 'Maternity waiting period: 3 years, waived for this policy'), DELIVERY_ASK, noEnd(/maternity/)],
  ['maternity wait waived for employees', running('waiting_maternity', 'Maternity waiting period of 3 years may be waived for employees.'), DELIVERY_ASK, noEnd(/maternity/)],
  ['maternity wait reduced', running('waiting_maternity', 'Maternity Waiting Period | 36 months, reduced to 9 months'), DELIVERY_ASK, noEnd(/maternity/)],
  ['maternity wait by plan', running('waiting_maternity', 'Maternity waiting period: 24 months for Gold, 36 months for Silver.'), DELIVERY_ASK, noEnd(/maternity/)],
  ['maternity wait with a footnote mark', running('waiting_maternity', 'Maternity Waiting Period | 36 Months*'), DELIVERY_ASK, noEnd(/maternity/)],
  ['maternity covered for the first years only', running('waiting_maternity', 'Maternity is covered for the first 36 months.'), DELIVERY_ASK, noEnd(/maternity/)],
  ['maternity wait does not apply', running('waiting_maternity', 'The waiting period of 36 months does not apply to maternity'), DELIVERY_ASK, noEnd(/maternity/)],
  ['maternity wait row prints another length', running('waiting_maternity', 'Maternity waiting period: 12 months'), DELIVERY_ASK, noEnd(/maternity/)],
  ['maternity wait with no printed row', pair({ start: LAST_YEAR, waits: [unprinted('waiting_maternity', 1095)] }), DELIVERY_ASK, noEnd(/maternity/)],
  ['pre-existing wait waived for the condition', running('waiting_ped', 'Pre-existing disease waiting period: 3 years, waived for hypertension'), HEART_ASK, noEnd(/pre-existing/)],
  ['pre-existing wait with a buy-back', running('waiting_ped', 'With the PED Buy-back add-on, the pre-existing disease waiting period is 36 months.'), HEART_ASK, noEnd(/pre-existing/)],
  ['one plain row, one waived row', [policy({ start: LAST_YEAR, waits: [MATERNITY] }), policy({ kind: 'group_health', start: LAST_YEAR, waits: [printed('waiting_maternity', 'Maternity waiting period: 3 years, waived for this policy')] })], DELIVERY_ASK, noEnd(/maternity on your group cover/)],

  // The patient is printed on the policy, or may be, and is not confirmed.
  ['patient read, group cover too small', [policy({ state: 'read' }), SMALL_GROUP], CATARACT_ASK, (text) => { groupFirst(text); assert.match(text, /Your personal policy may pay the remaining Rs 40,000 if the patient is on it/); }],
  ['patient read, group cover pays all', [policy({ state: 'read' }), policy({ kind: 'group_health' })], CATARACT_ASK, groupFirst],
  ['patient read, the other cover pays nothing', [policy({ state: 'read' }), TOP_UP], CATARACT_ASK, asksOnCover('personal policy')],
  ['patient read, small bill, the other cover pays nothing', [policy({ state: 'read' }), TOP_UP], CATARACT_ASK.replace('90,000', '40,000'), asksOnCover('personal policy')],
  ['people not read, group cover too small', [policy({ people: people() }), SMALL_GROUP], CATARACT_ASK, groupFirst],
  ['a printed person not matched, group cover too small', [policy({ people: people({ state: 'read' }) }), SMALL_GROUP], CATARACT_ASK, groupFirst],
  ['only the owner was added by hand', [policy({ people: people({ memberId: 'm-self', source: 'owner_added', page: null }) }), SMALL_GROUP], CATARACT_ASK, groupFirst],
  ['patient read and that wait is open too', [policy({ state: 'read', start: THIS_YEAR, waits: [CATARACT] }), SMALL_GROUP], CATARACT_ASK, (text) => { groupFirst(text); assert.match(text, /waiting period is over/); assert.doesNotMatch(text, /may pay the remaining/); }],

  // A zero that was not printed.
  // Changed after the freeze: an accepted row in claim-waits-every-policy keeps the group claim for this stored shape; only the sentence was wrong.
  ['zero maternity wait with no printed row', [policy({ start: LAST_YEAR, waits: [MATERNITY] }), policy({ kind: 'group_health', waits: [unprinted('waiting_maternity', 0)] })], DELIVERY_ASK, (text) => { claimOn('group cover')(text); assert.doesNotMatch(text, /has no waiting period/); }],
  ['zero pre-existing wait with no printed row', [policy({ start: LAST_YEAR, waits: [PED], listed: HYPERTENSION }), policy({ kind: 'group_health', waits: [unprinted('waiting_ped', 0)], listed: HYPERTENSION })], HEART_ASK, (text) => { claimOn('group cover')(text); assert.doesNotMatch(text, /has no waiting period/); }],

  // One policy: the policy start and the patient's own date disagree.
  ['one policy, specific wait', [policy({ start: THIS_YEAR, since: OLD, waits: [CATARACT] })], CATARACT_ASK, disagree(/specific illnesses/)],
  ['one policy, specific wait, no bill', [policy({ start: THIS_YEAR, since: OLD, waits: [CATARACT] })], 'Which policy should I claim on for my wife cataract surgery?', disagree(/specific illnesses/)],
  ['one policy, maternity wait, no bill', [policy({ start: THIS_YEAR, since: OLD, waits: [MATERNITY] })], 'Which policy should I claim on for my wife delivery?', disagree(/maternity/)],
  ['one policy, initial wait', [policy({ start: '2026-12-10', since: OLD, waits: [INITIAL] })], CATARACT_ASK, disagree(/initial/)],
  ['one policy, pre-existing wait, another illness', [policy({ start: LAST_YEAR, since: OLD, waits: [PED], listed: HYPERTENSION })], CATARACT_ASK, disagree(/pre-existing/)],
  ['one policy, nobody named', [policy({ start: THIS_YEAR, since: OLD, waits: [CATARACT] })], 'Which policy should I claim on for cataract surgery, the bill is Rs 90,000?', open],

  // One policy: the patient is not in the household.
  ['one policy, brother', [policy({ waits: [NO_PED] })], CATARACT_ASK.replace('wife', 'brother'), asksWho],
  ['one policy, brother, no bill', [policy({ waits: [NO_PED] })], 'Which policy should I claim on for my brother cataract surgery?', asksWho],
  ['one policy, brother, one-person household', [policy({ waits: [NO_PED] })], CATARACT_ASK.replace('wife', 'brother'), asksWho, { members: [MEMBERS[0]] }],

  // Added with the fix.
  ['patient read, the other two policies in a running maternity wait', [policy({ state: 'read', waits: [MATERNITY] }), ...pair({ start: LAST_YEAR, waits: [MATERNITY] }, { kind: 'group_health' })], DELIVERY_ASK, open],
  ['one policy, dates disagree, paying yourself is first', [policy({ start: THIS_YEAR, since: OLD, waits: [CATARACT], more: [fact('ncb_current', { bp: 5000 }, 'Cumulative bonus: 50%'), fact('ncb_on_claim', { value: 'lost' }, 'The cumulative bonus is lost after a claim')] })], CATARACT_ASK.replace('90,000', '40,000'), (text) => {
    assert.match(text, /^Pay this bill yourself/m); assert.doesNotMatch(text, /Other option: claim this on your personal policy/); assert.match(text, /waiting period on your personal policy is over/);
  }],
];

// Second round, from the review of 12873ecc. Frozen before the second fix: firm on main and on 12873ecc.
const ONLY_SELF = { members: [MEMBERS[0]] };
const NOT_FOR_ASKER = (state) => people({ memberId: 'm-self', state }, { memberId: 'm-wife' }, { memberId: 'm-mum' });
MUST_SOFTEN.push(
  ...['parents', 'spouse', 'sister-in-law', 'siblings', 'sons'].map((who) => [`one-person household, my ${who}`, [policy({ waits: [NO_PED] })], CATARACT_ASK.replace('wife', who), asksWho, ONLY_SELF]),
  ['one-person household, my parents, two policies', pair({ waits: [NO_PED] }), CATARACT_ASK.replace('wife', 'parents'), asksWho, ONLY_SELF],
  ...["wife's sibling", 'wife and my sons', 'wife and my sibling'].flatMap((who) => [[policy({ waits: [NO_PED] })], pair({ waits: [NO_PED] })].map((list) => [`${list.length} policies, my ${who}`, list, CATARACT_ASK.replace('wife', who), asksWho])),
  ['my wife and me, the asker is not on the policy', [policy({ waits: [NO_PED], people: NOT_FOR_ASKER('not_on_policy') })], 'Which policy should I claim on for cataract surgery of my wife and me, the bill is Rs 90,000?', asksWho],
  ['my wife and me, two policies', pair({ waits: [NO_PED], people: NOT_FOR_ASKER('not_on_policy') }), 'Which policy should I claim on for cataract surgery of my wife and me, the bill is Rs 90,000?', asksWho],
  ...['not_on_policy', 'read'].map((state) => [`my accident, the asker is ${state}`, [policy({ waits: [NO_PED], people: NOT_FOR_ASKER(state) })], 'Which policy should I claim on for my accident surgery?', open]),
  ['a top-up the bill does not reach gives no false wait reason', [policy({ ...TOP_UP, start: THIS_YEAR, since: OLD, waits: [MATERNITY] })], DELIVERY_ASK, (text) => { assert.match(text, /None of your covers pays/); assert.doesNotMatch(text, /waiting period/); }],
  ['a maternity row with no wait word', running('waiting_maternity', 'Maternity cover: 36 months'), DELIVERY_ASK, noEnd(/maternity/)],
);

// Ordinary printed rows, as insurers write them. A running wait on every policy keeps its firm No.
const PLAIN_MATERNITY = ['Maternity waiting period: 3 years', 'Maternity Waiting Period | 36 months', 'Maternity Waiting Period | 3 years (36 months)', 'Maternity wait: 36 months', 'Waiting period for maternity benefits - 36 months',
  'Maternity expenses are payable after a waiting period of 36 months.', 'Claims for maternity shall be excluded until 36 months of continuous coverage have elapsed since inception of the first policy.', 'Maternity Waiting Period: 36 months from policy inception'];
const PLAIN_PED = ['Pre-existing Disease Waiting Period: Code- Excl01: 36 months', 'Pre-existing Disease Waiting Period: 36 months of continuous coverage (Excl 01)', 'PED waiting period | 3 years', 'Pre-existing diseases: 36 months', 'Pre-existing conditions: 36 months',
  'Waiting Period for Pre Existing Diseases (PED) : 36 Months', 'Pre-existing diseases are covered after a waiting period of 3 years.', 'Pre-existing diseases are covered after 36 months',
  'Expenses related to the treatment of a pre-existing disease (PED) and its direct complications shall be excluded until the expiry of 36 months of continuous coverage after the date of inception of the first policy with us (Code-Excl01)',
  'Expenses related to the treatment of a pre-existing Disease (PED) and its direct complications shall be excluded until the expiry of 36 months of continuous coverage after the date of inception of the first policy with insurer.'];
const MUST_STAY = [
  ...PLAIN_MATERNITY.map((quote) => [`denied: ${quote}`, running('waiting_maternity', quote), DELIVERY_ASK, denied]),
  ...PLAIN_PED.map((quote) => [`denied: ${quote.slice(0, 90)}`, running('waiting_ped', quote), HEART_ASK, denied]),
  ['a waived wait that is over by its full length', pair({ waits: [printed('waiting_maternity', 'Maternity waiting period: 3 years, waived for this policy')] }), DELIVERY_ASK, claimOn('group cover')],
  ['the owner said the patient is not on it', [policy({ state: 'not_on_policy' }), SMALL_GROUP], CATARACT_ASK, (text) => { claimOn('group cover')(text); assert.match(text, /does not cover this family member/); assert.match(text, /you pay Rs 40,000 yourself/); }],
  ['the printed list holds only other people', [policy({ people: people({ memberId: 'm-self' }, { memberId: 'm-mum' }) }), SMALL_GROUP], CATARACT_ASK, (text) => { claimOn('group cover')(text); assert.match(text, /does not cover this family member/); assert.match(text, /you pay Rs 40,000 yourself/); }],
  ['patient read on a top-up the bill does not reach', [{ ...TOP_UP, state: 'read' }, SMALL_GROUP], CATARACT_ASK, (text) => { claimOn('group cover')(text); assert.match(text, /you pay Rs 40,000 yourself/); }],
  ['zero maternity wait printed', [policy({ start: LAST_YEAR, waits: [MATERNITY] }), policy({ kind: 'group_health', waits: [fact('waiting_maternity', { days: 0 }, 'Maternity waiting period: 0 days')] })], DELIVERY_ASK, (text) => { claimOn('group cover')(text); assert.match(text, /has no waiting period/); }],
  ['one policy, both dates past the wait', [policy({ start: '2020-04-01', since: OLD, waits: [CATARACT] })], CATARACT_ASK, claimOn('personal policy')],
  ['one policy, a condition-free pre-existing wait', [policy({ start: THIS_YEAR, since: OLD, waits: [PED] })], CATARACT_ASK, claimOn('personal policy')],
  ['one policy, maternity wait on another treatment', [policy({ start: THIS_YEAR, since: OLD, waits: [MATERNITY] })], CATARACT_ASK, claimOn('personal policy')],
  ['one policy, own treatment, one-person household', [policy({ waits: [NO_PED] })], CATARACT_ASK.replace('my wife', 'my'), claimOn('personal policy'), { members: [MEMBERS[0]] }],
  ['one policy, nobody named, no wait', [policy({ waits: [NO_PED] })], 'Which policy should I claim on for cataract surgery, the bill is Rs 90,000?', (text) => assert.match(text, /the claim goes to it/)],
  // Added with the fix: both named people are on the policy.
  ['one policy, wife and mother, both on it', [policy({ waits: [NO_PED] })], 'Which policy should I claim on for my wife and my mother cataract surgery?', (text) => assert.match(text, /the claim goes to it/)],
  ['one policy, wife, no bill', [policy({ waits: [NO_PED] })], 'Which policy should I claim on for my wife cataract surgery?', (text) => assert.match(text, /the claim goes to it/)],
];

// Second round: ordinary wordings that 12873ecc softened by mistake, and people who are on the policy.
MUST_STAY.push(
  ...['Pre-existing diseases: Waiting period of 36 months', '36 months waiting period for pre-existing diseases', 'Pre-existing disease waiting period: 3 yrs', 'Waiting period for pre-existing disease(s): 36 months'].map((quote) => [`denied: ${quote}`, running('waiting_ped', quote), HEART_ASK, denied]),
  ...['Maternity: 36 months waiting period', 'Waiting Period - Maternity: 36 months'].map((quote) => [`denied: ${quote}`, running('waiting_maternity', quote), DELIVERY_ASK, denied]),
  ['one policy, my spouse, the wife is on it', [policy({ waits: [NO_PED] })], CATARACT_ASK.replace('wife', 'spouse'), (text) => assert.match(text, /the claim goes to it/)],
  ['one policy, my wife and me, both on it', [policy({ waits: [NO_PED] })], 'Which policy should I claim on for cataract surgery of my wife and me, the bill is Rs 90,000?', claimOn('personal policy')],
  ['an accident of the asker, who is on the policy', [policy({ waits: [NO_PED] })], 'Which policy should I claim on for my accident surgery?', (text) => assert.match(text, /the claim goes to it/)],
);

// Third round: who the patient is. The service turns a matched name into "in-law", "relative" or "wife" before the claim route reads it.
const member = (id, relationship, display_name) => ({ id, relationship, display_name });
const [SELF, WIFE, MUM] = MEMBERS;
const MEERA = member('m-inlaw', 'in_law', 'Meera Joshi');
const KABIR = member('m-other', 'other', 'Kabir Joshi');
const WITH_KIN = { members: [...MEMBERS, MEERA, KABIR] };
const about = (who) => `Which policy should I claim on for ${who} cataract surgery, the bill is Rs 90,000?`;
const ONE_POLICY = [policy({ waits: [NO_PED] })];
const goesToIt = (text) => assert.match(text, /the claim goes to it/);
MUST_SOFTEN.push(
  ...['my Meera and my relative', 'my Meera and my brother-in-law', 'my Meera and my brother in-law', 'my Meera and my in-law',
    'my Kabir and my relative'].map((who) => [`a named relative and someone else: ${who}`, ONE_POLICY, about(who), asksWho, WITH_KIN]),
  ['a named relative and a brother-in-law who is on no policy', ONE_POLICY, about('my Kabir and my brother-in-law'), asksWho, { members: [...MEMBERS, KABIR] }],
  ['my wife, a named in-law and a brother-in-law', ONE_POLICY, about('my wife and my Meera and my brother-in-law'), asksWho, WITH_KIN],
  ['my wife, my mother and a sibling who is on no policy', ONE_POLICY, about('my wife and my mother and my sibling'), asksWho],
  ["my spouse's parents, the wife is the only member", ONE_POLICY, about("my spouse's parents"), asksWho, { members: [WIFE] }],
  ["my spouse's mother, the wife is the only member", ONE_POLICY, about("my spouse's mother"), asksWho, { members: [WIFE] }],
  ['my spouse, the only member is the mother', ONE_POLICY, about('my spouse'), asksWho, { members: [MUM] }],
);
MUST_STAY.push(
  ...['my Meera', "my Meera's", 'my Kabir', "my Kabir's"].map((who) => [`asked by name: ${who}`, ONE_POLICY, about(who), claimOn('personal policy'), WITH_KIN]),
  ...['my mother and my mother-in-law', 'my mother-in-law and my mother'].map((who) => [`${who}, both on it`, ONE_POLICY, about(who), goesToIt, WITH_KIN]),
  ['my wife and a named in-law, both on it', ONE_POLICY, about('my wife and my Meera'), goesToIt, WITH_KIN],
  ['my wife and my mother, both on it, one-policy list', ONE_POLICY, about('my wife and my mother'), goesToIt],
  ['my spouse, the wife is the only member', ONE_POLICY, about('my spouse'), claimOn('personal policy'), { members: [WIFE] }],
  ["my spouse's surgery, the wife is the only member", ONE_POLICY, about("my spouse's"), claimOn('personal policy'), { members: [WIFE] }],
);

// The asker's own accident is firm only when the asker is confirmed on the policy.
const ACCIDENT = 'Which policy should I claim on for my accident surgery?';
MUST_SOFTEN.push(
  ...[['no self', [WIFE, MUM]], ['two selves', [SELF, member('m-self2', 'self', 'Neel Verma'), WIFE]], ['the wife only', [WIFE]]]
    .flatMap(([name, members]) => [ACCIDENT, ACCIDENT.replace('?', ', the bill is Rs 90,000?')].map((question, at) => [`my accident, ${name}${at ? ', with a bill' : ''}`, ONE_POLICY, question, open, { members }])),
  // One person's relative, not two people who are both on the policy.
  ...["my wife's mother", 'my wifes mother', 'my wife ki mother', 'my wife ka mother', 'my wife ke mother', 'mother of my wife', 'mother of wife', "my Asha's mother", "my spouse's mother and my wife"]
    .map((who) => [`one person's relative: ${who}`, ONE_POLICY, about(who), asksWho]),
);
MUST_SOFTEN.push(
  ...['my emergency surgery?', 'my planned cataract surgery, the bill is Rs 90,000?', 'me for cataract surgery, the bill is Rs 90,000?']
    .map((what) => [`the wife only, for ${what}`, ONE_POLICY, `Which policy should I claim on for ${what}`, open, { members: [WIFE] }]),
  ...["my wife's mothers", 'my wifes mothers'].map((who) => [`one person's relative: ${who}`, ONE_POLICY, about(who), asksWho]),
);
// The chain counts with one matched person too, and with "own" in between.
MUST_SOFTEN.push(
  ...["my mother's mother", "my wife's own mother"].map((who) => [`one person's relative: ${who}`, ONE_POLICY, about(who), asksWho]),
);
MUST_STAY.push(
  ...['my mother', "my wife's", "my mother's own"].map((who) => [`one person: ${who}`, ONE_POLICY, about(who), claimOn('personal policy')]),
);
MUST_STAY.push(
  ["my wife's and my mother's, both on it", ONE_POLICY, about("my wife's and my mother's"), goesToIt],
);

for (const [name, policies, question, check, options] of MUST_SOFTEN) test(`softened: ${name}`, async () => check(await ask(policies, question, options)));
for (const [name, policies, question, check, options] of MUST_STAY) test(`stays firm: ${name}`, async () => check(await ask(policies, question, options)));

test('a number in words must match its figure', () => assert.equal(plainWaitRow({ factKey: 'waiting_ped', days: 1095, quote: 'PED waiting period: 36 (Twenty four) months' }), false));
// The checked quotes: a row whose length is not a stated wait is never plain, and a stated one is.
const CHECKED = JSON.parse(readFileSync(new URL('./fixtures/checked-term-quotes.json', import.meta.url), 'utf8')).filter((row) => ['waiting_ped', 'waiting_maternity'].includes(row.factKey));
test('the checked quotes hold both kinds of wait row', () => assert.deepEqual([...new Set(CHECKED.map((row) => row.stated))].sort(), [false, true]));
for (const { id, factKey, value, quote, stated } of CHECKED) {
  test(`plain wait row: ${id}`, () => assert.equal(plainWaitRow({ factKey, days: value.days, quote }), stated));
}
