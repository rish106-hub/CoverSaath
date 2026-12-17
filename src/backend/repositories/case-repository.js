import { randomUUID } from 'node:crypto';
import { caseCapacityLock, householdLock } from '../database/postgres/locks.js';
import { resolveColumnCrypto } from '../security/column-crypto.js';
import { openCaseRecord, sealStatedEstimate } from '../security/sealed-records.js';
import { parsePolicyType } from '../../contracts/policy-type.js';
import { assertCaseTransition, emergencyInstruction } from '../state/case-state-machine.js';

const id = prefix => `${prefix}-${randomUUID()}`;
function nextRevision(previous, candidate) {
  const before = Date.parse(previous);
  const after = Date.parse(candidate);
  return new Date(Number.isFinite(after) && after > before ? after : before + 1).toISOString();
}

// The cap counts every case in the database, so the lock that keeps it true under concurrency is one
// fixed global key, like session capacity.
const CASE_CAPACITY_KEY = 'global';

function capacityReached() {
  return Object.assign(new Error('Active case capacity reached.'), { code: 'CASE_CAPACITY_REACHED', statusCode: 429 });
}

function householdCapacityReached() {
  return Object.assign(new Error('Active case limit for this household reached.'), { code: 'HOUSEHOLD_CASE_CAPACITY_REACHED', statusCode: 429 });
}

function staleRevision() {
  const error = new Error('Case revision is stale.');
  error.code = 'STALE_REVISION';
  return error;
}

// Async PostgreSQL repository (S3.2). Each write and its audit event commit in one transaction
// that takes the household advisory lock first (lock order, design section 3).
export class CaseRepository {
  constructor(database, { clock = () => new Date(), audit, ...options } = {}) {
    this.database = database; this.clock = clock; this.audit = audit;
    // The user-stated estimate is sealed; records come back with stated_estimate_minor as before.
    this.crypto = resolveColumnCrypto(options);
  }

  async create({ id: caseId = id('case'), householdId, subjectMemberId = null, openedByAdultId, triggerType, statedEstimateMinor = null, currency = null, maxActiveCases = null, maxHouseholdActiveCases = null, policyType }) {
    const type = parsePolicyType(policyType);
    if (maxActiveCases !== null && (!Number.isSafeInteger(maxActiveCases) || maxActiveCases < 0)) {
      throw new TypeError('maxActiveCases must be a non-negative integer or null.');
    }
    if (maxHouseholdActiveCases !== null && (!Number.isSafeInteger(maxHouseholdActiveCases) || maxHouseholdActiveCases < 0)) {
      throw new TypeError('maxHouseholdActiveCases must be a non-negative integer or null.');
    }
    const at = this.clock().toISOString();
    const emergency = triggerType === 'emergency' ? 1 : 0;
    // With a cap, the count and the insert run in one transaction under the global case-capacity lock
    // (taken before the household lock), so concurrent creations cannot all pass the check.
    return this.database.transaction(async () => {
      // The household count is serialised by the household lock already in `locks`, so no extra lock is needed.
      // It runs before the global check so a household at its limit gets the actionable, non-retryable code.
      if (maxHouseholdActiveCases !== null) {
        const { count } = await this.database.one(`SELECT count(*) AS count FROM service_cases
          WHERE household_id = ? AND status NOT IN ('closed', 'revoked')`, [householdId]);
        if (count >= maxHouseholdActiveCases) throw householdCapacityReached();
      }
      if (maxActiveCases !== null) {
        const { count } = await this.database.one(`SELECT count(*) AS count FROM service_cases
          WHERE status NOT IN ('closed', 'revoked')`, []);
        if (count >= maxActiveCases) throw capacityReached();
      }
      await this.database.run(`INSERT INTO service_cases
        (id, household_id, subject_member_id, opened_by_adult_id, trigger_type, status, emergency_mode,
         stated_estimate_ciphertext, currency, created_at, updated_at, policy_type)
        VALUES (?, ?, ?, ?, ?, 'created', ?, ?, ?, ?, ?, ?)`,
      [caseId, householdId, subjectMemberId, openedByAdultId, triggerType, emergency, sealStatedEstimate(this.crypto, caseId, statedEstimateMinor), currency, at, at, type]);
      await this.audit?.append({ householdId, caseId, actorType: 'adult_user', actorId: openedByAdultId, action: 'case.created', resourceType: 'case', resourceId: caseId, payload: { triggerType, policyType: type, emergencyInstruction: emergencyInstruction(triggerType) } });
      return this.get(caseId);
    }, { locks: [...(maxActiveCases !== null ? [caseCapacityLock(CASE_CAPACITY_KEY)] : []), householdLock(householdId)] });
  }

  async get(caseId) {
    // A case erased through the deletion ledger is gone for every reader (S3).
    const record = openCaseRecord(this.crypto, await this.database.one(`SELECT * FROM service_cases WHERE id = ? AND NOT EXISTS (SELECT 1 FROM retention_records WHERE resource_type = 'case' AND resource_id = service_cases.id AND deletion_state IN ('deleted', 'verified'))`, [caseId]));
    return record ? { ...record, revision: record.updated_at, emergencyInstruction: emergencyInstruction(record.trigger_type) } : null;
  }

  // The caller's own cases in one household, newest first. Reads only the columns the list route returns.
  async listOpenedBy({ householdId, adultId, limit }) {
    const rows = await this.database.many(`SELECT id, trigger_type, policy_type, status, emergency_mode, created_at, updated_at
      FROM service_cases WHERE household_id = ? AND opened_by_adult_id = ?
        AND NOT EXISTS (SELECT 1 FROM retention_records WHERE resource_type = 'case' AND resource_id = service_cases.id AND deletion_state IN ('deleted', 'verified'))
      ORDER BY created_at DESC, id DESC LIMIT ?`, [householdId, adultId, limit + 1]);
    return { cases: rows.slice(0, limit), truncated: rows.length > limit };
  }

  async transition(caseId, toStatus, { expectedRevision, actorType = 'system', actorId = 'local-backend', payload = {} } = {}) {
    if (!expectedRevision) throw new Error('Expected case revision is required.');
    // The household is needed for the lock, which comes before the row lock.
    const located = await this.database.one('SELECT household_id FROM service_cases WHERE id = ?', [caseId]);
    if (!located) throw new Error('Case not found.');
    return this.database.transaction(async () => {
      const current = await this.database.one('SELECT * FROM service_cases WHERE id = ? FOR UPDATE', [caseId]);
      if (!current) throw new Error('Case not found.');
      if (current.household_id !== located.household_id) throw staleRevision();
      if (current.updated_at !== expectedRevision) throw staleRevision();
      assertCaseTransition(current.status, toStatus);
      const updatedAt = nextRevision(current.updated_at, this.clock().toISOString());
      const closedAt = toStatus === 'closed' ? updatedAt : current.closed_at;
      const changed = await this.database.run(`UPDATE service_cases SET status = ?, updated_at = ?, closed_at = ?
        WHERE id = ? AND updated_at = ?`, [toStatus, updatedAt, closedAt, caseId, expectedRevision]);
      if (changed.changes !== 1) throw staleRevision();
      await this.audit?.append({ householdId: current.household_id, caseId, actorType, actorId, action: 'case.transitioned', resourceType: 'case', resourceId: caseId, payload: { from: current.status, to: toStatus, ...payload } });
      return this.get(caseId);
    }, { locks: [householdLock(located.household_id)] });
  }
}
