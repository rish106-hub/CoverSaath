// Synthetic PDF fixtures for the hidden-text extractor tests (tests/pdf-text-hidden.test.mjs): each row builds a one-page
// PDF from raw content operators with pdf-lib, in two directions (hidden text that must drop, ordinary text that must still
// read). Why a support file: the eval rows share one builder and one row table; no real or personal documents are used.
import { PDFDocument, PDFName, PDFString, PDFHexString, StandardFontEmbedder } from 'pdf-lib';

const CMAP_AB = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap
1 begincodespacerange <00> <FF> endcodespacerange
2 beginbfchar <41> <0041> <42> <0042> endbfchar endcmap CMapName currentdict /CMap defineresource pop end end`;
const CMAP_ID = `/CIDInit /ProcSet findresource begin 12 dict begin begincmap
1 begincodespacerange <0000> <FFFF> endcodespacerange
1 beginbfrange <0041> <005A> <0041> endbfrange
1 beginbfchar <0020> <0020> endbfchar endcmap CMapName currentdict /CMap defineresource pop end end`;

/** opts: content, media, crop, rotate, userUnit, gs{}, cs{}, forms{}, images{}, annots[], pattern, extraFonts */
export async function build(opts) {
  const pdf = await PDFDocument.create();
  const ctx = pdf.context;
  const page = pdf.addPage(opts.media ? [100, 100] : [595, 842]);
  if (opts.media) page.node.set(PDFName.of('MediaBox'), ctx.obj(opts.media));
  if (opts.crop) page.node.set(PDFName.of('CropBox'), ctx.obj(opts.crop));
  if (opts.rotate) page.node.set(PDFName.of('Rotate'), ctx.obj(opts.rotate));
  if (opts.userUnit) page.node.set(PDFName.of('UserUnit'), ctx.obj(opts.userUnit));
  const helv = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding' }));
  const fonts = { F1: helv };
  if (opts.type3) {
    fonts.F3 = ctx.register(ctx.obj({
      Type: 'Font', Subtype: 'Type3', FontBBox: [0, 0, 1000, 1000], FontMatrix: [0.001, 0, 0, 0.001, 0, 0],
      CharProcs: ctx.obj({}), Encoding: ctx.obj({ Type: 'Encoding', Differences: [65, 'A', 'B'] }), FirstChar: 65, LastChar: 66, Widths: [600, 600],
      Resources: ctx.obj({}), ToUnicode: ctx.register(ctx.flateStream(CMAP_AB)),
    }));
  }
  if (opts.type0) {
    const desc = ctx.obj({ Type: 'Font', Subtype: 'CIDFontType2', BaseFont: 'ABCDEF+SyntheticCID', CIDSystemInfo: ctx.obj({ Registry: PDFString.of('Adobe'), Ordering: PDFString.of('Identity'), Supplement: 0 }), DW: 600, W: [32, [250], 65, 90, 600] });
    fonts.F0 = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type0', BaseFont: 'ABCDEF+SyntheticCID', Encoding: 'Identity-H', DescendantFonts: [ctx.register(desc)], ToUnicode: ctx.register(ctx.flateStream(CMAP_ID)) }));
  }
  if (opts.truetype) {
    const widths = Array.from({ length: 95 }, () => 556);
    fonts.F2 = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'TrueType', BaseFont: 'ABCDEF+SyntheticSans', Encoding: 'WinAnsiEncoding', FirstChar: 32, LastChar: 126, Widths: widths }));
  }
  if (opts.badToUnicode) fonts.F4 = ctx.register(ctx.obj({ Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding', ToUnicode: ctx.register(ctx.flateStream(`/CIDInit /ProcSet findresource begin 12 dict begin begincmap
1 begincodespacerange <00> <FF> endcodespacerange
3 beginbfchar <41> <004E> <42> <004F> <43> <0054> endbfchar endcmap CMapName currentdict /CMap defineresource pop end end`)) }));
  const resources = { Font: ctx.obj(fonts) };
  if (opts.gs) resources.ExtGState = ctx.obj(Object.fromEntries(Object.entries(opts.gs).map(([k, v]) => [k, ctx.obj(typeof v === 'function' ? v(ctx, helv) : v)])));
  if (opts.cs) resources.ColorSpace = ctx.obj(Object.fromEntries(Object.entries(opts.cs).map(([k, v]) => [k, v(ctx)])));
  if (opts.shading) resources.Shading = ctx.obj({ Sh0: ctx.obj({ ShadingType: 2, ColorSpace: 'DeviceRGB', Coords: [0, 0, 595, 0], Function: ctx.obj({ FunctionType: 2, Domain: [0, 1], C0: opts.shading[0], C1: opts.shading[1], N: 1 }) }) });
  if (opts.pattern) resources.Pattern = ctx.obj({ P1: ctx.obj({ PatternType: 2, Shading: ctx.obj({ ShadingType: 2, ColorSpace: 'DeviceRGB', Coords: [0, 0, 1, 0], Function: ctx.obj({ FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0], C1: [1, 0, 0], N: 1 }) }) }) });
  const xobj = {};
  for (const [name, img] of Object.entries(opts.images ?? {})) {
    const dict = { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, ColorSpace: 'DeviceGray', BitsPerComponent: 8 };
    if (img.smask) dict.SMask = ctx.register(ctx.stream(Uint8Array.of(255), { Type: 'XObject', Subtype: 'Image', Width: 1, Height: 1, ColorSpace: 'DeviceGray', BitsPerComponent: 8 }));
    xobj[name] = ctx.register(ctx.stream(Uint8Array.of(img.grey ?? 0), dict));
  }
  for (const [name, form] of Object.entries(opts.forms ?? {})) {
    const dict = { Type: 'XObject', Subtype: 'Form', BBox: form.bbox ?? [0, 0, 595, 842], Resources: ctx.obj({ Font: ctx.obj({ F1: helv }) }) };
    if (form.noBbox) delete dict.BBox;
    if (form.matrix) dict.Matrix = form.matrix;
    if (form.oc) dict.OC = ctx.obj({ Type: 'OCG', Name: PDFString.of('layer') });
    xobj[name] = ctx.register(ctx.flateStream(form.content, dict));
  }
  if (Object.keys(xobj).length) resources.XObject = ctx.obj(xobj);
  page.node.set(PDFName.of('Resources'), ctx.obj(resources));
  const contents = Array.isArray(opts.content) ? opts.content : [opts.content];
  page.node.set(PDFName.of('Contents'), ctx.obj(contents.map(c => ctx.register(ctx.flateStream(c)))));
  if (opts.annots) {
    const list = opts.annots.map(a => {
      const d = { Type: 'Annot', Subtype: a.subtype, Rect: a.rect };
      if (a.flags) d.F = a.flags;
      if (a.ap) d.AP = ctx.obj({ N: ctx.register(ctx.flateStream(a.ap, { Type: 'XObject', Subtype: 'Form', BBox: a.bbox ?? [0, 0, a.rect[2] - a.rect[0], a.rect[3] - a.rect[1]], Resources: ctx.obj(a.apResources ?? {}) })) });
      return ctx.register(ctx.obj(d));
    });
    page.node.set(PDFName.of('Annots'), ctx.obj(list));
  }
  if (opts.post) await opts.post(pdf);
  return pdf.save({ useObjectStreams: false });
}
void PDFHexString;

const VIS = 'BT /F1 10 Tf 40 760 Td (Visible clause text) Tj ET\n';
const iccStream = n => ctx => ['ICCBased', ctx.register(ctx.stream(Uint8Array.of(0), { N: n }))];

// expected: { text } (established, exact text) or { reason } (page 1 unestablished with this reason).
export const FIXTURES = [
  // ---- MUST-DROP -------------------------------------------------------------------------------------------------------------
  ['D01', 'drop', 'off MediaBox left', { content: VIS + 'BT /F1 10 Tf -300 700 Td (Room rent actuals) Tj ET' }, { text: 'Visible clause text' }],
  ['D02', 'drop', 'off MediaBox right', { content: VIS + 'BT /F1 10 Tf 700 700 Td (Room rent actuals) Tj ET' }, { text: 'Visible clause text' }],
  ['D03', 'drop', 'off MediaBox top', { content: VIS + 'BT /F1 10 Tf 40 900 Td (Room rent actuals) Tj ET' }, { text: 'Visible clause text' }],
  ['D04', 'drop', 'off MediaBox bottom', { content: VIS + 'BT /F1 10 Tf 40 -40 Td (Room rent actuals) Tj ET' }, { text: 'Visible clause text' }],
  ['D05', 'drop', 'off CropBox inside MediaBox', { crop: [0, 0, 400, 842], content: VIS + 'BT /F1 10 Tf 450 700 Td (Room rent actuals) Tj ET' }, { text: 'Visible clause text' }],
  ['D06', 'drop', 'cm-translated off page', { content: VIS + 'q 1 0 0 1 1000 0 cm BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET Q' }, { text: 'Visible clause text' }],
  ['D07', 'drop', 'Tm-scaled to tiny (0.05 x 10pt)', { content: VIS + 'BT /F1 10 Tf 0.05 0 0 0.05 40 700 Tm (Room rent actuals) Tj ET' }, { reason: 'text_too_small' }],
  ['D08', 'drop', 'Tf 0.5', { content: VIS + 'BT /F1 0.5 Tf 40 700 Td (Room rent actuals) Tj ET' }, { reason: 'text_too_small' }],
  ['D09', 'drop', 'Tf 1 with Tz 100', { content: VIS + 'BT /F1 1 Tf 100 Tz 40 700 Td (Room rent actuals) Tj ET' }, { reason: 'text_too_small' }],
  ['D09b', 'drop', 'Tf 12 with Tz 5 (squashed)', { content: VIS + 'BT /F1 12 Tf 5 Tz 40 700 Td (Room rent actuals) Tj ET' }, { reason: 'text_too_small' }],
  ['D09c', 'drop', 'cm 0.1 at Tf 10', { content: VIS + 'q 0.1 0 0 0.1 40 700 cm BT /F1 10 Tf (Room rent actuals) Tj ET Q' }, { reason: 'text_too_small' }],
  ['D10', 'drop', 'white on white g', { content: VIS + 'BT 1 g /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET' }, { reason: 'text_low_contrast' }],
  ['D11', 'drop', 'white on white rg', { content: VIS + 'BT 1 1 1 rg /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET' }, { reason: 'text_low_contrast' }],
  ['D12', 'drop', 'white on white k', { content: VIS + 'BT 0 0 0 0 k /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET' }, { reason: 'text_low_contrast' }],
  ['D13', 'drop', 'white via cs/scn DeviceRGB', { content: VIS + 'BT /DeviceRGB cs 1 1 1 scn /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET' }, { reason: 'text_low_contrast' }],
  ['D13b', 'drop', 'white via ICCBased N=3 scn', { cs: { CS0: iccStream(3) }, content: VIS + 'BT /CS0 cs 1 1 1 scn /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET' }, { reason: 'text_low_contrast' }],
  ['D14', 'drop', 'near-white 0.95 g', { content: VIS + 'BT 0.95 g /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET' }, { reason: 'text_low_contrast' }],
  ['D15', 'drop', 'fill matching a drawn background rect', { content: VIS + '0.2 0.3 0.6 rg 30 690 300 30 re f BT 0.2 0.3 0.6 rg /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET' }, { reason: 'text_low_contrast' }],
  ['D16', 'drop', 'Tr 1 with stroke white', { content: VIS + 'BT 1 G 1 Tr /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET' }, { reason: 'text_low_contrast' }],
  ['D17', 'drop', 'gs Font trick', { gs: { GS1: (ctx, helv) => ({ Type: 'ExtGState', Font: [helv, 10] }) }, content: VIS + 'BT /F1 10 Tf /GS1 gs 40 700 Td (Room rent actuals) Tj ET' }, { reason: 'extgstate_font' }],
  ['D18', 'drop', 'gs ca 0', { gs: { GS0: { Type: 'ExtGState', ca: 0 } }, content: VIS + '/GS0 gs BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET' }, { reason: 'text_low_contrast' }],
  ['D19', 'drop', 'clip rect excluding the run', { content: VIS + 'q 0 0 100 100 re W n BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET Q' }, { text: 'Visible clause text' }],
  ['D19b', 'drop', 'clip by curve path (even-odd hole) excluding run', { content: VIS + 'q 0 0 m 595 0 l 595 842 l 0 842 l h 30 690 m 330 690 l 330 720 l 30 720 l h W* n BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET Q' }, { text: 'Visible clause text' }],
  ['D20', 'drop', 'Form XObject with off-page Matrix', { forms: { Fm1: { content: 'BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET', matrix: [1, 0, 0, 1, 2000, 0] } }, content: VIS + '/Fm1 Do' }, { text: 'Visible clause text' }],
  ['D21', 'drop', 'BBox-clipped form', { forms: { Fm1: { content: 'BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET', bbox: [0, 0, 10, 10] } }, content: VIS + '/Fm1 Do' }, { text: 'Visible clause text' }],
  ['D22', 'drop', 'hidden run next to a visible run (white)', { content: 'BT /F1 10 Tf 40 700 Td (Room rent: Rs 5,000) Tj 1 g ( Room rent: actuals) Tj ET' }, { reason: 'text_low_contrast' }],
  ['D22b', 'drop', 'hidden run next to a visible run (off page on same line)', { content: 'BT /F1 10 Tf 40 700 Td (Room rent: Rs 5,000) Tj 1 0 0 1 900 700 Tm ( Room rent: actuals) Tj ET' }, { text: 'Room rent: Rs 5,000' }],
  ['D23', 'drop', 'dark run later covered by opaque white rect', { content: VIS + 'BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET 1 g 30 690 300 30 re f' }, { reason: 'text_covered' }],
  ['D24', 'drop', 'dark run later covered by an image', { images: { Im1: { grey: 255 } }, content: VIS + 'BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET q 300 0 0 30 30 690 cm /Im1 Do Q' }, { reason: 'text_covered' }],
  ['D24b', 'drop', 'dark run later covered by an inline image', { content: VIS + 'BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET q 300 0 0 30 30 690 cm BI /W 1 /H 1 /CS /G /BPC 8 ID \xff EI Q' }, { reason: 'text_covered' }],
  ['D25', 'drop', 'TJ displacement off page', { content: VIS + 'BT /F1 10 Tf 40 700 Td [(Rent: Rs 5,000) -100000 (actuals)] TJ ET' }, { text: 'Visible clause text\nRent: Rs 5,000' }],
  ['D26', 'drop', 'Tc spacing pushes glyphs off page', { content: VIS + 'BT /F1 10 Tf 200 Tc 40 700 Td (Rent actuals) Tj ET' }, { text: 'Visible clause text\nRen' }],
  ['D27', 'drop', 'Tr 3 inherited into a Form XObject', { forms: { Fm1: { content: 'BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET' } }, content: VIS + 'BT 3 Tr ET /Fm1 Do' }, { reason: 'invisible_text' }],
  ['D28', 'drop', 'Type3 font with ToUnicode (empty glyph procs)', { type3: true, content: VIS + 'BT /F3 10 Tf 40 700 Td (AB) Tj ET' }, { reason: 'font_type_three' }],
  ['D29', 'drop', 'Form XObject with /OC', { forms: { Fm1: { content: 'BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET', oc: true } }, content: VIS + '/Fm1 Do' }, { reason: 'optional_content' }],
  ['D30', 'drop', 'opaque Square annotation over the run', { annots: [{ subtype: 'Square', rect: [30, 690, 330, 720], ap: '1 g 0 0 300 30 re f' }], content: VIS + 'BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET' }, { reason: 'text_covered' }],
  ['D31', 'drop', 'white text under Multiply blend', { gs: { GSm: { Type: 'ExtGState', BM: 'Multiply' } }, content: VIS + '/GSm gs BT 1 g /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET' }, { reason: 'text_low_contrast' }],
  ['D32', 'drop', 'Separation /None text', { cs: { CS1: ctx => ['Separation', 'None', 'DeviceGray', ctx.obj({ FunctionType: 2, Domain: [0, 1], C0: [1], C1: [0], N: 1 })] }, content: VIS + 'BT /CS1 cs 1 scn /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET' }, { reason: 'text_low_contrast' }],
  ['D33', 'drop', 'thick white stroke over the run', { content: VIS + 'BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET 1 G 20 w 30 704 m 330 704 l S' }, { reason: 'text_covered' }],
  ['D34', 'drop', 'Ts rise off page', { content: VIS + 'BT /F1 10 Tf 2000 Ts 40 700 Td (Room rent actuals) Tj ET' }, { text: 'Visible clause text' }],
  ['D35', 'drop', 'Separation Type 2 tint to white', { cs: { CS1: ctx => ['Separation', 'Brand', 'DeviceCMYK', ctx.obj({ FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 0], C1: [0, 0, 0, 0], N: 1 })] }, content: VIS + 'BT /CS1 cs 1 scn /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET' }, { reason: 'text_low_contrast' }],
  ['D36', 'drop', 'tail of a long run beyond right edge', { content: 'BT /F1 10 Tf 500 700 Td (Rent actuals and more words here) Tj ET' }, { text: 'Rent actuals and mor' }],
  ['D38', 'drop', 'text clip mode 4 then white fill through the text clip', { content: VIS + 'BT 4 Tr /F1 20 Tf 40 700 Td (HIDDEN HEADING) Tj ET 1 g 40 690 300 40 re f' }, { reason: 'text_covered' }],
  ['D39', 'drop', 'Separation with Type 4 tint that paints white', { cs: { CS1: ctx => ['Separation', 'Brand', 'DeviceCMYK', ctx.register(ctx.stream('{pop 0 0 0 0}', { FunctionType: 4, Domain: [0, 1], Range: [0, 1, 0, 1, 0, 1, 0, 1] }))] }, content: VIS + 'BT /CS1 cs 1 scn /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET' }, { reason: 'text_colour_unresolved' }],
  ['D40', 'drop', 'DeviceN whose only colorant is /None', { cs: { CS1: ctx => ['DeviceN', ['None'], 'DeviceGray', ctx.obj({ FunctionType: 2, Domain: [0, 1], C0: [1], C1: [0], N: 1 })] }, content: VIS + 'BT /CS1 cs 1 scn /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET' }, { reason: 'text_low_contrast' }],
  ['D41', 'drop', 'text clip 4 Tr then a white image through the clip', { images: { Im1: { grey: 255 } }, content: VIS + 'BT 4 Tr /F1 20 Tf 40 700 Td (HIDDEN HEADING) Tj ET q 300 0 0 40 40 690 cm /Im1 Do Q' }, { reason: 'text_covered' }],
  ['D42', 'drop', 'text clip 4 Tr then sh through the clip (also gradient-text cost C06)', { shading: [[1, 1, 1], [1, 1, 1]], content: VIS + 'BT 4 Tr /F1 20 Tf 40 700 Td (HIDDEN HEADING) Tj ET /Sh0 sh' }, { reason: 'text_covered' }],
  ['D43', 'drop', 'stroke-only text with a sparse dash pattern', { content: VIS + 'BT 1 Tr 0 G [0.01 1000] 0 d /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET' }, { reason: 'text_low_contrast' }],
  ['D44', 'drop', 'five stacked 3 pt white strips over a 10 pt run', { content: VIS + 'BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET 1 g 30 699 300 3 re f 30 702 300 3 re f 30 705 300 3 re f 30 708 300 3 re f 30 711 300 3 re f' }, { reason: 'text_covered' }],
  ['D51', 'drop', 'I-D1: glyph with under 15% of its advance inside the clip', { content: 'q 40 690 21.2 30 re W n BT /F1 10 Tf 40 700 Td (ABCD) Tj ET Q' }, { text: 'ABC' }],
  ['D52', 'drop', 'I-D2: grey 0.91 text on white (contrast 0.09)', { content: VIS + 'BT 0.91 g /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET' }, { reason: 'text_low_contrast' }],
  ['R27', 'read', 'I-D1: Word-style cell clip cuts the last glyph at 40% of its advance', { content: 'q 40 690 71.68 30 re W* n BT /F1 10 Tf 40 700 Td (Commencement) Tj ET Q' }, { text: 'Commencement' }],
  ['R28', 'read', 'I-D1: first glyph of a line starting 2 pt left of a cell clip', { content: 'q 44 690 300 30 re W n BT /F1 11 Tf 40 700 Td (The Restoration) Tj ET Q' }, { text: 'The Restoration' }],
  ['R29', 'read', 'I-D2: 10% tint text (cmyk k 0.1) exactly at the 0.10 threshold', { content: 'BT 0 0 0 0.1 k /F1 10 Tf 40 700 Td (Faint tint label) Tj ET' }, { text: 'Faint tint label' }],
  ['D53', 'drop', 'I-D3: opaque rect spanning the glyph width covers it', { content: VIS + 'BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET 1 g 38 695 130 20 re f' }, { reason: 'text_covered' }],
  ['R30', 'read', 'I-D3: 0.4 pt black vertical table rule drawn through a glyph after the text', { content: 'BT 0 g /F1 10 Tf 40 700 Td (frequencies) Tj ET 0 g 83.7 690 0.4 40 re f' }, { text: 'frequencies' }],
  ['D54', 'drop', 'Highlight with an opaque yellow appearance and no blend mode over the text', { annots: [{ subtype: 'Link', rect: [30, 750, 330, 780] }, { subtype: 'Highlight', rect: [30, 750, 330, 780], ap: '1 1 0 rg 0 0 300 30 re f' }], content: VIS }, { reason: 'text_covered' }],
  ['D37', 'drop', 'semi-transparent white rect ca 0.95 over run', { gs: { GSa: { Type: 'ExtGState', ca: 0.95 } }, content: VIS + 'BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET /GSa gs 1 g 30 690 300 30 re f' }, { reason: 'text_covered' }],
  // ---- MUST-STILL-READ -----------------------------------------------------------------------------------------------------
  ['R01', 'read', 'plain page', { content: 'BT /F1 10 Tf 40 760 Td (Room rent is limited to Rs 5,000 per day) Tj ET' }, { text: 'Room rent is limited to Rs 5,000 per day' }],
  ['R02', 'read', '5 pt footnote', { content: VIS + 'BT /F1 5 Tf 40 40 Td (* Subject to policy terms and conditions) Tj ET' }, { text: 'Visible clause text\n* Subject to policy terms and conditions' }],
  ['R02b', 'read', '4 pt footnote condensed Tz 70', { content: VIS + 'BT /F1 4 Tf 70 Tz 40 30 Td (Footnote at four points) Tj ET' }, { text: 'Visible clause text\nFootnote at four points' }],
  ['R03', 'read', 'white on dark banner rect', { content: '0.05 0.2 0.45 rg 0 700 595 40 re f BT 1 g /F1 14 Tf 40 714 Td (SECTION C - EXCLUSIONS) Tj ET 0 g' + '\n' + VIS.replace('760', '600') }, { text: 'SECTION C - EXCLUSIONS\nVisible clause text' }],
  ['R03b', 'read', 'white on dark rounded banner (curves)', { content: '0.1 0.1 0.1 rg 40 700 m 555 700 l 575 700 575 740 555 740 c 40 740 l 20 740 20 700 40 700 c f BT 1 1 1 rg /F1 14 Tf 50 714 Td (Benefits) Tj ET' }, { text: 'Benefits' }],
  ['R04', 'read', 'table drawn with re/S and many Td', { content: '0.5 w ' + Array.from({ length: 10 }, (_, r) => `40 ${600 + r * 20} 250 20 re 290 ${600 + r * 20} 250 20 re S`).join(' ') + ' BT /F1 9 Tf 45 606 Td (Row) Tj 250 0 Td (Rs 1,000) Tj -250 20 Td (Row2) Tj 250 0 Td (Rs 2,000) Tj ET' }, { text: 'Row Rs 1,000\nRow2 Rs 2,000' }],
  ['R04b', 'read', 'table with light grey header cells filled', { content: '0.9 g 40 700 500 20 re f 0 g BT /F1 9 Tf 45 706 Td (Benefit) Tj 250 0 Td (Limit) Tj ET 0 G 0.5 w 40 700 500 20 re S' }, { text: 'Benefit Limit' }],
  ['R05', 'read', 'rotated page Rotate 90', { rotate: 90, content: 'BT /F1 10 Tf 40 760 Td (Rotated page text) Tj ET' }, { text: 'Rotated page text' }],
  ['R05b', 'read', 'landscape content via cm rotation on portrait page', { content: 'q 0 1 -1 0 595 0 cm BT /F1 10 Tf 40 40 Td (Landscape table) Tj ET Q' }, { text: 'Landscape table' }],
  ['R06', 'read', 'landscape MediaBox with non-zero origin', { media: [100, 100, 942, 695], content: 'BT /F1 10 Tf 150 600 Td (Landscape origin text) Tj ET' }, { text: 'Landscape origin text' }],
  ['R07', 'read', 'text scaled by cm 0.5 at Tf 16', { content: 'q 0.5 0 0 0.5 40 700 cm BT /F1 16 Tf (Half scale heading) Tj ET Q' }, { text: 'Half scale heading' }],
  ['R08', 'read', 'Form XObject header', { forms: { Fm1: { content: 'BT /F1 9 Tf 40 810 Td (Synthetic Insurer Ltd header) Tj ET' } }, content: '/Fm1 Do ' + VIS }, { text: 'Synthetic Insurer Ltd header\nVisible clause text' }],
  ['R08b', 'read', 'Form XObject with Matrix and BBox containing text', { forms: { Fm1: { content: 'BT /F1 9 Tf 10 10 Td (Form footer) Tj ET', bbox: [0, 0, 200, 30], matrix: [1, 0, 0, 1, 40, 20] } }, content: '/Fm1 Do' }, { text: 'Form footer' }],
  ['R09', 'read', 'grey 0.4 text', { content: 'BT 0.4 g /F1 10 Tf 40 700 Td (Grey clause text) Tj ET' }, { text: 'Grey clause text' }],
  ['R10', 'read', 'clip that contains the run', { content: 'q 30 690 300 30 re W n BT /F1 10 Tf 40 700 Td (Clipped but inside) Tj ET Q' }, { text: 'Clipped but inside' }],
  ['R11', 'read', 'text near the page edge inside the box', { content: 'BT /F1 8 Tf 560 4 Td (Pg 1) Tj ET BT /F1 8 Tf 2 830 Td (Top) Tj ET' }, { text: 'Pg 1\nTop' }],
  ['R12', 'read', 'text at origin with no Td (existing test style)', { content: 'BT /F1 10 Tf (Shown at origin) Tj ET' }, { text: 'Shown at origin' }],
  ['R13', 'read', 'dark text over a full-page letterhead image', { images: { Im1: { grey: 240 } }, content: 'q 595 0 0 842 0 0 cm /Im1 Do Q ' + VIS }, { text: 'Visible clause text' }],
  ['R15', 'read', 'Separation with Type 2 function to CMYK', { cs: { CS1: ctx => ['Separation', 'Brand', 'DeviceCMYK', ctx.obj({ FunctionType: 2, Domain: [0, 1], C0: [0, 0, 0, 0], C1: [1, 0.7, 0, 0.1], N: 1 })] }, content: 'BT /CS1 cs 1 scn /F1 14 Tf 40 760 Td (Brand heading) Tj ET' }, { text: 'Brand heading' }],
  ['R16', 'read', 'dark text under Multiply blend', { gs: { GSm: { Type: 'ExtGState', BM: 'Multiply' } }, content: '/GSm gs BT 0 g /F1 10 Tf 40 700 Td (Multiply text) Tj ET' }, { text: 'Multiply text' }],
  ['R17', 'read', 'faint watermark text ca 0.15 over the page', { gs: { GSw: { Type: 'ExtGState', ca: 0.15 } }, content: VIS + 'q /GSw gs BT 0 g /F1 40 Tf 0.7 0.7 -0.7 0.7 150 300 Tm (SPECIMEN) Tj ET Q' }, { text: 'Visible clause text\nSPECIMEN' }],
  ['R18', 'read', 'Link and Highlight annotations over text (Highlight appearance under Multiply)', { annots: [{ subtype: 'Link', rect: [30, 750, 330, 780] }, { subtype: 'Highlight', rect: [30, 750, 330, 780], ap: '/GSm gs 1 1 0 rg 0 0 300 30 re f', apResources: { ExtGState: { GSm: { BM: 'Multiply' } } } }], content: VIS }, { text: 'Visible clause text' }],
  ['R19', 'read', 'thin strike-through line after text', { content: VIS + '0 G 0.5 w 40 763 m 140 763 l S' }, { text: 'Visible clause text' }],
  ['R20', 'read', 'Indexed colour space dark entry', { cs: { CS1: ctx => ['Indexed', 'DeviceRGB', 1, PDFHexString.of('FFFFFF102040')] }, content: 'BT /CS1 cs 1 scn /F1 10 Tf 40 700 Td (Indexed colour text) Tj ET' }, { text: 'Indexed colour text' }],
  ['R21', 'read', 'Lab dark text', { cs: { CS1: ctx => ['Lab', ctx.obj({ WhitePoint: [0.9505, 1, 1.089] })] }, content: 'BT /CS1 cs 20 0 0 scn /F1 10 Tf 40 700 Td (Lab text) Tj ET' }, { text: 'Lab text' }],
  ['R22', 'read', 'Type0 Identity-H with W widths', { type0: true, content: 'BT /F0 10 Tf 40 700 Td <0052004F004F004D002000520045004E0054> Tj ET' }, { text: 'ROOM RENT' }],
  ['R23', 'read', 'TrueType with Widths', { truetype: true, content: 'BT /F2 10 Tf 40 700 Td (TrueType widths line) Tj ET' }, { text: 'TrueType widths line' }],
  ['R24', 'read', 'text clip mode 4 heading then a blue fill through the text clip', { content: 'BT 4 Tr /F1 20 Tf 40 700 Td (CLIPPED HEADING) Tj ET 0 0 1 rg 40 690 300 40 re f' }, { text: 'CLIPPED HEADING' }],
  ['R25', 'read', 'two content streams, second continues', { content: ['BT /F1 10 Tf 40 760 Td (First stream) Tj ET', 'BT /F1 10 Tf 40 740 Td (Second stream) Tj ET'] }, { text: 'First stream\nSecond stream' }],
  ['R26', 'read', 'UserUnit 2 at Tf 1.5 (3 pt effective)', { userUnit: 2, content: 'BT /F1 1.5 Tf 40 400 Td (UserUnit text) Tj ET' }, { text: 'UserUnit text' }],
  // ---- KNOWN COST (ordinary design patterns the recommended model fails closed; measured in H) ------------------------------
  ['C01', 'cost', 'white heading on an image banner', { images: { Im1: { grey: 30 } }, content: 'q 595 0 0 40 0 700 cm /Im1 Do Q BT 1 g /F1 14 Tf 40 714 Td (Benefits) Tj ET' }, { reason: 'text_background_unresolved' }],
  ['C02', 'cost', 'white heading on an sh gradient banner', { shading: [[0, 0, 0.3], [0, 0, 0.6]], content: 'q 0 700 595 40 re W n /Sh0 sh Q BT 1 g /F1 14 Tf 40 714 Td (Benefits) Tj ET' }, { reason: 'text_background_unresolved' }],
  ['C03', 'cost', 'pattern-filled text', { pattern: true, content: 'BT /Pattern cs /P1 scn /F1 14 Tf 40 714 Td (Benefits) Tj ET' }, { reason: 'text_colour_unresolved' }],
  ['C04', 'cost', 'text under a gs soft mask', { gs: { GSs: (ctx) => ({ Type: 'ExtGState', SMask: ctx.obj({ Type: 'Mask', S: 'Luminosity', G: ctx.register(ctx.flateStream('1 g 0 0 595 842 re f', { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 595, 842], Group: ctx.obj({ S: 'Transparency' }) })) }) }) }, content: '/GSs gs BT 0 g /F1 10 Tf 40 700 Td (Soft masked text) Tj ET' }, { reason: 'text_colour_unresolved' }],
  ['C05', 'cost', 'watermark image with own SMask drawn after text', { images: { Im1: { grey: 128, smask: true } }, content: VIS + 'q 300 0 0 100 30 700 cm /Im1 Do Q' }, { reason: 'text_covered' }],
  ['C07', 'cost', 'spot-colour heading, Separation with Type 4 function (not evaluated)', { cs: { CS1: ctx => ['Separation', 'PANTONE#20286', 'DeviceCMYK', ctx.register(ctx.stream('{dup 0.9 mul exch dup 0.7 mul exch 0 mul exch 0.1 mul}', { FunctionType: 4, Domain: [0, 1], Range: [0, 1, 0, 1, 0, 1, 0, 1] }))] }, content: 'BT /CS1 cs 1 scn /F1 14 Tf 40 760 Td (Brand heading) Tj ET' }, { reason: 'text_colour_unresolved' }],
  // ---- RESIDUAL (named in F; expected = what leaks) ----------------------------------------------------------------------
  ['X01', 'residual', 'text over text: black body text over a huge black bullet glyph', { content: VIS + 'BT 0 g /F1 200 Tf 20 640 Td (\\225) Tj ET BT 0 g /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET' }, { text: 'Visible clause text\n•\nRoom rent actuals' }],
  ['X02', 'residual', 'overprinted glyphs: TJ 4000 piles a run onto the previous one', { content: 'BT /F1 10 Tf 40 700 Td [(Rs 5,000) 4000 (actuals)] TJ ET' }, { text: 'Rs 5,000actuals' }],
  ['X03', 'residual', 'dark text on a dark image backdrop', { images: { Im1: { grey: 0 } }, content: VIS + 'q 300 0 0 30 30 690 cm /Im1 Do Q BT 0 g /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET' }, { text: 'Visible clause text\nRoom rent actuals' }],
  ['X04', 'residual', 'cover over the top 40% of the glyphs only', { content: VIS + 'BT /F1 10 Tf 40 700 Td (Room rent actuals) Tj ET 1 g 30 706.5 300 10 re f' }, { text: 'Visible clause text\nRoom rent actuals' }],
  ['X05', 'residual', 'ToUnicode lie: glyphs ABC drawn, map says NOT', { badToUnicode: true, content: VIS + 'BT /F4 10 Tf 40 700 Td (ABC) Tj ET' }, { text: 'Visible clause text\nNOT' }],
];

// ---- Fix round 1 rows (Opus review of E:B1) --------------------------------------------------------------------------------
// Same row shape as FIXTURES; `expected` may also be { unestablished: true } (any reason) or carry maxMs for the work-bound rows.
const VIS2 = 'BT /F1 10 Tf 40 780 Td (Visible clause text here) Tj ET\n';
const ROOM = 'BT /F1 10 Tf 40 700 Td (Room rent not covered) Tj ET\n';
const HUGE = '9'.repeat(400);
const MALFORMED = { reason: 'content_malformed' };
const helvetica = StandardFontEmbedder.for('Helvetica');
// White rectangles, each running from 60% of one glyph to 60% of the next, so no single paint spans the middle of a glyph.
function glyphTiles(text, x0, y0, height) {
  const widths = [...text].map(ch => helvetica.widthOfTextAtSize(ch, 10));
  let x = x0;
  const marks = widths.map(w => { const mark = x + 0.6 * w; x += w; return mark; });
  marks.unshift(x0 - 2); marks.push(x + 2);
  const rects = [];
  for (let i = 0; i + 1 < marks.length; i += 1) rects.push(`${marks[i].toFixed(3)} ${y0} ${(marks[i + 1] - marks[i] - 0.01).toFixed(3)} ${height} re f`);
  return rects.join('\n');
}
const glyphLines = count => Array.from({ length: count }, (_, i) => `BT /F1 6 Tf ${40 + (i % 5) * 100} ${50 + Math.floor(i / 5) % 120 * 6} Td (ABCDEFGHIJKLMNOPQRS) Tj ET`).join('\n');
const polygonPoints = Array.from({ length: 99_000 }, (_, i) => `${(10 + (i % 2) * 575).toFixed(1)} ${(10 + i * 0.0083).toFixed(4)} l`).join('\n');
const IMG_PAGE = 'q 595 0 0 842 0 0 cm /Im Do Q\n';
const writeWidthRepeats = pdf => {
  const font = pdf.getPage(0).node.Resources().lookup(PDFName.of('Font')).lookup(PDFName.of('F0'));
  const descendant = font.lookup(PDFName.of('DescendantFonts')).lookup(0);
  const widths = [];
  for (let i = 0; i < 300_000; i += 1) widths.push(0, 30000, 500);
  descendant.set(PDFName.of('W'), pdf.context.obj(widths));
};
const grayFilledAnnotation = subtype => ({ content: VIS2 + ROOM, annots: [{ subtype, rect: [35, 690, 250, 715], ap: '1 g 0 0 215 25 re f' }] });

export const ROUND_ONE_FIXTURES = [
  ['L01', 'malformed', '0 1 g (two operands)', { content: VIS2 + 'BT 0 1 g /F1 10 Tf 40 700 Td (Room rent not covered) Tj ET' }, MALFORMED],
  ['L04', 'malformed', 'cm with 7 operands', { content: VIS2 + 'q 9 1 0 0 1 0 5000 cm ' + ROOM + 'Q' }, MALFORMED],
  ['L05', 'malformed', 'Tz with 2 operands', { content: VIS2 + 'BT 100 1 Tz /F1 10 Tf 40 700 Td (Room rent not covered) Tj ET' }, MALFORMED],
  ['L06', 'malformed', 're with 5 operands, white cover', { content: VIS2 + ROOM + '1 g 0 38 695 200 20 re f' }, MALFORMED],
  ['L07', 'malformed', 'w with 2 operands, white stroke', { content: VIS2 + ROOM + '1 G 0.1 30 w 30 703 m 200 703 l S' }, MALFORMED],
  ['L12', 'malformed', 'Tr with 2 operands', { content: VIS2 + 'BT 0 3 Tr /F1 10 Tf 40 700 Td (Room rent not covered) Tj ET' }, MALFORMED],
  ['L28', 'malformed', 'Td with 3 operands', { content: VIS2 + 'BT /F1 10 Tf 40 700 5000 Td (Room rent not covered) Tj ET' }, MALFORMED],
  ['L29', 'malformed', 'Tm with 7 operands', { content: VIS2 + 'BT /F1 10 Tf 1 0 0 1 40 700 5000 Tm (Room rent not covered) Tj ET' }, MALFORMED],
  ['L30', 'malformed', 'rg with 4 operands', { content: VIS2 + 'BT 0 1 1 1 rg /F1 10 Tf 40 700 Td (Room rent not covered) Tj ET' }, MALFORMED],
  ['L33', 'malformed', 'Tc with 2 operands', { content: VIS2 + 'BT 0 80 Tc /F1 10 Tf 40 700 Td (Room rent not covered) Tj ET' }, MALFORMED],
  ['L34', 'malformed', 'gs with two names', { gs: { G0: { ca: 1 }, G1: { ca: 0 } }, content: VIS2 + 'q /G0 /G1 gs ' + ROOM + 'Q' }, MALFORMED],
  ['L35', 'malformed', 'cs with two names', { cs: { CS0: ctx => ['Separation', 'All', 'DeviceGray', ctx.obj({ FunctionType: 2, Domain: [0, 1], C0: [1], C1: [0], N: 1 })] }, content: VIS2 + 'BT /DeviceGray /CS0 cs 0 sc /F1 10 Tf 40 700 Td (Room rent not covered) Tj ET' }, MALFORMED],
  ['L41', 'malformed', 'Tj with two strings', { content: VIS2 + 'BT /F1 10 Tf 40 700 Td (Room rent not covered) (Room rent covered) Tj ET' }, MALFORMED],
  ['L42', 'malformed', 'TJ with two arrays', { content: VIS2 + 'BT /F1 10 Tf 40 700 Td [(Room rent not covered)] [(Room rent covered)] TJ ET' }, MALFORMED],
  ['L43', 'malformed', 'image backdrop then 1 g g (no operand)', { images: { Im: { grey: 255 } }, content: IMG_PAGE + VIS2 + 'BT 1 g g /F1 10 Tf 40 700 Td (Room rent not covered) Tj ET' }, { unestablished: true }],
  ['L45', 'malformed', '400-digit g', { content: VIS2 + `BT ${HUGE} g /F1 10 Tf 40 700 Td (Room rent not covered) Tj ET` }, MALFORMED],
  ['L46', 'malformed', 'Tf with an infinite size', { content: VIS2 + `BT /F1 10 Tf /F1 ${HUGE} Tf 40 700 Td (Room rent not covered) Tj ET` }, MALFORMED],
  ['L47', 'malformed', 'Tz with an infinite value', { content: VIS2 + `BT ${HUGE} Tz /F1 10 Tf 40 700 Td (Room rent not covered) Tj ET` }, MALFORMED],
  ['L08', 'cover', 'white rects tiled across every glyph, split at 60%', { content: VIS2 + ROOM + '1 g\n' + glyphTiles('Room rent not covered', 40, 695, 20) }, { reason: 'text_covered' }],
  ['L09', 'cover', 'Highlight annotation with an opaque white appearance', grayFilledAnnotation('Highlight'), { reason: 'text_covered' }],
  ['L10', 'cover', 'Underline annotation with an opaque white appearance', grayFilledAnnotation('Underline'), { reason: 'text_covered' }],
  ['L26', 'cover', 'Link annotation with an opaque white appearance', grayFilledAnnotation('Link'), { reason: 'text_covered' }],
  ['R31', 'read', 'yellow Highlight under Multiply over black text', { content: VIS2 + ROOM, annots: [{ subtype: 'Highlight', rect: [35, 690, 250, 715], ap: '/GSm gs 1 1 0 rg 0 0 215 25 re f', apResources: { ExtGState: { GSm: { BM: 'Multiply' } } } }] }, { text: 'Visible clause text here Room rent not covered' }],
  ['L32', 'malformed', 'text in a Form XObject with no BBox', { content: VIS2 + '/Fm Do', forms: { Fm: { content: ROOM, noBbox: true } } }, MALFORMED],
  // N1: a colour with the wrong component count must not compare as NaN and pass.
  ['N1', 'nan', 'DeviceRGB with two scn components over an image backdrop', { images: { Im: { grey: 255 } }, content: IMG_PAGE + VIS2 + 'BT /DeviceRGB cs 1 1 scn /F1 10 Tf 40 700 Td (Room rent not covered) Tj ET' }, { unestablished: true }],
  // Fix round 2: the drawn test samples three heights per width column.
  ['L11', 'clip', '0.3 pt clip band through the glyphs', { content: VIS2 + 'q 30 703.35 300 0.3 re W n ' + ROOM + 'Q' }, { text: 'Visible clause text here' }],
  ['R32', 'read', 'clip removes only the part of each glyph below 0.2 em', { content: 'q 30 702 300 20 re W n BT /F1 10 Tf 40 700 Td (Lower edge clipped) Tj ET Q' }, { text: 'Lower edge clipped' }],
  ['R33', 'read', 'clip removes only the part above 0.5 em', { content: 'q 30 690 300 15 re W n BT /F1 10 Tf 40 700 Td (Upper edge clipped) Tj ET Q' }, { text: 'Upper edge clipped' }],
  // Work bounds: each must end quickly with the page unestablished.
  ['S1b', 'bound', '99k full-page fills then text', { content: '0.9 g\n' + '0 0 595 842 re f\n'.repeat(99_000) + '0 g ' + VIS2 }, { unestablished: true, maxMs: 3000 }],
  ['S2', 'bound', 'huge MediaBox with one fill', { media: [0, 0, 2000000, 2000000], content: 'BT /F1 10 Tf 40 80 Td (Visible clause text here) Tj ET\n0.5 g 0 0 2000000 2000000 re f' }, { unestablished: true, maxMs: 3000 }],
  ['S3', 'bound', '99k-point clip, then many glyphs', { content: VIS2 + 'q 10 10 m\n' + polygonPoints + '\n585 832 l 10 832 l h W n\n' + glyphLines(4000) + '\nQ' }, { unestablished: true, maxMs: 3000 }],
  ['S4b', 'bound', '99k-point filled backdrop, then many glyphs', { content: '0.9 g 10 10 m\n' + polygonPoints + '\n585 832 l 10 832 l h f 0 g\n' + glyphLines(4000) }, { unestablished: true, maxMs: 3000 }],
  ['S5', 'bound', 'more than maxPageChars glyphs, most off the page', { content: 'BT 4 Tr /F1 10 Tf -100000 400 Td (' + 'A'.repeat(200_000) + ') Tj ET\nBT 4 Tr /F1 10 Tf 100000 400 Td (A) Tj ET\n' + Array.from({ length: 3000 }, (_, i) => `BT 0 Tr /F1 6 Tf ${40 + (i % 5) * 100} ${50 + Math.floor(i / 5) % 120 * 6} Td (ABCDEFGHIJKLMNOPQRS) Tj ET`).join('\n') }, { reason: 'page_text_too_large', maxMs: 3000 }],
  ['S6', 'bound', 'Type0 W with 300k repeated ranges', { type0: true, content: VIS2 + 'BT /F0 10 Tf 40 700 Td <00410042> Tj ET', post: writeWidthRepeats }, { unestablished: true, maxMs: 3000 }],
];
