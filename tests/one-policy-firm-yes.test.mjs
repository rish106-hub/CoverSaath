// #844: on one policy, code says a firm Yes only when printed facts back every part of the question.
// Every frozen row runs through the real chat service (offline harness, no database, no model, no network). Synthetic data only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';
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
