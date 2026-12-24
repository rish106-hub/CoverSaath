// EB-A5 (#841) chat hook through the real chat v1 service (offline harness, stub model, no database or network).
// A whole-question ask for one member's printed schedule fact is answered from that member's own policy only, behind
// CHAT_MEMBER_FACTS_ENABLED. Flag off, the turn is byte-identical to a tree without the hook's ports.
// Synthetic household: wife on policy A only (sum insured Rs 5,00,000), mother on policy B only (Rs 10,00,000).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createOfflineChat } from '../scripts/lib/chat-quality-harness.mjs';
import { PROFILES } from '../scripts/live-run/v08-offline.mjs';
import { createCardInputs } from '../src/backend/services/card-inputs.js';

const members = [['m-self', 'self', 'Ravi Verma'], ['m-wife', 'spouse', 'Asha Verma'], ['m-mum', 'mother', 'Sunita Verma']].map(([id, relationship, display_name]) => ({ id, relationship, display_name }));
const row = (holdingId, memberId, insuredSince) => ({ id: `${holdingId}-${memberId}`, holdingId, memberId, state: 'confirmed', page: 2, insuredSince, ageBand: '31-45', listedConditions: null, conditionsAnsweredAt: '2026-11-01T00:00:00.000Z' });
const rowsByHolding = { 'hold-a': [row('hold-a', 'm-self', null), row('hold-a', 'm-wife', '2021-04-01')], 'hold-b': [row('hold-b', 'm-mum', '2023-07-01')] };
const fact = (factKey, value, quote) => ({ factKey, scopeKey: '', value, page: 1, quote });
const factsByHolding = {
  'hold-a': [fact('sum_insured', { amountMinor: 50000000 }, 'Sum Insured: Rs 5,00,000'), fact('start_date', { iso: '2026-04-01' }, 'Policy start date: 01/04/2026')],
  'hold-b': [fact('sum_insured', { amountMinor: 100000000 }, 'Sum Insured: Rs 10,00,000'), fact('start_date', { iso: '2026-07-01' }, 'Policy start date: 01/07/2026')],
};
const storedOf = holdingId => factsByHolding[holdingId].map((item, index) => ({ id: `s-${holdingId}-${index}`, holdingId, memberId: null, tier: 'own_pdf', status: 'extracted_unverified', alternatives: [], captureMethod: null, resolvesFactIds: [], factKey: item.factKey, scopeKey: item.scopeKey, value: item.value }));
const memoryFacts = { async listCurrent({ holdingId, factKeys }) { return { facts: holdingId && !factKeys ? storedOf(holdingId) : [] }; } };
const cardInputs = () => createCardInputs({
  memoryFacts,
  holdingMemberRepository: { async list({ holdingId }) { return { members: rowsByHolding[holdingId] }; } },
  fssHandoffs: { async linkFor() { return null; } },
  holdingRepository: { async ownFactSources({ rows: asked }) { return new Map(asked.map(item => { const [, holdingId, index] = item.id.match(/^s-(hold-.)-(\d+)$/); return [item.id, { documentId: `doc-${holdingId}`, page: 1, quote: factsByHolding[holdingId][Number(index)].quote }]; })); } },
});

async function ask(question, { flag, withPorts = true }) {
  const env = { ...PROFILES['prod-2026-12-07'], ...(flag ? { CHAT_MEMBER_FACTS_ENABLED: 'true' } : {}) };
  const chat = createOfflineChat({ mode: 'failure', taskAware: true, clock: '2026-12-24T06:00:00.000Z', holdingIds: ['hold-a', 'hold-b'], factsByHolding, household: { members, rowsByHolding, memoryFacts }, env, ...(withPorts ? { cardInputs: cardInputs() } : {}) });
  const { answer } = await chat.ask(question);
  return answer;
}

test('flag on: a member sum-insured ask is answered from that member\'s own policy only', async () => {
  const wife = await ask("What is my wife's sum insured?", { flag: true });
  assert.match(wife.answer, /5,00,000/);
  assert.doesNotMatch(wife.answer, /10,00,000/);
  const mum = await ask("What is my mother's sum insured?", { flag: true });
  assert.match(mum.answer, /10,00,000/);
  assert.doesNotMatch(mum.answer, /5,00,000/);
});

test('flag off: the turn is byte-identical to a tree without the hook ports', async () => {
  for (const question of ["What is my wife's sum insured?", 'Since when has my mother been insured?', 'Compare the sum insured of my two policies']) {
    const withHook = await ask(question, { flag: false });
    const without = await ask(question, { flag: false, withPorts: false });
    assert.equal(withHook.answer, without.answer, question);
  }
});

test('flag on: a decline still declines (medical advice is never a member fact answer)', async () => {
  const off = await ask('Should my wife take insulin?', { flag: false });
  const on = await ask('Should my wife take insulin?', { flag: true });
  assert.equal(on.answer, off.answer);
});
