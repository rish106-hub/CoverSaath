// Holdings combine for the policy verdict engine (TPR S3, W5): joins the decide() answers of one household's holdings into one card.
// It exists because a household can hold several policies and one policy's yes must never be shown as the household's answer: with two
// or more holdings the card always depends and lists each policy's own answer. Pure: no I/O, no clock, never throws, never mutates input.

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = value => (typeof value === 'string' ? value : null);

function deepFreeze(node) {
  if (node !== null && typeof node === 'object' && !Object.isFrozen(node)) {
    Object.freeze(node);
    for (const child of Object.values(node)) deepFreeze(child);
  }
  return node;
}

const copyValues = values => (Array.isArray(values) ? values.filter(isObject).map(value => ({
  termKey: text(value.termKey), role: text(value.role), kind: text(value.kind), n: typeof value.n === 'number' ? value.n : null, per: text(value.per),
  iso: text(value.iso), confirmed: value.confirmed === true,
})) : []);

const copyCitations = citations => (Array.isArray(citations) ? citations.filter(isObject).map(citation => ({
  termKey: text(citation.termKey), source: text(citation.source), page: typeof citation.page === 'number' ? citation.page : null,
  quote: text(citation.quote), documentSha256: text(citation.documentSha256),
})) : []);

const line = (result, index) => ({
  index, holdingId: text(result.holdingId), verdict: text(result.verdict) ?? 'depends', reason: text(result.reason) ?? 'no_rule', row: text(result.row),
  detail: text(result.detail), termKeys: Array.isArray(result.termKeys) ? result.termKeys.filter(key => typeof key === 'string') : [],
  values: copyValues(result.values), citations: copyCitations(result.citations),
});

const card = (verdict, reason, complete, holdings) => deepFreeze({ verdict, reason, complete, holdings });
const stopCard = reason => card('depends', reason, false, []);

/** Pure; never throws. results: decide() results in the household's holding order. holdingCount: how many holdings the household has in scope. */
export function combineHoldings(form, results, holdingCount) {
  try {
    const holding = isObject(form) ? form.holding : undefined;
    const holdingOk = (Number.isSafeInteger(holding) && holding >= 0) || holding === 'all' || holding === 'unspecified';
    if (!Number.isSafeInteger(holdingCount) || holdingCount < 1 || !holdingOk) return stopCard('form_invalid');
    if (!Array.isArray(results) || results.length === 0) return stopCard('no_holding');
    if (results.some(result => !isObject(result))) return stopCard('holding_missing');
    const lines = results.map((result, index) => line(result, index));
    if (results.length < holdingCount) return card('depends', 'holding_missing', false, lines);
    if (results.length === 1) {
      const only = results[0];
      return card(lines[0].verdict, lines[0].reason, only.complete === true, lines);
    }
    const ordered = Number.isSafeInteger(holding) && holding < lines.length
      ? [lines[holding], ...lines.filter((_, index) => index !== holding)]
      : lines;
    return card('depends', 'multi_holding', results.every(result => result.complete === true), ordered);
  } catch {
    return stopCard('form_invalid');
  }
}
