// Display text for the setup screens: plain-word waiting periods and readable member names.
// Why it exists: the policy facts store a waiting period as whole days (years x 365) and the schedule prints names in capitals; the
// "You are all set" lines must read "3 years" and "Asha Tester" to a family. Pure code: no database, no clock, no provider.

// A name printed entirely in capitals is title-cased. Any name that already has a lower-case letter is the person's own spelling and stays.
// Matching lowercases names (policy-members match.js), so casing never changes who matches whom.
export function displayNameCase(name) {
  const text = String(name ?? '');
  if (!/\p{Lu}/u.test(text) || /\p{Ll}/u.test(text)) return text;
  return text.toLowerCase().replace(/(^|[\s\-'’.])(\p{Ll})/gu, (match, separator, letter) => separator + letter.toUpperCase());
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// Whole years (365 days each) and whole 30-day months read in words; any other length stays in days so no figure is rounded.
export function waitDurationText(days) {
  if (!Number.isInteger(days) || days < 0) return null;
  if (days >= 365) {
    const years = Math.floor(days / 365);
    const rest = days % 365;
    if (rest === 0) return plural(years, 'year');
    if (rest % 30 === 0) return `${plural(years, 'year')} ${plural(rest / 30, 'month')}`;
  }
  return plural(days, 'day');
}
