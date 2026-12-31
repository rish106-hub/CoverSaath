// The one exit of a chat answer in a household with two or more policies (KNO-353): whatever path wrote the text, it leaves naming every policy
// whose term it shows, and with the ended line of each of those that has ended. Pure. It reads the evidence the turn shows, never the wording.
import { isOneWordName } from './named-holding.js';

// The name of evidence that belongs to no one policy, such as a booklet filed beside two policies. FOR LEGAL REVIEW.
export const UNLINKED_TAG = 'A document not linked to a policy';

const isNamed = (text, tag) => {
  // WHY a colon for a one-word name: "life-saving" and "day care" are not the plans Life and Care.
  if (isOneWordName(tag)) return text.includes(`${tag}: `) || text.includes(`${tag}; `) || text.includes(`${tag} and `);
  return text.split(tag).slice(1).some(after => !/^[\p{L}\p{N}]/u.test(after));
};

/** Whether the first words are a policy's name, so a name in front would be said twice or put on another policy's line. */
export const opensWithName = (text, tags) => [...tags.values()].some(tag => { const start = text.replace(/^- /, ''); return start.startsWith(tag) && isNamed(start.slice(0, tag.length + 5), tag); });

/** The policies whose terms a turn shows, from its card, its sources and its facts. null stands for evidence of no one policy. */
export const shownHoldings = ({ card, sources, usedFacts }) => [...new Set([
  ...(card?.sources ?? []).map(item => item.holdingId ?? null), ...sources.map(item => item.holding_id ?? null), ...usedFacts.map(fact => fact.holdingId ?? null),
])];

/**
 * { prefix, failed, unnamed }. `prefix` goes in front of the answer and of the headline: the names of the shown policies when the text names none of them.
 * Two answers cannot be named safely: the text names some of the shown policies and not all, or the turn says it found evidence (`found`) and shows none.
 * `strict` (an ended policy is in scope): `failed`, the caller must not show it. Otherwise `unnamed`: it is shown as it is and the caller logs it, because
 * a name in front could be put on another policy's term, and hiding a correct answer as "not found" is worse.
 */
export function sealPrefix({ text, shown, tags, found = false, strict = false }) {
  const refused = { prefix: '', failed: true, unnamed: false };
  if (found && shown.length === 0) return strict ? refused : { prefix: '', failed: false, unnamed: true };
  const known = shown.filter(id => tags.has(id)).map(id => tags.get(id));
  // Evidence without a policy beside named evidence keeps its own words; alone, it says so.
  const wanted = known.length > 0 ? known : shown.length > 0 ? [UNLINKED_TAG] : [];
  const missing = wanted.filter(tag => !isNamed(text, tag));
  if (missing.length === 0) {
    // Beside an ended policy a "Depends" or "No" is not left without the policy it is about, even when the name comes further down.
    const late = strict && wanted.length === 1 && !opensWithName(text, tags) && !/^[^\n]*:(?:\n|$)/.test(text);
    return { prefix: late ? `${wanted[0]}: ` : '', failed: false, unnamed: false };
  }
  if (missing.length < wanted.length) return strict ? refused : { prefix: '', failed: false, unnamed: true };
  return { prefix: `${wanted.join(' and ')}: `, failed: false, unnamed: false };
}

/** The label of a conflict choice with its policy's name in front. Too long: the "(from ...)" part goes first, then the name is cut; the value stays whole. */
export function choiceLabel({ label, tag, max }) {
  if (`${tag}: ${label}`.length <= max) return `${tag}: ${label}`;
  const value = label.replace(/ \([^()]*\)$/, '');
  const room = max - value.length - 2;
  return tag.length <= room ? `${tag}: ${value}` : `${tag.slice(0, Math.max(room - 1, 0)).trimEnd()}\u2026: ${value}`.slice(0, max);
}
