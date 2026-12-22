import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFArray, PDFDocument, PDFName, PDFString, StandardFonts } from 'pdf-lib';
import { inspectPdf } from '../src/features/input/pdf-inspection.js';
import { sanitisePdf } from '../src/features/input/pdf-sanitise.js';
import { classifyInsuranceText, scoreInsuranceText } from '../src/features/input/insurance-pdf-gate.js';
import { createPdfUploadChecks } from '../src/features/input/pdf-upload-checks.js';
import { createSandboxedInsuranceGate, createSandboxedPdfSanitiser } from '../src/features/input/sandboxed-pdf-upload-checks.js';
import { createSandboxedPdfInspector } from '../src/features/input/sandboxed-pdf-inspection.js';

// Synthetic PDFs only, built in the test with pdf-lib.
const INSURANCE_TEXT = 'Synthetic Policy Schedule. Insurer: Example General Insurance. Sum insured 500000. Premium 12000. Waiting period 30 days. Claim exclusions apply. UIN EXAMPLEHLIP21001V012021.';
const RECIPE_TEXT = 'Chocolate cake recipe. Mix two cups of flour with sugar, butter and eggs, then bake for forty minutes until golden.';

async function build(text, mutate) {
  const doc = await PDFDocument.create();
  const page = doc.addPage([600, 400]);
  if (text) {
    const font = await doc.embedFont(StandardFonts.Helvetica);
    page.drawText(text, { x: 20, y: 300, size: 8, font, maxWidth: 560, lineHeight: 10 });
  }
  if (mutate) await mutate(doc, page);
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

const jsOpenAction = doc => doc.catalog.set(PDFName.of('OpenAction'), doc.context.obj({ S: 'JavaScript', JS: PDFString.of('app.alert(1)') }));
const embedded = doc => doc.attach(Buffer.from('synthetic attachment'), 'note.txt', { mimeType: 'text/plain' });
const uriLink = (doc, page) => {
  const link = doc.context.register(doc.context.obj({ Type: 'Annot', Subtype: 'Link', Rect: [0, 0, 50, 50], A: { S: 'URI', URI: PDFString.of('https://example.invalid') } }));
  page.node.set(PDFName.of('Annots'), doc.context.obj([link]));
  page.node.set(PDFName.of('AA'), doc.context.obj({ O: { S: 'JavaScript', JS: PDFString.of('x') } }));
};
const acroForm = doc => doc.catalog.set(PDFName.of('AcroForm'), doc.context.obj({ Fields: [], XFA: PDFArray.withContext(doc.context) }));

const rejectsWith = async (promise, code) => assert.rejects(promise, error => error.code === code, code);

function pipeline(t) {
  const inspector = createSandboxedPdfInspector();
  const sanitiser = createSandboxedPdfSanitiser();
  const gate = createSandboxedInsuranceGate();
  t.after(() => { inspector.close(); sanitiser.close(); gate.close(); });
  return createPdfUploadChecks({ inspector, sanitiser, gate });
}

test('scoring: insurance signals and the UIN pattern, with a floor for thin text', () => {
  assert.ok(scoreInsuranceText(INSURANCE_TEXT) >= 6);
  assert.equal(scoreInsuranceText(RECIPE_TEXT), 0);
  assert.equal(classifyInsuranceText(INSURANCE_TEXT), 'insurance');
  assert.equal(classifyInsuranceText(RECIPE_TEXT), 'not_insurance');
  assert.equal(classifyInsuranceText('Page 1'), 'undetermined');
  assert.equal(classifyInsuranceText('Reference EXAMPLEHLIP21001V012021 issued by the competent office for filing'), 'insurance');
});

test('sanitiser strips active content, keeps pages and text, and the output inspects clean', async () => {
  for (const [label, mutate, expected] of [
    ['javascript open action', jsOpenAction, ['open_action']],
    ['embedded file', embedded, ['embedded_files']],
    ['uri link plus page action', uriLink, ['annotation_actions', 'page_actions']],
    ['acroform with xfa', acroForm, ['acroform', 'xfa']],
  ]) {
    const original = await build(INSURANCE_TEXT, mutate);
    const { bytes, removed } = await sanitisePdf(original);
    assert.deepEqual(removed, expected, label);
    assert.equal(inspectPdf(bytes).pageCount, 1, label);
    const text = Buffer.from(bytes).toString('latin1');
    for (const needle of ['/JavaScript', '/JS', '/OpenAction', '/EmbeddedFile', '/URI', '/AcroForm', '/XFA', '/AA']) assert.equal(text.includes(needle), false, `${label}: ${needle}`);
  }
  const unchanged = await sanitisePdf(await build(INSURANCE_TEXT));
  assert.deepEqual(unchanged.removed, []);
});

test('the sandboxed pipeline sanitises active content instead of rejecting it', async t => {
  const check = pipeline(t);
  const original = await build(INSURANCE_TEXT, jsOpenAction);
  assert.throws(() => inspectPdf(original), error => error.code === 'PDF_ACTIVE_CONTENT');
  const result = await check({ bytes: original });
  assert.equal(result.sanitised, true);
  assert.deepEqual(result.removed, ['open_action']);
  assert.notDeepEqual(Buffer.from(result.bytes), original);
  assert.equal(inspectPdf(result.bytes).pageCount, 1);
  assert.equal(Buffer.from(result.bytes).toString('latin1').includes('/JavaScript'), false);

  const withFile = await check({ bytes: await build(INSURANCE_TEXT, embedded) });
  assert.deepEqual(withFile.removed, ['embedded_files']);
});

test('the gate rejects a text PDF that is not insurance and passes insurance, scanned and clean files', async t => {
  const check = pipeline(t);
  await rejectsWith(check({ bytes: await build(RECIPE_TEXT) }), 'NOT_INSURANCE_DOCUMENT');
  // Sanitised files are gated too.
  await rejectsWith(check({ bytes: await build(RECIPE_TEXT, jsOpenAction) }), 'NOT_INSURANCE_DOCUMENT');
  const insurance = await check({ bytes: await build(INSURANCE_TEXT) });
  assert.equal(insurance.bytes, undefined);
  assert.equal(insurance.pageCount, 1);
  // No text layer (scanned style): passes through to OCR-time classification.
  assert.equal((await check({ bytes: await build(null) })).pageCount, 1);
});

test('encrypted and unparseable PDFs still reject with their existing codes', async t => {
  const check = pipeline(t);
  const encrypted = Buffer.from(Buffer.from(await build(INSURANCE_TEXT)).toString('latin1').replace('/Root', '/Encrypt << /Filter /Standard /V 1 /R 2 /O (x) /U (x) /P -4 >> /Root'), 'latin1');
  await rejectsWith(check({ bytes: encrypted }), 'PDF_PASSWORD_REQUIRED');
  await rejectsWith(check({ bytes: Buffer.from('%PDF-1.7\nnot really a pdf\n%%EOF\n') }), 'PDF_STRUCTURE_INVALID');
  await rejectsWith(createSandboxedPdfSanitiser().sanitise(Buffer.from('%PDF-1.7\ngarbage\n%%EOF\n')), 'PDF_STRUCTURE_INVALID');
});

// ---- WS5 E:B1 gate rows (pin P8): a first page that newly fails a hidden-text check must not turn into a rejection ----------
import { assessInsurancePdf } from '../src/features/input/insurance-pdf-gate.js';

const GATE_PROSE = 'The quick brown fox jumps over the lazy dog while the garden slowly fills with morning light and quiet birds.';
const GATE_INSURANCE = 'Policy schedule. Sum insured 500000. Premium 12000 per year. The insurer covers claims, subject to exclusions and waiting period.';
const proseLines = text => text.match(/.{1,60}(\s|$)/g).map((line, i) => `BT /F1 10 Tf 40 ${700 - i * 14} Td (${line.trim()}) Tj ET`).join('\n');

async function buildGatePages(contents) {
  const doc = await PDFDocument.create();
  const helvetica = doc.context.register(doc.context.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' }));
  for (const content of contents) {
    const page = doc.addPage([595, 842]);
    page.node.set(PDFName.of('Resources'), doc.context.obj({ Font: doc.context.obj({ F1: helvetica }) }));
    page.node.set(PDFName.of('Contents'), doc.context.register(doc.context.flateStream(content)));
  }
  return Buffer.from(await doc.save({ useObjectStreams: false }));
}

test('G1 a first page failing text_low_contrast leaves the verdict undetermined', async () => {
  const bytes = await buildGatePages([`BT 1 g /F1 10 Tf 40 700 Td (${GATE_INSURANCE.slice(0, 60)}) Tj ET`, proseLines(GATE_PROSE)]);
  assert.equal((await assessInsurancePdf(bytes)).verdict, 'undetermined');
});

test('G2 an image-only first page keeps the not_insurance verdict', async () => {
  const bytes = await buildGatePages(['', proseLines(GATE_PROSE)]);
  assert.equal((await assessInsurancePdf(bytes)).verdict, 'not_insurance');
});

test('G3 a first page failing text_too_small does not stop an insurance verdict', async () => {
  const bytes = await buildGatePages(['BT /F1 0.5 Tf 40 700 Td (tiny hidden words) Tj ET', proseLines(GATE_INSURANCE)]);
  assert.equal((await assessInsurancePdf(bytes)).verdict, 'insurance');
});

test('G4 all pages established with non-insurance prose is not_insurance', async () => {
  const bytes = await buildGatePages([proseLines(GATE_PROSE), proseLines(GATE_PROSE)]);
  assert.equal((await assessInsurancePdf(bytes)).verdict, 'not_insurance');
});

test('G5 a page failing an old reason (invisible_text) keeps not_insurance', async () => {
  const bytes = await buildGatePages(['BT 3 Tr /F1 10 Tf 40 700 Td (hidden ocr layer) Tj ET', proseLines(GATE_PROSE)]);
  assert.equal((await assessInsurancePdf(bytes)).verdict, 'not_insurance');
});

test('G6 dropped off-box insurance words do not make a non-insurance page insurance', async () => {
  const bytes = await buildGatePages([`${proseLines(GATE_PROSE)}\nBT /F1 10 Tf 900 400 Td (policy premium insured claims exclusions schedule) Tj ET`]);
  assert.equal((await assessInsurancePdf(bytes)).verdict, 'not_insurance');
});

test('G7 visible insurance prose is insurance', async () => {
  const bytes = await buildGatePages([proseLines(GATE_INSURANCE)]);
  assert.equal((await assessInsurancePdf(bytes)).verdict, 'insurance');
});

test('G8 the real gate child returns undetermined for a G1-shaped PDF', async t => {
  const gate = createSandboxedInsuranceGate();
  t.after(() => gate.close());
  const bytes = await buildGatePages([`BT 1 g /F1 10 Tf 40 700 Td (${GATE_INSURANCE.slice(0, 60)}) Tj ET`, proseLines(GATE_PROSE)]);
  assert.equal(await gate.assess(new Uint8Array(bytes)), 'undetermined');
});
