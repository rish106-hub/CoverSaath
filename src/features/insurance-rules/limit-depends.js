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
// I513-Q07: three narrow co-payment-only markers. (1) Zonal co-payment / out-of-zone treatment ("Zonal Co-payment", "out of Zone", "outside of the Zone")
// without a negation/waiver word ("no", "not", "without", "nil", "waived"). (2) A zone-change waiver ("no co-payment shall apply due to change in zone")
// only waives zone-change co-payment; other co-payments (room category, age, voluntary) may still apply, so a bare model reply must not overclaim "no".
// (3) Room-category co-payment ("room outside your plan's category ... Copayment (as per Annexure V)" or "Annexure V - Co-payments for Room Category").
const COPAY_ZONAL = /\bzonal\s+co-?\s?pay(?:ment)?\b|\b(?:out|outside)\s+(?:of\s+)?(?:the\s+)?zone\b/i;
const COPAY_ZONAL_NEG = /\bno\b|\bnot\b|\bwithout\b|\bnil\b|\bwaive[ds]?\b/i;
const COPAY_NO_ZONE_CHANGE = /\bno\s+co-?\s?pay(?:ment)?\s+(?:shall\s+|will\s+)?appl(?:y|ies)\s+due\s+to\s+(?:a\s+)?change\s+in\s+zone\b/i;
const COPAY_ROOM_CATEGORY = /\b(?:room\s+outside\s+your\s+plan[’']?s?\s+category[^.;]{0,60}\bco-?\s?payment(?:\s*\(as\s+per\s+(annexure\s+[ivx\d]+)\))?|annexure\s+([ivx\d]+)\s*[–—-]\s*co-?\s?payments?\s+for\s+room\s+category\b)/i;
const REASONS = {
  schedule: 'Your policy schedule decides this: the wording leaves it to the schedule.', // FOR LEGAL REVIEW
  plan: 'It depends on which plan you hold: the wording gives a different rule for some plans.', // FOR LEGAL REVIEW
  tier: 'It depends on your zone or tier and where you take treatment.', // FOR LEGAL REVIEW
  zone_only: 'It depends on your policy terms: the wording waives zone-change co-payment, but other co-payments may still apply.', // FOR LEGAL REVIEW
};
const roomCategoryReason = annexure => (annexure
  ? `It depends on the room category you choose: the wording applies a co-payment as per ${annexure} if you choose a room outside your plan's category.`
  : "It depends on the room category you choose: the wording applies a co-payment if you choose a room outside your plan's category."); // FOR LEGAL REVIEW
export function limitDependsReason(lines, { topic = null } = {}) {
  // WHY per sentence: one wording line can hold two clauses ("Room Rent: 1% of SI per day. Ambulance cover under the Gold Plan ..."); the marker must sit in
  // the same sentence as the asked topic.
  const onTopic = lines.flatMap(line => String(line ?? '').split(/(?<=[.;])\s+(?=[A-Z(•])/)).filter(sentence => topic === null || TOPIC_LINE[topic].test(sentence));
  // Q257 Q2-V: for the PED wait only the per-plan list marker counts (a "specified in the schedule" PED line is the standard Excl01 opt-out wording).
  if (topic === 'ped') return onTopic.some(variantLine) ? { kind: 'plan', reason: REASONS.plan } : null;
  for (const [kind, pattern] of MARKERS) if (onTopic.some(line => pattern.test(line) && !(kind === 'schedule' && PRO_RATA.test(line)))) return { kind, reason: REASONS[kind] };
  if (topic === 'copay') {
    for (const line of onTopic) {
      const m = COPAY_ROOM_CATEGORY.exec(line);
      if (m) return { kind: 'room_category', reason: roomCategoryReason(m[1] || (m[2] ? `Annexure ${m[2]}` : null)) };
    }
    if (onTopic.some(line => COPAY_ZONAL.test(line) && !COPAY_ZONAL_NEG.test(line))) return { kind: 'tier', reason: REASONS.tier };
    if (onTopic.some(line => COPAY_NO_ZONE_CHANGE.test(line))) return { kind: 'zone_only', reason: REASONS.zone_only };
  }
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

// I513-Q04: a code-owned "No." verdict for a room-rent limit question ("Is there a limit on room rent? How much per day?") when the cited wording line
// or reviewed room_rent_text fact explicitly states room rent is covered at "Actuals up to Sum Insured" with no printed cap, room-category restriction,
// plan-scope qualifier or conflicting base-plan room cap in context. Pure and closed; fail closed to null on any ambiguity.
const ACTUALS_SI = /\b(actuals?\s+(?:up\s?to|upto)\s+(?:the\s+)?sum\s+insured)\b/i;
const ROOM_ACTUALS = /\broom\s+rent\b[^.;]{0,30}\b(actuals?\s+(?:up\s?to|upto)\s+(?:the\s+)?sum\s+insured)\b/i;
const ROOM_CAP_BLOCK = /\b(?:\d+(?:\.\d+)?\s?%|(?:rs\.?|inr|₹)\s?\d|single\s+private|twin\s+sharing|shared\s+(?:room|accommodation)|general\s+ward|suite|icu|subject\s+to|sub-?\s?limit|except|unless|option|plan|schedule|variant|applicable\s+for)\b/i;
const ROOM_CONTEXT_CAP = /\d+(?:\.\d+)?\s?%\s+of\s+(?:the\s+)?(?:base\s+)?(?:sum\s+insured|SI)\b|(?:rs\.?|inr|₹)\s?\d[\d,]*(?:\s+per\s+day)?|\b(?:single\s+private|twin\s+sharing|shared\s+room|general\s+ward)\b|\b(?:for|under)\s+(?:the\s+)?[A-Z][\w-]*\s+[Pp]lans?\b|\bspecified\s+(?:in|on)\s+(?:the|your)\s+(?:policy\s+)?schedule\b/i;
const ROOM_CONTEXT_QUIET = /\bmeans\b|\boptional\b|\bmay\s+opt\b|\bopted\b/i;

export function roomRentNoLimit({ evidence = [], context = [] } = {}) {
  let hit = null;
  for (const item of Array.isArray(evidence) ? evidence : []) {
    if (!Number.isInteger(item?.page) || item.page < 1) continue;
    if (item.addOn === true || item.conditional === true) continue;
    if (item.tier !== 'ida_wording' && item.tier !== 'own_pdf') continue;
    const text = String(item.text ?? '').trim();
    if (!text || ROOM_CAP_BLOCK.test(text)) continue;
    const fromLine = ROOM_ACTUALS.exec(text);
    const fromFact = item.factKey === 'room_rent_text' && /^actuals?\s+(?:up\s?to|upto)\s+(?:the\s+)?sum\s+insured$/i.test(String(item.value ?? '').trim()) ? ACTUALS_SI.exec(text) : null;
    const match = fromLine ?? fromFact;
    if (!match) continue;
    hit = { item, anchor: match[1], text };
    break;
  }
  if (!hit) return null;
  for (const line of Array.isArray(context) ? context : []) {
    if (line?.addOn === true || line?.excluded === true) continue;
    const text = String(line?.text ?? '').trim();
    if (!text || text === hit.text) continue;
    if (!/\broom\b/i.test(text) || ROOM_CONTEXT_QUIET.test(text) || PRO_RATA.test(text)) continue;
    if (ROOM_CONTEXT_CAP.test(text)) return null;
  }
  const whose = hit.item.tier === 'own_pdf' ? 'Your policy wording' : "The insurer's wording";
  return Object.freeze({
    verdict: 'not_covered',
    // #570: the card's limit class. The lead stays "No." from the verdict; `limit` says it means "no limit", not "not covered".
    limit: 'none',
    kind: 'room_actuals',
    reason: `${whose} covers room rent at actuals up to the sum insured, with no per-day room rent limit (page ${hit.item.page}).`, // FOR LEGAL REVIEW
    code: null,
    page: hit.item.page,
    tier: hit.item.tier,
    factId: typeof hit.item.factId === 'string' ? hit.item.factId : null,
    clause: hit.text,
    anchor: hit.anchor,
  });
}

// R28-1b: a code-owned "Yes." verdict for a room-rent or co-payment limit question when the cited insurer or own wording line prints a cap with no
// condition on it. WHY code and not the model: R28-1 removed the model's Yes lead on limit questions, so an unconditional printed cap would get no verdict at all.
// WHY so many condition words (bare "plan", "schedule", "option"): fail closed; a plan-scoped, band-scoped or schedule-deferred cap is a Depends today, and a
// wrong Yes costs more than a missing one. Pure and closed; any condition, conflicting context line or doubt returns null.
const ROOM_CAP = /\b\d+(?:\.\d+)?\s?%\s+of\s+(?:the\s+)?(?:base\s+)?(?:sum\s+insured|SI)\b|(?:rs\.?|inr|₹)\s?\d[\d,]*(?:\/-)?\s*,?\s*per\s+day\b/i;
const COPAY_FLAT = /\b\d+(?:\.\d+)?\s?%\s+(?:co-?\s?pay(?:ment)?\s+)?(?:on|of|for|to)\s+(?:each\s+and\s+every|every|each|all|any)\s+(?:admissible\s+)?claims?\b/i;
const CAP_CONDITIONAL = /\b(?:for|where|if)\s+(?:a\s+|the\s+)?(?:sum\s+insured|SI)\b|\bsum\s+insured\s+(?:of\s+)?(?:up\s?to|upto|above|below|less\s+than|more\s+than|exceeding|between)\b|\b(?:for|under|in)\s+(?:the\s+)?[A-Z][\w-]*(?:\s+(?:and|&|or)\s+[A-Z][\w-]*)?\s+[Pp]lans?\b|\bplans?\b|\bvariants?\b|\boptions?\b|\bzon(?:e|al)\b|\btiers?\b|\bcity\b|\baged?\b|\bentry\b|\boptional\b|\bopted\b|\bvoluntar\w*|\bhigher\s+(?:room\s+)?(?:category|categories)\b|\bschedule\b|\bexcept\b|\bunless\b|\bnon-?\s?network\b|\bactuals?\b/i;
const CAP_SENTENCE_SPLIT = /(?<=[.;])\s+(?=[A-Z(•])/;
const digitGroups = text => new Set(String(text).replace(/(?<=\d),(?=\d)/g, '').match(/\d+(?:\.\d+)?/g) ?? []);
const sameDigits = (a, b) => a.size === b.size && [...a].every(group => b.has(group));

export function limitCapYes({ topic, evidence = [], context = [] } = {}) {
  if (topic !== 'room' && topic !== 'copay') return null;
  const capPattern = topic === 'room' ? ROOM_CAP : COPAY_FLAT;
  const isConditional = sentence => CAP_CONDITIONAL.test(sentence) || (topic === 'copay' && (COPAY_NON_VOLUNTARY.test(sentence) || COPAY_VOLUNTARY.test(sentence)));
  const usable = [];
  for (const item of Array.isArray(evidence) ? evidence : []) {
    if (!Number.isInteger(item?.page) || item.page < 1) continue;
    if (item.addOn === true || item.conditional === true) continue;
    // R28-1b: a cap read from a per-variant table page is one variant's cap, not necessarily the person's: no Yes.
    if (item.variantPage === true) return null;
    if (item.tier !== 'ida_wording' && item.tier !== 'own_pdf') continue;
    const text = String(item.text ?? '').trim();
    if (text) usable.push({ item, text });
  }
  let hit = null;
  for (const { item, text } of usable) {
    for (const sentence of text.split(CAP_SENTENCE_SPLIT)) {
      if (!TOPIC_LINE[topic].test(sentence) || PRO_RATA.test(sentence)) continue;
      // A conditional on-topic sentence in ANY cited line blocks the Yes, not only in the line that prints the cap.
      if (isConditional(sentence)) return null;
      const match = capPattern.exec(sentence);
      if (match && !hit) hit = { item, text, anchor: match[0] };
    }
  }
  if (!hit) return null;
  if (topic === 'copay' && copayEntryAge(usable.map(entry => entry.text))) return null;
  const anchorDigits = digitGroups(hit.anchor);
  for (const line of Array.isArray(context) ? context : []) {
    if (line?.addOn === true || line?.excluded === true) continue;
    const text = String(line?.text ?? '').trim();
    if (!text || text === hit.text) continue;
    for (const sentence of text.split(CAP_SENTENCE_SPLIT)) {
      if (!TOPIC_LINE[topic].test(sentence) || PRO_RATA.test(sentence) || COPAY_DEF_QUIET.test(sentence) || /\bmeans\b/i.test(sentence)) continue;
      const printsCap = topic === 'room' ? ROOM_CAP.test(sentence) : /\d+(?:\.\d+)?\s?%/.test(sentence);
      if (printsCap && isConditional(sentence)) return null;
      // R28-1b: an on-topic line that leaves the room or co-payment to the schedule, a plan or a zone (VQ1 markers) means the cited cap may not be this policy's.
      if (limitDependsReason([sentence], { topic }) !== null) return null;
      const caps = topic === 'room' ? [...sentence.matchAll(new RegExp(ROOM_CAP.source, 'gi'))].map(m => m[0]) : [...sentence.matchAll(/\d+(?:\.\d+)?\s?%/g)].map(m => m[0]);
      if (caps.some(cap => !sameDigits(digitGroups(cap), topic === 'room' ? anchorDigits : digitGroups(hit.anchor.match(/\d+(?:\.\d+)?\s?%/)[0])))) return null;
    }
  }
  const whose = hit.item.tier === 'own_pdf' ? 'Your policy wording' : "The insurer's wording";
  const reason = topic === 'room' ? `${whose} caps room rent at ${hit.anchor} (page ${hit.item.page}).` : `${whose} applies a co-payment of ${hit.anchor} (page ${hit.item.page}).`; // FOR LEGAL REVIEW
  // #570: the lead stays "Yes." from the verdict; `limit: 'applies'` tells the card this Yes means a limit applies, not "covered".
  return Object.freeze({
    verdict: 'covered',
    limit: 'applies',
    kind: topic === 'room' ? 'room_cap' : 'copay_flat',
    reason,
    code: null,
    page: hit.item.page,
    tier: hit.item.tier,
    factId: null,
    clause: hit.text,
    anchor: hit.anchor,
  });
}

// I513-Q07-R2: a code-owned "No." verdict for a co-payment question ("Does a co-payment apply to our claims?") when EVERY co-payment line
// the answer saw is voluntary/opted/optional (whole phrases; IRDAI definition lines with no percentage are quiet), AND the household's own
// schedule facts (own_pdf) hold a co-payment fact that reads 0%/none/nil. A schedule with no co-payment field proves nothing (the reader may
// have missed it), so it fails closed like an absent schedule (#513 #542 check). Any mandatory, zone, age, non-network, room-category, conflicting or unrecognised co-pay line, or an absent/unclear
// schedule, fails closed to null so today's Depends stands.
const COPAY_VOLUNTARY = /\bvoluntary\s+co-?\s?pay(?:ment)?\b|\bif\s+opted\s+voluntarily\b|\bco-?\s?pay(?:ment)?\s+(?:option\s+(?:is\s+)?opted|if\s+opted(?:\s+voluntarily)?)\b|\boptional\s+co-?\s?pay(?:ment)?\b|\bco-?\s?pay(?:ment)?\s+applies\s+only\s+if\s+(?:you\s+)?opted\b/i;
const COPAY_NON_VOLUNTARY = /\bmandatory\b|\bcompulsory\b|\bzone\b|\bzonal\b|\btier\b|\baged?\s+\d{2}\b|\bentry\s+age\b|\bnon-?\s?network\b|\bout(?:side)?\s+(?:the\s+)?(?:network|ppn)\b|\broom\s+(?:category|outside)\b/i;
const COPAY_DEF_QUIET = /\bco-?\s?pay(?:ment)?\s+(?:means|is\s+a\s+cost-?\s?sharing\s+requirement)\b|\ba\s+co-?\s?pay(?:ment)?\s+does\s+not\s+reduce\s+the\s+sum\s+insured\b/i;
const ZERO_COPAY_TEXT = /^(?:0(?:\.0+)?\s*%|none|nil|not\s+applicable|n\/a)$/i;

function isZeroCopayValue(value) {
  if (value === 0) return true;
  if (value && typeof value === 'object' && typeof value.bp === 'number') return value.bp === 0;
  if (value && typeof value === 'object' && typeof value.text === 'string') return ZERO_COPAY_TEXT.test(value.text.trim());
  if (typeof value === 'string') return ZERO_COPAY_TEXT.test(value.trim());
  return false;
}

export function voluntaryCopayNo({ lines = [], ownFacts = [], conflictKeys = new Set() } = {}) {
  const conflicts = conflictKeys instanceof Set ? conflictKeys : new Set(conflictKeys ?? []);
  for (const key of conflicts) if (/^copay/i.test(String(key))) return null;
  const own = (Array.isArray(ownFacts) ? ownFacts : []).filter(fact => (fact?.sourceTier ?? fact?.tier) === 'own_pdf');
  if (own.length === 0) return null;
  const ownCopay = own.filter(fact => /^copay/i.test(String(fact?.factKey ?? '')));
  if (ownCopay.length === 0 || !ownCopay.every(fact => isZeroCopayValue(fact?.value))) return null;

  let firstVoluntary = null;
  for (const item of Array.isArray(lines) ? lines : []) {
    const text = String(item?.line ?? item?.text ?? '').trim();
    if (!text) continue;
    const sentences = text.split(/(?<=[.;])\s+(?=[A-Z(•])/).filter(sentence => TOPIC_LINE.copay.test(sentence));
    if (sentences.length === 0) continue;
    for (const sentence of sentences) {
      if (COPAY_NON_VOLUNTARY.test(sentence)) return null;
      const vol = COPAY_VOLUNTARY.exec(sentence);
      if (vol) {
        if (!firstVoluntary && Number.isInteger(item?.page) && item.page >= 1 && (item.tier === 'ida_wording' || item.tier === 'own_pdf' || !item.tier)) {
          firstVoluntary = { item, text, anchor: vol[0], page: item.page, tier: item.tier ?? 'ida_wording' };
        }
        continue;
      }
      if (COPAY_DEF_QUIET.test(sentence) && !/\d+\s*%/.test(sentence)) continue;
      return null;
    }
  }
  if (!firstVoluntary) return null;
  const reason = `The wording's co-payment (page ${firstVoluntary.page}) applies only if you opted for it, and your policy schedule shows none.`; // FOR LEGAL REVIEW
  return Object.freeze({
    verdict: 'not_covered',
    // #570: "No." here means no co-payment applies to you, not "not covered".
    limit: 'none',
    kind: 'voluntary_copay_none',
    reason,
    code: null,
    page: firstVoluntary.page,
    tier: firstVoluntary.tier,
    factId: null,
    clause: firstVoluntary.text,
    anchor: firstVoluntary.anchor,
    lineObj: firstVoluntary.item,
  });
}
