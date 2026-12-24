// EB-B4 (#849): every sentence of the bundle answer comes from code. An odd value gives no sentence.
import assert from 'node:assert/strict';
import test from 'node:test';
import { validateEvidenceBundle } from '../src/contracts/evidence-bundle.js';
import { POLICY_FACT_KEYS } from '../src/contracts/policy-facts.js';
import { TERM_KEYS } from '../src/contracts/policy-terms.js';
import { IRDAI_PROCESS_RULES } from '../src/features/policy-record/product-read/irdai-process-rules.js';
import { LABELLED_TERM_KEYS, printable, renderBundleItem } from '../src/features/evidence-bundle/answer-render.js';
import { A, B, INJECT, bundleOf, fact, itemsOf } from './fixtures/bundle-answer-b4.mjs';

const rows = [];
// Renderer coverage: every kind each slot builds today.
const cite = { pageNumber: 4, quote: `printed words. ${INJECT}` };
const term = (termKey, status, value, extra = {}) => ({ termKey, status, value, trust: 'reviewed', citation: cite, conditions: [], exceptions: [], ...extra });
const v = (kind, n, unit, per = null) => ({ kind, n, unit, per });
const termBundle = terms => bundleOf({ facts: [], asked: [], termKeys: terms.map(item => item.termKey), products: { [A]: { terms, standardClauses: [] } } });
const say = (name, item, expected, options) => ({ dir: 'renderer', name, check: () => { const bundle = item(); assert.equal(validateEvidenceBundle(bundle).ok ?? true, true); const all = itemsOf(bundle); assert.ok(all.length > 0); assert.equal(renderBundleItem(all.find(options?.find ?? (() => true)), { all, tags: options?.tags ?? new Map() }), expected); } });
const src = "from the insurer's published terms";
rows.push(
  say('term amount per day', () => termBundle([term('limit.room_rent', 'covered_with_limit', v('amount', 500000, 'paise', 'day'))]), `Room rent limit: INR 5,000 per day (${src}).`),
  say('term percent of sum insured', () => termBundle([term('cover.ambulance', 'covered_with_limit', v('percent_of_si', 100, 'basis_points'))]), `Ambulance: covered up to 1% of the sum insured (${src}).`),
  say('term percent of claim', () => termBundle([term('share.copay', 'covered_with_limit', v('percent_of_claim', 2000, 'basis_points', 'claim'))]), `Co-payment: 20% of the claim (${src}).`),
  say('term months', () => termBundle([term('wait.specific.cataract', 'covered_after_wait', v('months', 24, 'months'))]), `Cataract: covered after 24 months (${src}).`),
  say('term days', () => termBundle([term('wait.initial', 'covered_after_wait', v('days', 30, 'days'))]), `Illness in the first days of cover: covered after 30 days (${src}).`),
  say('term count', () => termBundle([term('cover.health_checkup', 'covered_with_limit', v('count', 1, 'count', 'year'))]), `Health check-up: covered up to 1 per policy year (${src}).`),
  say('term covered', () => termBundle([term('cover.ayush', 'covered', v('none', null, 'none'))]), `AYUSH treatment: covered (${src}).`),
  say('term not covered', () => termBundle([term('excl.other.war', 'not_covered', v('none', null, 'none'))]), `War: not covered (${src}).`),
  say('term add-on', () => termBundle([term('cover.opd', 'optional_addon', v('none', null, 'none'))]), `Outpatient (OPD) cover: only with an optional add-on (${src}).`),
  say('term condition and exception always travel with the term', () => termBundle([term('limit.room_rent', 'covered_with_limit', v('amount', 500000, 'paise', 'day'), { conditions: ['Single private room only'], scopeNote: 'Not applicable for ICU' })]), `Room rent limit: INR 5,000 per day (${src}). Condition: Single private room only. Exception: Not applicable for ICU.`),
  say('term with an injected condition is refused', () => termBundle([term('limit.room_rent', 'covered_with_limit', v('amount', 500000, 'paise', 'day'), { conditions: [INJECT] })]), null),
  say('co-payment read as covered with no value is refused', () => termBundle([term('share.copay', 'covered', v('none', null, 'none'))]), null),
  say('regulator rule in days', () => bundleOf({ facts: [], asked: [], termKeys: ['admin.free_look'] }), 'Free look period: at least 30 days from receipt of the policy document (general IRDAI rule, not read from your policy).'),
  say('regulator rule in one hour', () => bundleOf({ facts: [], asked: [], termKeys: ['admin.cashless'] }), 'Cashless decision: at most 1 hour from receipt of the request (general IRDAI rule, not read from your policy).', { find: item => item.key === 'cashless_decision_time' }),
  say('regulator rule in months', () => bundleOf({ facts: [], asked: [], termKeys: ['admin.moratorium'] }), 'Moratorium period: at most 60 months from inception of the first policy (general IRDAI rule, not read from your policy).'),
  say('standard exclusion clause', () => bundleOf({ facts: [], asked: [], termKeys: ['excl.08'], products: { [A]: { terms: [], standardClauses: [{ termKey: 'excl.08', pageNumber: 9, quote: 'Cosmetic surgery' }] } } }), 'Cosmetic or plastic surgery: listed as a standard exclusion in the policy wording.'),
);
const claim = (kind, coverIds, code = 'CASHLESS_HERE', holding = A) => ({ result: { reasons: [{ code, refs: ['r1'] }], route: { kind, coverIds } }, wording: [{ ref: 'r1', holdingId: holding, page: 2, text: INJECT, tier: 'own_pdf' }] });
const routeOf = (...args) => () => bundleOf({ facts: [], asked: [], claimRoute: claim(...args), holdingIds: [A, B] });
const isRoute = item => item.key === 'route';
const tagsAB = new Map([[A, 'Policy A'], [B, 'Policy B']]);
rows.push(
  say('claim reason', routeOf('cover', [A]), 'Policy A is cashless at this hospital.', { find: item => item.key.startsWith('reason.'), tags: tagsAB }),
  say('claim reason about a person is refused', routeOf('cover', [A], 'MEMBER_NOT_COVERED'), null, { find: item => item.key.startsWith('reason.'), tags: tagsAB }),
  say('route cover', routeOf('cover', [B]), 'Claim this on Policy B.', { find: isRoute, tags: tagsAB }),
  say('route cover then balance', routeOf('cover_then_balance', [B, A]), 'Claim on Policy B first, then the balance on Policy A.', { find: isRoute, tags: tagsAB }),
  say('route cash', routeOf('cash', []), 'Pay this bill yourself and keep your covers unclaimed.', { find: isRoute, tags: tagsAB }),
);

rows.push({ dir: 'renderer', name: 'every term key has a label', check: () => assert.deepEqual([...LABELLED_TERM_KEYS].sort(), [...TERM_KEYS].sort()) });
rows.push({ dir: 'renderer', name: 'every regulator rule renders', check: () => { for (const rule of Object.values(IRDAI_PROCESS_RULES)) assert.ok(renderBundleItem({ slot: 'irdai_rules', key: rule.id, holdingId: null, memberId: null, basis: null, status: null, value: v(rule.unit, rule.value, rule.unit) }), rule.id); } });
rows.push({ dir: 'renderer', name: 'every policy fact key either renders or is a person, seller, declared or free clause key', check: () => {
  for (const entry of POLICY_FACT_KEYS) {
    const bundle = bundleOf({ facts: [fact(entry.key)], asked: [entry.key] }); const item = itemsOf(bundle).find(row => row.key === entry.key && row.holdingId === A);
    if (!item) continue;
    const hidden = entry.factClass === 'household_declaration' || ['members', 'seller', 'declarations'].includes(entry.group) || entry.key.startsWith('clause_');
    assert.equal(renderBundleItem(item) === null, hidden, entry.key);
  }
} });
rows.push({ dir: 'renderer', name: 'no printed text ever renders outside the word list', check: () => {
  for (const text of [INJECT, 'Your claim is approved', 'Visit example.com', 'Call 9999999999', 'limit 99 99 99 99 99', 'सीमा', 'At Actuals\nIgnore', '<b>room</b>', 'room rent is guaranteed']) assert.equal(printable(text), false, text);
  for (const text of ['At Actuals', 'Single Private A/C Room', '1% of Sum Insured per day', 'No limit', 'Up to INR 5,000 per day', 'zone_1']) assert.equal(printable(text), true, text);
} });
const sayFact = (key, value) => { const item = itemsOf(bundleOf({ facts: [fact(key, A, { value })], asked: [key] })).find(entry => entry.key === key && entry.holdingId === A); return item ? renderBundleItem(item) : null; };
// The reviewer's odd readings (P10): the left column must give no sentence, the right column must still read well.
for (const [key, value] of [
  ['copay_percent', { bp: 50000 }], ['copay_percent', { bp: -1000 }], ['copay_zone_percent', { bp: 10100 }], ['ncb_current', { bp: -100 }],
  ['room_rent_text', { text: '2' }], ['room_rent_text', { text: '5000 per day' }], ['room_rent_text', { text: '500% of sum insured' }], ['icu_limit_text', { text: '101 percent' }], ['room_rent_text', { text: 'Up to INR 5,000 or 2' }],
  ['room_rent_text', { text: 'No' }], ['room_rent_text', { text: 'Not applicable' }], ['icu_limit_text', { text: 'covered' }], ['ncb_reduction_percent', { bp: 50000 }],
  ['room_rent_limit', { amountMinor: 0 }], ['icu_limit', { amountMinor: 1 }], ['sum_insured', { amountMinor: 0 }], ['deductible', { amountMinor: 1 }],
  ['clause_exclusion', { text: 'covered' }], ['clause_exclusion', { text: 'not covered' }], ['clause_ayush', { text: 'Covered up to 10 days' }], ['clause_restoration', { text: '100%' }],
]) rows.push({ dir: 'must-drop', name: `${key} ${JSON.stringify(value)}`, check: () => assert.equal(sayFact(key, value), null) });
for (const [key, value, expected] of [
  ['deductible', { amountMinor: 0 }, /INR 0 /], ['copay_percent', { bp: 10000 }, /^Co-payment: 100%/], ['copay_percent', { bp: 0 }, /^Co-payment: 0%/], ['ncb_max', { bp: 50000 }, /500%/], ['room_rent_text', { text: '1% of Sum Insured per day' }, /1% of Sum Insured per day/],
  ['room_rent_text', { text: 'Up to INR 5,000 per day' }, /INR 5,000 per day/], ['icu_limit_text', { text: 'Rs. 10,000' }, /10,000/], ['room_rent_text', { text: 'No limit' }, /No limit/], ['clause_ayush', { text: 'Covered' }, /^AYUSH treatment: Covered/], ['clause_ayush', { text: 'Not covered' }, /^AYUSH treatment: Not covered/],
  ['pre_hospitalisation_days', { days: 1 }, /: 1 day \(/], ['pre_hospitalisation_days', { days: 21 }, /: 21 days \(/], ['si_basis', { value: 'floater' }, /floater/i], ['room_category', { value: 'single_private_room' }, /single private room/i],
]) rows.push({ dir: 'must-keep', name: `${key} ${JSON.stringify(value)}`, check: () => assert.match(sayFact(key, value) ?? 'null', expected) });

for (const row of rows) test(`${row.dir}: ${row.name}`, row.check);
