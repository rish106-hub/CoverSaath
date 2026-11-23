// Synthetic insurer wording pack and own-schedule fixture for the chat answer quality checks (G2-G10). Every sentence is written for this fixture
// (a paraphrase of the kinds of clause a retail health plan prints); no real policy text and no personal data. The pages are hard-wrapped like a PDF
// text layer on purpose (lines cut mid-sentence), and carry the table, heading, list-row and template residue the live run showed.

export const VERSION_ID = 'ver_quality_a';

// One page of text per chunk. Blank lines are not used; a sentence ends where a line ends with a full stop.
export const PACK_PAGES = Object.freeze([
  { pageNumber: 2, text: [
    'SECTION A. DEFINITIONS',
    'Hospital means an institution established for in-patient care and',
    'day care treatment of illness and injuries, with at least ten',
    'in-patient beds and qualified nursing staff round the clock.',
    'Room Rent means the amount charged by a Hospital towards room and',
    'boarding expenses, including nursing and monitoring charges.',
    '1.4. AYUSH Treatment',
    'Ambulance 500,000 500,000 to 500,000',
    'upto sum upto sum insured insured',
    '3 Kidney failure requiring regular dialysis 29 Cardiomyopathy',
    'Intraocular lens sticker invoice 1 2 3 4 5',
  ].join('\n') },
  { pageNumber: 5, text: [
    'Room rent is covered up to the category of a shared room. If the',
    'Insured Person is admitted in a room that is more expensive than',
    'the eligible room, all associated medical expenses are reduced in',
    'the same proportion as the eligible rent bears to the rent actually',
    'charged.',
    'Pre-hospitalisation medical expenses for the 60 days before admission',
    'and post-hospitalisation medical expenses for the 180 days after',
    'discharge are covered as part of the same claim.',
    'If the base sum insured is exhausted by claims in a policy year, the',
    'Company restores it once, only if the later claim is for an unrelated',
    'illness.',
    'Maternity expenses, including normal delivery and caesarean section,',
    'are covered after a waiting period of 24 months of continuous cover.',
    'Day care treatments such as chemotherapy, radiotherapy and dialysis',
    'are covered even when the stay in hospital is shorter than 24 hours.',
    'Cataract surgery is a day care procedure and is covered after a',
    'specific waiting period of 24 months of continuous cover.',
    'Road ambulance charges are paid up to INR 3,000 for each',
    'hospitalisation for emergency transport to the hospital.',
  ].join('\n') },
  { pageNumber: 6, text: [
    'AYUSH treatment (Ayurveda, Unani, Siddha and Homeopathy) is covered as',
    'an in-patient in a government recognised hospital up to the sum',
    'insured.',
    'Joint replacement surgery, including knee replacement, is covered',
    'after a specific waiting period of 24 months unless it is caused by',
    'an accident.',
    'Domiciliary hospitalisation, which is treatment taken at home on the',
    'advice of a doctor when the patient cannot be moved to a hospital,',
    'is covered for illness that continues for more than three days.',
    'The Parenthood benefit covers maternity expenses, embryo freezing costs',
    'and IVF treatments after a waiting period of 2 years of cover.',
    'The policy period is the period of one year shown in the schedule, and',
    'cover ends on the expiry date unless the policy is renewed.',
  ].join('\n') },
  { pageNumber: 9, text: [
    'EXCLUSIONS',
    'Excl08. Cosmetic or plastic surgery is excluded unless it is needed',
    'after an accident or to treat cancer.',
    'Excl17. Assisted reproduction techniques, including IVF and related',
    'procedures, are excluded from cover.',
    'Expenses for weight control, obesity treatment and bariatric surgery',
    'are excluded unless a doctor certifies they are medically necessary.',
    'Intentional self-injury, including suicide or an attempt at suicide,',
    'is excluded from cover.',
    'Treatment arising from alcohol or drug abuse and addiction is excluded.',
    'Injury or illness caused by war, invasion, hostilities, nuclear reaction',
    'or radiation is excluded.',
  ].join('\n') },
]);

export function buildPack(versionId = VERSION_ID) {
  return {
    packVersion: 'f'.repeat(64), product: { productId: 'prod_quality' }, version: { versionId },
    documents: [{ documentId: `doc_${versionId}`, sha256: 'd'.repeat(64), pages: PACK_PAGES.map(page => ({ pageNumber: page.pageNumber, pageSha256: 'a'.repeat(64) })) }],
    chunks: PACK_PAGES.map((page, index) => ({ id: `doc_${versionId}:p${page.pageNumber}:c${index}`, documentId: `doc_${versionId}`, pageNumber: page.pageNumber, text: page.text })),
  };
}

// The topic -> question map for "the fixture has text for this" (the eval's miss metric). Written by hand, not derived from the matcher under test:
// each entry lists the live-run question strings and the phrase the fixture prints for that topic (a case-insensitive pattern the answer must carry).
export const FIXTURE_TOPICS = Object.freeze([
  { topic: 'pre_post', answer: /60 days|180 days|pre-hospitalisation|post-hospitalisation/i, questions: [
    'How many days of pre-hospitalisation are covered?', 'Are post-hospitalisation expenses covered?', 'How many days after discharge are expenses paid?',
    'What is the pre hospitalization period?', 'How long is post-hospitalisation cover?', 'What are the pre and post hospitalisation days?' ] },
  { topic: 'c_section', answer: /caesarean/i, questions: ['Is C-section covered?'] },
  { topic: 'chemo', answer: /chemotherapy/i, questions: ['Is chemotherapy covered?', 'Is oral chemotherapy covered?'] },
  { topic: 'dialysis', answer: /dialysis/i, questions: ['Is dialysis covered?'] },
  { topic: 'knee', answer: /joint replacement|knee replacement/i, questions: ['How long before knee replacement is covered?', 'What is the waiting period for joint replacement?'] },
  { topic: 'domiciliary', answer: /domiciliary|at home/i, questions: ['Is home treatment covered?', 'Is domiciliary hospitalisation covered?', 'Can I claim for treatment at home?', 'Is home care treatment included?'] },
  { topic: 'weight', answer: /weight control|bariatric/i, questions: ['Is weight loss surgery covered?'] },
  { topic: 'self_harm', answer: /self-injury/i, questions: ['Are self-inflicted injuries covered?'] },
  { topic: 'alcohol', answer: /alcohol/i, questions: ['Is treatment for alcohol abuse covered?'] },
  { topic: 'war', answer: /war, invasion/i, questions: ['Is war or nuclear risk covered?'] },
  { topic: 'room', answer: /shared room|room rent/i, questions: ['What room can I stay in?'] },
  { topic: 'ambulance', answer: /ambulance/i, questions: ['Is ambulance covered?', 'Are road ambulance charges paid?', 'How much is paid for an ambulance?'] },
  { topic: 'ayush', answer: /ayush/i, questions: ['Is AYUSH treatment covered?'] },
  { topic: 'cosmetic', answer: /cosmetic/i, questions: ['Is cosmetic surgery covered?'] },
  { topic: 'ivf', answer: /ivf/i, both: true, questions: ['Is IVF covered?'] },
  { topic: 'exclusions', answer: /excluded/i, questions: ['What is not covered?', 'What are the exclusions?'] },
  { topic: 'cataract', answer: /cataract/i, questions: ['Is cataract surgery covered as day care?'] },
]);

// Own schedule: confirmed facts and a few short schedule rows (weak hits that only name a topic, as a schedule does).
export const OWN_FACTS = Object.freeze([
  { factKey: 'sum_insured', value: { amountMinor: 100_000_000 } },
  { factKey: 'policy_period', value: { startIso: '2026-01-01', endIso: '2026-12-31' } },
  { factKey: 'waiting_initial', value: { days: 30 } },
  { factKey: 'waiting_ped', value: { days: 1095 } },
]);
export const OWN_CLAUSES = Object.freeze([
  { clauseId: 'c1', page: 1, kind: 'schedule_fact', text: 'Pre and post hospitalisation: as per the policy terms and conditions.' },
  { clauseId: 'c2', page: 1, kind: 'schedule_fact', text: 'Room category: shared room as per the plan.' },
  { clauseId: 'c3', page: 1, kind: 'schedule_fact', text: 'Co-payment: nil. Deductible: nil.' },
]);
