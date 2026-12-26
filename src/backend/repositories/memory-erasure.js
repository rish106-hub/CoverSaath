// Erasure of the holdings and memory stores (migrations 048-054, 076 and 083). Needs only the database (no encryption key), so every
// erasure path always has one. Rows are DELETED, never redacted (no key residue). Each function joins the caller's transaction,
// deletes in foreign-key order and resolves counts only. Conflicts go first: they hold ids of facts and must never outlive them.

import { ANALYTICS_PURPOSE } from '../../contracts/analytics-events.js';

const count = result => result.changes;

async function deleteConflictsOfFacts(db, householdId, factIds) {
  if (factIds.length === 0) return 0;
  return count(await db.run(`DELETE FROM memory_conflicts WHERE household_id = ?
    AND (candidate_fact_ids && CAST(? AS text[]) OR resolving_fact_id = ANY(CAST(? AS text[])))`, [householdId, factIds, factIds]));
}

const empty = () => ({ conflicts: 0, facts: 0, declarations: 0, insurerReplies: 0, holdingMembers: 0, payments: 0, dues: 0, holdings: 0, chunks: 0, threads: 0, digests: 0 });

// Policy digests (migration 074). A chat turn that cited a digest line stores `digest:<line id>` in retrieval_traces.chunk_ids, so the
// line ids of a digest (ids only, never sensitive) are read BEFORE the row goes, and the threads that cited them are deleted whole first.
const digestChunkIds = rows => rows.flatMap(row => row.line_ids.map(id => `digest:${id}`));

/** Digest rows matching `where` (one SQL predicate over policy_digests with its params): { id, household_id, line_ids }. */
const digestRows = (db, where, params) => db.many(`SELECT id, household_id, line_ids FROM policy_digests WHERE ${where}`, params);

/** Deletes the digests of holdings (and the threads citing their lines). Joins the caller's transaction; resolves { digests, threads }. */
export async function eraseDigestsForHoldings(db, { householdId, holdingIds }) {
  if (holdingIds.length === 0) return { digests: 0, threads: 0 };
  const rows = await digestRows(db, 'household_id = ? AND holding_id = ANY(CAST(? AS text[]))', [householdId, holdingIds]);
  const threads = await deleteChatDerivedFrom(db, { householdId, chunkIds: digestChunkIds(rows) });
  const digests = count(await db.run('DELETE FROM policy_digests WHERE household_id = ? AND holding_id = ANY(CAST(? AS text[]))', [householdId, holdingIds]));
  return { digests, threads };
}

// Chat threads are derived from the facts, chunks and holdings an answer rested on (migration 054). A thread of an erased holding, or
// any thread whose retrieval trace names an erased holding, fact or chunk, is deleted whole (turns and traces cascade). Called BEFORE
// the facts and chunks are deleted so the traces can still be matched; resolves the number of threads removed.
// A claim answer rests on more than it quotes, so its trace also names its linked documents (`doc:<id>`) and consents (`grant:<id>`) among the chunk ids.
// PROFILE_SOURCE there means the answer read data that every profile consent of the household stands behind, so withdrawing any of them removes it.
export const PROFILE_SOURCE = 'consent:profile_intake';
export async function deleteChatDerivedFrom(db, { householdId = null, holdingIds = [], factIds = [], chunkIds = [] }) {
  if (holdingIds.length === 0 && factIds.length === 0 && chunkIds.length === 0) return 0;
  const scope = householdId ? ' AND household_id = ?' : '';
  const extra = householdId ? [householdId] : [];
  return count(await db.run(`DELETE FROM chat_threads WHERE (holding_id = ANY(CAST(? AS text[])) OR id IN (
      SELECT thread_id FROM retrieval_traces WHERE holding_ids && CAST(? AS text[]) OR fact_ids && CAST(? AS text[]) OR chunk_ids && CAST(? AS text[])))${scope}`,
  [holdingIds, holdingIds, factIds, chunkIds, ...extra]));
}

// A claim answer stored before its sources were recorded carries only `member-table`, with no consent (`grant:`) entry, and traces are append-only, so it
// cannot be completed. Which documents, consents or conditions it used is unknown, so removing any of them removes it. An answer about who is covered carries
// the same marker and goes too: losing that chat is the safe side. An answer stored since names its sources and is matched by them above.
export async function deleteClaimChatsWithoutSources(db, { householdId }) {
  return count(await db.run(`DELETE FROM chat_threads WHERE household_id = ? AND id IN (SELECT thread_id FROM retrieval_traces trace WHERE trace.household_id = ?
      AND 'member-table' = ANY(trace.chunk_ids) AND NOT EXISTS (SELECT 1 FROM unnest(trace.chunk_ids) entry WHERE entry LIKE 'grant:%'))`, [householdId, householdId]));
}

// The refresh marker (migration 079) says "the members were read". Once rows of a holding are erased that is no longer true, so the marker is
// cleared before the delete (while the affected holdings can still be found); the setup view then shows "not read", never "nobody on the policy".
const CLEAR_MARKER = 'UPDATE policy_holdings SET members_refresh_outcome = NULL, members_refreshed_at = NULL WHERE household_id = ?';

/** Everything of one household (household erasure). */
export async function eraseMemoryForHousehold(db, { householdId }) {
  const counts = empty();
  counts.threads = count(await db.run('DELETE FROM chat_threads WHERE household_id = ?', [householdId]));
  counts.digests = count(await db.run('DELETE FROM policy_digests WHERE household_id = ?', [householdId]));
  counts.chunks = count(await db.run('DELETE FROM memory_chunks WHERE household_id = ?', [householdId]));
  counts.dues = count(await db.run('DELETE FROM premium_dues WHERE household_id = ?', [householdId]));
  counts.payments = count(await db.run('DELETE FROM premium_payments WHERE household_id = ?', [householdId]));
  counts.conflicts = count(await db.run('DELETE FROM memory_conflicts WHERE household_id = ?', [householdId]));
  counts.facts = count(await db.run('DELETE FROM household_memory_facts WHERE household_id = ?', [householdId]));
  counts.declarations = count(await db.run('DELETE FROM member_declarations WHERE household_id = ?', [householdId]));
  // Insurer replies (migration 083) go before the holdings they hang on (the foreign key cascade stays only as a backstop).
  counts.insurerReplies = count(await db.run('DELETE FROM insurer_replies WHERE household_id = ?', [householdId]));
  counts.holdingMembers = count(await db.run('DELETE FROM holding_members WHERE household_id = ?', [householdId]));
  await db.run('DELETE FROM holding_documents WHERE household_id = ?', [householdId]);
  counts.holdings = count(await db.run('DELETE FROM policy_holdings WHERE household_id = ?', [householdId]));
  return counts;
}

/**
 * What was read from, or linked to, withdrawn or erased documents: their holdings (with the payments, dues, conflicts and facts that
 * hang on them), and every fact that cites the document. `householdId` null only for a system path that knows the documents.
 */
export async function eraseMemoryForDocuments(db, { householdId = null, documentIds }) {
  const counts = empty();
  if (documentIds.length === 0) return counts;
  // A linked document's facts are collated into the own-PDF rows of the holding it is linked to, and such a row may cite the holding's own document
  // while one of its values was read from the linked one. Those own-PDF rows go with the link (the next collate rebuilds them without it).
  const linkedFacts = await db.many(`SELECT fact.id, fact.household_id FROM household_memory_facts fact
    WHERE fact.source_tier = 'own_pdf' AND fact.holding_id IN (SELECT link.holding_id FROM holding_documents link WHERE link.document_id = ANY(CAST(? AS text[]))${householdId ? ' AND link.household_id = ?' : ''})`,
  [documentIds, ...(householdId ? [householdId] : [])]);
  // Links to the documents (a wording or endorsement linked to another holding); chunks that came from them go below (source_document_id).
  await db.run(`DELETE FROM holding_documents WHERE document_id = ANY(CAST(? AS text[]))${householdId ? ' AND household_id = ?' : ''}`, [documentIds, ...(householdId ? [householdId] : [])]);
  const scope = householdId ? ' AND household_id = ?' : '';
  const extra = householdId ? [householdId] : [];
  const facts = (await db.many(`SELECT id, household_id FROM household_memory_facts WHERE source_document_id = ANY(CAST(? AS text[]))${scope}`, [documentIds, ...extra]));
  const holdings = (await db.many(`SELECT id, household_id FROM policy_holdings WHERE document_id = ANY(CAST(? AS text[]))${scope}`, [documentIds, ...extra]));
  const heldFacts = holdings.length === 0 ? [] : await db.many('SELECT id, household_id FROM household_memory_facts WHERE holding_id = ANY(CAST(? AS text[]))', [holdings.map(row => row.id)]);
  const byHousehold = new Map();
  for (const row of [...facts, ...heldFacts, ...linkedFacts]) {
    if (!byHousehold.has(row.household_id)) byHousehold.set(row.household_id, new Set());
    byHousehold.get(row.household_id).add(row.id);
  }
  for (const [owner, ids] of byHousehold) counts.conflicts += await deleteConflictsOfFacts(db, owner, [...ids]);
  const holdingIdList = holdings.map(row => row.id);
  const chunkRows = await db.many(`SELECT id FROM memory_chunks WHERE (source_document_id = ANY(CAST(? AS text[])) OR holding_id = ANY(CAST(? AS text[])))${scope}`, [documentIds, holdingIdList, ...extra]);
  // A digest is derived from the document (own_document_ids) or belongs to an erased holding: read its line ids, then erase the threads that cited them.
  const digests = await digestRows(db, `(own_document_ids && CAST(? AS text[]) OR holding_id = ANY(CAST(? AS text[])))${scope}`, [documentIds, holdingIdList, ...extra]);
  counts.threads = await deleteChatDerivedFrom(db, { householdId, holdingIds: holdingIdList, factIds: [...byHousehold.values()].flatMap(ids => [...ids]), chunkIds: [...chunkRows.map(row => row.id), ...digestChunkIds(digests), ...documentIds.map(id => `doc:${id}`)] });
  const owners = householdId ? [householdId] : (await db.many('SELECT DISTINCT household_id FROM document_uploads WHERE id = ANY(CAST(? AS text[])) AND household_id IS NOT NULL', [documentIds])).map(row => row.household_id);
  for (const owner of owners) counts.threads += await deleteClaimChatsWithoutSources(db, { householdId: owner });
  counts.digests = count(await db.run(`DELETE FROM policy_digests WHERE (own_document_ids && CAST(? AS text[]) OR holding_id = ANY(CAST(? AS text[])))${scope}`, [documentIds, holdingIdList, ...extra]));
  counts.chunks = count(await db.run(`DELETE FROM memory_chunks WHERE (source_document_id = ANY(CAST(? AS text[])) OR holding_id = ANY(CAST(? AS text[])))${scope}`, [documentIds, holdingIdList, ...extra]));
  // Members read from the document (also when it is only linked to another holding) and every member row of an erased holding. Counted here, not left to the cascade.
  await db.run(`UPDATE policy_holdings SET members_refresh_outcome = NULL, members_refreshed_at = NULL WHERE id IN (SELECT holding_id FROM holding_members WHERE (document_id = ANY(CAST(? AS text[])) OR holding_id = ANY(CAST(? AS text[])))${scope})`, [documentIds, holdingIdList, ...extra]);
  counts.holdingMembers = count(await db.run(`DELETE FROM holding_members WHERE (document_id = ANY(CAST(? AS text[])) OR holding_id = ANY(CAST(? AS text[])))${scope}`, [documentIds, holdingIdList, ...extra]));
  if (holdings.length > 0) {
    const holdingIds = holdings.map(row => row.id);
    counts.conflicts += count(await db.run('DELETE FROM memory_conflicts WHERE holding_id = ANY(CAST(? AS text[]))', [holdingIds]));
    counts.dues = count(await db.run('DELETE FROM premium_dues WHERE holding_id = ANY(CAST(? AS text[]))', [holdingIds]));
    counts.payments = count(await db.run('DELETE FROM premium_payments WHERE holding_id = ANY(CAST(? AS text[]))', [holdingIds]));
    // A pasted insurer reply is tied to its holding: it goes before the holding does (the cascade is the backstop).
    counts.insurerReplies = count(await db.run('DELETE FROM insurer_replies WHERE holding_id = ANY(CAST(? AS text[]))', [holdingIds]));
  }
  counts.facts = count(await db.run(`DELETE FROM household_memory_facts WHERE source_document_id = ANY(CAST(? AS text[]))${scope}`, [documentIds, ...extra]));
  if (linkedFacts.length > 0) counts.facts += count(await db.run('DELETE FROM household_memory_facts WHERE id = ANY(CAST(? AS text[]))', [linkedFacts.map(row => row.id)]));
  if (holdings.length > 0) {
    counts.facts += count(await db.run('DELETE FROM household_memory_facts WHERE holding_id = ANY(CAST(? AS text[]))', [holdings.map(row => row.id)]));
    counts.holdings = count(await db.run(`DELETE FROM policy_holdings WHERE document_id = ANY(CAST(? AS text[]))${scope}`, [documentIds, ...extra]));
  }
  return counts;
}

/** Everything written under one consent grant (revocation). */
export async function eraseMemoryForConsentGrant(db, { householdId, consentGrantId }) {
  const counts = empty();
  // Own-PDF rows of a holding that links a document read under this grant may carry one of its values (see eraseMemoryForDocuments).
  const linkedIds = (await db.many(`SELECT fact.id FROM household_memory_facts fact WHERE fact.household_id = ? AND fact.source_tier = 'own_pdf' AND fact.holding_id IN (
      SELECT link.holding_id FROM holding_documents link JOIN document_uploads document ON document.id = link.document_id
      WHERE link.household_id = ? AND document.consent_grant_id = ?)`, [householdId, householdId, consentGrantId])).map(row => row.id);
  const facts = [...new Set([...(await db.many('SELECT id FROM household_memory_facts WHERE household_id = ? AND consent_grant_id = ?', [householdId, consentGrantId])).map(row => row.id), ...linkedIds])];
  counts.conflicts = await deleteConflictsOfFacts(db, householdId, facts);
  const chunkIds = (await db.many('SELECT id FROM memory_chunks WHERE household_id = ? AND consent_grant_id = ?', [householdId, consentGrantId])).map(row => row.id);
  // A digest built under this grant (the chat grant, or a document_processing grant of an own document) goes with the threads that cited its lines.
  const digests = await digestRows(db, 'household_id = ? AND (model_consent_grant_id = ? OR ? = ANY(own_consent_grant_ids))', [householdId, consentGrantId, consentGrantId]);
  const purpose = (await db.one('SELECT purpose FROM consent_grants WHERE household_id = ? AND id = ?', [householdId, consentGrantId]))?.purpose;
  const profileSource = purpose === 'profile_intake' ? [PROFILE_SOURCE] : [];
  // A chat answer that quoted a declaration, payment or due written under this grant must not outlive it: their trace ids are `decl:`, `pay:`, `due:`.
  const citedRows = async (table, prefix) => (await db.many(`SELECT id FROM ${table} WHERE household_id = ? AND consent_grant_id = ?`, [householdId, consentGrantId])).map(row => `${prefix}${row.id}`);
  const rowChunkIds = [...await citedRows('member_declarations', 'decl:'), ...await citedRows('premium_payments', 'pay:'), ...await citedRows('premium_dues', 'due:')];
  counts.threads = await deleteChatDerivedFrom(db, { householdId, factIds: facts, chunkIds: [...chunkIds, ...digestChunkIds(digests), ...rowChunkIds, `grant:${consentGrantId}`, ...profileSource] });
  // No answer is derived from analytics consent.
  if (purpose !== ANALYTICS_PURPOSE) counts.threads += await deleteClaimChatsWithoutSources(db, { householdId });
  counts.digests = count(await db.run('DELETE FROM policy_digests WHERE household_id = ? AND (model_consent_grant_id = ? OR ? = ANY(own_consent_grant_ids))', [householdId, consentGrantId, consentGrantId]));
  // A thread with a model-worded turn made under this grant (chat_turns.consent_grant_id, migration 058) goes whole (turns, traces cascade).
  counts.threads += count(await db.run('DELETE FROM chat_threads WHERE household_id = ? AND id IN (SELECT thread_id FROM chat_turns WHERE household_id = ? AND consent_grant_id = ?)', [householdId, householdId, consentGrantId]));
  counts.chunks = count(await db.run('DELETE FROM memory_chunks WHERE household_id = ? AND consent_grant_id = ?', [householdId, consentGrantId]));
  counts.dues = count(await db.run('DELETE FROM premium_dues WHERE household_id = ? AND consent_grant_id = ?', [householdId, consentGrantId]));
  counts.payments = count(await db.run('DELETE FROM premium_payments WHERE household_id = ? AND consent_grant_id = ?', [householdId, consentGrantId]));
  // WHY: an owner-set cover kind hints at employment and was written under a profile grant; revoking any grant of the household resets it, so it is asked
  // again (conservative; no grant column on policy_holdings).
  await db.run(`UPDATE policy_holdings SET kind = 'retail_health', kind_source = 'default', claim_primary = NULL, updated_at = ?
    WHERE household_id = ? AND kind_source = 'owner'`, [new Date().toISOString(), householdId]);
  counts.facts = count(await db.run('DELETE FROM household_memory_facts WHERE household_id = ? AND consent_grant_id = ?', [householdId, consentGrantId]));
  if (linkedIds.length > 0) counts.facts += count(await db.run('DELETE FROM household_memory_facts WHERE household_id = ? AND id = ANY(CAST(? AS text[]))', [householdId, linkedIds]));
  counts.declarations = count(await db.run('DELETE FROM member_declarations WHERE household_id = ? AND consent_grant_id = ?', [householdId, consentGrantId]));
  // Only the grant a reply was written under erases it (profile_intake): revoking the chat or document grant leaves the person's own addition.
  counts.insurerReplies = count(await db.run('DELETE FROM insurer_replies WHERE household_id = ? AND consent_grant_id = ?', [householdId, consentGrantId]));
  await db.run(`${CLEAR_MARKER} AND id IN (SELECT holding_id FROM holding_members WHERE household_id = ? AND consent_grant_id = ?)`, [householdId, householdId, consentGrantId]);
  counts.holdingMembers = count(await db.run('DELETE FROM holding_members WHERE household_id = ? AND consent_grant_id = ?', [householdId, consentGrantId]));
  return counts;
}

/** What is about one member (member removal). Facts and declarations cascade from the member row; conflicts are removed first. */
export async function eraseMemoryForMember(db, { householdId, memberId }) {
  const counts = empty();
  const facts = (await db.many('SELECT id FROM household_memory_facts WHERE household_id = ? AND subject_member_id = ?', [householdId, memberId])).map(row => row.id);
  counts.conflicts = await deleteConflictsOfFacts(db, householdId, facts);
  // A chat answer that quoted this member (`member:`) or one of their declarations (`decl:`) must not outlive the member.
  const declarationIds = (await db.many('SELECT id FROM member_declarations WHERE household_id = ? AND member_id = ?', [householdId, memberId])).map(row => `decl:${row.id}`);
  counts.threads = await deleteChatDerivedFrom(db, { householdId, factIds: facts, chunkIds: [`member:${memberId}`, ...declarationIds] });
  counts.threads += await deleteClaimChatsWithoutSources(db, { householdId });
  counts.facts = count(await db.run('DELETE FROM household_memory_facts WHERE household_id = ? AND subject_member_id = ?', [householdId, memberId]));
  counts.declarations = count(await db.run('DELETE FROM member_declarations WHERE household_id = ? AND member_id = ?', [householdId, memberId]));
  // member_ids holds the `member:<id>` members the answer cited (plain ids); a reply about an answer that cited the member goes with the member.
  counts.insurerReplies = count(await db.run('DELETE FROM insurer_replies WHERE household_id = ? AND member_ids && ARRAY[CAST(? AS text)]', [householdId, memberId]));
  // The member row is hard deleted right after this runs (no tombstone), and the member FK is only ON DELETE SET NULL, which would leave
  // the row with its printed name and no link. So these rows are deleted explicitly here, before the member row goes.
  await db.run(`${CLEAR_MARKER} AND id IN (SELECT holding_id FROM holding_members WHERE household_id = ? AND member_id = ?)`, [householdId, householdId, memberId]);
  counts.holdingMembers = count(await db.run('DELETE FROM holding_members WHERE household_id = ? AND member_id = ?', [householdId, memberId]));
  await db.run('UPDATE premium_payments SET payer_member_id = NULL WHERE household_id = ? AND payer_member_id = ?', [householdId, memberId]);
  return counts;
}
