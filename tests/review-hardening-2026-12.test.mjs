// Regression tests for the December 2026 review hardening: access is decided before any sealed value is opened, only
// application error codes send their message to a client, and notice slugs are templated out of activity routes.
// Stubbed repositories only, so these run without a database.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { errorResponse } from '../src/server/routes/v1-backend-routes.js';
import { createDecisionCatalogueService } from '../src/backend/services/decision-catalogue-service.js';
import { TenantAccessService } from '../src/backend/services/tenant-access-service.js';
import { routeTemplate } from '../src/server/http/event-context.js';

const GENERIC = 'The request could not be completed.';
const unreadable = () => { throw Object.assign(new Error('A stored value could not be decrypted.'), { code: 'COLUMN_DECRYPTION_FAILED', statusCode: 500 }); };
const unreadableCrypto = { open: unreadable, openRow: unreadable };

const OWNER = { adultId: 'adult-owner', householdId: 'household-a' };
const OUTSIDER = { adultId: 'adult-outsider', householdId: 'household-b' };
// No household binding, so the refusal has to come from the membership check.
const UNBOUND_OUTSIDER = { adultId: 'adult-outsider' };
const VIEWER = { adultId: 'adult-viewer' };

const households = {
  requireAccess: async (householdId, adultId, { write = false } = {}) => {
    if (adultId !== OWNER.adultId && (write || adultId !== VIEWER.adultId)) throw Object.assign(new Error('Household not found.'), { code: 'HOUSEHOLD_NOT_FOUND', statusCode: 404 });
    return { household: { id: householdId } };
  },
};
const ROW = { id: 'record-1', household_id: 'household-a', stated_estimate_ciphertext: 'enc1.unreadable', input_json: 'enc1.unreadable' };

const tenantAccess = row => new TenantAccessService({ one: async () => row }, { households, columnCrypto: unreadableCrypto });

for (const [method, notFoundCode] of [['requireCase', 'CASE_NOT_FOUND'], ['requireRun', 'JOB_NOT_FOUND'], ['requireTask', 'TASK_NOT_FOUND']]) {
  test(`${method}: a caller without access gets the same answer as for a missing record`, async () => {
    const missing = await tenantAccess(null)[method](OUTSIDER, 'record-1').catch(error => error);
    assert.equal(missing.code, notFoundCode);
    for (const principal of [OUTSIDER, UNBOUND_OUTSIDER]) {
      const foreign = await tenantAccess(ROW)[method](principal, 'record-1').catch(error => error);
      assert.deepEqual([foreign.code, foreign.message, foreign.statusCode], [missing.code, missing.message, missing.statusCode]);
    }
  });

  test(`${method}: the owner still reaches the sealed value`, async () => {
    await assert.rejects(tenantAccess(ROW)[method](OWNER, 'record-1'), error => error.code === 'COLUMN_DECRYPTION_FAILED');
  });
}

test('requireCase: a member who may only read keeps the household answer on a write, a stranger does not', async () => {
  await assert.rejects(tenantAccess(ROW).requireCase(VIEWER, 'record-1', { write: true }), error => error.code === 'HOUSEHOLD_NOT_FOUND');
  await assert.rejects(tenantAccess(ROW).requireCase(UNBOUND_OUTSIDER, 'record-1', { write: true }), error => error.code === 'CASE_NOT_FOUND');
});

function catalogue({ grant, env = {}, audited = [] }) {
  return createDecisionCatalogueService({
    env,
    evidence: { readForCatalogue: async () => null },
    services: {
      clauses: {}, documents: {}, columnCrypto: unreadableCrypto,
      access: { database: { one: async () => ROW }, requireHousehold: async () => {} },
      households: { getHousehold: async () => ({ status: 'active' }) },
      catalogueReviews: { activeGrant: async () => grant },
      audit: { append: async event => { audited.push(event.action); } },
    },
  });
}

test('catalogue review: an unreadable case without a grant is not found', async () => {
  await assert.rejects(catalogue({ grant: null }).confirmerCase(OUTSIDER, 'record-1'), error => error.code === 'POLICY_EVIDENCE_NOT_FOUND');
});

test('catalogue review: a granted reviewer still reaches the sealed value', async () => {
  await assert.rejects(catalogue({ grant: { kind: 'household_confirmer' } }).confirmerCase(OWNER, 'record-1'), error => error.code === 'COLUMN_DECRYPTION_FAILED');
});

test('catalogue independent read: without a grant the unreadable case is never opened or audited', async () => {
  const audited = [];
  const env = { CATALOGUE_INDEPENDENT_REVIEW_ENABLED: 'true' };
  for (const grant of [null, { kind: 'household_confirmer' }]) {
    assert.equal(await catalogue({ grant, env, audited }).independentReviewerCase(UNBOUND_OUTSIDER, 'record-1'), null);
  }
  assert.deepEqual(audited, []);
});

test('catalogue independent read: a granted reviewer reaches the sealed value, and a failed open is not audited as a view', async () => {
  const audited = [];
  const service = catalogue({ grant: { kind: 'independent_reviewer' }, env: { CATALOGUE_INDEPENDENT_REVIEW_ENABLED: 'true' }, audited });
  await assert.rejects(service.independentReviewerCase(UNBOUND_OUTSIDER, 'record-1'), error => error.code === 'COLUMN_DECRYPTION_FAILED');
  assert.deepEqual(audited, []);
});

// The ways application source raises a code: a `code` property or variable, an Error subclass, or one of the small
// throwing helpers. Codes built at run time cannot be read from source and are not covered.
const CODE = `['"\`]([A-Z][A-Z0-9]*_[A-Z0-9_]+)['"\`]`;
const RAISED = [
  new RegExp(`\\bcode\\s*[:=]\\s*${CODE}`, 'g'),
  new RegExp(`\\bnew\\s+\\w*Error\\(\\s*${CODE}`, 'g'),
  new RegExp(`\\b(?:fail|failure|coded|permanent|guard|reject|refuse|sanitiseError|notFound)\\(\\s*${CODE}`, 'g'),
  new RegExp(`(?:\\?\\?|\\|\\|)\\s*${CODE}`, 'g'),
  new RegExp(`\\bbadRequest\\([^;]*?,\\s*${CODE}\\)`, 'g'),
  new RegExp(`\\bterminal_reason\\s*=\\s*${CODE}`, 'g'),
];

test('error response: every error code raised in src keeps its message', () => {
  const root = new URL('../src/', import.meta.url);
  const raised = new Map();
  for (const file of readdirSync(root, { recursive: true })) {
    if (!/\.m?js$/.test(file)) continue;
    const source = readFileSync(new URL(file, root), 'utf8');
    for (const pattern of RAISED) for (const [, code] of source.matchAll(pattern)) {
      if (!code.startsWith('ERR_')) raised.set(code, file);
    }
  }
  // Guards against the patterns silently matching nothing.
  assert.ok(raised.size > 300, `only ${raised.size} codes found`);
  const unlisted = [...raised].filter(([code]) => errorResponse(Object.assign(new Error('kept'), { code })).body.error.message !== 'kept');
  assert.deepEqual(unlisted, [], 'add each code to ANALYSIS_ERROR_CODES or to CLIENT_MESSAGE_CODES');
});

test('error response: a code the application does not own keeps its status but not its message', () => {
  const foreign = Object.assign(new Error('socket 10.0.0.5 refused for /srv/private'), { code: 'FOREIGN_LIBRARY_FAILURE' });
  assert.deepEqual(errorResponse(foreign), { status: 400, body: { error: { code: 'FOREIGN_LIBRARY_FAILURE', message: GENERIC } } });
});

test('error response: application codes from the registry and from services keep their message', () => {
  for (const code of ['CASE_NOT_FOUND', 'AUTH_HOUSEHOLD_MISMATCH', 'POLICY_EVIDENCE_NOT_FOUND', 'HOUSEHOLD_MEMBER_NOT_FOUND', 'DOCUMENT_DELETED']) {
    const error = Object.assign(new Error(`Message for ${code}.`), { code, statusCode: 404 });
    assert.equal(errorResponse(error).body.error.message, `Message for ${code}.`);
  }
});

test('activity routes: a notice slug is replaced like any other id', () => {
  assert.equal(routeTemplate('/api/v1/notices/health-data-notice'), '/api/v1/notices/:id');
  assert.equal(routeTemplate('/api/v1/notices'), '/api/v1/notices');
});
