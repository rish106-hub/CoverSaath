import { holdingsEnabled } from './holdings-flag.js';
import { createIntakeQuestionsService } from './intake-questions-service.js';
import { createClaimQuestionsService } from './claim-questions-service.js';
import { createClaimInputsService } from './claim-inputs-service.js';
import { createPackMatchedReviewedTerms } from './pack-matched-reviewed-terms.js';
import { createClaimRoutePort } from './claim-route-port.js';
import { JobQueueRepository, ErasureRepository, AppEventRepository, RuntimeLimitsRepository, AuthIdentityRepository, AuthRepository, AuthTokenRepository, AuditRepository, CaseRepository, ConsentRepository, CoverageParameterRepository, DocumentRepository, ClauseRepository, CatalogueReviewRepository, CuratedProductRepository, HouseholdRepository, HouseholdAppRepository, UserDataRepository, SyncRepository, ProfileAnswerRepository, PolicyProfileRepository, PolicyFactsRepository, OcrRepository, PolicyStructuringRepository, WorkflowRepository, PersonRecordRepository, HoldingProductRepository, ReferenceCacheRepository, PolicyHoldingRepository, MemoryFactRepository, DeclarationRepository, PremiumRepository, ProviderCallRepository, MemoryChunkRepository, ChatRepository, FssHandoffRepository, ReviewedTermsRepository } from '../repositories/index.js';
import { createChatModelGateway, createHouseholdDayBudget } from '../../features/ai-analysis/index.js';
import { createModelRouter, createVoyageEmbedClient, createInsuranceDataClient, createRazorpayClient } from '../../integrations/index.js';
import { createHouseholdIdentifierLoader } from './household-identifiers.js';
import { createMemoryService } from './memory-service.js';
import { createMemoryDocumentService } from './memory-document.js';
import { MemoryDocumentRepository } from '../repositories/memory-document-repository.js';
import { NoticeAcceptanceRepository } from '../repositories/notice-acceptance-repository.js';
import { createChatV1Service } from './chat-v1-service.js';
import { createChatTurnRecovery } from './chat-turn-recovery.js';
import { createSourceViewResolver } from './source-view.js';
import { createDigestRetrieval } from './digest-retrieval.js';
import { createInsurerWording } from './insurer-wording-service.js';
import { createProviderConsent } from './provider-consent.js';
import { emergencyInstruction } from '../state/case-state-machine.js';
import { createHouseholdAppService } from './household-app-service.js';
import { createHoldingOverviewService } from './holding-overview-service.js';
import { createUserDataService } from './user-data-service.js';
import { createPersonRecordService } from './person-record-service.js';
import { createPolicyProfileService, policyFactsEnabled } from './policy-profile-service.js';
import { createFssHandoffService } from './fss-handoff-service.js';
import { HoldingPipelineRepository } from '../repositories/holding-pipeline-repository.js';
import { createHoldingsService } from './holdings-service.js';
import { createHoldingMembersService } from './holding-members-service.js';
import { createHoldingSetupService } from './holding-setup-service.js';
import { HoldingMemberRepository } from '../repositories/holding-member-repository.js';
import { createPolicyDigestService } from './policy-digest-service.js';
import { PolicyDigestRepository } from '../repositories/policy-digest-repository.js';
import { ProductTermRepository } from '../repositories/product-term-repository.js';
import { CHECKED_TERM_KEYS, createCheckedTermsLoader } from './checked-terms-loader.js';
import { createCardInputs } from './card-inputs.js';
import { createProductTermsReadService, PRODUCT_READ_LIMITS, productTermsDailyBudgetUsd } from './product-terms-read-service.js';
import { createFssReferenceFacts } from './fss-reference-facts.js';
import { createReferenceDataPort } from './reference-data-port.js';
import { createPolicyFactsService, POLICY_FACTS_JOB_KIND, policyFactsDedupeKey } from './policy-facts-service.js';
import { NORMALISER_VERSION } from '../../features/policy-facts/normalisers.js';
import { createNetworkHospitalService } from './network-hospital-service.js';
import { NetworkHospitalRepository } from '../repositories/network-hospital-repository.js';
import { createHoldingContactLookup, createInsurerContacts } from './insurer-contacts.js';
import { createHouseholdMemoryService } from './household-memory-service.js';
import { createCoverProfileService } from './cover-profile-service.js';
import { createHoldingProductService, DETECT_INSURER_JOB_KIND } from './holding-product-service.js';
import { HOLDING_CREATE_JOB_KIND, HOLDING_JOB_MAX_ATTEMPTS } from '../../contracts/holdings.js';
import { createHash } from 'node:crypto';
import { createAuthTokenService } from './auth-token-service.js';
import { createSyncService } from './sync-service.js';
import { TenantAccessService } from './tenant-access-service.js';
import { createJwtTokens, readJwtIssuer, readJwtPrivateKeys } from '../security/jwt-tokens.js';
import { resolveColumnCrypto } from '../security/column-crypto.js';
import { createAnalyticsService } from './analytics-service.js';
import { AnalyticsErasureRepository } from '../repositories/analytics-erasure-repository.js';
import { createPolicySlotService } from './policy-slot-service.js';
import { createPaymentApplier } from './payment-apply.js';
import { createPaymentWebhookService } from './payment-webhook-service.js';
import { createRestoreLedger } from '../repositories/erasure-restore-ledger.js';
import { PolicySlotRepository } from '../repositories/policy-slot-repository.js';
import { ADULT_ATTESTATION_KIND, ADULT_ATTESTATION_VERSION } from '../../contracts/adult-attestation.js';

// Document kinds that start a holding on upload (a policy wording or schedule).
const HOLDING_DOCUMENT_KINDS = Object.freeze(['policy_wording', 'policy_schedule']);

export function createBackendServices(database, options = {}) {
  const audit = new AuditRepository(database, options);
  // One column-encryption instance for every repository. It fails closed when a production deployment has no key.
  const columnCrypto = resolveColumnCrypto(options);
  // Activity events and shared runtime limits. Event payloads are sealed with the same column crypto.
  const appEvents = new AppEventRepository(database, { clock: options.clock, columnCrypto });
  const providerCalls = new ProviderCallRepository(database, { clock: options.clock });
  const runtimeLimits = new RuntimeLimitsRepository(database);
  // Per-adult service limits (sessions, user data, sync, person records) count in the same table as the request limiter, so two
  // API machines share one limit. RATE_LIMIT_BACKEND=memory keeps them per process (tests, one local process).
  const limitStore = (options.env ?? process.env).RATE_LIMIT_BACKEND === 'memory' ? null : runtimeLimits;
  // Queue of provider-side analytics deletions (B23, migration 089). Independent of ANALYTICS_ENABLED: erasure must still queue when collection is off.
  const analyticsErasure = new AnalyticsErasureRepository(database, { clock: options.clock, salt: (options.env ?? process.env).ANALYTICS_DISTINCT_ID_SALT });
  // Product analytics outbox (migration 057): off unless ANALYTICS_ENABLED is exactly "true" and the household consented.
  const analytics = createAnalyticsService({ database, env: options.env ?? process.env, erasureRepository: analyticsErasure });
  // Postgres job queue for the worker process group (migration 034). Revocation erases its rows through ConsentRepository.
  const jobQueue = new JobQueueRepository(database, { clock: options.clock });
  const shared = { ...options, audit, columnCrypto };
  // One ledger for every deletion path (B17); null when no salt is configured.
  const restoreLedger = createRestoreLedger(database, options.env ?? process.env);
  const households = new HouseholdRepository(database, shared);
  const coverageParameters = new CoverageParameterRepository(database, shared);
  // Consent revocation appends an explicit redaction audit event through the
  // parameter repository, inside the revocation transaction.
  // Policy facts: when a structuring run commits, queue the identifiers-only extraction job in the same transaction.
  // Off unless POLICY_FACTS_ENABLED=true. The repository runs this in a savepoint, so a queue failure never undoes a structuring commit.
  const afterStructuringCommit = async ({ householdId, documentId, sourceVersion, consentGrantId }) => {
    if (!policyFactsEnabled(options.env ?? process.env)) return;
    await jobQueue.enqueue({
      kind: POLICY_FACTS_JOB_KIND, householdId, documentId, consentGrantId, payload: { normaliserVersion: NORMALISER_VERSION },
      dedupeKey: policyFactsDedupeKey({ documentId, sourceVersion }),
    });
  };
  const policyStructuring = new PolicyStructuringRepository(database, { ...shared, coverageParameters, afterCommit: afterStructuringCommit });
  // Revocation and document erasure also erase structuring proposals and runs (counts-only audit).
  // Clauses and answers are derived stores erased by the same paths.
  const clauses = new ClauseRepository(database, shared);
  const catalogueReviews = new CatalogueReviewRepository(database, shared);
  const curatedProducts = new CuratedProductRepository(database, shared);
  const consents = new ConsentRepository(database, { ...shared, coverageParameters, policyStructuring, clauses, appEvents, jobQueue, restoreLedger, analyticsErasure });
  const cases = new CaseRepository(database, shared);
  const workflows = new WorkflowRepository(database, shared);
  const auth = new AuthRepository(database, shared);
  // Web sessions and JWT access tokens. Inert unless KNOWVIA_JWT_ISSUER and a private key are configured;
  // opaque bearer sessions never depend on it. `options.jwt` lets a test inject keys without touching the environment.
  const authTokenRepository = new AuthTokenRepository(database, shared);
  const jwtTokens = createJwtTokens({
    issuer: options.jwt?.issuer ?? readJwtIssuer(options.env ?? {}),
    privateKeys: options.jwt?.privateKeys ?? readJwtPrivateKeys(options.env ?? {}),
    keyStore: { getActive: () => authTokenRepository.getActiveKey(), find: kid => authTokenRepository.findKey(kid) },
    clock: options.clock,
  });
  const authTokens = createAuthTokenService({ repository: authTokenRepository, tokens: jwtTokens, clock: options.clock, limitStore });
  const identities = new AuthIdentityRepository(database, { ...shared, households, auth, authTokens: authTokenRepository });
  // Holdings (complete.md 3.2 step 1): when OCR of a policy document completes, create its holding (status uploaded) and queue insurer
  // detection. One holding per document and one live job per holding; off unless HOLDINGS_ENABLED is exactly "true". `policyHoldings` is built below.
  // Idempotent: one holding per document (unique household + document), one live detect job per holding (dedupe key). Safe to retry or deliver twice.
  const ensureHolding = async ({ householdId, documentId, documentKind, consentGrantId = null }) => {
    if (!holdingsEnabled(options.env ?? process.env) || !HOLDING_DOCUMENT_KINDS.includes(documentKind)) return null;
    // Consent is re-checked before every commit (AGENTS.md invariant 2): a document whose grant is revoked, expired, of another household or not
    // for document processing gets no holding, and no retry. A passed OCR provider grant (can differ from the upload grant in live mode) must be live too.
    // The check runs before policyHoldings.create, not inside its locked transaction: the revoke path erases derived data under the household lock
    // (the lifecycle re-check is the backstop for a revoke racing this call), and an expiry inside that short window is accepted.
    const nowIso = (options.clock?.() ?? new Date()).toISOString();
    const activeGrant = `grant_row.household_id = ? AND grant_row.revoked_at IS NULL AND (grant_row.expires_at IS NULL OR julianday(grant_row.expires_at) > julianday(?))`;
    const grant = await database.one(`SELECT grant_row.id FROM document_uploads upload JOIN consent_grants grant_row ON grant_row.id = upload.consent_grant_id
      WHERE upload.id = ? AND upload.household_id = ? AND grant_row.purpose = 'document_processing' AND ${activeGrant}`, [documentId, householdId, householdId, nowIso]);
    const ocrGrant = !grant || !consentGrantId ? true : await database.one(`SELECT grant_row.id FROM consent_grants grant_row WHERE grant_row.id = ? AND ${activeGrant}`,
      [consentGrantId, householdId, nowIso]);
    if (!grant || !ocrGrant) {
      // Code only: no household, document or grant id.
      try { options.onWarn?.({ event: 'holding_consent_inactive', code: 'HOLDING_CONSENT_INACTIVE' }); } catch { /* logging never stops work */ }
      return null;
    }
    // A document already linked to a policy's holding (its wording) never gets a holding of its own: one policy, one holding.
    // The case tag set at upload time seeds the cover kind (#501). It is a guess the owner can correct, so only group_health and
    // personal_health count as a tag; anything else stays the retail default with kind_source 'default', which the claim engine treats as unknown.
    const tagged = await database.one(`SELECT sc.policy_type FROM document_uploads d LEFT JOIN service_cases sc ON sc.id = d.case_id AND sc.household_id = d.household_id
      WHERE d.id = ? AND d.household_id = ?`, [documentId, householdId]);
    const seed = tagged?.policy_type === 'group_health' ? { kind: 'group_health', kindSource: 'upload_tag' }
      : tagged?.policy_type === 'personal_health' ? { kind: 'retail_health', kindSource: 'upload_tag' }
        : { kind: 'retail_health', kindSource: 'default' };
    const holding = await policyHoldings.create({ householdId, adultId: null, documentId, ...seed, unlessLinked: true });
    if (!holding) return null;
    await jobQueue.enqueue({
      kind: DETECT_INSURER_JOB_KIND, householdId, documentId, consentGrantId, payload: { holdingId: holding.id },
      dedupeKey: createHash('sha256').update(`${DETECT_INSURER_JOB_KIND}\u0000${holding.id}\u0000${documentId}`).digest('hex'), maxAttempts: HOLDING_JOB_MAX_ATTEMPTS,
    });
    return holding;
  };
  // The retry job knows only identifiers: it reads the document kind itself (active document of that household only).
  const ensureHoldingForDocument = async ({ householdId, documentId, consentGrantId = null }) => {
    const document = await database.one(`SELECT document_kind FROM document_uploads WHERE id = ? AND household_id = ? AND lifecycle_state = 'active'`, [documentId, householdId]);
    if (!document) return null;
    return ensureHolding({ householdId, documentId, documentKind: document.document_kind, consentGrantId });
  };
  const afterOcrComplete = async hook => {
    if (!holdingsEnabled(options.env ?? process.env) || !HOLDING_DOCUMENT_KINDS.includes(hook.documentKind)) return;
    const existing = await database.one('SELECT id FROM policy_holdings WHERE household_id = ? AND document_id = ?', [hook.householdId, hook.documentId]);
    if (existing) return;
    await ensureHolding(hook);
  };
  // The step above threw after the OCR pages were stored: queue it for retry (existing job retry and backoff; identifiers only; one live job per document).
  const afterOcrCompleteFailed = async ({ householdId, documentId, documentKind, consentGrantId }) => {
    if (!holdingsEnabled(options.env ?? process.env) || !HOLDING_DOCUMENT_KINDS.includes(documentKind)) return;
    await jobQueue.enqueue({
      kind: HOLDING_CREATE_JOB_KIND, householdId, documentId, consentGrantId, payload: {},
      dedupeKey: createHash('sha256').update(`${HOLDING_CREATE_JOB_KIND}\u0000${documentId}`).digest('hex'), maxAttempts: HOLDING_JOB_MAX_ATTEMPTS,
    });
  };
  const ocr = new OcrRepository(database, { ...shared, afterComplete: afterOcrComplete, afterCompleteFailed: afterOcrCompleteFailed });
  const profileAnswers = new ProfileAnswerRepository(database, shared);
  // Policy profile (migration 043): identity of a policy and its owner confirmation. Off unless POLICY_FACTS_ENABLED=true.
  const policyProfiles = new PolicyProfileRepository(database, shared);
  const policyProfile = createPolicyProfileService({ repository: policyProfiles, ocr, env: options.env ?? process.env, clock: options.clock });
  // Policy facts (migration 044): datapoints read from a document, each with verified evidence. Same switch as the profile.
  const policyFactsRepository = new PolicyFactsRepository(database, shared);
  // A stored extraction of a document linked to a holding queues that holding's collate (holdings.documentFactsStored, set below).
  let holdingsHook = null;
  const policyFacts = createPolicyFactsService({ repository: policyFactsRepository, ocr, env: options.env ?? process.env, clock: options.clock, onStored: args => holdingsHook?.documentFactsStored(args) });
  // Holdings pipeline (complete.md 3.2, migrations 048-050): collate, conflicts, status. Off unless HOLDINGS_ENABLED=true. No model call.
  const holdingPipelineRepository = new HoldingPipelineRepository(database, shared);
  // Memory and chat v1 (migrations 053-054). Off unless MEMORY_ENABLED=true; the model path is off unless CHAT_MODEL_ENABLED=true.
  // The gateway is the existing one (privacy gate, per-household daily budget, provider_calls); `options.modelGateway` lets a test inject a fixture.
  const env = options.env ?? process.env;
  const memoryChunks = new MemoryChunkRepository(database, shared);
  const loadKnownIdentifiers = createHouseholdIdentifierLoader({ database, columnCrypto });
  const modelGateway = options.modelGateway ?? createChatModelGateway({
    env, router: createModelRouter({ env }), providerCalls,
    budgetFor: createHouseholdDayBudget({ ledger: runtimeLimits, maxUsd: Number(env.CHAT_DAILY_BUDGET_USD) > 0 ? Number(env.CHAT_DAILY_BUDGET_USD) : 0.5 }),
    embedClientFor: route => createVoyageEmbedClient({ apiKey: route.apiKey, model: route.model, fetchImpl: options.fetchImpl }),
  });
  const providerConsent = createProviderConsent({ database, clock: options.clock });
  const memory = createMemoryService({ holdingRepository: holdingPipelineRepository, chunks: memoryChunks, clauses, ocr, database, gateway: modelGateway, loadKnownIdentifiers, providerConsent, env });
  // The insurer tier: the FSS reference reader over the cached reference port. Cache only on reads; the fetch_reference job refreshes it.
  // `options.referenceFacts` replaces it (tests); `options.referenceClient` replaces the live client (tests use a local stub, never the network).
  const referenceCacheRepository = new ReferenceCacheRepository(database);
  const fssHandoffs = new FssHandoffRepository(database, { clock: options.clock });
  const referenceFacts = options.referenceFacts ?? createFssReferenceFacts({
    port: createReferenceDataPort({ repository: referenceCacheRepository, client: options.referenceClient ?? createInsuranceDataClient({ env }), env }),
    repository: holdingPipelineRepository, links: fssHandoffs, env,
  });
  // Product terms read (TPR S1, W3): each insurer wording is read once into the closed term catalogue. Off unless PRODUCT_TERMS_READ_ENABLED is exactly "true".
  // Its own gateway and day budget keep it apart from household chat spend; `options.productReadGateway` and `options.productReadPipeline` let a test inject stubs.
  // The pipeline (the pure readers) defaults to PRODUCT_READ_PIPELINE inside the service when `options.productReadPipeline` is undefined.
  const productDay = createHouseholdDayBudget({ ledger: runtimeLimits, maxUsd: productTermsDailyBudgetUsd(env) });
  const productReadGateway = options.productReadGateway ?? createChatModelGateway({
    env, router: createModelRouter({ env }), providerCalls, budgetFor: () => productDay('product_terms_read'), limits: PRODUCT_READ_LIMITS,
  });
  let productPackClient = options.referenceClient ?? null;
  const productTermsRead = createProductTermsReadService({
    env, fssHandoffs, referenceCache: referenceCacheRepository, jobQueue, repository: new ProductTermRepository(database, { clock: options.clock }),
    readPack: async handoffId => {
      productPackClient ??= createInsuranceDataClient({ env });
      return (await productPackClient.read('handoff.pack', { handoffId })).data;
    },
    gateway: productReadGateway, providerConsent, pipeline: options.productReadPipeline, onEvent: options.onWarn,
    budgetLeftUsd: async () => (await productDay('product_terms_read').snapshot()).availableUsd,
  });
  // `holdings` is built just below; the pull job calls it only after the services exist.
  const fssHandoff = createFssHandoffService({
    repository: fssHandoffs, holdingRepository: holdingPipelineRepository, jobQueue, referenceCache: referenceCacheRepository,
    onPulled: async ({ holding }) => {
      await holdings.queueCollateFor({ householdId: holding.householdId, holdingId: holding.id });
      await productTermsRead.queueFor({ holding }).catch(() => options.onWarn?.({ type: 'product_terms_read.queue_failed' }));
    },
    env: options.env ?? process.env, client: options.handoffClient ?? null, reader: options.referenceClient ?? null, clock: options.clock, onEvent: options.onWarn,
  });
  // Policy digest: one sealed digest per holding, built by one model after collate. The service is always built; queueIfStale does nothing unless
  // POLICY_DIGEST_ENABLED is exactly "true" and the chat gateway is on.
  const policyDigestRepository = new PolicyDigestRepository(database, { clock: options.clock, columnCrypto });
  const policyDigest = createPolicyDigestService({
    database, repository: policyDigestRepository, holdingRepository: holdingPipelineRepository, fssHandoffs, referenceCache: referenceCacheRepository,
    jobQueue, clauses, gateway: modelGateway, providerConsent, loadKnownIdentifiers, env, clock: options.clock, onEvent: options.onWarn,
  });
  const holdingMemberRepository = new HoldingMemberRepository(database, { ...shared, households });
  const holdingMembers = createHoldingMembersService({ holdingRepository: holdingPipelineRepository, memberRepository: holdingMemberRepository, ocr, onEvent: options.onWarn, clock: options.clock });
  const insurerWording = createInsurerWording({ fssHandoffs, referenceCache: referenceCacheRepository, holdingRepository: holdingPipelineRepository });
  const holdings = createHoldingsService({ repository: holdingPipelineRepository, jobQueue, fssHandoff, policyFacts, referenceFacts, memory, analytics, policyDigest, holdingMembers, insurerWording, onEvent: options.onWarn, env, clock: options.clock });
  holdingsHook = holdings;
  const chatRepository = new ChatRepository(database, { ...shared, households });
  // Chat reads the digest through this reader (S7); it is used only under CHAT_DIGEST_ENABLED exactly "true".
  const policyDigests = createDigestRetrieval({ repository: policyDigestRepository, fssHandoffs, holdingRepository: holdingPipelineRepository, chatRepository });
  const documents = new DocumentRepository(database, { ...shared, coverageParameters, consents, restoreLedger });
  const sourceView = createSourceViewResolver({ ocr, consents, documents, holdingPipelineRepository, clock: options.clock ? () => options.clock() : undefined });
  // FS1 T4: the owner-reviewed insurer terms (global table) and the holding's FSS link, read by chat only when REVIEWED_TERMS_ENABLED is exactly "true".
  const reviewedTerms = createPackMatchedReviewedTerms({ reviewedTerms: new ReviewedTermsRepository(database, { clock: options.clock }), referenceCache: referenceCacheRepository });
  const checkedTerms = createCheckedTermsLoader({ env, fssHandoffs, referenceCache: referenceCacheRepository, holdingRepository: holdingPipelineRepository, productTerms: new ProductTermRepository(database, { clock: options.clock, reviewedKeyMap: CHECKED_TERM_KEYS }) });
  const chatV1 = createChatV1Service({ sourceView, onEvent: options.onWarn, insurerWording, fssHandoff, reviewedTerms, fssLinks: fssHandoffs, policyDigests, householdMemory: { build: args => householdMemory.build(args) }, insurerContactLookup: { forHolding: args => holdingContactLookup.forHolding(args) }, holdingMemberRepository, getDeclarations: () => declarations, memoryFacts: { listCurrent: args => memoryFacts.listCurrent(args) }, chatRepository, holdingRepository: holdingPipelineRepository, chunks: memoryChunks, clauses, database, memory, providerConsent, gateway: modelGateway, loadKnownIdentifiers, env, clock: options.clock, limitStore, analytics,
    // #501/#503 R19: the claim-route card reads the owner's stored claim answers through this port; built below, after its stores (same late-binding
    // closure as householdMemory). Used only under CHAT_CLAIM_ROUTE_ENABLED exactly "true". Or for a household listed in CHAT_CLAIM_ROUTE_HOUSEHOLDS (#504).
    claimRouteInputs: { load: args => claimRoutePort.load(args) },
    // CARD-D1 (#814): the comparison-card shadow inputs; built below with the memory store. Used only under CHAT_CARD_SHADOW_ENABLED exactly "true".
    cardInputs: { load: args => cardInputs.load(args) },
    // EB-A3 (#839): checked insurer terms for the evidence bundle.
    // Ignored until the chat hook lands.
    checkedTerms });
  const chatTurnRecovery = createChatTurnRecovery({ chatRepository, env });
  // Adult attestation (B21). Recording is always on. Enforcement is off unless the flag is exactly "true", so with the flag unset every
  // consent path behaves as before; the flag flips only after the app shows the attestation card to existing users.
  const noticeAcceptanceRepository = new NoticeAcceptanceRepository(database, { clock: options.clock ? () => options.clock() : undefined });
  const noticeAcceptances = {
    record: args => noticeAcceptanceRepository.record(args),
    get: args => noticeAcceptanceRepository.isAccepted(args),
    async assertAdultAttested(adultId) {
      if ((options.env ?? process.env).ADULT_ATTESTATION_REQUIRED !== 'true') return;
      const { accepted } = await noticeAcceptanceRepository.isAccepted({ adultId, kind: ADULT_ATTESTATION_KIND, version: ADULT_ATTESTATION_VERSION });
      if (accepted) return;
      throw Object.assign(new Error('Confirm that you are 18 or older before granting access.'), { code: 'ADULT_ATTESTATION_REQUIRED', statusCode: 403 });
    },
  };
  const access = new TenantAccessService(database, { auth, authTokens, households, consents, env: options.env ?? {}, columnCrypto });
  const householdApp = new HouseholdAppRepository(database, { ...shared, restoreLedger });
  const app = createHouseholdAppService({ access, appRepository: householdApp, consents, clock: options.clock });
  const userDataRepository = new UserDataRepository(database, { ...shared, households, auth });
  const userData = createUserDataService({ access, repository: userDataRepository, clock: options.clock, limitStore });
  // Change log, snapshot and batched push. Writes go through `userData`; reads through the existing readers.
  const syncRepository = new SyncRepository(database, { clock: options.clock, audit });
  const sync = createSyncService({ database, access, userData, userDataRepository, app, repository: syncRepository, audit, columnCrypto, clock: options.clock, limits: options.syncLimits, limitStore });

  // Erasure of a case, member or household (S3). Reuses the document, run, structuring and clause erasure paths above.
  const erasure = new ErasureRepository(database, { clock: options.clock, audit, consents, documents, profileAnswers, userData: userDataRepository, appEvents, policyStructuring, clauses, restoreLedger, analyticsErasure });

  const personRecordRepository = new PersonRecordRepository(database, { ...shared, households });
  // Holdings and memory (migrations 048-052). Behaviour behind them is off unless HOLDINGS_ENABLED is exactly "true".
  const policyHoldings = new PolicyHoldingRepository(database, { ...shared, households });
  const memoryFacts = new MemoryFactRepository(database, { ...shared, households });
  const cardInputs = createCardInputs({ holdingRepository: holdingPipelineRepository, memoryFacts, holdingMemberRepository, fssHandoffs, referenceCache: referenceCacheRepository, productTerms: new ProductTermRepository(database, { clock: options.clock }) });
  // Intake questions (question planner, catalogue v1): answers are user_declaration memory facts; no new store.
  const intakeQuestions = createIntakeQuestionsService({ database, memoryFacts, clock: options.clock });
  // Claim questions (#501 T2): household memory facts under scope 'claim' plus the cover kind and primary flag of a holding.
  const claimQuestions = createClaimQuestionsService({ database, memoryFacts, policyHoldings, clock: options.clock });
  const declarations = new DeclarationRepository(database, { ...shared, households });
  const premiums = new PremiumRepository(database, { ...shared, households });
  const personRecords = createPersonRecordService({ access, repository: personRecordRepository, clock: options.clock, limitStore });

  // Holdings (migration 048): product detection, owner confirmation and the reference import. Off unless HOLDINGS_ENABLED=true.
  const holdingProductRepository = new HoldingProductRepository(database, shared);
  const holdingProducts = createHoldingProductService({
    repository: holdingProductRepository, policyHoldings, policyProfiles, referenceCache: new ReferenceCacheRepository(database), jobQueue, ocr, pipeline: holdings, env: options.env ?? process.env, clock: options.clock, client: options.referenceClient ?? null, onEvent: options.onWarn,
    slots: () => policySlots,
  });

  // The owner's memory document: rendered on demand, nothing stored (services/memory-document.js).
  const memoryDocument = createMemoryDocumentService({ holdingRepository: holdingPipelineRepository, holdings, repository: new MemoryDocumentRepository(database, shared), declarations, memoryFacts, premiums, households, gateway: modelGateway, providerConsent, loadKnownIdentifiers, onEvent: options.onWarn, env: options.env ?? process.env, clock: options.clock });

  // Overview and policies of a household, on holdings (not the legacy policies): owner only, off unless HOLDINGS_ENABLED=true.
  const holdingOverview = createHoldingOverviewService({ access, app, policyHoldings, holdings, premiums, env });

  // The setup steps of a holding (plan T2.2): the step machine's answers written through the member, declaration and holding repositories.
  const holdingSetup = createHoldingSetupService({
    database, policyHoldings, memberRepository: holdingMemberRepository, declarations, memoryFacts, households, app, consents, readPolicyFacts: args => holdings.facts(args), columnCrypto, env: options.env ?? process.env, clock: options.clock, onEvent: options.onWarn,
  });

  const networkHospitals = createNetworkHospitalService({ repository: new NetworkHospitalRepository(database), holdingRepository: holdingProductRepository, policyHoldings, referenceCache: new ReferenceCacheRepository(database), analytics, env: options.env ?? process.env, client: options.referenceClient ?? null });

  // The owner's cover profile (RM2.5): read only, composed from holdings and setup (services/cover-profile-service.js).
  const coverProfile = createCoverProfileService({ households, policyHoldings, holdings, holdingSetup, env: options.env ?? process.env });

  // The household cover memory: one file across all holdings, rendered on demand, nothing stored (services/household-memory-service.js).
  const hospitalRepository = new NetworkHospitalRepository(database);
  // Claim-route engine inputs (#501 T3): an in-process read API, no route. It reads facts the way chat does and writes only the owner's cashless answer.
  const claimInputs = createClaimInputsService({
    database, households, holdingRepository: holdingPipelineRepository, memoryFacts, holdingMemberRepository, declarations, hospitalRepository,
    insurerOf: holding => networkHospitals.insurerOf(holding), reviewedTerms, fssLinks: fssHandoffs, env: options.env ?? process.env, clock: options.clock,
  });
  const claimRoutePort = createClaimRoutePort({ claimInputs, holdingMemberRepository, getDeclarations: () => declarations, clock: options.clock });
  const insurerContacts = createInsurerContacts({ referenceCache: referenceCacheRepository, client: options.referenceClient ?? null, env: options.env ?? process.env });
  // Chat's Depends contact card (dep-contact) reads one holding's insurer contacts through this; chatV1 above holds it in a closure, used only under
  // CHAT_DEPENDS_CONTACT_ENABLED exactly "true".
  const holdingContactLookup = createHoldingContactLookup({ holdingRepository: holdingPipelineRepository, insurerOf: holding => networkHospitals.insurerOf(holding), insurerContacts });
  const householdMemory = createHouseholdMemoryService({
    database, holdingRepository: holdingPipelineRepository, holdings, repository: new MemoryDocumentRepository(database, shared), declarations, memoryFacts, premiums, households,
    policyDigests, insurerContacts, networkHospitals, hospitalRepository, personRecordRepository, userDataRepository, env: options.env ?? process.env, clock: options.clock,
  });

  // Payments: one Razorpay client and one apply path shared by checkout verify and the signed webhook. The service ignores
  // `applier` until P6 routes verify through it. Service events go out as fixed-shape { event, code, ...ids } lines through onWarn.
  const razorpay = options.razorpayClient ?? createRazorpayClient({ env: options.env ?? process.env });
  const policySlotRepository = new PolicySlotRepository(database, { clock: options.clock });
  const paymentApplier = createPaymentApplier({ database, repository: policySlotRepository, clock: options.clock });
  const paymentWarn = (code, fields = {}) => options.onWarn?.({ event: `payment_${code.replace(/^PAYMENT_/, '').toLowerCase()}`, code, ...fields });
  const policySlots = createPolicySlotService({ repository: policySlotRepository, access, env: options.env ?? process.env, client: razorpay, applier: paymentApplier, database, onWarn: paymentWarn });
  const paymentWebhook = createPaymentWebhookService({
    applier: paymentApplier, repository: policySlotRepository, database, client: razorpay, env: options.env ?? process.env, clock: options.clock,
    onWarn: paymentWarn,
  });

  return {
    ensureHolding, ensureHoldingForDocument, analytics, networkHospitals, insurerContacts, householdMemory, coverProfile, policySlots, paymentApplier, paymentWebhook, holdingProducts, holdingProductRepository, policyHoldings, fssHandoffs, fssHandoff, memoryFacts, intakeQuestions, claimQuestions, claimInputs, declarations, premiums, holdingsEnabled: () => holdingsEnabled(options.env ?? process.env),
    noticeAcceptances, personRecords, personRecordRepository, erasure, jobQueue, sync, syncRepository, access, app, householdApp, userData, userDataRepository, audit, appEvents, providerCalls, runtimeLimits, auth, authTokens, authTokenRepository, columnCrypto, identities, profileAnswers, policyProfiles, policyProfile, policyFactsRepository, policyFacts, households, consents, cases, workflows, ocr, coverageParameters, policyStructuring, clauses, catalogueReviews, curatedProducts, documents,
    holdings, holdingMembers, holdingSetup, policyDigest, productTermsRead, holdingPipelineRepository, holdingOverview, referenceCache: referenceCacheRepository, memoryDocument, memory, memoryChunks, chatRepository, chatV1, chatTurnRecovery, modelGateway,
    emergencyInstruction,
    // Async: callers await it, so a denial (a rejection) stops the request.
    async requireDocumentProcessingConsent({ consentGrantId, subjectAdultId, documentId = null }) {
      return await consents.requireActive(consentGrantId, {
        subjectAdultId,
        purpose: 'document_processing',
        resourceType: 'document',
        resourceId: documentId,
        action: 'collect',
        dataCategory: 'insurance_document',
      });
    },
  };
}
