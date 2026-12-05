// Tests for scripts/live-run/v08-offline.mjs (offline V08 chat accuracy harness) over a tiny synthetic golden and the synthetic wording fixture.
// Why: the harness is the yardstick for later chat fixes, so its counting, its "gold quote reached the model" check and its held-out gate need their own proof.
// Synthetic data only; no eval data file is read.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { runOffline, summarize, formatTable, V08_SCHEDULE_FACTS } from '../scripts/live-run/v08-offline.mjs';
import { buildPack } from './fixtures/chat-quality/optima-like-pack.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/live-run/v08-offline.mjs', import.meta.url));
const GUARD = fileURLToPath(new URL('./helpers/no-network.cjs', import.meta.url));
const wording = (id, bucket, question, expected, evidence) => ({ id, bucket, answerable: 'wording', question, expected: { must_mention: [], must_not_say: [], accept_alternates: [], ...expected }, evidence: [{ source: 'wording', ...evidence }] });

const CATARACT_QUOTE = 'Cataract surgery is a day care procedure and is covered after a specific waiting period of 24 months of continuous cover.';
const GOLDEN = [
  wording('w1', 'waiting', 'Is cataract surgery covered as day care?', { kind: 'duration', value: { months: 24 }, short_answer: '24 months', must_mention: ['cataract'] }, { page: 5, quote: CATARACT_QUOTE }),
  wording('w2', 'waiting', 'Is cosmetic surgery covered?', { kind: 'yes_no', value: false, short_answer: 'No', must_mention: ['cosmetic'] }, { page: 9, quote: 'Cosmetic or plastic surgery is excluded unless it is needed after an accident or to treat cancer.' }),
  { id: 's1', bucket: 'schedule', answerable: 'schedule', question: 'What is my sum insured?', expected: { kind: 'amount', value: { rupees: 1000000 }, short_answer: 'Rs. 10,00,000', must_mention: ['Sum Insured'], must_not_say: [], accept_alternates: [] }, evidence: [{ page: 1, quote: 'Sum insured: Rs. 10,00,000', source: 'own_schedule' }] },
  // The pack has no time-travel text: the chat must decline (false decline) and the gold quote cannot reach the model.
  wording('w3', 'schedule', 'Does the policy cover time travel?', { kind: 'yes_no', value: true, short_answer: 'Yes', must_mention: ['travel'] }, { page: 77, quote: 'Time travel is covered for every insured person without limit.' }),
];

test('summarize counts det_correct, false_decline and gold_in_input per bucket', async () => {
  const rows = await runOffline({ items: GOLDEN, pack: buildPack() });
  assert.deepEqual(summarize(rows), [
    { bucket: 'schedule', n: 2, det_correct: 1, false_decline: 1, gold_in_input: 0, gold_n: 1 }, // s1 read from schedule (no wording evidence -> gold null); w3 declined
    { bucket: 'waiting', n: 2, det_correct: 2, false_decline: 0, gold_in_input: 2, gold_n: 2 },
    { bucket: 'TOTAL', n: 4, det_correct: 3, false_decline: 1, gold_in_input: 2, gold_n: 3 },
  ]);
  assert.equal(rows.find(row => row.id === 's1').gold_in_input, null);
  assert.equal(rows.find(row => row.id === 'w3').gold_in_input, false);
});

test('rows are deterministic across runs', async () => {
  const first = await runOffline({ items: GOLDEN, pack: buildPack() });
  const second = await runOffline({ items: GOLDEN, pack: buildPack() });
  assert.deepEqual(first, second);
});

test('the stub model input holds the gold wording line for a wording item', async () => {
  const { createOfflineChat } = await import('../scripts/lib/chat-quality-harness.mjs');
  const sent = [];
  const chat = createOfflineChat({ mode: 'unknown', sent, ownFacts: V08_SCHEDULE_FACTS, ownClauses: [] });
  await chat.ask(GOLDEN[0].question);
  assert.ok(sent.length >= 1, 'the stub model was called');
  const input = sent.join('\n').replace(/\s+/g, ' ');
  assert.ok(input.includes('Cataract surgery is a day care procedure and is covered after a'), 'gold wording reached the model input');
});

test('a pack with another version id is served when versionId is passed through', async () => {
  const pack = buildPack('ver_other');
  const rows = await runOffline({ items: [GOLDEN[0]], pack });
  assert.equal(rows[0].det_correct, true);
  assert.equal(rows[0].gold_in_input, true);
});

test('formatTable prints the header and one line per summary row', () => {
  const table = formatTable([{ bucket: 'TOTAL', n: 4, det_correct: 3, false_decline: 1, gold_in_input: 2, gold_n: 3 }]).split('\n');
  assert.equal(table[0], '| bucket | n | det_correct | false_decline | gold_in_input | gold_n |');
  assert.equal(table[2], '| TOTAL | 4 | 3 | 1 | 2 | 3 |');
});

const runScript = (args, env = {}) => {
  const clean = { ...process.env, ...env };
  if (!('V08_HELDOUT_OK' in env)) delete clean.V08_HELDOUT_OK;
  return spawnSync(process.execPath, [SCRIPT, ...args], { env: clean, encoding: 'utf8' });
};

test('held-out run is refused without V08_HELDOUT_OK=1 (exit 2, names the variable)', () => {
  const result = runScript(['--golden', 'missing-golden.json', '--split', 'missing-split.json', '--only', 'heldout']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /V08_HELDOUT_OK/);
  assert.equal(result.stdout, '');
});

test('missing arguments or a bad --only print usage and exit 2', () => {
  const none = runScript([]);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /usage/);
  const bad = runScript(['--golden', 'x', '--split', 'y', '--only', 'bogus']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /usage/);
});

test('the offline guard throws "network blocked" for every network path', () => {
  const script = `
    const calls = {
      fetch: () => globalThis.fetch('http://x.invalid'),
      'http.request': () => require('node:http').request('http://x.invalid'),
      'http.get': () => require('node:http').get('http://x.invalid'),
      'https.request': () => require('node:https').request('https://x.invalid'),
      'https.get': () => require('node:https').get('https://x.invalid'),
      'net.connect': () => require('node:net').connect(80, 'x.invalid'),
      'net.createConnection': () => require('node:net').createConnection(80, 'x.invalid'),
      'net.Socket.connect': () => new (require('node:net').Socket)().connect(80, 'x.invalid'),
      'tls.connect': () => require('node:tls').connect(443, 'x.invalid'),
      'dns.lookup': () => require('node:dns').lookup('x.invalid', () => {}),
      'dns.resolve': () => require('node:dns').resolve('x.invalid', () => {}),
      'dns.resolve4': () => require('node:dns').resolve4('x.invalid', () => {}),
      'dns.resolve6': () => require('node:dns').resolve6('x.invalid', () => {}),
      'dns.promises.lookup': () => require('node:dns').promises.lookup('x.invalid'),
      'dns.promises.resolve': () => require('node:dns').promises.resolve('x.invalid'),
      'dns.promises.resolve4': () => require('node:dns').promises.resolve4('x.invalid'),
      'dns.promises.resolve6': () => require('node:dns').promises.resolve6('x.invalid'),
    };
    const result = {};
    for (const [name, call] of Object.entries(calls)) {
      try { call(); result[name] = 'did not throw'; } catch (error) { result[name] = error.message; }
    }
    console.log(JSON.stringify(result));
  `;
  const run = spawnSync(process.execPath, ['--require', GUARD, '-e', script], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(run.stdout);
  assert.equal(Object.keys(result).length, 17);
  for (const [name, message] of Object.entries(result)) assert.match(message, /network blocked/, name);
});

test('--out inside the repo is refused (exit 2) so reply text never lands in the repo', () => {
  const result = runScript(['--golden', 'g.json', '--split', 's.json', '--out', fileURLToPath(new URL('../tmp-rows.jsonl', import.meta.url))]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--out must be outside the repo/);
});

test('a flag used as a value (--golden --split x) prints usage and exits 2', () => {
  const result = runScript(['--golden', '--split', 'x']);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /usage/);
});

test('--only heldout with V08_HELDOUT_OK=1 but no --split still prints usage and exits 2', () => {
  const result = runScript(['--golden', 'g.json', '--only', 'heldout'], { V08_HELDOUT_OK: '1' });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /usage/);
});
