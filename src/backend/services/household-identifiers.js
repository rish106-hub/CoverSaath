// The privacy gate's per-household redaction list: the names, dates of birth, emails and phone numbers of one household's
// people, opened here, server-side, from their sealed columns. It is handed to the gate's loader and nowhere else: no prompt builder, log
// or response ever receives it. Bounded; a household over the bound fails closed (no model call is built without the list).
// The names printed on the household's policies (holding_members, every state including not_on_policy) are opened here too, so a dependent
// printed on a schedule is masked even when nobody declared them. The returned list carries the ids of holdings with no printed member:
// the gate refuses that holding's own-PDF text (or any own-PDF text when the caller names no holding) (see markHouseholdIdentifiers in the privacy gate).

import { markHouseholdIdentifiers } from '../../features/ai-analysis/privacy-evidence-gate.js';

const MAX = 200;
const MAX_CHARS = 200;
const unavailable = () => Object.assign(new Error('Household identifiers could not be loaded.'), { code: 'KNOWN_IDENTIFIERS_UNAVAILABLE', statusCode: 503 });

export function createHouseholdIdentifierLoader({ database, columnCrypto }) {
  return async function loadKnownIdentifiers(householdId) {
    try {
      if (typeof householdId !== 'string' || householdId === '') throw unavailable();
      const members = await database.many('SELECT id, display_name, aliases, date_of_birth FROM household_members WHERE household_id = ? ORDER BY created_at, id LIMIT ?', [householdId, MAX + 1]);
      const adults = await database.many(`SELECT adult.id, adult.display_name, adult.contact_email, adult.contact_phone FROM adult_users adult
        WHERE adult.id IN (SELECT adult_user_id FROM household_members WHERE household_id = ? AND adult_user_id IS NOT NULL
          UNION SELECT adult_user_id FROM household_roles WHERE household_id = ?) ORDER BY adult.created_at, adult.id LIMIT ?`, [householdId, householdId, MAX + 1]);
      // The sealed printed-name column is never searched or filtered in SQL: rows are read whole and opened below.
      const holdings = await database.many('SELECT id FROM policy_holdings WHERE household_id = ? ORDER BY created_at, id LIMIT ?', [householdId, MAX + 1]);
      const printed = await database.many(`SELECT id, holding_id, printed_name_enc FROM holding_members WHERE household_id = ? AND source = 'document' AND printed_name_enc IS NOT NULL ORDER BY created_at, id LIMIT ?`, [householdId, MAX + 1]);
      if (members.length > MAX || adults.length > MAX || holdings.length > MAX || printed.length > MAX) throw unavailable();
      const seen = new Set();
      const out = [];
      const add = (kind, value) => {
        if (typeof value !== 'string') return;
        const trimmed = value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, MAX_CHARS).trim();
        if (trimmed === '') return;
        const key = `${kind}\u0000${trimmed.normalize('NFKC').toLowerCase()}`;
        if (seen.has(key)) return;
        seen.add(key);
        out.push({ kind, value: trimmed });
      };
      for (const member of members) {
        add('NAME', columnCrypto.open('household_members', 'display_name', member.id, member.display_name));
        add('DOB', columnCrypto.open('household_members', 'date_of_birth', member.id, member.date_of_birth));
        // WHY: the chat resolver tokenises aliases ("mummy", "Kabu") before a prompt is built; if the member list fails to load there, the gate is the
        // backstop that still removes them, so an alias never reaches a provider as a name.
        const aliases = columnCrypto.openJson('household_members', 'aliases', member.id, member.aliases);
        for (const alias of Array.isArray(aliases) ? aliases : []) if (typeof alias === 'string' && alias.trim().length >= 2) add('NAME', alias);
      }
      for (const adult of adults) {
        add('NAME', columnCrypto.open('adult_users', 'display_name', adult.id, adult.display_name));
        add('EMAIL', columnCrypto.open('adult_users', 'contact_email', adult.id, adult.contact_email));
        add('PHONE', columnCrypto.open('adult_users', 'contact_phone', adult.id, adult.contact_phone));
      }
      // Same AAD as HoldingMemberRepository#dto (table.column.rowId).
      for (const row of printed) add('NAME', columnCrypto.openJson('holding_members', 'printed_name_enc', row.id, row.printed_name_enc));
      const printedHoldings = new Set(printed.map(row => row.holding_id));
      const unreadHoldingIds = holdings.filter(row => !printedHoldings.has(row.id)).map(row => row.id);
      if (out.length > MAX) throw unavailable();
      return markHouseholdIdentifiers(out, { unreadHoldings: unreadHoldingIds.length, unreadHoldingIds });
    } catch (error) {
      throw error?.code === 'KNOWN_IDENTIFIERS_UNAVAILABLE' ? error : unavailable();
    }
  };
}
