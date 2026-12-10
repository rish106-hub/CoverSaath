// Story focus for retrieval (S3c). A person who tells a short story ("My father is 62 ... admitted next month for a diabetic foot ulcer, will the claim be paid?")
// buries the topic words in narrative words, and keyword retrieval then misses its relevance floor (50% of all content terms) or ranks an off-topic line first.
// storyFocus() returns the topic words only, as parts split by "; " so retrieval runs per topic. The service uses it for retrieval only: the model, the declines,
// the verdict and the residual checks keep reading the full question. Pure, no I/O, no model call.
// WHY code and not the router: the router rewrite would not strip the story, costs an extra paid call and about 5 s per turn, and would hide the age and dates
// a pre-existing-disease answer needs from the model (see docs/build/specs/S3.md, options considered).

import { WEAK, contentTerms } from './clause-answer.js';
import { FAMILY_RELATION_WORDS } from './chat-intent.js';

// Closed list of narrative words, exact lowercase tokens. A word that names a covered topic ("room", "rent", "maternity") must never be added here.
export const STORY_WORDS = new Set(`he she his her him hers we us they them mine myself himself herself was were had has been got gets getting went go going gone came come coming
did done doing now then today tomorrow yesterday tonight ago since next last recently already still just soon later earlier day days week weeks month months year years
night nights hour hours morning evening
january february march april may june july august september october november december jan feb mar apr jun jul aug sep sept oct nov dec
old age aged yr yrs admit admitted stayed told said advised diagnosed found started start began begin bought buy purchased took taken planned planning needs needed expected
due costing charged estimate approved approve make made
bill bills pocket own lakh lakhs lac lacs crore crores rs inr paisa doctor doctors parents child children kid kids
aa aaya aayi gaya gaye gayi hua hui hue rahe raha rahi kiya kiye kar karna karne karni karun karu karen karaya karaye karwaya karwaye karwani tha thi ho hona hone hoga hogi
hota hote milega milegi milta dega degi deta dena padega padegi bharega bharegi bana bani jeb baaki bacha bachi kaun kaise kahan kyun hi wala wali wale se ko mein me par pe
aur ya bhi toh to ne baad pehle liye apni apna apne mujhe mujhko humein hum unka unki uska uski ye yeh woh wo agle agla pichle pichla mahine mahina hafte hafta saal din raat
kal aaj abhi`.split(/\s+/));

const RELATION_TOKEN = new RegExp(`^${FAMILY_RELATION_WORDS}$`, 'iu');
// Retrieval splits the focus into at most 3 topics (splitTopics), so a focus never carries more than 3 parts.
const MAX_PARTS = 3;
// A long-standing condition ("diabetes since 2022", "BP for 5 years") raises the pre-existing waiting period, which the story never names, so the focus adds it.
export const PED_PART = 'pre-existing waiting period';
const DISEASE = String.raw`(?:diabetes|diabetic|sugar|hypertension|hypertensive|blood\s+pressure|bp|thyroid|asthma|cholesterol|arthritis|cancer|copd|epilepsy|migraine|piles)`;
// Hinglish too: "sugar 2019 se hai", "BP 5 saal se".
const DURATION = String.raw`(?:since\s+(?:19|20)\d{2}|for\s+\d+\s+years?|from\s+(?:19|20)\d{2}|(?:19|20)\d{2}\s+se|\d+\s+saal\s+se)`;
// Only a coverage or claim ask wants the waiting period: "should he stop insulin before surgery" is medical advice, which a decline owns, and its retrieval must not move.
export const COVERAGE_ASK = /\b(?:claims?|covered|cover|paid|pay|approved|admitted|admit|hospitali[sz]ed|reimburse\w*|milega|milegi)\b/i;
const LONG_STANDING_DISEASE = new RegExp(String.raw`\b${DISEASE}\b(?:\W+[\p{L}\p{N}]+){0,3}?\W+${DURATION}`, 'iu');

// Weak words count in both raw and stemmed form, as residualTerms does: WEAK holds unstemmed words while contentTerms returns stems.
const WEAK_FORMS = new Set([...WEAK].flatMap(word => [word, ...contentTerms(word)]));

/** The topic words of a story-shaped question as "topic one; topic two", or null when the question is not a story or the focus would not change retrieval. */
export function storyFocus(question) {
  const text = String(question ?? '').normalize('NFKC');
  const sentences = text.split(/(?<=[.!?])\s+|\n+/).map(part => part.trim()).filter(Boolean);
  const words = text.match(/[\p{L}\p{N}]+/gu) ?? [];
  if (sentences.length < 2 && words.length < 14) return null;
  const parts = [];
  for (const sentence of sentences) {
    const kept = (sentence.toLowerCase().match(/\p{L}[\p{L}-]*/gu) ?? [])
      .filter(token => !STORY_WORDS.has(token) && !RELATION_TOKEN.test(token) && contentTerms(token).length > 0);
    const part = kept.join(' ');
    if (part !== '' && !parts.includes(part)) parts.push(part);
  }
  // First topic sentence plus the last two: the opening sentence usually names the treatment ("Mummy needs cataract surgery"), the closing ones the question.
  const topical = parts.length > MAX_PARTS ? [parts[0], ...parts.slice(-(MAX_PARTS - 1))] : parts;
  const focus = topical.join('; ');
  if (focus === '') return null;
  const focusTerms = contentTerms(focus);
  if (!focusTerms.some(term => !WEAK_FORMS.has(term))) return null;
  const questionTerms = contentTerms(text);
  // Nothing was stripped: the full question already is the topic, so retrieval keeps it unchanged.
  if (focusTerms.length === questionTerms.length && focusTerms.every(term => questionTerms.includes(term))) return null;
  // The extra part takes the third slot, so with a long story it replaces the middle topic rather than being cut off by splitTopics.
  if (!COVERAGE_ASK.test(text) || !LONG_STANDING_DISEASE.test(text)) return focus;
  const room = topical.length >= MAX_PARTS ? [topical[0], topical.at(-1)] : topical;
  return [...room, PED_PART].join('; ');
}
