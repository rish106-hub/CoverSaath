import test from 'node:test';
import assert from 'node:assert/strict';
import { freshDatabase, postgresTestOptions } from './support/pg.mjs';
import { insert, seedWorld } from './support/postgres-fixtures.mjs';
import { createBackendServices } from '../src/backend/services/index.js';
import { createCardInputs } from '../src/backend/services/card-inputs.js';
import { HoldingMemberRepository } from '../src/backend/repositories/holding-member-repository.js';
import { buildPolicyRecord } from '../src/features/policy-record/build-record.js';
import { scopedFactAnswer } from '../src/backend/services/scoped-fact-answer.js';
import { resolveMembers } from '../src/features/household-reasoning/member-resolve.js';

// Scoped, cited member answers over the real repositories on PostgreSQL (EB-A5). Synthetic values only; no provider, no network.
// Needs TEST_DATABASE_URL.

const opts = postgresTestOptions();
const ENV = { HOLDINGS_ENABLED: 'true' };
const QUOTES = ['Sum Insured: Rs. 5,00,000/-', 'Sum Insured: Rs. 10,00,000/-'];
const AMOUNTS = [50_000_000, 100_000_000];

async function world(t) {
  const { db, handle } = await freshDatabase(t);
  const a = await seedWorld(handle.pool, 'a');
  const b = await seedWorld(handle.pool, 'b');
  for (const [id, purpose] of [['cr-a', 'coverage_reconstruction'], ['pi-a', 'profile_intake']]) {
    await insert(handle.pool, 'consent_grants', { id, household_id: a.household, subject_adult_id: a.adult, purpose });
  }
  const services = createBackendServices(db, { env: ENV });
  const holdingMemberRepository = new HoldingMemberRepository(db, { columnCrypto: services.columnCrypto, households: services.households });

  const second = { document: 'document-a2', policy: 'policy-a2', ocr: 'ocr-a2' };
  await insert(handle.pool, 'policies', { id: second.policy, household_id: a.household });
  await insert(handle.pool, 'document_uploads', { id: second.document, household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult, consent_grant_id: a.consent });
  await insert(handle.pool, 'ocr_jobs', { id: second.ocr, document_upload_id: second.document });

  const holdings = [];
  for (const [index, source] of [{ document: a.document, policy: a.policy, ocr: a.ocr }, second].entries()) {
    await insert(handle.pool, 'source_pages', { id: `page-v1-${index}`, document_upload_id: source.document, ocr_job_id: source.ocr, page_number: 1, source_version: '1' });
    const holding = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId: source.document, kind: 'retail_health', policyId: source.policy });
    await handle.pool.query("UPDATE policy_holdings SET status = 'parsed' WHERE id = $1", [holding.id]);
    const factId = `pf-sum-${index}`;
    const evidenceId = `fev-${factId}`;
    await insert(handle.pool, 'policy_facts', {
      id: factId, household_id: a.household, case_id: a.case, document_id: source.document, source_version: '1', fact_type: 'sum_insured', scope_key: '', ordinal: 0,
      value_type: 'money', currency: 'INR', amount_band: '5l_10l', value_enum: null,
      value_enc: services.columnCrypto.seal('policy_facts', 'value_enc', factId, JSON.stringify({ amountMinor: AMOUNTS[index] })),
    });
    await insert(handle.pool, 'fact_evidence', {
      id: evidenceId, fact_id: factId, household_id: a.household, case_id: a.case, document_id: source.document, source_version: '1', page: 1,
      quote_enc: services.columnCrypto.seal('fact_evidence', 'quote_enc', evidenceId, QUOTES[index]),
    });
    await services.holdings.collate({ householdId: a.household, holdingId: holding.id });
    holdings.push({ ...holding, documentId: source.document });
  }

  const members = [];
  for (const [index, person] of [{ name: 'Wifesyn', relation: 'spouse' }, { name: 'Mumsyn', relation: 'mother' }].entries()) {
    const added = await services.households.addMember({ householdId: a.household, displayName: person.name, relationshipLabel: person.relation });
    const { id: holdingId, documentId } = holdings[index];
    const read = await holdingMemberRepository.replaceRead({
      householdId: a.household, holdingId, documentId, consentGrantId: a.consent,
      members: [{ rowKey: 'row-1', printedName: person.name, relationPrinted: person.relation, insuredSince: '2021-04-01', page: 1 }],
    });
    await holdingMemberRepository.confirm({ householdId: a.household, adultId: a.adult, holdingId, rowId: read.rows[0].id, memberId: added.id, relationToOwner: person.relation, state: 'confirmed' });
    members.push({ id: added.id, relation: person.relation, name: person.name, names: [person.name] });
  }

  const cardInputs = createCardInputs({
    memoryFacts: services.memoryFacts, holdingMemberRepository, fssHandoffs: services.fssHandoffs, referenceCache: services.referenceCache,
    holdingRepository: services.holdingPipelineRepository,
  });
  const load = (householdId = a.household, adultId = a.adult) => cardInputs.load({ householdId, adultId, holdingIds: holdings.map(holding => holding.id) });
  const ask = async raw => {
    const resolved = resolveMembers(raw, members);
    return scopedFactAnswer({ question: resolved.tokenised, resolved, members, inputs: await load() });
  };
  return { db, handle, a, b, holdings, load, ask };
}

test('page and quote reach the record entry, and each member sees only their own policy', opts, async t => {
  const w = await world(t);
  const [first] = await w.load();
  const entry = buildPolicyRecord(first).schedule.find(item => item.factKey === 'sum_insured');
  assert.deepEqual(entry.citation, { page: 1, quote: QUOTES[0], documentId: w.holdings[0].documentId });

  const wife = await w.ask("what is my wife's sum insured");
  assert.deepEqual(wife.lines.map(line => line.text), ["Spouse (Wifesyn), Policy A: the policy's sum insured is INR 5,00,000 (from your policy schedule, page 1)."]);
  assert.ok(!JSON.stringify(wife).includes('10,00,000'));
  const mum = await w.ask("what is my mum's sum insured");
  assert.deepEqual(mum.lines.map(line => line.text), ["Mother (Mumsyn), Policy B: the policy's sum insured is INR 10,00,000 (from your policy schedule, page 1)."]);
  assert.ok(!JSON.stringify(mum).includes('INR 5,00,000'));
});

test("another household's ids load nothing of the first", opts, async t => {
  const w = await world(t);
  let loaded = [];
  try {
    loaded = await w.load(w.b.household, w.b.adult);
  } catch (error) {
    assert.ok(error.code, 'a coded refusal');
  }
  assert.deepEqual(loaded.flatMap(input => [...input.memoryFacts, ...input.members]), []);
});

test('a superseded own fact no longer shows', opts, async t => {
  const w = await world(t);
  await w.handle.pool.query('UPDATE household_memory_facts SET superseded_at = $1 WHERE household_id = $2 AND holding_id = $3', [new Date().toISOString(), w.a.household, w.holdings[0].id]);
  const wife = await w.ask("what is my wife's sum insured");
  assert.deepEqual(wife.lines.map(line => line.text), ['Spouse (Wifesyn), Policy A: the sum insured has not been read from your policy schedule.']);
});
