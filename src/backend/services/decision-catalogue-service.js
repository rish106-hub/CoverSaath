import { createHash, createHmac, randomBytes } from 'node:crypto';
import { resolveColumnCrypto } from '../security/column-crypto.js';
import { openCaseRecord } from '../security/sealed-records.js';
import { CONTRACTUAL_SOURCES, isIsoDate } from '../../features/decision-catalogue/contracts.js';
import { CURATED_OFFICIAL_SOURCES, CURATED_PRODUCT_RECORDS, loadCuratedProducts, answerToCandidates, associateDocuments, buildDecisionCatalogue, typedTwins } from '../../features/decision-catalogue/index.js';

// Builds the Block 3 decision catalogue from one stored policy answer and, since part 2, the
// authenticated reviews recorded against its facts. Read paths are derived on every call: revoking consent or erasing a
// document removes the facts, and the reviews that cite it, from the next response. Model facts stay `extracted_unverified`.
// Authority never comes from a request body: a reviewer's strength is read from catalogue_reviewer_grants.

function coded(code, message, statusCode) { return Object.assign(new Error(message), { code, statusCode }); }
const factKeyOf = factId => createHash('sha256').update(String(factId)).digest('hex');
const notFound = () => coded('POLICY_EVIDENCE_NOT_FOUND', 'The requested policy evidence was not found.', 404);

// A catalogue fact back into an ingestible candidate (review replays the exact server-held fact, never a client copy).
const candidateFromFact = (fact, extra = {}) => ({
  policyId: fact.policyId, policyAssociation: { basis: fact.association?.basis ?? 'unstated' },
  documentId: fact.documentId, sourceVersion: fact.sourceVersion, familyId: fact.familyId, sourceType: fact.sourceType,
  declaredSourceType: fact.declaredSourceType, clauseIds: [...fact.clauseIds], factType: fact.factType, topic: fact.topic,
  registryKey: fact.registryKey, caseId: fact.caseId, completeness: fact.completeness,
  subject: { memberId: fact.subject.memberId, scope: fact.subject.scope }, selection: fact.selection, value: fact.value, unit: fact.unit,
  conditions: [...fact.conditions], exceptions: [...fact.exceptions], overrides: [...fact.overrides], effective: { ...fact.effective },
  ...extra,
});

export function createDecisionCatalogueService({ services, evidence, env = {} } = {}) {
  if (!services?.clauses || !services?.documents || typeof evidence?.readForCatalogue !== 'function') {
    throw new TypeError('services and an evidence service are required.');
  }
  const reviews = services.catalogueReviews ?? null;
  // The independent-reviewer path reads a household's facts without a household role or the subject's source-pack
  // consent. Off until a consent purpose and a staff access model exist.
  const independentEnabled = env.CATALOGUE_INDEPENDENT_REVIEW_ENABLED === 'true';
  // Logical policy ids are keyed so a client cannot recover a policy number by hashing guesses (association.js). The key
  // is derived from the server's document key, as the answer request digest is; without one (development) it is random
  // per process, so policy ids, and the reviews recorded against them, do not survive a restart.
  const configuredKey = env.DOCUMENT_ENCRYPTION_KEY_BASE64 ? Buffer.from(env.DOCUMENT_ENCRYPTION_KEY_BASE64, 'base64') : null;
  if (configuredKey && configuredKey.length < 32) throw coded('DECISION_CATALOGUE_CONFIG_INVALID', 'The document encryption key must decode to at least 32 bytes.', 500);
  const policyIdKey = createHmac('sha256', configuredKey ?? randomBytes(32)).update('decision-catalogue-policy-id-v1').digest();

  // `documentsUntil` (independent reviewers only): the grant covers the documents the case held when it was issued. An answer
  // that reads a document uploaded later is not found until an operator regrants, so a grant never widens by itself.
  async function load({ caseRecord, answerId, documentsUntil = null }) {
    if (typeof answerId !== 'string' || !answerId || answerId.length > 256) throw coded('VALIDATION_ERROR', 'answerId is required.', 400);
    const householdId = caseRecord.household_id;
    const stored = await evidence.readForCatalogue({ caseRecord, answerId });
    // One document at a time (no array callback around a database call): every lookup is awaited before it is judged.
    const documents = new Map();
    for (const id of stored.documentIds) documents.set(id, await services.documents.getDocument(id));
    if (documentsUntil !== null && stored.documentIds.some(id => !(documents.get(id)?.createdAt <= documentsUntil))) throw notFound();
    const clauseRows = await services.clauses.listClauses({ householdId, caseId: caseRecord.id, documentIds: stored.documentIds });
    const documentKinds = new Map(stored.documentIds.map(id => [id, documents.get(id)?.documentKind]));
    // Which policy a document belongs to is a CANDIDATE finding only (printed policy number, see association.js) and is
    // never verified by this path. A document with no single printed number stays on one unresolved policy per answer.
    const unresolvedId = `unresolved-${stored.answerId}`;
    const association = associateDocuments(clauseRows, stored.documentIds, { key: policyIdKey });
    const policyByDocument = new Map(association.documents.filter(d => d.policyId).map(d => [d.documentId, d]));
    const { candidates: base, skipped } = answerToCandidates(stored.answer, { clauseRows, documentKinds, policyId: unresolvedId });
    const placed = base.map(candidate => {
      const found = policyByDocument.get(candidate.documentId);
      return found ? { ...candidate, policyId: found.policyId, policyAssociation: { basis: found.basis } } : candidate;
    });
    const all = [...placed, ...typedTwins(placed, clauseRows)];
    const policyIds = [...new Set([...association.policies.map(policy => policy.policyId), ...(all.some(c => c.policyId === unresolvedId) || !association.policies.length ? [unresolvedId] : [])])];
    return { householdId, stored, clauseRows, policyIds, association, candidates: all, skipped };
  }

  const evidenceRows = rows => rows.map(row => ({ id: row.clauseId, documentId: row.documentId, sourceVersion: row.sourceVersion, page: row.page, digest: row.digest }));
  // Curated products are read once per request: listVerified re-hashes every published archive, so it is not repeated per probe.
  const curatedFor = async (ctx, today) => {
    if (ctx.curated?.today !== today) {
      const verified = services.curatedProducts ? await services.curatedProducts.listVerified({ today }) : [];
      ctx.curated = { today, products: [...loadCuratedProducts(CURATED_PRODUCT_RECORDS, { today }), ...verified] };
    }
    return ctx.curated.products;
  };
  const compose = async (ctx, batches, { asOf, memberId }) => {
    const today = new Date().toISOString().slice(0, 10);
    const curatedProducts = await curatedFor(ctx, today);
    return buildDecisionCatalogue({
      householdId: ctx.householdId, clauseRows: evidenceRows(ctx.clauseRows), batches,
      policies: ctx.policyIds.map(policyId => ({ policyId, kind: 'unresolved', coverBasis: 'unknown' })), asOf, memberId,
      officialSources: CURATED_OFFICIAL_SOURCES, curatedProducts, today,
    });
  };
  const modelBatch = candidates => ({ origin: 'model', reviewStatus: 'not_reviewed', verifiedPolicyIds: [], candidates });

  function checkQuery({ asOf, memberId }) {
    if (asOf !== null && !isIsoDate(asOf)) throw coded('VALIDATION_ERROR', 'asOf must be a YYYY-MM-DD date.', 400);
    if (memberId !== null && (typeof memberId !== 'string' || !memberId.trim() || memberId.length > 128)) throw coded('VALIDATION_ERROR', 'memberId is malformed.', 400);
  }

  // A review counts only while the clauses it cited are still live with the same digests and version.
  const reviewIsCurrent = (review, ctx, modelFactIds) => {
    const byId = new Map(ctx.clauseRows.map(row => [row.clauseId, row]));
    return review.clauseIds.length > 0 && review.clauseIds.every((id, i) => {
      const row = byId.get(id);
      return row && row.documentId === review.documentId && row.sourceVersion === review.sourceVersion && row.digest === review.sourceDigests[i];
    }) && modelFactIds.has(review.factKey);
  };

  // `curatedCache` is an optional caller-owned `{}` shared by several builds of one request, so the published archives are
  // verified once per request rather than once per source. It changes no result: the cache is keyed by the same date.
  async function build({ caseRecord, answerId, asOf = null, memberId = null, documentsUntil = null, curatedCache = null }) {
    checkQuery({ asOf, memberId });
    const ctx = await load({ caseRecord, answerId, documentsUntil });
    if (curatedCache?.value) ctx.curated = curatedCache.value;
    const first = await compose(ctx, [modelBatch(ctx.candidates)], { asOf, memberId });
    if (curatedCache) curatedCache.value = ctx.curated;
    const factByKey = new Map(first.facts.map(fact => [factKeyOf(fact.factId), fact]));
    const all = reviews ? await reviews.list({ householdId: ctx.householdId, caseId: caseRecord.id }) : [];
    const reviewSummary = [];
    const rejectedKeys = new Set();
    const reviewedBatches = [];
    for (const review of all) {
      const current = reviewIsCurrent(review, ctx, new Set(factByKey.keys()));
      const state = !review.reviewerActive ? 'reviewer_revoked' : review.superseded ? 'superseded' : !current ? 'stale' : review.decision;
      reviewSummary.push({ reviewId: review.reviewId, factId: factByKey.get(review.factKey)?.factId ?? null, decision: review.decision, state, authority: review.authority, reasonCode: review.reasonCode, reviewedAt: review.createdAt });
      if (state === 'rejected') rejectedKeys.add(review.factKey);
      if (state !== 'accepted') continue;
      const fact = factByKey.get(review.factKey);
      const attestedType = review.authority === 'independent' && Object.hasOwn(CONTRACTUAL_SOURCES, review.fact?.attestedSourceType) ? review.fact.attestedSourceType : null;
      const independent = review.authority === 'independent';
      reviewedBatches.push({
        origin: 'human_review',
        // A household confirmation is a statement by the data subject: it is `reported` at most, never `proven`.
        reviewStatus: independent ? 'accepted' : 'self_confirmed',
        verifiedPolicyIds: independent && review.fact?.attestsPolicyAssociation === true ? [fact.policyId] : [],
        candidates: [candidateFromFact(fact, { sourceType: attestedType ?? 'user_statement', supersedes: [] })],
      });
    }
    const keptModel = [];
    for (const candidate of ctx.candidates) {
      const probe = rejectedKeys.size ? (await compose(ctx, [modelBatch([candidate])], { asOf, memberId })).facts[0] : null;
      if (!(probe && rejectedKeys.has(factKeyOf(probe.factId)))) keptModel.push(candidate);
    }
    const catalogue = reviewedBatches.length || rejectedKeys.size ? await compose(ctx, [modelBatch(keptModel), ...reviewedBatches], { asOf, memberId }) : first;
    const disputed = reviewSummary.filter(item => item.state === 'disputed');
    const withAssociation = { ...catalogue, documentAssociations: ctx.association.documents };
    const out = reviewSummary.length ? Object.freeze({
      ...withAssociation, reviews: Object.freeze(reviewSummary),
      reviewRequired: catalogue.reviewRequired || disputed.length > 0,
      conflicts: Object.freeze([...catalogue.conflicts, ...disputed.map(item => ({ policyId: factByKey.get(factKeyOf(item.factId))?.policyId ?? null, rule: `review_disputed/${item.factId}`, conflicting: null }))]),
    }) : Object.freeze({ ...withAssociation, reviews: Object.freeze([]) });
    // An answer stored by an earlier pipeline is served as stored; the flag tells the reader it was not re-bucketed.
    return { sourceAnswerId: ctx.stored.answerId, pipelineCurrent: ctx.stored.pipelineCurrent, catalogue: out, skipped: ctx.skipped };
  }

  const activeHousehold = async householdId => (await services.households?.getHousehold(householdId))?.status === 'active';
  // The stated estimate is sealed: the row is opened here, so callers never see the ciphertext.
  // A case erased through the deletion ledger is not readable (S3).
  const caseCrypto = services.columnCrypto ?? resolveColumnCrypto({});
  // Returns the row still sealed: callers open it only after access is decided, so a caller without access never sees
  // a decryption failure in place of not-found.
  const readSealedCase = async caseId => (typeof caseId === 'string' ? await services.access.database.one(`SELECT * FROM service_cases WHERE id = ? AND NOT EXISTS (SELECT 1 FROM retention_records WHERE resource_type = 'case' AND resource_id = service_cases.id AND deletion_state IN ('deleted', 'verified'))`, [caseId]) ?? null : null);

  /** Who may review: a household confirmer who still holds a household role, or (when enabled) an independent reviewer. */
  async function reviewerCase(principal, caseId) {
    const sealedCase = await readSealedCase(caseId);
    const grant = sealedCase && reviews ? await reviews.activeGrant(sealedCase.household_id, principal.adultId, sealedCase.id) : null;
    if (!grant || !(await activeHousehold(sealedCase.household_id))) throw notFound();
    if (grant.kind === 'independent_reviewer') {
      // A web session is bound to one household; an independent reviewer works across households through an opaque session.
      if (!independentEnabled || principal.householdId) throw notFound();
    } else {
      // Awaited inside the try: a rejected household check denies (fail closed), it never escapes as a pass.
      try { await services.access.requireHousehold(principal, sealedCase.household_id, { write: false }); } catch { throw notFound(); }
    }
    // A grant row without granted_at predates the column: '' admits no document (fail closed).
    return { caseRecord: openCaseRecord(caseCrypto, sealedCase), kind: grant.kind, documentsUntil: grant.kind === 'independent_reviewer' ? grant.granted_at ?? '' : null };
  }

  async function record({ principal, caseId, answerId, factId, decision, reasonCode, attestedSourceType = null, attestsPolicyAssociation = false, idempotencyKey, asOf = null, memberId = null }) {
    if (!reviews) throw coded('REVIEWS_UNAVAILABLE', 'Reviews are unavailable.', 503);
    checkQuery({ asOf, memberId });
    const { caseRecord, documentsUntil } = await reviewerCase(principal, caseId);
    if (typeof factId !== 'string' || !factId || factId.length > 128) throw coded('VALIDATION_ERROR', 'factId is required.', 400);
    if (attestedSourceType !== null && (typeof attestedSourceType !== 'string' || !Object.hasOwn(CONTRACTUAL_SOURCES, attestedSourceType))) throw coded('VALIDATION_ERROR', 'attestedSourceType is not a contractual source type.', 400);
    if (typeof attestsPolicyAssociation !== 'boolean') throw coded('VALIDATION_ERROR', 'attestsPolicyAssociation must be a boolean.', 400);
    // The reviewed fact is rebuilt on the server from live clauses after the consent and currency re-check. The caller
    // names a factId and never supplies a value, a clause or a digest.
    const ctx = await load({ caseRecord, answerId, documentsUntil });
    const fact = (await compose(ctx, [modelBatch(ctx.candidates)], { asOf, memberId })).facts.find(item => item.factId === factId);
    if (!fact) throw notFound();
    const stored = await reviews.record({
      householdId: ctx.householdId, caseId: caseRecord.id, reviewerAdultId: principal.adultId, idempotencyKey, decision, reasonCode,
      documentId: fact.documentId, sourceVersion: fact.sourceVersion, clauseIds: fact.clauseIds, sourceDigests: fact.sourceDigests,
      factKey: factKeyOf(fact.factId), fact: { ...candidateFromFact(fact), attestedSourceType, attestsPolicyAssociation },
    });
    return { reviewId: stored.reviewId, replayed: stored.replayed, decision: stored.decision, authority: stored.authority, factId };
  }

  // Only an enabled, active independent grant on an active household opens a case without a household role.
  // Returns { caseRecord, documentsUntil } or null.
  async function independentReviewerCase(principal, caseId) {
    if (!independentEnabled || !reviews || typeof caseId !== 'string' || principal.householdId) return null;
    const sealedCase = await readSealedCase(caseId);
    const grant = sealedCase && (await activeHousehold(sealedCase.household_id)) ? await reviews.activeGrant(sealedCase.household_id, principal.adultId, sealedCase.id) : null;
    if (grant?.kind !== 'independent_reviewer') return null;
    const caseRecord = openCaseRecord(caseCrypto, sealedCase);
    // Every independent read is audited before it is served. If the audit write fails the read fails: no unaudited view.
    await services.audit.append({
      householdId: caseRecord.household_id, caseId: caseRecord.id, actorType: 'human_reviewer', actorId: principal.adultId,
      action: 'catalogue_reviewer.viewed', resourceType: 'service_case', resourceId: caseRecord.id,
    });
    return { caseRecord, documentsUntil: grant.granted_at ?? '' };
  }

  /** The household source-pack field gate for a household confirmer's write, matching the read route. Returns the case. */
  async function confirmerCase(principal, caseId) { return reviewerCase(principal, caseId); }

  return Object.freeze({ build, record, independentReviewerCase, confirmerCase });
}
