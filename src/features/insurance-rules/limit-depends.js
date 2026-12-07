// VQ1: a "Depends" lead for a limit question whose cited insurer line leaves the answer to the schedule, the plan or the zone/tier. Pure and closed:
// fixed whole-question shapes and fixed line markers, no model. Code never adds a Yes or No here; it only adds Depends plus a code-written reason.

// Whole-question shapes (the full question, at most one follow-up "How much per day?" sentence). Anything else keeps today's answer.
const ROOM_LIMIT_ASK = /^(?:is|are)\s+there\s+(?:a|any)\s+(?:daily\s+|per[- ]day\s+)?(?:limit|cap|ceiling)\s+(?:on|for)\s+(?:the\s+|my\s+|our\s+)?room\s+rent\s*\?$/i;
const COPAY_ASK = /^(?:(?:does|do|will|would)\s+(?:a|any|the)\s+co-?\s?pay(?:ment)?\s+apply(?:\s+to\s+(?:our|my|the|us|me)(?:\s+claims?)?)?|(?:is|are)\s+there\s+(?:a|any)\s+co-?\s?pay(?:ment)?(?:\s+(?:on|in|under)\s+(?:our|my|the)\s+(?:claims?|policy|plan))?)\s*\?$/i;
const FOLLOW_UP = /^(?:how\s+much(?:\s+(?:per|a)\s+day|\s+is\s+it)?|what\s+is\s+(?:it|the\s+(?:limit|amount|percentage)))\s*\?$/i;
// Q257 Q2-V: the pre-existing disease wait question, a value question whose answer may differ by named plan variant. Whole-question shape only.
const PED_WAIT_ASK = /^(?:what\s+is|how\s+long\s+is)\s+the\s+waiting\s+period\s+(?:for|on)\s+(?:a\s+|any\s+)?pre-?\s?existing\s+(?:diseases?|conditions?|illness(?:es)?)\s*\?$/i;
// Returns the topic ('room' | 'copay', or 'ped' with the Q2-V option) of a limit question, or null.
export function isLimitAsk(question, { ped = false } = {}) {
  if (ped && PED_WAIT_ASK.test(String(question ?? '').normalize('NFKC').trim())) return 'ped';
  const parts = String(question ?? '').normalize('NFKC').trim().split(/(?<=\?)\s+/).map(part => part.trim()).filter(Boolean);
  if (parts.length === 0 || parts.length > 2) return null;
  const topic = ROOM_LIMIT_ASK.test(parts[0]) ? 'room' : COPAY_ASK.test(parts[0]) ? 'copay' : null;
  if (topic === null) return null;
  return parts.length === 1 || FOLLOW_UP.test(parts[1]) ? topic : null;
}
// A marker counts only on a cited line about the asked topic. WHY: a co-pay line cited next to a firm room-rent line says nothing about the room limit.
const TOPIC_LINE = { room: /room\s*rent|room\s+(?:and|&)\s+boarding|room\s+category|room\s+type|\broom\b/i, copay: /co-?\s?pay/i, ped: /pre-?\s?existing/i };
// Q257 Q2-V: a PED line that prints two or more different waits, each for a capitalised plan name ("48 months ... for Protect, a 36 months ... for Plus
// and Accumulate"). WHY two names and two values: one name ("for Gold") may be the person's plan; only a per-plan list says the plan decides.
const WAIT_VALUE_G = /\b(\d{1,3})\s*(months?|years?)\b/gi;
// A plan name is a capitalised word (or "X and Y") after "for" that ends at a comma, stop or semicolon or is followed by "plan": "for Protect,", "for Plus
// and Accumulate plan". WHY a positive shape, not a deny-list: "for Specified Diseases" or "for Initial Waiting" is a wait name, never a plan.
const PLAN_NAME_G = /\bfor\s+[A-Z][a-z]+(?:\s+(?:and|&)\s+[A-Z][a-z]+)?(?=\s*[,.;]|\s+[Pp]lans?\b)/g;
const variantLine = sentence => {
  const waits = new Set([...sentence.matchAll(WAIT_VALUE_G)].map(m => `${Number(m[1]) * (/^y/i.test(m[2]) ? 12 : 1)}`));
  const names = new Set([...sentence.matchAll(PLAN_NAME_G)].map(m => m[0].toLowerCase()));
  return waits.size >= 2 && names.size >= 2;
};
// WHY: the proportionate-deduction clause ("a room higher than that specified in the Policy Schedule ... pro-rata") names the schedule in every plan,
// including plans with a fixed printed limit, so it is not a deferral of the limit itself.
const PRO_RATA = /\bhigher\s+than\b|\bpro-?\s?rat(?:a|ed|ion)\b|\bproportionate\b/i;

// Markers on a cited insurer line. WHY the capital letter in `plan`: a named variant ("for Rookie and Value Plan") decides; "for this plan" does not.
const MARKERS = [
  ['schedule', /\b(?:specified|mentioned|stated|shown|opted|chosen)\s+(?:in|on|under)\s+(?:the|your)\s+(?:policy\s+)?(?:schedule|certificate)\b/i],
  ['plan', /\b(?:for|under|in)\s+(?:the\s+)?[A-Z][\w-]*(?:\s+(?:and|&|or)\s+[A-Z][\w-]*)?\s+[Pp]lans?\b|\ball\s+(?:the\s+)?plans\s+except\b/],
  ['tier', /\b(?:lower|higher)\s+(?:zone|tier)\b|\b(?:zone|tier)\s+(?:[A-D]|[1-4])\b/i],
];
const REASONS = {
  schedule: 'Your policy schedule decides this: the wording leaves it to the schedule.', // FOR LEGAL REVIEW
  plan: 'It depends on which plan you hold: the wording gives a different rule for some plans.', // FOR LEGAL REVIEW
  tier: 'It depends on your zone or tier and where you take treatment.', // FOR LEGAL REVIEW
};
export function limitDependsReason(lines, { topic = null } = {}) {
  // WHY per sentence: one wording line can hold two clauses ("Room Rent: 1% of SI per day. Ambulance cover under the Gold Plan ..."); the marker must sit in
  // the same sentence as the asked topic.
  const onTopic = lines.flatMap(line => String(line ?? '').split(/(?<=[.;])\s+(?=[A-Z(•])/)).filter(sentence => topic === null || TOPIC_LINE[topic].test(sentence));
  // Q257 Q2-V: for the PED wait only the per-plan list marker counts (a "specified in the schedule" PED line is the standard Excl01 opt-out wording).
  if (topic === 'ped') return onTopic.some(variantLine) ? { kind: 'plan', reason: REASONS.plan } : null;
  for (const [kind, pattern] of MARKERS) if (onTopic.some(line => pattern.test(line) && !(kind === 'schedule' && PRO_RATA.test(line)))) return { kind, reason: REASONS[kind] };
  return null;
}

// G3 E02-q07: a co-payment the wording prints only for insured persons at or above an entry age. Chat holds no member ages, so a model "Yes" on
// such a line becomes Depends with the age named. Code never adds a Yes or No here. WHY any cited line, not the same sentence: PDF column text
// splits the co-pay line from its age clause (two insurer lines on one page); the co-pay topic must still be cited.
const ENTRY_AGE = /\b(?:age|aged)\b[^.;]{0,80}?\b(\d{2})\s*(?:years?|yrs?)?\s*(?:and|&|or)\s+(?:above|over|older)\b/i;
const PERSON = /\binsured\s+persons?\b|\bmembers?\b|\bentry\b/i;
// WHY: eligibility lines ("Minimum entry age 18 years and above") state who may join, not who pays a co-payment.
const NOT_COPAY_AGE = /\b(?:minimum|maximum|min|max)\b|\bentry\s+age\b/i;
export function copayEntryAge(lines) {
  const text = lines.map(line => String(line ?? ''));
  if (!text.some(line => TOPIC_LINE.copay.test(line))) return null;
  for (const line of text) {
    for (const sentence of line.split(/(?<=[.;])\s+(?=[A-Z(•])/)) {
      const match = ENTRY_AGE.exec(sentence);
      if (!match || !PERSON.test(sentence) || NOT_COPAY_AGE.test(sentence)) continue;
      const age = Number(match[1]);
      if (age >= 18 && age <= 99) return { kind: 'age', age, reason: `It depends on each member's age: the wording applies this co-payment only to insured persons aged ${age} or above at entry.` }; // FOR LEGAL REVIEW
    }
  }
  return null;
}
