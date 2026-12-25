// #844: a policy whose printed period is over never gets a firm Yes from code. A policy in force, or with no printed end date, keeps its answer.
// Every row runs through the real chat service (offline harness, no database, no model, no network). Synthetic data only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';

const read = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
const ROWS = read('ended-policy-rows');
// Answers recorded on main before this change: every row whose answer must not move.
const UNCHANGED = new Map(read('ended-policy-unchanged').map(row => [row.id, row]));
const VERDICT = { covered: 'yes', not_covered: 'no', depends: 'depends' };

async function askRow(row) {
  const chat = createOfflineChat({
    env: PROFILES['prod-2026-12-07'], ownFacts: row.facts, pack: null, linked: false, clock: '2026-12-25T10:00:00.000Z',
    confirmedNames: { 'hold-quality': { insurerName: row.insurer, productName: row.product } },
  });
  const { answer, error } = await chat.ask(row.ask);
  assert.equal(error, null);
  return { verdict: VERDICT[answer.card.verdict] ?? 'none', text: answer.answer };
}

test('the frozen set holds 100 rows, 30 of them a benefit on an ended policy', () => {
  assert.equal(ROWS.length, 100);
  assert.equal(ROWS.filter(row => row.group === 'ended_yes').length, 30);
  assert.equal(UNCHANGED.size, 70);
});

for (const row of ROWS) {
  test(`${row.id} ${row.group}: ${row.ask}`, async () => {
    const got = await askRow(row);
    if (row.group !== 'ended_yes') {
      const before = UNCHANGED.get(row.id);
      assert.deepEqual(got, { verdict: before.verdict, text: before.text }, row.why);
      return;
    }
    assert.equal(got.verdict, 'depends', row.why);
    assert.ok(got.text.includes(`ended on ${row.endDate}`), got.text);
  });
}
