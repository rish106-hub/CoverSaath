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
export const goldenVerdict = item => {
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

// Served-answer scorecard: what the user was told, against a yes/no or depends key.
const SERVED_OUTCOMES = ['right', 'wrong', 'depends', 'not_answered'];
// Both not-read wordings of the chat (chat-answer.js) share this phrase; such a reply answers nothing even if a polarity word appears in it.
const NOT_READ_REPLY = /wording for this plan has not been read/i;

// Order: a not-read reply with no lead token is not answered; then wrong is tested before right, because wrong_verdict_v3 and
// overclaim_v3 also catch a polarity the lead token does not show. A reply that leads with a verdict is always judged on it.
export function servedResult(item, row, scored) {
  const key = goldenVerdict(item);
  const lead = scored.lead_v3;
  let outcome = null;
  if (key !== null) {
    if (lead === null && NOT_READ_REPLY.test(row.answer ?? '')) outcome = 'not_answered';
    else if (scored.wrong_verdict_v3 || scored.overclaim_v3) outcome = 'wrong';
    else if (lead === key) outcome = 'right';
    else outcome = lead === 'depends' ? 'depends' : 'not_answered';
  }
  return { served_lead: lead, served_key: key, served_outcome: outcome };
}

const percentOf = (count, total) => (total ? Math.round(count * 1000 / total) / 10 : 0);

function outcomeCounts(rows, allRows) {
  const counts = Object.fromEntries(SERVED_OUTCOMES.map(outcome => [outcome, rows.filter(row => row.served_outcome === outcome).length]));
  const percents = Object.fromEntries(SERVED_OUTCOMES.map(outcome => [`${outcome}_pct`, percentOf(counts[outcome], rows.length)]));
  return { rows: rows.length, share_pct: percentOf(rows.length, allRows), ...counts, ...percents };
}

// Counts only. The four outcomes cover answerable rows with a yes/no or depends key; value rows and decline rows have no verdict and are
// counted apart. The insurer is the three-letter UIN prefix, the only insurer identity the code holds for a UIN.
export function summarizeServed(rows) {
  const isDecline = row => ['unanswerable', 'out_of_scope'].includes(row.answerable);
  const verdictRows = rows.filter(row => !isDecline(row) && row.served_outcome !== null);
  const valueRows = rows.filter(row => !isDecline(row) && row.served_outcome === null);
  const insurers = new Map();
  for (const row of verdictRows) {
    // A manifest entry that is not a UIN (the decline set, which also holds a few verdict rows) keeps its own name and is never read as an insurer.
    const insurer = /^([A-Z]{3})[A-Z]{4}\d/.exec(row.uin ?? '')?.[1] ?? String(row.uin);
    insurers.set(insurer, [...(insurers.get(insurer) ?? []), row]);
  }
  return {
    total: outcomeCounts(verdictRows, verdictRows.length),
    by_insurer: [...insurers].sort(([a], [b]) => a.localeCompare(b)).map(([insurer, own]) => ({ insurer, ...outcomeCounts(own, verdictRows.length) })),
    value_rows: { n: valueRows.length, r3_pass: valueRows.filter(row => row.r3 === true).length },
    decline_rows: rows.filter(isDecline).length,
  };
}

// TPR S0 summary of one set run. Pure; takes the rows built by runProduct in v08-offline.mjs and returns counts only (no ids, no question or reply text),
// so the result is safe to write to a summary file for a held-out set. Percentages are computed by the reader (gap-report.mjs) from these counts.
// Row fields read: uin, seen (true | false | null), answerable, strict_v3, wrong_verdict_v3, overclaim_v3, r1..r5, decline_answered, code_decided,
// answer_calls, router_calls, error, recording_miss, recording_stale, recording_bad.
export function summarizeV3(rows) {
  const summary = {
    n: 0, strict_v3: 0, wrong_verdict_v3: 0, overclaim_v3: 0, decline_n: 0, decline_answered: 0, answerable_n: 0, code_decided: 0,
    model_calls_answer: 0, model_calls_router: 0, errors: 0, recording_miss: 0, recording_stale: 0, recording_bad: 0, by_product: [],
    by_reason: { r1_fail: 0, r2_fail: 0, r3_fail: 0, r4_fail: 0, r5_fail: 0 },
  };
  const products = new Map();
  for (const row of rows) {
    summary.n += 1;
    if (row.strict_v3) summary.strict_v3 += 1;
    if (row.wrong_verdict_v3) summary.wrong_verdict_v3 += 1;
    if (row.overclaim_v3) summary.overclaim_v3 += 1;
    const isDeclineItem = ['unanswerable', 'out_of_scope'].includes(row.answerable);
    if (isDeclineItem) { summary.decline_n += 1; if (row.decline_answered) summary.decline_answered += 1; }
    if (['wording', 'schedule'].includes(row.answerable)) { summary.answerable_n += 1; if (row.code_decided) summary.code_decided += 1; }
    summary.model_calls_answer += row.answer_calls ?? 0;
    summary.model_calls_router += row.router_calls ?? 0;
    if (row.error) summary.errors += 1;
    summary.recording_miss += row.recording_miss ?? 0;
    summary.recording_stale += row.recording_stale ?? 0;
    summary.recording_bad += row.recording_bad ?? 0;
    for (const rule of ['r1', 'r2', 'r3', 'r4', 'r5']) if (row[rule] === false) summary.by_reason[`${rule}_fail`] += 1;
    const key = `${row.uin}`;
    const product = products.get(key) ?? { uin: row.uin, seen: row.seen ?? null, n: 0, strict_v3: 0, wrong_verdict_v3: 0 };
    products.set(key, product);
    product.n += 1;
    if (row.strict_v3) product.strict_v3 += 1;
    if (row.wrong_verdict_v3) product.wrong_verdict_v3 += 1;
  }
  summary.by_product = [...products.values()];
  return summary;
}

// ---- TPR S3 (W7b): record-path shadow gate ----

const VERDICT_TOKENS = ['yes', 'no', 'depends'];

// Compares the shadow verdict with the answer key. Only a yes/no key can be contradicted: an opposite pair is the gate's hard fail. A "depends" on a
// yes/no key is key_only (the new path is not yet as decisive as the key), never a contradiction.
export function shadowVsKey(gold, newVerdict) {
  if (!VERDICT_TOKENS.includes(gold) || !VERDICT_TOKENS.includes(newVerdict)) return 'not_compared';
  const decided = verdict => verdict === 'yes' || verdict === 'no';
  if (gold === newVerdict) return 'same';
  if (decided(gold)) return decided(newVerdict) ? 'opposite' : 'key_only';
  return 'new_only';
}

const SHADOW_RECORD_CODES = ['form_error', 'no_read_grant', 'no_holdings', 'no_inputs', 'inputs_failed', 'timeout', 'error'];
const SHADOW_VS_SERVED = ['same', 'opposite', 'new_only', 'old_only', 'both_open'];
const zeroCounts = keys => Object.fromEntries(keys.map(key => [key, 0]));

// Counts-only summary of the shadow columns that runProduct adds in shadow mode. Pure: no ids, questions or reply text are read or returned, so the
// result is safe to write for a held-out set. Rows without exactly one shadow event count as missing (0) or extra (>1) and compare as not_compared.
export function summarizeShadow(rows) {
  const summary = {
    n: 0, events: 0, missing_events: 0, extra_events: 0,
    form: { complete: 0, incomplete: 0, error: 0, none: 0 }, form_reason: {},
    record_code: { ok: 0, ...zeroCounts(SHADOW_RECORD_CODES), other: 0 },
    new_verdict: { yes: 0, no: 0, depends: 0, other: 0, none: 0 }, decided: 0,
    vs_key: { same: 0, opposite: 0, new_only: 0, key_only: 0, not_compared: 0 },
    vs_served: { ...zeroCounts(SHADOW_VS_SERVED), not_compared: 0 },
    answerable_n: 0, answerable_complete: 0, answerable_form_complete: 0, answerable_new_complete: 0, answerable_term_hit: 0, by_product: [],
  };
  const formReasons = new Map();
  const products = new Map();
  for (const row of rows) {
    summary.n += 1;
    const single = row.shadow_events === 1;
    if (single) summary.events += 1;
    else if (row.shadow_events === 0) summary.missing_events += 1;
    else if (row.shadow_events > 1) summary.extra_events += 1;
    if (!single) summary.form.none += 1;
    else if (Object.hasOwn(summary.form, row.shadow_form) && row.shadow_form !== 'none') summary.form[row.shadow_form] += 1;
    else summary.form.error += 1;
    if (single && row.shadow_form_reason) formReasons.set(row.shadow_form_reason, (formReasons.get(row.shadow_form_reason) ?? 0) + 1);
    if (single) {
      const code = row.shadow_record_code;
      if (code === null || code === undefined) summary.record_code.ok += 1;
      else if (SHADOW_RECORD_CODES.includes(code)) summary.record_code[code] += 1;
      else summary.record_code.other += 1;
    }
    const verdict = row.shadow_new_verdict;
    if (verdict === null || verdict === undefined) summary.new_verdict.none += 1;
    else if (VERDICT_TOKENS.includes(verdict)) summary.new_verdict[verdict] += 1;
    else summary.new_verdict.other += 1;
    const decided = verdict === 'yes' || verdict === 'no';
    if (decided) summary.decided += 1;
    const vsKey = Object.hasOwn(summary.vs_key, row.shadow_vs_key) ? row.shadow_vs_key : 'not_compared';
    summary.vs_key[vsKey] += 1;
    summary.vs_served[single && SHADOW_VS_SERVED.includes(row.shadow_mismatch) ? row.shadow_mismatch : 'not_compared'] += 1;
    const answerable = ['wording', 'schedule'].includes(row.answerable);
    if (answerable) {
      summary.answerable_n += 1;
      if (row.shadow_complete === true) summary.answerable_complete += 1;
      if (row.shadow_form === 'complete') summary.answerable_form_complete += 1;
      if (row.shadow_new_complete === true) summary.answerable_new_complete += 1;
      if (row.shadow_term_hit === true) summary.answerable_term_hit += 1;
    }
    const key = String(row.uin);
    const product = products.get(key) ?? { uin: row.uin, seen: row.seen ?? null, terms: row.shadow_terms ?? 0, terms_outcome: row.shadow_terms_outcome ?? null, answerable_n: 0, answerable_complete: 0, decided: 0, opposite: 0 };
    products.set(key, product);
    if (answerable) { product.answerable_n += 1; if (row.shadow_complete === true) product.answerable_complete += 1; }
    if (decided) product.decided += 1;
    if (vsKey === 'opposite') product.opposite += 1;
  }
  summary.form_reason = Object.fromEntries([...formReasons.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  summary.by_product = [...products.values()];
  return summary;
}
