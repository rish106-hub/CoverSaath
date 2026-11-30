// Policy-members relation map: turns the relationship word printed on a policy schedule into the closed
// member-relationships enum (src/contracts/member-relationships.js). Pure and deterministic; no model decides a relation.
// Why it exists: schedules print Wife, Husband, Patni, Beta, Proposer and similar words that the enum lacks, and a wrong
// relation breaks every later member answer. A relation printed relative to the proposer is kept as printed; mapping to
// the account owner happens later (T2.2).
import { MEMBER_RELATIONSHIPS } from '../../contracts/member-relationships.js';

const RELATION_BY_WORD = new Map([
  ['self', 'self'], ['proposer', 'self'], ['policyholder', 'self'], ['policy holder', 'self'],
  ['spouse', 'spouse'], ['wife', 'spouse'], ['husband', 'spouse'], ['patni', 'spouse'], ['pati', 'spouse'],
  ['son', 'son'], ['beta', 'son'],
  ['daughter', 'daughter'], ['beti', 'daughter'],
  ['mother', 'mother'], ['father', 'father'],
  ['brother', 'sibling'], ['sister', 'sibling'], ['sibling', 'sibling'],
  ['father in law', 'in_law'], ['mother in law', 'in_law'], ['son in law', 'in_law'], ['daughter in law', 'in_law'],
  // Printed words that are real relations but have no enum value of their own. Listed so a headerless continuation row
  // with "Grandmother" is still recognised as a member row; the enum value is `other`, the setup step asks the owner.
  ['child', 'other'], ['parent', 'other'], ['dependent', 'other'],
  ['grandfather', 'other'], ['grandmother', 'other'], ['grandson', 'other'], ['granddaughter', 'other'],
  ['brother in law', 'other'], ['sister in law', 'other'], ['nephew', 'other'], ['niece', 'other'],
  ['uncle', 'other'], ['aunt', 'other'], ['parents', 'other'], ['children', 'other'],
]);

export function normalizeRelationWord(printed) {
  return String(printed ?? '').toLowerCase().replace(/['’]/g, '').replace(/[^a-z]+/g, ' ').trim();
}

// "Self (Proposer)" or "Son / Beta" print two words; each part is tried, the first one with a specific value wins.
function candidateParts(printed) {
  const whole = normalizeRelationWord(printed);
  const parts = String(printed ?? '').split(/[/(),]/).map(normalizeRelationWord).filter(Boolean);
  return [...new Set([whole, ...parts])].filter(Boolean);
}

export function isKnownRelationWord(printed) {
  return candidateParts(printed).some(part => RELATION_BY_WORD.has(part));
}

export function mapPrintedRelation(printed) {
  const values = candidateParts(printed).filter(part => RELATION_BY_WORD.has(part)).map(part => RELATION_BY_WORD.get(part));
  const relation = values.find(value => value !== 'other') ?? 'other';
  return MEMBER_RELATIONSHIPS.includes(relation) ? relation : 'other';
}
