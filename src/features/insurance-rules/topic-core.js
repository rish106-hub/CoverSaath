// Topic-core reader for cosmetic, maternity and AYUSH asks (#663).
// WHY it exists: clauseVerdict takes its topic words from the ask itself, so Hinglish verbs ("kharcha uthati"), Indic-script words and story filler
// counted as topic words and no printed clause carried all of them; the person got "Depends" where the plain English ask gets a clear Yes/No.
// This module maps an ask to its plain core ask ("Is maternity covered?") ONLY when every token is a known topic word or a known filler word.
// Any unknown word (burn, accident, wait, months, not, nahi, limit ...) returns null and the caller keeps today's path: a carve-out, a negation or a
// waiting-period question must never be flattened into the plain topic ask. Pure code, no model call, no I/O. FOR LEGAL REVIEW: none is user-visible.

const normalise = text => String(text ?? '').normalize('NFKC').toLowerCase().replace(/[’']/g, "'");
const tokensOf = text => normalise(text).match(/[\p{L}\p{M}\p{N}']+/gu) ?? [];

export const TOPIC_CORE_ASKS = Object.freeze({
  cosmetic: 'Is cosmetic or plastic surgery covered?',
  maternity: 'Is maternity covered?',
  ayurveda: 'Is Ayurvedic treatment in hospital covered?',
  homeopathy: 'Is Homeopathic treatment in hospital covered?',
  ayush: 'Is AYUSH treatment covered?',
});

// Topic words per core, one array per script. A phrase is a space-separated run of consecutive tokens ("plastic surgery").
const TOPIC_WORDS = Object.freeze({
  cosmetic: Object.freeze([
    // English and romanised Hinglish
    'cosmetic', 'cosmetics', 'aesthetic', 'plastic surgery', 'plastic sargery',
    // Devanagari
    'कॉस्मेटिक', 'कास्मेटिक', 'कॉस्मेटिक्स', 'प्लास्टिक सर्जरी',
    // Gujarati
    'કોસ્મેટિક', 'પ્લાસ્ટિક સર્જરી',
    // Tamil
    'காஸ்மெடிக்', 'ஒப்பனை', 'பிளாஸ்டிக் சர்ஜரி', 'பிளாஸ்டிக் அறுவை',
    // Telugu
    'కాస్మెటిక్', 'ప్లాస్టిక్ సర్జరీ',
    // Bengali
    'কসমেটিক', 'প্লাস্টিক সার্জারি',
  ]),
  maternity: Object.freeze([
    // English and romanised Hinglish
    'maternity', 'pregnancy', 'pregnant', 'delivery', 'childbirth', 'garbhavastha', 'prasav', 'caesarean', 'cesarean', 'csection', 'c section',
    // Devanagari
    'मैटरनिटी', 'प्रेग्नेंसी', 'प्रेग्नेंट', 'गर्भावस्था', 'गर्भवती', 'प्रसव', 'प्रसूति', 'डिलीवरी',
    // Gujarati
    'મેટરનિટી', 'પ્રેગ્નન્સી', 'ગર્ભાવસ્થા', 'પ્રસૂતિ', 'ડિલિવરી',
    // Tamil
    'மெட்டர்னிட்டி', 'மகப்பேறு', 'கர்ப்பம்', 'பிரசவம்', 'டெலிவரி',
    // Telugu
    'మెటర్నిటీ', 'ప్రసూతి', 'గర్భం', 'గర్భధారణ', 'ప్రసవం', 'డెలివరీ',
    // Bengali
    'ম্যাটারনিটি', 'প্রেগন্যান্সি', 'গর্ভাবস্থা', 'গর্ভবতী', 'প্রসব', 'ডেলিভারি',
  ]),
  ayurveda: Object.freeze([
    'ayurveda', 'ayurvedic', 'ayurvedik',
    'आयुर्वेद', 'आयुर्वेदिक',
    'આયુર્વેદ', 'આયુર્વેદિક',
    'ஆயுர்வேதம்', 'ஆயுர்வேத',
    'ఆయుర్వేద', 'ఆయుర్వేదం',
    'আয়ুর্বেদ', 'আয়ুর্বেদিক',
  ]),
  homeopathy: Object.freeze([
    'homeopathy', 'homeopathic', 'homoeopathy', 'homoeopathic',
    'होम्योपैथी', 'होम्योपैथिक', 'होमियोपैथी',
    'હોમિયોપેથી',
    'ஹோமியோபதி',
    'హోమియోపతి',
    'হোমিওপ্যাথি',
  ]),
  // Unani, Siddha and naturopathy are AYUSH systems with no core of their own.
  ayush: Object.freeze([
    'ayush', 'unani', 'siddha', 'naturopathy',
    'आयुष', 'यूनानी', 'सिद्ध', 'नेचुरोपैथी',
    'આયુષ', 'યુનાની',
    'ஆயுஷ்', 'சித்தா', 'யுனானி',
    'ఆయుష్', 'యునాని', 'సిద్ధ',
    'আয়ুষ', 'ইউনানি', 'সিদ্ধ',
  ]),
});

// Filler: the ask words of clause-verdict.js ASK08_WORDS and ASK08_FILLER (copied, not imported: clause-verdict.js imports this module), minus the
// topic words themselves, which live in TOPIC_WORDS above.
const ASK_WORDS = Object.freeze(`is are am does do will would can could my our the a an any this for under in of me us i we policy plan insurance cover covers covered
coverage included include includes payable paid to change appearance or and fully full completely kya hai hain mein ka ki ke
treatment treatments procedure procedures operation operations surgery surgeries
stuff things thing etc ya mai hoti hota hote milti milta milega milegi bhi wala wali wale`.split(/\s+/));
// English story and ask words that say nothing about the case.
const ENGLISH_FILLER = Object.freeze(`what whether about get getting done want wants planning thinking doctor said suggested advised please pls tell know if it
expenses expense cost costs bill bills pay pays claim hospital hospitalisation hospitalization wife husband mother mom mum father dad sister daughter son ji sir`.split(/\s+/));
// Romanised Hinglish function and relation words.
const HINGLISH_FILLER = Object.freeze(`ho hoga hogi me se par ko kharcha kharche uthati uthata uthayegi uthayega deti deta degi dega karti karta karegi karega
mera meri mere hamara hamari humara humari apni apna bima beema ilaj ilaaj biwi patni beti maa mummy papa batao bataiye bataye kripya kaun kitna kitni toh to na`.split(/\s+/));
// Per-script function words: question particle, is/are, in, of, my, policy, insurance, cover, covered, expense, will pay, treatment, hospital.
const DEVANAGARI_FILLER = Object.freeze('क्या है हैं में का की के को से पर मेरी मेरा मेरे पॉलिसी पालिसी बीमा इलाज खर्च खर्चा कवर कवरेज कवर्ड सर्जरी होगा होगी मिलेगा मिलेगी उठाती उठाता देती देता अस्पताल'.split(' '));
const GUJARATI_FILLER = Object.freeze('શું છે માં નો ની ના ને થી પર મારી મારો મારું પોલિસી વીમો વીમા સારવાર સર્જરી ખર્ચ કવર કવરેજ થશે મળશે હોસ્પિટલ'.split(' '));
const TAMIL_FILLER = Object.freeze('உள்ளதா உள்ளது என்னுடைய எனது பாலிசி காப்பீடு சிகிச்சை சர்ஜரி அறுவை செலவு செலவுகள் கவர் கவரேஜ் மருத்துவமனை மருத்துவமனையில் கிடைக்குமா'.split(' '));
const TELUGU_FILLER = Object.freeze('ఉందా ఉంది నా పాలసీ బీమా చికిత్స సర్జరీ శస్త్రచికిత్స ఖర్చు ఖర్చులు కవర్ కవరేజ్ ఆసుపత్రి అవుతుందా'.split(' '));
const BENGALI_FILLER = Object.freeze('কি কী আছে আমার পলিসি বীমা চিকিৎসা অস্ত্রোপচার সার্জারি খরচ কভার কভারেজ হাসপাতাল হাসপাতালে হবে হয়'.split(' '));

const FILLER = new Set([ASK_WORDS, ENGLISH_FILLER, HINGLISH_FILLER, DEVANAGARI_FILLER, GUJARATI_FILLER, TAMIL_FILLER, TELUGU_FILLER, BENGALI_FILLER]
  .flatMap(words => words.map(word => normalise(word))));

// phrase tokens -> core, longest phrase first so "plastic surgery" is read before any single word.
const PHRASES = Object.freeze(Object.entries(TOPIC_WORDS)
  .flatMap(([core, words]) => words.map(word => ({ core, tokens: tokensOf(word) })))
  .sort((a, b) => b.tokens.length - a.tokens.length));

const MAX_ASK_CHARS = 300;

/** Returns the plain core ask for an ask made only of one topic's words plus filler, else null. */
export function coreTopicAsk(text) {
  const raw = String(text ?? '');
  if (raw.length === 0 || raw.length > MAX_ASK_CHARS) return null;
  const tokens = tokensOf(raw);
  if (tokens.length === 0 || tokens.some(token => /\p{N}/u.test(token))) return null;
  const cores = new Set();
  for (let at = 0; at < tokens.length;) {
    const phrase = PHRASES.find(item => item.tokens.every((token, offset) => tokens[at + offset] === token));
    if (phrase) { cores.add(phrase.core); at += phrase.tokens.length; continue; }
    // Any word that is neither a topic word nor a filler word keeps today's path.
    if (!FILLER.has(tokens[at])) return null;
    at += 1;
  }
  return cores.size === 1 ? TOPIC_CORE_ASKS[[...cores][0]] : null;
}
