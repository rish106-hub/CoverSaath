// EB-B3 (#848): service rows S1-S9 for the code-built Depends shown when the model says unknown, behind CHAT_BUNDLE_FALLBACK_ENABLED.
// Why: flag off must stay byte-identical; flag on must show only floor lines whose code topic equals the question's. Offline, stub model, synthetic wording.
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { loadTree } from './fixtures/chat-quality/clause-verdict-harness.mjs';
import { BUNDLE_UNKNOWN_REASON } from '../src/features/insurance-rules/bundle-fallback.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');
const tree = await loadTree(ROOT);

const ON = { CHAT_BUNDLE_FALLBACK_ENABLED: 'true' };
const LINE = 'Cataract: a waiting period of 24 months applies to cataract surgery from the first policy start date.';
const OFFLINE = 'Room rent is limited to 1% of the sum insured per day for each admission.';
const MIX = 'Cataract treatment is excluded during the first 24 months waiting period of the policy.';
const BASE_TEXT = "I could not find a waiting period in your documents or the insurer's wording for your plan.";
const ABSENCE = "This isn't in your documents or the insurer's wording.";
const pageOf = text => [{ pageNumber: 7, text }];
const unknownAgent = () => tree.stubAgent({ answer: null });
const downAgent = () => settings => ({ async generate() { throw Object.assign(new Error('upstream unavailable'), { status: 503 }); } });

async function ask(text, question, { env = {}, agent = unknownAgent, holdingIds = null } = {}) {
  const chat = tree.createChat({ pages: pageOf(text), agent: agent(), env, holdingIds });
  const r = await chat.ask(question);
  return r.answer;
}
const sourcesOf = a => a?.card?.sources ?? a?.sources ?? [];

const ROWS = [
  { id: 'S1', text: LINE, q: 'How long do I wait for cataract surgery?' },
  { id: 'S2', text: LINE, q: 'Is cataract covered?' },
  { id: 'S3', text: OFFLINE, q: 'How long do I wait for cataract surgery?' },
  { id: 'S4', text: MIX, q: 'Is cataract covered?' },
  { id: 'S5', text: LINE, q: 'Is dental treatment covered?' },
  { id: 'S6', text: LINE, q: 'Is cataract covered?', agent: downAgent },
  { id: 'S7', text: LINE, q: 'Is cataract covered?', holdingIds: ['holding-a', 'holding-b'] },
  { id: 'S8', text: LINE, q: 'What is my policy number?' },
];

test('S1 waiting-period ask, on-topic line: code-built answer from the printed line', async () => {
  const [off, on] = [await ask(LINE, ROWS[0].q), await ask(LINE, ROWS[0].q, { env: ON })];
  assert.equal(off.status, 'unknown');
  assert.equal(sourcesOf(off).length, 0);
  assert.equal(off.answer, BASE_TEXT);
  assert.equal(on.status, 'evidence_found');
  assert.equal(sourcesOf(on).length, 1);
  assert.equal(sourcesOf(on)[0].page, 7);
  assert.ok(on.answer.startsWith(BUNDLE_UNKNOWN_REASON), on.answer);
  assert.ok(on.answer.includes('Cataract: a waiting period of 24 months'), on.answer);
  assert.ok(!['yes', 'no'].includes(on.card?.verdict), String(on.card?.verdict));
});

test('S2 covered ask, on-topic line: Depends with what settles it', async () => {
  const [off, on] = [await ask(LINE, ROWS[1].q), await ask(LINE, ROWS[1].q, { env: ON })];
  assert.equal(off.answer, BASE_TEXT);
  assert.equal(on.status, 'evidence_found');
  assert.equal(on.card?.verdict, 'depends');
  assert.ok(on.answer.includes('What settles it:'), on.answer);
  assert.ok(on.answer.includes('Cataract: a waiting period of 24 months'), on.answer);
  assert.doesNotMatch(on.answer, /^(Yes|No)\b/);
});

for (const [id, note, expectedOff] of [
  ['S3', 'topic differs', BASE_TEXT], ['S4', 'superset topic', BASE_TEXT], ['S5', 'no question topic', ABSENCE],
  ['S7', 'one holding only', BASE_TEXT],
]) {
  test(`${id} flag on equals flag off (${note})`, async () => {
    const row = ROWS.find(r => r.id === id);
    const off = await ask(row.text, row.q, { holdingIds: row.holdingIds });
    const on = await ask(row.text, row.q, { env: ON, holdingIds: row.holdingIds });
    assert.equal(JSON.stringify(on), JSON.stringify(off));
    if (id !== 'S7') assert.equal(off.answer, expectedOff);
  });
}

test('S6 model down: flag on equals flag off (out of scope)', async () => {
  const row = ROWS.find(r => r.id === 'S6');
  const off = await ask(row.text, row.q, { agent: downAgent });
  const on = await ask(row.text, row.q, { env: ON, agent: downAgent });
  assert.equal(JSON.stringify(on), JSON.stringify(off));
});

test('S8 a decline never reaches the fallback', async () => {
  const row = ROWS.find(r => r.id === 'S8');
  const off = await ask(row.text, row.q);
  const on = await ask(row.text, row.q, { env: ON });
  assert.equal(JSON.stringify(on), JSON.stringify(off));
});

test('S9 flag unset and flag false are byte-equal on every row', async () => {
  for (const row of ROWS) {
    const unset = await ask(row.text, row.q, { agent: row.agent, holdingIds: row.holdingIds });
    const falsy = await ask(row.text, row.q, { agent: row.agent, holdingIds: row.holdingIds, env: { CHAT_BUNDLE_FALLBACK_ENABLED: 'false' } });
    assert.equal(JSON.stringify(falsy), JSON.stringify(unset), row.id);
  }
});
