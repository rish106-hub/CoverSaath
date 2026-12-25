import test from 'node:test';
import assert from 'node:assert/strict';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { askWorld, subLimit, HOUSEHOLD } from './support/claim-cap-world.mjs';
import { buildClaimRouteCard } from '../src/features/insurance-rules/claim-route-card.js';

// A read room rent cap or treatment sub-limit in the claim estimate, through the real claim-input service, port, engine and card. An amount above a
// printed cap misleads a person about real money, so any cap that is not plain rupees for exactly this treatment takes the amount away.
// Synthetic rows only; every wording below is invented.
const COVERS = ['h-group', 'h-retail'];
const CATARACT = 'Asha needs cataract surgery, the bill is Rs 90,000';
const ask = (rows, extra = {}) => askWorld({ message: CATARACT, rows, ...extra });
const both = (...args) => COVERS.map((holding) => subLimit(holding, ...args));
const unscoped = (factKey, value, quote, extra = {}) => COVERS.map((holding) => ({ ...subLimit(holding, '', 1, quote), factKey, value, ...extra }));
const noAmount = (out, name) => {
  assert.deepEqual(out.amounts, [], `${name}: no cover amount`);
  assert.equal(out.lines[0].templateIds[0], 'route.depends', `${name}: ${out.text}`);
  assert.equal(/\bMoney\b/.test(out.text), false, name);
  assert.equal(out.card.ruleResult.verdict, 'unknown', name);
};
const plain = await ask([]);

test('must be lowered: a plain limit for this treatment on the own schedule', async () => {
  assert.deepEqual(plain.amounts, [90000]);
  for (const quote of ['Cataract limit: Rs 40,000', 'Cataract: Rs. 40,000/-', 'Sub-limit for cataract: INR 40,000 only', 'Cataract surgery | ₹ 40,000', 'Cataract up to Rs 40,000.', 'CATARACT SUB-LIMIT: RS 40,000.00']) {
    const out = await ask(both('cataract', 40000, quote));
    assert.deepEqual(out.amounts, [40000, 40000], quote);
    assert.ok(out.text.includes('Treatment limit on your group cover: Rs 40,000. The amount your group cover pays is within it.'), out.text);
    assert.equal(out.text.includes('I have not read any limit for this treatment'), false, quote);
    assert.ok(out.card.wording.some((item) => item.text === quote && !('cap' in item)), 'the printed cap is a source');
  }
  const copay = await ask([subLimit('h-group', 'cataract', 40000, 'Cataract limit: Rs 40,000')], { onlyHolding: 'h-group', copayBp: 1000 });
  assert.deepEqual(copay.amounts, [36000]);
  assert.ok(copay.text.includes('your co-pay share is Rs 4,000'), copay.text);
});

// [scope, amount read, quote, bill message]
const ADVERSARIAL = [
  ['cataract', 40000, 'Cataract: Rs 40,000 per eye'], ['cataract', 40000, 'Cataract: Rs 40,000 each eye'], ['cataract', 40000, 'Cataract (per eye): Rs 40,000'],
  ['cataract', 40000, 'Cataract: Rs 40,000 per policy year'], ['cataract', 40000, 'Cataract: Rs 40,000 per claim'], ['cataract', 40000, 'Cataract: Rs 40,000 per policy period for all members'],
  ['cataract', 40000, 'Cataract: 10% of sum insured'], ['cataract', 40000, 'Cataract: 10% of sum insured, maximum Rs 40,000'], ['cataract', 40000, 'Cataract: Rs 40,000 or 10% of sum insured, whichever is lower'],
  ['cataract', 40000, 'Cataract: Rs 40,000 or actuals, whichever is less'], ['cataract', 40000, 'Cataract: 4% of SI (Rs 40,000)'], ['cataract', 40000, 'Cataract: Rs 40,000 after 24 months'],
  ['cataract', 40000, 'Cataract: Rs 40,000 in network hospitals, Rs 25,000 elsewhere'], ['cataract', 40000, 'Cataract: Rs 40,000 for Gold plan'], ['cataract', 40000, 'Cataract: Rs 40,000\nper eye'],
  ['cataract', 40000, 'Cataract and glaucoma: Rs 40,000'], ['cataract', 40000, 'Cataract, hernia: Rs 40,000'], ['cataract', 40000, 'Hernia limit: Rs 40,000'],
  ['cataract', 40000, 'Cataract deductible: Rs 40,000'], ['cataract', 40000, 'Deductible: Rs 40,000'], ['cataract', 40000, 'Cataract co-pay: Rs 40,000'],
  ['cataract', 40000, 'Cataract lens limit: Rs 40,000'], ['cataract', 40000, 'Cataract: Rs 50,000'], ['cataract', 40000, 'Cataract: Rs 0.4 lakh'], ['cataract', 40000, 'Cataract: Rs 40,000 | Rs 60,000'],
  ['cataract', 40000, 'Cataract: Rs 40,000 excluding lens'], ['cataract', 40000, 'Cataract: Rs 40,000*'], ['cataract', 40000, 'Cataract: no sub-limit up to Rs 40,000'],
  ['cataract', 40000, 'Cataract: Nil, else Rs 40,000'], ['cataract', 40000, 'Cataract: चालीस हजार, Rs 40,000 तक'], ['cataract', 40000, 'Cataract: Rs 40,000 per eye tak'], ['cataract', 40000, null],
  ['cataract', 95000, 'Cataract: Rs 95,000 for both eyes'], ['ophthalmic', 40000, 'Eye treatment: Rs 40,000'],
  ['angioplasty', 100000, 'Angioplasty limit: Rs 1,00,000', 'Asha needs a heart bypass, the bill is Rs 4,00,000'],
  ['cardiac', 100000, 'Cardiac limit: Rs 1,00,000 per stent', 'Asha needs a heart bypass, the bill is Rs 4,00,000'],
  ['orthopaedic', 100000, 'Orthopaedic limit: Rs 1,00,000', 'Asha needs a knee replacement, the bill is Rs 3,00,000'],
  ['knee_replacement', 100000, 'Knee replacement: Rs 1,00,000 per knee', 'Asha needs a knee replacement, the bill is Rs 3,00,000'],
  ['hernia', 50000, 'Hernia limit: Rs 50,000', 'Asha needs gallbladder surgery, the bill is Rs 1,40,000'],
  ['modern_treatment', 50000, 'Modern treatment: Rs 50,000'],
];
test(`must lose the amount: ${ADVERSARIAL.length} sub-limit wordings with a condition, a doubt or no quote`, async () => {
  for (const [scope, amount, quote, message = CATARACT] of ADVERSARIAL) noAmount(await ask(both(scope, amount, quote), { message }), `${scope}: ${quote}`);
});

test('must lose the amount: every read room rent cap', async () => {
  for (const [factKey, value, quote] of [
    ['room_rent_limit', { amountMinor: 500000 }, 'Room rent: Rs 5,000'], ['room_rent_text', { text: '1% of sum insured per day' }], ['room_rent_text', { text: 'Single private room' }],
    ['room_rent_text', { text: '1% of SI or Rs 5,000, whichever is lower' }], ['room_rent_text', { text: '2% of SI; ICU at actuals' }], ['room_rent_text', { text: 'At actuals for single room' }],
    ['room_rent_text', { text: 'As per policy schedule' }], ['room_rent_text', { text: 'No limit in network hospitals' }], ['room_category', { value: 'twin_sharing' }],
  ]) {
    const out = await ask(unscoped(factKey, value, quote ?? `Room rent: ${value.text ?? value.value}`));
    noAmount(out, JSON.stringify(value));
    assert.ok(out.text.includes('can lower the whole bill, not just the room charge'), out.text);
  }
  const insurer = await ask(unscoped('room_rent_limit', { amountMinor: 500000 }, 'Room rent up to Rs 5,000 per day', { tier: 'ida_wording' }));
  noAmount(insurer, 'insurer wording');
  assert.ok(insurer.text.includes('Room rent limit on your group cover: Rs 5,000 a day.'), insurer.text);
});

test('must stay byte-equal: no cap, no-cap words, an unread cell, a zero, and a limit for another treatment', async () => {
  for (const [name, rows] of [
    ...['At Actuals', 'No limit', 'No sub-limit', 'Up to sum insured', 'Any room', 'Nil', 'NA', 'Not applicable', '-'].map((text) => [text, unscoped('room_rent_text', { text }, `Room rent: ${text}`)]),
    ['zero', both('cataract', 0, 'Cataract sub-limit: Nil')], ['hernia', both('hernia', 40000, 'Hernia limit: Rs 40,000')], ['hernia per side', both('hernia', 40000, 'Hernia: Rs 40,000 per side')],
    ['ICU no-cap words', unscoped('icu_limit_text', { text: 'At actuals' }, 'ICU: At actuals')],
  ]) assert.equal((await ask(rows)).text, plain.text, name);
});

test('an insurer reading with no quote takes the amount away', async () => {
  const out = await ask(both('cataract', 40000, null, { tier: 'ida_wording' }));
  noAmount(out, 'unquoted insurer reading');
  assert.equal(/null|two different readings|Treatment limit on|40,000/.test(out.text), false, out.text);
});

test('a plain limit above the bill cuts nothing, and only the unread line goes', async () => {
  const out = await ask(both('cataract', 95000, 'Cataract limit: Rs 95,000'));
  assert.deepEqual(out.amounts, [90000]);
  assert.equal(out.text, plain.text.split('\n').filter((line) => !line.startsWith('I have not read any limit for this treatment')).join('\n'));
});

test('pin B: insurer wording, a dispute on the same scope and a dispute with no scope each take the amount away', async () => {
  const rows = both('cataract', 40000, 'Cataract limit: Rs 40,000');
  noAmount(await ask(rows.map((row) => ({ ...row, tier: 'ida_wording' }))), 'insurer wording');
  const dispute = (scopeKey) => COVERS.map((holding) => ({ holding, factKey: 'sub_limit', scopeKey }));
  noAmount(await ask(rows, { conflicts: dispute('cataract') }), 'same scope');
  noAmount(await ask(rows, { conflicts: dispute('') }), 'no scope');
  noAmount(await ask(rows.map((row) => ({ ...row, status: 'conflicting', value: null, alternatives: [{ amountMinor: 4000000 }, { amountMinor: 2500000 }] }))), 'conflicting row');
  assert.deepEqual((await ask(rows, { conflicts: dispute('hernia') })).amounts, [40000, 40000], 'a dispute on another treatment');
  assert.deepEqual((await ask(rows, { conflicts: COVERS.map((holding) => ({ holding, factKey: 'waiting_specific', scopeKey: 'cataract' })) })).amounts, [40000, 40000], 'a dispute on another key');
});

test('pin B: a scoped row stays in its own field and never joins the unscoped facts', async () => {
  const out = await ask(both('cataract', 40000, 'Cataract limit: Rs 40,000'));
  assert.deepEqual(out.answers.scopedSubLimits.map((item) => [item.holdingId, item.scopeKey, item.value.amountMinor]), COVERS.map((id) => [id, 'cataract', 4000000]));
  assert.equal(out.context.facts.some((fact) => fact.factKey === 'sub_limit'), false);
  assert.equal('scopedSubLimits' in plain.answers, false);
  assert.equal(plain.reads.some(([, input]) => input.allScopes), false, 'no extra read when no scoped sub-limit is stored');
});

test('pin C: no stored limit raises an amount', async () => {
  for (const amount of [1, 40000, 89999, 90000, 90001, 9000000]) for (const holdings of [COVERS, ['h-group'], ['h-retail']]) {
    const out = await ask(holdings.map((holding) => subLimit(holding, 'cataract', amount, `Cataract limit: Rs ${amount}`)));
    out.result.route.coverIds.forEach((id, index) => assert.ok(out.amounts[index] <= (holdings.includes(id) ? Math.min(amount, 90000) : 90000), `${amount} ${holdings}`));
  }
});

test('pin D: a row of another household or another holding never reaches the port', async () => {
  const foreign = [
    subLimit('h-group', 'cataract', 11111, 'Cataract limit: Rs 11,111', { household: 'hh-b' }), subLimit('h-other', 'cataract', 22222, 'Cataract limit: Rs 22,222', { household: 'hh-b' }),
    subLimit('h-other', 'cataract', 33333, 'Cataract limit: Rs 33,333'),
  ];
  const out = await ask(foreign);
  assert.equal(out.text, plain.text);
  assert.equal(out.answers.scopedSubLimits, undefined);
  const mine = await ask([...foreign, subLimit('h-retail', 'cataract', 40000, 'Cataract limit: Rs 40,000')]);
  assert.deepEqual(mine.answers.scopedSubLimits.map((item) => [item.holdingId, item.value.amountMinor]), [['h-retail', 4000000]]);
  for (const [, input] of mine.reads) assert.ok(input.householdId === HOUSEHOLD && COVERS.includes(input.holdingId));
  // Another adult is stopped by the owner check before any row is read, so the card only asks.
  const stranger = await ask(both('cataract', 40000, 'Cataract limit: Rs 40,000'), { adultId: 'adult-b' });
  assert.equal(stranger.loaded.kind, 'needs_answers');
  assert.equal(stranger.reads.length, 0);
});

test('pin E: two rows that both match give no amount, even with the same value', async () => {
  for (const amount of [40000, 25000]) noAmount(await ask([...both('cataract', 40000, 'Cataract limit: Rs 40,000'), ...both('ophthalmic', amount, `Ophthalmic limit: Rs ${amount}`)]), String(amount));
});

test('a limit next to a deductible has two possible orders, so no amount', async () => {
  noAmount(await ask([subLimit('h-retail', 'cataract', 40000, 'Cataract limit: Rs 40,000')], { onlyHolding: 'h-retail', deductible: 10000 }), 'deductible');
});

test('finding 1: a limit stored under another treatment still counts when its line names this one', async () => {
  for (const [scope, quote, message = CATARACT] of [
    ['hernia', 'Hernia, cataract: Rs 40,000'], ['hernia', 'Cataract: Rs 40,000'], ['hernia', 'Cataract, hernia, piles: Rs 40,000 each'], ['cataract', 'Cataract / hernia / hydrocele: Rs 40,000', 'Asha needs hernia surgery, the bill is Rs 1,00,000'],
    ['cataract', 'Cataract, knee: Rs 40,000', 'Asha needs a knee replacement, the bill is Rs 3,00,000'], ['renal', 'Kidney and heart ailments: Rs 40,000', 'Asha needs a heart bypass, the bill is Rs 4,00,000'],
  ]) noAmount(await ask(both(scope, 40000, quote), { message }), quote);
  for (const [scope, quote] of [['hernia', 'Hernia: Rs 40,000'], ['knee_replacement', 'Knee replacement: Rs 40,000']]) {
    assert.equal((await ask(both(scope, 40000, quote))).text, plain.text, quote);
  }
  noAmount(await ask(both('hernia', 40000, 'Hernia, piles, hydrocele: Rs 40,000 each')), 'a list with words the vocabulary does not know');
});

test('finding 2: a whole no-cap cell changes nothing, and one extra word makes it a cap', async () => {
  const cell = (text) => ask(unscoped('room_rent_text', { text }, `Room rent: ${text}`));
  for (const text of [
    'No room rent limit', 'No limit', 'No sub-limit', 'Unlimited', 'At Actuals', 'As per actuals', 'On actuals', 'Actuals', 'Actuals up to Sum Insured', 'ACTUALS UPTO SUM  INSURED.', 'Up to sum insured',
    'Covered up to Sum Insured', 'No restriction', 'No cap', 'Nil limit', 'Any room', 'Any room category', 'Nil', 'NA', 'N.A.',
  ]) assert.equal((await cell(text)).text, plain.text, text);
  for (const text of ['Single private room at actuals', 'Actuals up to Rs 5,000', 'No limit in network hospitals', 'Up to 1% of sum insured', 'No limit*', 'Any room except suite', 'Unlimited for Gold plan']) noAmount(await cell(text), text);
});

test('finding 3: the "within it" line names one cover and is true for that cover', async () => {
  const out = await ask([subLimit('h-group', 'cataract', 40000, 'Cataract limit: Rs 40,000')]);
  assert.deepEqual(out.amounts, [40000, 50000]);
  assert.ok(out.text.includes('Treatment limit on your group cover: Rs 40,000. The amount your group cover pays is within it.'), out.text);
  assert.equal(out.text.split('\n').filter((line) => line.includes('is within it')).length, 1, 'nothing is said about the cover with no limit');
});

test('finding 4: a reading that differs from an earlier confirmed choice is a dispute', async () => {
  const rows = both('cataract', 40000, 'Cataract limit: Rs 40,000');
  const chosen = (extra) => both('cataract', 60000, null, { tier: 'user_declaration', status: 'user_confirmed', captureMethod: 'conflict_resolution', ...extra });
  noAmount(await ask([...rows, ...chosen({ resolvesFactIds: ['an-older-row'] })]), 'new reading');
  assert.deepEqual((await ask(rows)).amounts, [40000, 40000], 'the reading on its own');
});

test('a limit the owner only stated removes the amount, follows a printed one, and proves nothing by itself', async () => {
  const owner = { tier: 'user_declaration', status: 'user_confirmed', captureMethod: 'box_confirm' };
  const DEPENDS = 'It depends on a limit on your group cover, so I have not worked out an amount.\nYou told me about a limit on your group cover. I have not read it in your documents.';
  const says = (out, name) => { noAmount(out, name); assert.ok(out.text.includes(DEPENDS), out.text); assert.ok(!/limit printed|is within it|two different readings/.test(out.text), out.text); };
  for (const scope of ['cataract', '']) {
    says(await ask(both(scope, 40000, null, owner)), `below the bill, scope "${scope}"`);
    says(await ask(both(scope, 95000, null, owner)), 'above the bill is not "within it"');
    says(await ask(both(scope, 0, null, owner)), 'zero is not "no cap"');
  }
  const printed = both('cataract', 40000, 'Cataract limit: Rs 40,000');
  assert.equal((await ask([...printed, ...both('cataract', 40000, null, owner)])).text, (await ask(printed)).text, 'the printed limit decides');
  says(await ask([...both('cataract', 40000, null, owner), ...both('cataract', 40000, null, { tier: 'ida_wording', status: 'extracted_unverified' })]), 'an insurer row with no quote does not hide it');
  assert.equal((await ask(both('hernia', 40000, null, owner))).text, plain.text, 'stated for another treatment');
  assert.equal((await ask([])).text, plain.text, 'nothing stated');
});

test('an ICU limit the owner only stated never prints the ICU line', async () => {
  const chosen = (extra) => unscoped('icu_limit', { amountMinor: 1000000 }, null, { tier: 'user_declaration', status: 'user_confirmed', captureMethod: 'conflict_resolution', ...extra });
  assert.equal((await ask(chosen())).text, plain.text);
  const asked = await ask(chosen(), { message: 'Asha needs cataract surgery with ICU stay, the bill is Rs 90,000' });
  noAmount(asked, 'ICU asked');
  assert.ok(!asked.text.includes('ICU limit is printed'), asked.text);
  const printed = unscoped('icu_limit', { amountMinor: 1000000 }, 'ICU charges: Rs 10,000');
  assert.ok((await ask([...printed, ...chosen()])).text.includes('An ICU limit is printed for your group cover.'), 'a printed row stands behind the choice');
});

test('finding 5: with equal money, the cover whose amount is known goes first', async () => {
  const room = (holding) => ({ ...subLimit(holding, '', 1, 'Room rent: Rs 5,000'), factKey: 'room_rent_limit', value: { amountMinor: 500000 } });
  const known = await ask([room('h-group')]);
  assert.deepEqual([known.result.route.coverIds, known.amounts], [['h-retail'], [90000]]);
  const other = await ask([room('h-retail')]);
  assert.deepEqual([other.result.route.coverIds, other.amounts], [['h-group'], [90000]]);
  assert.deepEqual((await ask([room('h-group'), room('h-retail')])).result.route.coverIds, ['h-group'], 'the old order when both are unknown');
  // Better money still wins: the cover with the smaller known limit does not pass the one with a room rent cap.
  noAmount(await ask([room('h-group'), subLimit('h-retail', 'cataract', 40000, 'Cataract limit: Rs 40,000')]), 'the better route has an unknown amount');
});

test('finding 6: an ICU cap is named and keeps the amount, unless the question is about an ICU stay', async () => {
  const money = unscoped('icu_limit', { amountMinor: 1000000 }, 'ICU charges: Rs 10,000');
  const line = 'ICU limit on your group cover: "ICU charges: Rs 10,000". If ICU is used, the payout can be lower.';
  const out = await ask(money);
  assert.deepEqual(out.amounts, plain.amounts);
  assert.equal(out.text.split('\n').filter((entry) => entry !== line).join('\n'), plain.text);
  assert.ok(out.text.includes(line), out.text);
  assert.ok((await ask(unscoped('icu_limit_text', { text: '2% of SI' }, 'ICU: 2% of SI'))).text.includes('"ICU: 2% of SI"'));
  assert.ok((await ask(unscoped('icu_limit', { amountMinor: 1000000 }, null))).text.includes('An ICU limit is printed for your group cover. If ICU is used, the payout can be lower.'));
  const icuLines = (result) => result.text.split('\n').filter((entry) => entry.includes('ICU limit'));
  const twice = [...money, ...unscoped('icu_limit_text', { text: '2% of SI' }, 'ICU: 2% of SI')];
  assert.deepEqual(icuLines(await ask(twice)), [line], 'two ICU facts give one line');
  const disputed = await ask(money, { conflicts: ['h-group', 'h-retail'].map((holding) => ({ holding, factKey: 'icu_limit', scopeKey: '' })) });
  assert.deepEqual(icuLines(disputed), ['An ICU limit is printed for your group cover. If ICU is used, the payout can be lower.'], 'a disputed limit is named without its words');
  for (const stay of ['ICU', 'I.C.U.', 'intensive care', 'critical care unit']) {
    const message = `Asha needs cataract surgery with ${stay} stay, the bill is Rs 90,000`;
    noAmount(await ask(money, { message }), stay);
    assert.deepEqual((await ask(unscoped('icu_limit_text', { text: 'No limit' }, 'ICU: No limit'), { message })).amounts, [90000], `${stay}, no cap`);
  }
});

test('the real chat service releases the lowered card and the Depends card unchanged', async () => {
  for (const [name, rows] of [
    ['lowered', both('cataract', 40000, 'Cataract limit: Rs 40,000')], ['per eye', both('cataract', 40000, 'Cataract: Rs 40,000 per eye')], ['no quote', both('cataract', 40000, null)],
    ['room money', unscoped('room_rent_limit', { amountMinor: 500000 }, 'Room rent: Rs 5,000')], ['room percent', unscoped('room_rent_text', { text: '1% of sum insured per day' }, 'Room rent: 1% of sum insured per day')],
    ['ICU', unscoped('icu_limit', { amountMinor: 1000000 }, 'ICU charges: Rs 10,000 per day')], ['ICU, no quote', unscoped('icu_limit_text', { text: '2% of SI' }, null)],
    ['unproven insurer value', both('cataract', 50000, 'Rs.50 k per eye', { tier: 'ida_wording' })],
    ['footnote star', unscoped('room_rent_text', { text: 'Covered*' }, 'Room rent: Covered*')], ['footnote digit', unscoped('room_rent_text', { text: 'No\u00b9' }, 'Room rent: No\u00b9')],
    ['footnote digit, no quote', unscoped('room_rent_text', { text: 'No\u00b9' }, null)],
    ['owner sub-limit', both('cataract', 40000, null, { tier: 'user_declaration', status: 'user_confirmed', captureMethod: 'conflict_resolution' })],
    ['owner room limit', unscoped('room_rent_limit', { amountMinor: 500000 }, null, { tier: 'user_declaration', status: 'user_confirmed', captureMethod: 'conflict_resolution' })],
    ['room type', unscoped('room_category', { value: 'single_private' }, 'Room category: single private')], ['room percent, no quote', unscoped('room_rent_text', { text: '1% of sum insured per day' }, null)],
  ]) {
    const out = await ask(rows);
    const chat = createOfflineChat({ mode: 'ok', taskAware: true, sent: [], env: { CHAT_ENABLED: 'true', CHAT_MODEL_ENABLED: 'true', CHAT_ROUTER_ENABLED: 'true', CHAT_CLAIM_ROUTE_ENABLED: 'true', HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true' }, claimRouteInputs: { load: async () => out.loaded } });
    const { answer, error } = await chat.ask('Which policy is best to claim for papa\'s bypass?');
    assert.equal(error, null, name);
    assert.equal(answer.answer, out.text, name);
    assert.equal(answer.card.verdict, 'unknown', name);
  }
});

const BILL_74 = 'Asha needs cataract surgery, the bill is Rs 74,000';
const HERNIA = 'Asha needs hernia surgery, the bill is Rs 1,00,000';
const BYPASS = 'Asha needs a heart bypass, the bill is Rs 4,00,000';
const ANGIOPLASTY = 'Asha needs an angioplasty, the bill is Rs 3,00,000';
const asMain = async (rows, message, name) => assert.equal((await ask(rows, { message })).text, (await ask([], { message })).text, name);
const disputes = (scope, quote, other) => [
  ['open conflict', both(scope, 30000, quote), { conflicts: COVERS.map((holding) => ({ holding, factKey: 'sub_limit', scopeKey: scope })) }],
  ['conflicting status', both(scope, 30000, quote, { status: 'conflicting', value: null }), {}],
  ['two unverified rows that disagree', [...both(scope, 30000, quote), ...both(scope, 25000, other)], {}],
];

test('a disputed list line still counts for every treatment it names', async () => {
  for (const [form, rows, extra] of disputes('hernia', 'Hernia, cataract: Rs 30,000', 'Hernia, cataract: Rs 25,000')) {
    const out = await ask(rows, { message: BILL_74, ...extra });
    noAmount(out, form);
    // The store holds one current row per holding, key, scope and tier (household_memory_facts_current_slot, migration 049), so two own-schedule
    // rows cannot both be current. The resolver keeps the later one, which is not a dispute to it, so that form may name the later line.
    if (form !== 'two unverified rows that disagree') assert.equal(/30,000|25,000/.test(out.text), false, `${form}: the disputed line is never printed`);
  }
  for (const [form, rows, extra] of disputes('hernia', 'Hernia: Rs 30,000', 'Hernia: Rs 25,000')) {
    assert.equal((await ask(rows, { message: BILL_74, ...extra })).text, (await ask([], { message: BILL_74 })).text, form);
  }
});

test('a choice that no longer covers a list line leaves no amount for a treatment the line names', async () => {
  const older = { tier: 'user_declaration', status: 'user_confirmed', captureMethod: 'conflict_resolution', resolvesFactIds: ['an-older-row'] };
  const out = await ask([...both('hernia', 30000, 'Hernia, cataract: Rs 30,000'), ...both('hernia', 25000, null, older)], { message: BILL_74 });
  noAmount(out, 'disputed list line');
  assert.equal(/30,000|25,000/.test(out.text), false, out.text);
});

test('a list with an item the vocabulary does not know may cover the asked treatment', async () => {
  for (const [scope, amount, quote, message] of [
    ['cancer', 120000, 'Cancer, CABG: Rs 1,20,000', BYPASS], ['hernia', 30000, 'Hernia, eye surgery: Rs 30,000', CATARACT], ['hernia', 90000, 'Hernia / PTCA: Rs 90,000', ANGIOPLASTY],
  ]) noAmount(await ask(both(scope, amount, quote), { message }), quote);
  await asMain(both('hernia', 40000, 'Hernia, dialysis: Rs 40,000'), CATARACT, 'every item is a known other treatment');
  await asMain(both('hernia', 40000, 'Hernia: Rs 40,000'), CATARACT, 'one item');
  await asMain(both('cataract', 40000, 'Cataract per eye: Rs 40,000'), HERNIA, 'one item with a condition');
});

test('an insurer reading whose quote does not hold the value takes the amount away, and is never printed', async () => {
  const rows = both('cataract', 50000, 'a) For Basic SI 5L- <10L- Rs.50 k per eye', { tier: 'ida_wording' });
  const out = await ask(rows, { message: CATARACT });
  noAmount(out, 'unproven value');
  assert.equal(/null|two different readings|Treatment limit on|50,000|Rs\.50/.test(out.text), false, out.text);
  await asMain(rows, HERNIA, 'another treatment');
});

test('a room cell with a footnote mark is never "no cap"', async () => {
  const cell = (factKey, text) => unscoped(factKey, { text }, `Room rent: ${text}`);
  for (const factKey of ['room_rent_text', 'room_category']) {
    for (const text of ['Covered*', 'No**', 'Yes#', 'Any room\u2020', 'Any room\u2021', 'No\u00a7', 'No\u00b9']) noAmount(await ask(cell(factKey, text)), `${factKey} ${text}`);
    for (const text of ['Covered', 'No', '-', 'Any room']) assert.equal((await ask(cell(factKey, text))).text, plain.text, `${factKey} ${text}`);
  }
});

test('every name of an intensive care unit counts as an ICU stay', async () => {
  const rows = unscoped('icu_limit', { amountMinor: 1000000 }, 'ICU charges: Rs 10,000');
  for (const unit of ['ICCU', 'NICU', 'PICU', 'CCU', 'critical care', 'coronary care unit']) {
    noAmount(await ask(rows, { message: `Asha had a stroke and is in ${unit}, the bill is Rs 90,000` }), unit);
  }
  const ward = await ask(rows, { message: 'Asha had a stroke and is in hospital, the bill is Rs 90,000' });
  assert.ok(ward.amounts.length > 0, ward.text);
  assert.equal(ward.text.split('\n').filter((line) => line.includes('ICU limit')).length, 1, ward.text);
});

test('"printed for" is said only when a document row stands behind the cap', async () => {
  const chosen = { tier: 'user_declaration', status: 'user_confirmed', captureMethod: 'conflict_resolution' };
  for (const [name, rows] of [
    ['scoped sub-limit', both('cataract', 40000, null, chosen)],
    ['room rupees', unscoped('room_rent_limit', { amountMinor: 500000 }, null, chosen)],
    ['room words', unscoped('room_rent_text', { text: 'Single private room, one per admission, general category hospitals only' }, null, chosen)],
  ]) {
    const out = await ask(rows);
    noAmount(out, name);
    assert.ok(out.text.startsWith('It depends on a limit on your group cover,'), `${name}: ${out.text}`);
    assert.equal(/printed/.test(out.text), false, `${name}: ${out.text}`);
  }
  // The owner settled two readings: the rows the choice cites are the document behind it.
  const read = both('cataract', 40000, 'Cataract limit: Rs 40,000');
  const backed = await ask([...read, ...both('cataract', 60000, null, { ...chosen, resolvesFactIds: COVERS.map((_, index) => `row-${12 + index}`) })]);
  noAmount(backed, 'a document row behind the choice');
  assert.ok(backed.text.startsWith('It depends on a limit printed for your group cover,'), backed.text);
});

test('a card with no safe amount drops the reasons that rest on amounts', async () => {
  const reasons = (out) => out.lines.flatMap((line) => line.templateIds).filter((id) => /^reason\.(BALANCE_ON_OTHER|PRIORITY_MONEY|DEFAULT_PRIORITY_MONEY)$/.test(id));
  assert.ok(reasons(plain).length > 0, 'the amount reason is shown while the amount is known');
  const out = await ask(unscoped('room_rent_limit', { amountMinor: 500000 }, 'Room rent: Rs 5,000'));
  assert.ok(out.result.reasons.some((reason) => /BALANCE_ON_OTHER|PRIORITY_MONEY/.test(reason.code)), 'the engine still returns the reason');
  assert.deepEqual(reasons(out), []);
});

test('the "within it" line is left out when the cover pays more than the cap', async () => {
  const out = await ask(both('cataract', 40000, 'Cataract limit: Rs 40,000'));
  // The engine cannot pay above an applied cap, so the card is handed a cap just under what is paid: its own check is what is under test.
  assert.ok(out.text.includes('is within it'));
  const wording = out.loaded.wording.map((item) => (item.cap?.state === 'used' ? { ...item, cap: { ...item.cap, amountInr: 39999 } } : item));
  const card = buildClaimRouteCard({ result: out.result, labels: out.loaded.labels, wording, exclusionsRead: out.loaded.exclusionsRead });
  assert.ok(card.lines.some((line) => line.id === 'money'), 'the amounts are still shown');
  assert.equal(card.lines.some((line) => line.text.includes('is within it')), false);
});

test('a disputed room cell takes the amount away even when the stored cell names no cap', async () => {
  for (const factKey of ['room_rent_text', 'room_category']) {
    const rows = unscoped(factKey, { text: 'At actuals' }, 'Room rent: At actuals');
    assert.equal((await ask(rows)).text, plain.text, factKey);
    noAmount(await ask(rows, { conflicts: COVERS.map((holding) => ({ holding, factKey, scopeKey: '' })) }), `${factKey}: open conflict`);
  }
});

test('a question naming two treatments of a category does not take the limit of one', async () => {
  const message = 'Asha needs a bypass and angioplasty, the bill is Rs 4,00,000';
  for (const [scope, quote] of [['angioplasty', 'Angioplasty limit: Rs 1,00,000'], ['bypass', 'Bypass limit: Rs 1,00,000']]) noAmount(await ask(both(scope, 100000, quote), { message }), quote);
});

test('a co-pay share is never worked out on a cover whose amount is unknown', async () => {
  const room = { ...subLimit('h-group', '', 1, 'Room rent: Rs 5,000'), factKey: 'room_rent_limit', value: { amountMinor: 500000 } };
  const out = await ask([room], { copayBp: { 'h-group': 2000, 'h-retail': 0 } });
  assert.deepEqual(out.result.route.coverIds, ['h-retail']);
  assert.ok(out.result.reasons.some((reason) => reason.code === 'COPAY_COST' && reason.refs.includes('covers.h-group.copayPct')), 'the co-pay of the other cover is weighed');
  assert.equal('copayInr' in out.result.showValues, false, JSON.stringify(out.result.showValues));
});

test('an unverified own reading that an earlier choice does not cover is reported as two readings', async () => {
  const older = { tier: 'user_declaration', status: 'user_confirmed', captureMethod: 'conflict_resolution', resolvesFactIds: ['an-older-row'] };
  const out = await ask([...both('cataract', 40000, 'Cataract limit: Rs 40,000'), ...both('cataract', 60000, null, older)]);
  noAmount(out, 'new reading after a choice');
  assert.ok(out.text.includes('Your documents show two different readings of a limit on'), out.text);
});

test('a plain limit read for this treatment is not also called unread', async () => {
  const out = await ask(both('cataract', 40000, 'Cataract limit: Rs 40,000'), { deductible: 10000 });
  noAmount(out, 'a limit next to a deductible');
  assert.equal(out.loaded.wording.some((item) => item.unread === 'sub_limit'), false);
  assert.equal(plain.loaded.wording.some((item) => item.unread === 'sub_limit'), true, 'the marker is there when nothing was read');
});

// One document printing a limit two ways is stored as conflicting and opens no conflict row, so the row itself is the only sign of a limit.
const twoReadings = (holdings) => holdings.flatMap((holding) => [
  ['room_rent_text', [{ text: '1% of Sum Insured' }, { text: 'Single private room' }]], ['room_rent_limit', [{ amountMinor: 300000 }, { amountMinor: 500000 }]],
].map(([factKey, alternatives]) => ({ ...subLimit(holding, '', 1, 'Room rent'), factKey, value: null, status: 'conflicting', alternatives })));
const twoSubLimits = (holdings) => holdings.map((holding) => subLimit(holding, '', 1, 'Sub-limit', { value: null, status: 'conflicting', alternatives: [{ amountMinor: 3000000 }, { amountMinor: 5000000 }] }));

test('two readings of a limit in one document take the amount away, said once', async () => {
  for (const [name, rows, unread] of [['room', twoReadings(COVERS), 'I have not read the room rent limit'], ['sub-limit', twoSubLimits(COVERS), 'I have not read any limit for this treatment']]) {
    const out = await ask(rows, { message: BILL_74 });
    noAmount(out, name);
    assert.equal(out.text.split('\n').filter((line) => line.includes('two different readings')).length, 1, `${name}: ${out.text}`);
    assert.equal(out.text.includes(unread), false, `${name}: ${out.text}`);
  }
});

test('two readings on another household or an unclaimed cover change nothing', async () => {
  const main = (await ask([], { message: BILL_74 })).text;
  for (const build of [twoReadings, twoSubLimits]) {
    assert.equal((await ask(build(COVERS).map((row) => ({ ...row, household: 'hh-b' })), { message: BILL_74 })).text, main, 'another household');
    const unclaimed = await ask(build(['h-retail']), { message: BILL_74 });
    assert.deepEqual(unclaimed.result.route.coverIds, ['h-group']);
    assert.equal(unclaimed.text, main, 'a cover the route does not claim');
  }
});

test('a list is read however it is joined, and whether the amount comes before or after it', async () => {
  for (const [scope, quote, message] of [
    ['hernia', 'Rs 30,000 for hernia, eye surgery', CATARACT], ['cancer', 'Cancer or PTCA: Rs 30,000', ANGIOPLASTY], ['hernia', 'Hernia \u2022 eye surgery: Rs 30,000', CATARACT],
  ]) noAmount(await ask(both(scope, 30000, quote), { message }), quote);
  for (const quote of ['Hernia: up to Rs 30,000', 'Hernia maximum Rs 30,000', 'Sub-limits: Hernia: Rs 30,000']) await asMain(both('hernia', 30000, quote), CATARACT, quote);
});

test('a cap that takes the amount away is not also called unread', async () => {
  const out = await ask(unscoped('room_rent_text', { text: 'Single private room' }, 'Room rent: Single private room'));
  noAmount(out, 'room words');
  assert.equal(out.text.includes('I have not read the room rent limit'), false, out.text);
});
