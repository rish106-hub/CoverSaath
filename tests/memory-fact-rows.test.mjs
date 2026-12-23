// Tests for opening the stored value envelope in both record loaders (EB-A5b).
import test from 'node:test';
import assert from 'node:assert/strict';
import { openedMemoryFact } from '../src/backend/services/memory-fact-rows.js';
import { createCardInputs } from '../src/backend/services/card-inputs.js';
import { loadByDefault } from '../src/backend/services/chat-record-path.js';

const envelopeRow = () => ({ factType: 'ncb_max', value: { alternatives: [{ bp: 3000 }], value: { bp: 5000 } } });
const enumRow = () => ({ factType: 'premium_frequency', value: { value: 'monthly' } });

test('envelope with alternatives opens the value and lifts the alternatives', () => {
  const opened = openedMemoryFact(envelopeRow());
  assert.deepEqual(opened.value, { bp: 5000 });
  assert.deepEqual(opened.alternatives, [{ bp: 3000 }]);
  assert.equal(opened.factType, 'ncb_max');
});

test('envelope with a null value opens to null', () => {
  const opened = openedMemoryFact({ factType: 'ncb_max', value: { alternatives: [], value: null } });
  assert.equal(opened.value, null);
  assert.deepEqual(opened.alternatives, []);
});

test('bare stored values come back as the same object', () => {
  const rows = [
    enumRow(),
    { factType: 'a', value: true },
    { factType: 'a', value: false },
    { factType: 'a', value: 'plain text' },
    { factType: 'a', value: [1, 2] },
    { factType: 'a', value: { text: 'free text' } },
    { factType: 'a', value: { alternatives: [], value: 1, extra: 2 } },
    { factType: 'a', value: { alternatives: 'no', value: 1 } },
    { factType: 'a', value: null },
  ];
  for (const row of rows) assert.equal(openedMemoryFact(row), row);
});

test('a null or non-object row returns as is', () => {
  assert.equal(openedMemoryFact(null), null);
  assert.equal(openedMemoryFact('x'), 'x');
});

function stubs() {
  const envelope = envelopeRow();
  const enumFact = enumRow();
  return {
    enumFact,
    memoryFacts: { listCurrent: async () => ({ facts: [envelope, enumFact], truncated: false }) },
    holdingMemberRepository: { list: async () => ({ members: [] }) },
  };
}

function assertOpened(loaded, enumFact) {
  assert.deepEqual(loaded[0].memoryFacts[0].value, { bp: 5000 });
  assert.deepEqual(loaded[0].memoryFacts[0].alternatives, [{ bp: 3000 }]);
  assert.equal(loaded[0].memoryFacts[1], enumFact);
}

test('createCardInputs load opens the envelope and leaves the enum row alone', async () => {
  const { enumFact, memoryFacts, holdingMemberRepository } = stubs();
  const inputs = createCardInputs({ memoryFacts, holdingMemberRepository, fssHandoffs: { linkFor: async () => null } });
  const loaded = await inputs.load({ householdId: 'h1', adultId: 'a1', holdingIds: ['hold1'] });
  assertOpened(loaded, enumFact);
});

test('default record loader opens the envelope and leaves the enum row alone', async () => {
  const { enumFact, memoryFacts, holdingMemberRepository } = stubs();
  const loaded = await loadByDefault({ memoryFacts, holdingMemberRepository, householdId: 'h1', adultId: 'a1', holdingIds: ['hold1'] });
  assertOpened(loaded, enumFact);
});
