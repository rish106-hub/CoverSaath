// The question bank: the questions people most often ask about their health cover, each with the phrasings that mean the same thing.
// It exists so a common question asked in other words (or in Hinglish) is turned into one plain canonical question by code, with no model
// call. The canonical question is then answered by the existing deterministic chain from that household's own facts and memory lines.
// An entry never holds an answer: answers differ per household and per policy, so a stored answer would be wrong for everyone else.
//
// Rules for an entry:
// - `canonical` must classify to `expect` through the existing code (classifyChatMessage fact keys, or the memory intent). A test enforces it.
// - `anchors` are the topic words; a question must contain at least one of them (after normalising) to match the entry at all.
// - Phrasings are written by hand from common ways people ask. They are never copied from tests/fixtures/chat-quality/live-run-questions.json,
//   which is kept as the held-out set that measures the bank. Kept apart from LAY_TO_POLICY (insurance-synonyms.js), which widens insurer search.
// - `sources` uses the router vocabulary (ROUTER_SOURCES) so a hit can stand where a router result stands.
// Pure data; no I/O.

const entry = (id, canonical, expect, sources, anchors, phrasings) => Object.freeze({ id, canonical, expect: Object.freeze(expect), sources: Object.freeze(sources), anchors: Object.freeze(anchors), phrasings: Object.freeze([canonical, ...phrasings]) });
const FACT = ['memory_fact', 'insurer_terms'];
const WORDING = ['insurer_terms', 'own_clauses'];
const MEMORY = ['memory_fact'];

export const QUESTION_BANK = Object.freeze([
  // Cover amount and limits
  entry('sum_insured', 'What is my sum insured?', { factKeys: ['sum_insured'] }, FACT, ['sum', 'insured', 'worth', 'lakh'], [
    'how much cover do i have', 'what is the cover amount', 'total coverage amount', 'how much is my policy worth', 'what is my coverage limit',
    'sum insured kitna hai', 'mera cover kitna hai', 'how many lakhs cover', 'policy cover amount']),
  entry('room_rent', 'What is the room rent limit?', { factKeys: ['room_rent_limit', 'room_rent_text', 'room_category'] }, FACT, ['room'], [
    'how much room rent is allowed', 'room rent cap per day', 'which room category can i take', 'is there a limit on room charges', 'can i take a private room',
    'room rent kitna milega', 'room ka limit kya hai', 'single private room allowed', 'room rent per day limit']),
  entry('icu', 'What is the ICU limit?', { factKeys: ['icu_limit', 'icu_limit_text'] }, FACT, ['icu', 'intensive'], [
    'how much is covered for icu', 'icu charges limit per day', 'is intensive care covered', 'icu ka kitna milega', 'icu room limit']),
  entry('copay', 'What is the co-pay?', { factKeys: ['copay_percent', 'copay_zone_percent'] }, FACT, ['copay'], [
    'how much copay do i pay', 'is there any copay', 'copay percentage', 'copay kitna hai', 'do i have to pay copayment']),
  entry('deductible', 'What is the deductible?', { factKeys: ['deductible'] }, FACT, ['deductible'], [
    'is there a deductible', 'how much is the deductible', 'deductible amount', 'deductible kitna hai']),
  entry('sub_limit', 'What are the sub-limits?', { factKeys: ['sub_limit'] }, FACT, ['sublimit'], [
    'are there any sublimits', 'sublimits on treatments', 'which treatments have a sublimit', 'sublimit kya hai']),
  entry('ambulance', 'What is the ambulance limit?', { factKeys: ['ambulance_limit'] }, FACT, ['ambulance'], [
    'is ambulance covered', 'how much for ambulance', 'ambulance charges covered', 'road ambulance limit', 'ambulance ka kitna milega']),
  entry('pre_post', 'How many days of pre and post hospitalisation are covered?', { factKeys: ['pre_hospitalisation_days', 'post_hospitalisation_days'] }, FACT, ['pre', 'post', 'before', 'after', 'discharge', 'admission'], [
    'pre hospitalisation days', 'post hospitalisation days', 'expenses before admission covered', 'expenses after discharge covered',
    'how many days before and after hospital', 'pre post hospital cover']),
  entry('day_care', 'Are day care procedures covered?', { factKeys: ['day_care_covered'] }, FACT, ['daycare'], [
    'is daycare treatment covered', 'daycare procedures', 'treatment without 24 hour admission daycare', 'daycare covered kya']),
  entry('restoration', 'Is the sum insured restored after a claim?', { factKeys: ['restoration_available', 'clause_restoration'] }, FACT, ['restor', 'recharge', 'reload', 'refill', 'reinstat', 'exhaust'], [
    'is there restoration benefit', 'does cover refill after it is used', 'what if my sum insured gets exhausted', 'recharge of sum insured',
    'restore benefit', 'reload of cover']),
  // Waiting periods
  entry('waiting_ped', 'What is the pre-existing disease waiting period?', { factKeys: ['waiting_ped'] }, FACT, ['preexisting', 'existing', 'ped'], [
    'when are preexisting diseases covered', 'ped waiting period', 'how long to wait for preexisting illness', 'preexisting bimari kab cover hogi',
    'after how many years ped covered', 'waiting for existing disease']),
  entry('waiting_initial', 'What is the initial waiting period?', { factKeys: ['waiting_initial'] }, FACT, ['initial', 'first', '30'], [
    'is there a 30 day waiting period', 'first 30 days waiting', 'can i claim in the first month', 'initial waiting kitna hai']),
  entry('waiting_specific', 'What is the waiting period for specific diseases like cataract or hernia?', { factKeys: ['waiting_specific'] }, FACT, ['cataract', 'hernia', 'knee', 'joint', 'specific', 'specified', 'piles'], [
    'specific disease waiting period', 'waiting for cataract surgery', 'waiting period for hernia', 'knee replacement waiting period', 'specified illness waiting']),
  entry('waiting_all', 'What are the waiting periods?', { factKeys: ['waiting_initial', 'waiting_ped', 'waiting_specific'] }, FACT, ['waiting', 'wait'], [
    'what waiting periods apply', 'list all waiting periods', 'waiting period kya hai', 'how long do i have to wait', 'any waiting period in my policy']),
  entry('maternity', 'Is maternity covered and what is the waiting period?', { factKeys: ['waiting_maternity', 'maternity_covered'] }, FACT, ['maternity', 'pregnan', 'delivery'], [
    'is maternity covered', 'maternity waiting period', 'is pregnancy covered', 'delivery expenses covered', 'maternity cover milega kya', 'is childbirth covered maternity']),
  // Dates and money
  entry('policy_period', 'When does my policy expire?', { factKeys: ['renewal_date', 'end_date', 'policy_period', 'start_date'] }, FACT, ['expir', 'valid', 'period', 'end', 'till', 'until', 'start'], [
    'policy end date', 'till when am i covered', 'policy kab tak valid hai', 'what is the policy period', 'when did my policy start', 'policy validity']),
  entry('renewal', 'When is my renewal due?', { memoryIntent: 'renewal' }, MEMORY, ['renew', 'renewal', 'due'], [
    'renewal date', 'my renewal', 'when do i renew', 'when should i renew my policy', 'renewal kab hai', 'next renewal due']),
  entry('premium', 'What is my premium?', { memoryIntent: 'premium' }, MEMORY, ['premium'], [
    'how much premium do i pay', 'total premium amount', 'premium kitna hai', 'annual premium', 'what did i pay for the policy premium']),
  entry('grace', 'What is the grace period?', { factKeys: ['grace_period'] }, FACT, ['grace'], [
    'grace period for renewal', 'how many days grace', 'missed renewal grace period', 'grace period kitna hai']),
  entry('free_look', 'What is the free look period?', { factKeys: ['free_look_period'] }, FACT, ['free', 'look', 'cooling', 'return'], [
    'free look period', 'can i return the policy after buying', 'cooling off period', 'free look kitne din']),
  entry('ncb', 'What is the no claim bonus?', { factKeys: ['ncb_current', 'ncb_max'] }, FACT, ['bonus', 'ncb', 'noclaim'], [
    'no claim bonus', 'cumulative bonus', 'ncb kitna hai', 'bonus for claim free year', 'how much bonus do i get']),
  // Claims and network
  entry('cashless', 'Is cashless treatment available at network hospitals?', { factKeys: ['network_type', 'cashless_non_network', 'pre_authorisation_required'] }, FACT, ['cashless'], [
    'is cashless available', 'how does cashless work', 'cashless claim', 'cashless milega kya', 'cashless at network hospital']),
  entry('pre_auth', 'Is pre-authorisation required?', { factKeys: ['pre_authorisation_required'] }, FACT, ['preauth', 'authoris', 'authoriz'], [
    'do i need preauthorisation', 'preauth required', 'preauth before planned admission']),
  entry('intimation', 'By when must I inform the insurer about hospitalisation?', { factKeys: ['claim_intimation_window'] }, FACT, ['intimat', 'inform', 'notify', 'tell'], [
    'claim intimation time', 'when to intimate the insurer', 'how soon should i inform the insurer', 'notify insurer before admission',
    'emergency admission intimation']),
  entry('claim_submit', 'What is the deadline to submit a reimbursement claim?', { factKeys: ['claim_submission_deadline'] }, FACT, ['submit', 'reimburse', 'deadline', 'file'], [
    'how many days to submit bills', 'reimbursement claim deadline', 'file a claim deadline', 'when should i submit documents for reimbursement']),
  entry('contact', 'Whom do I call for a claim?', { memoryIntent: 'contact' }, MEMORY, ['helpline', 'tollfree', 'customer', 'grievance', 'call', 'contact'], [
    'insurer helpline', 'claims helpline number', 'insurer customer care', 'toll free number of insurer', 'how do i contact the insurer']),
  entry('tpa', 'Who is my TPA?', { memoryIntent: 'tpa' }, MEMORY, ['tpa', 'administrator'], [
    'which tpa handles my claims', 'tpa name', 'third party administrator', 'tpa kaun hai']),
  entry('covered_members', 'Who is covered under my policy?', { memoryIntent: 'covered' }, MEMORY, ['member'], [
    'who all are covered', 'covered members', 'which members are covered']),
  entry('network_hospitals', 'Which network hospitals can I use?', { memoryIntent: 'hospitals' }, MEMORY, ['network', 'hospital'], [
    'network hospitals list', 'cashless hospitals near me', 'network hospital list']),
  // Benefits and exclusions answered from the insurer's wording
  entry('ayush', 'Is AYUSH treatment covered?', { factKeys: ['clause_ayush'] }, WORDING, ['ayush', 'ayurved', 'homeopath', 'unani'], [
    'ayurveda treatment covered', 'homeopathy covered', 'ayush cover', 'ayush ka cover hai kya']),
  entry('mental', 'Is mental health treatment covered?', { factKeys: ['mental_health_covered'] }, WORDING, ['mental', 'psychiatr', 'depression'], [
    'mental illness covered', 'psychiatric treatment covered', 'is depression treatment covered']),
  entry('portability', 'Is portability allowed on my policy?', { factKeys: ['portability_allowed'] }, WORDING, ['port', 'portability'], [
    'can i port my policy to another insurer', 'how to port my policy', 'portability rules']),
  entry('exclusions', 'What is not covered in my policy?', { factKeys: ['clause_exclusion'] }, WORDING, ['exclu', 'not'], [
    'what are the exclusions', 'list of exclusions', 'what is excluded', 'kya cover nahi hai']),
  entry('domiciliary', 'Is domiciliary hospitalisation covered?', { factKeys: [] }, WORDING, ['domiciliary', 'home'], [
    'treatment at home covered', 'home hospitalisation', 'domiciliary treatment']),
  entry('organ_donor', 'Are organ donor expenses covered?', { factKeys: [] }, WORDING, ['organ', 'donor'], [
    'organ donor cover', 'donor expenses for transplant', 'organ transplant donor costs']),
  entry('modern_treatment', 'Are modern treatments like robotic surgery covered?', { factKeys: [] }, WORDING, ['modern', 'robotic', 'advanced'], [
    'modern treatment methods covered', 'robotic surgery covered', 'advanced treatments cover']),
  entry('health_checkup', 'Is a free health check-up included?', { factKeys: [] }, WORDING, ['checkup', 'check'], [
    'free health checkup', 'annual health checkup', 'preventive checkup benefit']),
  entry('consumables', 'Are consumables like gloves and masks covered?', { factKeys: [] }, WORDING, ['consumable', 'glove', 'mask', 'item'], [
    'consumables covered', 'non medical items covered', 'consumables cover']),
  entry('cancellation', 'Can I cancel my policy and get a refund?', { factKeys: [] }, WORDING, ['cancel', 'refund'], [
    'how do i cancel my policy', 'cancellation refund', 'policy cancellation rules']),
]);
