// Page text derived from a PDF's own bytes: content-stream text operators decoded through each font's ToUnicode map or a
// known simple encoding. Runs inside the permission-restricted child (pdf-text-child.mjs); never on the main process.
//
// Fail closed. A page is `established` only when every glyph shown on it decodes to Unicode through a mapping the file
// itself declares (ToUnicode) or a standard single-byte encoding. An unsupported font, an unmapped glyph, an unreadable or
// filtered stream we cannot decode, an encrypted file or any limit breach makes that page `unestablished` with a reason code.
// Nothing is guessed, OCR'd or inferred. Image-only pages are unestablished (`no_text`). Invisible text (rendering mode 3
// or 7, the usual OCR layer of a scanned page) and optional-content sections fail the page, and so does malformed content
// (an unterminated string, an operator inside an open array or dictionary, an unbalanced bracket): text that a viewer may
// or may not show is never evidence. Text layout is approximate: lines follow text-positioning operators, so callers
// compare text with whitespace normalised.
//
// Hidden text (v2). The extractor tracks the graphics state, the page box and what is painted over each glyph. A glyph
// outside the page box or the current clip is dropped. A glyph too small to read, too close in colour to what is behind it,
// covered by later paint or annotation appearance, or whose colour or backdrop cannot be resolved fails the page with a
// reason from PDF_TEXT_VISIBILITY_REASONS. Everything here lives in this one file because the sandboxed children are
// granted read access to this file by name only.
// Residuals, not caught: F1, F2, F4, F12, F13, F15, F17 (see the WS5 E:B1 design); F16: a cover that leaves any of a glyph's nine
// cover points visible does not count as a cover; and a clip or box edge that leaves two of the three sampled heights of a glyph column visible keeps the glyph (F4, F15). Light or mid-grey text over an image or gradient,
// and images with transparency over text, fail the page instead of being guessed (cost: an OCR fallback).
// Also a cost: an annotation appearance with no blend mode or alpha is treated as opaque (a Highlight must say Multiply to read through).
import { PDFArray, PDFDict, PDFDocument, PDFName, PDFNumber, PDFRawStream, PDFRef, StandardFontEmbedder, decodePDFRawStream } from 'pdf-lib';

export const PDF_TEXT_EXTRACTOR_VERSION = 'pdf-content-text/v2';
export const PDF_TEXT_LIMITS = Object.freeze({
  maxPages: 600,
  maxPageChars: 200_000,
  maxStreamBytes: 8 * 1024 * 1024,
  maxTotalStreamBytes: 96 * 1024 * 1024,
  maxOperators: 2_000_000,
  maxFormDepth: 3,
  maxPaintRegions: 100_000,
  maxPathPoints: 100_000,
  maxRegionTests: 5_000_000,
  maxGridCells: 2_000_000,
});
export const PDF_TEXT_VISIBILITY_REASONS = Object.freeze(['text_too_small', 'text_low_contrast', 'text_covered', 'text_background_unresolved', 'text_colour_unresolved', 'font_type_three', 'extgstate_font', 'extgstate_transfer', 'extgstate_missing', 'vertical_writing_unsupported', 'page_box_invalid', 'annotation_unreadable']);

class PageFailure extends Error { constructor(reason) { super(reason); this.reason = reason; } }
const failPage = reason => { throw new PageFailure(reason); };

// ---- Content stream tokenizer ----------------------------------------------------------------------------------------------

const WS = new Uint8Array(256);
for (const c of [0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]) WS[c] = 1;
const DELIM = new Uint8Array(256);
for (const c of '()<>[]{}/%') DELIM[c.charCodeAt(0)] = 1;
const HEXV = new Int8Array(256).fill(-1);
for (let i = 0; i < 10; i += 1) HEXV[0x30 + i] = i;
for (let i = 0; i < 6; i += 1) { HEXV[0x41 + i] = 10 + i; HEXV[0x61 + i] = 10 + i; }

// Yields { op, operands } with operands as: { t: 'str', bytes } | { t: 'num', v } | { t: 'name', v } | { t: 'arr', v: [...] } | { t: 'other' }.
function* operations(buf, limits) {
  let i = 0;
  let operands = [];
  const stack = [];
  let count = 0;
  const push = value => { (stack.length ? stack[stack.length - 1] : operands).push(value); };
  while (i < buf.length) {
    const c = buf[i];
    if (WS[c]) { i += 1; continue; }
    if (c === 0x25) { while (i < buf.length && buf[i] !== 0x0a && buf[i] !== 0x0d) i += 1; continue; }
    if (c === 0x28) { // literal string
      const out = [];
      let depth = 1; i += 1;
      while (i < buf.length && depth > 0) {
        const b = buf[i];
        if (b === 0x5c) {
          const n = buf[i + 1];
          if (n === undefined) break;
          const map = { 0x6e: 0x0a, 0x72: 0x0d, 0x74: 0x09, 0x62: 0x08, 0x66: 0x0c, 0x28: 0x28, 0x29: 0x29, 0x5c: 0x5c };
          if (map[n] !== undefined) { out.push(map[n]); i += 2; continue; }
          if (n >= 0x30 && n <= 0x37) {
            let v = 0; let k = 0;
            while (k < 3 && buf[i + 1 + k] >= 0x30 && buf[i + 1 + k] <= 0x37) { v = v * 8 + (buf[i + 1 + k] - 0x30); k += 1; }
            out.push(v & 0xff); i += 1 + k; continue;
          }
          if (n === 0x0d) { i += buf[i + 2] === 0x0a ? 3 : 2; continue; }
          if (n === 0x0a) { i += 2; continue; }
          out.push(n); i += 2; continue;
        }
        if (b === 0x28) depth += 1;
        if (b === 0x29) { depth -= 1; if (depth === 0) { i += 1; break; } }
        out.push(b); i += 1;
      }
      if (depth !== 0) failPage('content_malformed');
      push({ t: 'str', bytes: Uint8Array.from(out) });
      continue;
    }
    if (c === 0x3c && buf[i + 1] === 0x3c) { stack.push([]); i += 2; continue; } // dict operand (marked content): kept opaque
    if (c === 0x3e && buf[i + 1] === 0x3e) { if (!stack.length) failPage('content_malformed'); stack.pop(); if (!stack.length) operands.push({ t: 'other' }); else stack[stack.length - 1].push({ t: 'other' }); i += 2; continue; }
    if (c === 0x3c) { // hex string
      const nibbles = []; i += 1;
      while (i < buf.length && buf[i] !== 0x3e) { if (HEXV[buf[i]] >= 0) nibbles.push(HEXV[buf[i]]); else if (!WS[buf[i]]) failPage('content_malformed'); i += 1; }
      if (i >= buf.length) failPage('content_malformed');
      i += 1;
      if (nibbles.length % 2) nibbles.push(0);
      const bytes = new Uint8Array(nibbles.length / 2);
      for (let k = 0; k < bytes.length; k += 1) bytes[k] = nibbles[2 * k] * 16 + nibbles[2 * k + 1];
      push({ t: 'str', bytes });
      continue;
    }
    if (c === 0x5b) { stack.push([]); i += 1; continue; }
    if (c === 0x5d) { if (!stack.length) failPage('content_malformed'); const arr = stack.pop(); push({ t: 'arr', v: arr }); i += 1; continue; }
    if (c === 0x2f) { let j = i + 1; while (j < buf.length && !WS[buf[j]] && !DELIM[buf[j]]) j += 1; push({ t: 'name', v: Buffer.from(buf.subarray(i + 1, j)).toString('latin1') }); i = j; continue; }
    if (c === 0x7b || c === 0x7d || c === 0x29 || c === 0x3e) { i += 1; continue; }
    let j = i;
    while (j < buf.length && !WS[buf[j]] && !DELIM[buf[j]]) j += 1;
    const word = Buffer.from(buf.subarray(i, j)).toString('latin1');
    i = j;
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(word)) { push({ t: 'num', v: Number(word) }); continue; }
    // An operator keyword (anything but true/false/null) inside an open array or dictionary is malformed content.
    if (stack.length) { if (!['true', 'false', 'null'].includes(word)) failPage('content_malformed'); stack[stack.length - 1].push({ t: 'other' }); continue; }
    if (word === 'BI') { // inline image: skip to the EI that ends its data
      let k = i;
      while (k < buf.length && !(buf[k - 1] !== undefined && WS[buf[k - 1]] && buf[k] === 0x49 && buf[k + 1] === 0x44 && (WS[buf[k + 2]] ?? 1))) k += 1;
      k += 3;
      while (k < buf.length && !(WS[buf[k - 1]] && buf[k] === 0x45 && buf[k + 1] === 0x49 && (k + 2 >= buf.length || WS[buf[k + 2]] || DELIM[buf[k + 2]]))) k += 1;
      i = k + 2; operands = []; yield { op: 'BI', operands: [] }; continue;
    }
    count += 1;
    if (count > limits.maxOperators) failPage('content_too_large');
    yield { op: word, operands };
    operands = [];
  }
  if (stack.length) failPage('content_malformed');
}

// ---- Visibility model (prototype of the E:B1 design) ----------------------------------------------------------------------
// Matrices are [a, b, c, d, e, f]; a point is a row vector, p' = p x M. mul(M, N) applies M first, then N.
const IDENTITY = Object.freeze([1, 0, 0, 1, 0, 0]);
const mul = (m, n) => [
  m[0] * n[0] + m[1] * n[2], m[0] * n[1] + m[1] * n[3],
  m[2] * n[0] + m[3] * n[2], m[2] * n[1] + m[3] * n[3],
  m[4] * n[0] + m[5] * n[2] + n[4], m[4] * n[1] + m[5] * n[3] + n[5],
];
const apply = (m, x, y) => [x * m[0] + y * m[2] + m[4], x * m[1] + y * m[3] + m[5]];

export const PDF_TEXT_VISIBILITY = Object.freeze({
  minGlyphHeightPt: 2.0, // effective height below this fails the page (text_too_small)
  minGlyphWidthPt: 1.0, // effective horizontal em below this fails the page (text_too_small)
  minContrast: 0.10, // max RGB channel difference (0..1) after alpha, below this fails the page
  unresolvedBackdropMinDiff: 0.5, // over an image/shading backdrop the text must differ from white by this much
  boxTolerancePt: 0.5,
  visibleAdvanceFractions: [0.15, 0.5, 0.85], // I-D1
  contrastEpsilon: 1e-9, // I-D2
  coverSampleEm: [0.15, 0.35, 0.55], // a glyph is covered when all three points lose contrast
  glyphCentreEm: 0.35,
  unknownWidth: 500,
  bezierSegments: 8,
  gridCellPt: 20,
});
const V = PDF_TEXT_VISIBILITY;

// ---- Regions: lists of polygons in default user space with a fill rule --------------------------------------------------------
function regionOf(polys, rule) {
  let x0 = Infinity; let y0 = Infinity; let x1 = -Infinity; let y1 = -Infinity;
  for (const poly of polys) for (let k = 0; k < poly.length; k += 2) {
    x0 = Math.min(x0, poly[k]); x1 = Math.max(x1, poly[k]); y0 = Math.min(y0, poly[k + 1]); y1 = Math.max(y1, poly[k + 1]);
  }
  const bbox = [x0, y0, x1, y1];
  const edges = polys.reduce((sum, poly) => sum + poly.length / 2, 0);
  return { polys, rule, bbox, edges };
}
let regionTests = 0;
function resetRegionTests() { regionTests = 0; }
function inRegion(region, x, y) {
  regionTests += 1;
  if (regionTests > PDF_TEXT_LIMITS.maxRegionTests) failPage('content_too_large');
  const [x0, y0, x1, y1] = region.bbox;
  if (!(x >= x0 && x <= x1 && y >= y0 && y <= y1)) return false;
  // The work limit counts polygon edges visited, so one huge polygon tested by many glyphs hits the limit quickly.
  regionTests += region.edges;
  if (regionTests > PDF_TEXT_LIMITS.maxRegionTests) failPage('content_too_large');
  let winding = 0; let crossings = 0;
  for (const p of region.polys) {
    const n = p.length / 2;
    for (let i = 0, j = n - 1; i < n; j = i, i += 1) {
      const xi = p[2 * i]; const yi = p[2 * i + 1]; const xj = p[2 * j]; const yj = p[2 * j + 1];
      if ((yj <= y) !== (yi <= y)) {
        const xCross = xj + (y - yj) * (xi - xj) / (yi - yj);
        if (x < xCross) { crossings += 1; winding += yi > yj ? 1 : -1; }
      }
    }
  }
  return region.rule === 'evenodd' ? crossings % 2 === 1 : winding !== 0;
}
const inClip = (clip, x, y) => clip.every(region => inRegion(region, x, y));
const quad = (m, x0, y0, x1, y1) => [...apply(m, x0, y0), ...apply(m, x1, y0), ...apply(m, x1, y1), ...apply(m, x0, y1)];

// ---- Colour --------------------------------------------------------------------------------------------------------------------
const clamp01 = v => (Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : 0);
const SPACE_GRAY = { kind: 'gray', n: 1, initial: [0] };
const SPACE_RGB = { kind: 'rgb', n: 3, initial: [0, 0, 0] };
const SPACE_CMYK = { kind: 'cmyk', n: 4, initial: [0, 0, 0, 1] };
const SPACE_PATTERN = { kind: 'pattern', n: 0, initial: [] };
const SPACE_UNRESOLVED = { kind: 'unresolved', n: 0, initial: [] };

function evalFunction(fn, inputs) {
  // Only Type 2 (exponential interpolation) with one input is evaluated; anything else is unresolved.
  const dict = fn instanceof PDFDict ? fn : fn instanceof PDFRawStream ? fn.dict : null;
  if (!dict || inputs.length !== 1) return null;
  const type = lookupNum(dict, 'FunctionType');
  if (type !== 2) return null;
  const c0 = numArray(dict, 'C0') ?? [0];
  const c1 = numArray(dict, 'C1') ?? [1];
  const n = lookupNum(dict, 'N');
  if (!Number.isFinite(n) || c0.length !== c1.length) return null;
  const domain = numArray(dict, 'Domain') ?? [0, 1];
  const x = Math.min(domain[1] ?? 1, Math.max(domain[0] ?? 0, inputs[0]));
  const xn = x ** n;
  return c0.map((v, k) => v + xn * (c1[k] - v));
}
function lookupNum(dict, key) { try { const v = dict.lookup(PDFName.of(key)); return v instanceof PDFNumber ? v.asNumber() : undefined; } catch { return undefined; } }
function numArray(dict, key) {
  try {
    const v = dict.lookup(PDFName.of(key));
    if (!(v instanceof PDFArray)) return undefined;
    const out = [];
    for (let k = 0; k < v.size(); k += 1) { const e = v.lookup(k); if (!(e instanceof PDFNumber)) return undefined; out.push(e.asNumber()); }
    return out;
  } catch { return undefined; }
}

function resolveSpace(obj, resources, depth = 0) {
  if (depth > 4) return SPACE_UNRESOLVED;
  if (obj instanceof PDFName) {
    const name = obj.decodeText();
    if (name === 'DeviceGray' || name === 'G' || name === 'CalGray') return SPACE_GRAY;
    if (name === 'DeviceRGB' || name === 'RGB' || name === 'CalRGB') return SPACE_RGB;
    if (name === 'DeviceCMYK' || name === 'CMYK') return SPACE_CMYK;
    if (name === 'Pattern') return SPACE_PATTERN;
    const dict = resources instanceof PDFDict ? lookup(resources, 'ColorSpace', PDFDict) : undefined;
    const named = dict ? dict.lookup(PDFName.of(name)) : undefined;
    return named === undefined ? SPACE_UNRESOLVED : resolveSpace(named, resources, depth + 1);
  }
  if (!(obj instanceof PDFArray) || obj.size() < 1) return SPACE_UNRESOLVED;
  const family = obj.lookup(0);
  const fam = family instanceof PDFName ? family.decodeText() : '';
  if (fam === 'CalGray') return SPACE_GRAY;
  if (fam === 'CalRGB') return SPACE_RGB;
  if (fam === 'Lab') return { kind: 'lab', n: 3, initial: [0, 0, 0] };
  if (fam === 'ICCBased') {
    const stream = obj.lookup(1);
    const n = stream instanceof PDFRawStream ? lookupNum(stream.dict, 'N') : undefined;
    return n === 1 ? SPACE_GRAY : n === 3 ? SPACE_RGB : n === 4 ? SPACE_CMYK : SPACE_UNRESOLVED;
  }
  if (fam === 'Indexed' || fam === 'I') {
    const base = resolveSpace(obj.lookup(1), resources, depth + 1);
    const hival = obj.lookup(2) instanceof PDFNumber ? obj.lookup(2).asNumber() : -1;
    const table = obj.lookup(3);
    let bytes = null;
    try {
      if (table instanceof PDFRawStream) bytes = decodePDFRawStream(table).decode();
      else if (table?.asBytes) bytes = table.asBytes();
      else if (table?.decodeText) bytes = Buffer.from(table.decodeText(), 'latin1');
    } catch { bytes = null; }
    if (!bytes || !['gray', 'rgb', 'cmyk'].includes(base.kind) || hival < 0) return SPACE_UNRESOLVED;
    return { kind: 'indexed', n: 1, initial: [0], base, hival, bytes };
  }
  if (fam === 'Separation') {
    const colorant = obj.lookup(1);
    const cname = colorant instanceof PDFName ? colorant.decodeText() : '';
    if (cname === 'None') return { kind: 'none', n: 1, initial: [1] };
    if (cname === 'All') return { kind: 'all', n: 1, initial: [1] };
    return { kind: 'tint', n: 1, initial: [1], alt: resolveSpace(obj.lookup(2), resources, depth + 1), fn: obj.lookup(3) };
  }
  if (fam === 'DeviceN') {
    const names = obj.lookup(1);
    const n = names instanceof PDFArray ? names.size() : 0;
    const all = names instanceof PDFArray ? Array.from({ length: n }, (_, k) => names.lookup(k)) : [];
    if (n > 0 && all.every(v => v instanceof PDFName && v.decodeText() === 'None')) return { kind: 'none', n, initial: Array(n).fill(1) };
    return { kind: 'tint', n, initial: Array(n).fill(1), alt: resolveSpace(obj.lookup(2), resources, depth + 1), fn: obj.lookup(3) };
  }
  if (fam === 'Pattern') return SPACE_PATTERN;
  return SPACE_UNRESOLVED;
}

/** RGB in 0..1, 'none' for a colour that never paints, or null when it cannot be resolved. */
function toRgb(space, comps) {
  // A component list of the wrong length must not reach the arithmetic below: a missing component is NaN, and NaN passes
  // every "below the threshold" test.
  if (comps.length !== space.n) return null;
  const c = comps.map(clamp01);
  switch (space.kind) {
    case 'gray': return [c[0], c[0], c[0]];
    case 'rgb': return [c[0], c[1], c[2]];
    case 'cmyk': return [(1 - c[0]) * (1 - c[3]), (1 - c[1]) * (1 - c[3]), (1 - c[2]) * (1 - c[3])];
    case 'lab': { const l = clamp01((comps[0] ?? 0) / 100); return [l, l, l]; }
    case 'indexed': {
      const idx = Math.max(0, Math.min(space.hival, Math.round(comps[0] ?? 0)));
      const n = space.base.n;
      const raw = Array.from({ length: n }, (_, k) => space.bytes[idx * n + k]);
      if (raw.some(v => v === undefined)) return null;
      return toRgb(space.base, raw.map(v => v / 255));
    }
    case 'none': return 'none';
    case 'all': return [1 - c[0], 1 - c[0], 1 - c[0]];
    case 'tint': {
      const out = evalFunction(space.fn, comps.map(clamp01));
      if (out && space.alt && ['gray', 'rgb', 'cmyk', 'lab'].includes(space.alt.kind) && out.length >= space.alt.n) return toRgb(space.alt, out);
      return null; // tint transform not evaluated (Type 0, 3 or 4): unresolved, never guessed
    }
    default: return null;
  }
}
const SEPARABLE = { Normal: (b, c) => c, Multiply: (b, c) => b * c, Screen: (b, c) => b + c - b * c, Darken: Math.min, Lighten: Math.max };
/** Colour after painting colour c with alpha a and blend mode over backdrop b; null when the mode is not modelled. */
function composite(b, c, a, blend) {
  const f = SEPARABLE[blend];
  if (!f) return null;
  return b.map((v, k) => (1 - a) * v + a * f(v, c[k]));
}
const channelDiff = (p, q) => Math.max(Math.abs(p[0] - q[0]), Math.abs(p[1] - q[1]), Math.abs(p[2] - q[2]));

// ---- Graphics state -------------------------------------------------------------------------------------------------------------
function initialGraphicsState() {
  return {
    ctm: IDENTITY, clip: [],
    fillSpace: SPACE_GRAY, fillComps: [0], strokeSpace: SPACE_GRAY, strokeComps: [0],
    ca: 1, CA: 1, softMask: false, blend: 'Normal', lineWidth: 1, dashed: false,
    Tc: 0, Tw: 0, Th: 1, TL: 0, Tfs: 0, Ts: 0, Tr: 0,
  };
}
const cloneState = s => ({ ...s });

// ---- Page tracker: glyph records, painted regions, grids ------------------------------------------------------------------------
function createTracker(box, userUnit) {
  const cell = V.gridCellPt;
  const glyphGrid = new Map();
  const paintGrid = new Map();
  let paints = 0;
  let gridCells = 0;
  const countGridCells = n => { gridCells += n; if (gridCells > PDF_TEXT_LIMITS.maxGridCells) failPage('content_too_large'); };
  const cellsOf = bbox => {
    const out = [];
    const gx0 = Math.floor(bbox[0] / cell); const gx1 = Math.floor(bbox[2] / cell);
    const gy0 = Math.floor(bbox[1] / cell); const gy1 = Math.floor(bbox[3] / cell);
    // Clamp to the visible box: glyphs outside it already failed the page.
    const bx0 = Math.floor(box[0] / cell) - 1; const bx1 = Math.floor(box[2] / cell) + 1;
    const by0 = Math.floor(box[1] / cell) - 1; const by1 = Math.floor(box[3] / cell) + 1;
    countGridCells(Math.max(0, Math.min(gx1, bx1) - Math.max(gx0, bx0) + 1) * Math.max(0, Math.min(gy1, by1) - Math.max(gy0, by0) + 1));
    for (let gx = Math.max(gx0, bx0); gx <= Math.min(gx1, bx1); gx += 1) for (let gy = Math.max(gy0, by0); gy <= Math.min(gy1, by1); gy += 1) out.push(`${gx},${gy}`);
    return out;
  };
  return {
    box, userUnit,
    /** A paint lands: it is a background for later glyphs (colour known) and a cover for earlier glyphs. */
    paint(region, clip, { rgb, alpha, blend, softMask }) {
      if (!region.polys.length || !(region.bbox[0] <= region.bbox[2])) return;
      paints += 1;
      if (paints > PDF_TEXT_LIMITS.maxPaintRegions) failPage('content_too_large');
      if (alpha <= 0 || rgb === 'none') return;
      const record = { region, clip, rgb, alpha, blend, softMask };
      for (const key of cellsOf(region.bbox)) {
        if (!paintGrid.has(key)) paintGrid.set(key, []);
        paintGrid.get(key).push(record);
        for (const g of glyphGrid.get(key) ?? []) {
          if (g.lastPaint === record) continue;
          g.lastPaint = record; // a glyph is indexed in up to three cells; apply each paint once
          const throughTextClip = clip.some(r => r.textClip);
          let touched = false;
          for (const p of g.pts) {
            // R3: a paint updates exactly the cover points it contains (inside its region and clip), each with its own colours.
            if (!(inRegion(region, p.x, p.y) && inClip(clip, p.x, p.y))) continue;
            touched = true;
            const known = Array.isArray(rgb) && !softMask && p.fg && p.bg;
            if (throughTextClip) {
              // Painting through a text clip recolours the glyph shapes; the surroundings keep their colour.
              const fg = known ? composite(p.fg, rgb, alpha, blend) : null;
              if (fg) { p.fg = fg; p.contrast = channelDiff(fg, p.bg); } else { p.fg = null; p.bg = null; p.contrast *= (1 - alpha); }
              continue;
            }
            const fg = known ? composite(p.fg, rgb, alpha, blend) : null;
            const bg = known ? composite(p.bg, rgb, alpha, blend) : null;
            if (fg && bg) { p.fg = fg; p.bg = bg; p.contrast = channelDiff(fg, bg); } else { p.fg = null; p.bg = null; p.contrast *= (1 - alpha); }
          }
          // Hidden when none of the glyph's cover points keeps enough contrast (stacked thin covers add up).
          if (touched && g.pts.every(p => !(p.contrast >= V.minContrast - V.contrastEpsilon))) failPage('text_covered');
        }
      }
    },
    /** Backdrop under a point: RGB when every paint under it is resolved, else { unresolved: true }. */
    background(x, y) {
      let bg = [1, 1, 1];
      let unresolved = false;
      const key = `${Math.floor(x / cell)},${Math.floor(y / cell)}`;
      for (const p of paintGrid.get(key) ?? []) {
        if (!inRegion(p.region, x, y) || !inClip(p.clip, x, y)) continue;
        const next = Array.isArray(p.rgb) && !p.softMask ? composite(bg, p.rgb, p.alpha, p.blend) : null;
        if (next) bg = next; else unresolved = true;
      }
      return unresolved ? { unresolved: true } : { rgb: bg };
    },
    addGlyph(g) {
      const keys = new Set(g.pts.map(p => `${Math.floor(p.x / cell)},${Math.floor(p.y / cell)}`));
      countGridCells(keys.size);
      for (const key of keys) {
        if (!glyphGrid.has(key)) glyphGrid.set(key, []);
        glyphGrid.get(key).push(g);
      }
    },
  };
}

/** Paint alpha: a soft mask only lowers alpha, so ca/CA is its upper bound (a cover counts at full strength). */
const coverAlpha = (gs, stroke) => clamp01(stroke ? gs.CA : gs.ca);
const paintRgb = (gs, stroke) => (stroke ? toRgb(gs.strokeSpace, gs.strokeComps) : toRgb(gs.fillSpace, gs.fillComps));
const paintOpts = (gs, stroke, rgb) => ({ rgb, alpha: coverAlpha(gs, stroke), blend: gs.blend, softMask: gs.softMask });

// ---- Paths ----------------------------------------------------------------------------------------------------------------------
function createPath() {
  return { subpaths: [], cur: null, points: 0 };
}
function pathPoint(path, gs, x, y) {
  path.points += 1;
  if (path.points > PDF_TEXT_LIMITS.maxPathPoints) failPage('content_too_large');
  return apply(gs.ctm, x, y);
}
function pathOp(op, nums, path, gs) {
  const user = () => path.cur?.userLast ?? [0, 0];
  const bez = (p0u, p1u, p2u, p3u) => {
    for (let k = 1; k <= V.bezierSegments; k += 1) {
      const t = k / V.bezierSegments; const u = 1 - t;
      const x = u * u * u * p0u[0] + 3 * u * u * t * p1u[0] + 3 * u * t * t * p2u[0] + t * t * t * p3u[0];
      const y = u * u * u * p0u[1] + 3 * u * u * t * p1u[1] + 3 * u * t * t * p2u[1] + t * t * t * p3u[1];
      path.cur.pts.push(...pathPoint(path, gs, x, y));
    }
    path.cur.userLast = p3u;
  };
  switch (op) {
    case 'm': path.cur = { pts: [...pathPoint(path, gs, nums[0], nums[1])], closed: false, userLast: [nums[0], nums[1]], userStart: [nums[0], nums[1]] }; path.subpaths.push(path.cur); break;
    case 'l': if (!path.cur) return; path.cur.pts.push(...pathPoint(path, gs, nums[0], nums[1])); path.cur.userLast = [nums[0], nums[1]]; break;
    case 'c': if (!path.cur) return; bez(user(), [nums[0], nums[1]], [nums[2], nums[3]], [nums[4], nums[5]]); break;
    case 'v': if (!path.cur) return; bez(user(), user(), [nums[0], nums[1]], [nums[2], nums[3]]); break;
    case 'y': if (!path.cur) return; bez(user(), [nums[0], nums[1]], [nums[2], nums[3]], [nums[2], nums[3]]); break;
    case 'h': if (path.cur) { path.cur.closed = true; path.cur.userLast = path.cur.userStart; } break;
    case 're': {
      const [x, y, w, h] = nums;
      const pts = [[x, y], [x + w, y], [x + w, y + h], [x, y + h]].flatMap(([px, py]) => pathPoint(path, gs, px, py));
      path.cur = { pts, closed: true, userLast: [x, y], userStart: [x, y] };
      path.subpaths.push(path.cur);
      break;
    }
    default: break;
  }
}
function fillRegion(path, rule) {
  const polys = path.subpaths.filter(s => s.pts.length >= 6).map(s => s.pts);
  if (!polys.length) return regionOf([], rule);
  return regionOf(polys, rule);
}
function strokeRegion(path, gs) {
  const scale = Math.sqrt(Math.abs(gs.ctm[0] * gs.ctm[3] - gs.ctm[1] * gs.ctm[2]));
  const width = Math.max(gs.lineWidth, 0) * scale;
  const quads = [];
  for (const s of path.subpaths) {
    const p = s.pts;
    const n = p.length / 2;
    const segs = [];
    for (let k = 0; k + 1 < n; k += 1) segs.push([p[2 * k], p[2 * k + 1], p[2 * k + 2], p[2 * k + 3]]);
    if (s.closed && n > 1) segs.push([p[2 * n - 2], p[2 * n - 1], p[0], p[1]]);
    for (const [x0, y0, x1, y1] of segs) {
      const len = Math.hypot(x1 - x0, y1 - y0);
      if (!len) continue;
      const nx = -(y1 - y0) / len * width / 2; const ny = (x1 - x0) / len * width / 2;
      quads.push([x0 + nx, y0 + ny, x1 + nx, y1 + ny, x1 - nx, y1 - ny, x0 - nx, y0 - ny]);
    }
  }
  return regionOf(quads, 'nonzero');
}
function paintPath(op, path, gs, tracker) {
  const fill = ['f', 'F', 'f*', 'B', 'B*', 'b', 'b*'].includes(op);
  const stroke = ['S', 's', 'B', 'B*', 'b', 'b*'].includes(op);
  if (op === 's' || op === 'b' || op === 'b*') for (const s of path.subpaths) s.closed = true;
  const rule = op.endsWith('*') ? 'evenodd' : 'nonzero';
  if (fill) tracker.paint(fillRegion(path, rule), gs.clip, paintOpts(gs, false, paintRgb(gs, false)));
  if (stroke) tracker.paint(strokeRegion(path, gs), gs.clip, paintOpts(gs, true, paintRgb(gs, true)));
}
function clipRegionOf(path, rule) { return fillRegion(path, rule); }
function unitSquareRegion(gs) { const q = quad(gs.ctm, 0, 0, 1, 1); return regionOf([q], 'nonzero'); }
function paintImage(gs, tracker) { tracker.paint(unitSquareRegion(gs), gs.clip, paintOpts(gs, false, null)); }
function paintShading(gs, tracker, known = true) {
  if (!known) return; // an sh name missing from Resources/Shading paints nothing
  // sh paints the whole current clip (or the page box when there is none): an unresolved-colour cover.
  const b = tracker.box;
  const region = regionOf([[b[0], b[1], b[2], b[1], b[2], b[3], b[0], b[3]]], 'nonzero');
  tracker.paint(region, gs.clip, paintOpts(gs, false, null));
}
function boxRegion(m, bbox) { const q = quad(m, bbox[0], bbox[1], bbox[2], bbox[3]); return regionOf([q], 'nonzero'); }

// ---- ExtGState --------------------------------------------------------------------------------------------------------------------
function applyExtGState(dict, gs) {
  if (!(dict instanceof PDFDict)) failPage('extgstate_missing');
  const ca = lookupNum(dict, 'ca'); if (ca !== undefined) gs.ca = ca;
  const CA = lookupNum(dict, 'CA'); if (CA !== undefined) gs.CA = CA;
  const lw = lookupNum(dict, 'LW'); if (lw !== undefined) gs.lineWidth = lw;
  if (dict.has(PDFName.of('D'))) { const d = dict.lookup(PDFName.of('D')); const arr = d instanceof PDFArray ? d.lookup(0) : undefined; gs.dashed = arr instanceof PDFArray && Array.from({ length: arr.size() }, (_, k) => arr.lookup(k)).some(v => v instanceof PDFNumber && v.asNumber() > 0); }
  if (dict.has(PDFName.of('Font'))) failPage('extgstate_font');
  for (const key of ['TR', 'TR2']) {
    if (!dict.has(PDFName.of(key))) continue;
    const v = dict.lookup(PDFName.of(key));
    if (!(v instanceof PDFName && ['Identity', 'Default'].includes(v.decodeText()))) failPage('extgstate_transfer');
  }
  if (dict.has(PDFName.of('SMask'))) { const v = dict.lookup(PDFName.of('SMask')); gs.softMask = !(v instanceof PDFName && v.decodeText() === 'None'); }
  if (dict.has(PDFName.of('BM'))) {
    let v = dict.lookup(PDFName.of('BM'));
    if (v instanceof PDFArray) v = v.lookup(0);
    const bm = v instanceof PDFName ? v.decodeText() : 'Unknown';
    gs.blend = bm === 'Compatible' ? 'Normal' : bm;
  }
}

// ---- Colour operators -------------------------------------------------------------------------------------------------------------
function colourOp(op, operands, gs, resources) {
  const nums = operands.filter(o => o.t === 'num').map(o => o.v);
  const stroke = ['G', 'RG', 'K', 'CS', 'SC', 'SCN'].includes(op);
  const set = (space, comps) => { if (stroke) { gs.strokeSpace = space; gs.strokeComps = comps; } else { gs.fillSpace = space; gs.fillComps = comps; } };
  switch (op) {
    case 'g': case 'G': set(SPACE_GRAY, nums.slice(0, 1)); break;
    case 'rg': case 'RG': set(SPACE_RGB, nums.slice(0, 3)); break;
    case 'k': case 'K': set(SPACE_CMYK, nums.slice(0, 4)); break;
    case 'cs': case 'CS': {
      const name = operands.find(o => o.t === 'name')?.v;
      const space = name ? resolveSpace(PDFName.of(name), resources) : SPACE_UNRESOLVED;
      set(space, [...space.initial]);
      break;
    }
    case 'sc': case 'scn': case 'SC': case 'SCN': {
      const space = stroke ? gs.strokeSpace : gs.fillSpace;
      if (space.kind === 'pattern' || operands.some(o => o.t === 'name')) { set(SPACE_PATTERN, []); break; }
      set(space, nums);
      break;
    }
    default: break;
  }
}

// ---- Glyph checks -----------------------------------------------------------------------------------------------------------------
/** Cover points: three heights by three positions (25%, 50%, 75%) across the advance; each keeps its own colours and contrast. */
const COVER_ADVANCE_FRACTIONS = [0.25, 0.5, 0.75];
const coverPoints = (trm, w0, best, fg, bg) => V.coverSampleEm.flatMap(ey => COVER_ADVANCE_FRACTIONS.map(fr => {
  const [x, y] = apply(trm, (w0 / 1000) * fr, ey);
  return { x, y, contrast: best, fg, bg };
}));
/** Called once per shown glyph; returns false when the glyph is not drawn on the visible page (dropped from the text). */
function checkGlyph({ trm, w0, isWhitespace, gs, tracker, textClipCells }) {
  const sx = Math.hypot(trm[0], trm[1]) * tracker.userUnit;
  const det = Math.abs(trm[0] * trm[3] - trm[1] * trm[2]) * tracker.userUnit * tracker.userUnit;
  const height = sx > 0 ? det / sx : 0;
  if (gs.Tr >= 4 && textClipCells) textClipCells.push(quad(trm.slice(), 0, -0.25, Math.max(w0 / 1000, 0.5), 1));
  const [x, y] = apply(trm, (w0 / 1000) / 2, V.glyphCentreEm);
  const b = tracker.box; const t = V.boxTolerancePt;
  // R13: a 3 x 3 grid (15%, 50%, 85% of the advance by three heights). A point counts when it is inside the visible box and every
  // clip; the glyph is drawn when one width column has at least two of its three heights counting. A clip band thinner than a
  // glyph therefore drops it, while a clip that only trims an edge keeps it.
  const shownAt = ([px, py]) => px >= b[0] - t && px <= b[2] + t && py >= b[1] - t && py <= b[3] + t && inClip(gs.clip, px, py);
  const drawn = V.visibleAdvanceFractions.some(fr => V.coverSampleEm.filter(ey => shownAt(apply(trm, (w0 / 1000) * fr, ey))).length >= 2);
  if (!drawn) return false;
  if (isWhitespace) return true;
  if (!(height >= V.minGlyphHeightPt) || !(sx >= V.minGlyphWidthPt)) failPage('text_too_small');
  if (gs.softMask) failPage('text_colour_unresolved');
  const mode = gs.Tr % 4;
  const back = tracker.background(x, y);
  const shown = stroke => {
    const rgb = stroke ? toRgb(gs.strokeSpace, gs.strokeComps) : toRgb(gs.fillSpace, gs.fillComps);
    if (rgb === 'none') return null;
    if (stroke && gs.dashed) return null; // a dashed glyph outline is not a readable glyph
    if (!rgb) failPage('text_colour_unresolved');
    return rgb;
  };
  const alphaOf = stroke => clamp01(stroke ? gs.CA : gs.ca);
  const sides = mode === 0 ? [false] : mode === 1 ? [true] : [false, true];
  if (back.unresolved) {
    const best = Math.max(0, ...sides.map(st => { const rgb = shown(st); return rgb ? alphaOf(st) * channelDiff(rgb, [1, 1, 1]) : 0; }));
    if (!(best >= V.unresolvedBackdropMinDiff - V.contrastEpsilon)) failPage('text_background_unresolved');
    tracker.addGlyph({ pts: coverPoints(trm, w0, best, null, null) });
    return true;
  }
  let best = 0; let bestFg = null;
  for (const st of sides) {
    const rgb = shown(st);
    if (!rgb) continue;
    const fg = composite(back.rgb, rgb, alphaOf(st), gs.blend);
    if (!fg) failPage('text_colour_unresolved');
    const c = channelDiff(fg, back.rgb);
    if (c >= best) { best = c; bestFg = fg; }
  }
  if (!(best >= V.minContrast - V.contrastEpsilon)) failPage('text_low_contrast');
  tracker.addGlyph({ pts: coverPoints(trm, w0, best, bestFg, back.rgb) });
  return true;
}

// ---- Fonts -----------------------------------------------------------------------------------------------------------------

const GLYPH_NAMES = (() => {
  const map = new Map([
    ['space', ' '], ['exclam', '!'], ['quotedbl', '"'], ['numbersign', '#'], ['dollar', '$'], ['percent', '%'], ['ampersand', '&'],
    ['quotesingle', "'"], ['quoteright', '’'], ['quoteleft', '‘'], ['parenleft', '('], ['parenright', ')'], ['asterisk', '*'],
    ['plus', '+'], ['comma', ','], ['hyphen', '-'], ['minus', '−'], ['period', '.'], ['slash', '/'], ['colon', ':'], ['semicolon', ';'],
    ['less', '<'], ['equal', '='], ['greater', '>'], ['question', '?'], ['at', '@'], ['bracketleft', '['], ['backslash', '\\'],
    ['bracketright', ']'], ['asciicircum', '^'], ['underscore', '_'], ['grave', '`'], ['braceleft', '{'], ['bar', '|'], ['braceright', '}'],
    ['asciitilde', '~'], ['bullet', '•'], ['endash', '–'], ['emdash', '—'], ['quotedblleft', '“'], ['quotedblright', '”'],
    ['rupee', '₹'], ['fi', 'fi'], ['fl', 'fl'], ['degree', '°'], ['section', '§'], ['paragraph', '¶'], ['ellipsis', '…'],
  ]);
  ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine'].forEach((name, d) => map.set(name, String(d)));
  for (let k = 0; k < 26; k += 1) { map.set(String.fromCharCode(97 + k), String.fromCharCode(97 + k)); map.set(String.fromCharCode(65 + k), String.fromCharCode(65 + k)); }
  return map;
})();

function glyphToUnicode(name) {
  if (GLYPH_NAMES.has(name)) return GLYPH_NAMES.get(name);
  const uni = /^uni([0-9A-F]{4})$/.exec(name);
  if (uni) return String.fromCharCode(parseInt(uni[1], 16));
  return null;
}

const WIN_ANSI = new TextDecoder('windows-1252');
const MAC_ROMAN = new TextDecoder('macintosh');
const NON_SYMBOLIC_STANDARD = new Set(['Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique', 'Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic', 'Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique']);

function hexToBytes(hex) { return Uint8Array.from(hex.match(/../g) ?? [], h => parseInt(h, 16)); }

/** ToUnicode CMap: codespace lengths plus bfchar/bfrange entries. Returns null on anything it does not understand. */
function parseToUnicode(bytes) {
  const text = Buffer.from(bytes).toString('latin1');
  const lengths = new Set();
  const map = new Map();
  const utf16 = hex => { const b = hexToBytes(hex); let s = ''; for (let k = 0; k + 1 < b.length; k += 2) s += String.fromCharCode((b[k] << 8) | b[k + 1]); return s; };
  for (const block of text.matchAll(/begincodespacerange([\s\S]*?)endcodespacerange/g)) {
    for (const m of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) lengths.add(m[1].length / 2);
  }
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]*)>/g)) map.set(m[1].toLowerCase(), utf16(m[2]));
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*(<([0-9A-Fa-f]+)>|\[([^\]]*)\])/g)) {
      const width = m[1].length;
      const lo = parseInt(m[1], 16); const hi = parseInt(m[2], 16);
      if (!(hi >= lo) || hi - lo > 65_535) return null;
      const list = m[5] !== undefined ? [...m[5].matchAll(/<([0-9A-Fa-f]*)>/g)].map(x => x[1]) : null;
      for (let code = lo; code <= hi; code += 1) {
        const key = code.toString(16).padStart(width, '0');
        if (list) { if (list[code - lo] === undefined) return null; map.set(key, utf16(list[code - lo])); continue; }
        const base = hexToBytes(m[4]);
        const last = (base[base.length - 2] << 8 | base[base.length - 1]) + (code - lo);
        const head = utf16(m[4]).slice(0, -1);
        map.set(key, head + String.fromCharCode(last & 0xffff));
      }
    }
  }
  // A code mapped to nothing would silently delete a glyph; it reads as unmapped instead.
  for (const [key, value] of map) if (!value) map.delete(key);
  if (!map.size) return null;
  if (!lengths.size) for (const key of map.keys()) lengths.add(key.length / 2);
  return { lengths: [...lengths].sort((a, b) => b - a), map };
}

function lookup(dict, key, type) { try { return dict.lookupMaybe(PDFName.of(key), type); } catch { return undefined; } }

function streamBytes(stream, budget, limits) {
  if (!(stream instanceof PDFRawStream)) failPage('stream_unsupported');
  let out;
  try { out = decodePDFRawStream(stream).decode(); } catch { failPage('stream_filter_unsupported'); }
  if (out.length > limits.maxStreamBytes) failPage('content_too_large');
  budget.total += out.length;
  if (budget.total > limits.maxTotalStreamBytes) failPage('content_too_large');
  return out;
}

const STANDARD_14 = new Set([...NON_SYMBOLIC_STANDARD, 'Symbol', 'ZapfDingbats']);
const standardWidthCache = new Map();
/** Glyph advances in glyph units (1/1000 em). Type3 fails; vertical writing fails. */
const MAX_TYPE0_WIDTH_ENTRIES = 65_536;
function fontMetrics(fontDict, subtype) {
  if (subtype === 'Type3') failPage('font_type_three');
  if (subtype === 'Type0') {
    const enc = fontDict.lookup(PDFName.of('Encoding'));
    const encName = enc instanceof PDFName ? enc.decodeText() : null;
    if (encName && /-V$/.test(encName)) failPage('vertical_writing_unsupported');
    if (enc instanceof PDFRawStream && lookupNum(enc.dict, 'WMode') === 1) failPage('vertical_writing_unsupported');
    const descendants = fontDict.lookup(PDFName.of('DescendantFonts'));
    const cid = descendants instanceof PDFArray ? descendants.lookup(0) : undefined;
    const dw = cid instanceof PDFDict ? (lookupNum(cid, 'DW') ?? 1000) : 1000;
    const widths = new Map();
    const w = cid instanceof PDFDict ? cid.lookup(PDFName.of('W')) : undefined;
    if (w instanceof PDFArray) {
      // Every width entry counts, repeats and range members included: a /W of many overlapping ranges must not cost
      // billions of steps while the map itself stays small.
      let widthEntries = 0;
      const countWidthEntry = () => { widthEntries += 1; if (widthEntries > MAX_TYPE0_WIDTH_ENTRIES) failPage('content_too_large'); };
      for (let k = 0; k < w.size();) {
        const first = w.lookup(k); const next = w.lookup(k + 1);
        if (!(first instanceof PDFNumber)) break;
        if (next instanceof PDFArray) { for (let j = 0; j < next.size(); j += 1) { countWidthEntry(); const v = next.lookup(j); if (v instanceof PDFNumber) widths.set(first.asNumber() + j, v.asNumber()); } k += 2; continue; }
        const third = w.lookup(k + 2);
        if (!(next instanceof PDFNumber) || !(third instanceof PDFNumber)) break;
        for (let c = first.asNumber(); c <= next.asNumber(); c += 1) { countWidthEntry(); widths.set(c, third.asNumber()); }
        k += 3;
      }
    }
    const identity = encName === 'Identity-H';
    return { widthOf: code => (identity && code.length === 2 ? (widths.get(code[0] * 256 + code[1]) ?? dw) : dw) };
  }
  const widthsArr = fontDict.lookup(PDFName.of('Widths'));
  if (widthsArr instanceof PDFArray) {
    const firstChar = lookupNum(fontDict, 'FirstChar') ?? 0;
    const descriptor = fontDict.lookup(PDFName.of('FontDescriptor'));
    const missing = descriptor instanceof PDFDict ? (lookupNum(descriptor, 'MissingWidth') ?? 0) : 0;
    const list = Array.from({ length: Math.min(widthsArr.size(), 256) }, (_, k) => { const v = widthsArr.lookup(k); return v instanceof PDFNumber ? v.asNumber() : missing; });
    return { widthOf: code => list[code[0] - firstChar] ?? missing };
  }
  const plain = (lookup(fontDict, 'BaseFont', PDFName)?.decodeText() ?? '').replace(/^[A-Z]{6}\+/, '');
  if (STANDARD_14.has(plain)) {
    if (!standardWidthCache.has(plain)) standardWidthCache.set(plain, { embedder: StandardFontEmbedder.for(plain), cache: new Map() });
    const entry = standardWidthCache.get(plain);
    return { widthOf: (code, text) => {
      if (!entry.cache.has(text)) { let w; try { w = entry.embedder.widthOfTextAtSize(text, 1000); } catch { w = PDF_TEXT_VISIBILITY.unknownWidth; } entry.cache.set(text, Number.isFinite(w) ? w : PDF_TEXT_VISIBILITY.unknownWidth); }
      return entry.cache.get(text);
    } };
  }
  return { widthOf: () => PDF_TEXT_VISIBILITY.unknownWidth };
}

function buildFont(fontDict, budget, limits) {
  const subtype = lookup(fontDict, 'Subtype', PDFName)?.decodeText();
  const toUnicode = fontDict.lookup(PDFName.of('ToUnicode'));
  if (toUnicode instanceof PDFRawStream) {
    const cmap = parseToUnicode(streamBytes(toUnicode, budget, limits));
    if (!cmap) failPage('font_tounicode_unreadable');
    // A simple (non-Type0) font addresses glyphs with single-byte codes (ISO 32000 9.6). Producers such as the one behind the
    // Star Health wordings still write the shared two-byte codespace <0000> <FFFF> into its ToUnicode map while listing
    // one-byte keys (<20> <0020>), so a codespace-driven lookup never matches (issue #253). Read such a font one byte at a
    // time when it lists at least one one-byte key (a stray two-byte key then stays unreachable and reads as unmapped); the
    // page then also has to pass the word-quality check below.
    const simpleFontWithWideCodespace = subtype !== 'Type0' && !cmap.lengths.includes(1) && [...cmap.map.keys()].some(key => key.length === 2);
    const lengths = simpleFontWithWideCodespace ? [1] : cmap.lengths;
    if (simpleFontWithWideCodespace) budget.repairedCodespace = true;
    const metrics = fontMetrics(fontDict, subtype);
    return bytes => {
      const glyphs = [];
      for (let k = 0; k < bytes.length;) {
        let hit = false;
        for (const len of lengths) {
          if (k + len > bytes.length) continue;
          const codeBytes = bytes.subarray(k, k + len);
          const key = Buffer.from(codeBytes).toString('hex');
          if (cmap.map.has(key)) { const text = cmap.map.get(key); glyphs.push({ text, w0: metrics.widthOf(codeBytes, text), space: len === 1 && codeBytes[0] === 0x20 }); k += len; hit = true; break; }
        }
        if (!hit) failPage('glyph_unmapped');
      }
      return glyphs;
    };
  }
  if (subtype === 'Type0' || subtype === 'Type3') failPage('font_without_unicode_map');
  const baseFont = lookup(fontDict, 'BaseFont', PDFName)?.decodeText() ?? '';
  const encoding = fontDict.lookup(PDFName.of('Encoding'));
  let base = null;
  let differences = new Map();
  const nameOf = value => (value instanceof PDFName ? value.decodeText() : null);
  if (encoding instanceof PDFName) base = nameOf(encoding);
  else if (encoding instanceof PDFDict) {
    base = nameOf(encoding.lookup(PDFName.of('BaseEncoding')));
    const diff = encoding.lookup(PDFName.of('Differences'));
    if (diff instanceof PDFArray) {
      let code = 0;
      for (let k = 0; k < diff.size(); k += 1) {
        const item = diff.lookup(k);
        if (item instanceof PDFNumber) code = item.asNumber();
        else if (item instanceof PDFName) { differences.set(code, item.decodeText()); code += 1; }
      }
    }
  } else if (encoding !== undefined) failPage('font_encoding_unsupported');
  if (!base) {
    // No declared base encoding: only a non-symbolic standard font has a known built-in encoding (StandardEncoding).
    const plain = baseFont.replace(/^[A-Z]{6}\+/, '');
    if (!NON_SYMBOLIC_STANDARD.has(plain)) failPage('font_encoding_unknown');
    base = 'StandardEncoding';
  }
  if (!['WinAnsiEncoding', 'MacRomanEncoding', 'StandardEncoding'].includes(base)) failPage('font_encoding_unsupported');
  const metrics = fontMetrics(fontDict, subtype);
  const decodeByte = b => {
    let s = '';
    {
      if (differences.has(b)) {
        const u = glyphToUnicode(differences.get(b));
        if (u === null) failPage('glyph_unmapped');
        s += u; return s;
      }
      if (b >= 0x20 && b <= 0x7e) {
        if (base === 'StandardEncoding' && b === 0x27) s += '’';
        else if (base === 'StandardEncoding' && b === 0x60) s += '‘';
        else s += String.fromCharCode(b);
        return s;
      }
      // 0x81, 0x8D, 0x8F, 0x90 and 0x9D are undefined in WinAnsiEncoding (TextDecoder maps them to C1 controls).
      if (b >= 0x80 && base === 'WinAnsiEncoding') {
        const u = WIN_ANSI.decode(Uint8Array.of(b));
        if (u === '\ufffd' || (u.charCodeAt(0) >= 0x80 && u.charCodeAt(0) < 0xa0)) failPage('glyph_unmapped');
        s += u; return s;
      }
      if (b >= 0x80 && base === 'MacRomanEncoding') { s += MAC_ROMAN.decode(Uint8Array.of(b)); return s; }
      failPage('glyph_unmapped');
    }
    return s;
  };
  return bytes => Array.from(bytes, b => { const text = decodeByte(b); return { text, w0: metrics.widthOf(Uint8Array.of(b), text), space: b === 0x20 }; });
}

// Word-quality gate for pages decoded through a repaired font map: no replacement, private-use or control characters, and
// most non-space characters are letters, digits or ordinary punctuation. A wrongly keyed map yields symbol noise and fails.
function looksLikeReadableText(text) {
  const visible = text.replace(/\s/g, '');
  if (!visible) return true; // emptiness is reported as no_text by the caller
  if (/[\ufffd\ue000-\uf8ff\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(visible)) return false;
  const ordinary = visible.match(/[\p{L}\p{N}\p{P}\p{Sc}+=<>%]/gu)?.length ?? 0;
  if (ordinary / visible.length < 0.9) return false;
  const words = text.match(/\p{L}{2,}/gu) ?? [];
  return visible.length < 40 || words.length >= visible.length / 20;
}

// ---- Page walk -------------------------------------------------------------------------------------------------------------
// Every other subtype paints its Normal appearance: an opaque appearance on a Link or markup annotation covers text as well.
const ANNOT_SKIP = new Set(['Popup']);

// Operand shapes (n = finite number within 1e9, s = string, a = array, N = name). A viewer may read the last operands of an
// operator given too many, or skip one given too few; this extractor must not read a different page from the one a viewer
// paints, so any mismatch fails the page. Operators not listed keep their existing handling.
const NO_OPERANDS = ['q', 'Q', 'BT', 'ET', 'T*', 'h', 'n', 'W', 'W*', 'f', 'F', 'f*', 'B', 'B*', 'b', 'b*', 'S', 's'];
const OPERAND_SHAPES = Object.freeze({
  cm: 'nnnnnn', Tm: 'nnnnnn', Td: 'nn', TD: 'nn',
  Tz: 'n', Tc: 'n', Tw: 'n', TL: 'n', Ts: 'n', Tr: 'n', w: 'n', g: 'n', G: 'n',
  rg: 'nnn', RG: 'nnn', k: 'nnnn', K: 'nnnn', Tf: 'Nn', Tj: 's', "'": 's', '"': 'nns', TJ: 'a',
  gs: 'N', Do: 'N', sh: 'N', cs: 'N', CS: 'N', re: 'nnnn', m: 'nn', l: 'nn', c: 'nnnnnn', v: 'nnnn', y: 'nnnn', d: 'an',
  ...Object.fromEntries(NO_OPERANDS.map(op => [op, ''])),
});
const MAX_OPERAND_MAGNITUDE = 1e9;
const isOperandNumber = operand => operand?.t === 'num' && Number.isFinite(operand.v) && Math.abs(operand.v) <= MAX_OPERAND_MAGNITUDE;
const OPERAND_TYPE_CHECKS = Object.freeze({
  n: isOperandNumber,
  s: operand => operand?.t === 'str',
  N: operand => operand?.t === 'name',
  a: operand => operand?.t === 'arr',
});
function operandsMatchShape(op, operands) {
  if (op === 'sc' || op === 'SC') return operands.length >= 1 && operands.length <= 4 && operands.every(isOperandNumber);
  if (op === 'scn' || op === 'SCN') {
    const last = operands.at(-1);
    const numbers = last?.t === 'name' ? operands.slice(0, -1) : operands;
    return numbers.length <= 32 && numbers.every(isOperandNumber);
  }
  const shape = OPERAND_SHAPES[op];
  if (shape === undefined) return true;
  if (operands.length !== shape.length) return false;
  if (!operands.every((operand, k) => OPERAND_TYPE_CHECKS[shape[k]](operand))) return false;
  // A TJ array holds only strings and finite numbers.
  if (op === 'TJ') return operands[0].v.every(item => item.t === 'str' || isOperandNumber(item));
  return true;
}

function pageText(contentBytes, resources, budget, limits, depth = 0, vis, annotationMode = false) {
  const lines = [];
  let line = '';
  const fonts = new Map();
  const fontDicts = resources instanceof PDFDict ? lookup(resources, 'Font', PDFDict) : undefined;
  const xobjects = resources instanceof PDFDict ? lookup(resources, 'XObject', PDFDict) : undefined;
  const extGStates = resources instanceof PDFDict ? lookup(resources, 'ExtGState', PDFDict) : undefined;
  let current = null;
  const states = [];
  let gs = vis.gs;
  let tm = IDENTITY; let tlm = IDENTITY;
  let path = createPath();
  let pendingClip = null;
  let textClip = null; // glyph cells collected in a BT..ET that used a clipping mode
  let chars = 0;
  const breakLine = () => { if (line.trim()) lines.push(line.replace(/\s+/g, ' ').trim()); line = ''; };
  const show = bytes => {
    if (annotationMode) return; // annotation appearance text is not page text; only its paint matters
    if (!current) failPage('text_without_font');
    if (gs.Tr === 3 || gs.Tr === 7) failPage('invisible_text');
    const glyphs = current(bytes);
    let text = '';
    // Tm x CTM once per show; each glyph only moves along the text-space x axis (horizontal writing).
    const base = mul([gs.Tfs * gs.Th, 0, 0, gs.Tfs, 0, gs.Ts], mul(tm, gs.ctm));
    const tmc = mul(tm, gs.ctm);
    let advance = 0;
    const trm = base.slice();
    for (const g of glyphs) {
      // Every decoded glyph counts, kept or dropped: a run of off-page glyphs must not buy unlimited work per page.
      chars += g.text.length;
      if (chars > limits.maxPageChars) failPage('page_text_too_large');
      trm[4] = base[4] + advance * tmc[0]; trm[5] = base[5] + advance * tmc[1];
      if (checkGlyph({ trm, w0: g.w0, isWhitespace: !/\S/.test(g.text), gs, tracker: vis.tracker, textClipCells: textClip })) text += g.text;
      advance += ((g.w0 / 1000) * gs.Tfs + gs.Tc + (g.space ? gs.Tw : 0)) * gs.Th;
    }
    tm = mul([1, 0, 0, 1, advance, 0], tm);
    line += text;
  };
  const nums = operands => operands.filter(o => o.t === 'num').map(o => o.v);
  const moveText = (tx, ty) => { tlm = mul([1, 0, 0, 1, tx, ty], tlm); tm = tlm; };
  for (const { op, operands } of operations(contentBytes, limits)) {
    if (!operandsMatchShape(op, operands)) failPage('content_malformed');
    switch (op) {
      case 'q': states.push({ current, gs: cloneState(gs) }); break;
      case 'Q': if (states.length) { const saved = states.pop(); current = saved.current; gs = saved.gs; } break;
      case 'cm': { const m = nums(operands); if (m.length === 6) gs.ctm = mul(m, gs.ctm); break; }
      case 'w': { const [v] = nums(operands); if (Number.isFinite(v)) gs.lineWidth = v; break; }
      case 'gs': {
        const name = operands.find(o => o.t === 'name')?.v;
        applyExtGState(name ? extGStates?.lookup(PDFName.of(name)) : undefined, gs);
        break;
      }
      case 'g': case 'G': case 'rg': case 'RG': case 'k': case 'K': case 'cs': case 'CS': case 'sc': case 'scn': case 'SC': case 'SCN':
        colourOp(op, operands, gs, resources); break;
      case 'm': case 'l': case 'c': case 'v': case 'y': case 'h': case 're': pathOp(op, nums(operands), path, gs); break;
      case 'W': pendingClip = 'nonzero'; break;
      case 'W*': pendingClip = 'evenodd'; break;
      case 'f': case 'F': case 'f*': case 'S': case 's': case 'B': case 'B*': case 'b': case 'b*': case 'n':
        if (op !== 'n') paintPath(op, path, gs, vis.tracker);
        if (pendingClip) gs.clip = [...gs.clip, clipRegionOf(path, pendingClip)];
        pendingClip = null; path = createPath();
        break;
      case 'sh': { const name = operands.find(o => o.t === 'name')?.v; const shadings = resources instanceof PDFDict ? lookup(resources, 'Shading', PDFDict) : undefined; paintShading(gs, vis.tracker, Boolean(name && shadings?.has(PDFName.of(name)))); break; }
      case 'd': { const arr = operands.find(o => o.t === 'arr'); gs.dashed = Boolean(arr && arr.v.some(o => o.t === 'num' && o.v > 0)); break; }
      case 'BI': paintImage(gs, vis.tracker); break;
      case 'Tr': { const mode = operands[0]?.v; if (!Number.isInteger(mode) || mode < 0 || mode > 7) failPage('content_malformed'); gs.Tr = mode; break; }
      case 'Tc': { const [v] = nums(operands); if (Number.isFinite(v)) gs.Tc = v; break; }
      case 'Tw': { const [v] = nums(operands); if (Number.isFinite(v)) gs.Tw = v; break; }
      case 'Tz': { const [v] = nums(operands); if (Number.isFinite(v)) gs.Th = v / 100; break; }
      case 'TL': { const [v] = nums(operands); if (Number.isFinite(v)) gs.TL = v; break; }
      case 'Ts': { const [v] = nums(operands); if (Number.isFinite(v)) gs.Ts = v; break; }
      case 'BDC': case 'BMC': if (operands[0]?.t === 'name' && operands[0].v === 'OC') failPage('optional_content'); break;
      case 'BT': breakLine(); tm = IDENTITY; tlm = IDENTITY; textClip = []; break;
      case 'ET': {
        breakLine();
        if (textClip && textClip.usedClipMode) gs.clip = [...gs.clip, { ...regionOf(textClip, 'nonzero'), textClip: true }];
        textClip = null;
        break;
      }
      case 'Tf': {
        const name = operands.find(o => o.t === 'name')?.v;
        if (!name) failPage('content_malformed');
        const size = nums(operands).at(-1);
        if (Number.isFinite(size)) gs.Tfs = size;
        if (annotationMode) break;
        if (!fonts.has(name)) {
          const dict = fontDicts?.lookupMaybe(PDFName.of(name), PDFDict);
          if (!dict) failPage('font_missing');
          fonts.set(name, buildFont(dict, budget, limits));
        }
        current = fonts.get(name);
        break;
      }
      case 'Td': case 'TD': {
        const [tx = 0, ty = 0] = nums(operands);
        if (op === 'TD') gs.TL = -ty;
        moveText(tx, ty);
        if ((operands[1]?.v ?? 0) !== 0) breakLine(); else line += ' ';
        break;
      }
      case 'Tm': { const m = nums(operands); if (m.length === 6) { tm = m; tlm = m; } breakLine(); break; }
      case 'T*': moveText(0, -gs.TL); breakLine(); break;
      case 'Tj': if (operands[0]?.t === 'str') show(operands[0].bytes); break;
      case "'": case '"': {
        if (op === '"') { const [aw, ac] = nums(operands); if (Number.isFinite(aw)) gs.Tw = aw; if (Number.isFinite(ac)) gs.Tc = ac; }
        moveText(0, -gs.TL);
        breakLine(); { const str = operands.findLast(o => o.t === 'str'); if (str) show(str.bytes); }
        break;
      }
      case 'TJ': {
        for (const item of operands[0]?.v ?? []) {
          if (item.t === 'str') show(item.bytes);
          else if (item.t === 'num') {
            tm = mul([1, 0, 0, 1, -(item.v / 1000) * gs.Tfs * gs.Th, 0], tm);
            if (item.v < -250 && !line.endsWith(' ')) line += ' ';
          }
        }
        break;
      }
      case 'Do': {
        const name = operands.find(o => o.t === 'name')?.v;
        const form = name ? xobjects?.lookup(PDFName.of(name)) : undefined;
        if (!(form instanceof PDFRawStream)) break;
        if (form.dict.has(PDFName.of('OC'))) failPage('optional_content');
        const subtype = lookup(form.dict, 'Subtype', PDFName)?.decodeText();
        if (subtype === 'Image') { paintImage(gs, vis.tracker); break; }
        if (subtype !== 'Form') break;
        if (depth >= limits.maxFormDepth) failPage('form_nesting_too_deep');
        breakLine();
        const inner = runForm(form, gs, resources, budget, limits, depth + 1, vis, annotationMode);
        if (inner) lines.push(inner);
        break;
      }
      default:
        // Text-clip bookkeeping: a show in a clipping mode marks the BT block.
        break;
    }
    if (textClip && gs.Tr >= 4 && (op === 'Tj' || op === 'TJ' || op === "'" || op === '"')) textClip.usedClipMode = true;
  }
  breakLine();
  return lines.join('\n');
}

/** A Form XObject runs on a copy of the caller's graphics state: CTM = Matrix x CTM, clip += BBox. */
function runForm(form, callerGs, resources, budget, limits, depth, vis, annotationMode, extraMatrix = null) {
  const gs = cloneState(callerGs);
  const matrix = numArray(form.dict, 'Matrix');
  let m = matrix && matrix.length === 6 ? matrix : IDENTITY;
  if (extraMatrix) m = mul(m, extraMatrix);
  gs.ctm = mul(m, gs.ctm);
  const bbox = numArray(form.dict, 'BBox');
  // A Form XObject without a usable BBox has no defined extent: a viewer may draw it anywhere, so the page fails.
  if (!bbox || bbox.length !== 4 || !bbox.every(Number.isFinite)) failPage('content_malformed');
  gs.clip = [...gs.clip, boxRegion(gs.ctm, [Math.min(bbox[0], bbox[2]), Math.min(bbox[1], bbox[3]), Math.max(bbox[0], bbox[2]), Math.max(bbox[1], bbox[3])])];
  return pageText(streamBytes(form, budget, limits), lookup(form.dict, 'Resources', PDFDict) ?? resources, budget, limits, depth, { gs, tracker: vis.tracker }, annotationMode);
}

function normalBox(arr) {
  if (!arr || arr.length !== 4 || !arr.every(Number.isFinite)) return null;
  const b = [Math.min(arr[0], arr[2]), Math.min(arr[1], arr[3]), Math.max(arr[0], arr[2]), Math.max(arr[1], arr[3])];
  return b[2] > b[0] && b[3] > b[1] ? b : null;
}
function boxArray(value) {
  if (!(value instanceof PDFArray)) return null;
  return normalBox(Array.from({ length: value.size() }, (_, k) => { const v = value.lookup(k); return v instanceof PDFNumber ? v.asNumber() : NaN; }));
}
const MAX_PAGE_BOX_UNITS = 14_400;
function visibleBox(page) {
  let media; let crop;
  try { media = boxArray(page.node.MediaBox()); } catch { media = null; }
  if (!media) failPage('page_box_invalid');
  try { const c = page.node.CropBox(); crop = c === undefined ? media : boxArray(c); } catch { crop = null; }
  if (!crop) failPage('page_box_invalid');
  const box = [Math.max(media[0], crop[0]), Math.max(media[1], crop[1]), Math.min(media[2], crop[2]), Math.min(media[3], crop[3])];
  if (!(box[2] > box[0] && box[3] > box[1])) failPage('page_box_invalid');
  // 14,400 units is the largest page size PDF viewers support; anything larger only inflates the work per page.
  if (box[2] - box[0] > MAX_PAGE_BOX_UNITS || box[3] - box[1] > MAX_PAGE_BOX_UNITS) failPage('page_box_invalid');
  return box;
}

/** Annotation appearances are drawn over the page: their paint covers page text (ISO 32000 12.5.5, algorithm 8.1). */
function paintAnnotations(page, doc, budget, limits, tracker) {
  const annots = page.node.Annots();
  if (!(annots instanceof PDFArray)) return;
  for (let k = 0; k < annots.size(); k += 1) {
    const annot = annots.lookup(k);
    if (!(annot instanceof PDFDict)) continue;
    const subtype = lookup(annot, 'Subtype', PDFName)?.decodeText() ?? '';
    if (ANNOT_SKIP.has(subtype)) continue;
    const flags = lookupNum(annot, 'F') ?? 0;
    if (flags & 2 || flags & 32) continue; // Hidden, NoView
    const ap = annot.lookup(PDFName.of('AP'));
    let normal = ap instanceof PDFDict ? ap.lookup(PDFName.of('N')) : undefined;
    if (normal instanceof PDFDict && !(normal instanceof PDFRawStream)) {
      const as = lookup(annot, 'AS', PDFName);
      normal = as ? normal.lookup(PDFName.of(as.decodeText())) : undefined;
    }
    if (!(normal instanceof PDFRawStream)) continue;
    const rect = normalBox(numArray(annot, 'Rect'));
    const bbox = normalBox(numArray(normal.dict, 'BBox'));
    if (!rect || !bbox) continue;
    const matrix = numArray(normal.dict, 'Matrix') ?? IDENTITY;
    const corners = [[bbox[0], bbox[1]], [bbox[2], bbox[1]], [bbox[2], bbox[3]], [bbox[0], bbox[3]]].map(([x, y]) => apply(matrix, x, y));
    const tb = [Math.min(...corners.map(c => c[0])), Math.min(...corners.map(c => c[1])), Math.max(...corners.map(c => c[0])), Math.max(...corners.map(c => c[1]))];
    const sx = tb[2] > tb[0] ? (rect[2] - rect[0]) / (tb[2] - tb[0]) : 1; const sy = tb[3] > tb[1] ? (rect[3] - rect[1]) / (tb[3] - tb[1]) : 1;
    const a = [sx, 0, 0, sy, rect[0] - tb[0] * sx, rect[1] - tb[1] * sy];
    runForm(normal, initialGraphicsState(), undefined, budget, limits, 1, { gs: null, tracker }, true, a);
  }
}

function contentStreams(page) {
  const contents = page.node.Contents();
  if (!contents) return [];
  if (contents instanceof PDFArray) return Array.from({ length: contents.size() }, (_, k) => contents.lookup(k));
  return [contents];
}

export async function extractPdfPageTexts(bytes, limitsOverride = {}) {
  const limits = { ...PDF_TEXT_LIMITS, ...limitsOverride };
  const result = (status, extra) => ({ extractor: PDF_TEXT_EXTRACTOR_VERSION, status, ...extra });
  let doc;
  try {
    doc = await PDFDocument.load(bytes, { ignoreEncryption: false, updateMetadata: false, throwOnInvalidObject: true });
  } catch (error) {
    return result('unestablished', { pageCount: 0, pages: [], reason: /encrypt/i.test(String(error?.message)) ? 'encrypted' : 'unreadable' });
  }
  let pageCount;
  try { pageCount = doc.getPageCount(); } catch { return result('unestablished', { pageCount: 0, pages: [], reason: 'unreadable' }); }
  if (pageCount < 1 || pageCount > limits.maxPages) return result('unestablished', { pageCount, pages: [], reason: 'page_count_out_of_range' });
  const budget = { total: 0 };
  let pageList;
  try { pageList = doc.getPages(); } catch { return result('unestablished', { pageCount: 0, pages: [], reason: 'unreadable' }); }
  if (Number.isSafeInteger(limitsOverride.firstPages) && limitsOverride.firstPages > 0) pageList = pageList.slice(0, limitsOverride.firstPages);
  const pages = pageList.map((page, index) => {
    try {
      const resources = page.node.Resources();
      const chunks = contentStreams(page).map(stream => {
        const resolved = stream instanceof PDFRef ? doc.context.lookup(stream) : stream;
        return streamBytes(resolved, budget, limits);
      });
      const joined = Buffer.concat(chunks.flatMap(chunk => [Buffer.from(chunk), Buffer.from('\n')]));
      budget.repairedCodespace = false;
      const box = visibleBox(page);
      const unit = lookupNum(page.node, 'UserUnit') ?? 1;
      const tracker = createTracker(box, unit > 0 ? unit : 1);
      resetRegionTests();
      const text = pageText(joined, resources, budget, limits, 0, { gs: initialGraphicsState(), tracker });
      try { paintAnnotations(page, doc, budget, limits, tracker); } catch (error) { if (error instanceof PageFailure) throw error; failPage('annotation_unreadable'); }
      if (budget.repairedCodespace && !looksLikeReadableText(text)) failPage('text_quality_low');
      if (!text.trim()) return { page: index + 1, status: 'unestablished', reason: 'no_text' };
      return { page: index + 1, status: 'established', text };
    } catch (error) {
      return { page: index + 1, status: 'unestablished', reason: error instanceof PageFailure ? error.reason : 'page_unreadable' };
    }
  });
  return result(pages.every(page => page.status === 'established') ? 'established' : 'unestablished', { pageCount, pages });
}
// Exported for tests of the CMap decoder in isolation; not part of the input feature's public surface.
export { parseToUnicode };
