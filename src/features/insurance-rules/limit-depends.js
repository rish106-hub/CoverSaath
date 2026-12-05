// VQ1: a "Depends" lead for a limit question whose cited insurer line leaves the answer to the schedule, the plan or the zone/tier. Pure and closed:
// fixed whole-question shapes and fixed line markers, no model. Code never adds a Yes or No here; it only adds Depends plus a code-written reason.

// Whole-question shapes (the full question, at most one follow-up "How much per day?" sentence). Anything else keeps today's answer.
const ROOM_LIMIT_ASK = /^(?:is|are)\s+there\s+(?:a|any)\s+(?:daily\s+|per[- ]day\s+)?(?:limit|cap|ceiling)\s+(?:on|for)\s+(?:the\s+|my\s+|our\s+)?room\s+rent\s*\?$/i;
const COPAY_ASK = /^(?:(?:does|do|will|would)\s+(?:a|any|the)\s+co-?\s?pay(?:ment)?\s+apply(?:\s+to\s+(?:our|my|the|us|me)(?:\s+claims?)?)?|(?:is|are)\s+there\s+(?:a|any)\s+co-?\s?pay(?:ment)?(?:\s+(?:on|in|under)\s+(?:our|my|the)\s+(?:claims?|policy|plan))?)\s*\?$/i;
const FOLLOW_UP = /^(?:how\s+much(?:\s+(?:per|a)\s+day|\s+is\s+it)?|what\s+is\s+(?:it|the\s+(?:limit|amount|percentage)))\s*\?$/i;
// Returns the topic ('room' | 'copay') of a limit question, or null.
export function isLimitAsk(question) {
  const parts = String(question ?? '').normalize('NFKC').trim().split(/(?<=\?)\s+/).map(part => part.trim()).filter(Boolean);
  if (parts.length === 0 || parts.length > 2) return null;
  const topic = ROOM_LIMIT_ASK.test(parts[0]) ? 'room' : COPAY_ASK.test(parts[0]) ? 'copay' : null;
  if (topic === null) return null;
  return parts.length === 1 || FOLLOW_UP.test(parts[1]) ? topic : null;
}
// A marker counts only on a cited line about the asked topic. WHY: a co-pay line cited next to a firm room-rent line says nothing about the room limit.
const TOPIC_LINE = { room: /room\s*rent|room\s+(?:and|&)\s+boarding|room\s+category|room\s+type|\broom\b/i, copay: /co-?\s?pay/i };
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
  for (const [kind, pattern] of MARKERS) if (onTopic.some(line => pattern.test(line) && !(kind === 'schedule' && PRO_RATA.test(line)))) return { kind, reason: REASONS[kind] };
  return null;
}
