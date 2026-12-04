// Five synthetic one-page policy schedules, one per insurer product, for the multi-insurer chat eval (issue #418).
// Why it exists: the chat eval ran on one HDFC product only. To prove chat answers hold across insurers, each product needs a
// throwaway household whose uploaded schedule prints that product's UIN, so the journey confirms the right product and the
// insurer wording then arrives from the FSS pack (the public wording is never uploaded).
// Shape: the layout object scripts/live-run/build-family-pdfs.mjs renders (renderLayoutPdf), the same lines as the HDFC
// Optima Secure schedule (synthetic-optima-secure-schedule.pdf). The SYNTHETIC banner is drawn by the renderer.
// Insurer legal names are copied from insurance-raw-docs/catalog.csv (column insurer_legal_name, matched on uin).
// Everything else is invented: names are fixed synthetic labels, the e-mail uses the example.invalid domain, no personal data.
// Output is plain constant data: no clock, no randomness.

const block = (tag, text) => ({ tag, text });

const PRODUCTS = [
  { id: 'P1', uin: 'SHAHLIP26048V032526', insurer: 'Star Health and Allied Insurance Company Limited', product: 'Star Health Assure' },
  // Bajaj prints the plan on the schedule: its maternity clause is scoped to the Silver plan.
  { id: 'P2', uin: 'BAJHLIP26073V082526', insurer: 'Bajaj General Insurance Limited', product: 'Health Guard', plan: 'Silver' },
  { id: 'P3', uin: 'NBHHLIP26050V042526', insurer: 'Niva Bupa Health Insurance Company Limited', product: 'ReAssure 3.0' },
  { id: 'P4', uin: 'ICIHLIP27061V012627', insurer: 'ICICI Lombard General Insurance Company Limited', product: 'Vibe' },
  { id: 'P5', uin: 'RSAHLIP25006V012425', insurer: 'Royal Sundaram General Insurance Co. Limited', product: 'Health EcoAdvantage' },
];

const scheduleLines = ({ id, uin, insurer, product, plan }) => [
  block('headline', insurer),
  block('paragraph', `Policy Schedule - ${product}`),
  block('paragraph', `UIN: ${uin}`),
  block('paragraph', `Policy number: SYN/2026/00${id.slice(1)}777`),
  block('paragraph', 'Policyholder: Synthetic Owner'),
  block('paragraph', 'Insured members: Synthetic Owner (Self, 34), Synthetic Spouse (Spouse, 32)'),
  block('paragraph', 'Plan type: Family floater'),
  ...(plan ? [block('paragraph', `Plan: ${plan}`)] : []),
  block('paragraph', 'Sum insured: Rs. 10,00,000'),
  block('paragraph', 'Policy period: 01/11/2026 to 31/10/2027'),
  block('paragraph', 'Premium: Rs. 24,500 (inclusive of GST)'),
  block('paragraph', 'Contact: owner.synthetic@example.invalid, +91 90000 00001'),
];

export const PRODUCT_SCHEDULES = Object.freeze(PRODUCTS.map(entry => Object.freeze({
  ...entry,
  pages: [{ page: 1, blocks: scheduleLines(entry) }],
  lines: scheduleLines(entry).map(item => item.text),
})));
