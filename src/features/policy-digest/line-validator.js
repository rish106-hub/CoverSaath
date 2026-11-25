// Policy digest line validator (ADR 0040, W2 spec B6). Pure. A model line is kept only when code can verify it: its section, topic,
// sub and ref belong to the call, its quote is verbatim from the cited source text, every number in the statement is in the quote,
// and it holds no advice, outcome promise, identifier, contact or identity label. Failures are counted per reason; nothing is repaired.
import { containsContactValue, containsIdentifier, squash } from '../chat-answer-guard/index.js';
import { ADVICE_PHRASES, OUTCOME_PROMISE_PHRASES, firstMatch } from '../chat-answer-guard/banned-phrases.js';
import { extractNumbers, isGrounded, toCanonicalValues } from '../chat-answer-guard/number-normaliser.js';
import { holdsIdentityLabel, insurerWindowBlocked } from '../../backend/services/policy-evidence-service.js';
import { POLICY_DIGEST_QUOTE_MAX as QUOTE_MAX, POLICY_DIGEST_STATEMENT_MAX as STATEMENT_MAX } from '../ai-analysis/gateway-contract.js';
import { OWN_DOCUMENT_CLAIM } from '../chat-answer-guard/own-document-claim.js';
import { sectionByKey } from './page-router.js';

// The pattern chat uses for "your policy" claims about the household's own document: one shared export (chat-answer-guard/own-document-claim.js).
export { OWN_DOCUMENT_CLAIM };
export const DROP_REASONS = Object.freeze([
  'bad_section', 'bad_topic', 'bad_sub', 'bad_ref', 'quote_length', 'quote_not_verbatim', 'number_not_in_quote',
  'advice', 'outcome_promise', 'identifier', 'contact', 'identity_label', 'statement_format', 'own_claim_on_insurer', 'duplicate',
]);

const BAD_STATEMENT_CHARS = /[[\]{}"\n\r]/;
// Placeholders such as {{PERSON_1}} are restored by the caller before validation, so a brace in a statement is always a violation.
const subsOf = entry => (entry.subs ? entry.subs.map(item => item.sub) : []);

/**
 * Checks one line. `ctx`: { sections: [{ key, topics }] of the call, sources: Map(ref -> { source, text, page, documentId?, versionId? }) }, where `text` is the UNGATED source text
 * (insurer page, own clause window, or the stored own-fact quote), tokens already restored. Returns the drop reason, or null when the line passes
 * rules 1 to 6 (duplicates are rule 7, decided by the batch).
 */
export function dropReason(line, ctx) {
  if (!line || typeof line !== 'object') return 'bad_section';
  // 1. section, topic and sub
  const callSection = ctx.sections.find(entry => entry.key === line.section);
  const known = sectionByKey(line.section);
  if (!callSection || !known) return 'bad_section';
  if (!callSection.topics.includes(line.topic) || !known.topics.includes(line.topic)) return 'bad_topic';
  if (line.sub !== null && !(subsOf(known).includes(line.sub))) return 'bad_sub';
  // 2. ref belongs to this call
  const source = ctx.sources.get(line.ref);
  if (!source || typeof source.text !== 'string') return 'bad_ref';
  // 3. quote_exact
  const quote = squash(line.quote);
  if (quote.length < 1 || quote.length > QUOTE_MAX) return 'quote_length';
  if (!squash(source.text).includes(quote)) return 'quote_not_verbatim';
  // 4. number_grounded
  const statement = typeof line.statement === 'string' ? line.statement : '';
  const pool = toCanonicalValues(extractNumbers(quote));
  for (const number of extractNumbers(statement)) if (!isGrounded(number, pool)) return 'number_not_in_quote';
  // 5. advice, outcome, identifier, contact, identity label (statement and quote)
  for (const text of [statement, quote]) {
    if (firstMatch(ADVICE_PHRASES, text)) return 'advice';
    if (firstMatch(OUTCOME_PROMISE_PHRASES, text)) return 'outcome_promise';
    if (containsIdentifier(text)) return 'identifier';
    if (containsContactValue(text)) return 'contact';
  }
  // The model-written statement always gets the strict label test, whatever the source: own windows ride in the same call, so own wording could be
  // paraphrased into a statement under an insurer ref. Only an insurer quote (public wording, verbatim) gets the insurer-tier test; own quotes stay strict.
  if (holdsIdentityLabel(statement)) return 'identity_label';
  if (source.source === 'insurer_wording' ? insurerWindowBlocked(quote) : holdsIdentityLabel(quote)) return 'identity_label';
  // 6. statement shape, and no own-document claim on an insurer line
  if (statement.length < 1 || statement.length > STATEMENT_MAX || BAD_STATEMENT_CHARS.test(statement)) return 'statement_format';
  if (source.source !== 'own_pdf' && OWN_DOCUMENT_CLAIM.test(statement)) return 'own_claim_on_insurer';
  return null;
}

/**
 * Validates the lines of one call. Returns { kept, dropped: { reason: n } }. A kept line is the model line with `quote` squashed plus `source`, `page`, `sourceRef`, `documentId`, `versionId` from its source entry and
 * `status: 'extracted_unverified'` (the model status never becomes a stored claim). Rule 7: a repeat of (section, topic, ref, squashed quote)
 * is dropped as `duplicate`, the first kept. `seen` (optional Set) carries duplicates across the calls of one build.
 */
export function validateLines(lines, ctx, { seen = new Set() } = {}) {
  const kept = [];
  const dropped = {};
  const drop = reason => { dropped[reason] = (dropped[reason] ?? 0) + 1; };
  for (const line of Array.isArray(lines) ? lines : []) {
    const reason = dropReason(line, ctx);
    if (reason) { drop(reason); continue; }
    const quote = squash(line.quote);
    const key = JSON.stringify([line.section, line.topic, line.ref, quote]);
    if (seen.has(key)) { drop('duplicate'); continue; }
    seen.add(key);
    const origin = ctx.sources.get(line.ref);
    kept.push({
      section: line.section, sub: line.sub, topic: line.topic, ref: line.ref, sourceRef: line.ref, quote, statement: line.statement,
      source: origin.source, page: origin.page, documentId: origin.documentId ?? null, versionId: origin.versionId ?? null, status: 'extracted_unverified',
    });
  }
  return { kept, dropped };
}

/** Adds the counts of one validation into a running total. */
export function mergeDropped(total, add) {
  for (const [reason, count] of Object.entries(add)) total[reason] = (total[reason] ?? 0) + count;
  return total;
}
