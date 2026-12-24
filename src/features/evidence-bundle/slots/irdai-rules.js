// The irdai_rules slot: regulator limits and regulator-standard exclusion clauses relevant to the question. Every item is a cited
// note only and never decides a claim. FOR LEGAL REVIEW.
import { REGULATOR_RELATED_KEYS } from '../../../contracts/policy-terms.js';
import { IRDAI_PROCESS_RULES } from '../../policy-record/product-read/irdai-process-rules.js';
import { citationOf, gapOf, itemOf } from '../item.js';

const SLOT = 'irdai_rules';
const TOPIC_BY_TERM_KEY = {
  'admin.free_look': 'free_look', 'admin.grace': 'grace_period', 'admin.portability': 'portability', 'admin.cashless': 'cashless',
  'admin.moratorium': 'moratorium',
};
const TRUST = 'regulator_standard';

const ruleItems = termKeys => {
  const topics = termKeys.filter(key => Object.hasOwn(TOPIC_BY_TERM_KEY, key)).map(key => TOPIC_BY_TERM_KEY[key]);
  return Object.values(IRDAI_PROCESS_RULES).filter(rule => topics.includes(rule.topic)).map(rule => itemOf({
    slot: SLOT, sourceKind: 'irdai_rule', holdingId: null, key: rule.id,
    value: { kind: rule.unit, n: rule.value, unit: rule.unit, per: null },
    conditions: [rule.sense, rule.appliesWhen, `starts from ${rule.startsFrom}`],
    provenance: { source: `${rule.source}, ${rule.paragraph}`, year: rule.year }, trust: TRUST,
  }));
};

export function irdaiRulesSlot({ ask, holdings }) {
  const items = ruleItems(ask.termKeys);
  const gaps = [];
  const isAsked = termKey => ask.factKeys.includes('clause_exclusion') || ask.termKeys.includes(termKey)
    || (REGULATOR_RELATED_KEYS[termKey] ?? []).some(related => ask.termKeys.includes(related));
  for (const { holdingId, product } of holdings) {
    for (const clause of product?.standardClauses ?? []) {
      if (!isAsked(clause.termKey)) continue;
      const provenance = citationOf(clause.pageNumber, clause.quote);
      if (provenance === null) {
        gaps.push(gapOf(SLOT, holdingId, clause.termKey, 'uncited'));
        continue;
      }
      items.push(itemOf({
        slot: SLOT, sourceKind: 'irdai_rule', holdingId, key: clause.termKey, status: 'not_covered',
        value: { kind: 'none', n: null, unit: 'none', per: null }, provenance, trust: TRUST,
      }));
    }
  }
  if (items.length === 0 && gaps.length === 0) gaps.push(gapOf(SLOT, null, null, 'not_on_topic'));
  return { items, gaps };
}
