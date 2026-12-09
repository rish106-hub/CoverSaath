// Analytics erasure queue (DPDP gap B23, migration 089): a request to delete one household's person and events at the analytics provider.
// Why it exists: erasing a household or withdrawing its analytics grant deletes the local outbox, but events already sent to the provider
// stay there. This queue keeps a keyed hash only (the same distinct id the provider knows), so it survives the erasure it serves and
// links to no household. A worker drains it in two provider steps: set the person (so the provider has a person to delete), then
// delete the person with their events. Counts are returned; no id, hash or provider body is ever logged.
import { randomUUID } from 'node:crypto';
import { distinctIdHash } from './analytics-outbox-repository.js';

// Same minimum as analytics-outbox-repository.js SALT_MIN: a shorter salt cannot produce the distinct ids that were sent.
const SALT_MIN = 16;
const DRAIN_BATCH = 50;
const MAX_ATTEMPTS = 48;
const RETRY_MS = 60 * 60 * 1000;
// The provider ingests the person update asynchronously, so the delete waits before its first try.
const AFTER_IDENTIFY_MS = 10 * 60 * 1000;
const PURGE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

export class AnalyticsErasureRepository {
  constructor(database, { clock = () => new Date(), salt = '' } = {}) {
    this.database = database;
    this.clock = clock;
    this.salt = typeof salt === 'string' ? salt : '';
  }

  /**
   * Queues one deletion request for the household's distinct id. Runs on this.database, so it joins the caller's open transaction
   * (an erasure that rolls back leaves no row). A no-op without a usable salt (nothing could have been sent under it) and when an open
   * request for the same hash exists (partial unique index). Returns true when a row was written.
   */
  async enqueue({ householdId }) {
    if (this.salt.length < SALT_MIN) return false;
    if (typeof householdId !== 'string' || householdId.length === 0) return false;
    const at = this.clock().toISOString();
    const result = await this.database.run(
      `INSERT INTO analytics_erasure_requests (id, distinct_id_hash, state, attempts, next_attempt_at, created_at, updated_at)
       VALUES (?, ?, 'pending', 0, ?, ?, ?) ON CONFLICT DO NOTHING`,
      [`aerasure-${randomUUID()}`, distinctIdHash(householdId, this.salt), at, at, at],
    );
    return result.changes > 0;
  }

  /**
   * Works up to one batch of due requests through `eraser.identify(hash)` and `eraser.bulkDelete(hash)`. A failed step, or a delete that
   * found no person yet, is retried an hour later and the request is given up after 48 attempts. Finished and given-up rows are purged
   * after 30 days. Returns counts only.
   */
  async drain({ eraser, limit = DRAIN_BATCH }) {
    const counts = { identified: 0, requested: 0, retried: 0, gave_up: 0, purged: 0 };
    if (!eraser) return counts;
    const now = this.clock();
    await this.database.transaction(async () => {
      const rows = await this.database.many(
        `SELECT id, distinct_id_hash, state, attempts FROM analytics_erasure_requests
         WHERE state IN ('pending', 'person_set') AND julianday(next_attempt_at) <= julianday(CAST(? AS text))
         ORDER BY next_attempt_at, id LIMIT ? FOR UPDATE SKIP LOCKED`,
        [now.toISOString(), Math.min(Math.max(limit, 1), 200)],
      );
      for (const row of rows) {
        const outcome = await this.#step(eraser, row);
        const at = now.toISOString();
        if (outcome === 'identified') {
          await this.database.run(`UPDATE analytics_erasure_requests SET state = 'person_set', next_attempt_at = ?, updated_at = ? WHERE id = ?`,
            [new Date(now.getTime() + AFTER_IDENTIFY_MS).toISOString(), at, row.id]);
          counts.identified += 1;
        } else if (outcome === 'requested') {
          await this.database.run(`UPDATE analytics_erasure_requests SET state = 'requested', updated_at = ? WHERE id = ?`, [at, row.id]);
          counts.requested += 1;
        } else {
          const attempts = row.attempts + 1;
          if (attempts >= MAX_ATTEMPTS) {
            await this.database.run(`UPDATE analytics_erasure_requests SET state = 'gave_up', attempts = ?, updated_at = ? WHERE id = ?`, [attempts, at, row.id]);
            counts.gave_up += 1;
          } else {
            await this.database.run('UPDATE analytics_erasure_requests SET attempts = ?, next_attempt_at = ?, updated_at = ? WHERE id = ?',
              [attempts, new Date(now.getTime() + RETRY_MS).toISOString(), at, row.id]);
            counts.retried += 1;
          }
        }
      }
      const purged = await this.database.run(
        `DELETE FROM analytics_erasure_requests WHERE state IN ('requested', 'gave_up') AND julianday(updated_at) < julianday(CAST(? AS text))`,
        [new Date(now.getTime() - PURGE_AFTER_MS).toISOString()],
      );
      counts.purged = purged.changes;
    });
    return counts;
  }

  async #step(eraser, row) {
    try {
      if (row.state === 'pending') {
        await eraser.identify(row.distinct_id_hash);
        return 'identified';
      }
      const result = await eraser.bulkDelete(row.distinct_id_hash);
      return Number(result?.personsFound) >= 1 ? 'requested' : 'retry';
    } catch {
      return 'retry';
    }
  }
}
