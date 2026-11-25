// Issue #253: simple (non-Type0) fonts whose ToUnicode map declares a two-byte codespace but lists one-byte keys (the
// Star Health wording layout). The extractor reads them one byte at a time behind a word-quality check; garbled maps and
// two-byte-only maps still fail closed. Synthetic PDFs only, built here with pdf-lib.
import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, PDFName } from 'pdf-lib';
import { extractPdfPageTexts } from '../src/features/input/pdf-text-extraction.js';

async function pageWithToUnicode(content, cmapText, subtype = 'TrueType') {
  const pdf = await PDFDocument.create();
  const page = pdf.addPage([595, 842]);
  const font = pdf.context.obj({
    Type: 'Font', Subtype: subtype, BaseFont: 'ABCDEF+SyntheticSans', Encoding: 'WinAnsiEncoding',
    ToUnicode: pdf.context.register(pdf.context.flateStream(Buffer.from(cmapText))),
  });
  page.node.setFontDictionary(PDFName.of('F1'), pdf.context.register(font));
  page.node.set(PDFName.of('Contents'), pdf.context.register(pdf.context.flateStream(Buffer.from(content))));
  return pdf.save();
}

const cmapOf = pairs => `/CIDInit /ProcSet findresource begin 12 dict begin begincmap
1 begincodespacerange <0000> <FFFF> endcodespacerange
${pairs.length} beginbfchar
${pairs.map(([code, unicode]) => `<${code}> <${unicode}>`).join('\n')}
endbfchar endcmap CMapName currentdict /CMap defineresource pop end end`;

const hex = char => char.charCodeAt(0).toString(16).padStart(2, '0');
const letterPairs = [...' ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz:.'].map(c => [hex(c).toUpperCase(), `00${hex(c).toUpperCase()}`]);

test('one-byte ToUnicode keys under a two-byte codespace on a simple font decode to readable text', async () => {
  const bytes = await pageWithToUnicode('BT /F1 10 Tf 40 700 Td (Medical Practitioner means a person who holds a valid registration) Tj ET', cmapOf(letterPairs));
  const result = await extractPdfPageTexts(bytes);
  assert.equal(result.status, 'established');
  assert.equal(result.pages[0].text, 'Medical Practitioner means a person who holds a valid registration');
});

test('the same map on a Type0 font keeps the declared two-byte codespace', async () => {
  const bytes = await pageWithToUnicode('BT /F1 10 Tf 40 700 Td (Medical) Tj ET', cmapOf(letterPairs), 'Type0');
  assert.equal((await extractPdfPageTexts(bytes)).pages[0].reason, 'glyph_unmapped');
});

test('a repaired map that decodes to symbol noise fails the page on the quality check', async () => {
  const noise = [...'abcdefghijklmnopqrstuvwxyz '].map((c, i) => [hex(c).toUpperCase(), ['2600', '2603', '2605', '2660', '2663', '2665', '2666'][i % 7]]);
  const bytes = await pageWithToUnicode('BT /F1 10 Tf 40 700 Td (the quick brown fox jumps over the lazy dog) Tj ET', cmapOf(noise));
  assert.equal((await extractPdfPageTexts(bytes)).pages[0].reason, 'text_quality_low');
});

test('an unmapped code on a repaired font still fails the page', async () => {
  const bytes = await pageWithToUnicode('BT /F1 10 Tf 40 700 Td (Medical \\001) Tj ET', cmapOf(letterPairs));
  assert.equal((await extractPdfPageTexts(bytes)).pages[0].reason, 'glyph_unmapped');
});
