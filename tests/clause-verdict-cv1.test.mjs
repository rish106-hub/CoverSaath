// CV1: cover questions (cosmetic, maternity) get a code-owned No that names the excluded topic, never a wrong Yes. Pins both directions of each CV1 rule
// in src/features/insurance-rules/clause-verdict.js: the clarifier ask, the exclusion name, the plain carve-out, the uncoded standard sentence and the
// heading-colon code. Synthetic IRDAI-style wording only. Rows V1-V13 mirror the service probes of the CV1 design; unit rows are pure (no DB, no model),
// the service rows run the offline chat harness. Why a separate file: the EXCL9 files pin the older wording, these rows pin only what CV1 changed.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CLAUSE_REASONS, clauseVerdict } from '../src/features/insurance-rules/clause-verdict.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadTree } from './fixtures/chat-quality/clause-verdict-harness.mjs';

const STANDARD_COSMETIC = 'Expenses for cosmetic or plastic surgery or any treatment to change appearance unless for reconstruction following an Accident, Burn(s) or Cancer or as part of medically necessary treatment to remove a direct and immediate health risk to the insured.';
const PLAIN_COSMETIC_CARVE_OUT = 'except for reconstruction after an accident, burns or cancer, or for medically necessary treatment to remove a direct and immediate health risk';
const EXCL18_LINE = '2.15. Maternity Expenses (Code - Excl 18): i. Medical treatment expenses traceable to childbirth (including complicated deliveries and caesarean sections incurred during hospitalization) except ectopic pregnancy;';
const MATERNITY_COVER_LINE = '1.9. Maternity: We will cover maternity expenses for childbirth and delivery up to Rs 50,000 after 24 months.';
const EXCL09_HEADING_COLON = 'E.l.9 Hazardous or Adventure sports: Code- Excl 09 Expenses related to any treatment necessitated due to participation in hazardous or adventure sports.';
const EXCL17_INTERLEAVED = '3. Sterility and Infertility: Code- Excl17 Expenses related to sterility and infertility, including any type of contraception, sterilization and assisted reproduction services such as IVF.';

const at = (text, page = 14, extra = {}) => [{ text, page, tier: 'ida_wording', ...extra }];
const verdictOf = (question, evidence, context = []) => clauseVerdict({ question, evidence, context });

test('V1: the standard cosmetic sentence with no code on the line reads as a No and names the topic without a code', () => {
  const got = verdictOf('Is cosmetic or plastic surgery covered?', at(STANDARD_COSMETIC));
  assert.equal(got?.verdict, 'not_covered');
  assert.ok(got.reason.includes('lists cosmetic or plastic surgery as a standard exclusion (page 14)'), got.reason);
  assert.ok(got.reason.includes(PLAIN_COSMETIC_CARVE_OUT), got.reason);
  assert.ok(!/Excl\d\d/.test(got.reason), 'no code is printed on the line, so none is named');
});

test('V2-V4: the standard sentence stays undecided under an add-on or conditional flag, with extra words, or next to a waiver line', () => {
  const question = 'Is cosmetic or plastic surgery covered?';
  assert.equal(verdictOf(question, at(STANDARD_COSMETIC, 30, { addOn: true })), null, 'V2 add-on flag');
  assert.equal(verdictOf(question, at(STANDARD_COSMETIC, 30, { conditional: true })), null, 'V2 conditional flag');
  assert.equal(verdictOf(question, at(`${STANDARD_COSMETIC.slice(0, -1)} person, but we will cover it under the Beauty Care benefit.`)), null, 'V3 extra words');
  assert.equal(verdictOf(question, at(`${STANDARD_COSMETIC}\nNotwithstanding the above, cosmetic or plastic surgery shall be covered under the Reconstruction Care option.`)), null,
    'V4 waiver line');
});

test('V5: the heading-colon Excl08 layout reads as a No', () => {
  const got = verdictOf('Is cosmetic or plastic surgery covered?', at(`9. Cosmetic or plastic Surgery: Code- Excl08 ${STANDARD_COSMETIC}`, 45));
  assert.equal(got?.verdict, 'not_covered');
  assert.ok(got.reason.includes('lists cosmetic or plastic surgery as a standard exclusion (Excl08, page 45)'), got.reason);
});

test('V6 and the interleaved Excl17 heading: the heading-colon reader never decides outside codes 08 and 18', () => {
  assert.equal(verdictOf('Is adventure sports injury covered?', at(EXCL09_HEADING_COLON, 17)), null, 'Excl09 excludes only professional sports');
  assert.equal(verdictOf('Is infertility treatment covered?', at(EXCL17_INTERLEAVED, 38)), null, 'interleaved Excl17 heading');
});

test('V7: a heading-colon Excl08 line cut before its end stays undecided', () => {
  assert.equal(verdictOf('Is cosmetic or plastic surgery covered?', at('E.l.8. Cosmetic or plastic Surgery: Code- Excl 08 Expenses for cosmetic or plastic surgery or', 17)), null);
});

test('V8: a joined clarifier ask is decided as a No on the Excl18 line and names maternity expenses', () => {
  const got = verdictOf('Is maternity covered? I mean childbirth and delivery expenses.', at(EXCL18_LINE, 12));
  assert.equal(got?.verdict, 'not_covered');
  assert.ok(got.reason.startsWith("The insurer's wording lists maternity expenses as a standard exclusion (Excl18, page 12)"), got.reason);
});

test('V9-V10: a clarifier word the clause does not print leaves the answer undecided (carve-out named, heading-only line)', () => {
  assert.equal(verdictOf('Is maternity covered? I mean ectopic pregnancy.', at(EXCL18_LINE, 12)), null, 'V9');
  assert.equal(verdictOf('Is cosmetic surgery covered? I mean after my accident.', at('D.1.8. Cosmetic or plastic Surgery: (Code-Excl08) Reconstruction:', 12)), null, 'V10');
});

test('V11: a base-plan maternity cover line in the context blocks the No', () => {
  assert.equal(verdictOf('Is maternity covered? I mean childbirth and delivery expenses.', at(EXCL18_LINE, 12), at(MATERNITY_COVER_LINE, 9)), null);
});

test('V12: a story sentence before the clarified ask leaves the answer undecided', () => {
  assert.equal(verdictOf('My wife had an accident in her 8th month. Is maternity covered? I mean childbirth and delivery expenses.', at(EXCL18_LINE, 12)), null);
});

test('V13: a code printed on another heading never names a topic the clause lacks', () => {
  const got = verdictOf('Is cosmetic or plastic surgery covered?', at('14. Rest cure (Code- Excl08) Expenses for cosmetic or plastic surgery unless for reconstruction following an Accident.', 18));
  assert.ok(got === null || got.verdict === 'not_covered', 'never a Yes');
  if (got) assert.ok(got.reason.includes('cosmetic or plastic surgery') && !got.reason.includes('maternity'), got.reason);
});

test('a joined clarifier ask can only end in a No, never a Yes', () => {
  const carveOut = at('Cosmetic or plastic Surgery: Code – Excl08: Expenses for cosmetic or plastic surgery unless for reconstruction following an Accident, Burn(s) or Cancer.', 5);
  assert.equal(verdictOf('Is cosmetic surgery covered? I mean reconstruction after an accident.', carveOut), null);
});

// The exclusion name is used only when the clause itself carries every content word of it. Keys are the closed EXCLUSION_NAMES codes (8, 17, 18);
// each is checked with a clause that holds the code but another topic, which must fall back to the neutral "this" wording.
const EXCLUSION_CODES = [
  { code: '08', name: 'cosmetic or plastic surgery', own: 'Cosmetic or plastic Surgery: Code – Excl08: Expenses for cosmetic or plastic surgery or any treatment to change appearance unless for reconstruction following an Accident, Burn(s) or Cancer.',
    other: 'Rest cure: Code – Excl08: Expenses for rest cure and nature cure.', question: 'Is cosmetic or plastic surgery covered?' },
  { code: '18', name: 'maternity expenses', own: 'Maternity Expenses: Code - Excl18: Expenses traceable to childbirth except ectopic pregnancy;',
    other: 'Dental: Code - Excl18: Expenses for dental treatment except following an accident;', question: 'Is maternity covered?' },
  { code: '17', name: 'sterility and infertility treatment', own: 'Sterility and Infertility treatment: Code – Excl17: Expenses related to sterility and infertility treatment, including IVF.',
    other: 'Dental: Code – Excl17: Expenses for dental treatment.', question: 'Is infertility treatment covered?' },
];
for (const { code, name, own, other, question } of EXCLUSION_CODES) {
  test(`exclusion name Excl${code}: used when the clause carries it, "this" when it does not`, () => {
    const named = verdictOf(question, at(own, 20));
    assert.equal(named?.verdict, 'not_covered');
    assert.ok(named.reason.includes(`lists ${name} as a standard exclusion`), named.reason);
    const unnamed = verdictOf(question, at(other, 21));
    if (unnamed) assert.ok(!unnamed.reason.includes(name) && unnamed.reason.includes('lists this as a standard exclusion'), unnamed.reason);
  });
}

test('no reason kind promises a claim outcome after the CV1 wording change', () => {
  for (const [kind, text] of Object.entries(CLAUSE_REASONS)) {
    const sample = typeof text === 'function' ? text({ name: 'cosmetic or plastic surgery', code: 'Excl08', page: 33, tierLabel: "The insurer's wording" }) : String(text);
    assert.ok(!/\b(will be paid|guaranteed|your claim (?:will|is) )/i.test(sample), `${kind}: ${sample}`);
  }
});

// Service path: the add-on flag travels from the wording lines into the clause evidence (src/backend/services/chat-v1-service.js), so V2 can fire.
const tree = await loadTree(join(dirname(fileURLToPath(import.meta.url)), '..'));
const ON = { CHAT_CLAUSE_VERDICT_ENABLED: 'true' };
const leadOf = answer => (/^No\b/.test(answer) ? 'no' : /^Yes\b/.test(answer) ? 'yes' : /^Depends/.test(answer) ? 'depends' : 'other');
async function serviceAnswer(question, pages, pick, answer) {
  const agent = tree.stubAgent({ route: null, answer: () => ({ pick, answer }) });
  const reply = await tree.createChat({ pages, ownFacts: [], agent, env: ON }).ask(question);
  return String(reply.answer?.answer ?? '');
}

test('service V1: the standard cosmetic sentence with no code gives a No with the plain carve-out', async () => {
  const text = await serviceAnswer('Is cosmetic or plastic surgery covered?', [{ pageNumber: 14, text: `5. Cosmetic or plastic Surgery\n${STANDARD_COSMETIC}` }],
    /cosmetic or plastic surgery or any/, 'Cosmetic surgery is excluded.');
  assert.equal(leadOf(text), 'no', text);
  assert.ok(text.includes('lists cosmetic or plastic surgery as a standard exclusion (page 14)'), text);
});

test('service V2: the same sentence under an Optional Add-on Covers heading stays Depends', async () => {
  const text = await serviceAnswer('Is cosmetic or plastic surgery covered?',
    [{ pageNumber: 30, text: `7. Optional Add-on Covers\n${STANDARD_COSMETIC}\nThe premium for this cover is shown in the schedule.` }],
    /cosmetic or plastic surgery or any/, 'Cosmetic surgery is excluded.');
  assert.equal(leadOf(text), 'depends', text);
});

test('service V8: the clarifier ask gives a No on the Excl18 page, and the ectopic clarifier stays Depends', async () => {
  const pages = [{ pageNumber: 12, text: EXCL18_LINE }];
  const no = await serviceAnswer('Is maternity covered? I mean childbirth and delivery expenses.', pages, /Excl 18/, 'Maternity is excluded.');
  assert.equal(leadOf(no), 'no', no);
  const ectopic = await serviceAnswer('Is maternity covered? I mean ectopic pregnancy.', pages, /Excl 18/, 'Ectopic pregnancy is not excluded.');
  assert.equal(leadOf(ectopic), 'depends', ectopic);
});
