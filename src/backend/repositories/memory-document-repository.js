import { resolveColumnCrypto } from '../security/column-crypto.js';
import { ERASED_NAME } from '../../contracts/data-lifecycle.js';

// Read-only lookups for the rendered memory document (services/memory-document.js). Nothing here writes, so no new table, no new erasure
// path and no migration: the document is rendered on demand from rows that already have their own erasure paths (ADR 0032, ADR 0013).
// Every query is scoped to the household id the service proved. Sealed columns are opened here for the owning household's own response.

const clean = value => String(value).replace(/[\r\n[\]]+/g, ' ').trim();

export class MemoryDocumentRepository {
  constructor(database, options = {}) {
    if (!database) throw new TypeError('A database is required.');
    this.database = database;
    this.crypto = resolveColumnCrypto(options);
  }

  /** The policy of a holding: { policyNumberMasked, policyVersion, policyKind } (opened), or null. */
  async policyOf({ householdId, policyId }) {
    if (!policyId) return null;
    const row = await this.database.one('SELECT * FROM policies WHERE id = ? AND household_id = ?', [policyId, householdId]);
    if (!row) return null;
    const opened = this.crypto.openRow('policies', row, ['policy_number_masked', 'policy_version']);
    return Object.freeze({ policyNumberMasked: opened.policy_number_masked ?? null, policyVersion: opened.policy_version ?? null, policyKind: row.policy_kind });
  }

  /** Map page id -> { pageNumber, documentKind } for pages of the household's documents. */
  async pages({ householdId, pageIds }) {
    const ids = [...new Set(pageIds.filter(Boolean))];
    if (ids.length === 0) return new Map();
    const rows = await this.database.many(`SELECT page.id, page.page_number, document.document_kind FROM source_pages page
      JOIN document_uploads document ON document.id = page.document_upload_id
      WHERE document.household_id = ? AND page.id = ANY(CAST(? AS text[]))`, [householdId, ids]);
    return new Map(rows.map(row => [row.id, Object.freeze({ pageNumber: Number(row.page_number), documentKind: row.document_kind })]));
  }

  /** Map memory fact id -> { clauseId, clauseLabel } for facts that cite a policy clause (household scoped). */
  async clausesOf({ householdId, factIds }) {
    const ids = [...new Set(factIds.filter(Boolean))];
    if (ids.length === 0) return new Map();
    const rows = await this.database.many(`SELECT fact.id AS fact_id, clause.id AS clause_id, clause.title FROM household_memory_facts fact
      JOIN policy_clauses clause ON clause.id = fact.policy_clause_id AND clause.household_id = fact.household_id
      WHERE fact.household_id = ? AND fact.id = ANY(CAST(? AS text[]))`, [householdId, ids]);
    return new Map(rows.map(row => [row.fact_id, Object.freeze({ clauseId: row.clause_id, clauseLabel: clean(row.title || row.clause_id) })]));
  }

  /**
   * People covered by the holding, opened. Erased members are left out. Sources, in order:
   *   1. the legacy policy_members of the holding's policy;
   *   2. the holding's holding_members rows (migration 076) of the same policy: only people the owner decided are covered, by the same rule as
   *      coveredMemberIds (`confirmed`, or owner-added and not `not_on_policy`). A `read` row (as printed, not yet checked by the owner) and a
   *      `not_on_policy` row are left out, so an undecided or rejected name never reaches the memory document or the chat.
   * A member present in both sources is listed once, with the holding_members detail added. With neither source and no holding_members row at all (a legacy holding), every member of the household; a holding whose rows are all undecided or rejected lists nobody.
   * The policy is the only key the callers hold, so holding_members is reached through policy_holdings.policy_id, household-scoped.
   * [{ id, name, relationship, kind, state, sourcePageId, ageBand, conditions, page, confirmed }]
   * `state` is null only for the fallback "every household member" rows. `conditions` (listed on the schedule) and `page` are null when the
   * legacy path alone knows the member. The printed name and listed conditions are sealed; they are opened here and nowhere else.
   */
  async members({ householdId, policyId }) {
    const legacy = policyId ? await this.database.many(`SELECT member.*, link.membership_state, link.source_page_id FROM policy_members link
      JOIN household_members member ON member.id = link.household_member_id
      JOIN policies policy ON policy.id = link.policy_id
      WHERE policy.household_id = ? AND member.household_id = ? AND link.policy_id = ? ORDER BY member.created_at, member.id LIMIT 50`, [householdId, householdId, policyId]) : [];
    const held = policyId ? await this.database.many(`SELECT slot.*, member.display_name AS member_display_name, member.relationship_label AS member_relationship_label,
        member.member_kind AS member_kind, member.age_band AS member_age_band, member.id AS linked_member_id
      FROM holding_members slot
      JOIN policy_holdings holding ON holding.id = slot.holding_id AND holding.household_id = slot.household_id
      LEFT JOIN household_members member ON member.id = slot.member_id AND member.household_id = slot.household_id
      WHERE slot.household_id = ? AND holding.policy_id = ?
        AND (slot.state = 'confirmed' OR (slot.source = 'owner_added' AND slot.state <> 'not_on_policy'))
      ORDER BY slot.page NULLS LAST, slot.block_index NULLS LAST, slot.created_at, slot.id LIMIT 50`, [householdId, policyId]) : [];

    // The fallback to "every household member" is for legacy holdings that never had holding_members rows. A holding that has rows but
    // none confirmed has an unknown cover list, never everyone (same rule as coveredMemberIds).
    const anyHeldRow = policyId ? await this.database.one(`SELECT 1 AS found FROM holding_members slot
      JOIN policy_holdings holding ON holding.id = slot.holding_id AND holding.household_id = slot.household_id
      WHERE slot.household_id = ? AND holding.policy_id = ? LIMIT 1`, [householdId, policyId]) : null;

    // The page behind a document row, as the source_pages id the service already knows how to cite.
    const documentIds = [...new Set(held.map(slot => slot.document_id).filter(Boolean))];
    const pageRows = documentIds.length === 0 ? [] : await this.database.many(`SELECT page.id, page.document_upload_id, page.page_number FROM source_pages page
      JOIN document_uploads document ON document.id = page.document_upload_id
      WHERE document.household_id = ? AND page.document_upload_id = ANY(CAST(? AS text[]))`, [householdId, documentIds]);
    const pageId = slot => pageRows.find(page => page.document_upload_id === slot.document_id && Number(page.page_number) === slot.page)?.id ?? null;

    const byMember = new Map();
    const detailOf = slot => {
      const listed = this.crypto.openJson('holding_members', 'listed_conditions_enc', slot.id, slot.listed_conditions_enc);
      return { conditions: listed?.raw?.length ? listed.raw : null, page: slot.page ?? null, sourcePageId: pageId(slot), printedName: slot.printed_name_enc ? this.crypto.openJson('holding_members', 'printed_name_enc', slot.id, slot.printed_name_enc) : null };
    };
    const covered = legacy.map(row => {
      const opened = this.crypto.openRow('household_members', row, ['display_name', 'relationship_label']);
      const entry = { id: row.id, name: opened.display_name, relationship: opened.relationship_label ?? null, kind: row.member_kind, state: row.membership_state, sourcePageId: row.source_page_id ?? null, ageBand: row.age_band ?? null, conditions: null, page: null, confirmed: true };
      byMember.set(row.id, entry);
      return entry;
    });
    for (const slot of held) {
      const detail = detailOf(slot);
      if (slot.linked_member_id) {
        const linked = byMember.get(slot.linked_member_id);
        if (linked) { // already listed by the legacy path: add what the schedule printed
          linked.conditions = linked.conditions ?? detail.conditions;
          linked.page = linked.page ?? detail.page;
          linked.sourcePageId = linked.sourcePageId ?? detail.sourcePageId;
          continue;
        }
        const opened = this.crypto.openRow('household_members', { id: slot.linked_member_id, display_name: slot.member_display_name, relationship_label: slot.member_relationship_label }, ['display_name', 'relationship_label']);
        const entry = { id: slot.linked_member_id, name: opened.display_name, relationship: opened.relationship_label ?? slot.relation_to_owner ?? slot.relation_printed ?? null, kind: slot.member_kind, state: slot.state, sourcePageId: detail.sourcePageId, ageBand: slot.member_age_band ?? null, conditions: detail.conditions, page: detail.page, confirmed: slot.state !== 'read' };
        byMember.set(entry.id, entry);
        covered.push(entry);
      } else {
        // A row the owner has not linked to a household member yet: shown as printed, labelled unconfirmed.
        covered.push({ id: slot.id, name: detail.printedName, relationship: slot.relation_printed ?? null, kind: 'policyholder', state: 'unconfirmed', sourcePageId: detail.sourcePageId, ageBand: null, conditions: detail.conditions, page: detail.page, confirmed: false });
      }
    }
    const rows = covered.length > 0 ? covered : anyHeldRow ? [] : (await this.database.many(
      'SELECT member.*, NULL AS membership_state, NULL AS source_page_id FROM household_members member WHERE member.household_id = ? ORDER BY member.created_at, member.id LIMIT 50', [householdId])).map(row => {
      const opened = this.crypto.openRow('household_members', row, ['display_name', 'relationship_label']);
      return { id: row.id, name: opened.display_name, relationship: opened.relationship_label ?? null, kind: row.member_kind, state: null, sourcePageId: null, ageBand: row.age_band ?? null, conditions: null, page: null, confirmed: false };
    });
    return rows.map(member => Object.freeze(member)).filter(member => member.name !== ERASED_NAME);
  }
}
