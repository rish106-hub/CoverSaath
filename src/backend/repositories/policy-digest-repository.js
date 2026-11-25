import { createHash } from 'node:crypto';
import { resolveColumnCrypto } from '../security/column-crypto.js';
import { fail, str } from './holdings-common.js';

// Policy digest store (migration 074, ADR 0040 / W2 spec section C): one sealed digest per holding, replaced in place on rebuild.
// The digest markdown and its line index are sealed (enc2, AAD policy_digests.<column>.<id>) and opened only here; they are never searched
// in SQL and never logged. Every query is scoped by household and holding. A failed row carries no text. build_stats holds counts only.
// The row id is derived from household and holding, so a replace keeps the id and therefore the AAD of the sealed columns stays valid.
// Erasure (household, document, grant, holding) is done in memory-erasure.js (eraseMemoryFor*, eraseDigestsForHoldings); deleteForHolding is the plain per-holding delete.
// A replace UNIONS line_ids, own_document_ids and own_consent_grant_ids with the old row's, so an erasure keyed on any of them still finds a digest that a later
// (partial or failed) rebuild no longer lists. Over-erasure is acceptable; a missed erasure is not.

const TABLE = 'policy_digests';
const MD_COLUMN = 'digest_md_enc';
const INDEX_COLUMN = 'line_index_enc';
export const DIGEST_STATUSES = Object.freeze(['ready', 'partial', 'failed']);
const HEX64 = /^[0-9a-f]{64}$/;
const PROMPT_VERSION = /^[a-z0-9.-]{1,40}$/;
const invalid = message => fail('INVALID_REQUEST', message, 400);

const digestId = (householdId, holdingId) => `pd-${createHash('sha256').update(`${householdId}\0${holdingId}`).digest('hex').slice(0, 32)}`;

// A stored value that does not parse is a server fault; the message never carries the stored text.
const unreadable = parse => {
  try { return parse(); } catch { return fail('DIGEST_UNREADABLE', 'The stored digest could not be read.', 500); }
};

function idList(value, name) {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item || item.length > 200)) invalid(`${name} must be a list of ids.`);
  return value;
}

// Counts only: numbers, booleans, null, and nested objects (depth 3) of the same. A string is never allowed, however short: it could carry text.
// Keys are lowercase identifiers.
const STAT_KEY = /^[a-z0-9_]{1,40}$/;
const statsInvalid = () => fail('DIGEST_STATS_INVALID', 'Build stats must hold counts only.', 400);
function checkStats(value, depth = 0) {
  if (value === null || typeof value === 'boolean') return;
  if (typeof value === 'number') { if (!Number.isFinite(value)) statsInvalid(); return; }
  if (Array.isArray(value) || typeof value !== 'object' || depth > 3) statsInvalid();
  for (const [key, item] of Object.entries(value)) {
    if (!STAT_KEY.test(key)) statsInvalid();
    checkStats(item, depth + 1);
  }
}

export class PolicyDigestRepository {
  constructor(database, { clock = () => new Date(), ...options } = {}) {
    if (!database) throw new TypeError('A database is required.');
    this.database = database;
    this.clock = clock;
    this.crypto = resolveColumnCrypto(options);
  }

  /**
   * Writes the holding's digest, replacing any earlier one. A 'failed' row stores no text, whatever the caller passed.
   * Resolves { id }.
   */
  async upsertDigest({
    householdId, holdingId, status, digestMd = null, lineIndex = null, sourceFingerprint, fssVersionId, packSignature, ownDocumentIds, ownConsentGrantIds,
    modelConsentGrantId = null, promptVersion, modelId, sectionsBuilt, lineIds = [], buildStats = {}, now = null,
  }) {
    str(householdId, 'householdId'); str(holdingId, 'holdingId');
    if (!DIGEST_STATUSES.includes(status)) invalid('status is invalid.');
    if (typeof sourceFingerprint !== 'string' || !HEX64.test(sourceFingerprint)) invalid('sourceFingerprint is invalid.');
    if (typeof packSignature !== 'string' || !HEX64.test(packSignature)) invalid('packSignature is invalid.');
    if (typeof fssVersionId !== 'string' || fssVersionId.length < 1 || fssVersionId.length > 128) invalid('fssVersionId is invalid.');
    if (typeof promptVersion !== 'string' || !PROMPT_VERSION.test(promptVersion)) invalid('promptVersion is invalid.');
    if (typeof modelId !== 'string' || modelId.length < 1 || modelId.length > 120) invalid('modelId is invalid.');
    if (modelConsentGrantId !== null && (typeof modelConsentGrantId !== 'string' || !modelConsentGrantId)) invalid('modelConsentGrantId is invalid.');
    const docs = idList(ownDocumentIds, 'ownDocumentIds');
    const grants = idList(ownConsentGrantIds, 'ownConsentGrantIds');
    const sections = idList(sectionsBuilt, 'sectionsBuilt');
    const lines = idList(lineIds, 'lineIds');
    checkStats(buildStats);
    const failed = status === 'failed';
    if (!failed) {
      if (typeof digestMd !== 'string' || !digestMd) invalid('digestMd is required.');
      if (!Array.isArray(lineIndex)) invalid('lineIndex must be a list.');
    }
    const id = digestId(householdId, holdingId);
    const at = (now ?? this.clock().toISOString());
    const mdEnc = failed ? null : this.crypto.seal(TABLE, MD_COLUMN, id, digestMd);
    const indexEnc = failed ? null : this.crypto.seal(TABLE, INDEX_COLUMN, id, JSON.stringify(lineIndex));
    const params = [id, householdId, holdingId, status, mdEnc, indexEnc, sourceFingerprint, fssVersionId, packSignature, docs, grants, modelConsentGrantId,
      promptVersion, modelId, sections, lines, JSON.stringify(buildStats), at, at];
    try {
      await this.database.run(`INSERT INTO policy_digests (id, household_id, holding_id, status, digest_md_enc, line_index_enc, source_fingerprint, fss_version_id, pack_signature,
          own_document_ids, own_consent_grant_ids, model_consent_grant_id, prompt_version, model_id, sections_built, line_ids, build_stats_json, built_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, CAST(? AS text[]), CAST(? AS text[]), ?, ?, ?, CAST(? AS text[]), CAST(? AS text[]), ?, ?, ?)
        ON CONFLICT (household_id, holding_id) DO UPDATE SET status = EXCLUDED.status, digest_md_enc = EXCLUDED.digest_md_enc, line_index_enc = EXCLUDED.line_index_enc,
          source_fingerprint = EXCLUDED.source_fingerprint, fss_version_id = EXCLUDED.fss_version_id, pack_signature = EXCLUDED.pack_signature,
          own_document_ids = ARRAY(SELECT DISTINCT unnest(policy_digests.own_document_ids || EXCLUDED.own_document_ids)),
          own_consent_grant_ids = ARRAY(SELECT DISTINCT unnest(policy_digests.own_consent_grant_ids || EXCLUDED.own_consent_grant_ids)),
          model_consent_grant_id = EXCLUDED.model_consent_grant_id,
          prompt_version = EXCLUDED.prompt_version, model_id = EXCLUDED.model_id, sections_built = EXCLUDED.sections_built,
          line_ids = ARRAY(SELECT DISTINCT unnest(policy_digests.line_ids || EXCLUDED.line_ids)),
          build_stats_json = EXCLUDED.build_stats_json, built_at = EXCLUDED.built_at, updated_at = EXCLUDED.updated_at`, params);
    } catch (error) {
      const message = String(error?.message);
      if (/policy digest must match a holding/.test(message)) fail('HOLDING_NOT_FOUND', 'Holding not found.', 404);
      if (/policy digest must use a consent grant/.test(message)) fail('CONSENT_REQUIRED', 'Consent grant not found.', 403);
      throw error;
    }
    return { id };
  }

  /** The decoded digest of a holding of this household, or null. */
  async getDigest({ householdId, holdingId }) {
    str(householdId, 'householdId'); str(holdingId, 'holdingId');
    const row = await this.database.one('SELECT * FROM policy_digests WHERE household_id = ? AND holding_id = ?', [householdId, holdingId]);
    if (!row) return null;
    return Object.freeze({
      id: row.id, householdId: row.household_id, holdingId: row.holding_id, status: row.status,
      digestMd: row.digest_md_enc === null ? null : this.crypto.open(TABLE, MD_COLUMN, row.id, row.digest_md_enc),
      lineIndex: row.line_index_enc === null ? null : unreadable(() => JSON.parse(this.crypto.open(TABLE, INDEX_COLUMN, row.id, row.line_index_enc))),
      sourceFingerprint: row.source_fingerprint, fssVersionId: row.fss_version_id, packSignature: row.pack_signature,
      ownDocumentIds: row.own_document_ids, ownConsentGrantIds: row.own_consent_grant_ids, modelConsentGrantId: row.model_consent_grant_id,
      promptVersion: row.prompt_version, modelId: row.model_id, sectionsBuilt: row.sections_built, lineIds: row.line_ids,
      buildStats: unreadable(() => JSON.parse(row.build_stats_json)), builtAt: row.built_at, updatedAt: row.updated_at,
    });
  }

  /** Staleness check without decrypting anything: { sourceFingerprint, fssVersionId, status } or null. */
  async getFingerprint({ householdId, holdingId }) {
    str(householdId, 'householdId'); str(holdingId, 'holdingId');
    const row = await this.database.one('SELECT source_fingerprint, fss_version_id, status FROM policy_digests WHERE household_id = ? AND holding_id = ?', [householdId, holdingId]);
    return row ? Object.freeze({ sourceFingerprint: row.source_fingerprint, fssVersionId: row.fss_version_id, status: row.status }) : null;
  }

  /** Deletes the holding's digest. Resolves the number of rows removed. */
  async deleteForHolding({ householdId, holdingId }) {
    str(householdId, 'householdId'); str(holdingId, 'holdingId');
    const result = await this.database.run('DELETE FROM policy_digests WHERE household_id = ? AND holding_id = ?', [householdId, holdingId]);
    return Number(result?.changes ?? result?.rowCount ?? 0);
  }
}

export const createPolicyDigestRepository = (database, options) => new PolicyDigestRepository(database, options);
