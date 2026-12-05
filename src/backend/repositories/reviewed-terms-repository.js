// Reviewed product terms (migration 084, ADR 0048): GLOBAL, owner-reviewed insurer terms, one current row per (fss_version_id, fact_key). No household
// column; values are public product terms, so nothing is sealed. Rows are append-only: a changed review supersedes the old row (superseded_at) and
// inserts a new one in the same transaction; the database trigger refuses any other edit. The owner importer (T3) writes, chat (T4) reads.
import { randomUUID } from 'node:crypto';

const TABLE = 'reviewed_product_terms';
const invalid = message => Object.assign(new Error(message), { code: 'REVIEWED_TERMS_INVALID', statusCode: 400 });
const COLUMNS = ['id', 'fss_version_id', 'document_sha256', 'fact_key', 'value_json', 'headline', 'conditions', 'exceptions', 'scope_note', 'page_number',
  'page_sha256', 'quote', 'quote2', 'review_hash', 'reviewed_by', 'reviewed_at', 'import_batch', 'superseded_at', 'created_at'];

export class ReviewedTermsRepository {
  constructor(database, { clock = () => new Date() } = {}) {
    if (!database || typeof database.run !== 'function') throw new TypeError('A database is required.');
    this.database = database;
    this.clock = clock;
  }

  /** Current (not superseded) rows of one FSS version, ordered by fact key. */
  async listCurrent({ versionId }) {
    if (typeof versionId !== 'string' || versionId.length < 1 || versionId.length > 100) throw invalid('versionId is required.');
    return this.database.many(`SELECT * FROM ${TABLE} WHERE fss_version_id = ? AND superseded_at IS NULL ORDER BY fact_key`, [versionId]);
  }

  /**
   * Imports one batch in one transaction: every current row for a (versionId, factKey) in `rows` is superseded first, then the rows are inserted.
   * Row fields use the column names (snake_case). Returns { inserted, superseded }.
   */
  async importBatch({ rows, batch }) {
    if (!Array.isArray(rows) || rows.length === 0 || rows.length > 1000) throw invalid('rows must hold 1 to 1000 items.');
    if (typeof batch !== 'string' || batch.length < 1 || batch.length > 100) throw invalid('batch is required.');
    const now = this.clock().toISOString();
    return this.database.transaction(async () => {
      let superseded = 0;
      for (const row of rows) {
        const result = await this.database.run(`UPDATE ${TABLE} SET superseded_at = ? WHERE fss_version_id = ? AND fact_key = ? AND superseded_at IS NULL`,
          [now, row.fss_version_id, row.fact_key]);
        superseded += result.changes;
      }
      for (const row of rows) {
        // WHY: defaults are applied per field with ??, because a spread of row would let an undefined field overwrite its default.
        const record = { ...row, id: row.id ?? randomUUID(), conditions: row.conditions ?? [], exceptions: row.exceptions ?? [], scope_note: row.scope_note ?? null,
          quote2: row.quote2 ?? null, reviewed_by: row.reviewed_by ?? 'owner', created_at: row.created_at ?? now, import_batch: batch, superseded_at: null };
        const values = COLUMNS.map(column => (column === 'value_json' ? JSON.stringify(record[column]) : record[column] ?? null));
        await this.database.run(
          `INSERT INTO ${TABLE} (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(column => (column === 'value_json' ? 'CAST(? AS jsonb)' : column === 'conditions' || column === 'exceptions' ? 'CAST(? AS text[])' : '?')).join(', ')})`,
          values);
      }
      return { inserted: rows.length, superseded };
    });
  }

  /** Stamps superseded_at on the current rows of one batch. Returns how many rows were retired. */
  async retireBatch(batch) {
    if (typeof batch !== 'string' || batch.length < 1 || batch.length > 100) throw invalid('batch is required.');
    const result = await this.database.run(`UPDATE ${TABLE} SET superseded_at = ? WHERE import_batch = ? AND superseded_at IS NULL`, [this.clock().toISOString(), batch]);
    return result.changes;
  }
}
