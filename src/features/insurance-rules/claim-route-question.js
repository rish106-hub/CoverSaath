// Claim-route question matcher (#503 T1): decides whether a chat message asks which cover to claim from,
// or whether to claim at all versus paying cash. Pure code, no database, no model call.
// Why it exists: the chat needs a narrow, whole-question intent for "which policy should I claim from" so a later
// task can answer it with a code-built card. Claim outcome questions ("will my claim be approved") must keep their decline.
//
// WHY every word must be accounted for: a route shape alone also matches look-alikes ("which policy covers knee
// replacement", "should I claim from group or retail lekin should papa take insulin"). A deny-list of bad words is
// not the guard, because new spellings and added clauses keep slipping past it. Instead every token of the question must
// belong to the closed route vocabulary, a family relation, an amount, or a treatment word. One unknown word refuses the
// whole question. The cost is cautious false refusals ("mum's surgery tomorrow" is refused); that is accepted, since a
// refused question falls back to today's reply.
// Rejected alternative: widening the existing product-advice regex; broad intent regexes hid real answers before.
import { FAMILY_RELATION_WORDS, treatmentWordsIn, isClaimDecisionQuestion } from './chat-intent.js';
import { TREATMENT_CATEGORY } from './claim-route-inputs.js';

const COVER = String.raw`(?:polic(?:y|ies)|covers?|insurance|plan|mediclaim|floater|top-?up)`;
const COVER_KIND = String.raw`(?:group|office|company|employer'?s?|corporate|work|retail|personal|own|individual|family|floater|top-?up|base|govt|government|cghs|esi|echs|pmjay|ayushman|psu|mediclaim|apni|apna)`;
const USE_VERB = String.raw`(?:claim(?:ing)?|use|using|file|lagau?n?|istemal)`;
const CASH = String.raw`(?:cash|out\s+of\s+(?:my\s+)?pocket|pay\s+(?:it\s+)?myself|pay\s+ourselves|khud|apne\s+paise)`;

// Route shapes: a choice between covers, between claiming and paying cash, or which cover goes first.
const SHAPES = [
  new RegExp(String.raw`\b(?:which|kaunsi|konsi|kaun\s+si|kis)\b(?:\s+\w+){0,4}?\s+${COVER}\b.*\b${USE_VERB}\b`, 'i'),
  new RegExp(String.raw`\b(?:which|kaunsi|konsi|kis)\b(?:\s+(?:one|cover|policy))?\b.*\b${USE_VERB}\b.*\bfirst\b`, 'i'),
  new RegExp(String.raw`\bclaim(?:ing)?\b.*\b(?:or|ya|than|vs|versus)\b.*\b${CASH}\b|\b${CASH}\b.*\b(?:or|ya|than|vs|versus)\b.*\bclaim(?:ing)?\b`, 'i'),
  new RegExp(String.raw`\b${COVER_KIND}\b.*\b(?:or|ya|vs|versus)\b.*\b${COVER_KIND}\b`, 'i'),
  new RegExp(String.raw`\b(?:worth|sense)\b.*\bclaim(?:ing)?\b`, 'i'),
  new RegExp(String.raw`\b${USE_VERB}\b.*\bfirst\b.*\b(?:rest|balance|remaining|baaki|baki)\b`, 'i'),
];
const CLAIM_VS_CASH_SHAPE = SHAPES[2];

// A choice is being asked, not a fact.
const DECIDE = /\b(?:should|shall|do|karun|karu|karoon|karein|karen|chahiye|better|best|worth|sense|du|dun|doon)\b/i;

const VOCAB = new Set(`i we me my our mine us the a an to for of on from in with at this that it its is are am be should shall would could can do does
which what one ones first then rest balance remaining and or than vs versus better best worth sense makes make
policy policies cover covers insurance plan plans mediclaim group office company employer employers corporate work retail personal own individual family floater
top up topup top-up base super govt government scheme cghs esi echs pmjay ayushman psu bonus ncb no claim claims claiming file use using pay paying myself ourselves
cash pocket out money bill amount hospital hospitalisation hospitalization treatment surgery operation admission delivery expenses cost rs inr lakh lakhs k thousand
hazaar hazar emergency planned cashless reimbursement keep save protect lose losing go
kaunsi konsi kaun si kis kisme kismein se mein me ka ke ki ko karun karu karoon karein karen karna kare chahiye ya du dun doon de bharun bharu khud apni apna apne paise
wali wala waali wale hai kya liye pehle baaki baki ab mera meri mere hum main mai lagau lagaun istemal`.split(/\s+/));
const RELATION = new RegExp(String.raw`^(?:${FAMILY_RELATION_WORDS}|parents?|in-laws?)(?:'?s)?$`, 'i');
const MONEY = /^(?:₹?\d[\d,]*(?:\.\d+)?(?:k|l)?|₹)$/i;

// WHY one closed list shared with the adapter: a treatment word the route card can classify (TREATMENT_CATEGORY) must also be a word this
// matcher accepts, otherwise "skin", "cosmetic" or "knee replacement" ask a routable question that is refused at the door. The list is still
// closed (exact phrases with an optional plural), so there is no open slot and no fuzzy match.
const escapeRegExp = (phrase) => phrase.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ADAPTER_TREATMENT_PHRASES = Object.values(TREATMENT_CATEGORY).flat()
  .map((phrase) => new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(phrase)}(?:s|es)?(?![\\p{L}\\p{N}])`, 'giu'));

export function isClaimRouteQuestion(message) {
  const text = String(message ?? '').normalize('NFKC').toLowerCase().trim();
  if ((text.match(/\?/g) ?? []).length > 1) return false;
  // The insurer-outcome decline is never lifted.
  if (isClaimDecisionQuestion(text)) return false;
  if (!SHAPES.some(shape => shape.test(text))) return false;
  if (!DECIDE.test(text) && !CLAIM_VS_CASH_SHAPE.test(text)) return false;
  const treatment = new Set(treatmentWordsIn(text).flatMap(word => word.split(/\s+/)));
  for (const phrase of ADAPTER_TREATMENT_PHRASES) {
    for (const match of text.matchAll(phrase)) for (const word of match[0].toLowerCase().split(/\s+/)) treatment.add(word);
  }
  const tokens = text.replace(/[?!.,;:()"]/g, ' ').replace(/\b(\w+)'s\b/g, '$1').split(/\s+/).filter(Boolean);
  return tokens.every(token => VOCAB.has(token) || RELATION.test(token) || MONEY.test(token) || treatment.has(token));
}
