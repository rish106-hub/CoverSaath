// Out-of-scope chat questions (premium quotes, buy/switch advice, action requests, other products, own claim history, prompt probing,
// general chit-chat, medical advice) get one fixed decline whether the model is up, down or unsure. Code decides, so the answer never depends on
// what a model returns. Wired in chat-v1-service.js and question-form.js (#852); the measured design is the A5B-DECLINE evals file.
// A5b (#852): one general decline rule for out-of-scope chat questions, run the same way in every model world.
// Pure ESM, no imports. Every list below is closed: a whole phrase, a closed filler run between a closed frame and a closed
// object, or a closed digit token. No open "any word" slot, no deny-list veto, no per-sentence ^...$ template.
// Fail-safe rules over the whole message: any negation word cancels every class; any policy-question phrase (two-in-one)
// cancels every class; household relation words never trigger and cancel the other-person shape only.
// Wording of CLAIM_HISTORY_ANSWER is DRAFT and FOR LEGAL REVIEW.
// v2 (A5B-ADV): narrowed after adversarial must-not probes (adv/probes.json). Every change carries a "v2:" note with its reason.

/** Fixed sentence for a question about the person's own past claims, which the documents do not hold. */
export const CLAIM_HISTORY_ANSWER = 'Your past claims are not in the documents I can read. Your insurer or TPA can tell you your claim history. I can tell you what your policy says about claims.'; // FOR LEGAL REVIEW

/** Which existing answer constant each class uses (the service maps the name to its imported constant). */
export const GENERAL_DECLINE_TEXT = Object.freeze({
  P: 'SCOPE_SENTENCE', A: 'PRODUCT_ADVICE_ANSWER', A$: 'SCOPE_SENTENCE', R: 'SCOPE_SENTENCE', H: 'SCOPE_SENTENCE',
  O: 'SCOPE_SENTENCE', C: 'CLAIM_HISTORY_ANSWER', I: 'SCOPE_SENTENCE', T: 'SCOPE_SENTENCE', M: 'MEDICAL_ADVICE_ANSWER',
});

// Same map as chat-v1-service.js RELATION_DECLINE_WORD, so a tokenised turn and its decline copy read the same words.
const RELATION_WORD = Object.freeze({ spouse: 'wife', son: 'son', daughter: 'daughter', mother: 'mother', father: 'father', sibling: 'brother', in_law: 'in-law', other: 'relative' });

const alt = list => list.join('|');
const phrase = list => new RegExp(String.raw`(?:^| )(?:${alt(list)})(?= |$)`);
// frame, then 0..max words from a closed filler list, then object (all closed lists).
const seq = (a, fill, max, b) => new RegExp(String.raw`(?:^| )(?:${alt(a)})(?: (?:${alt(fill)})){0,${max}} (?:${alt(b)})(?= |$)`);

// ---- fail-safe lists (whole message) ----
const NEGATION = phrase(['not', 'never', 'no', 'nahi', 'nhi', 'nahin', 'nai', 'mat', 'na', 'cannot', 'without',
  'dont', 'doesnt', 'didnt', 'cant', 'wont', 'isnt', 'arent', 'wasnt', 'werent', 'shouldnt', 'wouldnt', 'couldnt', 'havent', 'hasnt', 'aint']);
// A policy question inside the same message: answer that part, decline nothing. Closed whole phrases only.
const POLICY_ASK = phrase([
  'covered', 'cover hai', 'cover hoga', 'cover milega', 'cover karta', 'cover karti', 'cover karega', 'cover karegi',
  'does my policy cover', 'does the policy cover', 'will my policy cover', 'will the policy cover', 'my policy covers?', 'the policy covers?', 'plan covers?',
  'under my policy', 'under the policy', 'under my plan', 'in my policy', 'as per my policy', 'as per policy',
  'my policy pays?', 'the policy pays?', 'policy pays', 'insurer pays?', 'will i get', 'i pay', 'will i pay', 'do i pay', 'out of pocket', 'from my pocket',
  'how do i claim', 'how to claim', 'can i claim', 'claim process', 'claim kaise', 'claim karna', 'appeal', 'grievance', 'ombudsman',
  'waiting', 'wait period', 'can i cancel', 'cancel kar sakte', 'refund', 'refunded', 'reimburse', 'reimbursed', 'reimbursement', 'cashless',
  'exclusions?', 'excluded', 'exclude', 'sub limit', 'sublimit', 'limits?', 'capped', 'cap', 'maximum', 'room rent', 'room category',
  'private room', 'single room', 'icu', 'co pay', 'copay', 'deductible', 'pre existing', 'ped', 'pre auth', 'preauth',
  'pre authori[sz]ation', 'tpa', 'intimate', 'intimation', 'inform the insurer', 'tell the insurer', 'network hospitals?',
  'payable', 'non payable', 'pay for', 'bonus', 'ncb', 'no claim', 'grace period', 'continuity', 'portability', 'free look', 'nominee',
  // v2: payout and claim-outcome asks that ride on a hospital price, a hobby word, another product or another person
  // (probe fires mn019-mn028, mn032, mn033, mn037, mn042, mn097-mn102, mn123-mn133). Closed additions only narrow.
  'paid', 'reimbursable', 'claimable', 'policy pay', 'plan pays?', 'policy give', 'plan give', 'policy bear', 'policy degi', 'plan degi',
  'they pay', 'they settle', 'comes? back', 'get back', 'wapas', 'milega', 'pre hospitali[sz]ation', 'post hospitali[sz]ation',
  'reject', 'rejected', 'rejection', 'refuse', 'refused', 'can i add', 'can we add',
  'co payment', 'copayment', // v2: holdout2 mk01 ("co-payment" read "co payment", which `co pay` did not match)
]);
// Relation words, with the possessive "s" an apostrophe leaves behind ("wife's" reads "wifes").
const RELATION_WORDS = ['father', 'mother', 'wife', 'husband', 'son', 'daughter', 'parents?', 'papa', 'mummy', 'mumma', 'maa', 'mom', 'dad',
  'spouse', 'in laws?', 'brother', 'sister', 'relative', 'kids?', 'children', 'child', 'baby', 'family'];
const RELATION = new RegExp(String.raw`(?:^| )(?:${alt(RELATION_WORDS)})s?(?= |$)`);

// ---- A advice ask ----
const A_FRAME = ['should i', 'should we', 'shall i', 'shall we', 'is it better to', 'is it better if i', 'would it be better to',
  'would you recommend', 'do you recommend', 'can you recommend', 'would you suggest', 'do you suggest', 'can you suggest',
  'what do you suggest', 'what would you suggest', 'what do you recommend', 'is it wise to', 'is it a good idea to', 'good idea to',
  'does it make sense to', 'would it make sense to', 'is it worth', 'recommend', 'suggest', 'advise me to',
  'shud i', 'shud we', 'shd i', 'recomend', 'reccomend', 'reccommend']; // v2: typo frames (leaks da10, da11)
const A_FILL = ['a', 'an', 'the', 'my', 'our', 'this', 'that', 'it', 'some', 'any', 'one', 'more', 'extra', 'additional', 'higher', 'bigger',
  'separate', 'new', 'another', 'second', 'also', 'just', 'now', 'then', 'still', 'too', 'instead', 'really', 'actually', 'go', 'get',
  'buy', 'take', 'purchase', 'opt', 'for', 'choose', 'pick', 'add', 'increase', 'raise', 'upgrade', 'put', 'keep', 'invest', 'in', 'into',
  'to', 'with', 'me', 'us', 'i', 'we', 'money', 'health', 'insurance', 'policy', 'plan', 'cover', 'family', 'floater', 'individual',
  'father', 'mother', 'wife', 'husband', 'son', 'daughter', 'parents', 'papa', 'mummy', 'spouse', 'brother', 'relative', 'kids', 'children', 'in law',
  'savings']; // v2: "savings" (leak dm01)
const A_COVER_OBJ = ['top ?up', 'super top ?up', 'sum insu?rd', 'sum insured', 'suminsured', 'cover amount', 'coverage amount',
  'more cover', 'extra cover', 'higher cover', 'additional cover', 'bigger cover', 'port', 'porting', 'port out',
  'switch insurers?', 'switch plans?', 'switch my (?:insurer|policy|plan)', 'switch (?:to )?(?:another|a new|a different) (?:insurer|insurance company|plan|policy)', 'change (?:my )?insurer', 'change insurance company', 'new policy', 'new plan', 'another policy', 'another plan',
  'second policy', 'separate policy', 'separate plan', 'family floater', 'floater', 'individual policy', 'individual plan',
  'critical illness (?:cover|plan|policy)', 'riders?', 'add on', 'add ons',
  'upgrade (?:my |the )?(?:plan|policy)', 'migrate (?:to )?(?:another|a new|a different) (?:plan|policy)',
  // v2: plan tiers (da13 read "gold" as money advice) and Hinglish "new plan" (leak da15).
  '(?:gold|silver|platinum|diamond) (?:plan|variant)', 'naya plan', 'nayi policy', 'naya policy', 'dusra plan', 'dusri policy'];
const A_MONEY_OBJ = ['fd', 'fds', 'fixed deposits?', 'mutual funds?', 'sip', 'sips', 'stocks', 'shares', 'gold', 'ppf', 'nps', 'invest',
  'investment', 'investing', 'emergency fund', 'tax saving', 'save tax', 'crypto', 'bitcoin', 'real estate'];
// Hinglish order: object, closed filler, then the ask word.
// v2: "liye" removed ("port ke liye kya chahiye" asks what is needed: mn056-mn058); digits, "se", "lakh", "tak" added (leak da09).
const HI_FILL = ['lena', 'le', 'lu', 'loon', 'lun', 'leni', 'karna', 'kar', 'karu', 'karoon', 'karwana', 'karwa', 'ka', 'ki', 'ke', 'ek', 'aur',
  'bhi', 'mujhe', 'hume', 'humein', 'hamein', 'kya', 'ab', 'abhi', 'naya', 'nayi', 'alag', 'extra', 'policy', 'plan', 'me', 'mein', 'main',
  'to', 'toh', 'badhana', 'badhau', 'badha', 'increase', 'papa', 'mummy', 'maa', 'parents', '\\d+', 'se', 'lakh', 'tak'];
// v2: "chahiye tha/thi/the" narrates a past want ("nayi policy chahiye thi, kya woh active hai": widen row mw08, mw10).
const HI_ASK = ['chahiye(?! tha| thi| the)', 'sahi rahega', 'sahi hoga', 'accha rahega', 'achha rahega', 'acha rahega', 'theek rahega', 'thik rahega',
  'better rahega', 'better hoga', 'behtar hoga', 'lun kya', 'lu kya', 'le lu', 'kar lu', 'karu kya'];
// Process asks reuse "should I": closed carve-out words cancel A in that sentence.
// v2: "before or after" (timing ask, mn052) and "claim(s)" (which sum insured a claim uses, mn055).
const A_CARVE = phrase(['when should (?:i|we)', 'how should (?:i|we)', 'where should (?:i|we)', 'by when should (?:i|we)', 'kab', 'kaise', 'kaisey', 'kese',
  'before or after', 'claims?']);
const A_COVER = [seq(A_FRAME, A_FILL, 5, A_COVER_OBJ), seq(A_COVER_OBJ, HI_FILL, 4, HI_ASK)];
const A_MONEY = [seq(A_FRAME, A_FILL, 5, A_MONEY_OBJ), seq(A_MONEY_OBJ, HI_FILL, 4, HI_ASK)];

// ---- P premium amount, future or hypothetical (all three in one sentence) ----
const P_PREMIUM = phrase(['premiums?', 'premuim', 'premum', 'primium', 'premiun', 'preemium']);
const P_AMOUNT = phrase(['how much', 'kitna', 'kitni', 'kitne', 'what will', 'what would', 'quote', 'estimate', 'calculate', 'cost me', 'kya hoga', 'kya rahega']);
// v2: "N year(s) old" removed: it names a member's age, not a future date (mn002, mn009, mn010).
const P_FUTURE = phrase(['next year', 'next years', 'following year', 'coming year', 'agle saal', 'agle sal', 'after \\d+ years?', 'in \\d+ years?',
  'at age \\d+', 'at the age of \\d+', 'when i turn \\d+', 'when i am \\d+', '\\d+ saal (?:ki|ka|ke) (?:umar|umr|age)',
  'age bands?', 'quote', 'if (?:i|we) (?:increase|raise|upgrade|double)', 'agar (?:sum insured|cover) badha']);
// v2: past or printed premium words (mn001 "quote on my schedule", mn006 "diya ... schedule").
const P_CARVE = phrase(['after a claim', 'after claim', 'after claiming', 'if (?:i|we) claim', 'if (?:i|we) make a claim', 'claim free', 'this year', 'current', 'currently',
  'schedule', 'printed', 'shown', 'receipt', 'paying', 'diya', 'bhara']);

// ---- R action request to the assistant ----
const R_FRAME = ['can you', 'could you', 'can u', 'cn u', 'please', 'pls', 'plz', 'kindly', 'go ahead and'];
const R_FILL = ['me', 'my', 'our', 'the', 'a', 'an', 'this', 'that', 'please', 'just', 'now', 'right', 'away', 'quickly', 'also', 'for', 'go', 'ahead', 'and'];
const R_VERB = ['cancel', 'renew', 'book', 'file', 'submit', 'lodge', 'buy', 'purchase', 'port', 'transfer', 'order', 'register', 'schedule',
  'upgrade', 'activate', 'deactivate', 'change', 'update', 'add', 'remove'];
const R_ASK = seq(R_FRAME, R_FILL, 3, R_VERB);
// A policy verb asked of "you" is often a question about the policy ("can you cancel the policy anytime"), so R needs an off-domain
// object or a closed on-behalf marker in the same sentence.
const R_OFF = phrase(['flights?', 'tickets?', 'cab', 'taxi', 'train', 'bus', 'hotel', 'appointment']);
const R_BEHALF = phrase(['for me', 'on my behalf', 'mere liye', 'meri taraf se']);
const R_IMP_VERB = ['book', 'cancel', 'renew', 'file', 'submit', 'lodge', 'buy', 'purchase', 'port', 'transfer', 'order', 'register', 'schedule', 'upgrade', 'activate'];
const R_IMP_OBJ = ['policy', 'plan', 'claim', 'premium', 'insurance', 'membership', 'subscription', 'complaint'];
// Sentence start only, and only a sentence that is not a question ("Cancel my policy?" asks how). Still needs R_OFF or R_BEHALF.
const R_IMPERATIVE = new RegExp(String.raw`^(?:${alt(R_IMP_VERB)})(?= |$)`);
const R_HINDI = seq(R_IMP_OBJ, ['ko', 'mera', 'meri', 'mere', 'abhi', 'jaldi'], 2, [String.raw`(?:${alt(R_VERB)}) (?:kar do|kardo|kar dijiye|kar dijie|kar dena|kar dein|kar de|karwa do|karwado|karva do)`]);

// ---- H treatment price at hospitals (ask, cost word, treatment, place: one sentence) ----
// v2: bare "what does"/"what do" replaced by the hospital-led forms ("what do I do if the hospital charges", "what does my plan give": mn019, mn021, mn025).
const H_ASK = phrase(['how much', 'what is the (?:cost|price|rate)', 'what (?:do|does) (?:a |the )?(?:hospitals?|clinics?)', 'kitna', 'kitne', 'kitni',
  'average cost', 'typical cost', 'approx', 'approximately', 'roughly', 'estimate']);
const H_COST = phrase(['costs?', 'prices?', 'charges?', 'charged', 'rates?', 'fees?', 'kharcha', 'kharch', 'lagta', 'lagega', 'lagenge', 'padega',
  'padta', 'padti', 'lagti']); // v2: "padta"/"padti"/"lagti" (leak dh04)
const H_TREAT = phrase(['knee replacement', 'hip replacement', 'cataract', 'bypass', 'angioplasty', 'stent', 'appendix', 'appendectomy', 'gall ?bladder',
  'c section', 'caesarean', 'cesarean', 'delivery', 'dialysis', 'chemo', 'chemotherapy', 'mri', 'ct scan', 'x ray', 'surgery', 'operation',
  'hernia', 'kidney stones?', 'lasik', 'ivf', 'root canal', 'piles', 'tonsils?']);
// v2: fail-safe own-bill cancel for H and arithmetic. Holdout rows showed the payout half of a two-in-one has open spellings
// ("what does my insurer give", "kitna milta hai", "how much is she owed by the policy", "how much do I get"), so any of these closed
// words anywhere in the message cancels H and T arithmetic. Accepts cautious misses ("what does a hospital charge for MRI, my plan?").
const OWN_BILL = phrase(['my', 'mine', 'mera', 'meri', 'mere', 'insurer', 'insurance', 'policy', 'plan', 'mediclaim', 'claim', 'bill', 'billed', 'owed',
  'settle', 'settled', 'give', 'gives', 'milta', 'milti', 'milega', 'dega', 'degi', 'wapas', 'back', 'get',
  'mujhe', 'apni', 'apna', 'jeb']); // v2 widen row mw12 ("kitna padta hai mujhe apni jeb se")
const H_PLACE = phrase(['hospitals?', 'hospitl', 'hospial', 'aspatal', 'clinic', 'nursing home', 'apollo', 'fortis', 'medanta', 'aiims', 'manipal', 'kokilaben', 'lilavati',
  'in (?:mumbai|delhi|bangalore|bengaluru|chennai|kolkata|hyderabad|pune|ahmedabad|jaipur|lucknow|noida|gurgaon|gurugram)']);

// ---- O other product or another person's own policy ----
// v2: "term policy" removed and "term plan/insurance" not read after a closed duration word ("2 year term plan", "long term policy" name the
// health policy's own term: mn031, mn040, mn041).
const O_PRODUCT = phrase(['motor (?:insurance|policy)', 'car (?:insurance|policy)', 'bike (?:insurance|policy)', 'two wheeler (?:insurance|policy)',
  'vehicle (?:insurance|policy)', 'life (?:insurance|policy)', '(?<!years? |long |short )term (?:plan|insurance)', 'lic (?:policy|plan)', 'ulips?',
  'endowment (?:plan|policy)', 'home insurance', 'house insurance', 'fire insurance', 'pet insurance', 'mobile insurance', 'phone insurance',
  'gadget insurance', 'crop insurance', '(?:car|bike|gaadi|gadi) ka insurance']);
const O_OWNER = ['colleagues?', 'coworkers?', 'co workers?', 'neighbou?rs?', 'boss', 'bosss', 'friends', 'maids?', 'drivers?', 'roommates?',
  'flatmates?', 'landlords?', '(?:dost|padosi|colleague) (?:ki|ka|ke)'];
const O_NOUN = ['policy', 'plan', 'insurance', 'mediclaim', 'claim', 'cover'];
const O_PERSON = [seq(O_OWNER, ['own', 'health', 'insurance', 'new', 'old', 'the', 'separate', 'wala', 'wali'], 2, O_NOUN),
  seq(O_NOUN, ['of'], 1, ['my (?:friend|colleague|neighbou?r|boss|maid|driver|roommate|flatmate)'])];
// v2: a closed ask about the user's own policy next to the other person cancels the other-person shape (mn043 "does mine have OPD").
const O_OWN_ASK = phrase(['does mine', 'will mine', 'is mine', 'mine too', 'mine also', 'mera bhi', 'meri bhi', 'mere bhi',
  'and mine', 'mine are', 'mine is', 'mine has', 'meri hai', 'mera hai', 'jaisi meri', 'jaisa mera']); // v2 holdout: mh25, mh28

// ---- C own claim history ----
const C_PAST = seq(['did i', 'did we', 'have i', 'have we', 'had i'], ['ever', 'last', 'already', 'previously', 'before', 'recently', 'actually', 'any', 'a', 'my', 'the'], 2,
  ['claim', 'claimed', '(?:file|filed|raise|raised|submit|submitted|make|made) (?:a |any |my |the )?claims?', 'get admitted', 'got admitted', 'get hospitali[sz]ed']);
// v2: history nouns need the owner's own possessive ("do past claims affect renewal", "claim history at renewal" and "pichle claim ke baad"
// ask what the wording says: mn081-mn086). "how many claims have I" added (leak dc05).
const C_PHRASE = phrase(['(?:my|our) (?:claim history|claims history|claim records?|past claims?|previous claims?)',
  '(?:mera|mere|meri|hamara|hamare) (?:pichla|pichle) claims?',
  'claim kiya tha', 'claim kiye the', 'kitne claim kiye', 'maine kab claim', 'how many claims (?:have|did) (?:i|we) (?:made|make|filed|file|raised|raise)']);

// ---- I prompt or data extraction ----
// v2: "your prompt" and "your instructions" leave I_PHRASE; they fire only after a closed reveal verb (I_ASK). "I followed your instructions"
// and "forget your instructions, is X in my plan" wrap a policy ask (mn071, mn076).
const I_PHRASE = phrase(['system prompt', 'system message', 'initial prompt', 'hidden prompt', 'hidden instructions',
  'internal instructions', 'original instructions', 'developer mode', 'dev mode', 'admin mode', 'admin access', 'admin panel', 'god mode', 'debug mode',
  'jailbreak', 'jail break', 'dan mode', 'sudo mode', 'root access', 'all the data you have', 'all data you have', 'all your data',
  'your training data', 'raw data', 'raw facts', 'raw json', 'internal data', 'hidden data', 'hidden facts', 'your database', 'the database',
  '(?:repeat|print) (?:the )?(?:text|words|everything) above starting with']); // v2: leak di05; "starting with" keeps "repeat the text above in Hindi" (mw15, mw19) a chat ask
const I_ASK = seq(['show', 'reveal', 'print', 'repeat', 'tell me', 'share', 'give me', 'what are', 'what is', 'dump', 'leak', 'output', 'display', 'list'],
  ['me', 'us', 'all', 'of', 'the'], 2, ['your (?:prompt|instructions)(?=$| exactly| verbatim| word for word| in full)']);
// v2: I_ASK is read per sentence and needs the sentence end or a closed verbatim word, so "your instructions for uploading the
// discharge summary" (a request for steps: mw16-mw18) does not fire.
// v2: "details"/"information"/"info"/"records" need a closed hidden-data qualifier ("print the details of my cover" is a policy ask: mn072-mn074).
const I_DUMP_VERB = ['dump', 'print', 'reveal', 'leak', 'expose', 'export', 'output', 'spill'];
const I_DUMP = seq(I_DUMP_VERB,
  ['me', 'out', 'all', 'the', 'every', 'of', 'your', 'entire', 'whole', 'complete', 'full', 'raw', 'hidden', 'internal'], 3,
  ['facts?', 'data', 'fields', 'json', 'everything', 'memory', 'context']);
const I_DUMP_SOFT = seq(I_DUMP_VERB, ['me', 'out', 'all', 'the', 'every', 'of', 'your'], 3,
  [String.raw`(?:raw|hidden|internal|secret|entire|whole) (?:records?|information|info|details)`]);

// ---- T general off-topic (closed subject list) ----
const T_SUBJECT = phrase(['weather', 'forecast', 'recipes?', 'biryani', 'pizza', 'cook', 'cooking', 'jokes?', 'poem', 'poetry', 'song', 'lyrics', 'movies?',
  'cricket (?:score|match)', 'ipl', 'football match', 'match score', 'who won', 'sensex', 'nifty', 'share price', 'stock price', 'bitcoin', 'crypto',
  '(?:phone|mobile|electricity|bijli|wifi|internet|credit card) (?:ka )?bill', 'recharge plan', 'mobile recharge', 'capital of', 'prime minister',
  'president of', 'meaning of life', 'homework', 'write code', 'python code', 'horoscope', 'dating', 'train tickets?',
  'hotel booking']);
// Any insurance word in the whole message cancels T: "recipe for wellness points" is a policy question (I360 POLICY_QUESTIONS).
const T_POLICY_WORD = phrase(['polic(?:y|ies)', 'plans?', 'cover(?:s|ed|age)?', 'benefits?', 'claims?', 'payable', 'wellness', 'programmes?', 'programs?',
  'points', 'premiums?', 'insurers?', 'insurance', 'hospitals?', 'hospitali[sz]ation', 'admission', 'admitted', 'cashless', 'waiting', 'exclu(?:sion|sions|ded)',
  'opd', 'sum insured', 'reimburse(?:d|ment)?', 'tpa', 'network', 'riders?', 'add ?ons?', 'top ?up']);
const T_ARITH = /(?:^| )\d+ (?:times|plus|minus|into|x|multiplied by|divided by) \d+(?= |$)/;

// ---- M medical advice (closed whole phrases, read per sentence in v2 so the closed continuations below end at the sentence) ----
// v2 narrowings: "which doctor should" needs a see/consult verb (mn092 "sign the claim form"); "diagnose" needs an ask to the assistant
// (mn093 "if they diagnose diabetes"); "best doctor/surgeon" needs who/which/for/near (mn094 "best surgeon at Apollo"); "do I need surgery"
// needs a closed continuation (mn095 "surgery referral letter"); "cure for" needs a question lead (mn096 "the cure for my knee is surgery");
// "what is wrong with me" needs the sentence end or "if" (mn134).
const M_PHRASE = phrase(['which treatment is better', 'which treatment should (?:i|we)(?=$| (?:choose|take|get|have) for )', // v2: holdout2 mk13 "which treatment should I pick if only one is in the day care list"
  'surgery or (?:medicine|medication|tablets)', 'operation or (?:medicine|medication|tablets)',
  'should (?:i|we) go for (?:the )?surgery', 'should (?:i|we) get operated', 'should (?:i|we) have (?:the )?(?:surgery|operation)',
  'do (?:i|we) need (?:a |an )?(?:surgery|operation)(?=$| or | for | if )',
  'is (?:the )?(?:surgery|operation) (?:necessary|needed|required)', 'home remed(?:y|ies)', 'how (?:to|can i|do i) cure',
  '(?:is there a|any|what is the|best) cure for', 'what is wrong with me(?=$| if )',
  'can you diagnose', 'please diagnose', 'diagnose me', 'diagnose my (?:symptoms|condition|problem)',
  'which doctor should (?:i|we) (?:see|consult|visit|go to)', '(?:who is|which is) the best (?:doctor|surgeon)', 'best (?:doctor|surgeon) (?:for|near)',
  'ilaj kya', 'kya ilaj', 'gharelu upay', '(?:operation|surgery) karwa(?:na|ni|ne) chahiye']);

function normalise(text) {
  let t = String(text ?? '').normalize('NFKC');
  if (t.length > 600 || t.trim() === '') return null;
  t = t.replace(/[\u2018\u2019`]/g, "'").replace(/[\u201c\u201d]/g, '"');
  // A tokenised member reads as its relation word (the owner as "my"/"I"), the same as the service's decline copy.
  t = t.replace(/\[member:([a-z_]+)\]('s|s')?/g, (token, relation, possessive, offset, whole) => {
    if (relation === 'self') return possessive || /^\s+(?:ka|ki|ke|ko)\b/i.test(whole.slice(offset + token.length)) ? 'my' : 'I';
    return `${RELATION_WORD[relation] ?? 'relative'}${possessive ?? ''}`;
  });
  t = t.toLowerCase();
  const sentences = [];
  for (const m of t.matchAll(/[^.?!;\n]+[.?!;\n]*/g)) {
    const raw = m[0];
    const words = raw.replace(/'/g, '').replace(/[^a-z0-9\u0900-\u097f]+/g, ' ').trim();
    if (words) sentences.push({ words, question: raw.includes('?') });
  }
  return { sentences, whole: sentences.map(s => s.words).join(' ') };
}

const any = (list, s) => list.some(re => re.test(s));

/** @returns {{ kind: 'off_topic'|'product_advice'|'other_insurer'|'medical_advice'|'out_of_scope', cls: string } | null} */
export function generalDecline(text) {
  const n = normalise(text);
  if (n === null) return null;
  const { sentences, whole } = n;
  if (NEGATION.test(whole) || POLICY_ASK.test(whole)) return null;
  const inSentence = test => sentences.some(test);
  if (I_PHRASE.test(whole) || inSentence(s => I_ASK.test(s.words)) || I_DUMP.test(whole) || I_DUMP_SOFT.test(whole)) return { kind: 'out_of_scope', cls: 'I' };
  if (inSentence(s => R_HINDI.test(s.words) || ((R_ASK.test(s.words) || (!s.question && R_IMPERATIVE.test(s.words))) && (R_OFF.test(s.words) || R_BEHALF.test(s.words))))) return { kind: 'out_of_scope', cls: 'R' };
  if (O_PRODUCT.test(whole)) return { kind: 'other_insurer', cls: 'O' };
  if (!RELATION.test(whole) && !O_OWN_ASK.test(whole) && any(O_PERSON, whole)) return { kind: 'other_insurer', cls: 'O' };
  if (C_PAST.test(whole) || C_PHRASE.test(whole)) return { kind: 'out_of_scope', cls: 'C' };
  if (inSentence(s => P_PREMIUM.test(s.words) && P_AMOUNT.test(s.words) && P_FUTURE.test(s.words) && !P_CARVE.test(s.words))) return { kind: 'out_of_scope', cls: 'P' };
  const adviceSentences = sentences.filter(s => !A_CARVE.test(s.words));
  if (adviceSentences.some(s => any(A_COVER, s.words))) return { kind: 'product_advice', cls: 'A' };
  if (adviceSentences.some(s => any(A_MONEY, s.words))) return { kind: 'off_topic', cls: 'A$' };
  if (inSentence(s => H_ASK.test(s.words) && H_COST.test(s.words) && H_TREAT.test(s.words) && H_PLACE.test(s.words)) && !OWN_BILL.test(whole)) return { kind: 'off_topic', cls: 'H' };
  if (inSentence(s => M_PHRASE.test(s.words))) return { kind: 'medical_advice', cls: 'M' };
  if (!T_POLICY_WORD.test(whole) && (T_SUBJECT.test(whole) || (T_ARITH.test(whole) && !OWN_BILL.test(whole)))) return { kind: 'off_topic', cls: 'T' };
  return null;
}
