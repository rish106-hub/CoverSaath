import { createHash } from 'node:crypto';
import { readBody } from '../http/request.js';
import { isLoopbackRequest, readBinaryBody } from '../../shared/http/index.js';
import { MAX_DOCUMENT_BYTES } from '../../features/input/index.js';
import { toHandoff } from '../../features/decision-catalogue/index.js';
import { LIMITS as HOUSEHOLD_PREVIEW_LIMITS } from '../../features/household-reasoning/index.js';
import { amrForIssuer, documentDto } from '../../backend/services/index.js';
import { classifyDatabaseError } from '../../backend/database/postgres/errors.js';
import { validatePostgresSchema } from '../../backend/database/postgres/validate-schema.js';
import { createCoverageAnalysisPort } from '../../backend/services/index.js';
import { COVERAGE_ANALYSIS_WORKFLOW } from '../../features/coverage-analysis/index.js';
import { INTAKE_CONNECTORS } from '../../contracts/intake-connectors.js';
import { noticeSetView, noticeView } from '../../contracts/data-purposes.js';
import { ANALYSIS_ERROR_CODES } from '../../contracts/error-codes.js';
import { SYNC_LIMITS } from '../../contracts/sync.js';
import { PROFILE_ANSWER_KEYS, PROFILE_ANSWER_SOURCE, parseProfileAnswers } from '../../contracts/profile-answers.js';
import { createPersistentCoverageAnalysisService } from '../../features/coverage-analysis/index.js';
import { handleDataLifecycleRoute } from './data-lifecycle-routes.js';
import { handleNoticeAcceptanceRoute } from './notice-acceptance-routes.js';
import { handleHoldingsRoute } from './holdings-routes.js';
import { handleHoldingDocumentsRoute } from './holding-documents-routes.js';
import { handleHoldingHospitalsRoute } from './holding-hospitals-routes.js';
import { handlePolicySlotRoute } from './policy-slot-routes.js';
import { handleHoldingFactsRoute } from './holding-facts-routes.js';
import { handleHoldingIntakeRoute } from './holding-intake-routes.js';
import { handleHoldingClaimRoute } from './holding-claim-routes.js';
import { handleHoldingSetupRoute } from './holding-setup-routes.js';
import { handleHoldingMemoryDocumentRoute } from './holding-memory-document-routes.js';
import { handleHouseholdMemoryRoute } from './household-memory-routes.js';
import { handleCoverProfileRoute } from './cover-profile-routes.js';
import { handleHoldingRecordsRoute } from './holding-records-routes.js';
import { handleChatV1Route } from './chat-v1-routes.js';
import { handleHoldingProductRoute } from './holding-product-routes.js';
import { parsePolicyType } from '../../contracts/policy-type.js';
import {
  READ_FIELDS, analysisJobDto, analysisTaskDto, auditSummaryDto, caseSummaryDto,
  createReadResponsePolicy, sourcePackDto,
} from '../policies/read-response-policy.js';

const AGENT_NAMES = Object.freeze({
  profile: 'profile-agent',
  group: 'group-health-agent',
  personal: 'personal-health-agent',
  coverage: 'coverage-orchestrator',
  documentIdentity: 'document-identity-worker',
  continuity: 'continuity-worker',
  enrolment: 'enrolment-worker',
  financialRules: 'financial-rules-worker',
  benefits: 'benefits-worker',
  exclusions: 'exclusions-worker',
  hospitalAccess: 'hospital-access-worker',
  claimsProcess: 'claims-process-worker',
  renewalChange: 'renewal-change-worker',
  serviceResearch: 'service-research-worker',
  decision: 'decision-agent',
  householdAction: 'household-action-worker',
  evidence: 'evidence-reviewer',
  privacy: 'privacy-reviewer',
  safety: 'safety-reviewer',
  questions: 'coordination-question-agent',
  primary: 'primary-agent',
  release: 'release-gate',
});

// One workflow definition serves persisted analysis and fixture execution.
// Model eligibility remains separately constrained by responsibility-matrix.js.
const ANALYSIS_DAG = Object.freeze(COVERAGE_ANALYSIS_WORKFLOW.tasks.map(task => Object.freeze({
  key: task.key,
  agentName: AGENT_NAMES[task.key],
  taskKind: task.kind,
  owner: task.owner,
  modelTask: task.modelTask,
  inputSchema: task.inputSchema,
  outputSchema: task.outputSchema,
  dependsOn: [...task.dependsOn],
})));

function badRequest(message, code = 'INVALID_REQUEST') {
  const error = new Error(message);
  error.code = code;
  error.statusCode = 400;
  throw error;
}

function requiredString(value, field, { max = 200 } = {}) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) badRequest(`${field} is required.`);
  return value.trim();
}

function idempotencyKey(req) {
  const key = req.headers['idempotency-key'];
  if (typeof key !== 'string' || key.length < 8 || key.length > 200) {
    badRequest('A stable Idempotency-Key header between 8 and 200 characters is required.', 'IDEMPOTENCY_KEY_REQUIRED');
  }
  return key;
}

// A grant id derived from the caller's key lets a client that timed out after the commit send the same request again and
// get the same grant back. The household and adult are part of the hash, so two callers can never meet on one id.
function consentIdForKey(householdId, subjectAdultId, key) {
  const hex = createHash('sha256').update(JSON.stringify([householdId, subjectAdultId, key])).digest('hex');
  return `consent-${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

// Stored as text, so both sides compare as text: a numeric resourceId or expiry in the request still matches its stored form.
const text = value => (value == null ? null : String(value));
const scopeKey = scope => JSON.stringify([text(scope.resourceType), text(scope.resourceId), text(scope.action), text(scope.dataCategory), text(scope.recipient)]);

function sameConsentRequest(existing, request) {
  const stored = existing.scopes.map(scope => scopeKey({ resourceType: scope.resource_type, resourceId: scope.resource_id, action: scope.action, dataCategory: scope.data_category, recipient: scope.recipient })).sort();
  const asked = request.scopes.map(scopeKey).sort();
  return existing.household_id === request.householdId
    && existing.subject_adult_id === request.subjectAdultId
    && existing.granted_to_actor === request.grantedToActor
    && existing.purpose === request.purpose
    && existing.notice_version === request.noticeVersion
    && existing.evidence_method === request.evidenceMethod
    && text(existing.expires_at) === text(request.expiresAt)
    && stored.length === asked.length && stored.every((entry, index) => entry === asked[index]);
}

export function errorResponse(raised) {
  // A PostgreSQL driver or connection error becomes a coded, client-safe error first: class 23 is
  // 409, P0001 and class 22 are 400, transient conditions are 503 DATABASE_UNAVAILABLE (S3.2
  // decision 2). The classified error never carries the driver message, detail, table,
  // constraint, column or where. Application errors are not database errors and pass through.
  const error = (raised !== null && typeof raised === 'object' ? classifyDatabaseError(raised) : null) ?? raised ?? {};
  const statusByCode = {
    CONSENT_REQUIRED: 403,
    CONSENT_SCOPE_REQUIRED: 403,
    FIELD_ACCESS_REQUIRED: 403,
    STALE_REVISION: 409,
    INVALID_CASE_TRANSITION: 409,
    IDEMPOTENCY_CONFLICT: 409,
    CASE_NOT_READY_FOR_ANALYSIS: 409,
  };
  // Only application codes carry deliberate, client-safe messages: UPPER_SNAKE with at least one
  // underscore, not a Node/driver ERR_* code, and not an operating-system error (ENOENT,
  // ECONNREFUSED, ...), which carries syscall/errno. Uncoded, runtime, driver and system errors
  // are internal: their text, SQL, paths and values never leave the server.
  const deliberate = typeof error.code === 'string'
    && /^[A-Z][A-Z0-9]*_[A-Z0-9_]{1,78}$/.test(error.code)
    && !error.code.startsWith('ERR_')
    && error.syscall === undefined
    && typeof error.errno !== 'number';
  const code = deliberate ? error.code : 'BACKEND_REQUEST_FAILED';
  const status = error.statusCode || (deliberate && error.status) || statusByCode[code]
    || ANALYSIS_ERROR_CODES[code]?.httpStatus || (/constraint/i.test(error.message) ? 409 : 400);
  const message = deliberate ? error.message : 'The request could not be completed.';
  const body = { error: { code, message } };
  // Documented extra: the prior structuring attempt's stored, pattern-validated failure code (never text).
  if (code === 'STRUCTURING_RESTART_REQUIRED' && typeof error.priorErrorCode === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(error.priorErrorCode)) {
    body.error.priorErrorCode = error.priorErrorCode;
  }
  // Documented extra: why a document cannot be opened. A closed set, never text.
  if (code === 'DOCUMENT_VIEW_UNAVAILABLE' && ['reading_permission_expired', 'reading_permission_withdrawn', 'not_read'].includes(error.reason)) {
    body.error.reason = error.reason;
  }
  return { status, body };
}

async function job(services, runId) {
  const run = await services.workflows.getRun(runId);
  if (!run) return null;
  const tasks = await services.workflows.listTasks(runId);
  return analysisJobDto(run, tasks, ANALYSIS_DAG);
}

async function createAnalysisRun({ req, database, services, caseId, body, config, liveRegistryFactory }) {
  // Fast fail only. The authoritative count runs again inside the run-creation
  // transaction under the household lock (maxActiveRunsPerCase below).
  const activeRuns = (await database.one(`SELECT count(*) AS count FROM workflow_runs
    WHERE case_id = ? AND status IN ('queued', 'running')`, [caseId])).count;
  if (activeRuns >= config.maxRunsPerCase) {
    const error = new Error('Active analysis capacity reached for this case.');
    error.code = 'ANALYSIS_CAPACITY_REACHED';
    error.statusCode = 429;
    throw error;
  }
  const key = idempotencyKey(req);
  const executionMode = body.executionMode ?? 'fixture';
  if (executionMode === 'live' && body.modelPermission !== true) {
    const error = new Error('Live analysis requires explicit modelPermission=true.');
    error.code = 'MODEL_PERMISSION_REQUIRED';
    error.statusCode = 403;
    throw error;
  }
  const analysis = createPersistentCoverageAnalysisService({
    port: createCoverageAnalysisPort({ database, services, maxActiveRunsPerCase: config.maxRunsPerCase }),
    ...(executionMode === 'live' ? { liveRegistry: liveRegistryFactory?.() } : {}),
  });
  const { created, notFound, job: run } = await analysis.createAnalysisRun({
    caseId,
    consentGrantId: requiredString(body.consentGrantId, 'consentGrantId'),
    executionMode,
    modelPermission: body.modelPermission === true,
    idempotencyKey: key,
    fixtureVariant: body.fixtureVariant ?? 'standard',
  });
  if (notFound) return { status: 404, body: { error: { code: 'CASE_NOT_FOUND', message: 'Case not found.' } } };
  const settled = created ? await analysis.runUntilSettled(run.id) : run;
  // Awaited before spreading: spreading a pending Promise would give {}.
  const settledJob = await job(services, settled.id);
  return {
    status: created ? 202 : 200,
    body: {
      ...settledJob,
      dispatchStatus: created ? `${executionMode}_completed` : 'idempotent_existing_run',
      externalProviderCalls: executionMode === 'live' && created,
    },
  };
}

// Document routes answer a missing case and another household's case identically.
async function requireDocumentCase(services, principal, caseId, options) {
  try {
    return await services.access.requireCase(principal, caseId, options);
  } catch (error) {
    if (['CASE_NOT_FOUND', 'HOUSEHOLD_NOT_FOUND'].includes(error.code)) {
      throw Object.assign(new Error('Case not found.'), { code: 'CASE_NOT_FOUND', statusCode: 404 });
    }
    throw error;
  }
}

// DRAFT wording, needs legal review. The answers are the user's own statements, not evidence.
const PROFILE_ANSWERS_NOTICE = 'These are answers you gave us. They are not read from your documents and they are not checked.';

// Profile answers belong to the person the case is about: the adult who opened the case or the adult behind its subject
// member. Anyone else in the household gets the same 404 as a missing case.
async function requireProfileCaseOwner(database, principal, caseRecord) {
  let owner = caseRecord.opened_by_adult_id;
  if (caseRecord.subject_member_id) {
    const member = await database.one('SELECT adult_user_id FROM household_members WHERE id = ? AND household_id = ?',
      [caseRecord.subject_member_id, caseRecord.household_id]);
    if (member?.adult_user_id) owner = member.adult_user_id;
  }
  if (principal.adultId !== owner && principal.adultId !== caseRecord.opened_by_adult_id) {
    throw Object.assign(new Error('Case not found.'), { code: 'CASE_NOT_FOUND', statusCode: 404 });
  }
}

const profileAnswersBody = answers => ({
  label: 'user_stated',
  source: PROFILE_ANSWER_SOURCE,
  notice: PROFILE_ANSWERS_NOTICE,
  fields: PROFILE_ANSWER_KEYS,
  answers: answers.map(answer => ({ fieldKey: answer.fieldKey, value: answer.value, updatedAt: answer.updatedAt })),
});

function documentNotFound() {
  const error = new Error('Document not found.');
  error.code = 'DOCUMENT_NOT_FOUND';
  error.statusCode = 404;
  return error;
}

function ocrJobDto(job) {
  return {
    id: job.id,
    documentId: job.documentUploadId,
    provider: job.provider,
    status: job.status,
    errorCode: job.errorCode,
    requestedAt: job.requestedAt,
    startedAt: job.startedAt,
    completedAt: job.completedAt,
    pageCount: Array.isArray(job.result?.pages) ? job.result.pages.length : null,
    outputContractVersion: job.contractVersion,
  };
}

async function requireOwnedDocument({ services, documentUploads, principal, documentId, write = false }) {
  const record = await documentUploads?.getDocument(documentId);
  if (!record?.caseId) throw documentNotFound();
  try {
    const caseRecord = await services.access.requireCase(principal, record.caseId, { write });
    if (caseRecord.household_id !== record.householdId) throw documentNotFound();
    return record;
  } catch (error) {
    if (['CASE_NOT_FOUND', 'HOUSEHOLD_NOT_FOUND'].includes(error.code)) throw documentNotFound();
    throw error;
  }
}

// Readiness reads the schema through the pool. A database that cannot be reached is not ready;
// the driver error never reaches the response.
async function schemaStatus(database) {
  try {
    return await validatePostgresSchema(database?.pool ?? database);
  } catch {
    return { valid: false };
  }
}

const JWKS_PATH = '/.well-known/jwks.json';

// Every service, repository and policy call below is awaited inside the try, so a rejection
// (a denial or a database error) maps through errorResponse and never lets the request through.
export async function handleV1BackendRoute({ req, url, database, services, integrations, intakeConnectors = {}, config, identity, scannerStatus = null, liveRegistryFactory, documentUploads, getOcrService, getStructuringService, getEvidenceService, getCatalogueService, getHouseholdPreviewService, getReferenceDataPort, getChatService, documentView, onError, metrics }) {
  if (!url.pathname.startsWith('/api/v1/') && url.pathname !== JWKS_PATH) return null;
  try {
    // Public half of the access-token signing keys. The Host guard already ran; nothing here is household data.
    if (req.method === 'GET' && url.pathname === JWKS_PATH) {
      return { status: 200, body: await services.authTokens.jwks() };
    }
    if (req.method === 'GET' && ['/api/v1/health', '/api/v1/live'].includes(url.pathname)) {
      return {
        status: 200,
        body: { status: 'ok', service: 'knowvia-api' },
      };
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/ready') {
      const schema = await schemaStatus(database);
      // Scanner state: 'disabled' (not configured), 'ready' (answers PING) or 'unreachable'. The boolean check appears only when a
      // scanner is configured, and gates readiness only when DOCUMENT_SCAN_REQUIRED=true; otherwise it is informational.
      const scanner = scannerStatus ? await scannerStatus() : 'disabled';
      const scannerRequired = config?.documents?.scanRequired === true;
      const ready = schema.valid === true && services.access.bootstrapConfigured && (!scannerRequired || scanner === 'ready');
      const checks = { database: schema.valid === true, authentication: services.access.bootstrapConfigured };
      if (scanner !== 'disabled') checks.documentScanner = scanner === 'ready';
      const body = { status: ready ? 'ready' : 'not_ready', checks };
      // Schema detail (missing tables, triggers, migration count) is for local operators only.
      if (isLoopbackRequest(req)) Object.assign(body, { database: schema, externalProviderCalls: false, documentScanner: scanner });
      return { status: ready ? 200 : 503, body };
    }
    // Static, itemised privacy notices (DPDP s5). Public by design: it holds no household or personal data, so it needs no
    // session. Reading a notice is not consent; consent stays with the authenticated routes below. FOR LEGAL REVIEW.
    if (req.method === 'GET' && url.pathname === '/api/v1/notices') {
      return { status: 200, body: noticeSetView() };
    }
    const noticeMatch = req.method === 'GET' ? /^\/api\/v1\/notices\/([^/]{1,80})$/.exec(url.pathname) : null;
    if (noticeMatch) {
      const view = noticeView(noticeMatch[1]);
      if (!view) return { status: 404, body: { error: { code: 'NOTICE_NOT_FOUND', message: 'Notice not found.' } } };
      return { status: 200, body: view };
    }
    // Operational metrics: Prometheus text, bootstrap bearer only. The Host/Origin guard and the rate limiter have
    // already run. Never reachable without the credential, so it is not a public status page.
    if (req.method === 'GET' && url.pathname === '/api/v1/metrics') {
      services.access.requireBootstrap(req.headers.authorization);
      if (!metrics) return { status: 404, body: { error: { code: 'ROUTE_NOT_FOUND', message: 'Versioned backend route not found.' } } };
      return { status: 200, contentType: 'text/plain; version=0.0.4; charset=utf-8', text: await metrics.render() };
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/households') {
      services.access.requireBootstrap(req.headers.authorization);
      const body = await readBody(req);
      const adult = await services.households.createAdult({
        displayName: requiredString(body.owner?.displayName, 'owner.displayName'),
        contactEmail: body.owner?.contactEmail ?? null,
        contactPhone: body.owner?.contactPhone ?? null,
        locale: body.owner?.locale ?? 'en-IN',
      });
      const household = await services.households.createHousehold({
        displayName: requiredString(body.displayName, 'displayName'),
        ownerAdultId: adult.id,
      });
      const ownerMember = await services.households.addMember({
        householdId: household.id,
        adultUserId: adult.id,
        displayName: adult.display_name,
      });
      const session = await services.auth.issueSession({ adultUserId: adult.id });
      return { status: 201, body: { household, owner: adult, ownerMember, session } };
    }
    // Beta access that is safe to repeat: the bootstrap credential, then one household per e-mail. A known e-mail gets a
    // fresh session for its existing household, a new one gets a household. Only the BFF holds the credential.
    if (req.method === 'POST' && url.pathname === '/api/v1/access') {
      services.access.requireBootstrap(req.headers.authorization);
      const result = await services.userData.access(await readBody(req));
      return { status: result.returning ? 200 : 201, body: result };
    }
    // FSS signed notice (docs/reference/contracts/fss-handoff-v1.md). No bearer: the HMAC over the raw body is the credential. Off (404)
    // unless FSS_HANDOFF_ENABLED. Every refusal is the same coded 401; a notice for an unknown or erased request is dropped with a 200.
    if (req.method === 'POST' && url.pathname === '/api/v1/fss/notices') {
      if (!services.fssHandoff.enabled()) throw Object.assign(new Error('Not found.'), { code: 'ROUTE_NOT_FOUND', statusCode: 404 });
      const rawBody = (await readBinaryBody(req, { contentType: 'application/json', limitBytes: 4096 })).toString('utf8');
      const result = await services.fssHandoff.receiveNotice({ rawBody, header: req.headers['x-fss-signature'] });
      return { status: 200, body: { result: result.result } };
    }
    // Razorpay webhook. No bearer: the HMAC over the raw body is the credential, checked in the service before any parse.
    // Off (404) unless PAYMENTS_ENABLED is true and a webhook secret is set. The household comes from the order row, never the body.
    if (req.method === 'POST' && url.pathname === '/api/v1/payments/razorpay/webhook') {
      if (!services.paymentWebhook?.enabled()) throw Object.assign(new Error('Not found.'), { code: 'ROUTE_NOT_FOUND', statusCode: 404 });
      const rawBody = await readBinaryBody(req, { contentType: 'application/json', limitBytes: 65536 });
      try {
        const received = await services.paymentWebhook.receive({ rawBody, headers: req.headers });
        metrics?.recordPaymentWebhook?.(received.result);
        if (received.extraCapture) {
          metrics?.recordPaymentWebhook?.('extra_capture');
          metrics?.recordPaymentExtraCapture?.('webhook');
        }
        return { status: 200, body: { result: received.result } };
      } catch (error) {
        // The service names the counter label ('signature_invalid' or 'body_invalid') on the errors it refuses with.
        if (error?.metricResult) metrics?.recordPaymentWebhook?.(error.metricResult);
        throw error;
      }
    }
    // Sign-in identity -> adult -> session. Only a caller holding the identity credential (the website
    // BFF) gets here; the bootstrap token is refused. The key is (issuer, subject) from an allow-listed issuer, never
    // an e-mail address. Nothing from the body is logged.
    if (req.method === 'POST' && url.pathname === '/api/v1/identity-sessions') {
      services.access.requireIdentityService(req.headers.authorization);
      const body = await readBody(req);
      const issuer = typeof body.issuer === 'string' ? body.issuer : '';
      if (!identity?.issuers.includes(issuer)) badRequest('issuer is not accepted.');
      if (typeof body.subject !== 'string' || body.subject.length < 1 || body.subject.length > 255) badRequest('subject is required.');
      const displayName = requiredString(body.displayName, 'displayName', { max: 80 });
      if (body.contactEmail !== undefined && body.contactEmail !== null && (typeof body.contactEmail !== 'string' || body.contactEmail.length > 320)) {
        badRequest('contactEmail is invalid.');
      }
      // ?format=jwt starts a revocable web session and answers with an access and a refresh token. Anything else
      // keeps the opaque bearer session and the response shape callers already rely on.
      const format = url.searchParams.get('format');
      if (format !== null && format !== 'jwt') badRequest('format must be jwt or omitted.');
      if (format === 'jwt') await services.authTokens.requireSigning();
      const result = await services.identities.signIn({
        issuer, subject: body.subject, displayName, contactEmail: body.contactEmail || null,
        web: format === 'jwt', amr: amrForIssuer(issuer),
      });
      if (format !== 'jwt') return { status: result.returning ? 200 : 201, body: result };
      const minted = await services.authTokens.accessTokenFor({ adultId: result.adultId, householdId: result.household.id, sessionId: result.session.sessionId, amr: amrForIssuer(issuer) });
      return { status: result.returning ? 200 : 201, body: {
        accessToken: minted.accessToken, refreshToken: result.session.refreshToken, expiresIn: minted.expiresIn,
        household: result.household, memberId: result.memberId, returning: result.returning,
      } };
    }

    // The refresh token is the credential here (the access token may already have expired). It rotates on every use; a used
    // token coming back revokes the session. Every failure is the same 401.
    if (req.method === 'POST' && url.pathname === '/api/v1/auth/refresh') {
      const body = await readBody(req);
      return { status: 200, body: await services.authTokens.refresh(body.refreshToken) };
    }

    const principal = await services.access.authenticate(req.headers.authorization);
    // Read by the activity-event recorder after the response; carries an id only, never a credential.
    req.appContext = { adultUserId: principal.adultId };

    // Session management for the signed-in adult. Ids and timestamps only; no token, hash or device detail is returned.
    if (url.pathname.startsWith('/api/v1/auth/')) {
      if (req.method === 'POST' && url.pathname === '/api/v1/auth/signout') return { status: 200, body: await services.authTokens.signOut(principal) };
      if (req.method === 'POST' && url.pathname === '/api/v1/auth/signout-all') return { status: 200, body: await services.authTokens.signOutAll(principal) };
      if (req.method === 'GET' && url.pathname === '/api/v1/auth/sessions') return { status: 200, body: await services.authTokens.listSessions(principal) };
      const sessionMatch = url.pathname.match(/^\/api\/v1\/auth\/sessions\/([^/]+)$/);
      if (req.method === 'DELETE' && sessionMatch) return { status: 200, body: await services.authTokens.revokeSession(principal, sessionMatch[1]) };
    }
    const responses = createReadResponsePolicy({ database, consents: services.consents });
    // Erasure and export of a case, member or household (S3). New routes only; ownership is checked in the services.
    const lifecycle = await handleDataLifecycleRoute({ req, url, principal, services, documentUploads, responses });
    if (lifecycle) return lifecycle;
    const noticeAcceptance = await handleNoticeAcceptanceRoute({ req, url, principal, services });
    if (noticeAcceptance) return noticeAcceptance;
    const holdingProduct = await handleHoldingProductRoute({ req, url, principal, services, documentUploads, requireOwnedDocument, idempotencyKey });
    if (holdingProduct) return holdingProduct;
    const holdingsRoute = await handleHoldingsRoute({ req, url, principal, services });
    if (holdingsRoute) return holdingsRoute;
    const holdingHospitals = await handleHoldingHospitalsRoute({ req, url, principal, services }); if (holdingHospitals) return holdingHospitals;
    const policySlot = await handlePolicySlotRoute({ req, url, principal, services, readBody, metrics }); if (policySlot) return policySlot;
    const holdingFacts = await handleHoldingFactsRoute({ req, url, principal, services }); if (holdingFacts) return holdingFacts;
    const holdingIntake = await handleHoldingIntakeRoute({ req, url, principal, services }); if (holdingIntake) return holdingIntake;
    const holdingClaim = await handleHoldingClaimRoute({ req, url, principal, services }); if (holdingClaim) return holdingClaim;
    const holdingSetup = await handleHoldingSetupRoute({ req, url, principal, services, requireOwnedDocument, documentUploads }); if (holdingSetup) return holdingSetup;
    const holdingMemoryDocument = await handleHoldingMemoryDocumentRoute({ req, url, principal, services }); if (holdingMemoryDocument) return holdingMemoryDocument;
    const householdMemory = await handleHouseholdMemoryRoute({ req, url, principal, services }); if (householdMemory) return householdMemory;
    const coverProfile = await handleCoverProfileRoute({ req, url, principal, services }); if (coverProfile) return coverProfile;
    const holdingDocuments = await handleHoldingDocumentsRoute({ req, url, principal, services }); if (holdingDocuments) return holdingDocuments;
    const holdingRecords = await handleHoldingRecordsRoute({ req, url, principal, services }); if (holdingRecords) return holdingRecords;
    const chatV1 = await handleChatV1Route({ req, url, principal, services }); if (chatV1) return chatV1;

    if (req.method === 'GET' && url.pathname === '/api/v1/integrations') {
      return {
        status: 200,
        body: {
          providers: Object.fromEntries(Object.entries(integrations).map(([name, provider]) => [name, provider.health()])),
          hrms: { status: 'on_hold', intake: 'manual_upload_only' },
          intake: INTAKE_CONNECTORS.map(connector => ({
            ...connector,
            health: connector.availability === 'available'
              ? { connector: connector.id, status: 'available_via_document_route', networkAttempted: false }
              : intakeConnectors[connector.id]?.health() ?? { connector: connector.id, status: 'not_built', networkAttempted: false },
          })),
          documentScan: { mode: config.documents?.scanMode ?? 'unknown' },
          note: 'Configuration status only. This endpoint makes no provider request.',
        },
      };
    }
    // Public reference data. Read-only, context only: it never feeds eligibility, money, consent or release.
    // No household id is read or accepted; only the allow-listed products.search params. Disabled, stale or missing data
    // fails closed with REFERENCE_DATA_NOT_CONFIGURED (503).
    if (req.method === 'GET' && url.pathname === '/api/v1/reference/products') {
      const params = {};
      for (const [name, value] of url.searchParams) {
        if (!['q', 'uin', 'insurerId'].includes(name) || Object.hasOwn(params, name)) {
          badRequest('Use one of q, uin or insurerId.', 'REFERENCE_DATA_REQUEST_INVALID');
        }
        params[name] = value;
      }
      const notConfigured = () => Object.assign(new Error('Reference data is not configured.'), { code: 'REFERENCE_DATA_NOT_CONFIGURED', statusCode: 503 });
      let result;
      try {
        result = await (await getReferenceDataPort()).searchProducts(params);
      } catch (error) {
        throw error?.code === 'REFERENCE_DATA_DISABLED' ? notConfigured() : error;
      }
      if (result.stale) throw notConfigured();
      return { status: 200, body: { ...result.data, source: result.source, fetchedAt: result.fetchedAt, referenceContextOnly: true } };
    }
    const listMatch = url.pathname.match(/^\/api\/v1\/households\/([^/]+)\/(cases|consents)$/);
    if (req.method === 'GET' && listMatch) {
      await services.access.requireHousehold(principal, listMatch[1]);
      const rawLimit = url.searchParams.get('limit');
      if (rawLimit !== null && !/^[0-9]{1,3}$/.test(rawLimit)) badRequest('limit must be a whole number from 1 to 100.');
      const limit = rawLimit === null ? 50 : Number(rawLimit);
      if (limit < 1 || limit > 100) badRequest('limit must be a whole number from 1 to 100.');
      if (listMatch[2] === 'cases') {
        const { cases, truncated } = await services.cases.listOpenedBy({ householdId: listMatch[1], adultId: principal.adultId, limit });
        return { status: 200, body: {
          householdId: listMatch[1],
          cases: cases.map(row => ({ id: row.id, triggerType: row.trigger_type, policyType: row.policy_type, status: row.status, emergencyMode: Number(row.emergency_mode) === 1, createdAt: row.created_at, updatedAt: row.updated_at })),
          truncated,
        } };
      }
      const { consents, truncated } = await services.consents.listForSubject({ householdId: listMatch[1], subjectAdultId: principal.adultId, limit });
      return { status: 200, body: { householdId: listMatch[1], consents, truncated } };
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/sessions/current/revoke') {
      // A web session is signed out through the token service (reason and audit event); an opaque one as before.
      if (principal.sessionKind === 'web') await services.authTokens.signOut(principal);
      else await services.auth.revokeSession({ sessionId: principal.sessionId, adultUserId: principal.adultId });
      return { status: 200, body: { status: 'revoked' } };
    }
    // App data (plan B-A): members, policies, overview (the last two read holdings). Ownership is checked inside services.app; writes need owner or member.
    const appMatch = url.pathname.match(/^\/api\/v1\/households\/([^/]+)\/(members|policies|overview)(?:\/([^/]+))?$/);
    if (appMatch) {
      const [, householdId, resource, memberId] = appMatch;
      if (resource === 'members' && !memberId && req.method === 'GET') return { status: 200, body: await services.app.listMembers(principal, householdId) };
      if (resource === 'members' && !memberId && req.method === 'POST') return { status: 201, body: await services.app.addMember(principal, householdId, await readBody(req)) };
      if (resource === 'members' && memberId && req.method === 'PATCH') return { status: 200, body: await services.app.updateMember(principal, householdId, memberId, await readBody(req), req.headers['if-match']) };
      if (resource === 'members' && memberId && req.method === 'DELETE') {
        await services.app.removeMember(principal, householdId, memberId);
        return { status: 200, body: { status: 'removed', memberId } };
      }
      // Overview and policies are built on holdings (owner only, HOLDINGS_ENABLED), not the legacy policies table.
      if (resource === 'policies' && !memberId && req.method === 'GET') return { status: 200, body: await services.holdingOverview.policies(principal, householdId) };
      if (resource === 'overview' && !memberId && req.method === 'GET') return { status: 200, body: await services.holdingOverview.overview(principal, householdId) };
    }
    // User data: permissions, places, preferences, onboarding, tool scenarios. The adult comes from the session; the
    // service proves household membership and the repository proves it again inside the write transaction.
    const userDataMatch = url.pathname.match(/^\/api\/v1\/households\/([^/]+)\/(permissions|places|preferences|onboarding|scenarios)(?:\/([^/]+))?$/);
    if (userDataMatch) {
      const [, householdId, resource, name] = userDataMatch;
      const query = Object.fromEntries(url.searchParams);
      const ifMatch = req.headers['if-match'];
      const userData = services.userData;
      const method = req.method;
      if (resource === 'permissions' && !name && method === 'GET') return { status: 200, body: await userData.listPermissions(principal, householdId) };
      if (resource === 'permissions' && name && method === 'PUT') return { status: 200, body: await userData.setPermission(principal, householdId, name, await readBody(req), ifMatch) };
      if (resource === 'places' && !name && method === 'GET') return { status: 200, body: await userData.listPlaces(principal, householdId) };
      if (resource === 'places' && name && method === 'PUT') return { status: 200, body: await userData.setPlace(principal, householdId, name, query, await readBody(req), ifMatch) };
      if (resource === 'places' && name && method === 'DELETE') return { status: 200, body: await userData.deletePlace(principal, householdId, name, query, ifMatch) };
      if (resource === 'preferences' && !name && method === 'GET') return { status: 200, body: await userData.getPreferences(principal, householdId) };
      if (resource === 'preferences' && !name && method === 'PUT') return { status: 200, body: await userData.setPreferences(principal, householdId, await readBody(req), ifMatch) };
      if (resource === 'onboarding' && !name && method === 'GET') return { status: 200, body: await userData.getOnboarding(principal, householdId) };
      if (resource === 'onboarding' && !name && method === 'PUT') return { status: 200, body: await userData.setOnboarding(principal, householdId, await readBody(req), ifMatch) };
      if (resource === 'scenarios' && !name && method === 'GET') return { status: 200, body: await userData.listScenarios(principal, householdId) };
      if (resource === 'scenarios' && name && method === 'GET') return { status: 200, body: await userData.getScenario(principal, householdId, name) };
      if (resource === 'scenarios' && name && method === 'PUT') return { status: 200, body: await userData.setScenario(principal, householdId, name, await readBody(req), ifMatch) };
    }
    // Sync: change feed by cursor, paged snapshot, batched idempotent push. Ownership is proved inside services.sync.
    const syncMatch = url.pathname.match(/^\/api\/v1\/households\/([^/]+)\/(changes|snapshot|sync\/push)$/);
    if (syncMatch) {
      const [, householdId, resource] = syncMatch;
      const query = Object.fromEntries(url.searchParams);
      if (resource === 'changes' && req.method === 'GET') return { status: 200, body: await services.sync.changes(principal, householdId, query) };
      if (resource === 'snapshot' && req.method === 'GET') return { status: 200, body: await services.sync.snapshot(principal, householdId, query) };
      if (resource === 'sync/push' && req.method === 'POST') return { status: 200, body: await services.sync.push(principal, householdId, await readBody(req, { limitBytes: SYNC_LIMITS.pushBodyBytes })) };
    }
    // Person records: the closed capture registry and its sealed records. Same session, ownership, revision and cap rules.
    if (req.method === 'GET' && url.pathname === '/api/v1/capture-schema') return { status: 200, body: services.personRecords.schema() };
    const recordMatch = url.pathname.match(/^\/api\/v1\/households\/([^/]+)\/records(?:\/([^/]+)\/([^/]+))?$/);
    if (recordMatch) {
      const [, householdId, recordType, slot] = recordMatch;
      const query = Object.fromEntries(url.searchParams);
      const records = services.personRecords;
      if (!recordType && req.method === 'GET') return { status: 200, body: await records.list(principal, householdId, query) };
      if (recordType && req.method === 'GET') return { status: 200, body: await records.get(principal, householdId, recordType, slot, query) };
      if (recordType && req.method === 'PUT') return { status: 200, body: await records.set(principal, householdId, recordType, slot, query, await readBody(req), req.headers['if-match']) };
      if (recordType && req.method === 'DELETE') return { status: 200, body: await records.remove(principal, householdId, recordType, slot, query, req.headers['if-match']) };
    }
    const policyMatch = url.pathname.match(/^\/api\/v1\/policies\/([^/]+)$/);
    if (req.method === 'GET' && policyMatch) return { status: 200, body: await services.app.getPolicy(principal, policyMatch[1]) };
    const householdMatch = url.pathname.match(/^\/api\/v1\/households\/([^/]+)$/);
    if (req.method === 'GET' && householdMatch) {
      return { status: 200, body: await services.access.householdMatrix(principal, householdMatch[1]) };
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/consents') {
      const body = await readBody(req);
      const householdId = requiredString(body.householdId, 'householdId');
      const subjectAdultId = requiredString(body.subjectAdultId, 'subjectAdultId');
      await services.access.requireHousehold(principal, householdId, { write: true });
      if (subjectAdultId !== principal.adultId) {
        const error = new Error('Only the subject adult may grant field and processing access.');
        error.code = 'CONSENT_SUBJECT_REQUIRED';
        error.statusCode = 403;
        throw error;
      }
      // Runs before the idempotent replay path too, so no grant, replay or audit row is written for an unattested adult.
      await services.noticeAcceptances.assertAdultAttested(subjectAdultId);
      const request = {
        householdId,
        subjectAdultId,
        grantedToActor: body.grantedToActor === undefined ? 'knowvia-local' : requiredString(body.grantedToActor, 'grantedToActor'),
        purpose: requiredString(body.purpose, 'purpose'),
        noticeVersion: body.noticeVersion ?? 'v1',
        evidenceMethod: body.evidenceMethod ?? 'typed',
        expiresAt: body.expiresAt ?? null,
        scopes: Array.isArray(body.scopes) ? body.scopes : [],
      };
      // The key is optional here (older clients grant without one). With a key, a repeat of the same request returns
      // the same grant; a different request, or a grant revoked since, is a conflict rather than a silent reuse.
      if (req.headers['idempotency-key'] !== undefined) {
        const grantId = consentIdForKey(householdId, subjectAdultId, idempotencyKey(req));
        const replayGrant = async existing => {
          const refuse = async (reason, code, message) => {
            // Counts only: no scope, document or purpose is written.
            await services.audit.append({ householdId, actorType: 'adult_user', actorId: subjectAdultId, action: 'consent.idempotent_rejected', resourceType: 'consent_grant', resourceId: grantId, payload: { reason } });
            throw Object.assign(new Error(message), { code, statusCode: 409 });
          };
          if (!sameConsentRequest(existing, request)) {
            await refuse('different_request', 'IDEMPOTENCY_CONFLICT', 'That Idempotency-Key was already used for a different consent request.');
          }
          if (existing.revoked_at) {
            await refuse('revoked', 'CONSENT_REVOKED', 'That permission was withdrawn. Use a new Idempotency-Key to grant it again.');
          }
          if (existing.expires_at && Date.parse(existing.expires_at) <= Date.now()) {
            await refuse('expired', 'CONSENT_EXPIRED', 'That permission has expired. Use a new Idempotency-Key to grant it again.');
          }
          await services.audit.append({ householdId, actorType: 'adult_user', actorId: subjectAdultId, action: 'consent.idempotent_replay', resourceType: 'consent_grant', resourceId: grantId, payload: {} });
          return { status: 200, body: { ...existing, idempotentReplay: true } };
        };
        const existing = await services.consents.get(grantId);
        if (existing) return await replayGrant(existing);
        request.id = grantId;
        try {
          return { status: 201, body: await services.consents.grant(request) };
        } catch (error) {
          // Two requests with one key raced and the other committed first (23505 on the derived
          // grant id): answer as a replay of the committed grant, with the same checks.
          if (classifyDatabaseError(error)?.sqlstate !== '23505') throw error;
          const committed = await services.consents.get(grantId);
          if (!committed) throw error;
          return await replayGrant(committed);
        }
      }
      const grant = await services.consents.grant(request);
      return { status: 201, body: grant };
    }
    const revokeMatch = url.pathname.match(/^\/api\/v1\/consents\/([^/]+)\/revoke$/);
    if (req.method === 'POST' && revokeMatch) {
      const body = await readBody(req);
      const existing = await services.consents.get(revokeMatch[1]);
      if (!existing || existing.subject_adult_id !== principal.adultId) {
        return { status: 404, body: { error: { code: 'CONSENT_NOT_FOUND', message: 'Consent grant not found.' } } };
      }
      await services.access.requireHousehold(principal, existing.household_id, { write: true });
      return { status: 200, body: await services.consents.revoke({
        grantId: revokeMatch[1],
        revokedByAdultId: principal.adultId,
        reason: body.reason ?? null,
      }) };
    }
    const permissionMatch = url.pathname.match(/^\/api\/v1\/households\/([^/]+)\/members\/([^/]+)\/fields\/([^/]+)\/access$/);
    if (req.method === 'GET' && permissionMatch) {
      await services.access.requireHousehold(principal, permissionMatch[1]);
      const allowed = (await services.consents.canAccessField({
        householdId: permissionMatch[1],
        subjectAdultId: permissionMatch[2],
        viewerAdultId: principal.adultId,
        fieldKey: decodeURIComponent(permissionMatch[3]),
      })) === true;
      return { status: 200, body: { allowed } };
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/cases') {
      const body = await readBody(req);
      const householdId = requiredString(body.householdId, 'householdId');
      await services.access.requireHousehold(principal, householdId, { write: true });
      const activeCases = (await database.one(`SELECT count(*) AS count FROM service_cases
        WHERE status NOT IN ('closed', 'revoked')`, [])).count;
      if (activeCases >= config.maxCases) {
        const error = new Error('Active case capacity reached.');
        error.code = 'CASE_CAPACITY_REACHED';
        error.statusCode = 429;
        throw error;
      }
      const record = await services.cases.create({
        householdId,
        subjectMemberId: body.subjectMemberId ?? null,
        openedByAdultId: principal.adultId,
        triggerType: requiredString(body.triggerType, 'triggerType'),
        policyType: parsePolicyType(body.policyType),
        statedEstimateMinor: body.statedEstimateMinor ?? null,
        currency: body.currency ?? null,
        // The check above is a fast fail only. This one counts and inserts under a global lock.
        maxActiveCases: config.maxCases,
      });
      return { status: 201, body: record };
    }
    const caseMatch = url.pathname.match(/^\/api\/v1\/cases\/([^/]+)$/);
    if (req.method === 'GET' && caseMatch) {
      const caseRecord = await services.access.requireCase(principal, caseMatch[1]);
      await responses.requireCaseField({ principal, caseRecord, field: READ_FIELDS.caseSummary });
      return { status: 200, body: caseSummaryDto(caseRecord) };
    }
    // Evidence-first questions: a cited conditional answer, never a coverage verdict. The case is
    // looked up with the document-route rule: a missing and a foreign-household case answer the same 404.
    const questionsMatch = url.pathname.match(/^\/api\/v1\/cases\/([^/]+)\/questions(?:\/([^/]+))?$/);
    if (questionsMatch) {
      const caseRecord = await requireDocumentCase(services, principal, questionsMatch[1], { write: req.method === 'POST' });
      await responses.requireCaseField({ principal, caseRecord, field: READ_FIELDS.sourcePack });
      if (req.method === 'POST' && !questionsMatch[2]) {
        const body = await readBody(req);
        const stored = await (await getEvidenceService()).ask({
          caseRecord,
          subjectAdultId: principal.adultId,
          question: requiredString(body.question, 'question', { max: 2000 }),
          consentGrantId: requiredString(body.consentGrantId, 'consentGrantId'),
          idempotencyKey: idempotencyKey(req),
          documentIds: body.documentIds,
        });
        return { status: stored.replayed ? 200 : 201, body: { answerId: stored.answerId, replayed: stored.replayed, answer: stored.answer } };
      }
      if (req.method === 'GET' && questionsMatch[2]) {
        const stored = await (await getEvidenceService()).get({ caseRecord, answerId: questionsMatch[2] });
        return { status: 200, body: { answerId: stored.answerId, current: stored.current, answer: stored.answer } };
      }
    }
    // Read-back of values the deterministic extractor found in the owner's own read documents. Same case
    // lookup and source-pack field gate as questions; no model call, nothing stored. Off unless DOCUMENT_READBACK_ENABLED is exactly "true" (checked by the service, after the case and
    // field gates, so a foreign caller never learns the flag state).
    const readFactsMatch = url.pathname.match(/^\/api\/v1\/cases\/([^/]+)\/read-facts$/);
    if (req.method === 'GET' && readFactsMatch) {
      const caseRecord = await requireDocumentCase(services, principal, readFactsMatch[1]);
      await responses.requireCaseField({ principal, caseRecord, field: READ_FIELDS.sourcePack });
      return { status: 200, body: await (await getEvidenceService()).readFacts({ caseRecord }) };
    }
    // Passages from the owner's own read documents: stored clauses matching a short query, as snippets with
    // their page. Same case lookup, field gate and flag as read-facts (the service then validates q and limit); no model
    // call. The query is never logged here (it travels in the URL, so proxies in front of this process must not log it).
    const passagesMatch = url.pathname.match(/^\/api\/v1\/cases\/([^/]+)\/passages$/);
    if (req.method === 'GET' && passagesMatch) {
      const caseRecord = await requireDocumentCase(services, principal, passagesMatch[1]);
      await responses.requireCaseField({ principal, caseRecord, field: READ_FIELDS.sourcePack });
      return { status: 200, body: await (await getEvidenceService()).searchPassages({ caseRecord, query: url.searchParams.get('q'), limit: url.searchParams.get('limit') }) };
    }
    // Stored user-stated profile answers (run E1a): GET lists, PUT sets or removes (null) answers and is idempotent,
    // DELETE erases them all. Values are sealed before they are stored, never logged, never audited. Not evidence: no state chip.
    const profileMatch = url.pathname.match(/^\/api\/v1\/cases\/([^/]+)\/profile-answers$/);
    if (profileMatch && ['GET', 'PUT', 'DELETE'].includes(req.method)) {
      const caseRecord = await requireDocumentCase(services, principal, profileMatch[1], { write: req.method !== 'GET', tolerateUnreadable: req.method === 'DELETE' });
      await requireProfileCaseOwner(database, principal, caseRecord);
      const scope = { householdId: caseRecord.household_id, caseId: caseRecord.id };
      if (req.method === 'PUT') {
        const body = await readBody(req);
        await services.profileAnswers.upsert({ ...scope, adultUserId: principal.adultId, answers: parseProfileAnswers(body.answers) });
      } else if (req.method === 'DELETE') {
        await services.profileAnswers.eraseForCase({ ...scope, reasonCode: 'user_request', actorType: 'adult_user', actorId: principal.adultId });
      }
      return { status: 200, body: profileAnswersBody(await services.profileAnswers.list(scope)) };
    }
    // Authenticated review of one catalogue fact. Reviewer strength comes from a stored grant, never from
    // the request body. The caller names a fact; the server rebuilds it from live clauses. Idempotent, audited, no model call.
    const reviewMatch = url.pathname.match(/^\/api\/v1\/cases\/([^/]+)\/decision-catalogue\/reviews$/);
    if (req.method === 'POST' && reviewMatch) {
      // A household confirmer needs the same source-pack field access as the read route; an independent reviewer is
      // gated by the (default off) CATALOGUE_INDEPENDENT_REVIEW_ENABLED switch inside the service.
      const catalogue = await getCatalogueService();
      const reviewCase = await catalogue.confirmerCase(principal, reviewMatch[1]);
      if (reviewCase.kind === 'household_confirmer') await responses.requireCaseField({ principal, caseRecord: reviewCase.caseRecord, field: READ_FIELDS.sourcePack });
      const body = await readBody(req);
      const result = await catalogue.record({
        principal, caseId: reviewMatch[1],
        answerId: requiredString(body.answerId, 'answerId'), factId: requiredString(body.factId, 'factId', { max: 128 }),
        decision: requiredString(body.decision, 'decision', { max: 20 }), reasonCode: requiredString(body.reasonCode, 'reasonCode', { max: 40 }),
        attestedSourceType: body.attestedSourceType ?? null, attestsPolicyAssociation: body.attestsPolicyAssociation ?? false,
        idempotencyKey: idempotencyKey(req), asOf: body.asOf ?? null, memberId: body.memberId ?? null,
      });
      return { status: result.replayed ? 200 : 201, body: result };
    }
    // The household owner designates a household adult as a confirmer (self confirmation, never `proven`). Independent
    // reviewers are granted by operator tooling only: there is deliberately no route for them.
    const confirmerMatch = url.pathname.match(/^\/api\/v1\/households\/([^/]+)\/catalogue-reviewers$/);
    if (req.method === 'POST' && confirmerMatch) {
      await services.access.requireHousehold(principal, confirmerMatch[1], { write: true });
      const body = await readBody(req);
      const grant = await services.catalogueReviews.grantHouseholdConfirmer({
        householdId: confirmerMatch[1], adultUserId: requiredString(body.adultUserId, 'adultUserId', { max: 128 }), grantedByAdultId: principal.adultId,
      });
      return { status: 201, body: { grantId: grant.id, kind: grant.kind, status: grant.status } };
    }
    // Curated insurer wording (trusted-source workflow). Read only: the caller is identified by the session and the role comes
    // from a stored, expiring grant re-read on every request. Collection, check, publication and every role change are operator
    // tooling (scripts/curated-source.mjs): check and publish need an Ed25519 signature by the checker's registered
    // key, which no session can supply, so there is deliberately no approval route.
    const curatedMatch = url.pathname.match(/^\/api\/v1\/curated-products\/([^/]+)$/);
    if (req.method === 'GET' && curatedMatch) {
      // Curated-source roles are held by an adult across households; a household-bound web session never exercises them.
      if (principal.householdId) throw Object.assign(new Error('The caller does not hold an active role for this action.'), { code: 'SOURCE_ROLE_NOT_AUTHORISED', statusCode: 403 });
      return { status: 200, body: await services.curatedProducts.get({ adultId: principal.adultId, submissionId: curatedMatch[1] }) };
    }
    // Decision catalogue (Block 3): facts derived on read from one stored answer. No model call and no write.
    // Gated by the source-pack field, same as /questions. Whether that consent purpose is right for coverage facts is pending legal review.
    const catalogueMatch = url.pathname.match(/^\/api\/v1\/cases\/([^/]+)\/decision-catalogue$/);
    if (req.method === 'GET' && catalogueMatch) {
      const catalogue = await getCatalogueService();
      // An independent reviewer holds a grant, not a household role: they read the catalogue of the cases they review.
      const independent = await catalogue.independentReviewerCase(principal, catalogueMatch[1]);
      let caseRecord = independent?.caseRecord ?? null;
      if (!caseRecord) {
        caseRecord = await requireDocumentCase(services, principal, catalogueMatch[1], { write: false });
        await responses.requireCaseField({ principal, caseRecord, field: READ_FIELDS.sourcePack });
      }
      const built = await catalogue.build({
        caseRecord, answerId: url.searchParams.get('answerId'),
        asOf: url.searchParams.get('asOf'), memberId: url.searchParams.get('memberId'), documentsUntil: independent?.documentsUntil ?? null,
      });
      // ?format=handoff returns the flat Block 4 view of the same catalogue (decision-handoff/v1).
      return { status: 200, body: url.searchParams.get('format') === 'handoff' ? toHandoff(built) : built };
    }
    // Household coverage preview (Block 4): read-only computation over authorised Block 3 evidence. POST because the
    // body carries bounded scenario details and several source references. Nothing is stored and no provider is called.
    const previewMatch = url.pathname.match(/^\/api\/v1\/households\/([^/]+)\/coverage-preview$/);
    if (req.method === 'POST' && previewMatch) {
      const body = await readBody(req, { limitBytes: HOUSEHOLD_PREVIEW_LIMITS.requestBytes });
      return {
        status: 200,
        body: await (await getHouseholdPreviewService()).preview({
          principal, householdId: previewMatch[1], body,
          authorizeCase: caseRecord => responses.requireCaseField({ principal, caseRecord, field: READ_FIELDS.sourcePack }),
        }),
      };
    }
    // Chat v0 (P7a): deterministic, cited lookup over the household's own readable documents. No model, nothing stored.
    // The service checks CHAT_ENABLED (503 CHAT_NOT_CONFIGURED), then household ownership, then DOCUMENT_READBACK_ENABLED.
    // The message is never logged, audited or echoed.
    const chatMatch = url.pathname.match(/^\/api\/v1\/households\/([^/]+)\/chat$/);
    if (req.method === 'POST' && chatMatch) {
      const body = await readBody(req, { limitBytes: 4096 });
      return {
        status: 200,
        body: await (await getChatService()).answer({
          principal, householdId: chatMatch[1], body,
          authorizeCase: caseRecord => responses.requireCaseField({ principal, caseRecord, field: READ_FIELDS.sourcePack }),
        }),
      };
    }
    const sourcePackMatch = url.pathname.match(/^\/api\/v1\/cases\/([^/]+)\/source-pack$/);
    if (req.method === 'GET' && sourcePackMatch) {
      const caseRecord = await services.access.requireCase(principal, sourcePackMatch[1]);
      await responses.requireCaseField({ principal, caseRecord, field: READ_FIELDS.sourcePack });
      const sources = await database.many(`SELECT id, document_kind,
          mime_type, byte_size, malware_status, encryption_status, lifecycle_state, uploaded_at
        FROM document_uploads WHERE case_id = ? AND household_id = ? AND lifecycle_state <> 'deleted'
        ORDER BY uploaded_at, id`, [caseRecord.id, caseRecord.household_id]);
      const workflows = await database.many(`SELECT id, workflow_name, workflow_version, execution_mode,
          status, terminal_reason, created_at, finished_at
        FROM workflow_runs WHERE case_id = ? ORDER BY created_at, id`, [caseRecord.id]);
      return { status: 200, body: sourcePackDto(caseRecord.id, sources, workflows) };
    }
    const documentsMatch = url.pathname.match(/^\/api\/v1\/cases\/([^/]+)\/documents$/);
    const deletionInventoryMatch = url.pathname.match(/^\/api\/v1\/cases\/([^/]+)\/documents\/deletion-inventory$/);
    if (req.method === 'GET' && deletionInventoryMatch) {
      // Erasure discovery is household-authorised but not consent-gated. Otherwise an expired or
      // revoked processing grant could remove the only UI path to delete the stored document.
      const caseRecord = await requireDocumentCase(services, principal, deletionInventoryMatch[1], { tolerateUnreadable: true });
      await services.access.requireHousehold(principal, caseRecord.household_id);
      const roles = (await services.households.listActiveRoles(caseRecord.household_id, principal.adultId)).map(item => item.role);
      const documents = (await documentUploads.listForDeletion(caseRecord, {
        actorAdultId: principal.adultId, roles,
      })).documents.map(document => ({
        id: document.id,
        documentKind: document.documentKind,
        byteSize: document.byteSize,
        status: document.status,
        statusLabel: document.statusLabel,
        uploadedAt: document.uploadedAt,
      }));
      return { status: 200, body: { caseId: caseRecord.id, documents } };
    }
    if (req.method === 'POST' && documentsMatch) {
      // Authorise and check configuration before reading a single body byte.
      const caseRecord = await requireDocumentCase(services, principal, documentsMatch[1], { write: true });
      if (!documentUploads?.configured) {
        const error = new Error('Document storage is not configured.');
        error.code = 'DOCUMENT_STORAGE_NOT_CONFIGURED';
        error.statusCode = 503;
        throw error;
      }
      const bytes = await readBinaryBody(req, { contentType: 'application/pdf', limitBytes: MAX_DOCUMENT_BYTES });
      // Paid policy slots: a second (or later) policy schedule needs a verified payment (402 PAYMENT_REQUIRED otherwise).
      if (String(req.headers['x-document-kind'] ?? '').trim() === 'policy_schedule' && services.policySlots) {
        await services.policySlots.assertCanAddSchedule({ householdId: caseRecord.household_id, contentSha256: createHash('sha256').update(bytes).digest('hex') });
      }
      const uploaded = await documentUploads.upload({ principal, caseRecord, headers: req.headers, bytes });
      // Product analytics: the document kind (already validated against the upload list) only. A replay adds nothing.
      if (uploaded?.status === 201) void services.analytics?.track({ householdId: caseRecord.household_id, event: 'cover_uploaded', properties: { kind: String(req.headers['x-document-kind'] ?? '').trim() } });
      return uploaded;
    }
    if (req.method === 'GET' && documentsMatch) {
      const caseRecord = await requireDocumentCase(services, principal, documentsMatch[1]);
      await responses.requireCaseField({ principal, caseRecord, field: READ_FIELDS.sourcePack });
      return { status: 200, body: await documentUploads.listForCase(caseRecord) };
    }
    // Owner-only PDF bytes: ^/api/v1/documents/([^/]+)/pdf$, GET and HEAD. Gates in order: session (above), the
    // document's household (a missing, foreign and non-member document are one 404), the owner role of that household (a non-owner
    // gets the same 404, so there is no existence oracle), the source_pack field (403), then the service: flag (503), lifecycle and
    // current version (404), the exact reading grant (409 with a closed reason). A Range header is ignored on purpose: the answer is
    // always the full file (200, never 206), so a partial copy of a health document can never be cached or stitched together.
    const documentPdfMatch = url.pathname.match(/^\/api\/v1\/documents\/([^/]+)\/pdf$/);
    if ((req.method === 'GET' || req.method === 'HEAD') && documentPdfMatch) {
      const record = await requireOwnedDocument({ services, documentUploads, principal, documentId: documentPdfMatch[1] });
      const roles = await services.households.listActiveRoles(record.householdId, principal.adultId);
      if (!roles.some(item => item.role === 'owner')) throw documentNotFound();
      const caseRecord = await requireDocumentCase(services, principal, record.caseId);
      await responses.requireCaseField({ principal, caseRecord, field: READ_FIELDS.sourcePack });
      // HEAD is answered from the document row: the blob is never read, so a HEAD flood costs no decryption.
      const headOnly = req.method === 'HEAD';
      const { bytes, byteSize } = await documentView.view({ record, principal, headOnly });
      return { status: 200, contentType: 'application/pdf', headOnly, bytes, contentLength: headOnly ? byteSize : bytes.byteLength };
    }
    const documentMatch = url.pathname.match(/^\/api\/v1\/documents\/([^/]+)$/);
    const documentOcrMatch = url.pathname.match(/^\/api\/v1\/documents\/([^/]+)\/ocr-jobs$/);
    if (req.method === 'POST' && documentOcrMatch) {
      const record = await requireOwnedDocument({ services, documentUploads, principal, documentId: documentOcrMatch[1], write: true });
      const body = await readBody(req);
      const job = await (await getOcrService()).start({
        documentId: record.id,
        retryFailed: body.retryFailed === true,
        // Explicit, paid blocks upgrade for a knowvia.ocr.v1 document; refused unless acknowledged.
        mode: body.mode ?? 'standard',
        acknowledgeProviderCharge: body.acknowledgeProviderCharge === true,
        authorization: {
          authorized: true,
          consentGrantId: requiredString(body.consentGrantId, 'consentGrantId'),
          requestedByAdultId: principal.adultId,
          purpose: 'document_processing',
          recipient: 'sarvam',
          // Every uploadable kind is a printed insurer document. Measured on a real policy (2026-10-19):
          // `printed` returned Sarvam's tagged blocks and tables; `mixed` returned one untagged block per page.
          settings: { language: body.language ?? 'en-IN', contentType: body.contentType ?? 'printed' },
        },
      });
      return { status: ['succeeded', 'failed', 'cancelled'].includes(job.status) ? 200 : 202, body: { job: ocrJobDto(job) } };
    }
    const ocrRefreshMatch = url.pathname.match(/^\/api\/v1\/ocr-jobs\/([^/]+)\/refresh$/);
    if (req.method === 'POST' && ocrRefreshMatch) {
      const service = await getOcrService();
      const existing = await service.getJob(ocrRefreshMatch[1]);
      if (!existing) throw Object.assign(new Error('OCR job not found.'), { code: 'OCR_JOB_NOT_FOUND', statusCode: 404 });
      await requireOwnedDocument({ services, documentUploads, principal, documentId: existing.documentUploadId, write: true });
      const body = await readBody(req);
      const job = await service.refresh(existing.id, { authorization: {
        authorized: true,
        consentGrantId: requiredString(body.consentGrantId, 'consentGrantId'),
        requestedByAdultId: principal.adultId,
        purpose: 'document_processing',
        recipient: 'sarvam',
      } });
      return { status: 200, body: { job: ocrJobDto(job) } };
    }
    // Policy structuring: start for an owned, OCR'd document and one analysis run of its case;
    // read the human-reviewable result. Missing and foreign-household documents are indistinguishable.
    const structuringMatch = url.pathname.match(/^\/api\/v1\/documents\/([^/]+)\/structuring-runs$/);
    if (req.method === 'POST' && structuringMatch) {
      const record = await requireOwnedDocument({ services, documentUploads, principal, documentId: structuringMatch[1], write: true });
      const body = await readBody(req);
      const started = await (await getStructuringService()).start({
        document: record,
        workflowRunId: requiredString(body.workflowRunId, 'workflowRunId'),
        consentGrantId: requiredString(body.consentGrantId, 'consentGrantId'),
        subjectAdultId: principal.adultId,
        restart: body.restart ?? false,
      });
      return { status: started.status === 'finished' ? 200 : 202, body: { structuring: started } };
    }
    if (req.method === 'GET' && structuringMatch) {
      const record = await requireOwnedDocument({ services, documentUploads, principal, documentId: structuringMatch[1] });
      // Readings quote the document, so the same field permission as reading the case's sources applies.
      await responses.requireCaseField({ principal, caseRecord: await services.access.requireCase(principal, record.caseId), field: READ_FIELDS.sourcePack });
      const workflowRunId = url.searchParams.get('workflowRunId');
      return { status: 200, body: { structuring: await (await getStructuringService()).result({ document: record, workflowRunId: requiredString(workflowRunId, 'workflowRunId') }) } };
    }
    // Policy profile: the identity of the policy a document describes, and its owner's confirmation. Owner adult only.
    // A missing document, another household's document and a household member who is not the owner all answer the same 404.
    // Off unless POLICY_FACTS_ENABLED is exactly "true". No model call.
    const policyProfileMatch = url.pathname.match(/^\/api\/v1\/documents\/([^/]+)\/policy-profile(\/confirm)?$/);
    if (policyProfileMatch && ((req.method === 'GET' && !policyProfileMatch[2]) || (req.method === 'POST' && policyProfileMatch[2]))) {
      if (!services.policyProfile.enabled()) throw Object.assign(new Error('Policy facts are disabled.'), { code: 'POLICY_FACTS_DISABLED', statusCode: 503 });
      const confirming = req.method === 'POST';
      const profileNotFound = () => Object.assign(new Error('Policy profile was not found.'), { code: 'POLICY_PROFILE_NOT_FOUND', statusCode: 404 });
      let record;
      try {
        record = await requireOwnedDocument({ services, documentUploads, principal, documentId: policyProfileMatch[1], write: confirming });
        const roles = await services.households.listActiveRoles(record.householdId, principal.adultId);
        if (!roles.some(item => item.role === 'owner')) throw profileNotFound();
      } catch (error) {
        if (['DOCUMENT_NOT_FOUND', 'HOUSEHOLD_WRITE_FORBIDDEN', 'HOUSEHOLD_NOT_FOUND', 'CASE_NOT_FOUND'].includes(error?.code)) throw profileNotFound();
        throw error;
      }
      if (!confirming) return { status: 200, body: await services.policyProfile.get({ document: record }) };
      return { status: 200, body: await services.policyProfile.confirm({ document: record, adultUserId: principal.adultId, body: await readBody(req), idempotencyKey: idempotencyKey(req) }) };
    }
    // Policy facts: the datapoints read from a document, each with its evidence locator. Owner adult only; the same 404
    // for a missing document, another household's document and a non-owner. Sealed values are never returned before the owner reports them.
    // Off unless POLICY_FACTS_ENABLED is exactly "true". No model call.
    const policyFactsMatch = url.pathname.match(/^\/api\/v1\/documents\/([^/]+)\/policy-facts$/);
    if (policyFactsMatch && req.method === 'GET') {
      if (!services.policyFacts.enabled()) throw Object.assign(new Error('Policy facts are disabled.'), { code: 'POLICY_FACTS_DISABLED', statusCode: 503 });
      const factsNotFound = () => Object.assign(new Error('Policy facts were not found.'), { code: 'POLICY_FACTS_NOT_FOUND', statusCode: 404 });
      let record;
      try {
        record = await requireOwnedDocument({ services, documentUploads, principal, documentId: policyFactsMatch[1], write: false });
        const roles = await services.households.listActiveRoles(record.householdId, principal.adultId);
        if (!roles.some(item => item.role === 'owner')) throw factsNotFound();
      } catch (error) {
        if (['DOCUMENT_NOT_FOUND', 'HOUSEHOLD_WRITE_FORBIDDEN', 'HOUSEHOLD_NOT_FOUND', 'CASE_NOT_FOUND'].includes(error?.code)) throw factsNotFound();
        throw error;
      }
      return { status: 200, body: await services.policyFacts.get({ document: record }) };
    }
    if (req.method === 'DELETE' && documentMatch) {
      // Missing and foreign-household ids are deliberately indistinguishable. Deletion does not
      // require current processing consent: a person must still be able to erase stored data.
      const record = await documentUploads?.getDocument(documentMatch[1]);
      if (!record?.caseId) throw documentNotFound();
      try {
        await services.access.requireHousehold(principal, record.householdId);
      } catch (error) {
        if (error.code === 'HOUSEHOLD_NOT_FOUND') throw documentNotFound();
        throw error;
      }
      const roles = (await services.households.listActiveRoles(record.householdId, principal.adultId)).map(item => item.role);
      const allowedRole = roles.some(role => ['owner', 'operator', 'backup_operator'].includes(role));
      if (record.uploadedByAdultId !== principal.adultId && !allowedRole) {
        throw Object.assign(new Error('You do not have permission to delete this document.'), {
          code: 'DOCUMENT_DELETE_FORBIDDEN', statusCode: 403,
        });
      }
      const result = await documentUploads.requestDeletion({ documentId: record.id, actorAdultId: principal.adultId });
      if (!result) throw documentNotFound();
      return { status: result.state === 'deleted' ? 200 : 202, body: { document: documentDto(result.document) } };
    }
    if (req.method === 'GET' && documentMatch) {
      // A missing document and another household's document get the same response.
      const record = await documentUploads?.getDocument(documentMatch[1]);
      if (!record?.caseId) throw documentNotFound();
      let caseRecord;
      try {
        caseRecord = await services.access.requireCase(principal, record.caseId);
      } catch (error) {
        if (['CASE_NOT_FOUND', 'HOUSEHOLD_NOT_FOUND'].includes(error.code)) throw documentNotFound();
        throw error;
      }
      if (caseRecord.household_id !== record.householdId) throw documentNotFound();
      await responses.requireCaseField({ principal, caseRecord, field: READ_FIELDS.sourcePack });
      return { status: 200, body: documentDto(record) };
    }
    const transitionMatch = url.pathname.match(/^\/api\/v1\/cases\/([^/]+)\/transitions$/);
    if (req.method === 'POST' && transitionMatch) {
      const body = await readBody(req);
      await services.access.requireCase(principal, transitionMatch[1], { write: true });
      return { status: 200, body: await services.cases.transition(
        transitionMatch[1],
        requiredString(body.toStatus, 'toStatus'),
        {
          expectedRevision: requiredString(body.expectedRevision, 'expectedRevision'),
          actorType: 'adult_user',
          actorId: principal.adultId,
          payload: body.payload ?? {},
        },
      ) };
    }
    const runMatch = url.pathname.match(/^\/api\/v1\/cases\/([^/]+)\/analysis-runs$/);
    if (req.method === 'POST' && runMatch) {
      await services.access.requireCase(principal, runMatch[1], { write: true });
      // Awaited inside the try so asynchronous service errors map through errorResponse.
      return await createAnalysisRun({ req, database, services, caseId: runMatch[1], body: await readBody(req), config, liveRegistryFactory });
    }
    const auditMatch = url.pathname.match(/^\/api\/v1\/cases\/([^/]+)\/audit-events$/);
    if (req.method === 'GET' && auditMatch) {
      const caseRecord = await services.access.requireCase(principal, auditMatch[1]);
      await responses.requireCaseField({ principal, caseRecord, field: READ_FIELDS.auditSummary });
      return { status: 200, body: auditSummaryDto(await services.audit.listForCase(auditMatch[1])) };
    }
    const jobMatch = url.pathname.match(/^\/api\/v1\/jobs\/([^/]+)$/);
    if (req.method === 'GET' && jobMatch) {
      const run = await services.access.requireRun(principal, jobMatch[1]);
      const caseRecord = await services.access.requireCase(principal, run.case_id);
      await responses.requireCaseField({ principal, caseRecord, field: READ_FIELDS.analysisSummary });
      return { status: 200, body: await job(services, jobMatch[1]) };
    }
    const taskMatch = url.pathname.match(/^\/api\/v1\/tasks\/([^/]+)$/);
    if (req.method === 'GET' && taskMatch) {
      const task = await services.access.requireTask(principal, taskMatch[1]);
      const run = await services.access.requireRun(principal, task.workflow_run_id);
      const caseRecord = await services.access.requireCase(principal, run.case_id);
      await responses.requireCaseField({ principal, caseRecord, field: READ_FIELDS.analysisSummary });
      return { status: 200, body: analysisTaskDto(task) };
    }
    return { status: 404, body: { error: { code: 'ROUTE_NOT_FOUND', message: 'Versioned backend route not found.' } } };
  } catch (error) {
    const response = errorResponse(error);
    // Operational visibility only: the caller logs class, code and status, never the message or any value.
    // An uncoded (internal) error is answered as BACKEND_REQUEST_FAILED, often with a 4xx status, so the caller is told it was
    // unexpected rather than left to infer that from the mapped status.
    try { onError?.(error, response.status, { unexpected: response.body.error.code === 'BACKEND_REQUEST_FAILED' }); } catch { /* logging must not change the response */ }
    return response;
  }
}

export { ANALYSIS_DAG };
