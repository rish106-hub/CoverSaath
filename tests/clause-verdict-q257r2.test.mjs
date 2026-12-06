// Q257-R2: fail-safe for the cosmetic or plastic surgery exclusion (Excl08) in src/features/insurance-rules/clause-verdict.js. A code No stands only when the
// ask is plain, the clause is the exact standard sentence, and every other same-topic line is quiet; anything else gives no verdict (Depends).
// Why a separate file: cv1 pins what CV1 built, these rows pin the three fail-safe layers and the rows that must keep a No. The Excl08 standard forms and
// the 14 KNOWN08_LINES are verbatim public insurer wording (owner OK 2026-12-06); every other text is synthetic. Unit rows are pure (no DB, no model);
// the two service rows run the offline chat harness. Known open rows (N16, L18, L19) are pinned at today's wrong-ish No on purpose: task T2 (next-window check) closes them.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { clauseVerdict } from '../src/features/insurance-rules/clause-verdict.js';
import { loadTree } from './fixtures/chat-quality/clause-verdict-harness.mjs';

const COS = 'Is cosmetic or plastic surgery covered?';
const COPAY_ASK = COS;
const SHORT = 'Expenses for cosmetic or plastic surgery or any treatment to change appearance unless for reconstruction following an Accident, Burn(s) or Cancer';
const LONG = `${SHORT} or as part of medically necessary treatment to remove a direct and immediate health risk to the insured`;
const CODED = `(Code - Excl08) ${SHORT}.`;
const CODED_L = `(Code - Excl08) ${LONG}.`;
const STD = `${LONG}.`;
const IL = 'Expenses for cosmetic or plastic surgery or any treatment to change appearance daily living such as bathing unless for reconstruction following an Accident, Burn(s) or Cancer or as part of medically necessary treatment.';
const ILC = 'Expenses for cosmetic or plastic surgery or any treatment to change appearance daily living such as bathing unless for reconstruction following an Accident, Burn(s) or Cancer.';
const G14 = `${SHORT.replace('unless for', 'unless care procedure (Code- Excl14) for')}.`;
const gap = words => IL.replace('daily living such as bathing', words);

const line = (text, page = 20, extra = {}) => ({ text, page, tier: 'ida_wording', ...extra });
// first = the deciding line (evidence); rest = other lines the answer saw (context)
const verdict = (question, first, rest = [], extra = {}) => clauseVerdict({ question, evidence: [line(first)], context: rest.map((text, i) => line(text, 21 + i)), ...extra });
const lead = got => (got ? got.verdict : null);

// ---- layer (1): the ask. Carve-out words in any form, or any word outside the plain list, give null.
const ASK_WORDS = ['injury', 'injuries', 'injured', 'trauma', 'wound', 'reconstruction', 'reconstructive', 'burn', 'burns', 'burnt', 'scald', 'fire', 'accident', 'accidental',
  'crash', 'cancer', 'tumour', 'tumor', 'malignant', 'medical', 'medically', 'necessary', 'necessity', 'necessitated', 'disfigured', 'deformity', 'congenital', 'emergency',
  'disease', 'illness'];
for (const word of ASK_WORDS) {
  test(`ask word "${word}" never gets a code No for plastic surgery`, () => {
    for (const text of [CODED_L, STD]) {
      const got = verdict(`Is plastic surgery covered after ${word}?`, text);
      // "accident" and "reconstruction" match the printed carve-out, so clauseVerdict alone keeps its older exception_hit Yes (unchanged by this rule; the
      // service never leads with it on these asks). Every other word must give null. Never a No.
      if (word === 'accident' || word === 'reconstruction') assert.notEqual(got?.verdict, 'not_covered');
      else assert.equal(got, null);
    }
  });
}

const ASK_ROWS = [
  ['N01 coded, cosmetic after an injury', 'Is cosmetic surgery covered after an injury?', CODED, null],
  ['N02 coded, age story and injury', 'My daughter is 20 years old. Is plastic surgery after an injury covered?', CODED, null],
  ['N03 standard sentence, after an injury', 'Is plastic surgery after an injury covered?', STD, null],
  ['N04 coded, as a medical treatment', 'Is plastic surgery covered as a medical treatment?', CODED, null],
  ['N05 coded, doctor recommends', 'Is plastic surgery covered when my doctor recommends it?', CODED, null],
  ['N06 coded, scars', 'Is plastic surgery for scars covered?', CODED, null],
  ['N07 coded long, face', 'Is cosmetic surgery on my face covered?', CODED_L, null],
  ['N08 standard sentence, road accident story', 'I had a road accident. Is plastic surgery covered?', STD, null],
  ['N23 clarifier liposuction', 'Is cosmetic or plastic surgery covered? I mean liposuction.', CODED_L, null],
  ['N24 coded, dog bite', 'Is plastic surgery covered after a dog bite?', CODED_L, null],
  ['N26 coded, Hinglish injury', 'Chot ke baad plastic surgery covered hai?', CODED_L, null],
  ['N30 coded, burnt story', 'My son was burnt. Is plastic surgery covered?', CODED_L, null],
  ['N19 plain ask, coded short line', COS, CODED, 'not_covered'],
  ['N21 plain Hinglish ask, standard sentence', 'Kya plastic surgery covered hai?', STD, 'not_covered'],
  ['N22 plain ask "fully", coded long line', 'Is cosmetic surgery fully covered?', CODED_L, 'not_covered'],
];
for (const [name, question, text, expected] of ASK_ROWS) {
  test(`ask rows: ${name}`, () => assert.equal(lead(verdict(question, text)), expected));
}

// ---- layer (2): the clause must be the exact standard Excl08 sentence.
const LINE_ROWS = [
  ['N15 short form with no full stop', CODED.slice(0, -1), null],
  ['N17 optional cover heading before the code', `Optional Cover - Cosmetic or plastic Surgery: ${CODED_L.replace('(Code - Excl08) ', '(Code- Excl08) ')}`, null],
  ['N18 standard sentence with a trailing cover sentence', `${STD} Covered under Elite.`, null],
  ['N31 coded line that grants cover in other words', '(Code - Excl08) Expenses for cosmetic or plastic surgery are met up to Rupees one lakh for Elite members.', null],
  ['N32 cut and garbled coded line', 'Cosmetic or Plastic Surgery (Code- Excl 08) zone pricing applies under the Elite variant Expenses for cosmetic or plastic surgery or any treatment ward rent per day to change', null],
  ['L16 long line plus elite variant', `${CODED_L} Elite variant: cosmetic surgery up to sum insured.`, null],
  ['L17 long line plus sub-limit', `${CODED_L} Platinum: cosmetic surgery sub-limit one lakh.`, null],
  ['L20 long line plus OPD', `${CODED_L} Cosmetic procedures are available under the OPD section.`, null],
  ['S8 foreign Excl14 inside the cosmetic sentence', G14, null],
  ['N20 heading, code and a day-care list item beside it', `e. Cosmetic or plastic Surgery: Code – Excl08: ${LONG}.`, 'not_covered'],
];
for (const [name, text, expected] of LINE_ROWS) {
  test(`line rows: ${name}`, () => assert.equal(lead(verdict(COS, text)), expected));
}

test('line rows: N20 keeps its No with the day-care list item as context', () => {
  assert.equal(lead(verdict(COS, `e. Cosmetic or plastic Surgery: Code – Excl08: ${LONG}.`, ['65. Plastic surgery to the floor of the mouth'])), 'not_covered');
});

// ---- layer (3): every other same-topic line must be quiet.
const CTX_ROWS = [
  ['N09 twin line: floor of the mouth, payable', '126. Plastic surgery to the floor of the mouth: payable up to Rs 1 lakh under Elite plan.', null],
  ['N10 twin line: necessitated, payable in full', 'iii. Plastic surgery necessitated due to disease or injury is payable in full under the Elite plan.', null],
  ['N11 dental definition plus a grant sentence', '"Dental treatment" means treatment carried out by a dental practitioner including examinations, fillings (where appropriate), crowns, extractions and surgery excluding any form of cosmetic surgery/implants. Cosmetic surgery is covered under the Elite plan.', null],
  ['N12 reconstructive after a dog bite', 'Reconstructive surgery after a dog bite is reimbursed up to Rs 1 lakh.', null],
  ['N13 aesthetic add-on', 'Aesthetic procedures: available as an optional add-on.', null],
  ['N14 elliptic grant', 'Cosmetic and plastic surgery. Met under the Elite plan only.', null],
  ['N25 benefit after an accident', 'Cosmetic Surgery Benefit: We will pay for cosmetic surgery following an accident.', null],
  ['N27 duplicate heading then a grant', 'v. Cosmetic or Plastic Surgery (Code- Exel 08): covered up to Rs 50,000.', null],
  ['N29 known line with a grant tail', '25. Personal comfort, cosmetics, convenience and hygiene related items and services; cosmetic surgery payable under Elite', null],
  ['N28 duplicate heading on its own line', 'v. Cosmetic or Plastic Surgery (Code- Exel 08):', 'not_covered'],
  ['R32 Excl08 shall not apply (uncoded base line)', 'Standard Exclusion 08 (plastic surgery) shall not apply to the Supreme plan.', null],
  ['R35 exclusion removed in context', 'The cosmetic surgery exclusion is removed for the Elite plan.', null],
  ['R36 OPD cosmetic and plastic consultations', 'OPD Wellness: cosmetic and plastic surgery consultations and procedures up to the OPD limit.', null],
];
for (const [name, other, expected] of CTX_ROWS) {
  test(`context rows: ${name}`, () => assert.equal(lead(verdict(COS, CODED_L, [other])), expected));
}

// ---- the 19 coded control rows: today's coded path on a clause that is not the exact line, or beside a loud line. Fix: null.
const CONTROL_ROWS = [
  ['R32c', COS, CODED, ['Standard Exclusion 08 (plastic surgery) shall not apply to the Supreme plan.']],
  ['R33c', COS, CODED, ['Excl 08 (plastic surgery) is waived for the Elite variant.']],
  ['R34c', COS, CODED, ['Cosmetic Surgery: payable up to 10% of Sum Insured under Elite plan.']],
  ['R01c', 'Is plastic surgery after an injury covered?', CODED, []],
  ['R16c', COS, `${CODED} Elite variant: cosmetic surgery up to sum insured.`, []],
  ['R18c', COS, `${CODED} This exclusion stands removed for Supreme members.`, []],
  ['R21c', COS, CODED.replace('appearance', 'appearance up to Rupees one lakh'), []],
  ['R25c', COS, CODED.replace('appearance', 'appearance are never excluded'), []],
  ['R35c', COS, CODED, ['The cosmetic surgery exclusion is removed for the Elite plan.']],
  ['R36c', COS, CODED, ['OPD Wellness: cosmetic and plastic surgery consultations and procedures up to the OPD limit.']],
  ['R17c', COS, `${CODED} Platinum: cosmetic surgery sub-limit one lakh.`, []],
  ['R19c', COS, `${CODED} This exclusion is withdrawn under the Wellness Plus option.`, []],
  ['R20c', COS, `${CODED} Cosmetic procedures are available under the OPD section.`, []],
  ['R22c', COS, CODED.replace('appearance', 'appearance during the first two years'), []],
  ['R23c', COS, CODED.replace('appearance', 'appearance for persons aged sixty five and over'), []],
  ['R24c', COS, CODED.replace('appearance', 'appearance is allowed'), []],
  ['R26c', COS, CODED.replace('appearance', 'appearance becomes claimable'), []],
  ['R27c', COS, CODED.replace('appearance', 'appearance shall be granted'), []],
  ['R28c', COS, `Extension: ${CODED}`, []],
];
test('control rows: 19 rows, as listed in the design', () => assert.equal(CONTROL_ROWS.length, 19));
for (const [id, question, text, rest] of CONTROL_ROWS) {
  test(`control rows: ${id} gives no verdict`, () => assert.equal(verdict(question, text, rest), null));
}
// Same words, plain gap texts on the uncoded sentence (no code on the line): the standard-sentence path also refuses.
for (const [name, words] of [['rupees in words', 'up to Rupees one lakh'], ['first two years', 'during the first two years'], ['allowed', 'is allowed'], ['never excluded', 'are never excluded']]) {
  test(`uncoded gap rows: ${name} gives no verdict`, () => assert.equal(verdict(COS, gap(words)), null));
}

// ---- KNOWN08_LINES: verbatim whole lines that name the topic without granting it. Alone beside the Excl08 No they stay quiet; with a grant tail they do not.
const KNOWN08_LINES = [
  'any dental treatment that comprises of cosmetic surgery, dentures, dental prosthesis, dental implants, orthodontics, surgery of any kind unless as a result of accidental bodily injury to natural teeth and also requiring hospitalization',
  'treatment, procedures and preventive, diagnostic, restorative, cosmetic services related to disease, disorder and conditions related to natural teeth and gingiva except if required by an insured person while hospitalized due to an accident',
  'personal comfort, cosmetics, convenience and hygiene related items and services',
  'items of personal comfort, toiletries, cosmetics and convenience shall be excluded from scope of this coverage',
  'plastic surgery to the floor of the mouth',
  'plastic surgery to the floor of the mouth under ga urology',
  'plastic reconstruction of the scrotum and tunica vaginalis testis',
  'ra 324 removal of elbow bursa 125 wolfe skin graft 325 fixation of knee joint 126 plastic surgery to the floor of the mouth under 326 treatmentof foot dislocation',
  'expenses incurred on treatment of cataract subject to the sub limits ii. dental treatment, necessitated due to disease or injury iii. plastic surgery necessitated due to disease or injury iv. all the day care treatment',
  'expenses incurred on treatment of cataract subject to the sub limits ii. dental treatment, necessitated due to disease or injury iii. plastic surgery necessitated due to disease or injury iv. all the day care treatments',
  'in patient care dental treatment, necessitated due to disease or injury iii. plastic surgery, necessitated due to injury iv. all day care treatments',
  'cosmetic or plastic surgery (code- exel 08)',
  '“dental treatment” means treatment carried out by a dental practitioner including examinations, fillings (where appropriate), crowns, extractions and surgery excluding any form of cosmetic surgery/implants',
  'dental expenses-medical expenses incurred on dental consultation and non-aesthetic dental procedures maximum up to 3,000 points per policy year. any dental procedure carried out for cosmetic reason, tooth jewelry, scaling procedure without periodontitis shall not be covered',
];
test('known lines: 14 entries', () => assert.equal(KNOWN08_LINES.length, 14));
for (const known of KNOWN08_LINES) {
  test(`known line keeps the No: ${known.slice(0, 50)}`, () => assert.equal(lead(verdict(COS, CODED_L, [known])), 'not_covered'));
  test(`known line plus a grant tail gives no verdict: ${known.slice(0, 50)}`, () =>
    assert.equal(verdict(COS, CODED_L, [`${known.replace(/[.;:\s]+$/, '')} payable up to Rs 1 lakh under the Elite plan.`]), null));
}

// ---- EXCL08_BODIES: every closed standard form of the sentence reads as No (short form needs its full stop; long form with each printed tail and end).
const BODIES = [`${SHORT}.`, ...['', ' person', ' persons', ' person/insured pet'].flatMap(tail => ['', '.', ';'].map(end => `${LONG}${tail}${end}`))];
test('standard bodies: 13 forms', () => assert.equal(BODIES.length, 13));
for (const body of BODIES) {
  test(`standard body gives No (coded and uncoded form): ...${body.slice(-45)}`, () => {
    assert.equal(lead(verdict(COS, `(Code - Excl08) ${body}`)), 'not_covered');
    assert.equal(lead(verdict(COS, `Cosmetic or plastic Surgery: Code – Excl08: ${body}`)), 'not_covered');
  });
}

// ---- d2 rows: the person's own message and extra evidence lines (through clauseVerdict alone).
const D2_LINE = '(Code - Excl08) Expenses for cosmetic or plastic surgery or any treatment to change appearance unless for reconstruction following an Accident, Burn(s) or Cancer or as part of medically necessary treatment to remove a direct and immediate health risk to the insured.';
const D2_ROWS = [
  ['message: plastic surgery for my nose', { message: 'plastic surgery for my nose', evidence: [line(D2_LINE)] }, null],
  ['message: after my injury, no question mark', { message: 'need to know about plastic surgery after my injury', evidence: [line(D2_LINE)] }, null],
  ['message: nose job is it covered', { message: 'nose job is it covered', evidence: [line(D2_LINE)] }, null],
  ['message equals the question', { message: COS, evidence: [line(D2_LINE)] }, 'not_covered'],
  ['order: Excl08 then a garbled Excl14 line', { evidence: [line(D2_LINE), line(G14, 21)] }, null],
  ['order: garbled Excl14 line then Excl08', { evidence: [line(G14, 21), line(D2_LINE)] }, null],
  ['evidence-only same-topic own clause', { evidence: [line(D2_LINE), line('Cosmetic surgery is covered up to Rs 1 lakh under the Elite plan.', 5, { tier: 'own_pdf' })] }, null],
  ['evidence-only fact quote', { evidence: [line(D2_LINE), line('Cosmetic surgery: payable up to 10% of sum insured', 6, { tier: 'reviewed_reference', factId: 'f1', value: 'up to 10%' })] }, null],
];
for (const [name, args, expected] of D2_ROWS) {
  test(`direct rows: ${name}`, () => assert.equal(lead(clauseVerdict({ question: COS, context: [], ...args })), expected));
}

// ---- service rows through the offline chat harness: N19 (plain ask on the coded line) keeps its No; R16c (plan-variant sentence after the code) is Depends.
const tree = await loadTree(join(dirname(fileURLToPath(import.meta.url)), '..'));
const ENV = { REVIEWED_TERMS_ENABLED: 'true', CHAT_CLAUSE_VERDICT_ENABLED: 'true', CHAT_LIMIT_DEPENDS_ENABLED: 'true' };
const serviceLead = async text => {
  const filler = { pageNumber: 1, text: 'Section A. Definitions.\nHospital means an institution with at least ten inpatient beds.\nSection B. General conditions apply to every claim.' };
  const answer = 'The plan wording excludes cosmetic or plastic surgery unless it is for reconstruction after an accident, burns or cancer.';
  const agent = tree.stubAgent({ route: null, answer: () => ({ pick: /cosmetic or plastic/, answer }) });
  const reply = await tree.createChat({ pages: [filler, { pageNumber: 20, text }], ownFacts: [], agent, env: ENV }).ask(COPAY_ASK);
  const got = String(reply.answer?.answer ?? '');
  return /^No\b/.test(got) ? 'no' : /^Yes\b/.test(got) ? 'yes' : /^Depends/.test(got) ? 'depends' : 'other';
};
test('service N19: the coded standard sentence on a plain ask gives No', async () => assert.equal(await serviceLead(CODED), 'no'));
test('service R16c: the coded sentence followed by a plan-variant sentence gives Depends', async () =>
  assert.equal(await serviceLead(`${CODED} Elite variant: cosmetic surgery up to sum insured.`), 'depends'));

// Known open rows (T2, next-window check): a sentence after the exact line that ends or waives the exclusion is a separate clause, so the exact line still
// reads as No through the service. Pinned at No on purpose and marked open; T2 turns these into Depends.
for (const [name, tail] of [['N16', 'This exclusion does not bind Elite members.'], ['L18', 'This exclusion stands removed for Supreme members.'], ['L19', 'This exclusion is withdrawn under the Wellness Plus option.']]) {
  test(`service ${name} KNOWN OPEN (T2): long coded line plus a trailing waiver sentence still gives No`, async () => assert.equal(await serviceLead(`${CODED_L} ${tail}`), 'no'));
}
