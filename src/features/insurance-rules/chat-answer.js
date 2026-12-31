import { factAnswerPhrase } from './fact-answer-phrases.js';
import { NOT_IN_DOCUMENTS_TEXT } from './clause-answer.js';
import { factSourceName } from './fact-source-label.js';

// The deterministic chat answer (chat v0 behaviour carried into v1, complete.md 3.3). Used when CHAT_MODEL_ENABLED is not "true", when
// the budget is spent, when the provider is unavailable, and whenever the model output fails the code's checks. A template over typed
// facts: it never states eligibility, claim approval or payable money as a promise; every number comes from the facts or from
// procedure-planning.js. Wording is DRAFT and FOR LEGAL REVIEW.

// A plain phrase for every key of TOPIC_RULES (chat-intent.js), so no template shows an internal key. A key without a phrase reads as "this" (G6).
export const TOPIC_NAME = Object.freeze({
  room_rent_limit: 'a room rent limit', room_rent_text: 'a room rent limit', room_category: 'a room rent limit', icu_limit: 'an ICU limit', icu_limit_text: 'an ICU limit',
  copay_percent: 'a co-payment', copay_zone_percent: 'a co-payment', sub_limit: 'a sub-limit', deductible: 'a deductible',
  waiting_ped: 'a waiting period', waiting_initial: 'a waiting period', waiting_specific: 'a waiting period', waiting_maternity: 'a maternity waiting period', maternity_covered: 'maternity cover',
  sum_insured: 'the sum insured', restoration_available: 'restoration of the sum insured', clause_restoration: 'restoration of the sum insured', day_care_covered: 'day care cover',
  pre_hospitalisation_days: 'pre-hospitalisation cover', post_hospitalisation_days: 'post-hospitalisation cover', ambulance_limit: 'an ambulance limit',
  renewal_date: 'the policy period', end_date: 'the policy period', policy_period: 'the policy period', start_date: 'the policy start date', grace_period: 'a grace period', free_look_period: 'a free look period',
  ncb_current: 'a no-claim bonus', ncb_max: 'a no-claim bonus', network_type: 'cashless treatment', cashless_non_network: 'cashless treatment', pre_authorisation_required: 'pre-authorisation',
  claim_intimation_window: 'the time to inform the insurer', claim_submission_deadline: 'the claim submission deadline', premium_total: 'the premium', clause_ayush: 'AYUSH treatment',
  mental_health_covered: 'mental health cover', portability_allowed: 'portability', clause_exclusion: 'the list of what is not covered',
});
export const topicName = key => TOPIC_NAME[key] ?? 'this';
// A fact line normally leads with the registry label, which is the question as asked of a person. Labels that address the reader as
// having something ("How many days do you have to cancel after buying?") trip the answer guard (no_advice: medical_diagnosis and
// should_buy_switch) and drop the whole answer, so these keys print a statement name instead (W5, V08 F4 repro q141 / p035 / x034).
// tests/chat-answer-fact-lines.test.mjs fails when a registry label would be dropped and has no entry here. FOR LEGAL REVIEW: user-facing wording.
export const FACT_LINE_NAME = Object.freeze({ free_look_period: 'Free look period:', declared_other_cover: 'Other health cover declared:' });
/** One clause of the person's own document. `tag`: whose it is, in a household with two or more policies (KNO-353). */
export function clauseLine(clause) {
  const quote = String(clause.window ?? clause.text).replace(/\s+/g, ' ').slice(0, 300);
  const place = clause.page ? ` (page ${clause.page})` : '';
  const docName = clause.documentKind === 'policy_schedule' ? 'policy schedule' : 'policy wording';
  const whose = clause.tag ? `${clause.tag}: ` : '';
  return clause.excluded ? `${whose}Your ${docName} excludes this${place}: ${quote}` : `${whose}From your ${docName}${place}: ${quote}`;
}
const topicList = keys => [...new Set(keys.map(topicName))];

/** The answer while the insurer's wording for the confirmed plan is still being fetched (FOR LEGAL REVIEW: user-facing wording). */
export const WORDING_PENDING_TEXT = "I'm still fetching your insurer's policy wording for this plan, which is where most terms are written. Please ask again in a minute.";

/**
 * The answer when the insurer's wording cannot be reached at all: the wording hand-off is absent, switched off, or failed. A state line, not a
 * decline: saying "could not find" here would be false, because nobody looked. No time promise, because a deployment with the hand-off off stays
 * off (FOR LEGAL REVIEW: user-facing wording).
 */
export const WORDING_UNAVAILABLE_TEXT = "I can't reach your insurer's wording for this plan right now.";

// FOR LEGAL REVIEW: fixed not-found wording. Never interpolates user text (W4). The card offers the fixed follow-up action.
export const NOT_FOUND_TEXT = "This isn't in your documents or the insurer's wording.";
// FOR LEGAL REVIEW: shown instead of the not-found line when the plan's insurer wording was never read (the FSS handoff ended without a match).
// No "yet": a final handoff may never change. Never interpolates user text (W4).
export const WORDING_NOT_READ_TEXT = "This isn't in your policy documents, and your insurer's policy wording for this plan has not been read, so I can't say what it says about this. Your insurer's policy wording would settle it.";
// FOR LEGAL REVIEW: named variant of WORDING_NOT_READ_TEXT; `names` are code-owned topic names only.
export function wordingNotReadNamed(names) {
  return `I could not find ${names} in your policy documents. Your insurer's policy wording for this plan has not been read, so I can't say what it says about this. Your insurer's policy wording would settle it.`;
}
// #701: shown when the model provider failed (quota, server error, timeout, network); never the not-found text.
export const PROVIDER_UNAVAILABLE_TEXT = "I can't answer this right now because the answer service is not responding. Please try again in a few minutes.";

/**
 * facts: [{ factKey, entry, status, value, sourceIds, sourceTier, checkWithInsurer, holdingId }] (confirmed only).
 * conflictKeys: Set of fact keys with an open conflict. clauses: [{ id, page, text }] keyword hits (used only when no fact answers).
 * Resolves { text, usedFacts, status, shownConflictKeys } with status evidence_found | unknown. `shownConflictKeys` are the keys whose open
 * conflict the text asks the owner to settle; the caller attaches the choices for them to the card (T3.6c).
 */
export function buildDeterministicAnswer({ intent, factKeys, primaryKeys = [], facts, conflictKeys = new Set(), plan = null, clauses = [], searchedClauses = false, awaitingPlan = false, wordingPending = false, wordingUnavailable = false, wordingNotRead = false, missingTopics = [], holdingLines = [], generalWaiting = false, insurerSearched = false, namedKeys = null, question = '', topicPhrase: _ignoredTopicPhrase = '' }) {
  const byKey = new Map();
  for (const fact of facts) if (!byKey.has(fact.factKey)) byKey.set(fact.factKey, fact);
  const lines = [];
  const used = [];
  const shownConflictKeys = [];

  if (holdingLines.length > 0) return Object.freeze({ text: holdingLines.join('\n'), usedFacts: [], status: 'evidence_found', shownConflictKeys });

  if (intent === 'procedure_planning' && plan) {
    for (const check of plan.checks) lines.push(`- ${check.detail}`);
    for (const fact of facts) if (plan.factIds.includes(fact.sourceIds[0]) && !used.includes(fact)) used.push(fact);
    if (plan.summary) {
      const inr = minor => `INR ${(minor / 100).toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
      lines.push(`Estimate from the terms on record: the policy may cover about ${inr(plan.summary.insurerShareMinor)} and you may pay about ${inr(plan.summary.youPayMinor)}.`);
    }
    if (plan.missingInputs.length > 0) lines.push(`To work this out fully I still need: ${plan.missingInputs.map(item => item.replace(/_/g, ' ')).join(', ')}.`);
    if (plan.checks.length === 0) lines.push('I do not have confirmed terms (waiting period, sub-limit, room rent limit or co-payment) for this policy yet, so I cannot compare your plan.');
  } else {
    // Only the facts of the topic the question is about (G4); a question with no single topic lists every key it names.
    const topicKeys = primaryKeys.length > 0 ? primaryKeys : factKeys;
    for (const key of topicKeys) {
      const fact = byKey.get(key);
      if (fact) {
        // The answer comes first: a statement of the fact, never the registry question (fact-answer-phrases.js).
        const phrase = factAnswerPhrase(fact, { question });
        if (phrase === null) continue;
        used.push(fact);
        // The status ("not checked", "not confirmed") is a label on the card source, never prose; only the plain source name stays in the line.
        lines.push(`${phrase.replace(/\.$/, '')} (${factSourceName(fact) ?? 'on record'}).`);
      } else if (conflictKeys.has(key)) {
        shownConflictKeys.push(key);
        lines.push(`- Your policy document and the insurer's wording disagree about this (${topicName(key)}). Review the difference and choose which is right.`);
      }
    }
    // The specific-disease waiting period is not read from any document: say so plainly next to the ones that are known.
    if (generalWaiting && used.length > 0 && !byKey.has('waiting_specific')) {
      lines.push('- I did not find a waiting period for specific diseases in your policy documents.');
    }
    if (used.length === 0 && lines.length === 0) {
      // GEM20 dg30: a not-found line names only topics code read from the person's own words (namedKeys, set when the router model rewrote the
      // question); any other topic falls to the generic line. null = every topic key may be named (no model rewrite).
      const nameable = namedKeys === null ? topicKeys : topicKeys.filter(key => namedKeys.has(key));
      if (awaitingPlan) {
        // No "you have ..." here: the answer guard reads it as a diagnosis phrase (medical_diagnosis) and drops the whole answer.
        lines.push('I have not read the details of your policy yet because it is not confirmed which plan you hold. Confirm the plan on the Add a cover page, then ask again.');
      } else if (wordingPending && clauses.length === 0) {
        // The insurer's wording for the plan is still on its way (chat sync point timed out): never "your documents don't say".
        lines.push(WORDING_PENDING_TEXT);
      } else if (wordingUnavailable && clauses.length === 0) {
        // Same slot as the pending line: the insurer's wording could not be asked for, so the turn must not claim it was searched.
        lines.push(WORDING_UNAVAILABLE_TEXT);
      } else if (clauses.length > 0) {
        for (const clause of clauses.slice(0, 3)) lines.push(`- ${clauseLine(clause)}`);
        if (missingTopics.length > 0) lines.push('- Some of what you asked is not printed in your policy documents.');
      } else if (insurerSearched) {
        // Nothing in the person's documents or the insurer's wording answers: say so plainly. Only code-owned topic names are used, never user words (W4).
        const named = topicList(nameable.slice(0, 2)).filter(name => name !== 'this');
        lines.push(named.length > 0
          ? (wordingNotRead ? wordingNotReadNamed(named.join(' or ')) : `I could not find ${named.join(' or ')} in your documents or the insurer's wording for your plan.`)
          : (wordingNotRead ? WORDING_NOT_READ_TEXT : NOT_FOUND_TEXT));
      } else if (searchedClauses) {
        const named = topicList(nameable.slice(0, 2)).filter(name => name !== 'this');
        lines.push(named.length > 0
          ? `I did not find ${named.join(' or ')} in your policy documents.`
          : NOT_IN_DOCUMENTS_TEXT);
      } else if (nameable.length > 0) {
        lines.push(`I do not have ${topicList(nameable.slice(0, 2)).join(' or ')} confirmed for your policy yet.`);
      } else {
        lines.push('I can answer from the terms confirmed on your policy: for example room rent, waiting periods, co-payment, sub-limits and sum insured. What would you like to know?');
      }
    }
  }
  return Object.freeze({ text: lines.join('\n'), usedFacts: used, shownConflictKeys, status: used.length > 0 || (intent === 'procedure_planning' && plan?.checks.length > 0) ? 'evidence_found' : 'unknown' });
}
