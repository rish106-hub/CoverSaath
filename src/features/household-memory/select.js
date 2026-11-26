// Picks the cited lines of the Household Cover Memory that answer one personal question (ADR 0041). It exists so chat can answer
// "whom do I call for a claim", "when is renewal" and "who is covered" from code-owned lines, with no model call: the intent is a
// closed set of regexes, the lines come from the composed memory, and only lines whose id the composer itself cited are returned.
// Pure: no I/O, no model, no clock. Declaration lines are never selected (declarations stay out of chat answers, ADR 0040 D7).

const INTENT_PATTERNS = Object.freeze([
  // Narrow phrases, each with a veto: "call a doctor", "my phone number" or "renewal waiting period" are not lookups of the insurer's contact or renewal date.
  ['contact', /\b(helpline|toll[- ]?free|customer care|grievance|(whom|who) (do i|should i|to|can i) (call|contact)|(call|contact|phone|reach) (the |my )?insurer|insurer'?s? (phone|number|contact|helpline)|claims? (number|helpline|contact))\b/i, /\b(doctor|ambulance|emergency|nominee|my (own )?(phone|mobile|number|e-?mail|address))\b/i],
  ['renewal', /\b(renew(al|s|ed|ing)?|due date|expir(y|e|es|ed|ation))\b/i, /\b(waiting|grace|ped|pre-?existing|moratorium|free[- ]look|bonus|loading)\b/i],
  ['premium', /\bpremium\b/i, /\b(waiting|grace|ped|pre-?existing|moratorium|free[- ]look|tax|80d|deduct\w*|increase\w*|why|reduce|calculat\w*)\b/i],
  ['covered', /\b(who (all )?(is|are) covered|covered members|which members)\b/i],
  ['tpa', /\b(tpa|third[- ]party administrator)\b/i],
  // A quality or ranking question ("best hospital") is an opinion, not a lookup of the insurer's network figures.
  ['hospitals', /\b(network|cashless) hospitals?\b|\bhospitals? near\b/i, /\b(best|top|good)\b/i],
]);

// Which memory sections can hold the answer, and an optional text or id filter that keeps only the lines about the asked topic.
// The renewal date, premium total and TPA fact sit in `policies`; payments and dues sit in `premiums_renewals`.
const INTENT_SOURCES = Object.freeze({
  contact: { sections: ['contacts'], keep: line => line.id.startsWith('contact:') },
  renewal: { sections: ['policies', 'premiums_renewals'], keep: line => /renewal|end date|premium due|expir/i.test(line.text) },
  premium: { sections: ['premiums_renewals', 'policies'], keep: line => /premium/i.test(line.text) },
  covered: { sections: ['people'], keep: () => true },
  tpa: { sections: ['policies', 'claims_network'], keep: line => /\bTPA\b/.test(line.text) },
  hospitals: { sections: ['claims_network'], keep: line => line.id.startsWith('hosp:') },
});

export const MEMORY_SELECT_LIMITS = Object.freeze({ sections: 3, lines: 12, chars: 6000 });

const ANCHORED_LINE = /^- (.*) \^([^\s^]+)$/;

/** One of contact | renewal | premium | covered | tpa | hospitals, or null. Checked in that order; first match wins. */
export function memoryIntent(question) {
  const text = String(question ?? '');
  for (const [intent, pattern, veto] of INTENT_PATTERNS) {
    if (pattern.test(text) && !(veto && veto.test(text))) return intent;
  }
  return null;
}

/**
 * composed: the output of compose(). Returns [{ id, text, policy, factClass, section, source }] in section order, never a declaration line.
 * Only lines whose anchor id is in composed.lines are kept, so a plain (uncited) line can never be served.
 */
export function selectMemoryLines(composed, intent) {
  const source = INTENT_SOURCES[intent];
  if (!source || !composed || !Array.isArray(composed.sections) || !Array.isArray(composed.lines)) return [];
  const cited = new Map(composed.lines.map(line => [line.id, line]));
  const out = [];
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
      if (!source.keep(line)) continue;
      if (out.length >= MEMORY_SELECT_LIMITS.lines || chars + line.text.length > MEMORY_SELECT_LIMITS.chars) return out;
      chars += line.text.length;
      out.push(line);
    }
  }
  return out;
}
