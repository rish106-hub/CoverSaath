// #844: on one policy, code says a firm Yes only when printed facts back every part of the question.
// Every frozen row runs through the real chat service (offline harness, no database, no model, no network). Synthetic data only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';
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
  'Is maternity covered with no limit?', 'Saara kharcha milega?', 'Is maternity completely covered?'];
const COUNT_ASKS = ['Is maternity covered twice?', 'Har bar milega?', 'Kitni bar milega?', 'मातृत्व दो बार कवर है क्या?', 'Is maternity covered for a 2nd delivery?', 'Is maternity covered for my second child?', 'Is maternity covered for both deliveries?',
  'Are three ambulance trips of Rs 2,000 covered?', 'Is Rs 3,000 a year for ambulance covered?', 'Is Rs 2,000 ambulance covered per hospitalisation?', 'Is day care covered every year?', 'Is ambulance covered only once?', 'Dobara milega?'];
const NEITHER = ['Is maternity covered?', 'I am 34 years old, is day care covered?', 'I am in my 2nd policy year, is day care covered?', 'I had it on 12/03/2025, is it covered?', 'Is Rs 4,000 per day room rent covered?', 'Do day care claims get paid?',
  'Is cashless available once I am admitted?', 'Is full term delivery covered?', 'After I complete 2 years is maternity covered?', 'I pay 10% co-pay, is maternity covered?', 'Is Sara covered for maternity?', 'I have 2 children, is maternity covered?',
  'Is ambulance of Rs 2,000 covered?', 'Are day care procedures covered?', 'Is more than 24 hours needed for day care cover?', 'The hospital is against cashless, is day care covered?'];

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
