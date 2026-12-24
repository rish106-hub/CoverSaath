// Shadow run of the evidence bundle builders for a chat turn (EB-B2, issue #847).
//
// Why it exists: before any chat stage reads the bundle, the owner needs to see how often each slot can be filled with cited items.
// This module builds the bundle from the context the chat service already gathered and emits ONE `chat_bundle_shadow` event of closed
// codes and counts only (no ids, keys, values, quotes or message text). The chat service calls it on answered turns; nothing a user sees changes.
//
// Invariant: nothing here may change the turn. It is synchronous, never throws, never mutates its input and logs nothing itself.
import { BUNDLE_SLOTS } from '../../contracts/evidence-bundle.js';
import { bundleAskOf, buildEvidenceBundle, bundleCoverage } from '../../features/evidence-bundle/index.js';

export const CHAT_BUNDLE_SHADOW_VERSION = 'chat-bundle-shadow/v1';

export const bundleShadowEnabled = env => env?.CHAT_BUNDLE_SHADOW_ENABLED === 'true';

// Closed event field of each slot.
const SLOT_FIELD = Object.freeze({
  policy_terms: 'policyTerms', schedule_facts: 'scheduleFacts', household: 'household', insurer_process: 'insurerProcess',
  irdai_rules: 'irdaiRules', computed: 'computed', verdicts: 'verdicts', hospital_network: 'hospitalNetwork', insurer_ratios: 'insurerRatios',
});

const slotText = ({ status, reason, items }) => {
  if (status === 'not_configured') return status;
  return `${status}:${status === 'ok' ? items : reason}`;
};

const payloadOf = ({ code, holdings, coverage, ms }) => ({
  event: 'chat_bundle_shadow',
  version: CHAT_BUNDLE_SHADOW_VERSION,
  code,
  holdings,
  items: coverage?.items ?? 0,
  cited: coverage?.cited ?? 0,
  gaps: coverage ? Object.values(coverage.gaps).reduce((sum, count) => sum + count, 0) : 0,
  ...Object.fromEntries(BUNDLE_SLOTS.map(slot => [SLOT_FIELD[slot], coverage ? slotText(coverage.slots[slot]) : 'not_built'])),
  ms,
});

const holdingsOf = (context, products) => context.holdingIds.map(holdingId => ({
  holdingId,
  hasDocument: context.documents.some(document => document.holdingId === holdingId && document.own === true),
  facts: context.facts.filter(fact => fact.holdingId === holdingId),
  places: context.places,
  product: products?.get?.(holdingId) ?? null,
}));

export function runBundleShadow(args) {
  let onEvent;
  let holdingCount = 0;
  const startedMs = Date.now();
  const emit = (code, coverage = null) => {
    try {
      onEvent(payloadOf({ code, holdings: holdingCount, coverage, ms: Date.now() - startedMs }));
    } catch { /* a failing listener must not reach the turn */ }
  };
  try {
    const { env, mayReadFacts, intent, factKeys, context } = args ?? {};
    if (!bundleShadowEnabled(env) || mayReadFacts !== true) return;
    onEvent = args.onEvent;
    const holdingIds = context?.holdingIds;
    if (!Array.isArray(holdingIds) || holdingIds.length === 0) return;
    holdingCount = holdingIds.length;
    const bundle = buildEvidenceBundle({ ask: bundleAskOf({ intent, factKeys }), holdings: holdingsOf(context, args.products) });
    emit('built', bundleCoverage(bundle));
  } catch (error) {
    // onEvent is read only after the flag and the grant pass, so an earlier failure stays silent.
    emit(error?.code === 'EVIDENCE_BUNDLE_INVALID' ? 'invalid' : 'error');
  }
}
