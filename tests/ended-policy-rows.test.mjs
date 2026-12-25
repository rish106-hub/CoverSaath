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
// Answers of main for the ended rows: what is served when the page around the date cannot be read.
const UNREAD = new Map(read('ended-policy-unread').map(row => [row.id, row]));
const VERDICT = { covered: 'yes', not_covered: 'no', depends: 'depends' };

// The page text of a row is its own printed lines under a plain heading: a policy counts as ended only when the lines around its date were read.
const pageText = facts => [...new Set(facts.map(fact => fact.page))].map(page => ({
  clauseId: `page-${page}`, page, kind: 'benefit', sectionPath: ['Policy Schedule'],
  text: ['Policy Schedule', ...new Set(facts.filter(fact => fact.page === page).map(fact => fact.quote))].join('\n'),
}));

async function askRow(row, ownClauses = pageText(row.facts)) {
  const chat = createOfflineChat({
    env: PROFILES['prod-2026-12-07'], ownFacts: row.facts, ownClauses, pack: null, linked: false, clock: '2026-12-25T10:00:00.000Z',
    confirmedNames: { 'hold-quality': { insurerName: row.insurer, productName: row.product } },
  });
  const { answer, error } = await chat.ask(row.ask);
  assert.equal(error, null);
  return { verdict: VERDICT[answer.card.verdict] ?? 'none', text: answer.answer };
}

test('the frozen set holds 110 rows, 25 of them a policy proven to have ended', () => {
  assert.equal(ROWS.length, 110);
  assert.equal(ROWS.filter(row => row.group === 'ended_yes').length, 25);
  assert.equal(UNCHANGED.size, 85);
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

for (const row of ROWS.filter(item => item.group === 'ended_yes')) {
  test(`${row.id} keeps the answer of main when its page cannot be read`, async () => {
    const before = UNREAD.get(row.id);
    assert.deepEqual(await askRow(row, []), { verdict: before.verdict, text: before.text });
  });
}

// A running policy whose schedule also prints the dates of another policy or item. The current end date was not read, so only the page text tells.
for (const row of read('ended-policy-running')) {
  test(`${row.id} running, ${row.layout}: the answer of main`, async () => {
    const pages = row.pages.map(({ page, text }) => ({ clauseId: `page-${page}`, page, kind: 'benefit', sectionPath: [text.split('\n')[0]], text }));
    assert.deepEqual(await askRow(row, pages), row.main);
  });
}
