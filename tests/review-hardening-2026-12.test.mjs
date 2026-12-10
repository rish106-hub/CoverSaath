// Regression tests for the December 2026 review hardening: access is decided before any sealed value is opened, only
// application error codes send their message to a client, and notice slugs are templated out of activity routes.
// Stubbed repositories only, so these run without a database.
import test from 'node:test';
import assert from 'node:assert/strict';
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

const households = {
  requireAccess: async (householdId, adultId) => {
    if (adultId !== OWNER.adultId) throw Object.assign(new Error('Household not found.'), { code: 'HOUSEHOLD_NOT_FOUND', statusCode: 404 });
    return { household: { id: householdId } };
  },
};
const ROW = { id: 'record-1', household_id: 'household-a', stated_estimate_ciphertext: 'enc1.unreadable', input_json: 'enc1.unreadable' };

const tenantAccess = row => new TenantAccessService({ one: async () => row }, { households, columnCrypto: unreadableCrypto });

for (const [method, notFoundCode] of [['requireCase', 'CASE_NOT_FOUND'], ['requireRun', 'JOB_NOT_FOUND'], ['requireTask', 'TASK_NOT_FOUND']]) {
  test(`${method}: a caller without access gets the same answer as for a missing record`, async () => {
    const missing = await tenantAccess(null)[method](OUTSIDER, 'record-1').catch(error => error);
    assert.equal(missing.code, notFoundCode);
    const foreign = await tenantAccess(ROW)[method](OUTSIDER, 'record-1').catch(error => error);
    assert.deepEqual([foreign.code, foreign.message, foreign.statusCode], [missing.code, missing.message, missing.statusCode]);
    await assert.rejects(tenantAccess(ROW)[method](UNBOUND_OUTSIDER, 'record-1'), error => error.code === 'HOUSEHOLD_NOT_FOUND');
  });

  test(`${method}: the owner still reaches the sealed value`, async () => {
    await assert.rejects(tenantAccess(ROW)[method](OWNER, 'record-1'), error => error.code === 'COLUMN_DECRYPTION_FAILED');
  });
}

function catalogue({ grant }) {
  return createDecisionCatalogueService({
    evidence: { readForCatalogue: async () => null },
    services: {
      clauses: {}, documents: {}, columnCrypto: unreadableCrypto,
      access: { database: { one: async () => ROW }, requireHousehold: async () => {} },
      households: { getHousehold: async () => ({ status: 'active' }) },
      catalogueReviews: { activeGrant: async () => grant },
    },
  });
}

test('catalogue review: an unreadable case without a grant is not found', async () => {
  await assert.rejects(catalogue({ grant: null }).confirmerCase(OUTSIDER, 'record-1'), error => error.code === 'POLICY_EVIDENCE_NOT_FOUND');
});

test('catalogue review: a granted reviewer still reaches the sealed value', async () => {
  await assert.rejects(catalogue({ grant: { kind: 'household_confirmer' } }).confirmerCase(OWNER, 'record-1'), error => error.code === 'COLUMN_DECRYPTION_FAILED');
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
