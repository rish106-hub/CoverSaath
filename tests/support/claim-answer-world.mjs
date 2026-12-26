// A synthetic two-policy household on a real database, asked a claim question through the real chat service. The group policy has a second, linked
// document that prints a treatment limit; the owner's claim answers (hospital, sum insured left) are stored under profile consent. No model call.
import { createBackendServices } from '../../src/backend/services/index.js';
import { HoldingMemberRepository } from '../../src/backend/repositories/holding-member-repository.js';
import { HouseholdAppRepository } from '../../src/backend/repositories/household-app-repository.js';
import { PremiumRepository } from '../../src/backend/repositories/premium-repository.js';
import { insert, seedWorld } from './postgres-fixtures.mjs';

export const QUESTION = 'Which policy should I claim from for my cataract surgery? The bill is Rs 90,000';
export const LIMIT = /30,000/;
export const HOSPITAL = /city care/i;
const ENV = { HOLDINGS_ENABLED: 'true', MEMORY_ENABLED: 'true', CHAT_CLAIM_ROUTE_ENABLED: 'true' };

export async function claimWorld(fresh, { env = {} } = {}) {
  const { db, handle } = fresh;
  const { pool } = handle;
  const a = await seedWorld(pool, 'a');
  const services = createBackendServices(db, { env: { ...ENV, ...env } });
  const crypto = services.columnCrypto;
  const profileGrant = 'profile-a';
  const chatGrant = 'chat-a';
  await insert(pool, 'consent_grants', { id: profileGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'profile_intake' });
  await insert(pool, 'consent_scopes', { id: 'scope-profile-a', consent_grant_id: profileGrant, resource_type: 'profile_field', action: 'collect', data_category: 'health_or_policy_content', recipient: null });
  await insert(pool, 'consent_grants', { id: chatGrant, household_id: a.household, subject_adult_id: a.adult, purpose: 'coverage_reconstruction' });
  await pool.query('UPDATE household_members SET display_name = $1 WHERE id = $2', [crypto.seal('household_members', 'display_name', a.member, 'Asha Verma'), a.member]);

  async function addDocument(key) {
    const grant = `consent-${key}`;
    const id = `document-${key}`;
    await insert(pool, 'consent_grants', { id: grant, household_id: a.household, subject_adult_id: a.adult });
    await insert(pool, 'document_uploads', { id, household_id: a.household, case_id: a.case, uploaded_by_adult_id: a.adult, consent_grant_id: grant });
    await insert(pool, 'ocr_jobs', { id: `ocr-${key}`, document_upload_id: id });
    await insert(pool, 'source_pages', { id: `page-${key}`, document_upload_id: id, ocr_job_id: `ocr-${key}` });
    return id;
  }
  const retailDocument = await addDocument('r');
  const linkedDocument = await addDocument('l');
  const pageOf = { [a.document]: a.page, [retailDocument]: 'page-r', [linkedDocument]: 'page-l' };
  const grantOf = { [a.document]: a.consent, [retailDocument]: 'consent-r', [linkedDocument]: 'consent-l' };

  const members = new HoldingMemberRepository(db, { households: services.households, columnCrypto: crypto });
  async function addHolding(documentId, kind) {
    const { id } = await services.policyHoldings.create({ householdId: a.household, adultId: a.adult, documentId, kind: 'retail_health' });
    await pool.query("UPDATE policy_holdings SET status = 'ready', kind = $2, kind_source = 'owner' WHERE id = $1", [id, kind]);
    await members.replaceRead({ householdId: a.household, holdingId: id, documentId, consentGrantId: grantOf[documentId],
      members: [{ rowKey: 'row-0', printedName: 'OWNER PLACEHOLDER', relationPrinted: 'self', listedConditions: null, insuredSince: '2019-04-01', page: 1, blockIndex: 0 }] });
    await pool.query("UPDATE holding_members SET state = 'confirmed', member_id = $2 WHERE holding_id = $1", [id, a.member]);
    return id;
  }
  const group = await addHolding(a.document, 'group_health');
  const retail = await addHolding(retailDocument, 'retail_health');
  await services.holdingPipelineRepository.linkDocument({ householdId: a.household, holdingId: group, documentId: linkedDocument, kind: 'endorsement' });

  let serial = 0;
  async function printed(holdingId, documentId, factKey, value, quote, scopeKey = '') {
    const id = `pf-${serial += 1}`;
    await insert(pool, 'policy_facts', { id, household_id: a.household, case_id: a.case, document_id: documentId, source_version: '1' });
    await insert(pool, 'fact_evidence', { id: `ev-${id}`, fact_id: id, household_id: a.household, case_id: a.case, document_id: documentId, source_version: '1', quote_enc: crypto.seal('fact_evidence', 'quote_enc', `ev-${id}`, quote) });
    return (await services.memoryFacts.insertFact({ householdId: a.household, holdingId, factKey, scopeKey, tier: 'own_pdf', status: 'extracted_unverified', value: { value, alternatives: [] }, consentGrantId: chatGrant,
      provenance: { sourceDocumentId: documentId, sourcePageId: pageOf[documentId], policyFactId: id } })).fact.id;
  }
  for (const [holdingId, documentId] of [[group, a.document], [retail, retailDocument]]) {
    await printed(holdingId, documentId, 'sum_insured', { amountMinor: 100_000_000 }, 'Sum insured: Rs 10,00,000');
    await printed(holdingId, documentId, 'start_date', { iso: '2019-04-01' }, 'Start date: 01/04/2019');
    await printed(holdingId, documentId, 'copay_percent', { bp: 0 }, 'Co-payment: 0%');
    await printed(holdingId, documentId, 'deductible', { amountMinor: 0 }, 'Deductible: Rs 0');
    // A term from the insurer's public wording, not from the person's own document.
    await services.memoryFacts.insertFact({ householdId: a.household, holdingId, factKey: 'cashless_non_network', tier: 'ida_wording', status: 'extracted_unverified', value: { value: { value: true }, alternatives: [] },
      consentGrantId: chatGrant, provenance: { sourceDocumentId: documentId }, referenceRef: { refId: 'ref-1', cacheKey: 'cache-1', version: '1', quotePage: 3, quote: 'Cashless at non-network hospitals: Yes' } });
    await printed(holdingId, documentId, 'ncb_current', { bp: 1000 }, 'Current no-claim bonus: 10%');
    await printed(holdingId, documentId, 'ncb_on_claim', { value: 'kept' }, 'No-claim bonus after a claim: kept');
  }
  await printed(group, linkedDocument, 'sub_limit', { amountMinor: 3_000_000 }, 'Cataract limit: Rs 30,000', 'cataract');

  const stated = (holdingId, factKey, value) => services.memoryFacts.insertFact({ householdId: a.household, adultId: a.adult, holdingId, factKey, scopeKey: 'claim', tier: 'user_declaration',
    status: 'user_confirmed', value, consentGrantId: profileGrant, captureMethod: 'box_confirm' });
  await stated(null, 'claim_priority', 'money');
  await stated(null, 'claim_cash_comfort', 'inr_10000');
  for (const holdingId of [group, retail]) await stated(holdingId, 'claim_used_this_year', false);
  for (const holdingId of [group, retail]) await services.claimInputs.recordCashlessHere({ householdId: a.household, adultId: a.adult, holdingId, hospital: { name: 'City Care' }, cashless: true });

  const principal = { adultId: a.adult };
  const newThread = async (holdingId = null) => (await services.chatV1.createThread({ principal, body: { household_id: a.household, ...(holdingId ? { holding_id: holdingId } : {}) } })).thread.id;
  async function ask(threadId, message = QUESTION) {
    const out = [];
    const run = await services.chatV1.startTurn({ principal, threadId, body: { message } });
    await run.run((event, data) => out.push([event, data]));
    return out;
  }
  const textOf = out => out.find(([event]) => event === 'answer')?.[1].answer ?? '';
  const premiums = new PremiumRepository(db, { households: services.households });
  const householdApp = new HouseholdAppRepository(db, { households: services.households, columnCrypto: crypto });
  return {
    ...fresh, premiums, householdApp, services, a, profileGrant, chatGrant, group, retail, retailDocument, linkedDocument, members, printed, stated, addDocument, newThread, ask, textOf,
    async askClaim(message) { const threadId = await newThread(); const out = await ask(threadId, message); return { threadId, out, text: textOf(out) }; },
    /** Runs `fn` once, after the answer is written and before it is stored. */
    beforeStore(fn) {
      const store = services.chatRepository.appendExchange.bind(services.chatRepository);
      services.chatRepository.appendExchange = async input => { services.chatRepository.appendExchange = store; await fn(); return store(input); };
    },
    eraseDocument: documentId => services.documents.requestDeletion(documentId, { actorAdultId: a.adult }),
    revoke: grantId => services.consents.revoke({ grantId, revokedByAdultId: a.adult, reason: null }),
    threadExists: async threadId => Boolean(await db.one('SELECT id FROM chat_threads WHERE id = ?', [threadId])),
    storedTurns: async threadId => (await db.one('SELECT count(*)::int AS n FROM chat_turns WHERE thread_id = ?', [threadId])).n,
    traceOf: threadId => db.one('SELECT * FROM retrieval_traces WHERE thread_id = ? ORDER BY created_at DESC LIMIT 1', [threadId]),
    insertGrant: (id, purpose) => insert(pool, 'consent_grants', { id, household_id: a.household, subject_adult_id: a.adult, purpose }),
  };
}
