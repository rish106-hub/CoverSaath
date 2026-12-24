import { CHAT_ANSWER_FALLBACKS, CHAT_DECLINE_KINDS } from '../../contracts/chat.js';
import { CHAT_SCHEMA_FIELDS } from '../../features/ai-analysis/gateway-contract.js';

// How a chat turn ended, as one closed kind (and a closed detail), computed once when the assistant turn is stored (migration 080).
// Pure and free of I/O so the same rule can be proven without a database. The first matching rule wins, so a decline is never
// counted as a model failure and a guard drop is never counted as a model_unknown.
export function turnOutcome({ declineKind = null, guardReleased = true, model = null, modelStatus = null, status = null } = {}) {
  const outcome = classify({ declineKind, guardReleased, model, modelStatus, status });
  // The database repeats these sets in CHECK constraints; failing here keeps a drift from reaching the insert.
  if (!CHAT_ANSWER_FALLBACKS.includes(outcome.kind)) throw new TypeError('Unknown chat fallback kind.');
  if (outcome.kind === 'decline' && !CHAT_DECLINE_KINDS.includes(outcome.detail)) throw new TypeError('Unknown chat decline kind.');
  return Object.freeze(outcome);
}

function classify({ declineKind, guardReleased, model, modelStatus, status }) {
  if (declineKind !== null) return { kind: 'decline', detail: declineKind };
  if (guardReleased === false) return { kind: 'guard_dropped', detail: null };
  if (modelStatus === 'model_unknown' && (model?.calls ?? 0) > 0) return { kind: 'model_unknown', detail: null };
  if (model?.failed === 'invalid_schema' || model?.errorCode === 'invalid_schema') return { kind: 'invalid_schema', detail: CHAT_SCHEMA_FIELDS.includes(model.schemaField) ? model.schemaField : null };
  if (modelStatus === 'no_citation' || model?.failed === 'off_topic_citation' || model?.failed === 'cross_holding_citation') return { kind: 'model_uncited', detail: null };
  if (typeof model?.failed === 'string') return { kind: 'model_error', detail: null };
  if (status === 'unknown') return { kind: 'not_found', detail: null };
  return { kind: 'none', detail: null };
}
