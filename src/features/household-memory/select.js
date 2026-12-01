// Picks the cited lines of the Household Cover Memory that answer one personal question (ADR 0041). It exists so chat can answer
// "whom do I call for a claim", "when is renewal" and "who is covered" from code-owned lines, with no model call: the intent is a
// closed set of regexes, the lines come from the composed memory, and only lines whose id the composer itself cited are returned.
// Pure: no I/O, no model, no clock. Declaration lines are never selected (declarations stay out of chat answers, ADR 0040 D7).

const INTENT_PATTERNS = Object.freeze([
  // Narrow phrases, each with a veto: "call a doctor", "my phone number" or "renewal waiting period" are not lookups of the insurer's contact or renewal date.
  ['contact', /\b(helpline|toll[- ]?free|customer care|grievance|(whom|who) (do i|should i|to|can i) (call|contact)|(call|contact|phone|reach) (the |my )?insurer|insurer'?s? (phone|number|contact|helpline)|claims? (number|helpline|contact))\b|\bhelpline (number )?kya\b|\bkisko (call|phone) kar|\b(claim|insurer) ka number\b|\b(helpline|insurer|claim)\b.*\bnumber (do|dijiye|batao)\b|\bnumber (do|dijiye|batao)\b.*\b(helpline|insurer|claim)\b/i, /\b(doctor|ambulance|emergency|nominee|my (own )?(phone|mobile|number|e-?mail|address))\b/i],
  // Hinglish and plural phrasings of the member list ("kaun kaun cover hai"). Kept as its own entry with a veto: "which family members are covered for
  // cataract" is a coverage question, not the member list, so a topic or condition word sends it on to the normal pipeline.
  ['covered', /\b(kaun kaun (cover|covered|insured)|kis kis ko cover|who all (is|are) (insured|covered)|which family members (is|are) (insured|covered))\b/i, /\b(for|if|when|during|after|surgery|treatment|disease|claim|waiting|cataract|kaise)\b/i],
  ['renewal', /\b(renew(al|s|ed|ing)?|due date|expir(y|e|es|ed|ation))\b/i, /\b(waiting|grace|ped|pre-?existing|moratorium|free[- ]look|bonus|loading)\b/i],
  ['premium', /\bpremium\b/i, /\b(waiting|grace|ped|pre-?existing|moratorium|free[- ]look|tax|80d|deduct\w*|increase\w*|why|reduce|calculat\w*)\b/i],
  ['covered', /\b(who (all )?(is|are) covered|covered members|which members)\b/i],
  ['tpa', /\b(tpa|third[- ]party administrator)\b/i],
  // A quality or ranking question ("best hospital") is an opinion, not a lookup of the insurer's network figures.
  ['hospitals', /\b(network|cashless) hospitals?\b|\bhospitals? near\b/i, /\b(best|top|good)\b/i],
  // Cross-policy compare (gap G6): "which of my policies has the lower co-pay" lists each policy's own cited line. The veto drops advice,
  // ranking, other-insurer, friend and age questions: those need a recommendation or outside facts, which memory never gives. Keep this entry LAST
  // so every existing intent keeps its mapping.
  ['compare', /\b(compare|comparison|differen(ce|ces|t)|differ|both (of )?(my )?polic(y|ies)|my (two |2 )?policies|(each|either|which|two) (of )?(my )?polic(y|ies)|between (my )?(two )?polic(y|ies))\b/i,
    /\b(should|better|best|worse|worst|recommend|suggest|switch|port(ing|ability)?|buy|choose|pick|upgrade|cheaper|worth|why|vs\.?|versus|than (a|an|the|other|another)|other (plans?|insurers?|polic(y|ies))|another (insurer|policy|plan)|in the market|new polic(y|ies)|friend|colleague|online|senior|(after|above|over|at) (the )?age|age \d+)\b|\bcompare\b.*\bwith\b(?!\s+(my|our|each|the other)\b)/i],
]);

// The only topics a compare question may ask about, each with the label the composer writes before the value ("[Policy A] Copay percent: 10%").
// Exactly one topic must match: a two-topic question would need a table, which this intent never builds.
export const COMPARE_TOPICS = Object.freeze([
  [/\bco-?pay(ment)?\b/i, 'Copay percent'],
  [/\broom rent\b/i, 'Room rent limit'],
  [/\bsum insured\b|\bcover amount\b/i, 'Sum insured'],
  [/\bdeductible\b/i, 'Deductible'],
  [/\b(pre-?existing|ped)\b/i, 'Waiting ped'],
]);

// Intent: a compare answer lists only the household's own policies' cited lines. Any question that brings an outside reference (another
// insurer, an average, a regulator limit), someone else's policy, an age, a condition, a place, advice or a second sentence is not a plain
// compare, so it fails closed to no intent. Kept apart from the entry veto above so that veto and every other intent stay unchanged.
const COMPARE_EXTRA_VETO = new RegExp([
  String.raw`\bthan\b`, String.raw`\bagainst\b`, String.raw`\bcompared? to\b`, String.raw`\b(industry|average|irdai|policybazaar)\b`,
  String.raw`\b(?!(?:what|that|it|there|who|here|where|how)['’]s\b)\w+['’]s\b`, String.raw`\w+s['’](?=\s)`,
  String.raw`\b(sister|brother|wife|husband|spouse|mom|mum|mother|dad|father|son|daughter|parents?|in-?laws?|employer|group|corporate|agent|family member)\b`,
  String.raw`\baged?\s*\d+`, String.raw`\b\d+\s*-?\s*(years?|yrs?)\b`,
  String.raw`\bfor (my|a|an|the|his|her|their) \w+`, String.raw`\b(treatment|surgery|disease|illness|condition|hospitals?|city|cities)\b`, String.raw`\b(drop|cancel|keep|good|bad)\b`,
  String.raw`[?.!]\s*\S`,
].join('|'), 'i');

// Compiled once: the composer line prefix for each topic label.
const COMPARE_LINE_PREFIX = new Map(COMPARE_TOPICS.map(([, label]) => [label, new RegExp(`^\\[[^\\]]+\\] ${label}:`)]));

const compareLabels = text => COMPARE_TOPICS.filter(([pattern]) => pattern.test(text)).map(([, label]) => label);

// Which memory sections can hold the answer, and an optional text or id filter that keeps only the lines about the asked topic.
// The renewal date, premium total and TPA fact sit in `policies`; payments and dues sit in `premiums_renewals`.
const INTENT_SOURCES = Object.freeze({
  contact: { sections: ['contacts'], keep: line => line.id.startsWith('contact:') },
  renewal: { sections: ['policies', 'premiums_renewals'], keep: line => /renewal|end date|premium due|expir/i.test(line.text) },
  premium: { sections: ['premiums_renewals', 'policies'], keep: line => /premium/i.test(line.text) },
  covered: { sections: ['people'], keep: () => true },
  tpa: { sections: ['policies', 'claims_network'], keep: line => /\bTPA\b/.test(line.text) },
  hospitals: { sections: ['claims_network'], keep: line => line.id.startsWith('hosp:') },
  compare: { sections: ['policies', 'cover_limits', 'waiting_periods'], keep: (line, ctx) => line.id.startsWith('fact:') && COMPARE_LINE_PREFIX.get(ctx.label).test(line.text) },
});

export const MEMORY_SELECT_LIMITS = Object.freeze({ sections: 3, lines: 12, chars: 6000 });

const ANCHORED_LINE = /^- (.*) \^([^\s^]+)$/;

/** One of contact | renewal | premium | covered | tpa | hospitals | compare, or null (compare needs exactly one COMPARE_TOPICS match). Checked in that order; first match wins. */
export function memoryIntent(question) {
  const text = String(question ?? '');
  for (const [intent, pattern, veto] of INTENT_PATTERNS) {
    if (pattern.test(text) && !(veto && veto.test(text))) {
      if (intent === 'compare' && (compareLabels(text).length !== 1 || COMPARE_EXTRA_VETO.test(text))) return null;
      return intent;
    }
  }
  return null;
}

// Strict whole-question matcher for the S4 flag (ADR 0046). The loose INTENT_PATTERNS accept a trigger word anywhere, so a deny-list veto can
// never be complete ("who is covered for cataract", "hospital helpline"). Here every sentence of the question must be accounted for by a
// full-match pattern, or by a claim-how-to preamble that is only allowed next to a target sentence. Anything else returns null and keeps its old answer.
const STRICT_PREAMBLES = Object.freeze([
  /^claim kaise (file )?(karun|karu|karoon|karein|kare)$/,
  /^how do i (make|file) a claim$/,
]);
const STRICT_CONTACT = Object.freeze([
  /^(what is|what's|whats)( the| my)?( insurer'?s?| insurance| claims?)? (helpline|help line|toll free|toll-free|customer care)( number| no)?( for (claims?|my policy))?$/,
  /^(insurer ka |claim ka |claims? )?(helpline|customer care|toll free)( number| no)? kya (hai|h)$/,
  /^claim ke liye insurer ko (kahan|kaha|kisko|kise) (call|phone) (karna|karun|karu|karoon) (hai|h)$/,
  /^(insurer|claim) ka (helpline )?number (do|dijiye|batao|kya hai)$/,
]);
const STRICT_COVERED = Object.freeze([
  /^who (all )?(is|are) (covered|insured)( (under|in|on) (my|this|the) policy)?$/,
  /^which family members (is|are) (covered|insured)( (under|in|on) (my|this|the) policy)?$/,
  /^((is |meri )?policy mein )?(kaun kaun|kis kis ko) (cover|covered|insured)( hai| hain| h)?( policy mein)?$/,
]);

/** 'contact' | 'covered' | null. Non-null only when at least one sentence is a target and every other sentence is a target of the same kind or a preamble. */
export function strictMemoryIntent(message) {
  const sentences = String(message ?? '').toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    .split(/[?.!]+/).map(sentence => sentence.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const targets = sentences.filter(sentence => !STRICT_PREAMBLES.some(pattern => pattern.test(sentence)));
  if (targets.length === 0) return null;
  for (const [kind, patterns] of [['contact', STRICT_CONTACT], ['covered', STRICT_COVERED]]) {
    if (targets.every(sentence => patterns.some(pattern => pattern.test(sentence)))) return kind;
  }
  return null;
}

/**
 * composed: the output of compose(). Returns [{ id, text, policy, factClass, section, source }] in section order, never a declaration line.
 * Only lines whose anchor id is in composed.lines are kept, so a plain (uncited) line can never be served.
 */
export function selectMemoryLines(composed, intent, { question = '' } = {}) {
  const source = INTENT_SOURCES[intent];
  if (!source || !composed || !Array.isArray(composed.sections) || !Array.isArray(composed.lines)) return [];
  const ctx = {};
  if (intent === 'compare') {
    const labels = compareLabels(String(question ?? ''));
    if (labels.length !== 1) return [];
    ctx.label = labels[0];
  }
  const cited = new Map(composed.lines.map(line => [line.id, line]));
  const out = [];
  const finish = () => (intent === 'compare' && !compareIsComplete(composed, cited, ctx.label, out) ? [] : out);
  let chars = 0;
  for (const key of source.sections.slice(0, MEMORY_SELECT_LIMITS.sections)) {
    if (key === 'declarations_consistency') continue;
    const section = composed.sections.find(item => item.key === key);
    if (!section) continue;
    for (const raw of String(section.markdown ?? '').split('\n')) {
      const match = ANCHORED_LINE.exec(raw.trim());
      if (!match) continue;
      const meta = cited.get(match[2]);
      if (!meta || meta.factClass === 'declaration') continue;
      const line = { id: match[2], text: match[1], policy: meta.policy, factClass: meta.factClass, section: key, source: meta.source };
      if (!source.keep(line, ctx)) continue;
      if (out.length >= MEMORY_SELECT_LIMITS.lines || chars + line.text.length > MEMORY_SELECT_LIMITS.chars) return finish();
      chars += line.text.length;
      out.push(line);
    }
  }
  return finish();
}

// A compare answer is all or nothing: every policy the household holds (one `.identity` line each) must show the asked fact, and no open
// question may flag that fact as a clash. A partial or contested comparison would mislead, so it falls through to the normal chat chain.
function compareIsComplete(composed, cited, label, selected) {
  const tags = new Set(composed.lines.filter(line => line.id.endsWith('.identity') && line.policy).map(line => line.policy));
  if (tags.size < 2) return false;
  const picked = new Set(selected.map(line => line.policy));
  if (picked.size !== tags.size || ![...picked].every(policy => tags.has(policy))) return false;
  const open = composed.sections.find(item => item.key === 'open_questions');
  const labelPattern = new RegExp(label, 'i');
  for (const raw of String(open?.markdown ?? '').split('\n')) {
    const match = ANCHORED_LINE.exec(raw.trim());
    if (match && cited.has(match[2]) && labelPattern.test(match[1])) return false;
  }
  return true;
}
