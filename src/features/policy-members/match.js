// Policy-members matcher: links each member printed on a policy schedule to a member of the account owner's household, and
// decides the relation to the account owner. Pure and deterministic: no database, no logging, no backend import. Names are compared
// here, in code, after the caller has unsealed them; they are never searched in SQL and never logged.
// Why it exists: a printed member linked to the wrong family member makes chat answer about the wrong person ("mum's
// diabetes" answered for the mother-in-law). Every doubt therefore ends as `memberId: null`, and the setup step asks.
//
// Rules, in order of trust:
// 1. Name: casefolded token-set equality after removing honorifics. Never partial ("Sunita" is not "Sunita Verma", "Varma"
//    is not "Verma"). Two household members with the same full name are ambiguous, so neither matches.
// 2. Relation only: used only when the owner is the proposer (printed relations are relative to the proposer, so otherwise
//    they say nothing about the owner) and exactly one household member has that relation.
// 3. A household member is never assigned to two printed rows. Name claims beat relation claims; a contested relation-only
//    member is given to nobody, because telling two printed "Son" rows apart would be a guess.
import { isKnownRelationWord, mapPrintedRelation } from './relation-map.js';

const HONORIFICS = new Set(['mr', 'mrs', 'ms', 'smt', 'shri', 'master', 'miss', 'dr']);
// "other" and "in_law" are catch-all enum values: several different people share them, so they never select a member by relation.
const RELATIONS_TOO_VAGUE_TO_MATCH = new Set(['other', 'in_law']);

function nameKey(name) {
  const tokens = String(name ?? '').normalize('NFKC').toLowerCase()
    .split(/[^\p{L}\p{N}]+/u).filter(token => token && !HONORIFICS.has(token));
  return tokens.length === 0 ? null : tokens.sort().join(' ');
}

// A household list that mixes households is never trusted blindly: use the stated household, else the majority one; a tie
// means we cannot tell which is the account owner's household, so nobody is matched.
function trustedHouseholdMembers(household, householdId) {
  const members = Array.isArray(household) ? household.filter(member => member && member.memberId) : [];
  let reference = householdId ?? null;
  if (reference === null) {
    const counts = new Map();
    for (const member of members) counts.set(member.householdId, (counts.get(member.householdId) ?? 0) + 1);
    const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
    if (ranked.length === 0 || (ranked.length > 1 && ranked[0][1] === ranked[1][1])) return [];
    reference = ranked[0][0];
  }
  return members.filter(member => member.householdId === reference);
}

const byRowKey = (a, b) => (a.rowKey < b.rowKey ? -1 : a.rowKey > b.rowKey ? 1 : 0);

// printed: [{ rowKey, printedName, relationPrinted }] from extractInsuredMembers.
// household: [{ memberId, householdId, name, relationship }] with names already unsealed by the caller.
export function proposeMatches({ printed, household, ownerIsProposer, householdId = null } = {}) {
  const rows = (Array.isArray(printed) ? printed : []).filter(row => row && row.rowKey !== undefined && row.rowKey !== null)
    .slice().sort(byRowKey);
  if (rows.length === 0) return [];
  const members = trustedHouseholdMembers(household, householdId);

  const membersByName = new Map();
  for (const member of members) {
    const key = nameKey(member.name);
    if (key !== null) membersByName.set(key, [...(membersByName.get(key) ?? []), member]);
  }
  const membersByRelation = new Map();
  for (const member of members) membersByRelation.set(member.relationship, [...(membersByRelation.get(member.relationship) ?? []), member]);

  const claimed = new Set();
  const results = new Map();
  const relationOfRow = row => (ownerIsProposer === true && isKnownRelationWord(row.relationPrinted) ? mapPrintedRelation(row.relationPrinted) : null);

  // Pass 1: names. Rows are in rowKey order, so a duplicated printed name gives the member to the first row only.
  for (const row of rows) {
    const key = nameKey(row.printedName);
    const candidates = key === null ? [] : membersByName.get(key) ?? [];
    if (candidates.length === 1 && !claimed.has(candidates[0].memberId)) {
      claimed.add(candidates[0].memberId);
      results.set(row.rowKey, { memberId: candidates[0].memberId, basis: 'name' });
    }
  }

  // Pass 2: relation only, and only for rows the name pass left open.
  if (ownerIsProposer === true) {
    const wantedBy = new Map();
    const relationCandidate = new Map();
    for (const row of rows) {
      if (results.has(row.rowKey)) continue;
      const relation = relationOfRow(row);
      if (relation === null || RELATIONS_TOO_VAGUE_TO_MATCH.has(relation)) continue;
      const candidates = membersByRelation.get(relation) ?? [];
      if (candidates.length !== 1 || claimed.has(candidates[0].memberId)) continue;
      relationCandidate.set(row.rowKey, candidates[0].memberId);
      wantedBy.set(candidates[0].memberId, (wantedBy.get(candidates[0].memberId) ?? 0) + 1);
    }
    for (const [rowKey, memberId] of relationCandidate) {
      if (wantedBy.get(memberId) === 1) results.set(rowKey, { memberId, basis: 'relation' });
    }
  }

  return rows.map(row => {
    const match = results.get(row.rowKey) ?? { memberId: null, basis: 'none' };
    return { rowKey: row.rowKey, memberId: match.memberId, relationToOwner: relationOfRow(row), basis: match.basis };
  });
}
