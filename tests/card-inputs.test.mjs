import test from 'node:test';
import assert from 'node:assert/strict';
import { createCardInputs } from '../src/backend/services/card-inputs.js';

// Where an own-PDF fact was read, as the card loader carries it (EB-A5). No database; synthetic values only.

const fact = (id, value = { amountMinor: 50000000 }) => ({ id, holdingId: 'hold-1', factKey: 'sum_insured', scopeKey: '', tier: 'own_pdf', policyFactId: `pf-${id}`, value });
const load = async ({ facts, places, holdingRepository }) => {
  const port = holdingRepository === undefined ? { async ownFactSources() { return places; } } : holdingRepository;
  const inputs = createCardInputs({
    memoryFacts: { async listCurrent() { return { facts }; } },
    holdingMemberRepository: { async list() { return { members: [] }; } },
    fssHandoffs: { async linkFor() { return null; } },
    holdingRepository: port,
  });
  return (await inputs.load({ householdId: 'house-1', adultId: 'adult-1', holdingIds: ['hold-1'] }))[0].memoryFacts;
};
const place = (quote, extra = {}) => ({ documentId: 'doc-1', page: 2, quote, ...extra });

test('a place with a page is attached and the lookup gets the listed rows', async () => {
  const calls = [];
  const facts = [fact('a'), fact('b', { alternatives: [], value: { amountMinor: 1 } })];
  const [first, second] = await load({ facts, holdingRepository: { async ownFactSources(args) { calls.push(args); return new Map([['a', place('  Sum insured 5 lakh  ')]]); } } });
  assert.deepEqual(first.place, { documentId: 'doc-1', page: 2, quote: 'Sum insured 5 lakh' });
  assert.equal(second.place, undefined);
  assert.deepEqual(second.value, { amountMinor: 1 });
  assert.deepEqual(calls, [{ householdId: 'house-1', rows: facts }]);
});

test('a row without a usable page stays the same object', async () => {
  const row = fact('a');
  for (const page of [null, 0, 1.5, undefined]) {
    const [loaded] = await load({ facts: [row], places: new Map([['a', place('line', { page })]]) });
    assert.equal(loaded, row, String(page));
  }
});

test('a quote that is empty, long or sensitive is dropped and the page is kept', async () => {
  const dropped = {
    empty: '   ', long: 'x'.repeat(161), missing: null, email: 'write to someone@example.com', phone: 'call 1800-220-233',
    identifier: 'card 4111 1111 1111 1111', label: 'Policyholder Name: SYN PERSON',
  };
  for (const [name, quote] of Object.entries(dropped)) {
    const [loaded] = await load({ facts: [fact('a')], places: new Map([['a', place(quote)]]) });
    assert.deepEqual(loaded.place, { documentId: 'doc-1', page: 2, quote: null }, name);
  }
  const [kept] = await load({ facts: [fact('a')], places: new Map([['a', place('y'.repeat(160))]]) });
  assert.equal(kept.place.quote.length, 160);
  const [printed] = await load({ facts: [fact('a')], places: new Map([['a', place('Sum Insured: Rs. 5,00,000/-')]]) });
  assert.equal(printed.place.quote, 'Sum Insured: Rs. 5,00,000/-');
});

test('a throwing lookup or no lookup leaves the facts uncited', async () => {
  const row = fact('a');
  for (const holdingRepository of [null, { async ownFactSources() { throw new Error('synthetic'); } }]) {
    const loaded = await load({ facts: [row], holdingRepository });
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0], row);
  }
});

test('E4 a medium confidence link still serves the product terms to the card', async () => {
  const read = { terms: [] };
  const inputs = createCardInputs({
    memoryFacts: { async listCurrent() { return { facts: [] }; } },
    holdingMemberRepository: { async list() { return { members: [] }; } },
    fssHandoffs: { async linkFor() { return { householdId: 'house-1', versionId: 'synthetic-version-1', confidence: 'medium' }; } },
    referenceCache: { async get() { return { fresh: true, body: { version: { versionId: 'synthetic-version-1' }, documents: [{ sha256: 'a'.repeat(64) }] } }; } },
    productTerms: { async productTermsFor() { return read; } },
  });
  const [loaded] = await inputs.load({ householdId: 'house-1', adultId: 'adult-1', holdingIds: ['hold-1'] });
  assert.equal(loaded.productTerms, read);
});
