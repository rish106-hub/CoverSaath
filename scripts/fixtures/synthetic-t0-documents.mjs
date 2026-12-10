// Four synthetic one-page documents for the T0 staging journey harness: a parents' policy schedule, a second schedule,
// a family schedule and a member e-card.
// Why it exists: the T0 journey uploads these PDFs to staging, so they must be deterministic, secret-free and confirm to a
// real product. Insurer, product and UIN are never typed here: they are imported from PRODUCT_SCHEDULES (P1 and P3).
// Shape: the layout object scripts/live-run/build-family-pdfs.mjs renders (renderLayoutPdf), plus product, uin and lines.
// The SYNTHETIC banner is drawn by the renderer. Everything else is invented: names are fixed synthetic labels, the e-mail
// uses the example.invalid domain, no personal data.
// Output is plain constant data: no clock, no randomness.
import { PRODUCT_SCHEDULES } from './synthetic-product-schedules.mjs';

const block = (tag, text) => ({ tag, text });

const productById = id => {
  const found = PRODUCT_SCHEDULES.find(entry => entry.id === id);
  if (!found) throw new Error(`Unknown synthetic product ${id}`);
  return found;
};
const STAR_ASSURE = productById('P1');
const NIVA_REASSURE = productById('P3');

const toLayout = (id, source, blocks) => Object.freeze({
  id,
  insurer: source.insurer,
  product: source.product,
  uin: source.uin,
  pages: [{ page: 1, blocks }],
  lines: blocks.map(item => item.text),
});

const parentsBlocks = ({ insurer, product, uin }) => [
  block('headline', insurer),
  block('paragraph', `Policy Schedule - ${product}`),
  block('paragraph', `UIN: ${uin}`),
  block('paragraph', 'Policy number: SYN/2026/001888'),
  block('paragraph', 'Policyholder: Synthetic Owner'),
  block('paragraph', 'Insured members: Synthetic Mother (Mother, 64), Synthetic Father (Father, 67)'),
  block('paragraph', 'Plan type: Family floater'),
  block('paragraph', 'Sum insured: Rs. 5,00,000'),
  block('paragraph', 'Policy period: 01/11/2026 to 31/10/2027'),
  block('paragraph', 'Pre-existing: Synthetic Mother - Diabetes Mellitus'),
  block('paragraph', 'Premium: Rs. 38,200 (inclusive of GST)'),
  block('paragraph', 'Contact: owner.synthetic@example.invalid, +91 90000 00001'),
];

// Same lines as the P3 schedule, with the family policy number, members and sum insured pinned for T0.
const familyBlocks = NIVA_REASSURE.pages[0].blocks.map(item => {
  if (item.text.startsWith('Policy number:')) return block(item.tag, 'Policy number: SYN/2026/003888');
  if (item.text.startsWith('Insured members:')) {
    return block(item.tag, 'Insured members: Synthetic Owner (Self, 36), Synthetic Spouse (Spouse, 34), Synthetic Child (Son, 6)');
  }
  if (item.text.startsWith('Sum insured:')) return block(item.tag, 'Sum insured: Rs. 10,00,000');
  return item;
});

const ecardBlocks = ({ insurer, product }) => [
  block('headline', insurer),
  block('paragraph', `Health Card - ${product}`),
  block('paragraph', 'Member: Synthetic Mother'),
  block('paragraph', 'Member ID: SYN-EC-0001'),
  block('paragraph', 'Policy number: SYN/2026/001888'),
  block('paragraph', 'Valid: 01/11/2026 to 31/10/2027'),
  block('paragraph', 'Helpline: +91 90000 00002'),
];

export const PARENTS_SCHEDULE = toLayout('t0-parents', STAR_ASSURE, parentsBlocks(STAR_ASSURE));
export const SECOND_SCHEDULE = toLayout('t0-second', NIVA_REASSURE, NIVA_REASSURE.pages[0].blocks);
export const FAMILY_SCHEDULE = toLayout('t0-family', NIVA_REASSURE, familyBlocks);
export const ECARD_MOTHER = toLayout('t0-ecard-mother', STAR_ASSURE, ecardBlocks(STAR_ASSURE));

export const T0_LAYOUTS = Object.freeze([PARENTS_SCHEDULE, SECOND_SCHEDULE, FAMILY_SCHEDULE, ECARD_MOTHER]);
