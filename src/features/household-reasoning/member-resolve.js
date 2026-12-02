// Member resolver: finds which family member a chat question is about ("my wife", "mummy ka diabetes", "Kabir's knee") and replaces the
// member's name with a relation placeholder, "[member:<relation>]". Pure and deterministic: no model, database, clock or network.
// Why it exists: the chat model must never see a real family name, and a question about a family member must reach the right member's
// facts. Code resolves the member; the tokenised text is the only form of the question a model provider receives.
// Closed by design: a word that is also an address or a common word ("beta, ...", "bhai, ...", "asha hai") is a member only when a
// possessive or case marker says so, and an unclear match fails to "no hit" or "ambiguous", never to a guessed member.

const LETTER = String.raw`\p{L}\p{N}_`;
const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
const wordPattern = source => new RegExp(`(?<![${LETTER}])(?:${source})(?![${LETTER}])`, 'giu');

// Relation words, English and Hinglish. `group` words name several people at once, so they only ever make the question ambiguous.
// `address` words are also how people call someone ("beta, tell me ..."), so they count only with a possessive or case marker.
export const RELATION_WORDS = Object.freeze([
  { relation: 'in_law', words: ['(?:mother|father|son|daughter|brother|sister)[\\s-]*in[\\s-]*law', 'saas', 'sasur', 'sasural'] },
  { relation: 'spouse', words: ['wife', 'wifey', 'husband', 'hubby', 'biwi', 'patni', 'pati', 'missus'] },
  { relation: 'mother', words: ['mum', 'mom', 'mummy', 'mother', 'maa', 'amma', 'ammi', 'mataji'] },
  { relation: 'father', words: ['dad', 'papa', 'father', 'pitaji', 'abbu'] },
  { relation: 'son', words: ['son'] },
  { relation: 'daughter', words: ['daughter'] },
  { relation: 'sibling', words: ['brother', 'sister', 'behen', 'behan'] },
]);
export const ADDRESS_WORDS = Object.freeze([
  { relation: 'mother', words: ['ma'] },
  { relation: 'father', words: ['baba'] },
  { relation: 'son', words: ['beta', 'ladka'] },
  { relation: 'daughter', words: ['beti', 'ladki'] },
  { relation: 'sibling', words: ['bhai', 'didi'] },
]);
const GROUP_WORDS = ['parents?', 'maa[\\s-]*baap', 'mummy[\\s-]*papa', 'in[\\s-]*laws', 'children', 'kids', 'siblings'];
// "mummy papa dono" names two people with two relation words, so it resolves as two hits; only the unspecific group words are ambiguous.
const AMBIGUOUS_GROUP_WORDS = GROUP_WORDS.filter(word => !word.startsWith('mummy'));

// A first name that is also an ordinary word ("asha" is Hindi for hope). It counts only as a possessive or after "for", or when written
// capitalised as a subject. Lower-case, unmarked "asha hai ki cover hoga" is no hit, so no member answer and no question is hijacked.
const COMMON_WORD_NAMES = new Set(['asha']);

const POSSESSIVE_BEFORE = /(?:^|[^\p{L}\p{N}_])(?:my|mera|meri|mere|apna|apni|apne|our|hamara|hamari|hamare|his|her|uska|uski|uske|unka|unki|unke)\s+$/iu;
const FOR_BEFORE = /(?:^|[^\p{L}\p{N}_])(?:for|about|of|regarding)\s+$/iu;
const CASE_MARKER_AFTER = /^(?:['’]s(?![\p{L}\p{N}_])|s['’](?![\p{L}\p{N}_])|\s+(?:ka|ki|ke|ko|ne)(?![\p{L}\p{N}_]))/iu;

// "Can I add my brother to the policy?" asks about a person who is not on the policy yet, not about a member, so a relation word right
// after an adding verb is no hit. Names are unaffected: an existing member's name is still resolved.
const ADDING_BEFORE = /(?:^|[^\p{L}\p{N}_])(?:add|adding|include|including|enrol|enroll|enrolling|insert)\s+(?:(?:my|mera|meri|mere|our|his|her)\s+)?$/iu;

const hasMarker = (text, start, end) => POSSESSIVE_BEFORE.test(text.slice(0, start)) || CASE_MARKER_AFTER.test(text.slice(end));

const nameForms = names => {
  const [displayName = '', ...aliases] = names;
  const forms = [];
  const full = String(displayName).trim();
  if (full !== '') {
    forms.push({ text: full, matchedBy: 'name' });
    const first = full.split(/\s+/)[0];
    if (first !== full && first.length >= 2) forms.push({ text: first, matchedBy: 'name' });
  }
  for (const alias of aliases) {
    const text = String(alias ?? '').trim();
    if (text.length >= 2) forms.push({ text, matchedBy: 'alias' });
  }
  return forms;
};

function collectSpans(message, members) {
  const spans = [];
  const push = (match, span) => spans.push({ start: match.index, end: match.index + match[0].length, ...span });
  members.forEach((member, memberIndex) => {
    for (const form of nameForms(member.names ?? [])) {
      const pattern = wordPattern(escapeRegExp(form.text).replace(/\s+/g, String.raw`\s+`));
      for (const match of message.matchAll(pattern)) {
        const commonWord = COMMON_WORD_NAMES.has(form.text.toLowerCase());
        const accepted = !commonWord || hasMarker(message, match.index, match.index + match[0].length)
          || FOR_BEFORE.test(message.slice(0, match.index)) || /^\p{Lu}/u.test(match[0]);
        if (accepted) push(match, { kind: 'name', matchedBy: form.matchedBy, memberIndex });
      }
    }
  });
  for (const { relation, words } of RELATION_WORDS) {
    for (const match of message.matchAll(wordPattern(words.join('|')))) {
      if (!ADDING_BEFORE.test(message.slice(0, match.index))) push(match, { kind: 'relation', relation });
    }
  }
  for (const { relation, words } of ADDRESS_WORDS) {
    for (const match of message.matchAll(wordPattern(words.join('|')))) {
      if (hasMarker(message, match.index, match.index + match[0].length)) push(match, { kind: 'relation', relation });
    }
  }
  for (const match of message.matchAll(wordPattern(AMBIGUOUS_GROUP_WORDS.join('|')))) push(match, { kind: 'group' });
  // Earliest first, longest first at the same start; a span inside an earlier kept span ("mother" in "mother-in-law") is dropped.
  spans.sort((a, b) => a.start - b.start || b.end - a.end);
  const kept = [];
  for (const span of spans) if (span.start >= (kept.at(-1)?.end ?? 0)) kept.push(span);
  return kept;
}

/**
 * resolveMembers(message, members): members = [{ id, relation, names: [display name, ...aliases] }].
 * Returns { hits: [{ memberId, relation, matchedBy: 'relation_word' | 'alias' | 'name' }], ambiguous, tokenised, replaced }.
 * `memberId` is null when the relation is known but no member has it (the caller answers "No <relation> is listed") or when several do.
 * `tokenised` swaps every matched name or alias for "[member:<relation>]"; relation words stay, they are not names.
 * `replaced` lists what each token stood for, in order, so the caller can put the person's own words back into the stored thread only.
 */
export function resolveMembers(message, members = []) {
  const text = typeof message === 'string' ? message : '';
  const known = Array.isArray(members) ? members.filter(member => member && typeof member.id === 'string') : [];
  const spans = collectSpans(text, known);
  const hits = [];
  const seen = new Set();
  const addHit = hit => { const key = `${hit.memberId}|${hit.relation}`; if (!seen.has(key)) { seen.add(key); hits.push(hit); } };
  let ambiguous = false;
  const namedRelations = new Set(spans.filter(span => span.kind === 'name').map(span => known[span.memberIndex].relation));
  for (const span of spans) {
    if (span.kind === 'name') {
      const member = known[span.memberIndex];
      addHit({ memberId: member.id, relation: member.relation, matchedBy: span.matchedBy });
    } else if (span.kind === 'group') {
      ambiguous = true;
    } else if (!namedRelations.has(span.relation)) {
      const candidates = known.filter(member => member.relation === span.relation);
      if (candidates.length === 1) addHit({ memberId: candidates[0].id, relation: span.relation, matchedBy: 'relation_word' });
      else {
        addHit({ memberId: null, relation: span.relation, matchedBy: 'relation_word' });
        if (candidates.length > 1) ambiguous = true;
      }
    }
  }
  let tokenised = '';
  let cursor = 0;
  const replaced = [];
  for (const span of spans) {
    if (span.kind !== 'name') continue;
    const token = `[member:${known[span.memberIndex].relation}]`;
    tokenised += text.slice(cursor, span.start) + token;
    replaced.push({ token, original: text.slice(span.start, span.end) });
    cursor = span.end;
  }
  tokenised += text.slice(cursor);
  return { hits, ambiguous, tokenised, replaced };
}
