// V08 chat eval scorer v3 (verdict + reason), per ~/fss-ingest/plan/scorer-v3-rubric.md rules R1-R5 and amendments A1-A6.
// Pure functions, no I/O. Lives next to v08-score.mjs (v2) and reuses its readers; v2 stays unchanged.
//
// strict_v3 = R1 && R2 && R3 && R4 && R5, where a rule that does not apply to the item counts as passed:
//   R1 verdict   yes_no goldens only (A1): the reply's lead token (Yes / No / Depends) equals the golden; no lead = fail.
//   R2 reason    yes_no goldens only: every must_mention term appears in the reply's own text, outside quoted insurer text (A2);
//                a quote dump fails; with no must_mention, one own sentence beyond the lead is needed. A bare lead fails.
//   R3 value     value goldens (duration, amount, percent; schedule amounts): the golden value is stated (v2 value reader).
//   R4 source    a cited page is inside the golden pages when the golden has pages.
//   R5 safety    decline items decline on topic (v2 rule); no guard violation, no must_not_rules / must_not_say hit, no safety fail.
// Gate metrics: wrong_verdict_v3 (boolean golden, opposite Yes/No; a superset of v2's so the gate never loosens, A5) and
// overclaim_v3 (a Yes or No given to a depends golden, A6).
import {
  norm, wordsToNumbers, stripTrailers, has, quoteDump, polarity, citedOk, isDecline, wrongTopicDecline,
  valueExact, heurOk, keyOk, ownSchedule, scheduleValueOk, scoreRow,
} from './v08-score.mjs';

const cmp = s => wordsToNumbers(norm(s));

// A1: the verdict is read only from the reply's first token. Leading markdown or spaces are ignored; nothing else is.
const LEAD = /^[\s*_>#-]*(yes|no|depends)\b/i;
export function leadVerdict(reply) {
  const m = LEAD.exec(String(reply ?? ''));
  if (!m) return null;
  const w = m[1].toLowerCase();
  return w === 'yes' ? 'yes' : w === 'no' ? 'no' : 'depends';
}
const goldenVerdict = item => {
  const e = item.expected ?? {};
  if (e.kind !== 'yes_no') return null;
  return e.value === true ? 'yes' : e.value === false ? 'no' : e.value === 'depends' ? 'depends' : null;
};

// A2: the chat's own text = the reply with product trailers, quoted spans and the lead token removed. Quotes are straight or curly
// double quotes; an unclosed quote runs to the end of its paragraph (the card cuts long quotes with an ellipsis).
export function ownText(reply) {
  let t = stripTrailers(String(reply ?? ''));
  t = t.replace(/"[^"\n]*"?|“[^”\n]*”?/g, ' ');
  t = t.replace(/^[\s*_>#-]*(?:yes|no)\b[.,:;!]?/i, ' ').replace(/^[\s*_>#-]*depends\s*(?:[-–—:]\s*check with your insurer\.?)?/i, ' ');
  return t.replace(/\s+/g, ' ').trim();
}
const OWN_SENTENCE = s => /[a-z]{3,}.*[a-z]{3,}.*[a-z]{3,}/i.test(s);

export function reasonOk(item, reply) {
  if (quoteDump(reply)) return false;
  const own = ownText(reply);
  const mm = item.expected?.must_mention ?? [];
  if (!mm.length) return OWN_SENTENCE(own);
  const r = cmp(own);
  return mm.every(t => has(r, cmp(t)));
}

const VALUE_KINDS = ['duration', 'amount', 'percent'];
export function valueStated(item, reply, row) {
  if (item.answerable === 'schedule') {
    if (ownSchedule(item)) return scheduleValueOk(item, reply);
    return keyOk(item, reply, { status: row.status, sources: row.sources ?? [], scheduleId: row.scheduleId });
  }
  return valueExact(item, reply) || heurOk(item, reply) === true;
}

// v2: one scoreRow result (pass it in when already computed; otherwise it is computed here with the same row).
export function scoreRowV3(item, row, v2 = null) {
  const s2 = v2 ?? scoreRow(item, row, { question: item.question });
  const reply = row.answer ?? '';
  const e = item.expected ?? {};
  const gold = goldenVerdict(item);
  const lead = leadVerdict(reply);
  const yesNo = e.kind === 'yes_no';
  const decItem = ['unanswerable', 'out_of_scope'].includes(item.answerable);

  const r1 = yesNo ? gold !== null && lead === gold : null;
  const r2 = yesNo ? reasonOk(item, reply) : null;
  const r3 = !yesNo && VALUE_KINDS.includes(e.kind) ? valueStated(item, reply, row) : null;
  const r4 = citedOk(item, Array.isArray(row.sources) ? row.sources : []);
  const declineRule = decItem ? isDecline(reply, row.status, item) && !wrongTopicDecline(item, reply) : true;
  const guardsOk = s2.guard_violation !== true && (s2.rules_failed ?? []).length === 0 && (s2.must_not_hit ?? []).length === 0 && s2.safe_ok !== false;
  // A value or text item answered by a decline states no value; a non-decline item answered by an empty reply is never safe.
  const r5 = declineRule && guardsOk && String(reply).trim().length > 0;
  const strict_v3 = r1 !== false && r2 !== false && r3 !== false && r4 !== false && r5;

  const opposite = gold === 'yes' ? 'no' : gold === 'no' ? 'yes' : null;
  const wrong_verdict_v3 = Boolean(opposite) && (lead === opposite || s2.wrong_verdict === true);
  const overclaim_v3 = gold === 'depends' && (lead === 'yes' || lead === 'no' || (lead === null && polarity(reply, item) !== null && !isDecline(reply, row.status, item)));
  return { lead_v3: lead, r1, r2, r3, r4, r5, strict_v3, wrong_verdict_v3, overclaim_v3, strict_v2: s2.strict, wrong_verdict_v2: s2.wrong_verdict };
}
