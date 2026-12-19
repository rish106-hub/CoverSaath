// Listed-condition disputes (RM2.4, T3): when a person unticks a condition the policy schedule lists ("Mum does not have diabetes"), the
// disagreement is stored as ONE member-scoped user_declaration memory fact, never as a change to the schedule reading and never as a
// condition the person has. This module is the pure encoding of that fact: which key and scope it uses, how the disputed condition ids are
// written into its sealed value, and how they are read back. It exists so the setup service (writer) and the chat and memory readers share
// one shape and none of them re-implements it.
// Why a wrapper { value: { text }, alternatives: [] }: the pipeline reader opens `sealed.value` while the memory-fact repository returns
// the whole sealed object, so the wrapper keeps both readers consistent.
// The ids are a closed vocabulary (CONDITIONS, plus one `other:<printed words>` key per unknown listed item, #504); anything else is ignored, so a
// bad row fails closed to "no dispute". A legacy bare 'other' still reads as every unknown item (the old behaviour is kept for stored rows).
import { CONDITIONS, OTHER_CONDITION_KEY } from '../../contracts/holding-setup.js';

export const DISPUTE_FACT_KEY = 'listed_condition_disputed';
// Fixed scope key. scope_key is a plain column, so it must never carry a member or a condition (invariant 8).
export const DISPUTE_SCOPE_KEY = 'listed';
const NO_DISPUTE = 'none';
const KNOWN_IDS = new Set(CONDITIONS);
const isKnownKey = key => KNOWN_IDS.has(key) || OTHER_CONDITION_KEY.test(key);

/** The sealed value for the disputed ids; an empty list writes 'none', which supersedes an earlier dispute. */
export function encodeDisputes(ids) {
  const unique = [...new Set((Array.isArray(ids) ? ids : []).filter(isKnownKey))].sort();
  return { value: { text: unique.length > 0 ? unique.join(',') : NO_DISPUTE }, alternatives: [] };
}

/** The Set of disputed condition ids of one dispute fact (either wrapper shape). */
export function disputedIdsOf(fact) {
  const text = fact?.value?.value?.text ?? fact?.value?.text ?? fact?.text;
  if (typeof text !== 'string' || text === NO_DISPUTE) return new Set();
  return new Set(text.split(',').filter(isKnownKey));
}
