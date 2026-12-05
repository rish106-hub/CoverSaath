// Plan tags for chat model slots (issue #263). When a household-wide chat turn spans two or more linked policies, every slot the model sees is
// labelled with the policy it came from, so the model can answer per plan (prompt-pack.js: "answer each plan separately, starting with the plan name
// as the label gives it"). The tag text is the public catalogue plan name of the linked insurer pack, or a neutral letter ("Policy B").
// Pure: no I/O. The caller supplies names it has read from the public pack only, never the sealed or user-typed plan name.
//
// WHY letters and never digits: the number checks (numbersSupported, answer guard C3, headline check) allow only numbers that appear in a cited slot
// value, never in a label. A "Policy 2" or "ReAssure 2.0" the model repeats would fail the turn, so a name holding any digit stays neutral too.
import { containsContactValue, containsIdentifier } from '../chat-answer-guard/index.js';

const NAME_MAX = 80;
// Characters that could break out of the "[plan: a; b]" suffix or read as markup; ";" is the join separator. CR and LF are folded to spaces by the squash
// first (so they are not listed); NEL (U+0085) is not whitespace to the squash, so it is refused here.
const UNSAFE_NAME_CHARACTERS = /[<>()[\]{}";\u0085]/;
// WHY: a catalogue plan literally named "Policy B" would collide with the neutral label of another holding and make two plans read alike.
const NEUTRAL_LABEL_LOOKALIKE = /^policy [a-z]$/i;
const DIGIT = /\p{N}/u;
const MAX_TAGGED_HOLDINGS = 20;

const letterOf = index => String.fromCharCode(65 + index);

function usableName(raw, gateUnchanged) {
  if (typeof raw !== 'string') return null;
  const name = raw.normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (name.length < 1 || name.length > NAME_MAX || DIGIT.test(name) || UNSAFE_NAME_CHARACTERS.test(name) || NEUTRAL_LABEL_LOOKALIKE.test(name)) return null;
  if (containsContactValue(name) || containsIdentifier(name)) return null;
  return gateUnchanged(name) === true ? name : null;
}

/**
 * Map<holdingId, display> in `holdingIds` order. Empty unless there are at least two holdings (a single policy's prompt stays as it was).
 * `productNames`: Map<holdingId, string | null> of public catalogue names. `gateUnchanged(name)`: true when the privacy gate leaves the name as it is.
 */
export function planTagsFor({ holdingIds, productNames, gateUnchanged }) {
  const tags = new Map();
  if (!Array.isArray(holdingIds) || holdingIds.length < 2) return tags;
  const ids = holdingIds.slice(0, MAX_TAGGED_HOLDINGS);
  const names = ids.map(id => usableName(productNames?.get(id) ?? null, gateUnchanged));
  const counts = new Map();
  for (const name of names) if (name) counts.set(name.toLowerCase(), (counts.get(name.toLowerCase()) ?? 0) + 1);
  ids.forEach((id, index) => {
    const name = names[index];
    const neutral = `Policy ${letterOf(index)}`;
    tags.set(id, !name ? neutral : counts.get(name.toLowerCase()) > 1 ? `${name} (${neutral})` : name);
  });
  return tags;
}

const stringIds = list => list.filter(id => typeof id === 'string');

/** The holdings a slot rests on: [] when unknown (the slot then gets no tag, never a guess). */
export function slotHoldingIds({ fact = null, passage = null, documents = [] } = {}) {
  if (fact) return stringIds([fact.holdingId]);
  if (!passage) return [];
  if (passage.scope === 'ida_wording') return stringIds([passage.line?.holdingId, ...(Array.isArray(passage.line?.alsoHoldingIds) ? passage.line.alsoHoldingIds : [])]);
  if (passage.scope === 'digest_insurer' || passage.scope === 'digest_own') return stringIds([passage.digestLine?.holdingId]);
  if (typeof passage.holdingId === 'string') return [passage.holdingId];
  if (typeof passage.sourceDocumentId === 'string') {
    // A clause window knows only its document; a document shared by two holdings is ambiguous and is never guessed.
    const owners = [...new Set(documents.filter(entry => entry.documentId === passage.sourceDocumentId).map(entry => entry.holdingId))];
    return owners.length === 1 ? stringIds(owners) : [];
  }
  return [];
}

/** " [plan: A; B]" for the slot's holdings that have a tag, in the tags Map order; '' when none has one. */
export function planTagSuffix(tags, holdingIds) {
  const wanted = new Set(holdingIds);
  const displays = [...tags].filter(([id]) => wanted.has(id)).map(([, display]) => display);
  return displays.length > 0 ? ` [plan: ${displays.join('; ')}]` : '';
}
