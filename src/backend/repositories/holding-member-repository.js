// Holding members (migration 076, chat-quality plan T1.2): who is insured under one holding and the conditions its schedule lists for them.
// This module exists so chat and the setup steps read one owner-scoped, sealed store instead of re-reading documents.
// The printed name, the listed conditions, "insured since" and the age band (migration 086, a band only, never a date of birth) are personal data of family members: sealed on write (AAD
// holding_members.<column>.<row id>), opened only in list(), never searched in SQL, never logged. Audit payloads carry counts only.
// FOR LEGAL REVIEW: holding family members' names and listed conditions, children included.
//
// replaceRead writes what a reading found (a system path under the reading grant, no acting adult); list and confirm are for the
// household owner. Every read and write is scoped to the household, and a foreign holding answers the same 404 as a missing one.
import { randomUUID } from 'node:crypto';
import { householdLock } from '../database/postgres/locks.js';
import { resolveColumnCrypto } from '../security/column-crypto.js';
import { nameKey } from '../../features/policy-members/match.js';
import { MEMBER_RELATIONSHIPS } from '../../contracts/member-relationships.js';
import { AGE_BANDS, UNDER_18_BANDS } from '../../contracts/capture-registry.js';
import { LIST_LIMIT, fail, invalid, isDay, requireGrant, requirePerson, str } from './holdings-common.js';

const TABLE = 'holding_members';
const MAX_MEMBERS_PER_READ = 50;
const MAX_CONDITIONS = 20;
const MAX_TEXT = 200;
const CONFIRM_STATES = Object.freeze(['confirmed', 'not_on_policy']);
const holdingNotFound = () => fail('HOLDING_NOT_FOUND', 'Holding not found.', 404);
const memberNotFound = () => fail('MEMBER_NOT_FOUND', 'Member not found.', 404);

// Annexure detail beside a listed condition: an ICD code shape and its printed description (invariant 4: the reading is untrusted).
const ICD_CODE = /^[A-Z]\d{2}(?:\.[0-9A-Z]{1,4})?$/;
const MAX_DETAIL_TEXT = 160;
const isDetailList = value => Array.isArray(value) && value.length <= MAX_CONDITIONS
  && value.every(item => item && typeof item === 'object' && typeof item.code === 'string' && ICD_CODE.test(item.code) && typeof item.text === 'string' && item.text.length <= MAX_DETAIL_TEXT);

const isTextList = value => Array.isArray(value) && value.length <= MAX_CONDITIONS && value.every(item => typeof item === 'string' && item.length > 0 && item.length <= MAX_TEXT);

// One printed row as the reading proposes it. Validated here because the reading is untrusted extraction output (invariant 4).
function checkReadMember(member) {
  if (!member || typeof member !== 'object') invalid('member is invalid.');
  const { rowKey, printedName, relationPrinted = null, listedConditions = null, insuredSince = null, ageBand = null, page, blockIndex = null } = member;
  str(rowKey, 'rowKey', 100);
  str(printedName, 'printedName', MAX_TEXT);
  if (relationPrinted !== null && !MEMBER_RELATIONSHIPS.includes(relationPrinted)) invalid('relationPrinted is invalid.');
  if (listedConditions !== null && !(typeof listedConditions === 'object' && isTextList(listedConditions.ids) && isTextList(listedConditions.raw)
    && (listedConditions.details === undefined || isDetailList(listedConditions.details)))) invalid('listedConditions is invalid.');
  if (insuredSince !== null && !isDay(insuredSince)) invalid('insuredSince is invalid.');
  if (ageBand !== null && !AGE_BANDS.includes(ageBand)) invalid('ageBand is invalid.');
  if (!Number.isInteger(page) || page < 1 || page > 5000) invalid('page is invalid.');
  if (blockIndex !== null && (!Number.isInteger(blockIndex) || blockIndex < 0)) invalid('blockIndex is invalid.');
  return { rowKey, printedName, relationPrinted, listedConditions: listedConditions && {
      ids: [...listedConditions.ids], raw: [...listedConditions.raw], ...(listedConditions.details ? { details: listedConditions.details.map(({ code, text }) => ({ code, text })) } : {}),
    }, insuredSince, ageBand, page, blockIndex };
}

// The owner's decision is about one person, not one spelling: "TARA RAO" and "Tara Rao" are the same person, so the compare uses the matcher's
// normalised name key (casefold, honorifics, token order). A name with no usable token (only an honorific) falls back to exact text.
function samePrintedPerson(storedName, readName) {
  const storedKey = nameKey(storedName);
  const readKey = nameKey(readName);
  return storedKey === null || readKey === null ? storedName === readName : storedKey === readKey;
}

// D8: a re-read may refresh what a decided row lists, never the other way. A reading that lost items (or lost the listing) must not
// erase what an earlier reading found, because the owner may already have answered against it.
function listingReplaces(stored, read) {
  if (!read) return false;
  if (JSON.stringify(stored) === JSON.stringify(read)) return false;
  return !stored || read.raw.length >= stored.raw.length;
}

export class HoldingMemberRepository {
  constructor(database, { clock = () => new Date(), audit = null, households, ...options } = {}) {
    if (!database || !households) throw new TypeError('A database and households are required.');
    this.database = database;
    this.clock = clock;
    this.audit = audit;
    this.households = households;
    this.crypto = resolveColumnCrypto(options);
  }

  #dto(row) {
    return {
      id: row.id, holdingId: row.holding_id, source: row.source, documentId: row.document_id, rowKey: row.row_key,
      printedName: this.crypto.openJson(TABLE, 'printed_name_enc', row.id, row.printed_name_enc),
      relationPrinted: row.relation_printed,
      listedConditions: this.crypto.openJson(TABLE, 'listed_conditions_enc', row.id, row.listed_conditions_enc),
      insuredSince: this.crypto.openJson(TABLE, 'insured_since_enc', row.id, row.insured_since_enc),
      ageBand: this.crypto.openJson(TABLE, 'age_band_enc', row.id, row.age_band_enc),
      page: row.page, blockIndex: row.block_index, memberId: row.member_id, relationToOwner: row.relation_to_owner, state: row.state,
      conditionsAnsweredAt: row.conditions_answered_at, insurerCheckAnsweredAt: row.insurer_check_answered_at,
      revision: row.revision, createdAt: row.created_at, updatedAt: row.updated_at,
    };
  }

  // The same values a stored row opens to, in the shape checkReadMember returns, so an unchanged re-read can be told from a changed one.
  // Ciphertext cannot be compared (every seal uses a fresh nonce), so the comparison is on opened values, in code.
  #sameReading(row, member, documentId, consentGrantId) {
    const stored = this.#dto(row);
    return stored.documentId === documentId && row.consent_grant_id === consentGrantId && stored.printedName === member.printedName
      && stored.relationPrinted === member.relationPrinted && stored.insuredSince === member.insuredSince && stored.page === member.page
      && stored.blockIndex === member.blockIndex && JSON.stringify(stored.listedConditions) === JSON.stringify(member.listedConditions) && stored.ageBand === member.ageBand;
  }

  /**
   * Stores what the reading of one document found for a holding: one transaction under the household lock. `read` rows of THIS document
   * that are not in the new set are hard deleted (a stale reading must not outlive a better one); a `confirmed` or `not_on_policy` row is the
   * owner's decision and is never touched, even when the re-read omits it. Rows are upserted by `rowKey`: an unchanged row keeps its id
   * and revision, so a re-read is idempotent. A decided row is kept at its key only while the new reading prints the same name there;
   * a different printed name is written under `<rowKey>#<n>` and the owner row stays as it was. The one exception (#504): when a decided row's
   * re-read prints the same person with a different listing, only `listed_conditions_enc` is refreshed, the conditions step is reopened
   * (`conditions_answered_at` cleared, revision + 1) and the owner's decision itself (state, member link, relation) is untouched; a re-read with
   * no listing or fewer listed items never replaces a stored listing. The grant must be a document_processing
   * grant (the reading grant), not any grant of the household.
   * Resolves { rows: [{ id, rowKey, state, revision }], removed }.
   */
  async replaceRead({ householdId, holdingId, documentId, consentGrantId, members }) {
    str(householdId, 'householdId');
    str(holdingId, 'holdingId');
    str(documentId, 'documentId');
    str(consentGrantId, 'consentGrantId');
    if (!Array.isArray(members) || members.length > MAX_MEMBERS_PER_READ) invalid('members is invalid.');
    const checked = members.map(checkReadMember);
    if (new Set(checked.map(member => member.rowKey)).size !== checked.length) invalid('rowKey must be unique.');
    const db = this.database;
    const at = this.clock().toISOString();
    return db.transaction(async () => {
      const holding = await db.one('SELECT id FROM policy_holdings WHERE id = ? AND household_id = ?', [holdingId, householdId]);
      if (!holding) holdingNotFound();
      const document = await db.one(`SELECT id FROM document_uploads WHERE id = ? AND household_id = ? AND lifecycle_state = 'active'`, [documentId, householdId]);
      if (!document) fail('DOCUMENT_NOT_FOUND', 'Document not found.', 404);
      // Consent is re-checked in the committing transaction (invariant 2) and held FOR SHARE, so a concurrent revocation waits and then
      // erases these rows; without it a row written after the revocation would outlive the grant it was read under.
      const grant = await db.one(`SELECT id FROM consent_grants WHERE id = ? AND household_id = ? AND purpose = 'document_processing' AND revoked_at IS NULL
        AND (expires_at IS NULL OR julianday(expires_at) > julianday(?)) FOR SHARE`, [consentGrantId, householdId, at]);
      if (!grant) fail('CONSENT_REQUIRED', 'Active consent is required before this information can be stored.', 403);

      // Resolve where each printed person is stored before anything is deleted. Row keys are positions, so a re-OCR can print another person
      // at a key whose row the owner already decided on. A decision is about one printed name: it is kept only when the opened printed name
      // equals the new one. Otherwise the owner row stays untouched and the new person goes to `<key>#<n>` (the first key that is free, holds
      // a read row, or holds a decided row with this same name), so a repeated read adds no rows. Names are compared after opening, in code
      // (ciphertext cannot be compared and is never searched in SQL).
      const used = new Set();
      const placed = [];
      for (const member of checked) {
        let rowKey = member.rowKey;
        let existing = null;
        for (let attempt = 0; ; attempt += 1) {
          if (attempt > MAX_MEMBERS_PER_READ * 2) invalid('Too many different people were read at one position.');
          rowKey = attempt === 0 ? member.rowKey : `${member.rowKey.slice(0, 100 - `#${attempt}`.length)}#${attempt}`;
          existing = await db.one(`SELECT * FROM ${TABLE} WHERE holding_id = ? AND row_key = ? FOR UPDATE`, [holdingId, rowKey]);
          if (existing && existing.household_id !== householdId) holdingNotFound();
          const decidedForSomeoneElse = existing && existing.state !== 'read' && existing.printed_name_enc !== null
            && !samePrintedPerson(this.#dto(existing).printedName, member.printedName);
          if (!used.has(rowKey) && !decidedForSomeoneElse) break;
        }
        used.add(rowKey);
        placed.push({ member, rowKey, existing });
      }

      // Scoped to this document: a holding can be read from several documents (its own and linked ones) and one reading must not erase another's rows.
      const keep = placed.map(item => item.rowKey);
      const removed = (await db.run(`DELETE FROM ${TABLE} WHERE household_id = ? AND holding_id = ? AND source = 'document' AND document_id = ? AND state = 'read'
        AND NOT (row_key = ANY(CAST(? AS text[])))`, [householdId, holdingId, documentId, keep])).changes;

      const rows = [];
      for (const { member, rowKey, existing } of placed) {
        if (existing && existing.state !== 'read') {
          let revision = existing.revision;
          if (existing.source === 'document' && existing.printed_name_enc !== null) {
            const stored = this.#dto(existing).listedConditions;
            if (listingReplaces(stored, member.listedConditions)) {
              await db.run(`UPDATE ${TABLE} SET listed_conditions_enc = ?, conditions_answered_at = NULL, revision = revision + 1, updated_at = ? WHERE id = ?`,
                [this.crypto.sealJson(TABLE, 'listed_conditions_enc', existing.id, member.listedConditions), at, existing.id]);
              revision += 1;
            }
          }
          rows.push({ id: existing.id, rowKey: existing.row_key, state: existing.state, revision });
          continue;
        }
        if (existing && this.#sameReading(existing, member, documentId, consentGrantId)) { rows.push({ id: existing.id, rowKey: existing.row_key, state: 'read', revision: existing.revision }); continue; }
        const rowId = existing?.id ?? `hmem-${randomUUID()}`;
        const sealed = [
          this.crypto.sealJson(TABLE, 'printed_name_enc', rowId, member.printedName),
          this.crypto.sealJson(TABLE, 'listed_conditions_enc', rowId, member.listedConditions),
          this.crypto.sealJson(TABLE, 'insured_since_enc', rowId, member.insuredSince),
          this.crypto.sealJson(TABLE, 'age_band_enc', rowId, member.ageBand),
        ];
        if (existing) {
          // A row of the same holding and key read again from another document (or under a newer grant) follows the newest reading.
          await db.run(`UPDATE ${TABLE} SET document_id = ?, consent_grant_id = ?, printed_name_enc = ?, relation_printed = ?, listed_conditions_enc = ?, insured_since_enc = ?,
            age_band_enc = ?, page = ?, block_index = ?, revision = revision + 1, updated_at = ? WHERE id = ?`,
          [documentId, consentGrantId, sealed[0], member.relationPrinted, sealed[1], sealed[2], sealed[3], member.page, member.blockIndex, at, rowId]);
        } else {
          await db.run(`INSERT INTO ${TABLE} (id, household_id, holding_id, source, document_id, consent_grant_id, row_key, printed_name_enc, relation_printed, listed_conditions_enc,
              insured_since_enc, age_band_enc, page, block_index, state, revision, created_at, updated_at)
            VALUES (?, ?, ?, 'document', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'read', 1, ?, ?)`,
          [rowId, householdId, holdingId, documentId, consentGrantId, rowKey, sealed[0], member.relationPrinted, sealed[1], sealed[2], sealed[3], member.page, member.blockIndex, at, at]);
        }
        const written = await db.one(`SELECT id, row_key, state, revision FROM ${TABLE} WHERE id = ?`, [rowId]);
        rows.push({ id: written.id, rowKey: written.row_key, state: written.state, revision: written.revision });
      }
      return { rows, removed };
    }, { locks: [householdLock(householdId)] });
  }

  // The owner of the household, for every read and write of this store: the rows name family members, children included, and say which conditions they have.
  async #owner(householdId, adultId, { write }) {
    const role = await requirePerson(this.households, householdId, adultId, { write });
    if (role.role !== 'owner') fail('GUARDIAN_REQUIRED', 'Only the household owner can use the people on a policy.', 403);
  }

  /** The members of a holding, sealed values opened. Another household's holding answers the same 404 as a missing one. */
  async list({ householdId, adultId, holdingId }) {
    str(holdingId, 'holdingId');
    await this.#owner(householdId, adultId, { write: false });
    const holding = await this.database.one('SELECT id FROM policy_holdings WHERE id = ? AND household_id = ?', [holdingId, householdId]);
    if (!holding) holdingNotFound();
    const rows = await this.database.many(`SELECT * FROM ${TABLE} WHERE household_id = ? AND holding_id = ? ORDER BY page NULLS LAST, block_index NULLS LAST, created_at, id LIMIT ?`,
      [householdId, holdingId, LIST_LIMIT + 1]);
    return { members: rows.slice(0, LIST_LIMIT).map(row => this.#dto(row)), truncated: rows.length > LIST_LIMIT };
  }

  /**
   * The owner decides one row: `confirmed` (linked to a household member, with the member's relation to the owner) or `not_on_policy`.
   * `ifMatch` is the revision the caller saw; a different current revision answers REVISION_CONFLICT.
   */
  async confirm({ householdId, adultId, holdingId, rowId, memberId = null, relationToOwner = null, state, ifMatch = null }) {
    str(holdingId, 'holdingId');
    str(rowId, 'rowId');
    if (!CONFIRM_STATES.includes(state)) invalid('state is invalid.');
    if (relationToOwner !== null && !MEMBER_RELATIONSHIPS.includes(relationToOwner)) invalid('relationToOwner is invalid.');
    if (ifMatch !== null && !Number.isInteger(ifMatch)) invalid('ifMatch is invalid.');
    // An owner-added row keeps its member link (the row CHECK needs it), so not_on_policy never clears it.
    if (state === 'confirmed') str(memberId, 'memberId');
    else if (memberId !== null) invalid('memberId is invalid.');
    const db = this.database;
    return db.transaction(async () => {
      await this.#owner(householdId, adultId, { write: true });
      const row = await db.one(`SELECT * FROM ${TABLE} WHERE id = ? AND household_id = ? AND holding_id = ? FOR UPDATE`, [rowId, householdId, holdingId]);
      if (!row) memberNotFound();
      if (memberId !== null) {
        const member = await db.one('SELECT id FROM household_members WHERE id = ? AND household_id = ?', [memberId, householdId]);
        if (!member) memberNotFound();
      }
      if (ifMatch !== null && ifMatch !== row.revision) fail('REVISION_CONFLICT', 'This was changed elsewhere. Reload and try again.', 409);
      const at = this.clock().toISOString();
      await db.run(`UPDATE ${TABLE} SET state = ?, member_id = COALESCE(CAST(? AS text), member_id), relation_to_owner = ?, revision = revision + 1, updated_at = ? WHERE id = ?`,
        [state, memberId, relationToOwner, at, row.id]);
      // RM2.3: the band read from the document fills the linked member's empty age band on confirm. It never overwrites a band
      // or a date of birth the person set, never writes another adult's own row, and never gives a minor band to an adult row or
      // to a row that holds contact details (owner decision D5). Only the band moves; a date of birth was never stored.
      // FOR LEGAL REVIEW: the copied band is the owner's confirmed household data under profile_intake. It is erased with the member
      // and the household, not when the reading grant or the document is withdrawn (as a dependent created from a printed name).
      // Also for legal review: (a) the band lands in the plaintext household_members.age_band column (as a band the person sets);
      // (b) the household row keeps no mark that the band came from a document; (c) a child's band keeps flowing to household
      // memory after the reading grant is withdrawn.
      // Only a row that moves into 'confirmed' copies: a re-confirm never refills a band the owner cleared.
      let ageBandCopied = false;
      if (state === 'confirmed' && row.state !== 'confirmed' && row.source === 'document') {
        const ageBand = this.crypto.openJson(TABLE, 'age_band_enc', row.id, row.age_band_enc);
        if (AGE_BANDS.includes(ageBand)) {
          const member = await db.one('SELECT member_kind, adult_user_id, date_of_birth, mobile_ciphertext, email_ciphertext FROM household_members WHERE id = ? AND household_id = ?', [memberId, householdId]);
          const minor = UNDER_18_BANDS.includes(ageBand);
          const allowed = member && member.date_of_birth === null && (member.adult_user_id === null || member.adult_user_id === adultId)
            && !(minor && (member.member_kind === 'adult' || member.mobile_ciphertext !== null || member.email_ciphertext !== null));
          if (allowed) {
            ageBandCopied = (await db.run('UPDATE household_members SET age_band = ?, revision = revision + 1, updated_at = ? WHERE id = ? AND household_id = ? AND age_band IS NULL',
              [ageBand, at, memberId, householdId])).changes === 1;
          }
        }
      }
      await this.audit?.append({ householdId, actorType: 'adult_user', actorId: adultId, action: 'holding_member.decided', resourceType: 'holding_member', resourceId: row.id, payload: { state } });
      if (ageBandCopied) await this.audit?.append({ householdId, actorType: 'adult_user', actorId: adultId, action: 'household_member.updated', resourceType: 'household_member', resourceId: memberId, payload: { fields: ['ageBand'] } });
      return this.#dto(await db.one(`SELECT * FROM ${TABLE} WHERE id = ?`, [row.id]));
    }, { locks: [householdLock(householdId)] });
  }

  /**
   * The owner adds a person the reading missed (or the whole list when it found nobody): a row with source `owner_added` that links a
   * household member and starts `confirmed`, because the owner is the one stating it. The row key is the member id, so adding the same
   * person again is idempotent (it re-confirms the row with the new relation). Needs the owner's current profile_intake grant, held
   * FOR SHARE so a concurrent revocation waits and then erases the row.
   */
  async addOwnerAdded({ householdId, adultId, holdingId, memberId, relationToOwner, consentGrantId }) {
    str(holdingId, 'holdingId');
    str(memberId, 'memberId');
    if (!MEMBER_RELATIONSHIPS.includes(relationToOwner)) invalid('relationToOwner is invalid.');
    const db = this.database;
    const at = this.clock().toISOString();
    return db.transaction(async () => {
      await this.#owner(householdId, adultId, { write: true });
      const holding = await db.one('SELECT id FROM policy_holdings WHERE id = ? AND household_id = ?', [holdingId, householdId]);
      if (!holding) holdingNotFound();
      const member = await db.one('SELECT id FROM household_members WHERE id = ? AND household_id = ?', [memberId, householdId]);
      if (!member) memberNotFound();
      await requireGrant(db, { householdId, grantId: consentGrantId, purpose: 'profile_intake', subjectAdultId: adultId, now: at });
      await db.one('SELECT id FROM consent_grants WHERE id = ? FOR SHARE', [consentGrantId]);
      const existing = await db.one(`SELECT * FROM ${TABLE} WHERE holding_id = ? AND row_key = ? FOR UPDATE`, [holdingId, memberId]);
      if (existing) {
        await db.run(`UPDATE ${TABLE} SET state = 'confirmed', relation_to_owner = ?, revision = revision + 1, updated_at = ? WHERE id = ?`, [relationToOwner, at, existing.id]);
      } else {
        await db.run(`INSERT INTO ${TABLE} (id, household_id, holding_id, source, consent_grant_id, row_key, member_id, relation_to_owner, state, revision, created_at, updated_at)
          VALUES (?, ?, ?, 'owner_added', ?, ?, ?, ?, 'confirmed', 1, ?, ?)`, [`hmem-${randomUUID()}`, householdId, holdingId, consentGrantId, memberId, memberId, relationToOwner, at, at]);
      }
      const row = await db.one(`SELECT * FROM ${TABLE} WHERE holding_id = ? AND row_key = ?`, [holdingId, memberId]);
      await this.audit?.append({ householdId, actorType: 'adult_user', actorId: adultId, action: 'holding_member.added', resourceType: 'holding_member', resourceId: row.id, payload: { source: 'owner_added' } });
      return this.#dto(row);
    }, { locks: [householdLock(householdId)] });
  }

  /**
   * Records that a setup step was answered for one row, so "None" (no declaration) and "Not sure" (no declared_to_insurer) still finish
   * the step. `step` is `conditions` or `insurer_check`. Only a confirmed row can be marked.
   */
  async markSetupAnswered({ householdId, adultId, holdingId, rowId, step }) {
    str(holdingId, 'holdingId');
    str(rowId, 'rowId');
    const column = { conditions: 'conditions_answered_at', insurer_check: 'insurer_check_answered_at' }[step];
    if (!column) invalid('step is invalid.');
    const db = this.database;
    const at = this.clock().toISOString();
    return db.transaction(async () => {
      await this.#owner(householdId, adultId, { write: true });
      const row = await db.one(`SELECT * FROM ${TABLE} WHERE id = ? AND household_id = ? AND holding_id = ? FOR UPDATE`, [rowId, householdId, holdingId]);
      if (!row || row.state !== 'confirmed') memberNotFound();
      await db.run(`UPDATE ${TABLE} SET ${column} = ?, revision = revision + 1, updated_at = ? WHERE id = ?`, [at, at, row.id]);
      return this.#dto(await db.one(`SELECT * FROM ${TABLE} WHERE id = ?`, [row.id]));
    }, { locks: [householdLock(householdId)] });
  }

  /**
   * Opens the declared-conditions step again for one confirmed row the owner already answered, so the owner can review, edit and add.
   * It clears `conditions_answered_at` and raises the row revision; no consent is written because nothing is collected. A row that is not
   * confirmed, or was never answered, answers SETUP_STEP_INVALID and nothing is written.
   */
  async reopenConditions({ householdId, adultId, holdingId, rowId }) {
    str(holdingId, 'holdingId');
    str(rowId, 'rowId');
    const db = this.database;
    const at = this.clock().toISOString();
    return db.transaction(async () => {
      await this.#owner(householdId, adultId, { write: true });
      const row = await db.one(`SELECT * FROM ${TABLE} WHERE id = ? AND household_id = ? AND holding_id = ? FOR UPDATE`, [rowId, householdId, holdingId]);
      if (!row) memberNotFound();
      if (row.state !== 'confirmed' || row.conditions_answered_at === null) fail('SETUP_STEP_INVALID', 'That step cannot be reopened.', 409);
      await db.run(`UPDATE ${TABLE} SET conditions_answered_at = NULL, revision = revision + 1, updated_at = ? WHERE id = ?`, [at, row.id]);
      return this.#dto(await db.one(`SELECT * FROM ${TABLE} WHERE id = ?`, [row.id]));
    }, { locks: [householdLock(householdId)] });
  }
}
