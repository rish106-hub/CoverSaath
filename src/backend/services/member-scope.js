// Turn-level firm-lead gate for chat (a8 PR-B: C4 negated ask, C5 lost member scope). Pure: closed word lists and closed kind lists, no I/O.
// Lives in the service layer because it joins lists from three features (insurance-rules, household-reasoning, policy-record), and features do
// not import each other (same reason as ped-context.js).
//
// C4: any negation word anywhere in the person's message, the routed question or the decline copy turns every code Yes or No of the turn into
// Depends (ask-negation.js). A question that verdict-question.js INVERT already takes out of the verdict shape gets no lead at all, as today.
//
// C5: the household's facts are read as the asker's own (the "self default") unless the question names someone. When it names anyone who is
// not a single member resolved and listed on every policy in scope, the member scope is lost:
//   - every firm Yes becomes Depends;
//   - a firm No stays only when its basis is policy-wide for that holding (reads the same for any insured) and one holding is in scope;
//   - any other No becomes Depends. An unknown or missing basis kind counts as member-dependent.
import { negationReader } from '../../features/insurance-rules/ask-negation.js';
import { ADDRESS_WORDS as RESOLVER_ADDRESS_WORDS, resolveMembers } from '../../features/household-reasoning/member-resolve.js';
import { ADDRESS_WORDS as FORM_ADDRESS_WORDS, MULTI_MEMBER_WORDS, NEGATION_SIGNAL_PHRASES, NEGATION_SIGNAL_WORDS, OTHER_PERSON_WORDS, RELATION_WORDS }
  from '../../features/policy-record/question-form.js';

export const messageNegatedForLead = negationReader({ formWords: NEGATION_SIGNAL_WORDS, formPhrases: NEGATION_SIGNAL_PHRASES });

// Basis kinds a firm No carries today, read from code. Closed: a kind not in POLICY_WIDE_NO_KINDS is member-dependent.
//   clause-verdict.js:459 exclusion, :456 exception, :455/:458 buy_back, :406 professional: an IRDAI-coded wording exclusion of the holding's
//     plan. Waiting-period codes Excl01-03 never decide (clause-verdict.js:23-24), so none of these rests on a member's wait, PED or start date.
//   schedule_row: scheduleNotCoveredRow (schedule-row-verdict.js:23), the holding's own printed "Cumulative Bonus: Not Covered" row; closed to the
//     bonus topic (:9-12) and to "not covered / not opted / not applicable" (:16). The bonus is part of the policy or not, for every insured.
// Member-dependent (cancelled): limit-depends.js:135 room_actuals (room rent "up to sum insured", which a member's claims use up),
//   :266 voluntary_copay_none (an age co-payment can still apply), every fact_verdict No (fact-verdict.js: a schedule fact with no member or
//   policy-wide tag), specifiedWaitVerdict (wait and start date), ped_context:turn (ped-context.js:301, PED wait), and any kind not listed here.
export const POLICY_WIDE_NO_KINDS = Object.freeze(new Set(['exclusion', 'exception', 'buy_back', 'professional', 'schedule_row']));

const FIRM = new Set(['covered', 'not_covered']);

// Other-person words outside the resolver (policy-record/question-form.js closed lists): relation words, group words and people outside the
// household. Pure address words ("beta, ...", "bhai, ...") are left as self: the resolver already counts them with a possessive or case marker.
const ADDRESS = new Set([...RESOLVER_ADDRESS_WORDS.flatMap(entry => entry.words), ...FORM_ADDRESS_WORDS].map(word => word.toLowerCase()));
const PERSON_WORDS = [...Object.values(RELATION_WORDS).flat(), ...MULTI_MEMBER_WORDS, ...OTHER_PERSON_WORDS]
  .map(word => word.toLowerCase()).filter(word => !ADDRESS.has(word));
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/[\s-]+/g, '[\\s-]+');
const PERSON = new RegExp(`(?<![\\p{L}\\p{N}])(?:${PERSON_WORDS.sort((a, b) => b.length - a.length).map(escape).join('|')})(?![\\p{L}\\p{N}])`, 'iu');

// The person words the resolver itself never turns into a hit or a group (measured once on "my <word>" with no members): "spouse", "relative",
// the group words it does not list and every word outside the household.
const UNKNOWN_WORDS = PERSON_WORDS.filter(word => { const probe = resolveMembers(`my ${word}`, []); return probe.hits.length === 0 && probe.ambiguous !== true; });
const UNKNOWN_PERSON = UNKNOWN_WORDS.length > 0
  ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${UNKNOWN_WORDS.sort((a, b) => b.length - a.length).map(escape).join('|')})(?![\\p{L}\\p{N}])`, 'iu') : /(?!)/;

// An address word counts as a person after the resolver's own "for / about / of / regarding" cue ("Is day care covered for didi?"); a pure
// address at the start ("beta, is day care covered?") stays self.
const ADDRESS_ASKED = new RegExp(`(?<![\\p{L}\\p{N}])(?:for|about|of|regarding)\\s+(?:(?:my|our|mera|meri|mere)\\s+)?(?:${[...ADDRESS].map(escape).join('|')})(?![\\p{L}\\p{N}])`, 'iu');
// Exact treatment phrases that hold a person word but name no person: "child birth" (maternity).
const NOT_A_PERSON = /\bchild[\s-]*birth\b/giu;
const personText = message => String(message ?? '').normalize('NFKC').replace(NOT_A_PERSON, ' ');

export const otherPersonNamed = message => PERSON.test(personText(message)) || ADDRESS_ASKED.test(personText(message));

// Did the question name anyone other than the asker? `resolved` is resolveMembers(message, members).
export function personNamed(message, resolved) {
  return resolved?.ambiguous === true || (resolved?.hits?.length ?? 0) > 0 || otherPersonNamed(message);
}

// The member ids a question names when every person word resolves to one listed member record; null when any does not (no record, a group
// word, two records with one relation, or a person word the resolver does not know).
export function resolvedMemberIds(message, resolved) {
  const hits = resolved?.hits ?? [];
  if (resolved?.ambiguous === true || hits.length === 0 || hits.some(hit => typeof hit.memberId !== 'string')) return null;
  // A person word the resolver never counts ("my friend", "kids", "nani", "spouse") is a person with no member record.
  return UNKNOWN_PERSON.test(personText(message)) || ADDRESS_ASKED.test(personText(message)) ? null : [...new Set(hits.map(hit => hit.memberId))];
}

// One rule result through the gate. `clauseRule` and `clauseKind` name the printed-clause rule of the turn and its basis kind.
export function gateFirmRule(rule, { askNegated = false, memberScopeLost = false, clauseRule = null, clauseKind = null, holdingCount = 0, policyEnded = false } = {}) {
  if (!rule || !FIRM.has(rule.verdict)) return rule;
  // #844: a policy whose period is over backs no Yes; a No from it stands.
  const endedYes = policyEnded && rule.verdict === 'covered';
  if (!askNegated && !memberScopeLost && !endedYes) return rule;
  const keep = !askNegated && rule.verdict === 'not_covered' && rule === clauseRule && POLICY_WIDE_NO_KINDS.has(clauseKind) && holdingCount <= 1;
  if (keep) return rule;
  // A limit tag ("applies" / "none") pairs only with a firm verdict, so it goes too.
  const { limit: _limit, ...rest } = rule;
  return { ...rest, verdict: 'depends' };
}
