import { randomUUID } from 'node:crypto';

// Notice acceptances (notice_acceptances, migration 045; adult_attestation kind added in 088). One row per adult, notice kind and
// version. Rows hold ids, a version label, a surface and timestamps only: no free text and no personal data. Household erasure
// deletes the rows in step 6 for adults in no other household (erasure-repository.js); an adult in another household keeps them.

export class NoticeAcceptanceRepository {
  constructor(database, { clock = () => new Date() } = {}) {
    this.database = database;
    this.clock = clock;
  }

  /** Stores one acceptance. A repeat of the same adult, kind and version keeps the first row (idempotent). */
  async record({ adultId, kind, version, surface, at = this.clock().toISOString() }) {
    await this.database.run(
      `INSERT INTO notice_acceptances (id, adult_user_id, notice_kind, notice_version, accepted_at, surface)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (adult_user_id, notice_kind, notice_version) DO NOTHING`,
      [randomUUID(), adultId, kind, version, at, surface],
    );
  }

  /** { accepted, version } from the newest non-withdrawn acceptance of the given version. */
  async isAccepted({ adultId, kind, version }) {
    const row = await this.database.one(
      `SELECT notice_version FROM notice_acceptances
       WHERE adult_user_id = ? AND notice_kind = ? AND notice_version = ? AND withdrawn_at IS NULL
       ORDER BY accepted_at DESC, id DESC LIMIT 1`,
      [adultId, kind, version],
    );
    return row ? { accepted: true, version: row.notice_version } : { accepted: false, version: null };
  }
}
