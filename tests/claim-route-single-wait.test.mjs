// One policy on file: a wait that was read and cannot be shown to be over never gets "the claim goes to it". The rows run the real claim-input service,
// port, engine and card over synthetic in-memory rows; the last ones run the real chat service with a stub model that is never called.
import assert from 'node:assert/strict';
import test from 'node:test';
import { SINGLE_COVER_LINES } from '../src/features/insurance-rules/claim-route-card.js';
import { buildClaimRouteScenario } from '../src/features/insurance-rules/claim-route-inputs.js';
import { createClaimRoutePort } from '../src/backend/services/claim-route-port.js';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { resolveMembers } from '../src/features/household-reasoning/member-resolve.js';
import { askWorld, subLimit } from './support/claim-cap-world.mjs';

const TODAY = '2026-12-25';
const NEW = '2025-12-01';
const OLD = '2015-06-01';
const MEMBERS = [{ id: 'm-ravi', relation: 'self', names: ['Ravi'] }, { id: 'm-asha', relation: 'spouse', names: ['Asha'] }];
const row = (factKey, value, quote, extra = {}) => ({ household: 'hh-a', holding: 'h-retail', factKey, scopeKey: '', value, quote, tier: 'own_pdf', status: 'extracted_unverified', ...extra });
const months = (n, unit = 'month') => ({ days: unit === 'day' ? n : unit === 'year' ? n * 365 : Math.floor(n / 12) * 365 + (n % 12) * 30, original: [{ amount: n, unit }] });
const MAT = (n = 24, tail = '', extra) => row('waiting_maternity', months(n), `Maternity waiting period: ${n} months${tail}`, extra);
const PED = (n = 36, tail = '') => row('waiting_ped', months(n), `Pre-existing disease waiting period: ${n} months${tail}`);
const SPECIFIC = (scopeKey = 'specific_diseases', extra) => row('waiting_specific', months(24), scopeKey === 'specific_diseases' ? 'Specific waiting period: 24 months' : `Waiting period for ${scopeKey.replaceAll('_', ' ')}: 24 months`, { scopeKey, ...extra });
const INITIAL = row('waiting_initial', months(30, 'day'), 'Initial waiting period: 30 days');
const zero = (factKey, quote) => row(factKey, { days: 0 }, quote);
const ask = (what, who = "my wife's ") => `Which policy should I claim from for ${who}${what}?`;
const has = (memberId, label) => ({ memberId, kind: 'pre_existing_disease', label, declaredToInsurer: true });

// since: Asha's start date. ravi: Ravi's. named false: nobody is named in the question; 'read': the real member resolver reads it.
async function answer({ q = ask('delivery'), rows = [], conflicts = [], since = OLD, ravi = since, named = true, declarations = [], members = MEMBERS, memberRows = null, answered = false, today = TODAY }) {
  const out = await askWorld({ rows, conflicts, message: answered ? `${q} Bill Rs 90,000` : q, sole: {
    today, answered, members, declarations, resolved: named === 'read' ? resolveMembers(q, members) : named ? { hits: [{ memberId: 'm-asha' }], ambiguous: false } : null,
    memberRows: memberRows ?? [{ memberId: 'm-ravi', state: 'confirmed', insuredSince: ravi }, { memberId: 'm-asha', state: 'confirmed', insuredSince: since }],
  } });
  const { loaded } = out;
  const verdict = loaded.kind === 'single_cover' ? 'firm' : loaded.kind === 'scenario' ? `route:${out.result.route.kind}` : loaded.missing[0].key === 'open_wait' ? 'depends' : `ask:${loaded.missing.map((item) => item.key).join('+')}`;
  return { ...out, verdict };
}
const lineIds = (out) => out.lines.map((line) => line.id);
const STEP_IDS = ['single_cover_planned_stay', 'single_cover_reimbursement', 'single_cover_other_cover'];

// The two adults are old; the daughters joined last month.
const GIRLS = (n, adults = OLD) => {
  const girls = [{ id: 'm-tara', relation: 'daughter', names: ['Tara'] }, { id: 'm-mira', relation: 'daughter', names: ['Mira'] }].slice(0, n);
  return { members: [...MEMBERS, ...girls], memberRows: [...MEMBERS, ...girls].map(({ id }) => ({ memberId: id, state: 'confirmed', insuredSince: id === 'm-ravi' || id === 'm-asha' ? adults : NEW })) };
};

const UNLISTED = ' I could not confirm whether this treatment is on the list this wait covers.';
const UNPROVEN = 'I could not confirm that this wait is over.';
const DEPENDS = [
  ['maternity running', { rows: [MAT()], since: NEW }, 'maternity printed on your schedule: counted from the cover start I have, this wait ends on 1 December 2027.'],
  ['maternity ends tomorrow', { rows: [MAT()], since: '2024-12-26' }, 'ends on 26 December 2026.'],
  ['printed days are counted as days', { rows: [row('waiting_maternity', months(90, 'day'), 'Maternity waiting period: 90 days')], since: '2026-12-01' }, 'ends on 1 March 2027.'],
  ['printed days end one day after the same number of months', { rows: [row('waiting_maternity', months(90, 'day'), 'Maternity waiting period: 90 days')], since: '2026-02-01', today: '2026-05-01' }, 'ends on 2 May 2026.'],
  ['a length the engine has no months for', { rows: [MAT(18)], since: '2026-06-01' }, 'ends on 1 December 2027.'],
  ['policy old, member added later', { rows: [MAT()], since: '2026-02-01', ravi: OLD }, 'ends on 1 February 2028.'],
  ['wait read from the insurer wording', { rows: [MAT(24, '', { tier: 'ida_wording' })], since: NEW }, 'maternity printed in your policy wording: counted'],
  ['wait only stated by the owner', { rows: [MAT(24, '', { tier: 'user_declaration', status: 'user_confirmed', captureMethod: 'reading_confirm' })], since: NEW }, 'maternity you told me about: I could not confirm'],
  ['a printed wait the owner confirmed', { rows: [MAT(), MAT(24, '', { tier: 'user_declaration', status: 'user_confirmed', captureMethod: 'reading_confirm', resolvesFactIds: ['row-6'] })], since: NEW }, 'printed on your schedule: counted from the cover start I have, this wait ends on 1 December 2027.'],
  ['a waiver does not end a running wait', { rows: [MAT(24, ', waived with rider')], since: NEW }, 'ends on 1 December 2027.'],
  ['all answers given', { rows: [MAT()], since: NEW, answered: true }, 'ends on 1 December 2027.'],
  ['member start date missing', { rows: [MAT()], since: null }, UNPROVEN],
  ['member start date impossible (finding 8)', { rows: [MAT()], since: '2015-02-31' }, UNPROVEN],
  ['declared condition running', { q: ask('diabetes treatment'), rows: [PED()], since: NEW, declarations: [has('m-asha', 'Diabetes')] }, 'pre-existing diseases printed on your schedule: counted from the cover start I have, this wait ends on 1 December 2028.'],
  ['accident does not lift a maternity wait', { q: ask('accident delivery'), rows: [MAT()], since: NEW }, 'ends on 1 December 2027.'],
  ['accident does not lift a pre-existing wait', { q: ask('accident knee replacement'), rows: [PED()], since: NEW, declarations: [has('m-asha', 'Arthritis')] }, 'ends on 1 December 2028.'],
  ['two treatments keep the pre-existing wait (finding 4)', { q: ask('diabetes and cataract'), rows: [PED()], since: '2025-06-01', declarations: [has('m-asha', 'Diabetes')] }, 'ends on 1 June 2028.'],
  ['two treatments, maternity over (finding 4)', { q: ask('diabetes and delivery'), rows: [MAT(), PED()], since: '2024-06-01', declarations: [has('m-asha', 'Diabetes')] }, 'pre-existing diseases printed on your schedule: counted from the cover start I have, this wait ends on 1 June 2027.'],
  ['condition no list knows (finding 5)', { q: ask('knee replacement'), rows: [PED()], since: NEW, declarations: [has('m-asha', 'Arthritis')] }, 'ends on 1 December 2028.'],
  ['condition "Other" (finding 5)', { q: ask('hernia'), rows: [PED()], since: NEW, declarations: [has('m-asha', 'Other')] }, 'ends on 1 December 2028.'],
  ['a second condition in one label (finding 5)', { q: ask('bypass'), rows: [PED()], since: NEW, declarations: [has('m-asha', 'Diabetes and heart disease')] }, 'ends on 1 December 2028.'],
  ['treatment not named, condition declared (finding 5)', { q: ask('surgery'), rows: [PED()], since: NEW, declarations: [has('m-asha', 'Diabetes')] }, 'ends on 1 December 2028.'],
  ['nobody named, nobody read', { q: ask('delivery', ''), rows: [MAT()], named: false, memberRows: [] }, UNPROVEN],
  ['zero with a rider (finding 2)', { rows: [zero('waiting_maternity', 'Maternity waiting period: 0 months with rider')] }, UNPROVEN],
  ['zero for some members (finding 2)', { rows: [zero('waiting_maternity', 'Maternity waiting period: 0 months for existing members, 24 months for others')] }, UNPROVEN],
  ['zero with a footnote (finding 2)', { rows: [zero('waiting_maternity', 'Maternity waiting period: 0*')] }, UNPROVEN],
  ...['dialysis', 'cataract', 'dengue', 'fracture', 'accident fracture', 'bypass'].map((what) => [`diabetes declared, any treatment: ${what}`, { q: ask(what), rows: [PED()], since: NEW, declarations: [has('m-asha', 'Diabetes')] }, 'ends on 1 December 2028.']),
  ['hypertension and stroke', { q: ask('stroke'), rows: [PED()], since: NEW, declarations: [has('m-asha', 'Hypertension')] }, 'ends on 1 December 2028.'],
  ['a listed condition, start date missing', { q: ask('dengue'), rows: [PED()], since: null, memberRows: [{ memberId: 'm-asha', state: 'confirmed', insuredSince: null, listedConditions: { ids: ['diabetes'], raw: ['Diabetes'] } }] }, UNPROVEN],
  ...['cataract', 'hernia', 'knee replacement', 'dengue and hernia', 'dengue and piles'].map((what) => [`specific wait running: ${what}`, { q: ask(what), rows: [SPECIFIC()], since: NEW }, 'specific illnesses and procedures printed on your schedule: counted from the cover start I have, this wait ends on 1 December 2027.']),
  ...['gallbladder surgery', 'ligament surgery', 'appendix', 'bypass', 'chemo', 'dialysis', 'stroke', 'fracture', 'skin surgery', 'cosmetic surgery', 'diabetes treatment', 'surgery', 'kidney stone surgery', 'dengue and bypass'].map((what) =>
    [`specific wait running, treatment not known to be on the list: ${what}`, { q: ask(what), rows: [SPECIFIC()], since: NEW }, `ends on 1 December 2027.${UNLISTED}`]),
  ['delivery, maternity wait over', { rows: [SPECIFIC(), zero('waiting_maternity', 'Maternity waiting period: 0 months')], since: NEW }, UNLISTED],
  ['a wait read for hernia only, cataract asked', { q: ask('cataract'), rows: [SPECIFIC('hernia')], since: NEW }, UNLISTED],
  ['a specific row that names the infection', { q: ask('dengue'), rows: [row('waiting_specific', months(24), 'Specific waiting period (dengue, hernia): 24 months', { scopeKey: 'specific_diseases' })], since: NEW }, 'ends on 1 December 2027.'],
  ['not on the list, start date missing', { q: ask('bypass'), rows: [SPECIFIC()], since: null }, `${UNPROVEN}${UNLISTED}`],
  ['specific wait stored without a scope', { q: ask('cataract'), rows: [SPECIFIC('')], since: NEW }, 'ends on 1 December 2027.'],
  ['specific wait read for the asked illness', { q: ask('knee replacement'), rows: [SPECIFIC('knee_replacement')], since: NEW }, 'ends on 1 December 2027.'],
  ['specific wait whose row names the asked treatment', { q: ask('gallbladder surgery'), rows: [row('waiting_specific', months(24), 'Specific waiting period (hernia, gallbladder): 24 months', { scopeKey: 'specific_diseases' })], since: NEW }, 'ends on 1 December 2027.'],
  ['specific wait in insurer wording that does not print its length', { q: ask('cataract'), rows: [row('waiting_specific', months(24), 'Specific diseases have a waiting period.', { scopeKey: 'specific_diseases', tier: 'ida_wording' })], since: NEW }, 'printed in your policy wording: I could not confirm'],
  ['specific wait, start date missing', { q: ask('cataract'), rows: [SPECIFIC()], since: null }, UNPROVEN],
  ['specific wait printed with two lengths', { q: ask('cataract'), rows: [SPECIFIC('specific_diseases', { status: 'conflicting', value: null })] }, UNPROVEN],
  ['initial wait running', { q: ask('dengue'), rows: [INITIAL], since: '2026-12-10' }, 'initial waiting period printed on your schedule: counted from the cover start I have, this wait ends on 9 January 2027.'],
  ...["hernia, office or personal accident policy", 'cataract, the one with accidental cover', 'hernia or accident', 'accident cataract', 'knee replacement, her accident was ten years ago'].map((what) =>
    [`an accident word lifts nothing next to a listed illness: ${what}`, { q: ask(what), rows: [SPECIFIC()], since: NEW }, 'ends on 1 December 2027.']),
  ...['bypass, office or personal accident policy', 'gallbladder surgery, like an accident', 'accident insurance surgery', 'dengue surgery', 'dengue and sinus surgery', 'malaria operation', 'dengue procedure', 'dengue and two surgeries', 'dengue and kidney stone'].map((what) =>
    [`not an accident and not only an infection: ${what}`, { q: ask(what), rows: [SPECIFIC()], since: NEW }, UNLISTED]),
  ['the row names the injury', { q: ask('accident fracture'), rows: [row('waiting_specific', months(24), 'Specific waiting period (fracture, hernia): 24 months', { scopeKey: 'specific_diseases' })], since: NEW }, 'ends on 1 December 2027.'],
  ...['dengue, office or personal accident policy', 'dengue and accident', 'accident hernia', 'accident and piles', 'accident and kidney stone'].map((what) => [`initial wait, an illness is named: ${what}`, { q: ask(what), rows: [INITIAL], since: '2026-12-10' }, 'ends on 9 January 2027.']),
  ['a bare number that may be days or months: the later end, with no date', { rows: [row('waiting_maternity', { days: 90 }, 'Maternity waiting period: 90')], since: '2026-07-01', today: '2026-09-30' }, null],
  ['a wait read for hernia only, an infection and another listed illness asked', { q: ask('dengue and piles'), rows: [SPECIFIC('hernia')], since: NEW }, UNLISTED],
  ['nobody read and no member loaded', { q: ask('delivery', ''), rows: [MAT()], named: false, members: [], memberRows: [] }, UNPROVEN],
  ['everyone marked not on the policy', { q: ask('delivery', ''), rows: [MAT()], named: false, memberRows: MEMBERS.map(({ id }) => ({ memberId: id, state: 'not_on_policy', insuredSince: OLD })) }, UNPROVEN],
  ['a printed pre-existing length with "not applicable" in its row', { q: ask('bypass'), rows: [PED(36, ', not applicable to accidents')], since: NEW, declarations: [has('m-asha', 'Diabetes')] }, 'ends on 1 December 2028.'],
  // The own schedule row wins; a wording with another length takes the date away while either is running.
  ['own specific wait over, the wording still running', { q: ask('hernia'), rows: [SPECIFIC('specific_diseases', { value: months(12), quote: 'Specific waiting period: 12 months' }), SPECIFIC('specific_diseases', { value: months(36), quote: 'Specific waiting period: 36 months', tier: 'ida_wording' })], since: '2025-01-15' }, UNPROVEN],
  ['own specific wait running, the wording over', { q: ask('hernia'), rows: [SPECIFIC('specific_diseases', { value: months(36), quote: 'Specific waiting period: 36 months' }), SPECIFIC('specific_diseases', { value: months(12), quote: 'Specific waiting period: 12 months', tier: 'ida_wording' })], since: '2025-01-15' }, UNPROVEN],
  ['own maternity wait over, the wording still running', { rows: [MAT(12), MAT(36, '', { tier: 'ida_wording' })], since: '2025-01-15' }, UNPROVEN],
  ['own pre-existing wait running, the wording over', { q: ask('bypass'), rows: [PED(36), { ...PED(12), tier: 'ida_wording' }], since: '2025-01-15', declarations: [has('m-asha', 'Diabetes')] }, UNPROVEN],
  ['own wait and wording agree: the date stays', { rows: [MAT(), MAT(24, '', { tier: 'ida_wording' })], since: NEW }, 'printed on your schedule: counted from the cover start I have, this wait ends on 1 December 2027.'],
  ['only a child is on the policy', { q: ask('delivery', ''), rows: [MAT()], named: false, members: GIRLS(1).members, memberRows: GIRLS(1).memberRows.map((item) => (item.memberId === 'm-tara' ? item : { ...item, state: 'not_on_policy' })) }, 'ends on 1 December 2027.'],
  ['two rows of one person with different dates', { rows: [MAT()], memberRows: [NEW, '2025-11-01'].map((insuredSince) => ({ memberId: 'm-asha', state: 'confirmed', insuredSince })) }, UNPROVEN],
  ['the row that names the treatment is shown before a longer one that does not', { q: ask('cataract'), rows: [SPECIFIC('cataract'), row('waiting_specific', months(36), 'Waiting period for hernia: 36 months', { scopeKey: 'hernia' })], since: NEW }, 'ends on 1 December 2027.'],
  ['two readings of one wait in dispute', { q: ask('bypass'), rows: [PED()], conflicts: [{ holding: 'h-retail', factKey: 'waiting_ped', scopeKey: '' }], declarations: [has('m-asha', 'Diabetes')] }, UNPROVEN],
  ['a scoped specific wait in dispute', { q: ask('hernia'), rows: [SPECIFIC()], conflicts: [{ holding: 'h-retail', factKey: 'waiting_specific', scopeKey: 'specific_diseases' }] }, UNPROVEN],
  ...[['nobody read', []]].map(([who, memberRows]) =>
    [`a declared condition of a member with no linked row: ${who}`, { q: ask('bypass', ''), rows: [PED()], named: false, memberRows, declarations: [has('m-asha', 'Diabetes')] }, 'depends on']),
  ['initial wait, start date missing, old policy', { q: ask('dengue'), rows: [INITIAL], since: null }, UNPROVEN],
  // b: with no treatment or two named, every read wait could apply.
  ...['surgery', 'dengue and fracture', 'stroke and cataract'].map((what) => [`not exactly one treatment, maternity wait running: ${what}`, { q: ask(what), rows: [MAT()], since: NEW }, 'ends on 1 December 2027.']),
  ['c: a "Nil" on one wait proves nothing for another', { q: ask('cataract'), rows: [zero('waiting_initial', 'Initial waiting period: Nil'), SPECIFIC()], since: NEW }, 'specific illnesses and procedures printed on your schedule: counted from the cover start I have, this wait ends on 1 December 2027.'],
  // c: a zero or a Nil with any other word in its row is limited by it, so it proves nothing.
  ...['Waiting period for existing policy: Nil', 'Specific waiting period (existing policy): Nil', 'Specific waiting period before policy start: Nil'].map((quote) => [`c: a "Nil" limited in its label: ${quote}`,
    { q: ask('hernia'), rows: [zero('waiting_specific', quote)], since: NEW }, UNPROVEN]),
  ...['0 days, not applicable to new members', '0 months (NA for new members)', '0 days except for hernia', 'Nil for renewals'].map((cell) => [`c: a limited "Nil", specific wait: ${cell}`,
    { q: ask('hernia'), rows: [zero('waiting_specific', `Specific waiting period: ${cell}`)], since: NEW }, UNPROVEN]),
  ...['0 days, not applicable to new members', 'Nil except for diabetes'].map((cell) => [`c: a limited "Nil", pre-existing wait: ${cell}`,
    { q: ask('knee replacement'), rows: [zero('waiting_ped', `Pre-existing disease waiting period: ${cell}`)], since: NEW, declarations: [has('m-asha', 'Diabetes')] }, UNPROVEN]),
  ...[['removed', 'm-gone'], ['unknown', null]].map(([who, memberId]) => [`e: a condition declared for a person who is ${who}, own wait not proven over`, { q: ask('cataract'), rows: [PED()], since: NEW, declarations: [has(memberId, 'Diabetes')] }, UNPROVEN]),
  ['e: a condition listed on a printed row nobody is linked to', { q: ask('cataract'), rows: [PED()], memberRows: [{ memberId: 'm-asha', state: 'confirmed', insuredSince: NEW }, { memberId: null, state: 'read', insuredSince: OLD, listedConditions: { ids: ['diabetes'], raw: ['Diabetes'] } }] }, UNPROVEN],
  ['e: nobody named, own waits running, conditions of a removed person only', { q: ask('cataract', ''), rows: [PED()], since: NEW, named: false, declarations: [has('m-gone', 'Diabetes')] }, UNPROVEN],
  ['f: an infection is not lifted for a person nobody read', { q: ask('dengue', ''), rows: [SPECIFIC()], named: false, memberRows: [] }, `${UNPROVEN}${UNLISTED}`],
  ['initial wait running, not an accident', { q: `${ask('fracture')} It is not an accident`, rows: [INITIAL], since: '2026-12-10' }, 'ends on 9 January 2027.'],
];
for (const [name, input, ending] of DEPENDS) test(`depends: ${name}`, async () => {
  const out = await answer(input);
  assert.equal(out.verdict, 'depends', out.text);
  assert.ok(out.lines[0].text.startsWith('This is the only policy on file, and whether it pays depends on the '), out.text);
  if (ending === null) { assert.ok(out.lines[0].text.endsWith(UNPROVEN), out.text); return; }
  assert.ok(out.lines[0].text.includes(ending), out.text);
  // The list doubt is said only where the row or the code's list does not name the treatment.
  assert.equal(out.text.includes(UNLISTED), ending.includes(UNLISTED), out.text);
  assert.doesNotMatch(out.text, /goes to it/);
  assert.deepEqual(lineIds(out).slice(-3), STEP_IDS);
  // Every date shown has its printed row as a source and its value in the rule result.
  const dates = [...out.text.matchAll(/ends on \d/g)].length;
  assert.equal((out.card.ruleResult?.values ?? []).filter((value) => value.kind === 'date').length, dates);
  assert.ok(out.card.wording.length >= dates);
});

const FIRM = [
  ['no wait read', { q: ask('cataract') }],
  ['maternity over', { rows: [MAT()] }],
  ['maternity ended yesterday', { rows: [MAT()], since: '2024-12-24' }],
  ['maternity ends today', { rows: [MAT()], since: '2024-12-25' }],
  ['printed days over', { rows: [row('waiting_maternity', months(90, 'day'), 'Maternity waiting period: 90 days')], since: '2026-02-01', today: '2026-05-02' }],
  ['a waiver on a wait that is over', { rows: [MAT(24, ', waived with rider')] }],
  ['whole-row zero, new member', { rows: [zero('waiting_maternity', 'Maternity waiting period: 0 months')], since: NEW }],
  ['pre-existing wait over', { q: ask('diabetes treatment'), rows: [PED()], declarations: [has('m-asha', 'Diabetes')] }],
  ['condition declared, pre-existing wait over', { q: ask('dialysis'), rows: [PED()], declarations: [has('m-asha', 'Diabetes')] }],
  ...['dengue', 'typhoid', 'malaria', 'covid'].map((what) => [`specific wait, infection: ${what}`, { q: ask(what), rows: [SPECIFIC()], since: NEW }]),
  ...['accident fracture', 'accident', 'accident surgery', 'knee accident'].map((what) => [`specific wait, ${what}`, { q: ask(what), rows: [SPECIFIC()], since: NEW }]),
  ...['dengue admission', 'hospitalised with dengue', 'dengue, office or accident policy'].map((what) => [`specific wait, infection only: ${what}`, { q: ask(what), rows: [SPECIFIC()], since: NEW }]),
  ['pre-existing wait printed "Nil"', { q: ask('knee replacement'), rows: [zero('waiting_ped', 'Pre-existing disease waiting period: Nil')], since: NEW, declarations: [has('m-asha', 'Diabetes')] }],
  ...['Specific waiting period: Nil', 'Specific Disease/Procedure Waiting Period: Not applicable.', 'Named ailments waiting period - NA', 'Specific waiting period: 0 days (Nil)', 'Waiting period, specific diseases: Nil', 'Listed illnesses and procedures: wait: Nil', 'Wait from policy start (specific): Nil'].map((quote) => [`specific wait, bare "Nil": ${quote}`,
    { q: ask('hernia'), rows: [zero('waiting_specific', quote)], since: NEW }]),
  ['maternity over, the ended wait of an unlinked person', { q: ask('delivery', ''), rows: [MAT()], named: false, memberRows: [{ memberId: 'm-ravi', state: 'confirmed', insuredSince: OLD }, { memberId: null, state: 'read', insuredSince: OLD }] }],
  ['days or months unknown, both over', { rows: [row('waiting_maternity', { days: 90 }, 'Maternity waiting period: 90')], since: '2026-01-01' }],
  ['specific wait, whole-row zero', { q: ask('cataract'), rows: [row('waiting_specific', { days: 0 }, 'Specific waiting period: 0 months', { scopeKey: 'specific_diseases' })], since: NEW }],
  ['specific wait over', { q: ask('cataract'), rows: [SPECIFIC()] }],
  ['specific wait ends today', { q: ask('cataract'), rows: [SPECIFIC()], since: '2024-12-25' }],
  ['own wait and wording differ, both over', { rows: [MAT(12), MAT(36, '', { tier: 'ida_wording' })] }],
  ['own specific wait and wording differ, both over', { q: ask('hernia'), rows: [SPECIFIC('specific_diseases', { value: months(12), quote: 'Specific waiting period: 12 months' }), SPECIFIC('specific_diseases', { value: months(36), quote: 'Specific waiting period: 36 months', tier: 'ida_wording' })] }],
  ...['cataract', 'surgery', 'diabetes and fracture'].map((what) => [`every wait over for the matched person: ${what}`, { q: ask(what), rows: [MAT(), PED(), SPECIFIC(), INITIAL], declarations: [has('m-asha', 'Diabetes')] }]),
  ...['cataract', 'surgery'].map((what) => [`"Nil" on every read wait: ${what}`, { q: ask(what), rows: [zero('waiting_ped', 'Pre-existing disease waiting period: Nil'), zero('waiting_initial', 'Initial waiting period: Nil'), row('waiting_specific', { days: 0 }, 'Specific waiting period: Nil', { scopeKey: 'specific_diseases' })], since: NEW, declarations: [has('m-asha', 'Diabetes'), has('m-gone', 'Diabetes')] }]),
  ['own pre-existing wait "Nil", the wording running', { q: ask('bypass'), rows: [zero('waiting_ped', 'Pre-existing disease waiting period: Nil'), { ...PED(36), tier: 'ida_wording' }], since: NEW, declarations: [has('m-asha', 'Diabetes')] }],
  ['one treatment that is not maternity, maternity wait running', { q: ask('hernia surgery'), rows: [MAT()], since: NEW }],
  ...[['removed', 'm-gone'], ['unknown', null]].map(([who, memberId]) => [`e: a condition declared for a person who is ${who}, own wait proven over`, { q: ask('cataract'), rows: [PED()], declarations: [has(memberId, 'Diabetes')] }]),
  ['e: nobody named, the wait over for every member', { q: ask('cataract', ''), rows: [PED()], named: false, declarations: [has('m-gone', 'Diabetes')] }],
  ['e: a removed person with no condition', { q: ask('cataract'), rows: [PED()], since: NEW, declarations: [has('m-gone', 'None')] }],
  ...['dengue', 'accident fracture'].map((what) => [`f: nobody named, everyone linked: ${what}`, { q: ask(what, ''), rows: [SPECIFIC()], since: NEW, named: false }]),
  ...["Asha's cataract", "Asha Rao's cataract", "my wife Asha's cataract"].map((what) => [`a: one member by name, another member new: ${what}`, { q: ask(what, ''), rows: [SPECIFIC()], named: 'read', ravi: NEW, members: [MEMBERS[0], { id: 'm-asha', relation: 'spouse', names: ['Asha Rao'] }] }]),
  ['a: the asker, another member new', { q: ask('my cataract', ''), rows: [SPECIFIC()], named: 'read', since: NEW, ravi: OLD }],
  ...['child delivery', 'my delivery'].map((what) => [`a: nobody named, over for everyone: ${what}`, { q: ask(what, ''), rows: [MAT()], named: 'read' }]),
  ['b: an accident alone is one treatment, maternity wait running', { q: ask('accident'), rows: [MAT()], since: NEW }],
  ['e: a condition on a printed row marked not on the policy', { q: ask('cataract'), rows: [PED()], memberRows: [{ memberId: 'm-asha', state: 'confirmed', insuredSince: NEW }, { memberId: null, state: 'not_on_policy', insuredSince: OLD, listedConditions: { ids: ['diabetes'], raw: ['Diabetes'] } }] }],
  ['no condition declared, wait running', { q: ask('diabetes treatment'), rows: [PED()], since: NEW }],
  ['condition of someone else', { q: ask('diabetes treatment'), rows: [PED()], since: NEW, declarations: [has('m-ravi', 'Diabetes')] }],
  ['no condition ("None")', { q: ask('knee replacement'), rows: [PED()], since: NEW, declarations: [has('m-asha', 'None')] }],
  ['other treatment, maternity running', { q: ask('cataract'), rows: [MAT()], since: NEW }],
  ['nobody named, over for everyone', { q: ask('delivery', ''), rows: [MAT()], named: false }],
  ['a word of address is not an unknown person', { q: `Bhai, ${ask('cataract', '')}`, rows: [SPECIFIC()], named: 'read' }],
  ['a person marked not on the policy is new', { q: ask('delivery', ''), rows: [MAT()], named: false, memberRows: [{ memberId: 'm-ravi', state: 'confirmed', insuredSince: OLD }, { memberId: 'm-asha', state: 'not_on_policy', insuredSince: NEW }] }],
  ['initial wait over', { q: ask('dengue'), rows: [INITIAL] }],
  ['initial wait running, accident', { q: ask('accident fracture'), rows: [INITIAL], since: '2026-12-10' }],
];
for (const [name, input] of FIRM) test(`firm as before: ${name}`, async () => {
  const out = await answer(input);
  assert.equal(out.verdict, 'firm', out.text);
  assert.deepEqual(out.lines.map((line) => line.text), [...SINGLE_COVER_LINES]);
});

const ASK = [
  ['maternity wait not read', { since: NEW }, 'ask:doc_maternity_wait'],
  ['maternity wait "Nil"', { rows: [zero('waiting_maternity', 'Maternity waiting period: Nil')], since: NEW }, 'ask:doc_maternity_wait'],
  ['a length the engine has no months for, over', { rows: [MAT(18)] }, 'ask:doc_maternity_wait'],
  ['one wait not read, the other running', { q: ask('diabetes and delivery'), rows: [PED()], since: NEW, declarations: [has('m-asha', 'Diabetes')] }, 'ask:doc_maternity_wait'],
  ['nobody named, over for one person only', { q: ask('delivery', ''), rows: [MAT()], since: NEW, ravi: OLD, named: false }, 'ask:member'],
  ['nobody named, one person has the condition (finding 1)', { q: ask('diabetes treatment', ''), rows: [PED()], since: NEW, named: false, declarations: [has('m-asha', 'Diabetes')] }, 'ask:member'],
  ['nobody named, the new person is only read (finding 3)', { q: ask('delivery', ''), rows: [MAT()], named: false, memberRows: [{ memberId: 'm-ravi', state: 'confirmed', insuredSince: OLD }, { memberId: 'm-asha', state: 'read', insuredSince: NEW }] }, 'ask:member'],
  ['nobody named, the new person is not linked (finding 3)', { q: ask('delivery', ''), rows: [MAT()], named: false, memberRows: [{ memberId: 'm-ravi', state: 'confirmed', insuredSince: OLD }, { memberId: null, state: 'read', insuredSince: NEW }] }, 'ask:member'],
  ['the condition of a member with no row, others linked', { q: ask('bypass', ''), rows: [PED()], named: false, declarations: [has('m-asha', 'Diabetes')], memberRows: [{ memberId: 'm-ravi', state: 'confirmed', insuredSince: OLD }] }, 'ask:member'],
  ['the condition of a member with no row, one person not linked', { q: ask('bypass', ''), rows: [PED()], named: false, declarations: [has('m-asha', 'Diabetes')], memberRows: [{ memberId: 'm-ravi', state: 'confirmed', insuredSince: OLD }, { memberId: null, state: 'read', insuredSince: NEW }] }, 'ask:member'],
  ['nobody named, everyone still waiting', { q: ask('delivery', ''), rows: [MAT()], since: NEW, named: false }, 'ask:member'],
  ['nobody linked, a declared condition', { q: ask('bypass', ''), rows: [PED()], named: false, memberRows: [NEW, NEW].map((insuredSince) => ({ memberId: null, state: 'read', insuredSince })), declarations: [has('m-asha', 'Diabetes')] }, 'ask:member'],
  ['e: nobody named, the wait over for one member only', { q: ask('cataract', ''), rows: [PED()], since: NEW, ravi: OLD, named: false, declarations: [has('m-gone', 'Diabetes')] }, 'depends'],
  ['nobody named, a child is new', { q: ask('delivery', ''), rows: [MAT()], named: 'read', ...GIRLS(1) }, 'ask:member'],
  ['a word the resolver does not tie to the member on file', { q: ask("my spouse's cataract", ''), rows: [SPECIFIC()], named: 'read' }, 'ask:member'],
  ...["my wife's surgery and my son's accident", "my wife's surgery and my sons accident", "my wife's hernia and my accident", 'my wife and me, cataract', "my wife's delivery and my bypass", "Asha's cataract and my mother's dengue"].map((what) => [`a: two people: ${what}`, { q: ask(what, ''), rows: [MAT()], named: 'read', members: [...MEMBERS, { id: 'm-kabir', relation: 'son', names: ['Kabir'] }], memberRows: ['m-ravi', 'm-asha', 'm-kabir'].map((memberId) => ({ memberId, state: 'confirmed', insuredSince: OLD })) }, 'ask:member']),
  ...["my sister's dengue", "my sister's accident", 'my sisters dengue', "Sunita's dengue"].map((what) => [`f: the person is no member: ${what}`, { q: ask(what, ''), rows: [SPECIFIC()], named: 'read' }, 'ask:member']),
  ['a member with no row on the policy', { q: ask('delivery', ''), rows: [MAT()], named: false, memberRows: [{ memberId: 'm-ravi', state: 'confirmed', insuredSince: OLD }] }, 'ask:member'],
  ['two printed people, not linked, one of them new', { q: ask('delivery', ''), rows: [MAT()], named: false, memberRows: [{ memberId: null, state: 'read', insuredSince: OLD }, { memberId: null, state: 'read', insuredSince: NEW }] }, 'ask:member'],
  ...["my daughter's delivery", 'my daughters delivery', 'delivery, my daughters', 'delivery of my child', "my kid's delivery", 'meri beti ki delivery'].map((what) => [`two daughters, new: ${what}`, { q: ask(what, ''), rows: [MAT()], named: 'read', ...GIRLS(2) }, 'ask:member']),
  ['two daughters, everyone new', { q: ask("my daughter's delivery", ''), rows: [MAT()], named: 'read', ...GIRLS(2, NEW) }, 'ask:member'],
  ['one daughter, new, apostrophe missing', { q: ask('my daughters delivery', ''), rows: [MAT()], named: 'read', ...GIRLS(1) }, 'ask:member'],
  ...["my sister's cataract", 'my sisters cataract', "my mother-in-law's cataract", "my parents' cataract", "my grandmother's cataract", "my uncle's cataract", "my child's cataract", 'mere bhai ka cataract'].map((what) => [`a person who is no member: ${what}`, { q: ask(what, ''), rows: [SPECIFIC()], named: 'read' }, 'ask:member']),
  ['a person who is no member, the only member is old', { q: ask('my mothers cataract', ''), rows: [SPECIFIC()], named: 'read', members: MEMBERS.slice(0, 1), memberRows: [{ memberId: 'm-ravi', state: 'confirmed', insuredSince: OLD }] }, 'ask:member'],
  ['a person who is no member, conditions unknown', { q: ask("my sister's bypass", ''), rows: [PED()], named: 'read' }, 'ask:member'],
  // #844: a person outside the household is asked about, also with no wait on file.
  ['"Nil" on every read wait, a person who is no member', { q: ask("my sister's cataract", ''), rows: [zero('waiting_ped', 'Pre-existing disease waiting period: Nil')], named: 'read' }, 'ask:member'],
  ['a whole-row zero, a person who is no member', { q: ask("my sister's delivery", ''), rows: [zero('waiting_maternity', 'Maternity waiting period: 0 months')], named: 'read' }, 'ask:member'],
  ['no wait read, a person who is no member', { q: ask("my sister's cataract", ''), named: 'read' }, 'ask:member'],
  ['no wait read, two people and two treatments, one is no member', { q: ask("my wife's hernia and my son's accident", ''), named: 'read' }, 'ask:member'],
  ['pre-existing wait printed "Nil", the declared condition asked about', { q: ask('diabetes treatment'), rows: [zero('waiting_ped', 'Pre-existing disease waiting period: Nil')], since: NEW, declarations: [has('m-asha', 'Diabetes')] }, 'ask:doc_ped_wait'],
];
for (const [name, input, expected] of ASK) test(`question: ${name}`, async () => assert.equal((await answer(input)).verdict, expected));

test('no start date anywhere is Depends, never a question (finding 6)', async () => {
  const out = await answer({ rows: [MAT(), row('start_date', { iso: '' }, '')], since: null });
  assert.equal(out.verdict, 'depends', out.text);
  assert.ok(out.lines[0].text.endsWith(UNPROVEN));
});

test('two rows for one wait that disagree are Depends in both orders (finding 10)', () => {
  const run = (lengths, since) => buildClaimRouteScenario({
    holdingIds: ['h'], today: TODAY, message: ask('delivery'), members: MEMBERS, resolved: { hits: [{ memberId: 'm-asha' }], ambiguous: false },
    facts: lengths.map((n, index) => ({ factKey: 'waiting_maternity', holdingId: 'h', value: months(n), sourceIds: [`w${index}`], status: 'extracted_unverified', sourceTier: 'own_pdf' })),
    places: new Map(lengths.map((n, index) => [`w${index}`, { documentId: 'd', page: 1, quote: `Maternity waiting period: ${n} months` }])),
    memberRows: { h: [{ memberId: 'm-asha', state: 'confirmed', insuredSince: since }] },
  });
  for (const lengths of [[9, 24], [24, 9]]) {
    const out = run(lengths, NEW);
    assert.equal(out.missing[0].key, 'open_wait');
    assert.equal(out.missing[0].waits[0].endsOn, null);
  }
  assert.equal(run([24, 24], OLD).kind, 'single_cover');
});

test('two waits of different length: the later end leads and the other is named', async () => {
  const out = await answer({ q: ask('diabetes and delivery'), rows: [MAT(), PED()], since: NEW, declarations: [has('m-asha', 'Diabetes')] });
  assert.deepEqual(lineIds(out), ['route', 'wait_2', ...STEP_IDS]);
  assert.ok(out.lines[0].text.endsWith('this wait ends on 1 December 2028.'), out.text);
  assert.equal(out.lines[1].text, 'It also depends on the waiting period for maternity printed on your schedule: counted from the cover start I have, this wait ends on 1 December 2027.');
  assert.equal(out.card.wording.length, 2);
});

// ---- the wait line with the read-cap lines: waits first (does it pay), then caps (how much), then the steps ----
const ROOM = row('room_rent_limit', { amountMinor: 500000 }, 'Room rent limit: Rs 5,000 per day');
const CAP = subLimit('h-retail', 'maternity', 40000, 'Maternity limit: Rs 40,000');
for (const answered of [true, false]) {
  test(`running wait and room cap, answers ${answered ? 'given' : 'missing'}`, async () => {
    const out = await answer({ rows: [MAT(), ROOM], since: NEW, answered });
    assert.deepEqual(lineIds(out), ['route', 'cap_room', ...STEP_IDS]);
    assert.ok(out.lines[1].text.includes('Rs 5,000 a day'), out.text);
    assert.deepEqual(out.card.ruleResult.values, [{ kind: 'date', iso: '2027-12-01' }, { kind: 'money', amountMinor: 500000 }]);
    assert.deepEqual(out.card.wording.map((item) => item.text), ['Maternity waiting period: 24 months', 'Room rent limit: Rs 5,000 per day']);
  });
  test(`running wait and treatment cap, answers ${answered ? 'given' : 'missing'}`, async () => {
    const out = await answer({ rows: [MAT(), CAP], since: NEW, answered });
    assert.deepEqual(lineIds(out), ['route', 'cap_sub_limit', ...STEP_IDS]);
    assert.match(out.lines[1].text, /^Treatment limit on .*: Rs 40,000\. I could not confirm how it applies to this claim\.$/);
    assert.doesNotMatch(out.text, /is within it/);
  });
}
test('ended wait and a cap: the cap card of the route, with no wait line', async () => {
  for (const cap of [ROOM, CAP]) {
    const out = await answer({ rows: [MAT(), cap], answered: true });
    assert.equal(out.verdict, 'route:cover', out.text);
    assert.doesNotMatch(out.text, /only policy|this wait/);
    assert.ok(lineIds(out).some((id) => id.startsWith('cap_')), out.text);
    assert.equal((await answer({ rows: [MAT(), cap] })).verdict, 'firm');
  }
});

test('a specific wait and a pre-existing wait are each named once, with their rows', async () => {
  const out = await answer({ q: ask('cataract'), rows: [SPECIFIC(), SPECIFIC('cataract'), PED(), INITIAL], since: NEW, declarations: [has('m-asha', 'Diabetes')] });
  assert.deepEqual(lineIds(out), ['route', 'wait_2', ...STEP_IDS]);
  assert.match(out.lines[0].text, /pre-existing diseases .* 1 December 2028\.$/);
  assert.match(out.lines[1].text, /specific illnesses and procedures .* 1 December 2027\.$/);
  assert.equal(out.card.wording.length, 2);
});
test('a scoped wait of another household or holding never reaches the card', async () => {
  for (const extra of [{ household: 'hh-b' }, { holding: 'h-other' }]) assert.equal((await answer({ q: ask('cataract'), rows: [SPECIFIC('specific_diseases', extra)], since: NEW })).verdict, 'firm');
});

// ---- a top-up as the only policy: its own questions first, then the same wait check ----
test('a sole top-up keeps its questions, then its running wait is Depends', async () => {
  const facts = (deductible = 5000000) => [['sum_insured', { amountMinor: 100000000 }, 'Sum insured: Rs 10,00,000'], ['start_date', { iso: OLD }, 'Policy start date: 01/06/2015'], ['copay_percent', { bp: 0 }, 'Co-pay: 0%'],
    ['waiting_maternity', months(24), 'Maternity waiting period: 24 months'], ...(deductible === null ? [] : [['deductible', { amountMinor: deductible }, 'Deductible: Rs 50,000']])]
    .map(([factKey, value, quote]) => ({ factKey, value, quote, holdingId: 'h', status: 'extracted_unverified', sourceTier: 'own_pdf', sourceIds: [factKey] }));
  const run = ({ since, bill = '90,000', list = facts(), kind = 'top_up' }) => buildClaimRouteScenario({
    holdingIds: ['h'], today: TODAY, message: `${ask('delivery')} Bill Rs ${bill}`, members: MEMBERS, resolved: { hits: [{ memberId: 'm-asha' }], ambiguous: false },
    facts: list.map(({ quote, ...fact }) => fact), places: new Map(list.map((fact) => [fact.factKey, { documentId: 'd', page: 1, quote: fact.quote }])),
    memberRows: { h: [{ memberId: 'm-asha', state: 'confirmed', insuredSince: since }] },
    answers: { covers: { h: { kind, cashlessHere: true, siLeftInr: 1000000, cbOnClaim: 'kept' } }, household: { cashComfortInr: 10000, priority: 'money' } },
  });
  const running = run({ since: NEW });
  assert.equal(running.missing[0].key, 'open_wait');
  assert.equal(running.missing[0].waits[0].endsOn, '2027-12-01');
  assert.equal(run({ since: null }).missing[0].key, 'open_wait');
  assert.equal(run({ since: OLD }).kind, 'scenario');
  // Not above the deductible: nothing is payable, so the engine's answer stays.
  for (const bill of ['50,000', '40,000']) assert.equal(run({ since: NEW, bill }).kind, 'scenario');
  assert.deepEqual(run({ since: NEW, list: facts(null) }).missing.map((item) => item.key), ['doc_deductible']);
  assert.ok(run({ since: NEW, kind: undefined }).missing.length > 0);
});
test('a specific wait whose value was not usable is no read wait', async () => {
  assert.equal((await answer({ q: ask('cataract'), rows: [SPECIFIC('specific_diseases', { status: 'unknown' })], since: NEW })).verdict, 'firm');
});

test('the adapter itself: a foreign scoped wait, a dispute with no reading, and a confirmed length its row does not print', () => {
  const run = ({ what, ...extra }) => buildClaimRouteScenario({ holdingIds: ['h'], today: TODAY, message: ask(what), members: MEMBERS, resolved: { hits: [{ memberId: 'm-asha', relation: 'spouse' }], ambiguous: false },
    declarations: [has('m-asha', 'Diabetes')], memberRows: { h: [{ memberId: 'm-asha', state: 'confirmed', insuredSince: NEW }] }, ...extra });
  const scoped = (holdingId) => [{ factKey: 'waiting_specific', scopeKey: 'specific_diseases', holdingId, status: 'extracted_unverified', sourceTier: 'own_pdf', value: months(24), sourceIds: ['s'], quote: 'Specific waiting period: 24 months' }];
  assert.equal(run({ what: 'cataract', scopedWaits: scoped('h') }).missing[0].key, 'open_wait');
  assert.equal(run({ what: 'cataract', scopedWaits: scoped('h-other') }).kind, 'single_cover');
  assert.equal(run({ what: 'bypass', conflicts: [{ holdingId: 'h', factKey: 'waiting_ped' }] }).missing[0].waits[0].endsOn, null);
  assert.equal(run({ what: 'bypass', facts: [{ factKey: 'waiting_ped', holdingId: 'h', value: { days: 0 }, status: 'extracted_unverified', sourceTier: 'own_pdf', sourceIds: ['n'] }], conflicts: [{ holdingId: 'h', factKey: 'waiting_ped' }],
    places: new Map([['n', { documentId: 'd', page: 1, quote: 'Pre-existing disease waiting period: Nil' }]]) }).missing[0].key, 'open_wait');
  const confirmed = (quote) => run({ what: 'delivery', facts: [{ factKey: 'waiting_maternity', holdingId: 'h', value: months(24), status: 'user_confirmed', sourceTier: 'user_declaration', sourceIds: ['choice', 'printed'] }],
    places: new Map([['printed', { documentId: 'd', page: 1, quote }]]) }).missing[0].waits[0];
  assert.equal(confirmed('Maternity waiting period: 24 months').endsOn, '2027-12-01');
  assert.deepEqual([confirmed('Maternity waiting period: 9 months').endsOn, confirmed('Maternity waiting period: 9 months').quote], [null, null]);
});

test('two policies never get the one-policy line', async () => {
  const out = await askWorld({ rows: [MAT(), { ...MAT(), holding: 'h-group' }], message: `${ask('delivery')} Bill Rs 90,000` });
  assert.doesNotMatch(out.text, /only policy|whether it pays/);
});

const FLAGS = ['CHAT_ENABLED', 'CHAT_MODEL_ENABLED', 'CHAT_ROUTER_ENABLED', 'CHAT_VERDICT_ENABLED', 'CHAT_CLAIM_ROUTE_ENABLED', 'DOCUMENT_READBACK_ENABLED', 'CHAT_LIMIT_DEPENDS_ENABLED', 'CHAT_CLAUSE_VERDICT_ENABLED', 'CHAT_MEMORY_FIRST_ENABLED', 'CHAT_PED_CONTEXT_ENABLED'];
async function chatAnswer({ q = ask('delivery'), since = NEW, facts, declarations = [], load = async () => ({ covers: {}, household: {} }) }) {
  const clock = `${TODAY}T10:00:00.000Z`;
  const members = [{ id: 'm-ravi', relationship: 'self', display_name: 'Ravi' }, { id: 'm-asha', relationship: 'spouse', display_name: 'Asha' }];
  const rows = members.map((member) => ({ id: `r-${member.id}`, holdingId: 'h1', memberId: member.id, state: 'confirmed', page: 2, insuredSince: since, listedConditions: null }));
  const list = [row('sum_insured', { amountMinor: 50000000 }, 'Sum insured: Rs 5,00,000'), row('start_date', { iso: OLD }, 'Policy start date: 01/06/2015'), ...facts].map(({ factKey, value, quote }, index) => ({ factKey, value, quote, page: index + 1 }));
  const port = createClaimRoutePort({ claimInputs: { chatAnswersFor: load }, holdingMemberRepository: { async list() { return { members: rows }; } },
    getDeclarations: () => ({ async list() { return { declarations }; } }), clock: () => new Date(clock) });
  const sent = [];
  const chat = createOfflineChat({ mode: 'ok', taskAware: true, sent, exchanges: [], env: Object.fromEntries(FLAGS.map((flag) => [flag, 'true'])), clock, holdingIds: ['h1'], factsByHolding: { h1: list },
    household: { members, rowsByHolding: { h1: rows }, declarations }, claimRouteInputs: port, onEvent() {} });
  const { answer: out, error } = await chat.ask(q);
  assert.equal(error, null);
  assert.equal(sent.length, 0);
  return out;
}
test('service: the wait, the second wait and the cap reach the user with their printed rows', async () => {
  const out = await chatAnswer({ q: ask('diabetes and delivery'), facts: [MAT(), PED(), ROOM], declarations: [has('m-asha', 'Diabetes')] });
  for (const part of ['whether it pays depends on the waiting period for pre-existing diseases', '1 December 2028', '1 December 2027', 'Rs 5,000 a day']) assert.ok(out.answer.includes(part), out.answer);
  assert.deepEqual(out.card.sources.map((source) => source.quote).sort(), ['Maternity waiting period: 24 months', 'Pre-existing disease waiting period: 36 months', 'Room rent limit: Rs 5,000 per day']);
});
test('service: a missing start date and an impossible one reach the user as Depends with no date', async () => {
  for (const since of [null, '2015-02-31']) {
    const out = await chatAnswer({ since, facts: [MAT()] });
    assert.ok(out.answer.startsWith('This is the only policy on file, and whether it pays depends on the waiting period for maternity'), out.answer);
    assert.ok(out.answer.includes(UNPROVEN), out.answer);
  }
});
test('service: stored answers that cannot be loaded never give the firm line; an empty load answers as before', async () => {
  const fail = async () => { throw new Error('decrypt failed'); };
  const unread = await chatAnswer({ q: ask('cataract'), facts: [], load: fail });
  assert.ok(unread.answer.startsWith('I could not check the waiting periods on this policy just now, so I cannot say where to claim.'), unread.answer);
  assert.doesNotMatch(unread.answer, /goes to it/);
  // A wait the chat context itself holds is still named.
  assert.match((await chatAnswer({ facts: [MAT()], load: fail })).answer, /depends on the waiting period for maternity .* 1 December 2027/);
  // Proven waits do not stand in for the load.
  assert.doesNotMatch((await chatAnswer({ since: OLD, facts: [MAT()], load: fail })).answer, /goes to it/);
  assert.ok((await chatAnswer({ q: ask('cataract'), facts: [] })).answer.startsWith(SINGLE_COVER_LINES[0]));
});
test('service: the list doubt reaches the user', async () => {
  const out = await chatAnswer({ q: ask('bypass'), facts: [row('waiting_specific', months(24), 'Specific waiting period: 24 months')] });
  assert.ok(out.answer.includes(`1 December 2027.${UNLISTED}`), out.answer);
});
test('service: the initial wait reaches the user, and a wait that is over keeps the firm line', async () => {
  assert.match((await chatAnswer({ q: ask('dengue'), since: '2026-12-10', facts: [INITIAL] })).answer, /depends on the initial waiting period .* 9 January 2027/);
  assert.ok((await chatAnswer({ since: OLD, facts: [MAT()] })).answer.startsWith('This is the only policy on file, so the claim goes to it.'));
});
