// Shared check: does a printed quote hold the stored value of a fact? Used by the chat service (an insurer quote cut off before its number cannot back a card)
// and by the code verdict (fact-verdict.js: a page whose quote lacks the value never backs a Yes or No). Moved unchanged from chat-v1-service.js (ADR 0045 D4).

// WHY: an insurer quote cut off before its number cannot back the number the card prints (the guard drops the card as number_grounded and the
// user reads "Your documents don't say."). A numeric fact is served only when its whole-number token is in the quote, not inside a longer digit
// run (60 must not match 160). Enum, bool, text and date facts have no number to check and are unchanged.
export function quoteHoldsValue(type, value, quote) {
  const text = String(quote ?? '').replace(/(\d),(?=\d)/g, '$1');
  const whole = number => new RegExp(`(?<!\\d|\\d\\.)${String(number).replace(/\./g, '\\.')}(?!\\d|\\.\\d)`).test(text);
  const followed = (number, unit) => new RegExp(`(?<!\\d|\\d\\.)${number}(?!\\d|\\.\\d)\\s*-?\\s*${unit}\\b`, 'i').test(text);
  if (type === 'duration') {
    const days = value?.days;
    if (!Number.isInteger(days)) return true;
    // WHY units: a stored duration is in days, the insurer prints "36 months" or "3 years" for the same period (1095 days).
    return whole(days) || (days > 0 && days % 365 === 0 && (followed(days / 365, 'years?') || followed(days * 12 / 365, 'months?'))) || (days > 0 && days % 30 === 0 && followed(days / 30, 'months?'));
  }
  let token = null;
  if (type === 'number') token = value?.n;
  else if (type === 'percent') token = Number.isInteger(value?.bp) ? value.bp / 100 : null;
  else if (type === 'money') token = Number.isInteger(value?.amountMinor) ? Math.floor(value.amountMinor / 100) : null;
  else return true;
  return Number.isFinite(token) ? whole(token) : true;
}
