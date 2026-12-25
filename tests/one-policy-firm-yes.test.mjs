// #844: on one policy, code says a firm Yes only when printed facts back every part of the question.
// Every frozen row runs through the real chat service (offline harness, no database, no model, no network). Synthetic data only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';
import { factVerdict } from '../src/features/insurance-rules/fact-verdict.js';
import { ownDisagreeingLine } from '../src/features/insurance-rules/own-document-line.js';
import { askQualifiers } from '../src/features/insurance-rules/verdict-question.js';
import { VERSION_ID } from './fixtures/chat-quality/optima-like-pack.mjs';

const ROWS = JSON.parse(readFileSync(new URL('./fixtures/one-policy-firm-yes-rows.json', import.meta.url), 'utf8'));
const CARD_VERDICT = Object.freeze({ yes: 'covered', no: 'not_covered', depends: 'depends' });
const FIRM = new Set(['covered', 'not_covered']);

// Rows whose question shape gets no verdict lead from code, before and after #844: the answer shows the printed value and leads with nothing.
// They are pinned so that a lead appearing on one of them is looked at. A `depends` row here is safe (no firm lead); a yes or no row here is a known miss.
const NO_LEAD = new Set(['003', '012', '013', '014', '020', '022', '024', '026', '027', '031', '035', '036', '040', '044', '047', '049', '051', '053', '054', '063', '066',
  '068', '069', '074', '075', '076', '079', '080', '081', '082', '084', '085', '087', '092', '093', '097', '099'].map(id => `OPF-${id}`));
// Yes and no rows that already get Depends before #844 (an age or date reads as a story, two topics in one ask, a plain ambulance ask, a printed form outside NO_CAP_FORMS).
const ALREADY_DEPENDS = new Set(['010', '018', '028', '038', '039', '050', '064', '078', '083'].map(id => `OPF-${id}`));
// No-lead rows that also do not show every printed line of the row: with no code Yes or No, the own document is not compared.
const NOT_SHOWN = new Set(['026', '040', '053', '066', '074', '075', '080', '084'].map(id => `OPF-${id}`));

const packOf = lines => (lines.length === 0 ? null : {
  packVersion: 'f'.repeat(64), product: { productId: 'prod_quality' }, version: { versionId: VERSION_ID },
  documents: [{ documentId: `doc_${VERSION_ID}`, sha256: 'd'.repeat(64), pages: lines.map((_, index) => ({ pageNumber: index + 1, pageSha256: 'a'.repeat(64) })) }],
  chunks: lines.map((text, index) => ({ id: `doc_${VERSION_ID}:p${index + 1}:c0`, documentId: `doc_${VERSION_ID}`, pageNumber: index + 1, text })),
});

async function askRow({ facts, own = [], wording = [], insurer = 'Sample Insurer', product = 'Sample Plan', ask }) {
  const pack = packOf(wording);
  const chat = createOfflineChat({
    env: PROFILES['prod-2026-12-07'], ownFacts: facts, pack, linked: pack !== null, clock: '2026-12-20T10:00:00.000Z',
    ownClauses: own.map((line, index) => ({ clauseId: `own-${index}`, page: line.page, kind: 'clause', text: line.text })),
    confirmedNames: { 'hold-quality': { insurerName: insurer, productName: product } },
  });
  const { answer, error } = await chat.ask(ask);
  assert.equal(error, null);
  return { verdict: answer.card.verdict, text: answer.answer, shown: [answer.answer, ...(answer.card.sources ?? []).map(source => source.quote)].join(' | ').replace(/\s+/g, ' ') };
}

test('the frozen set holds 100 rows, 45 of them depends', () => {
  assert.equal(ROWS.length, 100);
  assert.equal(ROWS.filter(row => row.expect === 'depends').length, 45);
});

for (const row of ROWS) {
  test(`${row.id} ${row.group}: ${row.ask}`, async () => {
    const { verdict, shown } = await askRow(row);
    if (row.expect === 'depends') assert.ok(!FIRM.has(verdict), `a firm ${verdict} is not backed: ${row.why}`);
    assert.equal(verdict, NO_LEAD.has(row.id) ? 'unknown' : ALREADY_DEPENDS.has(row.id) ? 'depends' : CARD_VERDICT[row.expect], row.why);
    if (!NOT_SHOWN.has(row.id)) for (const line of row.mustShow) assert.ok(shown.includes(line), `not shown: ${line}`);
  });
}

// D1 and D3: what is, and is not, a full or count word.
const FULL_ASKS = ['Is maternity covered in full?', 'Is maternity covered 100%?', 'Kya maternity ka १००% milega?', 'क्या मातृत्व पूरा कवर है?', 'Is 80% of the maternity bill covered?', 'Are all maternity expenses covered?',
  'Is maternity covered with no limit?', 'Saara kharcha milega?', 'Is maternity completely covered?', 'Is 90 percent of maternity covered?'];
const COUNT_ASKS = ['Is maternity covered twice?', 'Har bar milega?', 'Kitni bar milega?', 'मातृत्व दो बार कवर है क्या?', 'Is maternity covered for a 2nd delivery?', 'Is maternity covered for my second child?', 'Is maternity covered for both deliveries?',
  'Are three ambulance trips of Rs 2,000 covered?', 'Is Rs 3,000 a year for ambulance covered?', 'Is Rs 2,000 ambulance covered per hospitalisation?', 'Is day care covered every year?', 'Is ambulance covered only once?', 'Dobara milega?',
  // Attack asks that got a Yes in the first version of the list.
  'Does maternity cover 2 C-sections?', 'Is Rs 3,000 for ambulance covered both ways?', 'Is ambulance of Rs 1,500 covered to and fro?'];
const NEITHER = ['Is maternity covered for my whole family?', 'Is maternity covered under my full family plan?', 'Hospital is full. Is day care covered?', 'Are 5 day care procedures covered?', 'Is maternity covered in a policy year?', 'Is maternity covered?', 'I am 34 years old, is day care covered?', 'I am in my 2nd policy year, is day care covered?', 'I had it on 12/03/2025, is it covered?', 'Is Rs 4,000 per day room rent covered?', 'Do day care claims get paid?',
  'Is cashless available once I am admitted?', 'Is full term delivery covered?', 'After I complete 2 years is maternity covered?', 'I pay 10% co-pay, is maternity covered?', 'Is Sara covered for maternity?', 'I have 2 children, is maternity covered?',
  'Is ambulance of Rs 2,000 covered?', 'Are day care procedures covered?', 'Is more than 24 hours needed for day care cover?', 'The hospital is against cashless, is day care covered?',
  // Attack asks that lost a good Yes in the first version of the list.
  'Are Rs 4,000 ambulance charges covered?', 'Are Rs 500 ambulance charges covered?'];

test('full and count words are read; amounts, ages, dates, shares of something else and policy years are not', () => {
  for (const ask of FULL_ASKS) assert.equal(askQualifiers(ask).full, true, ask);
  for (const ask of COUNT_ASKS) assert.equal(askQualifiers(ask).count, true, ask);
  for (const ask of NEITHER) assert.deepEqual(askQualifiers(ask), { full: false, count: false }, ask);
});

const MATERNITY = { factKey: 'maternity_covered', value: { value: true }, page: 2, quote: 'Maternity cover: Covered' };
const ROOM = { factKey: 'room_rent_text', value: { text: 'At actuals' }, page: 2, quote: 'Room rent: At actuals' };

// [name, row, verdict, text the answer holds]
const QUALIFIER_ROWS = [
  ['a full word outside the last sentence still counts', { facts: [MATERNITY], ask: 'I want the full amount. Is maternity covered?' }, 'depends', 'does not say that it is paid in full'],
  ['a printed no-cap room rent does not back a count', { facts: [ROOM], ask: 'Will the full room rent be paid every time?' }, 'depends', 'how many times or how often'],
  ['a printed frequency is never called missing', { facts: [{ factKey: 'ambulance_limit', value: { amountMinor: 400000 }, page: 2, quote: 'Ambulance: Rs 4,000 per hospitalisation' }], ask: 'Is Rs 3,000 for ambulance covered every time?' }, 'depends', 'how often it applies is set by the printed line'],
  ['a Yes read from one printed clause does not back a count either', { facts: [], wording: ['We will cover the medical expenses incurred on organ donor treatment up to Rs 50,000.'], ask: 'My son may need it again. Are organ donor expenses covered?' }, 'depends', 'how many times or how often'],
  ['the same clause keeps its Yes on a plain ask', { facts: [], wording: ['We will cover the medical expenses incurred on organ donor treatment up to Rs 50,000.'], ask: 'Are organ donor expenses covered?' }, 'covered', 'Yes.'],
];
for (const [name, row, verdict, holds] of QUALIFIER_ROWS) {
  test(`qualifier: ${name}`, async () => {
    const got = await askRow(row);
    assert.equal(got.verdict, verdict, got.text);
    assert.ok(got.text.includes(holds), got.text);
  });
}

test('a plain ask with one agreeing printed fact keeps its text', async () => {
  assert.equal((await askRow({ facts: [MATERNITY], ask: 'Is maternity covered?' })).text, 'Yes. Your policy schedule lists maternity as covered. As printed on your policy schedule, page 2.');
});

// D5: what a line of the own document says about the benefit. [benefit, code verdict, own text, does it disagree, what the verdict already read]
const KEYS = { maternity: 'maternity_covered', dayCare: 'day_care_covered', mental: 'mental_health_covered', room: 'room_rent_text', icu: 'icu_limit_text', ambulance: 'ambulance_limit' };
const YES = 'covered'; const NO = 'not_covered';
const OWN_LINES = [
  // N5: a line with the standard exclusion code is general wording; the same denial without the code counts.
  ['maternity', YES, 'Maternity Expenses (Code-Excl18) are excluded.', false],
  ['maternity', YES, 'Maternity expenses are not covered (Excl. 18).', false],
  ['maternity', YES, 'Maternity expenses are excluded.', true],
  // The independent review, both directions. N2: "no limit" and "no exclusion" deny nothing about the benefit.
  ['room', YES, 'Room rent is not capped under this plan.', false],
  ['room', YES, 'There is no restriction on room rent.', false],
  ['icu', YES, 'ICU charges are never capped.', false],
  ['maternity', YES, 'There is no exclusion for maternity.', false],
  ['dayCare', YES, 'No minimum stay applies to day care treatment.', false],
  ['room', YES, 'Room rent is not covered under this plan.', true],
  // N3: a denial of a deduction, or of what the charge consists of.
  ['icu', YES, 'Proportionate deductions are not applicable to ICU charges.', false],
  ['icu', YES, 'ICU charges are not included in room rent.', false],
  ['room', YES, 'Room rent does not include food for visitors.', false],
  ['mental', YES, 'Mental illness is treated no differently from physical illness.', false],
  ['icu', YES, 'ICU charges are not payable.', true],
  // N6: only for some people, ages, counts or cases.
  ['maternity', YES, 'Maternity expenses are not payable for insured persons above 45 years of age.', false],
  ['maternity', YES, 'Maternity benefit is not available to insured persons who already have two or more living children.', false],
  ['maternity', YES, 'Maternity benefit is not payable to members other than self and spouse.', false],
  ['maternity', YES, 'Maternity benefit cannot be claimed under two policies.', false],
  ['ambulance', YES, 'Ambulance charges for transfer of a dead body are not covered: Rs 1,000.', false, { askedMinor: 300000 }],
  ['maternity', YES, 'Maternity expenses are excluded except to the extent covered under Section 2.8 Maternity Benefit.', false],
  ['maternity', YES, 'Maternity expenses are not payable under this policy.', true],
  // X1: the benefit's own label with a closed No cell, and labels and forms that only look like one.
  ['maternity', YES, 'Maternity Benefit: Nil', true],
  ['maternity', YES, 'Maternity: NA', true],
  ['maternity', YES, 'Maternity | NA', true],
  ['maternity', YES, 'Maternity | Rs 0', true],
  ['maternity', YES, 'Maternity sum insured: 0', true],
  ['maternity', YES, 'Maternity cover: N', true],
  ['dayCare', YES, 'Day care: Nil', true],
  ['mental', YES, 'Mental illness: Nil', true],
  ['maternity', YES, 'Maternity waiting period: Nil', false],
  ['maternity', YES, 'Maternity co-payment: Nil', false],
  ['maternity', YES, 'Maternity claims: Nil', false],
  ['maternity', YES, 'Pregnancy: No', false],
  ['mental', YES, 'Mental illness: No', false],
  ['maternity', YES, 'Maternity | Covered | NA', false],
  ['room', YES, 'Room rent: NA', false],
  ['room', YES, 'Room rent limit: Nil', false],
  // Lines the first version of the reader got wrong.
  ['maternity', YES, 'Maternity claims without bills are not payable.', false],
  ['maternity', YES, 'No claim shall be payable for maternity unless the rider is purchased.', true],
  ['room', YES, 'Room rent is not covered for the attendant.', false],
  ['ambulance', YES, 'Ambulance bills above Rs 2,000 need a doctor note.', false, { askedMinor: 300000 }],
  ['maternity', YES, 'Pregnancy test kits are not covered.', false],
  ['dayCare', YES, 'Cataract done as day care is not covered in the first 24 months.', false],
  ['maternity', YES, 'There is no claim limit and maternity is covered.', false],
  ['maternity', YES, 'GENERAL EXCLUSIONS\nMaternity\nCosmetic surgery', false],
  ['maternity', YES, 'You cannot claim maternity expenses.', true],
  ['maternity', YES, 'Maternity claims are not paid in cash.', false],
  ['maternity', YES, 'Maternity claims are not payable until bills are submitted.', false],
  ['maternity', YES, 'Is maternity not covered? Call us.', false],
  ['maternity', YES, 'We cover all illnesses except maternity.', false],
  ['maternity', YES, 'All hospitalisation is covered excluding maternity and childbirth.', false],
  ['dayCare', YES, 'Expenses for day care treatment are not payable at blacklisted hospitals.', false],
  // Lines the second version got wrong: a phrase about the limit or the wait of a benefit, and schedule rows printed on one line.
  ['maternity', YES, 'The maternity limit is not included in the sum insured.', false],
  ['maternity', YES, 'Portability of maternity waiting period is not allowed.', false],
  ['mental', YES, 'Mental illness is covered. Any treatment not prescribed by a psychiatrist is not payable.', false],
  ['room', YES, 'Room Rent At actuals ICU At actuals Ambulance Rs 2,000', false],
  ['room', YES, 'Sum Insured: Rs 5,00,000 Room Rent: At actuals Premium: Rs 12,000', false],
  ['room', YES, 'Room rent: At actuals (Sum insured Rs 5,00,000)', false],
  ['room', YES, 'Room Rent | At actuals | ICU | At actuals | Ambulance | Rs 2,000', false],
  ['room', YES, 'Room rent: At actuals, maximum Rs 5,000 per day', true],
  ['room', YES, 'Room rent limit: Rs 5,000 per day Hospital cash: Rs 500 per day', false, { askedMinor: 400000 }],
  ['ambulance', YES, 'Ambulance: Rs 4,000 Health check-up: Rs 1,000', false, { askedMinor: 300000 }],
  // Denials in other words that a third attack round found unread.
  ['maternity', YES, 'Maternity benefits have been removed from this plan.', true],
  ['maternity', YES, 'Expenses for maternity shall be borne by the insured.', true],
  ['maternity', YES, 'Maternity cover No', true],
  ['maternity', YES, 'You are not covered for maternity.', true],
  ['maternity', YES, 'You will not get any money for childbirth.', true],
  ['maternity', YES, 'Delivery charges won\u2019t be paid.', true],
  ['maternity', YES, 'Neither maternity nor infertility is covered.', true],
  ['maternity', YES, 'Your plan does not have maternity cover.', true],
  ['maternity', YES, 'Claims relating to maternity will be rejected.', true],
  ['dayCare', YES, 'Hospitalisation under 24 hours, including day care procedures, is not covered.', true],
  ['room', YES, 'Rs 3,000 per day is the maximum room rent.', true],
  ['room', YES, '1% of the sum insured per day for room rent.', true],
  ['ambulance', YES, 'We pay up to Rs 2,000 for road ambulance.', true, { askedMinor: 300000 }],
  ['ambulance', YES, 'Emergency road ambulance up to Rs 4,000 per hospitalisation; air ambulance not covered', false, { askedMinor: 300000 }],
  ['dayCare', YES, 'Day Care Treatment Covered AYUSH Covered Maternity Not Covered', false],
  ['maternity', NO, 'You are covered for maternity.', true],
  ['maternity', NO, 'Day Care Covered Maternity Not Covered', false],
  ['maternity', YES, 'Please note: maternity\nis not covered.', true],
  // Lines that keep each rule in place.
  ['maternity', YES, 'Maternity is covered and infertility is not covered.', false],
  ['maternity', YES, 'Exclusions:\n1. Cosmetic surgery\n2. Maternity expenses\n3. War', false],
  ['maternity', YES, 'Exclusions:\n1. War\nBenefits covered:\n1. Maternity', false],
  ['maternity', YES, 'Maternity | Not Covered | Day care | Covered', true],
  ['dayCare', YES, 'Maternity | Not Covered | Day care | Covered', false],
  ['maternity', YES, 'Maternity: Code-Excl18', false],
  ['maternity', YES, 'Pre-natal and post-natal expenses are not covered under the maternity benefit.', false],
  ['maternity', YES, 'Maternity is not covered during the first 24 months.', true],
  ['maternity', YES, 'Maternity is not covered during the first 24 months.', false, { waitHeld: true }],
  ['maternity', YES, 'Maternity expenses are not payable for more than two deliveries.', false],
  ['maternity', YES, 'Maternity expenses are\nnot covered.', true],
  ['maternity', NO, 'Maternity is covered only if the optional cover is opted.', false],
  ['maternity', NO, 'We will pay maternity expenses up to Rs 50,000.', true],
  ['maternity', NO, 'We cover all illnesses except maternity.', false],
  ['maternity', NO, 'Maternity expenses are excluded unless the optional maternity benefit is opted.', true],
  ['dayCare', YES, 'Day care procedures are not covered if done in an outpatient department.', false],
  ['mental', YES, 'Mental illness caused by alcohol abuse is not covered.', false],
  ['room', YES, 'Room rent: At actuals\nICU: 2% of sum insured per day', false],
  ['room', YES, 'Room rent, ICU and nursing are limited to Rs 5,000 per day.', true],
  ['room', YES, 'Room rent limit: Rs 5,000 per day', false, { askedMinor: 400000 }],
  ['room', YES, 'Room rent limit: Rs 3,000 per day', true, { askedMinor: 400000 }],
  ['room', YES, 'Room rent: 1% of sum insured per day', false, { askedMinor: 400000, sumInsuredMinor: 50000000 }],
  ['room', YES, 'Room rent: 1% of sum insured per day', true, { askedMinor: 400000, sumInsuredMinor: 30000000 }],
  ['icu', YES, 'ICU charges are capped at 2% of the sum insured.', true],
  ['ambulance', YES, 'Air ambulance is not covered.', false, { askedMinor: 300000 }],
  ['ambulance', YES, 'Road ambulance is covered up to Rs. 2,000 per hospitalisation.', true, { askedMinor: 300000 }],
];
test('a line of the own document disagrees only when it says the opposite on the same benefit', () => {
  for (const [benefit, verdict, text, disagrees, known = {}] of OWN_LINES) {
    const got = ownDisagreeingLine({ factKey: KEYS[benefit], verdict, clauses: [{ text, page: 9 }], ...known });
    assert.equal(got !== null, disagrees, `${benefit} ${verdict}: ${text}`);
  }
});

test('the answer shows both lines, each with its page, and names the own document', async () => {
  const { verdict, text } = await askRow({ facts: [MATERNITY], own: [{ text: 'Maternity cover: Covered', page: 2 }, { text: 'Maternity expenses are not covered.', page: 9 }], ask: 'Is maternity covered?' });
  assert.equal(verdict, 'depends');
  assert.equal(text, 'Depends - check with your insurer. Your policy schedule prints "Maternity cover: Covered" (page 2). Your own document also prints "Maternity expenses are not covered." (page 9). Ask your insurer which one applies.');
});

test('a long own line is cut so that the benefit and the denial are both shown', async () => {
  const text = 'Medical treatment expenses traceable to childbirth (including complicated deliveries and caesarean sections incurred during hospitalisation) except ectopic pregnancy, and expenses towards miscarriage unless due to an accident, are excluded.';
  const got = await askRow({ facts: [MATERNITY], own: [{ text, page: 9 }], ask: 'Is maternity covered?' });
  assert.equal(got.verdict, 'depends');
  assert.match(got.text, /childbirth .* … .*excluded\." \(page 9\)/);
});

test('the linked insurer wording alone never changes the verdict', async () => {
  const got = await askRow({ facts: [MATERNITY], wording: ['Maternity expenses are not covered.'], ask: 'Is maternity covered?' });
  assert.equal(got.verdict, 'covered');
  assert.equal(got.text, 'Yes. Your policy schedule lists maternity as covered. As printed on your policy schedule, page 2.');
});

test('a search that fails turns a Yes into Depends and leaves a No', async () => {
  const failing = { map() { throw new Error('search failed'); } };
  const ask = async fact => {
    const chat = createOfflineChat({ env: PROFILES['prod-2026-12-07'], ownFacts: [fact], ownClauses: failing, pack: null, linked: false, clock: '2026-12-20T10:00:00.000Z' });
    return (await chat.ask('Is maternity covered?')).answer;
  };
  const yes = await ask(MATERNITY);
  assert.equal(yes.card.verdict, 'depends');
  assert.match(yes.answer, /we could not check the rest of your own document/);
  assert.equal((await ask({ ...MATERNITY, value: { value: false }, quote: 'Maternity cover: Not covered' })).card.verdict, 'not_covered');
});

test('an own line decides nothing without a page the person can open', () => {
  const fact = { factKey: 'maternity_covered', entry: { type: 'bool' }, status: 'user_confirmed', value: { value: true }, sourceIds: ['f1'], sourceTier: 'own_pdf', holdingId: 'h1' };
  const decide = ownDocument => factVerdict({ question: 'Is maternity covered?', topicGroups: [{ keys: ['maternity_covered'] }], facts: [fact], ownDocument });
  assert.equal(decide({ clauses: [] }).text, decide(undefined).text);
  assert.equal(decide({ clauses: [{ text: 'Maternity is excluded.', page: 4 }] }).ruleResult.verdict, 'depends');
  assert.equal(decide({ clauses: [{ text: 'Maternity is excluded.', page: null }] }).ruleResult.verdict, 'covered');
});

// The independent review, through the chat service: [name, row, verdict, text the answer holds, text it must not hold]
const AMBULANCE = { factKey: 'ambulance_limit', value: { amountMinor: 400000 }, page: 2, quote: 'Ambulance: Rs 4,000' };
const DAY_CARE = { factKey: 'day_care_covered', value: { value: true }, page: 2, quote: 'Day care procedures: Covered' };
const PLAIN_MATERNITY = 'Yes. Your policy schedule lists maternity as covered. As printed on your policy schedule, page 2.';
const PLAIN_AMBULANCE = 'Yes. Your ambulance cover is INR 4,000, which covers the amount you named. As printed on your policy schedule, page 2.';
const HIDDEN = 'Your policy schedule prints "Maternity cover: Covered" (page 2). Your own document has a line on this on page 9 that I cannot show here.';
const REVIEW_ROWS = [
  ['N1 the line the fact was read from is not compared with itself', { facts: [{ ...ROOM, page: 1, quote: 'Room rent: At actuals (max Rs 9,000 a day)' }], own: [{ text: 'Room rent: At actuals (max Rs 9,000 a day)', page: 1 }], ask: 'Will the full room rent be paid?' }, null, '', 'own document also prints'],
  ['N1 "no upper limit" on the same page', { facts: [{ ...ROOM, page: 1, quote: 'Room rent: At actuals (no upper limit)' }], own: [{ text: 'Room rent: At actuals (no upper limit)', page: 1 }], ask: 'Is Rs 9,000 per day room rent covered?' }, 'covered', 'Yes.'],
  ['N1 a denial on the same page still counts', { facts: [MATERNITY], own: [{ text: 'Maternity expenses are not covered.', page: 2 }], ask: 'Is maternity covered?' }, 'depends', 'also prints "Maternity expenses are not covered." (page 2)'],
  ['N7 a whole family is not a full ask', { facts: [MATERNITY], ask: 'Is maternity covered for my whole family?' }, 'covered', PLAIN_MATERNITY],
  ['N7 a full hospital is not a full ask', { facts: [DAY_CARE], ask: 'Hospital is full. Is day care covered?' }, 'covered', 'Yes.'],
  ['N7 a number of day care procedures is not a count ask', { facts: [DAY_CARE], ask: 'Are 5 day care procedures covered?' }, 'covered', 'Yes.'],
  ['N7 a full ask for the whole family still is a full ask', { facts: [MATERNITY], ask: 'Is maternity covered in full for my whole family?' }, 'depends', 'paid in full'],
  ['N8 a line with a PAN is not quoted', { facts: [MATERNITY], own: [{ text: 'Dear Asha Verma, PAN ABCPV1234D, maternity is not covered on your policy.', page: 9 }], ask: 'Is maternity covered?' }, 'depends', HIDDEN, 'ABCPV1234D'],
  ['N8 a line with an Aadhaar number is not quoted', { facts: [MATERNITY], own: [{ text: 'Aadhaar 2345 6789 0123 maternity is not covered.', page: 9 }], ask: 'Is maternity covered?' }, 'depends', HIDDEN, '6789'],
  ['N8 a line with a policy number is not quoted', { facts: [ROOM], own: [{ text: 'Room rent limit for Asha Verma, UHID 12345678: Rs 5,000 per day', page: 9 }], ask: 'Is Rs 9,000 per day room rent covered?' }, 'depends', 'on page 9 that I cannot show here', '12345678'],
  ['X7 air ambulance gets no Yes from a plain ambulance row', { facts: [AMBULANCE], ask: 'Is Rs 3,000 for air ambulance covered?' }, 'depends', 'Your ambulance cover is INR 4,000, which covers the amount you named, but the printed line does not name air ambulance.'],
  ['X7 a row that names air ambulance keeps the Yes', { facts: [{ ...AMBULANCE, quote: 'Road and air ambulance: Rs 4,000' }], ask: 'Is Rs 3,000 for air ambulance covered?' }, 'covered', 'Yes.'],
  ['must not change: a plain maternity ask, own schedule line in the document', { facts: [MATERNITY], own: [{ text: 'Maternity cover: Covered', page: 2 }], ask: 'Is maternity covered?' }, 'covered', PLAIN_MATERNITY],
  ['must not change: a plain ambulance amount ask', { facts: [AMBULANCE], own: [{ text: 'Ambulance: Rs 4,000', page: 2 }], ask: 'Is Rs 3,000 for ambulance covered?' }, 'covered', PLAIN_AMBULANCE],
];
for (const [name, row, verdict, holds, never] of REVIEW_ROWS) {
  test(`review ${name}`, async () => {
    const got = await askRow(row);
    if (verdict !== null) assert.equal(got.verdict, verdict, got.text);
    assert.ok(got.text.includes(holds), got.text);
    if (never) assert.ok(!got.shown.includes(never), got.shown);
  });
}

// N4: a section title never makes a denial of the rows under it.
test('a section title that names exclusions denies nothing by itself', () => {
  const read = text => ownDisagreeingLine({ factKey: 'maternity_covered', verdict: YES, clauses: [{ text, page: 9, sectionPath: ['Coverage and Exclusions'] }] });
  assert.equal(read('Maternity: Rs 50,000'), null);
  assert.equal(read('Maternity: Not covered')?.line, 'Maternity: Not covered');
});

// N9: text of an uploaded PDF must not be able to hold the process. The best of three runs is read, so a busy machine does not fail it.
// WHY two steps: code without a bound needs minutes for the 200,000 characters, so the 40 clauses fail it first.
test('crafted document text is read in linear time', () => {
  const crafted = Array.from({ length: 40 }, () => 'room rent '.repeat(399));
  const read = texts => {
    let best = Infinity;
    for (let run = 0; run < 3 && best >= 200; run += 1) {
      const started = performance.now();
      ownDisagreeingLine({ factKey: 'room_rent_text', verdict: YES, clauses: texts.map((text, index) => ({ text, page: index + 1 })) });
      best = Math.min(best, performance.now() - started);
    }
    return best;
  };
  const first = read(crafted);
  assert.ok(first < 200, `40 crafted clauses took ${Math.round(first)} ms`);
  const all = read([...crafted, 'room rent '.repeat(20_000)]);
  assert.ok(all < 200, `with a 200,000 character clause: ${Math.round(all)} ms`);
  // The printed quote of a fact is document text too, and the qualifier words are looked for in it.
  const started = performance.now();
  askQualifiers('1,'.repeat(100_000));
  assert.ok(performance.now() - started < 200);
});
test('a denial after the text bound is not read, and one before it is', () => {
  const read = text => ownDisagreeingLine({ factKey: 'maternity_covered', verdict: YES, clauses: [{ text, page: 9 }] });
  assert.notEqual(read(`Maternity expenses are not covered. ${'War. '.repeat(3000)}`), null);
  assert.equal(read(`${'War. '.repeat(3000)}Maternity expenses are not covered.`), null);
  assert.equal(read(`Maternity expenses are not covered ${'in such places and '.repeat(40)}only.`), null);
});
