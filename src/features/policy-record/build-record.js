// Policy record builder (TPR S2, W4): one pure, frozen, typed view of a holding built from its stored readings (household memory rows),
// its members and its product terms. It exists so that the answer, digest and review work (W5, W7) read one record instead of five
// stores. Pure: no I/O, no clock, no random, no logging, no model call. It never mutates its input (every value is cloned first), and
// nothing in production calls it yet (tests only).
//
// What the record never carries: declaration-family answers (claim answers, listed disputes, declared conditions), a scoped reading
// whose scope is outside the closed list (record-scope.js; a member position is never a fact), a printed member name, or raw condition
// text.
import { getPolicyFactKey, SOURCE_TIERS, SI_BASIS_VALUES, ADDON_SLUG } from '../../contracts/policy-facts.js';
import { FACT_KEY_TO_TERM_FAMILY, termKeyFor, isTermKey } from '../../contracts/policy-terms.js';
import { resolveSlot } from '../insurance-rules/collate.js';
import { isRecordScope } from './record-scope.js';

export const POLICY_RECORD_VERSION = 'policy-record/v1';

const invalidInput = () => Object.assign(new Error('The record input is invalid.'), { code: 'POLICY_RECORD_INPUT_INVALID' });

function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

const compare = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const clone = value => (value === undefined ? null : structuredClone(value));
// A holding fact carries a value only when its status is one the record may state.
const STATED = new Set(['extracted_unverified', 'user_confirmed', 'reviewed_reference']);
const CONTROL_CHARACTER = /[\u0000-\u001f]/;

function isMalformed(row) {
  return row === null || typeof row !== 'object' || typeof row.id !== 'string' || typeof row.factKey !== 'string' || typeof row.scopeKey !== 'string'
    || !SOURCE_TIERS.includes(row.tier);
}

// One tier of a slot as the resolver reads it. The value and alternatives are fresh clones, so the output shares nothing with the input.
const tierRow = row => (row ? {
  id: row.id, status: row.status, value: clone(row.value), alternatives: clone(row.alternatives ?? []), captureMethod: row.captureMethod ?? null,
  resolvesFactIds: clone(row.resolvesFactIds ?? []),
} : null);

// Where the policy's own document prints a slot's value, or null. A citation is attached only when the answer value is exactly what
// that one own-PDF reading says: a conflict, an unconfirmed status mismatch or another source's value must never borrow its page.
function printedPlaceOf(resolved, own) {
  if (!own || resolved.status === 'conflicting' || own.status !== 'extracted_unverified' || !resolved.sourceIds.includes(own.id)) return null;
  if (JSON.stringify(own.value) !== JSON.stringify(resolved.value)) return null;
  const { place } = own;
  if (place === null || typeof place !== 'object' || !Number.isInteger(place.page) || place.page < 1) return null;
  return {
    page: place.page,
    quote: typeof place.quote === 'string' && place.quote !== '' ? place.quote : null,
    documentId: typeof place.documentId === 'string' ? place.documentId : null,
  };
}

function readHoldingFacts(scheduleEntries, counts) {
  const unscoped = new Map(scheduleEntries.filter(item => item.scopeKey === '').map(item => [item.factKey, item]));
  // Returns { status, value } where value is set only for a stated status and a value that passes `parse`; a failing value counts once.
  const field = (factKey, parse) => {
    const found = unscoped.get(factKey);
    if (!found) return { status: 'unknown', value: null };
    if (!STATED.has(found.status)) return { status: found.status, value: null };
    const parsed = parse(found.value);
    if (parsed === undefined) { counts.invalidHoldingValues += 1; return { status: found.status, value: null }; }
    return { status: found.status, value: parsed };
  };
  return {
    planVariant: field('plan_variant', value => {
      const text = typeof value?.text === 'string' ? value.text.trim() : '';
      return text.length >= 1 && text.length <= 60 && !CONTROL_CHARACTER.test(text) ? text : undefined;
    }),
    siBasis: field('si_basis', value => (SI_BASIS_VALUES.includes(value?.value) ? value.value : undefined)),
    addOnsSectionRead: field('addons_section_read', value => (typeof value?.value === 'boolean' ? value.value : undefined)),
    addOnsOpted: field('addons_opted', value => {
      if (typeof value?.text !== 'string') return undefined;
      const text = value.text.trim();
      if (text === 'none') return [];
      const parts = text.split(',').map(part => part.trim());
      if (!parts.every(part => ADDON_SLUG.test(part))) return undefined;
      return [...new Set(parts)].sort(compare);
    }),
  };
}

// Every field is cloned: the record is deep-frozen, and a caller-owned object must never be frozen through it.
const memberView = member => {
  const pick = value => clone(value);
  return {
    id: member.id, memberId: pick(member.memberId), state: pick(member.state), source: pick(member.source), relationPrinted: pick(member.relationPrinted),
    relationToOwner: pick(member.relationToOwner), insuredSince: pick(member.insuredSince), ageBand: pick(member.ageBand),
    listedConditionIds: Array.isArray(member.listedConditions?.ids) ? clone(member.listedConditions.ids) : null, page: pick(member.page),
  };
};

/**
 * Builds the record of one holding. `memoryFacts` are current household memory rows ({ id, factKey, scopeKey, tier, status, value,
 * alternatives, captureMethod, resolvesFactIds }); `members` are holding member rows; `productTerms` is the product term read of the
 * holding's insurer wording, or null. Returns a deep-frozen PolicyRecord; throws POLICY_RECORD_INPUT_INVALID for a bad holding or row list.
 */
export function buildPolicyRecord({ holding, memoryFacts = [], members = [], productTerms = null } = {}) {
  if (holding === null || typeof holding !== 'object' || typeof holding.id !== 'string' || !Array.isArray(memoryFacts)) throw invalidInput();
  const counts = {
    slots: 0, malformedRows: 0, unknownKeySkipped: 0, declarationSkipped: 0, scopesDropped: 0, duplicateRows: 0, unknownStatusSkipped: 0,
    invalidHoldingValues: 0, unknownTermSkipped: 0, malformedMembers: 0,
    foreignHoldingSkipped: 0, memberScopedSkipped: 0,
  };

  // slot -> tier -> the row with the smallest id (a stable pick, so the same input always gives the same record).
  const slots = new Map();
  for (const row of memoryFacts) {
    if (isMalformed(row)) { counts.malformedRows += 1; continue; }
    // A row without the holding field (current-memory readers) is kept; an explicit other or household-level holding is not this policy's.
    if (row.holdingId === null || (typeof row.holdingId === 'string' && row.holdingId !== holding.id)) { counts.foreignHoldingSkipped += 1; continue; }
    if (!getPolicyFactKey(row.factKey)) { counts.unknownKeySkipped += 1; continue; }
    if (FACT_KEY_TO_TERM_FAMILY[row.factKey] === 'declaration') { counts.declarationSkipped += 1; continue; }
    // A reading about one person must never read as the policy's own.
    if (typeof row.memberId === 'string') { counts.memberScopedSkipped += 1; continue; }
    if (!isRecordScope(row.factKey, row.scopeKey)) { counts.scopesDropped += 1; continue; }
    const slotId = `${row.factKey}\u0000${row.scopeKey}`;
    if (!slots.has(slotId)) slots.set(slotId, { factKey: row.factKey, scopeKey: row.scopeKey, tiers: new Map() });
    const { tiers } = slots.get(slotId);
    const kept = tiers.get(row.tier);
    if (kept) counts.duplicateRows += 1;
    if (!kept || row.id < kept.id) tiers.set(row.tier, row);
  }

  const schedule = [];
  for (const slot of slots.values()) {
    const resolved = resolveSlot({
      factKey: slot.factKey, own: tierRow(slot.tiers.get('own_pdf')), ida: tierRow(slot.tiers.get('ida_wording')), declaration: tierRow(slot.tiers.get('user_declaration')),
    });
    if (resolved.status === 'unknown') { counts.unknownStatusSkipped += 1; continue; }
    const registryEntry = getPolicyFactKey(slot.factKey);
    schedule.push({
      factKey: slot.factKey, scopeKey: slot.scopeKey, family: FACT_KEY_TO_TERM_FAMILY[slot.factKey], termKey: termKeyFor(slot.factKey, slot.scopeKey)?.termKey ?? null,
      factClass: registryEntry.factClass, valueType: registryEntry.type, unit: registryEntry.unit, status: resolved.status, value: resolved.value,
      sourceTier: resolved.sourceTier, sourceIds: [...resolved.sourceIds], alternatives: [...resolved.alternatives], checkWithInsurer: resolved.checkWithInsurer,
      citation: printedPlaceOf(resolved, slot.tiers.get('own_pdf')),
    });
  }
  schedule.sort((left, right) => compare(left.factKey, right.factKey) || compare(left.scopeKey, right.scopeKey));
  counts.slots = schedule.length;

  const holdingFacts = readHoldingFacts(schedule, counts);

  const memberList = [];
  for (const member of Array.isArray(members) ? members : []) {
    if (!member || typeof member.id !== 'string' || member.id === '') counts.malformedMembers += 1;
    else if (typeof member.holdingId === 'string' && member.holdingId !== holding.id) counts.foreignHoldingSkipped += 1;
    else memberList.push(memberView(member));
  }

  let product = { linked: false, fssVersionId: null, catalogueVersion: null, truncated: false, terms: [] };
  if (productTerms !== null && typeof productTerms === 'object') {
    const truncated = productTerms.truncated === true;
    const terms = [];
    if (!truncated) {
      for (const term of Array.isArray(productTerms.terms) ? productTerms.terms : []) {
        if (!isTermKey(term?.termKey)) { counts.unknownTermSkipped += 1; continue; }
        terms.push({
          termKey: term.termKey, source: clone(term.source), trust: clone(term.trust), plainAnswer: clone(term.plainAnswer), status: clone(term.status), value: clone(term.value),
          conditions: clone(term.conditions), exceptions: clone(term.exceptions), scopeNote: clone(term.scopeNote), citation: clone(term.citation),
        });
      }
      terms.sort((left, right) => compare(left.termKey, right.termKey));
    }
    product = {
      linked: true, fssVersionId: clone(productTerms.fssVersionId), catalogueVersion: clone(productTerms.catalogueVersion), truncated, terms,
      // W3e option (b): clauses the policy prints in the IRDAI standard words ride along as plain data; they never become a term here.
      standardClauses: Array.isArray(productTerms.standardClauses) ? clone(productTerms.standardClauses) : [],
    };
  }

  return deepFreeze({
    recordVersion: POLICY_RECORD_VERSION, holdingId: clone(holding.id), policyId: clone(holding.policyId), documentId: clone(holding.documentId),
    complete: product.truncated === false, schedule, holdingFacts, members: memberList, product, counts,
  });
}
