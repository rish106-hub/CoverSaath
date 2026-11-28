// Transaction-scoped advisory lock keys (S3.2 design, section 3 and decision 5).
//
// Lock order for every transaction: household advisory lock -> consent_grants row FOR UPDATE ->
// workflow_runs rows FOR UPDATE by id -> workflow_tasks rows -> the rest. Take the household lock
// first, before any row lock (the one exception is case creation, which takes the global case-capacity
// lock before its household lock; nothing takes them in the other order; the other is first sign-in, which takes the
// AUTH_IDENTITY lock before any household or session-capacity lock, and nothing takes AUTH_IDENTITY later); advisory locks are re-entrant inside one transaction, so a nested
// call (for example AuditRepository.append) that takes the same lock again does not block.
//
// A key is the first 64 bits of SHA-256(namespace NUL key), as a signed bigint in decimal text,
// passed to pg_advisory_xact_lock(bigint). A hash collision only serialises two unrelated
// transactions; it never lets two holders in at once.
import { createHash } from 'node:crypto';
import { PostgresDatabaseError } from './errors.js';

export const LOCK_NAMESPACES = Object.freeze({
  // Serialises one household's audit chain and derived-data writes.
  HOUSEHOLD: 'household',
  // The same, for rows whose household is NULL (one global key, decision 5).
  HOUSEHOLD_NONE: 'household_none',
  // Serialises one idempotency key (scope + key) across concurrent requests.
  IDEMPOTENCY: 'idempotency',
  // Serialises session issuance so the capacity check holds. The capacity is global (one
  // count of all active sessions), so callers take this lock with one fixed key, not per adult.
  SESSION_CAPACITY: 'session_capacity',
  // Serialises case creation so the global active-case cap holds. One fixed key, like session capacity.
  // Taken before the household lock when both are needed (see caseCapacityLock).
  CASE_CAPACITY: 'case_capacity',
  // Serialises first sign-in for one (issuer, subject) so a sign-in identity maps to one adult. The key is the
  // identity hash, never the raw subject. Taken first in the sign-in transaction (before household locks).
  AUTH_IDENTITY: 'auth_identity',
  // Serialises every fact applied to one Razorpay order (or payment) so concurrent webhook and verify calls derive the status one after the other.
  // The key is the provider order id; it takes no household lock (an orphan has no household).
  PAYMENT_ORDER: 'payment_order',
  // Serialises order create for one household and plan; the key is `${householdId}:${planId}`; it takes no household lock.
  PAYMENT_ORDER_CREATE: 'payment_order_create',
});

const namespaces = new Set(Object.values(LOCK_NAMESPACES));
const GLOBAL_KEY = 'global';

function invalid(message) {
  return new PostgresDatabaseError('DATABASE_LOCK_INVALID', message);
}

/** The signed 64-bit advisory key for (namespace, key), as decimal text. */
export function advisoryLockKey(namespace, key) {
  if (!namespaces.has(namespace)) throw invalid('Unknown advisory lock namespace.');
  if (typeof key !== 'string' || key === '' || key.length > 512) throw invalid('An advisory lock key must be a non-empty string.');
  const digest = createHash('sha256').update(namespace).update('\0').update(key).digest();
  return digest.readBigInt64BE(0).toString();
}

/** [namespace, key] for a household; a NULL household uses the global key. */
export function householdLock(householdId) {
  if (householdId === null || householdId === undefined) return [LOCK_NAMESPACES.HOUSEHOLD_NONE, GLOBAL_KEY];
  return [LOCK_NAMESPACES.HOUSEHOLD, householdId];
}

export function idempotencyLock(scope, key) {
  if (typeof scope !== 'string' || scope === '' || scope.includes('\0')) throw invalid('An idempotency lock scope is required.');
  if (typeof key !== 'string' || key === '') throw invalid('An idempotency lock key is required.');
  return [LOCK_NAMESPACES.IDEMPOTENCY, `${scope}\0${key}`];
}

export function sessionCapacityLock(key) {
  return [LOCK_NAMESPACES.SESSION_CAPACITY, key];
}

export function caseCapacityLock(key) {
  return [LOCK_NAMESPACES.CASE_CAPACITY, key];
}

export function authIdentityLock(subjectSha256) {
  return [LOCK_NAMESPACES.AUTH_IDENTITY, subjectSha256];
}
