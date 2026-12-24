// Evidence bundle builders: fill the evidence-bundle/v1 contract from what is held today about the asked holdings. It exists so
// later chat stages read one cited shape instead of several sources. Pure: no I/O, clock, randomness or logging; no caller yet.
import {
  BUNDLE_FAILED_REASONS, BUNDLE_SLOTS, EVIDENCE_BUNDLE_CONTRACT, emptyEvidenceBundle, validateEvidenceBundle,
} from '../../contracts/evidence-bundle.js';
import { isPolicyFactKey } from '../../contracts/policy-facts.js';
import { isTermKey, termKeyFor } from '../../contracts/policy-terms.js';
import { insurerProcessSlot } from './slots/insurer-process.js';
import { irdaiRulesSlot } from './slots/irdai-rules.js';
import { policyTermsSlot } from './slots/policy-terms.js';
import { scheduleFactsSlot } from './slots/schedule-facts.js';

const PRODUCERS = {
  policy_terms: policyTermsSlot, schedule_facts: scheduleFactsSlot, insurer_process: insurerProcessSlot, irdai_rules: irdaiRulesSlot,
};

const deepFreeze = value => {
  if (value !== null && typeof value === 'object') Object.values(value).forEach(deepFreeze);
  return Object.freeze(value);
};
const coded = (code, message, extra = {}) => Object.assign(new Error(message), { code, ...extra });
const listOf = value => (Array.isArray(value) ? value : []);

/** The question part of a bundle: codes only, unknown and repeated keys dropped. */
export function bundleAskOf({ intent, factKeys, termKeys = [] } = {}) {
  const facts = [...new Set(listOf(factKeys).filter(isPolicyFactKey))];
  const derived = facts.map(factKey => termKeyFor(factKey, '')?.termKey).filter(Boolean);
  return deepFreeze({ intent, factKeys: facts, termKeys: [...new Set([...listOf(termKeys).filter(isTermKey), ...derived])] });
}

export function holdingFromRecord({ record, places }) {
  return {
    holdingId: record.holdingId, hasDocument: record.documentId != null, facts: record.schedule, places, product: record.product,
  };
}

const slotState = (items, gaps) => {
  if (items.length > 0) return { status: 'ok', reason: null, items };
  const failed = gaps.find(gap => BUNDLE_FAILED_REASONS.includes(gap.reason));
  return failed ? { status: 'failed', reason: failed.reason, items } : { status: 'empty', reason: gaps[0]?.reason ?? null, items };
};

const withIds = (slot, produced) => {
  const ids = produced.map((_, index) => `eb:${slot}:${index + 1}`);
  return produced.map((item, index) => {
    const { computedFrom, rule } = item.provenance;
    const provenance = computedFrom ? { computedFrom: computedFrom.map(position => ids[position]), rule } : item.provenance;
    return { id: ids[index], ...item, provenance };
  });
};

export function buildEvidenceBundle({ ask, holdings, claimRoute = null } = {}) {
  const holdingIds = listOf(holdings).map(holding => holding?.holdingId);
  if (holdingIds.length === 0 || new Set(holdingIds).size !== holdingIds.length) {
    throw coded('EVIDENCE_BUNDLE_INPUT_INVALID', 'The bundle needs at least one holding and no repeated holding.');
  }
  const empty = emptyEvidenceBundle({ question: ask, scope: { holdingIds, memberIds: [] } });
  const slots = {};
  const gaps = [];
  for (const slot of BUNDLE_SLOTS) {
    if (!Object.hasOwn(PRODUCERS, slot)) {
      slots[slot] = empty.slots[slot];
      continue;
    }
    const produced = PRODUCERS[slot]({ ask: empty.question, holdings, claimRoute });
    slots[slot] = slotState(withIds(slot, produced.items), produced.gaps);
    gaps.push(...produced.gaps);
  }
  const bundle = { contract: EVIDENCE_BUNDLE_CONTRACT, question: empty.question, scope: empty.scope, slots, gaps };
  const { ok, errors } = validateEvidenceBundle(bundle);
  if (!ok) throw coded('EVIDENCE_BUNDLE_INVALID', 'The built evidence bundle broke its contract.', { errors });
  return deepFreeze(bundle);
}

const CITED = provenance => ['quote', 'source', 'computedFrom'].some(key => Object.hasOwn(provenance, key));

/** Counts and closed codes only, safe to log: no ids, keys, values or quotes. */
export function bundleCoverage(bundle) {
  const all = BUNDLE_SLOTS.flatMap(slot => bundle.slots[slot].items);
  const gaps = {};
  for (const gap of bundle.gaps) gaps[gap.reason] = (gaps[gap.reason] ?? 0) + 1;
  return deepFreeze({
    contract: bundle.contract,
    items: all.length,
    cited: all.filter(item => CITED(item.provenance)).length,
    slots: Object.fromEntries(BUNDLE_SLOTS.map(slot => {
      const { status, reason, items } = bundle.slots[slot];
      return [slot, { status, reason, items: items.length }];
    })),
    gaps,
  });
}
