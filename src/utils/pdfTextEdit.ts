/**
 * Advanced PDF text editor (glyph level).
 *
 * The page content streams are parsed with a small PDF lexer while tracking the
 * complete graphics + text state (`cm`, `q/Q`, `BT/ET`, `Tm`, `Td`, `TD`, `T*`,
 * `TL`, `Tf`, `Tc`, `Tw`, `Tz`, `Ts`) across *every* stream that makes up a
 * page. Real glyph advances are taken from the font program (`/Widths`,
 * `/W` for Type0 fonts, `/FontMatrix` for Type3 and the Standard-14 AFM
 * metrics), so each glyph gets an exact box in default user space.
 *
 * Deletions happen at the byte level: individual glyphs inside a `Tj` string or
 * a `TJ` array are spliced out, and everything else in the stream is copied
 * through untouched. After editing, the page is re-analysed and any glyph that
 * survived inside a forbidden area is reported (`remaining`).
 */
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFNumber,
  PDFRawStream,
  PDFRef,
  PDFStream,
  decodePDFRawStream,
} from 'pdf-lib';
import { Encodings, Font as AfmFont, FontNames } from '@pdf-lib/standard-fonts';
import type { PDFPage, PDFPageLeaf } from 'pdf-lib';

export interface PdfRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface TextEditPlan {
  pageIndex: number;
  /** Everything outside this rectangle is deleted (crop clean-up). */
  keepRect?: PdfRect;
  /** Areas whose glyphs must go (interactive picks, *displayed* page space). */
  selections?: PdfRect[];
  /**
   * Areas handed over as *forbidden* zones (display space): every glyph whose
   * centre or full box falls inside is deleted, including glyphs that merely
   * overlap the edge. Used by "pick text" in permanent mode.
   */
  near?: PdfRect[];
  /** Delete all text on the page. */
  wipeAll?: boolean;
}

export interface TextEditReport {
  pageIndex: number;
  glyphsRemoved: number;
  runsTouched: number;
  /** Glyphs still found in a forbidden area after the edit (0 = perfect). */
  remaining: number;
}

export interface TextEditResult {
  reports: TextEditReport[];
  totalGlyphs: number;
  totalRuns: number;
  verified: boolean;
}

/** Text, images and vector shapes found inside a rectangle. */
export interface DrawingReport {
  /** number of painted paths (filled or stroked) inside the area */
  paths: number;
  /** number of path segments (lines / curves / rectangles) inside the area */
  segments: number;
  /** number of `Do` image or form XObject placements inside the area */
  xobjects: number;
  /** number of glyphs inside the area */
  glyphs: number;
  /** total ink elements – convenient single "is it empty" number */
  total: number;
}

/* ------------------------------------------------------------------ */
/* geometry                                                            */
/* ------------------------------------------------------------------ */

type Matrix = [number, number, number, number, number, number];

/**
 * Horizontal padding around every glyph, in em. Must stay below half of the
 * space width (0.278em in Helvetica) so two words never merge, but large enough
 * to forgive a slightly sloppy drag.
 */
const GLYPH_PAD_EM = 0.05;

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

function mul(m1: Matrix, m2: Matrix): Matrix {
  return [
    m1[0] * m2[0] + m1[1] * m2[2],
    m1[0] * m2[1] + m1[1] * m2[3],
    m1[2] * m2[0] + m1[3] * m2[2],
    m1[2] * m2[1] + m1[3] * m2[3],
    m1[4] * m2[0] + m1[5] * m2[2] + m2[4],
    m1[4] * m2[1] + m1[5] * m2[3] + m2[5],
  ];
}

/** Real copy: matrices are mutable arrays, so never share them across calls. */
const copyMatrix = (m: Matrix): Matrix => [m[0], m[1], m[2], m[3], m[4], m[5]];

function translated(m: Matrix, tx: number, ty: number): Matrix {
  return [m[0], m[1], m[2], m[3], tx * m[0] + ty * m[2] + m[4], tx * m[1] + ty * m[3] + m[5]];
}

const pointTo = (m: Matrix, x: number, y: number) => ({
  x: x * m[0] + y * m[2] + m[4],
  y: x * m[1] + y * m[3] + m[5],
});

/* ------------------------------------------------------------------ */
/* lexer                                                               */
/* ------------------------------------------------------------------ */

const WHITESPACE = new Set([0, 9, 10, 12, 13, 32]);
const DELIMS = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

const isWhite = (c: number) => WHITESPACE.has(c);
const isDelim = (c: number) => DELIMS.has(c);

type TokenKind = 'num' | 'literal' | 'hex' | 'name' | 'array' | 'dict' | 'op' | 'other';

interface Token {
  start: number;
  end: number;
  kind: TokenKind;
  text: string;
  bytes?: Uint8Array;
  value?: number;
}

function skipLiteralString(b: Uint8Array, i: number): number {
  const n = b.length;
  i++;
  let depth = 1;
  while (i < n && depth > 0) {
    const ch = b[i];
    if (ch === 0x5c) {
      i += 2;
      continue;
    }
    if (ch === 0x28) depth++;
    else if (ch === 0x29) depth--;
    i++;
  }
  return i;
}

function skipInlineImage(b: Uint8Array, i: number): number {
  const n = b.length;
  while (i < n) {
    if (b[i] === 0x49 && b[i + 1] === 0x44 && isWhite(b[i - 1] ?? 32) && isWhite(b[i + 2] ?? 32)) {
      i += 3;
      break;
    }
    if (b[i] === 0x28) {
      i = skipLiteralString(b, i);
      continue;
    }
    i++;
  }
  while (i < n) {
    if (b[i] === 0x45 && b[i + 1] === 0x49) {
      const before = b[i - 1];
      const after = b[i + 2];
      if (before !== undefined && isWhite(before) && (after === undefined || isWhite(after) || isDelim(after))) {
        return i + 2;
      }
    }
    i++;
  }
  return n;
}

function decodeLiteralBody(b: Uint8Array, start: number, end: number): Uint8Array {
  const out: number[] = [];
  let i = start + 1;
  const stop = Math.max(start + 1, end - 1);
  while (i < stop) {
    const ch = b[i];
    if (ch !== 0x5c) {
      if (ch !== 0x28 && ch !== 0x29) out.push(ch);
      i++;
      continue;
    }
    const next = b[i + 1];
    i += 2;
    switch (next) {
      case 0x6e: out.push(10); break;
      case 0x72: out.push(13); break;
      case 0x74: out.push(9); break;
      case 0x62: out.push(8); break;
      case 0x66: out.push(12); break;
      case 0x28:
      case 0x29:
      case 0x5c:
        out.push(next);
        break;
      case 0x0a: break;
      case 0x0d:
        if (b[i] === 0x0a) i++;
        break;
      default:
        if (next >= 0x30 && next <= 0x37) {
          let oct = next - 0x30;
          let count = 1;
          while (count < 3 && b[i] >= 0x30 && b[i] <= 0x37) {
            oct = oct * 8 + (b[i] - 0x30);
            i++;
            count++;
          }
          out.push(oct & 0xff);
        } else {
          out.push(next ?? 0);
        }
        break;
    }
  }
  return Uint8Array.from(out);
}

function decodeHexBody(b: Uint8Array, start: number, end: number): Uint8Array {
  const digits: number[] = [];
  for (let i = start + 1; i < end - 1; i++) {
    const ch = b[i];
    let v = -1;
    if (ch >= 0x30 && ch <= 0x39) v = ch - 0x30;
    else if (ch >= 0x41 && ch <= 0x46) v = ch - 0x37;
    else if (ch >= 0x61 && ch <= 0x66) v = ch - 0x57;
    if (v >= 0) digits.push(v);
  }
  if (digits.length % 2 === 1) digits.push(0);
  const out = new Uint8Array(digits.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = (digits[i * 2] << 4) | digits[i * 2 + 1];
  return out;
}

function readToken(b: Uint8Array, from: number): Token | null {
  const n = b.length;
  let i = from;
  while (i < n && isWhite(b[i])) i++;
  if (i >= n) return null;
  const start = i;
  const ch = b[i];

  if (ch === 0x25) {
    while (i < n && b[i] !== 10 && b[i] !== 13) i++;
    return { start, end: i, kind: 'other', text: '' };
  }

  if (ch === 0x28) {
    const end = skipLiteralString(b, i);
    return { start, end, kind: 'literal', text: '', bytes: decodeLiteralBody(b, start, end) };
  }

  if (ch === 0x3c) {
    if (b[i + 1] === 0x3c) {
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        if (b[i] === 0x28) {
          i = skipLiteralString(b, i);
          continue;
        }
        if (b[i] === 0x3c && b[i + 1] === 0x3c) {
          depth++;
          i += 2;
          continue;
        }
        if (b[i] === 0x3e && b[i + 1] === 0x3e) {
          depth--;
          i += 2;
          continue;
        }
        i++;
      }
      return { start, end: i, kind: 'dict', text: '' };
    }
    i++;
    while (i < n && b[i] !== 0x3e) i++;
    if (i < n) i++;
    return { start, end: i, kind: 'hex', text: '', bytes: decodeHexBody(b, start, i) };
  }

  if (ch === 0x5b) {
    i++;
    let depth = 1;
    while (i < n && depth > 0) {
      const c = b[i];
      if (c === 0x28) {
        i = skipLiteralString(b, i);
        continue;
      }
      if (c === 0x25) {
        while (i < n && b[i] !== 10 && b[i] !== 13) i++;
        continue;
      }
      if (c === 0x3c && b[i + 1] === 0x3c) {
        i += 2;
        let d = 1;
        while (i < n && d > 0) {
          if (b[i] === 0x3c && b[i + 1] === 0x3c) {
            d++;
            i += 2;
            continue;
          }
          if (b[i] === 0x3e && b[i + 1] === 0x3e) {
            d--;
            i += 2;
            continue;
          }
          i++;
        }
        continue;
      }
      if (c === 0x3c) {
        i++;
        while (i < n && b[i] !== 0x3e) i++;
        if (i < n) i++;
        continue;
      }
      if (c === 0x5b) depth++;
      else if (c === 0x5d) depth--;
      i++;
    }
    return { start, end: i, kind: 'array', text: '' };
  }

  if (ch === 0x2f) {
    i++;
    while (i < n && !isWhite(b[i]) && !isDelim(b[i])) i++;
    const name = String.fromCharCode(...b.subarray(start, i));
    return { start, end: i, kind: 'name', text: name };
  }

  if (ch === 0x5d || ch === 0x3e || ch === 0x7b || ch === 0x7d) {
    i++;
    return { start, end: i, kind: 'other', text: String.fromCharCode(ch) };
  }

  while (i < n && !isWhite(b[i]) && !isDelim(b[i])) i++;
  if (i === start) {
    i++;
    return { start, end: i, kind: 'other', text: '' };
  }
  const text = String.fromCharCode(...b.subarray(start, i));
  if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(text)) {
    return { start, end: i, kind: 'num', text, value: parseFloat(text) };
  }
  if (text === 'true' || text === 'false' || text === 'null' || text === 'R') {
    return { start, end: i, kind: 'other', text };
  }
  return { start, end: i, kind: 'op', text };
}

/** Tokenises the inside of a `[ … ]` array (strings + numbers only). */
function readArrayTokens(b: Uint8Array, start: number, end: number): Token[] {
  const out: Token[] = [];
  let i = start + 1;
  const stop = Math.max(start + 1, end - 1);
  while (i < stop) {
    const tok = readToken(b, i);
    if (!tok) break;
    if (tok.end <= i) break;
    i = tok.end;
    if (tok.kind === 'num' || tok.kind === 'literal' || tok.kind === 'hex') out.push(tok);
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* font metrics                                                        */
/* ------------------------------------------------------------------ */

interface FontInfo {
  widths: Map<number, number>;
  codeBytes: number;
  defaultWidth: number;
}

const STANDARD_14 = new Set([
  'Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique',
  'Times-Roman', 'Times-Bold', 'Times-Italic', 'Times-BoldItalic',
  'Courier', 'Courier-Bold', 'Courier-Oblique', 'Courier-BoldOblique',
  'Symbol', 'ZapfDingbats',
]);

const DEFAULT_FONT_INFO: FontInfo = { widths: new Map(), codeBytes: 1, defaultWidth: 500 };
const afmCache = new Map<string, FontInfo>();

function standardFontInfo(name: string): FontInfo {
  const cached = afmCache.get(name);
  if (cached) return cached;
  const widths = new Map<number, number>();
  try {
    const afm = AfmFont.load(name as FontNames);
    const win = Encodings.WinAnsi as unknown as { unicodeMappings: Record<string, [number, string]> };
    for (const [, [code, glyphName]] of Object.entries(win.unicodeMappings)) {
      const w = afm.getWidthOfGlyph(glyphName);
      if (typeof w === 'number') widths.set(code, w);
    }
  } catch {
    /* ignore */
  }
  const info: FontInfo = { widths, codeBytes: 1, defaultWidth: 500 };
  afmCache.set(name, info);
  return info;
}

const numOfNumber = (v: unknown, fallback = 0) => (v instanceof PDFNumber ? v.asNumber() : fallback);

function readSimpleWidths(doc: PDFDocument, dict: PDFDict): Map<number, number> {
  const widths = new Map<number, number>();
  const arr = doc.context.lookup(dict.get(PDFName.of('Widths')) as PDFRef);
  if (!(arr instanceof PDFArray)) return widths;
  const first = numOfNumber(dict.lookup(PDFName.of('FirstChar')), 0);
  for (let i = 0; i < arr.size(); i++) {
    const entry = doc.context.lookup(arr.get(i) as PDFRef);
    if (entry instanceof PDFNumber) widths.set(first + i, entry.asNumber());
  }
  return widths;
}

function collectType0Widths(doc: PDFDocument, w: PDFArray, out: Map<number, number>) {
  let i = 0;
  while (i < w.size()) {
    const first = doc.context.lookup(w.get(i) as PDFRef);
    if (!(first instanceof PDFNumber)) {
      i++;
      continue;
    }
    const startCid = first.asNumber();
    const second = doc.context.lookup(w.get(i + 1) as PDFRef);
    if (second instanceof PDFArray) {
      for (let k = 0; k < second.size(); k++) {
        const entry = doc.context.lookup(second.get(k) as PDFRef);
        if (entry instanceof PDFNumber) out.set(startCid + k, entry.asNumber());
      }
      i += 2;
      continue;
    }
    const third = doc.context.lookup(w.get(i + 2) as PDFRef);
    if (second instanceof PDFNumber && third instanceof PDFNumber) {
      const endCid = Math.min(second.asNumber(), startCid + 4096);
      const width = third.asNumber();
      for (let cid = startCid; cid <= endCid; cid++) out.set(cid, width);
      i += 3;
      continue;
    }
    i++;
  }
}

function loadFontInfo(doc: PDFDocument, fontRef: unknown): FontInfo {
  const dict = doc.context.lookup(fontRef as PDFRef);
  if (!(dict instanceof PDFDict)) return DEFAULT_FONT_INFO;

  const subtype = dict.lookup(PDFName.of('Subtype'))?.toString?.() ?? '';

  if (subtype === '/Type0') {
    const descendants = doc.context.lookup(dict.get(PDFName.of('DescendantFonts')) as PDFRef);
    const child = descendants instanceof PDFArray ? doc.context.lookup(descendants.get(0) as PDFRef) : undefined;
    const widths = new Map<number, number>();
    let defaultWidth = 1000;
    if (child instanceof PDFDict) {
      defaultWidth = numOfNumber(child.lookup(PDFName.of('DW')), 1000);
      const w = doc.context.lookup(child.get(PDFName.of('W')) as PDFRef);
      if (w instanceof PDFArray) collectType0Widths(doc, w, widths);
    }
    return { widths, codeBytes: 2, defaultWidth };
  }

  const widths = readSimpleWidths(doc, dict);
  const baseName = (dict.lookup(PDFName.of('BaseFont'))?.toString?.() ?? '').replace(/^\//, '');
  const plain = baseName.replace(/^[A-Z]{6}\+/, '');
  if (widths.size === 0 && STANDARD_14.has(plain)) return standardFontInfo(plain);
  return { widths, codeBytes: 1, defaultWidth: 500 };
}

/* ------------------------------------------------------------------ */
/* content stream analysis                                             */
/* ------------------------------------------------------------------ */

interface GlyphItem {
  /** byte range of the string token inside the stream */
  rawStart: number;
  rawEnd: number;
  encoding: 'literal' | 'hex';
  /** decoded bytes */
  bytes: Uint8Array;
  /** index of the first glyph of this token inside run.boxes */
  glyphStart: number;
  /** byte length of one glyph inside the decoded bytes */
  unit: number;
}

/** One token of a TJ array, in the producer's original order. */
type TJToken = { kind: 'str'; item: GlyphItem } | { kind: 'num'; value: number };

interface GlyphRun {
  kind: 'Tj' | 'TJ' | "'" | '"';
  /** text-space advance of every glyph (already includes Tc / Tw / Th) */
  advances: number[];
  /** true for whitespace glyphs – used to split words for the picker */
  spaces: boolean[];
  /** advance of a space in text space (0 when the font is unknown) */
  spaceWidth: number;
  fontSize: number;
  hScale: number;
  /** byte range replaced when the whole run disappears (includes operands) */
  spanStart: number;
  spanEnd: number;
  origin: { x: number; y: number };
  boxes: PdfRect[];
  items: GlyphItem[];
  /** operands used by the `"` operator, needed to keep the line advance */
  quoteOperands?: { aw: string; ac: string };
  /** fully-qualified font resource name used by the run */
  fontName: string;
  /** original TJ tokens (kept so removal preserves spacing exactly) */
  tjTokens?: TJToken[];
  /** text state snapshot (used to re-emit exact positioning for partial Tj) */
  snapshot: {
    tmBefore: Matrix;
    fontSize: number;
    charSpacing: number;
    wordSpacing: number;
    hScale: number;
    rise: number;
    leading: number;
  };
  stream: number;
}

interface TextState {
  ctm: Matrix;
  tm: Matrix;
  tlm: Matrix;
  fontKey: string;
  fontSize: number;
  charSpacing: number;
  wordSpacing: number;
  hScale: number;
  leading: number;
  rise: number;
}

const cloneState = (s: TextState): TextState => ({
  ...s,
  ctm: [...s.ctm] as Matrix,
  tm: [...s.tm] as Matrix,
  tlm: [...s.tlm] as Matrix,
});

function pageContentEntries(doc: PDFDocument, page: PDFPage): { ref?: PDFRef; stream?: PDFStream }[] {
  page.node.normalize();
  const contents = page.node.Contents();
  const out: { ref?: PDFRef; stream?: PDFStream }[] = [];
  if (contents instanceof PDFArray) {
    for (let i = 0; i < contents.size(); i++) {
      const entry = contents.get(i);
      if (!entry) continue;
      if (entry instanceof PDFRef) out.push({ ref: entry });
      else if (entry instanceof PDFStream) out.push({ stream: entry });
    }
  } else if (contents instanceof PDFRef) {
    out.push({ ref: contents });
  } else if (contents instanceof PDFStream) {
    out.push({ stream: contents });
  }
  return out;
}

function decodedStream(doc: PDFDocument, entry: { ref?: PDFRef; stream?: PDFStream }): Uint8Array | null {
  const obj = entry.ref ? doc.context.lookup(entry.ref) : entry.stream;
  if (obj instanceof PDFRawStream) {
    try {
      return decodePDFRawStream(obj).decode();
    } catch {
      return null;
    }
  }
  if (obj instanceof PDFStream) {
    try {
      const text = obj.getContentsString();
      const bytes = new Uint8Array(text.length);
      for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i) & 0xff;
      return bytes;
    } catch {
      return null;
    }
  }
  return null;
}

function pageFontDict(doc: PDFDocument, page: PDFPage): PDFDict | undefined {
  const node = page.node as PDFPageLeaf & { getInheritableAttribute?: (n: PDFName) => unknown };
  const resources =
    (typeof node.getInheritableAttribute === 'function'
      ? (node.getInheritableAttribute(PDFName.of('Resources')) as PDFDict | undefined)
      : node.Resources()) ?? undefined;
  if (!(resources instanceof PDFDict)) return undefined;
  const fonts = doc.context.lookup(resources.get(PDFName.of('Font')) as PDFRef);
  return fonts instanceof PDFDict ? fonts : undefined;
}

interface PageAnalysis {
  runs: GlyphRun[];
  glyphs: number;
}

function analyzePage(doc: PDFDocument, page: PDFPage): PageAnalysis {
  const runs: GlyphRun[] = [];
  let glyphs = 0;
  const entries = pageContentEntries(doc, page);
  const fontDict = pageFontDict(doc, page);
  const fontCache = new Map<string, FontInfo>();
  const getFont = (key: string): FontInfo => {
    const cached = fontCache.get(key);
    if (cached) return cached;
    const ref = fontDict ? fontDict.get(PDFName.of(key)) : undefined;
    const info = loadFontInfo(doc, ref);
    fontCache.set(key, info);
    return info;
  };

  const state: TextState = {
    ctm: [...IDENTITY] as Matrix,
    tm: [...IDENTITY] as Matrix,
    tlm: [...IDENTITY] as Matrix,
    fontKey: '',
    fontSize: 12,
    charSpacing: 0,
    wordSpacing: 0,
    hScale: 1,
    leading: 0,
    rise: 0,
  };
  const stack: TextState[] = [];

  for (let si = 0; si < entries.length; si++) {
    const bytes = decodedStream(doc, entries[si]);
    if (!bytes) continue;
    const operands: Token[] = [];
    let i = 0;

    const numAt = (offsetFromEnd: number) => {
      const tok = operands[operands.length - offsetFromEnd];
      return tok && tok.kind === 'num' ? tok.value ?? 0 : 0;
    };

    while (true) {
      const tok = readToken(bytes, i);
      if (!tok) break;
      if (tok.end <= i) break;
      i = tok.end;

      if (tok.kind !== 'op') {
        operands.push(tok);
        if (operands.length > 32) operands.shift();
        continue;
      }

      switch (tok.text) {
        case 'q':
          stack.push(cloneState(state));
          if (stack.length > 128) stack.shift();
          operands.length = 0;
          break;
        case 'Q': {
          const prev = stack.pop();
          if (prev) Object.assign(state, prev);
          operands.length = 0;
          break;
        }
        case 'cm': {
          const m: Matrix = [numAt(6), numAt(5), numAt(4), numAt(3), numAt(2), numAt(1)];
          state.ctm = mul(m, state.ctm);
          operands.length = 0;
          break;
        }
        case 'BT':
          state.tm = [...IDENTITY] as Matrix;
          state.tlm = [...IDENTITY] as Matrix;
          operands.length = 0;
          break;
        case 'ET':
          operands.length = 0;
          break;
        case 'Tm': {
          const m: Matrix = [numAt(6), numAt(5), numAt(4), numAt(3), numAt(2), numAt(1)];
          state.tm = m;
          state.tlm = [...m] as Matrix;
          operands.length = 0;
          break;
        }
        case 'Td':
        case 'TD': {
          const tx = numAt(2);
          const ty = numAt(1);
          if (tok.text === 'TD') state.leading = -ty;
          state.tlm = translated(state.tlm, tx, ty);
          state.tm = [...state.tlm] as Matrix;
          operands.length = 0;
          break;
        }
        case 'T*':
          state.tlm = translated(state.tlm, 0, -state.leading);
          state.tm = [...state.tlm] as Matrix;
          operands.length = 0;
          break;
        case 'TL':
          state.leading = numAt(1);
          operands.length = 0;
          break;
        case 'Tf': {
          const nameTok = operands[operands.length - 2];
          state.fontKey = (nameTok && nameTok.kind === 'name' ? nameTok.text : '').replace(/^\//, '');
          state.fontSize = Math.abs(numAt(1) || 12);
          operands.length = 0;
          break;
        }
        case 'Tc':
          state.charSpacing = numAt(1);
          operands.length = 0;
          break;
        case 'Tw':
          state.wordSpacing = numAt(1);
          operands.length = 0;
          break;
        case 'Tz':
          state.hScale = (numAt(1) || 100) / 100;
          operands.length = 0;
          break;
        case 'Ts':
          state.rise = numAt(1);
          operands.length = 0;
          break;
        case 'BI':
          i = skipInlineImage(bytes, i);
          operands.length = 0;
          break;
        case 'Tj':
        case "'":
        case '"': {
          if (tok.text === "'" || tok.text === '"') {
            state.tlm = translated(state.tlm, 0, -state.leading);
            state.tm = [...state.tlm] as Matrix;
            if (tok.text === '"') {
              state.wordSpacing = numAt(3);
              state.charSpacing = numAt(2);
            }
          }
          const stringTok = operands[operands.length - 1];
          const info = getFont(state.fontKey);
          const run = buildSimpleRun({
            bytes,
            kind: tok.text,
            opEnd: tok.end,
            stringTok,
            operands,
            state,
            info,
            stream: si,
          });
          if (run) {
            runs.push(run.run);
            glyphs += run.run.boxes.length;
            state.tm = run.tmAfter;
            state.tlm = run.tmAfter;
          }
          operands.length = 0;
          break;
        }
        case 'TJ': {
          const arrayTok = operands[operands.length - 1];
          const info = getFont(state.fontKey);
          const run = buildArrayRun({ bytes, opEnd: tok.end, arrayTok, state, info, stream: si });
          if (run) {
            runs.push(run.run);
            glyphs += run.run.boxes.length;
            state.tm = run.tmAfter;
            state.tlm = run.tmAfter;
          }
          operands.length = 0;
          break;
        }
        default:
          operands.length = 0;
          break;
      }
    }
  }

  return { runs, glyphs };
}

function glyphBox(m: Matrix, textX: number, width: number, size: number, rise: number, hScale: number): PdfRect {
  const p1 = pointTo(m, textX, rise - size * 0.28);
  const p2 = pointTo(m, textX + width * hScale, rise + size * 0.9);
  return {
    x0: Math.min(p1.x, p2.x),
    y0: Math.min(p1.y, p2.y),
    x1: Math.max(p1.x, p2.x),
    y1: Math.max(p1.y, p2.y),
  };
}

function buildSimpleRun(args: {
  bytes: Uint8Array;
  kind: 'Tj' | "'" | '"';
  opEnd: number;
  stringTok: Token | undefined;
  operands: Token[];
  state: TextState;
  info: FontInfo;
  stream: number;
}): { run: GlyphRun; tmAfter: Matrix } | null {
  const { stringTok, state, info } = args;
  if (!stringTok || !stringTok.bytes) return null;
  const { fontSize, charSpacing, wordSpacing, hScale, rise } = state;
  const unit = info.codeBytes;
  const boxes: PdfRect[] = [];
  const advances: number[] = [];
  const spaces: boolean[] = [];
  let tm = copyMatrix(state.tm);
  const spaceWidth = ((info.widths.get(32) ?? info.defaultWidth) / 1000) * fontSize * hScale;

  for (let off = 0; off + unit <= stringTok.bytes.length; off += unit) {
    const code =
      unit === 2 ? ((stringTok.bytes[off] << 8) | stringTok.bytes[off + 1]) : stringTok.bytes[off];
    const width = info.widths.get(code) ?? info.defaultWidth;
    const textWidth = (width / 1000) * fontSize;
    boxes.push(glyphBox(mul(tm, state.ctm), 0, textWidth, fontSize, rise, hScale));
    const adv = (textWidth + charSpacing + (code === 32 ? wordSpacing : 0)) * hScale;
    advances.push(adv);
    spaces.push(code === 32);
    tm = translated(tm, adv, 0);
  }

  const origin = pointTo(mul(tm === state.tm ? state.tm : state.tm, state.ctm), 0, rise);

  return {
    run: {
      kind: args.kind,
      advances,
      spaces,
      spaceWidth,
      fontSize,
      hScale,
      fontName: state.fontKey,
      snapshot: {
        tmBefore: copyMatrix(state.tm),
        fontSize,
        charSpacing,
        wordSpacing,
        hScale,
        rise,
        leading: state.leading,
      },
      spanStart: stringTok.start,
      spanEnd: args.opEnd,
      origin,
      boxes,
      items: [
        {
          rawStart: stringTok.start,
          rawEnd: stringTok.end,
          encoding: stringTok.kind === 'hex' ? 'hex' : 'literal',
          bytes: stringTok.bytes,
          glyphStart: 0,
          unit,
        },
      ],
      quoteOperands:
        args.kind === '"'
          ? {
              aw: String(args.operands[args.operands.length - 3]?.text ?? '0'),
              ac: String(args.operands[args.operands.length - 2]?.text ?? '0'),
            }
          : undefined,
      stream: args.stream,
    },
    tmAfter: tm,
  };
}

function buildArrayRun(args: {
  bytes: Uint8Array;
  opEnd: number;
  arrayTok: Token | undefined;
  state: TextState;
  info: FontInfo;
  stream: number;
}): { run: GlyphRun; tmAfter: Matrix } | null {
  const { arrayTok, state, info } = args;
  if (!arrayTok) return null;
  const { fontSize, charSpacing, wordSpacing, hScale, rise } = state;
  const unit = info.codeBytes;
  const items: GlyphItem[] = [];
  const boxes: PdfRect[] = [];
  const advances: number[] = [];
  const spaces: boolean[] = [];
  let tm = copyMatrix(state.tm);
  const spaceWidth = ((info.widths.get(32) ?? info.defaultWidth) / 1000) * fontSize * hScale;

  const tokens = readArrayTokens(args.bytes, arrayTok.start, arrayTok.end);
  const tjTokens: TJToken[] = [];
  for (const item of tokens) {
    if (item.kind === 'num') {
      const value = item.value ?? 0;
      tjTokens.push({ kind: 'num', value });
      tm = translated(tm, (-value / 1000) * fontSize * hScale, 0);
      continue;
    }
    if (!item.bytes) continue;
    const glyph: GlyphItem = {
      rawStart: item.start,
      rawEnd: item.end,
      encoding: item.kind === 'hex' ? 'hex' : 'literal',
      bytes: item.bytes,
      glyphStart: boxes.length,
      unit,
    };
    items.push(glyph);
    tjTokens.push({ kind: 'str', item: glyph });
    for (let off = 0; off + unit <= item.bytes.length; off += unit) {
      const code = unit === 2 ? ((item.bytes[off] << 8) | item.bytes[off + 1]) : item.bytes[off];
      const width = info.widths.get(code) ?? info.defaultWidth;
      const textWidth = (width / 1000) * fontSize;
      boxes.push(glyphBox(mul(tm, state.ctm), 0, textWidth, fontSize, rise, hScale));
      const adv = (textWidth + charSpacing + (code === 32 ? wordSpacing : 0)) * hScale;
      advances.push(adv);
      spaces.push(code === 32);
      tm = translated(tm, adv, 0);
    }
  }

  return {
    run: {
      kind: 'TJ',
      advances,
      spaces,
      spaceWidth,
      fontSize,
      hScale,
      tjTokens,
      fontName: state.fontKey,
      snapshot: {
        tmBefore: copyMatrix(state.tm),
        fontSize,
        charSpacing,
        wordSpacing,
        hScale,
        rise,
        leading: state.leading,
      },
      spanStart: arrayTok.start,
      spanEnd: args.opEnd,
      origin: pointTo(mul(state.tm, state.ctm), 0, rise),
      boxes,
      items,
      stream: args.stream,
    },
    tmAfter: tm,
  };
}

/* ------------------------------------------------------------------ */
/* byte-level rebuilding                                               */
/* ------------------------------------------------------------------ */

const ESCAPES: Record<number, string> = {
  0x0a: '\\n',
  0x0d: '\\r',
  0x09: '\\t',
  0x08: '\\b',
  0x0c: '\\f',
  0x28: '\\(',
  0x29: '\\)',
  0x5c: '\\\\',
};

function literalGlyphUnits(raw: Uint8Array, start: number, end: number): { start: number; end: number }[] {
  const units: { start: number; end: number }[] = [];
  let i = start + 1;
  const stop = Math.max(start + 1, end - 1);
  while (i < stop) {
    const from = i;
    if (raw[i] === 0x5c) {
      i += 2;
      if (raw[from + 1] >= 0x30 && raw[from + 1] <= 0x37) {
        let count = 1;
        while (count < 3 && raw[i] >= 0x30 && raw[i] <= 0x37) {
          i++;
          count++;
        }
      }
    } else {
      i += 1;
    }
    units.push({ start: from, end: Math.min(i, stop) });
  }
  return units;
}

function encodeLiteral(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) {
    const esc = ESCAPES[b];
    if (esc) out += esc;
    else if (b < 32 || b > 126) out += `\\${b.toString(8).padStart(3, '0')}`;
    else out += String.fromCharCode(b);
  }
  return out;
}

const fmt = (n: number) => {
  const rounded = Math.round(n * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
};

/**
 * Rebuilds a TJ array keeping the producer's grouping: each original string is
 * trimmed to the glyphs that survive and its kerning numbers stay in place. A
 * string whose glyphs are all gone is dropped together with its kerning, which
 * preserves the original spacing exactly (no reflow, no drift).
 */
function rebuildTJArray(source: Uint8Array, run: GlyphRun, flags: boolean[]): string {
  const encoding = run.items[0]?.encoding ?? 'literal';
  const denom = run.fontSize * (run.hScale || 1);
  /** advance of the removed glyphs -> TJ kerning thousandths */
  const compensation = (removedAdvance: number) => (denom ? (-removedAdvance * 1000) / denom : 0);

  const tokens = run.tjTokens ?? run.items.map((item) => ({ kind: 'str' as const, item }));
  const out: string[] = [];
  /** original kerning numbers still waiting for the next string */
  let pending = 0;
  /** compensated kerning of strings that were removed completely */
  let removedAdvanceTotal = 0;

  for (const token of tokens) {
    if (token.kind === 'num') {
      pending += token.value;
      continue;
    }
    const item = token.item;
    const count = Math.floor(item.bytes.length / item.unit);
    let kept = '';
    let removedAdvance = 0;
    for (let g = 0; g < count; g++) {
      const global = item.glyphStart + g;
      if (flags[global]) {
        removedAdvance += run.advances[global] ?? 0;
        continue;
      }
      const unit = glyphUnit(source, run, global);
      if (unit) kept += encoding === 'hex' ? unit.hex : unit.lit;
    }
    // A TJ number is applied *after* the string it follows, and its value is a
    // gap *before* the next string. So the spacing in front of a kept string is
    // "how far the pen already moved" plus the advance of whatever got removed.
    if (!kept) {
      removedAdvanceTotal += compensation(removedAdvance);
      continue;
    }
    const gap = pending + compensation(removedAdvance) + removedAdvanceTotal;
    pending = 0;
    removedAdvanceTotal = 0;
    if (Math.abs(gap) > 0.001) out.push(fmt(gap));
    out.push(encoding === 'hex' ? `<${kept}>` : `(${kept})`);
  }

  if (!out.length) return '';
  return `[${out.join(' ')}] TJ`;
}

/** Rebuilds one show operator with the flagged glyphs removed. */
function rebuildRun(source: Uint8Array, run: GlyphRun, flags: boolean[]): string | null {
  const fullRemove = flags.every(Boolean);
  if (fullRemove) {
    if (run.kind === "'") return 'T*';
    if (run.kind === '"') {
      return `${run.quoteOperands?.aw ?? '0'} Tw ${run.quoteOperands?.ac ?? '0'} Tc T*`;
    }
    return '';
  }

  if (run.kind === 'TJ') return rebuildTJArray(source, run, flags);

  const snap = run.snapshot;
  const encoding = run.items[0]?.encoding ?? 'literal';
  const aw = run.quoteOperands?.aw ?? '0';
  const ac = run.quoteOperands?.ac ?? '0';
  const terminator = run.kind === "'" ? 'T*' : run.kind === '"' ? 'T*' : '';

  // Slices keep their original offset: a removed word leaves a gap instead of
  // pulling the rest of the line left (same behaviour as a redaction).
  const slices: { token: string; start: number }[] = [];
  let cursor = 0;
  let current = '';
  let currentStart = 0;
  const flush = () => {
    if (!current) return;
    slices.push({ token: current, start: currentStart });
    current = '';
  };
  for (let g = 0; g < flags.length; g++) {
    const advance = run.advances[g] ?? 0;
    if (flags[g]) {
      flush();
      cursor += advance;
      continue;
    }
    const unit = glyphUnit(source, run, g);
    if (!unit) {
      cursor += advance;
      continue;
    }
    if (!current) currentStart = cursor;
    current += encoding === 'hex' ? unit.hex : unit.lit;
    cursor += advance;
  }
  flush();

  const parts: string[] = [];
  if (run.kind === '"') parts.push(`${aw} Tw ${ac} Tc`);
  if (!slices.length) {
    if (terminator) parts.push(terminator);
    return parts.join(' ');
  }

  const matrixOp = (offset: number) => {
    const tm = translated(snap.tmBefore, offset, 0);
    return `1 0 0 1 ${fmt(tm[4])} ${fmt(tm[5])} Tm`;
  };
  if (snap.rise) parts.push(`${fmt(snap.rise)} Ts`);
  for (const slice of slices) {
    parts.push(matrixOp(slice.start));
    parts.push(encoding === 'hex' ? `<${slice.token}> Tj` : `(${slice.token}) Tj`);
  }
  // restore the text matrix so the operators that follow behave as before
  const total = run.advances.reduce((a, b) => a + b, 0);
  if (Math.abs(cursor - total) > 0.01) parts.push(matrixOp(total));
  if (snap.rise) parts.push('0 Ts');
  if (terminator) parts.push(terminator);
  return parts.join(' ');
}

/**
 * Raw source of one glyph in both encodings. Keeping the original escaping
 * means removed / kept glyphs stay byte-identical to the producer's output.
 */
function glyphUnit(source: Uint8Array, run: GlyphRun, glyphIndex: number): { lit: string; hex: string } | null {
  for (const item of run.items) {
    const count = Math.floor(item.bytes.length / item.unit);
    if (glyphIndex < item.glyphStart || glyphIndex >= item.glyphStart + count) continue;
    const local = glyphIndex - item.glyphStart;
    let hex = '';
    for (let k = 0; k < item.unit; k++) {
      hex += (item.bytes[local * item.unit + k] ?? 0).toString(16).padStart(2, '0');
    }
    if (item.encoding === 'literal') {
      const units = literalGlyphUnits(source, item.rawStart, item.rawEnd);
      if (units.length === count) {
        return { lit: String.fromCharCode(...source.subarray(units[local].start, units[local].end)), hex };
      }
      const bytes: number[] = [];
      for (let k = 0; k < item.unit; k++) bytes.push(item.bytes[local * item.unit + k] ?? 0);
      return { lit: encodeLiteral(Uint8Array.from(bytes)), hex };
    }
    return { lit: encodeLiteral(Uint8Array.from([item.bytes[local * item.unit] ?? 0])), hex };
  }
  return null;
}

function applyEditsToBytes(bytes: Uint8Array, edits: { start: number; end: number; text: string }[]): Uint8Array {
  const sorted = [...edits].sort((a, b) => a.start - b.start);
  const chunks: Uint8Array[] = [];
  let cursor = 0;
  for (const edit of sorted) {
    if (edit.start < cursor) continue;
    if (edit.start > cursor) chunks.push(bytes.subarray(cursor, edit.start));
    if (edit.text) {
      const enc = new Uint8Array(edit.text.length);
      for (let i = 0; i < edit.text.length; i++) enc[i] = edit.text.charCodeAt(i) & 0xff;
      chunks.push(enc);
    }
    cursor = Math.max(cursor, edit.end);
  }
  if (cursor < bytes.length) chunks.push(bytes.subarray(cursor));
  const total = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/* ------------------------------------------------------------------ */
/* matching                                                            */
/* ------------------------------------------------------------------ */

const centre = (b: PdfRect) => ({ x: (b.x0 + b.x1) / 2, y: (b.y0 + b.y1) / 2 });

const centreInside = (box: PdfRect, area: PdfRect) => {
  const c = centre(box);
  return c.x >= area.x0 && c.x <= area.x1 && c.y >= area.y0 && c.y <= area.y1;
};

const insideArea = (box: PdfRect, area: PdfRect) =>
  box.x0 >= area.x0 - 0.5 && box.x1 <= area.x1 + 0.5 && box.y0 >= area.y0 - 0.5 && box.y1 <= area.y1 + 0.5;


/* ------------------------------------------------------------------ */
/* vector graphics + images                                            */
/* ------------------------------------------------------------------ */

interface DrawingOps {
  /** strokes/fills of the current path: [x0, y0, x1, y1] arrays */
  pathBoxes: PdfRect[];
  /** point cloud of the path being built (for a tight bbox) */
  currentPoints: { x: number; y: number }[];
  currentSegments: number;
  /** painted paths, one entry per fill/stroke operation */
  painted: { box: PdfRect; visible: boolean }[];
  paintedSegments: number;
  /** per painted path, how many path segments it had */
  paintedSegmentCounts: number[];
  /** XObject placements (images, forms) in user space */
  xobjects: { box: PdfRect; name: string }[];
  /** segments of the path currently being built (for counting on paint) */
  segmentsThisPath: number;
}

const emptyDrawing = (): DrawingOps => ({
  pathBoxes: [],
  currentPoints: [],
  currentSegments: 0,
  painted: [],
  paintedSegments: 0,
  paintedSegmentCounts: [],
  xobjects: [],
  segmentsThisPath: 0,
});

/**
 * Walks the page content streams and records every painted path and every
 * XObject placement, together with the text it covers. Paths left with the
 * default fill colour at zero line width are flagged as invisible, which is the
 * usual way a "hidden" background layer is written.
 */
function analyzeDrawings(doc: PDFDocument, page: PDFPage): DrawingOps {
  const out = emptyDrawing();
  const entries = pageContentEntries(doc, page);
  const resources = pageResources(doc, page);
  const xobjectsFor = (name: string) => {
    const list = resources ? doc.context.lookup(resources.get(PDFName.of('XObject')) as PDFRef) : undefined;
    if (!(list instanceof PDFDict)) return null;
    const ref = list.get(PDFName.of(name));
    const obj = ref ? doc.context.lookup(ref) : undefined;
    return obj instanceof PDFStream || obj instanceof PDFRawStream ? (obj as PDFStream) : null;
  };

  const ctmStack: Matrix[] = [];
  let ctm: Matrix = copyMatrix(IDENTITY as Matrix);
  let lineWidth = 1;
  let fillLum = 0;
  let strokeLum = 0;

  const resetPath = () => {
    out.currentPoints = [];
    out.segmentsThisPath = 0;
  };
  const addPoint = (x: number, y: number) => {
    const p = pointTo(ctm, x, y);
    out.currentPoints.push(p);
  };
  const bbox = (points: { x: number; y: number }[]): PdfRect | null => {
    if (!points.length) return null;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;
    for (const p of points) {
      if (p.x < x0) x0 = p.x;
      if (p.x > x1) x1 = p.x;
      if (p.y < y0) y0 = p.y;
      if (p.y > y1) y1 = p.y;
    }
    return { x0, y0, x1, y1 };
  };
  const paint = (visible: boolean) => {
    const box = bbox(out.currentPoints);
    if (box) {
      out.painted.push({ box, visible });
      out.paintedSegmentCounts.push(out.segmentsThisPath);
      out.paintedSegments += out.segmentsThisPath;
    }
    resetPath();
  };

  for (const entry of entries) {
    const bytes = decodedStream(doc, entry);
    if (!bytes) continue;
    const operands: Token[] = [];
    const numAt = (k: number) => {
      const tok = operands[operands.length - k];
      return tok && tok.kind === 'num' ? tok.value ?? 0 : 0;
    };
    let i = 0;

    while (true) {
      const tok = readToken(bytes, i);
      if (!tok || tok.end <= i) break;
      i = tok.end;
      if (tok.kind !== 'op') {
        operands.push(tok);
        if (operands.length > 32) operands.shift();
        continue;
      }

      switch (tok.text) {
        case 'q':
          ctmStack.push(copyMatrix(ctm));
          break;
        case 'Q':
          ctm = ctmStack.pop() ?? copyMatrix(IDENTITY as Matrix);
          break;
        case 'cm': {
          const m: Matrix = [numAt(6), numAt(5), numAt(4), numAt(3), numAt(2), numAt(1)];
          ctm = mul(m, ctm);
          break;
        }
        case 'w':
          lineWidth = numAt(1);
          break;
        case 'G':
          strokeLum = numAt(1);
          break;
        case 'g':
          fillLum = numAt(1);
          break;
        case 'RG':
          strokeLum = (numAt(3) + numAt(2) + numAt(1)) / 3;
          break;
        case 'rg':
          fillLum = (numAt(3) + numAt(2) + numAt(1)) / 3;
          break;
        case 'K':
          strokeLum = 1 - Math.min(1, numAt(4));
          break;
        case 'k':
          fillLum = 1 - Math.min(1, numAt(4));
          break;
        case 'm':
        case 'l':
          addPoint(numAt(2), numAt(1));
          out.segmentsThisPath += 1;
          break;
        case 'c':
          addPoint(numAt(6), numAt(5));
          addPoint(numAt(4), numAt(3));
          addPoint(numAt(2), numAt(1));
          out.segmentsThisPath += 1;
          break;
        case 'v':
        case 'y':
          addPoint(numAt(4), numAt(3));
          addPoint(numAt(2), numAt(1));
          out.segmentsThisPath += 1;
          break;
        case 're': {
          const x = numAt(4);
          const y = numAt(3);
          const w = numAt(2);
          const h = numAt(1);
          addPoint(x, y);
          addPoint(x + w, y);
          addPoint(x + w, y + h);
          addPoint(x, y + h);
          out.segmentsThisPath += 4;
          break;
        }
        case 'h':
          break;
        case 'S':
        case 's':
          paint(lineWidth > 0.01 && strokeLum < 0.98);
          break;
        case 'f':
        case 'F':
        case 'f*':
        case 'B':
        case 'B*':
        case 'b':
        case 'b*':
          paint(fillLum < 0.98);
          break;
        case 'n':
          resetPath();
          break;
        case 'Do': {
          const nameTok = operands[operands.length - 1];
          const name = nameTok && nameTok.kind === 'name' ? nameTok.text.replace(/^\//, '') : '';
          const xobj = name ? xobjectsFor(name) : null;
          const box = bbox([
            pointTo(ctm, 0, 0),
            pointTo(ctm, 1, 0),
            pointTo(ctm, 0, 1),
            pointTo(ctm, 1, 1),
          ]);
          // images always live inside the unit square; forms are approximated
          // by their matrix (close enough to report "there is ink here")
          if (box && xobj) out.xobjects.push({ box, name });
          break;
        }
        case 'BT':
        case 'ET':
          break;
        case 'BI':
          i = skipInlineImage(bytes, i);
          break;
        default:
          break;
      }
      operands.length = 0;
    }
  }
  return out;
}

function pageResources(doc: PDFDocument, page: PDFPage): PDFDict | undefined {
  const node = page.node as PDFPageLeaf & { getInheritableAttribute?: (n: PDFName) => unknown };
  const resources =
    (typeof node.getInheritableAttribute === 'function'
      ? (node.getInheritableAttribute(PDFName.of('Resources')) as PDFDict | undefined)
      : node.Resources()) ?? undefined;
  return resources instanceof PDFDict ? resources : undefined;
}

const rectOverlap = (a: PdfRect, b: PdfRect) =>
  a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;

/** Reports what is drawn inside an area (display space) of a page. */
export function drawingInArea(
  doc: PDFDocument,
  pageIndex: number,
  area: PdfRect,
  opts: { includeHidden?: boolean } = {},
): DrawingReport {
  const page = doc.getPages()[pageIndex];
  if (!page) return { paths: 0, segments: 0, xobjects: 0, glyphs: 0, total: 0 };
  const box = page.getCropBox();
  const user = displayRectToUserSpace(area, page.getRotation().angle, box.width, box.height);
  const drawings = analyzeDrawings(doc, page);

  let paths = 0;
  let segments = 0;
  drawings.painted.forEach((path, index) => {
    if (!path.visible && !opts.includeHidden) return;
    if (!rectOverlap(path.box, user)) return;
    paths += 1;
    segments += drawings.paintedSegmentCounts[index] ?? 0;
  });
  const xobjects = drawings.xobjects.filter((x) => rectOverlap(x.box, user)).length;
  const glyphs = glyphBoxesForDisplay(doc, pageIndex).filter((g) =>
    rectOverlap(g.userRect, user),
  ).length;

  return { paths, segments, xobjects, glyphs, total: paths + xobjects + glyphs };
}

/**
 * Removes every painted path and XObject placement that touches one of the
 * given areas. Text is handled by {@link removeTextFromPages}; this function is
 * what makes "delete this signature / stamp / logo" actually permanent.
 */
export function removeDrawingsFromPages(
  doc: PDFDocument,
  plans: { pageIndex: number; areas: PdfRect[]; includeHidden?: boolean }[],
): { removedPaths: number; removedXobjects: number } {
  let removedPaths = 0;
  let removedXobjects = 0;

  for (const plan of plans) {
    const page = doc.getPages()[plan.pageIndex];
    if (!page || !plan.areas.length) continue;
    const box = page.getCropBox();
    const rotation = page.getRotation().angle;
    const zones = plan.areas.map((area) => displayRectToUserSpace(area, rotation, box.width, box.height));
    const entries = pageContentEntries(doc, page);
    const resources = pageResources(doc, page);

    for (const entry of entries) {
      const bytes = decodedStream(doc, entry);
      if (!bytes) continue;

      const edits: { start: number; end: number; text: string }[] = [];
      const ctmStack: Matrix[] = [];
      let ctm: Matrix = copyMatrix(IDENTITY as Matrix);
      let lineWidth = 1;
      let fillLum = 0;
      let strokeLum = 0;
      let opStart = 0;
      let points: { x: number; y: number }[] = [];
      let segmentsThisPath = 0;
      let pathStart = 0;
      const operands: Token[] = [];

      const addPoint = (x: number, y: number) => {
        points.push(pointTo(ctm, x, y));
      };
      const boxOf = (): PdfRect | null => {
        if (!points.length) return null;
        let x0 = Infinity;
        let y0 = Infinity;
        let x1 = -Infinity;
        let y1 = -Infinity;
        for (const p of points) {
          if (p.x < x0) x0 = p.x;
          if (p.x > x1) x1 = p.x;
          if (p.y < y0) y0 = p.y;
          if (p.y > y1) y1 = p.y;
        }
        return { x0, y0, x1, y1 };
      };
      const numAt = (k: number) => {
        const tok = operands[operands.length - k];
        return tok && tok.kind === 'num' ? tok.value ?? 0 : 0;
      };
      const drop = (from: number, to: number) => {
        if (to > from) edits.push({ start: from, end: to, text: '' });
      };
      const overlapsAny = (rect: PdfRect) =>
        zones.some((zone) => rectOverlap(rect, zone)) ||
        zones.some((zone) => rect.x0 >= zone.x0 && rect.x1 <= zone.x1 && rect.y0 >= zone.y0 && rect.y1 <= zone.y1);

      let i = 0;
      while (true) {
        const tok = readToken(bytes, i);
        if (!tok || tok.end <= i) break;
        const tokStart = tok.start;
        i = tok.end;
        if (tok.kind !== 'op') {
          if (!opStart) opStart = tokStart;
          operands.push(tok);
          if (operands.length > 32) operands.shift();
          continue;
        }
        if (!opStart) opStart = tokStart;

        switch (tok.text) {
          case 'q':
            ctmStack.push(copyMatrix(ctm));
            break;
          case 'Q':
            ctm = ctmStack.pop() ?? copyMatrix(IDENTITY as Matrix);
            break;
          case 'cm': {
            const m: Matrix = [numAt(6), numAt(5), numAt(4), numAt(3), numAt(2), numAt(1)];
            ctm = mul(m, ctm);
            break;
          }
          case 'w':
            lineWidth = numAt(1);
            break;
          case 'G':
            strokeLum = numAt(1);
            break;
          case 'g':
            fillLum = numAt(1);
            break;
          case 'RG':
            strokeLum = (numAt(3) + numAt(2) + numAt(1)) / 3;
            break;
          case 'rg':
            fillLum = (numAt(3) + numAt(2) + numAt(1)) / 3;
            break;
          case 'K':
            strokeLum = 1 - Math.min(1, numAt(4));
            break;
          case 'k':
            fillLum = 1 - Math.min(1, numAt(4));
            break;
          case 'm':
          case 'l':
            addPoint(numAt(2), numAt(1));
            segmentsThisPath += 1;
            break;
          case 'c':
            addPoint(numAt(6), numAt(5));
            addPoint(numAt(4), numAt(3));
            addPoint(numAt(2), numAt(1));
            segmentsThisPath += 1;
            break;
          case 'v':
          case 'y':
            addPoint(numAt(4), numAt(3));
            addPoint(numAt(2), numAt(1));
            segmentsThisPath += 1;
            break;
          case 're': {
            const x = numAt(4);
            const y = numAt(3);
            const w = numAt(2);
            const h = numAt(1);
            addPoint(x, y);
            addPoint(x + w, y);
            addPoint(x + w, y + h);
            addPoint(x, y + h);
            segmentsThisPath += 4;
            break;
          }
          case 'S':
          case 's':
          case 'f':
          case 'F':
          case 'f*':
          case 'B':
          case 'B*':
          case 'b':
          case 'b*':
          case 'n': {
            const rect = boxOf();
            const visible =
              tok.text === 'n'
                ? false
                : tok.text === 'S' || tok.text === 's'
                ? lineWidth > 0.01 && strokeLum < 0.98
                : fillLum < 0.98;
            if (rect && tok.text !== 'n' && (visible || plan.includeHidden !== false) && overlapsAny(rect)) {
              // the whole path (from its first operator to the paint operator)
              // disappears; the surrounding state is untouched because `q`/`Q`
              // pairs are never split by this range
              drop(pathStart, tok.end);
              removedPaths += 1;
            }
            points = [];
            segmentsThisPath = 0;
            pathStart = 0;
            break;
          }
          case 'Do': {
            // only drop XObjects that sit squarely inside the area, and only
            // when they are images (never a form that might also paint text)
            const rect = boxOf() ?? {
              x0: pointTo(ctm, 0, 0).x,
              y0: pointTo(ctm, 0, 0).y,
              x1: pointTo(ctm, 1, 1).x,
              y1: pointTo(ctm, 1, 1).y,
            };
            const nameTok = operands[operands.length - 1];
            const name = nameTok && nameTok.kind === 'name' ? nameTok.text.replace(/^\//, '') : '';
            const list = resources ? doc.context.lookup(resources.get(PDFName.of('XObject')) as PDFRef) : undefined;
            const ref = list instanceof PDFDict && name ? list.get(PDFName.of(name)) : undefined;
            const obj = ref ? doc.context.lookup(ref) : undefined;
            const subtype = obj instanceof PDFStream ? String(obj.dict.get(PDFName.of('Subtype')) ?? '') : '';
            const isForm = subtype.includes('Form');
            if (!isForm) {
              const placed = {
                x0: pointTo(ctm, 0, 0).x,
                y0: pointTo(ctm, 0, 0).y,
                x1: pointTo(ctm, 1, 1).x,
                y1: pointTo(ctm, 1, 1).y,
              };
              const rectPlaced = {
                x0: Math.min(placed.x0, placed.x1),
                y0: Math.min(placed.y0, placed.y1),
                x1: Math.max(placed.x0, placed.x1),
                y1: Math.max(placed.y0, placed.y1),
              };
              const inside = zones.some(
                (zone) =>
                  rectPlaced.x0 >= zone.x0 - 1 &&
                  rectPlaced.x1 <= zone.x1 + 1 &&
                  rectPlaced.y0 >= zone.y0 - 1 &&
                  rectPlaced.y1 <= zone.y1 + 1,
              );
              if (inside) {
                drop(pathStart || opStart, tok.end);
                removedXobjects += 1;
              }
            }
            points = [];
            segmentsThisPath = 0;
            pathStart = 0;
            break;
          }
          case 'BT':
          case 'ET':
            // text is edited by the text engine, never here
            break;
          case 'BI':
            i = skipInlineImage(bytes, i);
            break;
          default:
            break;
        }

        // remember where the next path starts (operators before the first
        // path construction operator belong to the path's operators too)
        if (
          ['m', 'l', 'c', 'v', 'y', 're'].includes(tok.text) &&
          !pathStart
        ) {
          pathStart = opStart;
        }
        if (tok.text === 'q' || tok.text === 'Q' || tok.text === 'cm') {
          pathStart = 0;
        }
        operands.length = 0;
        opStart = 0;
      }

      if (edits.length) {
        const next = applyEditsToBytes(bytes, edits);
        const replacement = doc.context.flateStream(next);
        if (entry.ref) doc.context.assign(entry.ref, replacement);
        else {
          const contents = page.node.Contents();
          const index = entries.indexOf(entry);
          if (contents instanceof PDFArray && index >= 0) {
            contents.set(index, doc.context.register(replacement));
          }
        }
      }
    }
  }

  return { removedPaths, removedXobjects };
}

/** Finds text that repeats in the same spot on many pages (headers, footers, stamps). */
export function repeatedTextAreas(doc: PDFDocument, minPages = 3): { rect: PdfRect; pageCount: number }[] {
  const pages = doc.getPages();
  if (pages.length < minPages) return [];
  const buckets = new Map<string, { rect: PdfRect; pages: Set<number> }>();

  pages.forEach((_page, pageIndex) => {
    const words = wordBoxesForDisplay(doc, pageIndex);
    for (const word of words) {
      const rect = word.rect;
      const h = Math.max(1, rect.y1 - rect.y0);
      const key = [
        Math.round(rect.y0 / Math.max(2, h * 0.5)),
        Math.round(rect.x0 / Math.max(2, h * 0.5)),
        Math.round(rect.x1 - rect.x0),
      ].join(':');
      const existing = buckets.get(key);
      if (existing) {
        existing.pages.add(pageIndex);
        existing.rect = {
          x0: Math.min(existing.rect.x0, rect.x0),
          y0: Math.min(existing.rect.y0, rect.y0),
          x1: Math.max(existing.rect.x1, rect.x1),
          y1: Math.max(existing.rect.y1, rect.y1),
        };
      } else {
        buckets.set(key, { rect: { ...rect }, pages: new Set([pageIndex]) });
      }
    }
  });

  const found = [...buckets.values()]
    .filter((entry) => entry.pages.size >= minPages)
    .map((entry) => ({ rect: entry.rect, pageCount: entry.pages.size }))
    .sort((a, b) => b.pageCount - a.pageCount);

  // A header is a row of words, so glue everything that shares a baseline into
  // one band – otherwise the user would have to click each word separately.
  const bands: { rect: PdfRect; pageCount: number }[] = [];
  for (const entry of found) {
    const h = Math.max(1, entry.rect.y1 - entry.rect.y0);
    const band = bands.find(
      (b) =>
        b.pageCount === entry.pageCount &&
        Math.abs(b.rect.y0 - entry.rect.y0) < h * 0.6 &&
        Math.abs(b.rect.y1 - entry.rect.y1) < h * 0.6,
    );
    if (band) {
      band.rect = {
        x0: Math.min(band.rect.x0, entry.rect.x0),
        y0: Math.min(band.rect.y0, entry.rect.y0),
        x1: Math.max(band.rect.x1, entry.rect.x1),
        y1: Math.max(band.rect.y1, entry.rect.y1),
      };
    } else {
      bands.push({ rect: { ...entry.rect }, pageCount: entry.pageCount });
    }
  }
  return bands.sort((a, b) => b.pageCount - a.pageCount);
}

/* ------------------------------------------------------------------ */
/* public API                                                          */
/* ------------------------------------------------------------------ */

export async function removeTextFromPages(doc: PDFDocument, plans: TextEditPlan[]): Promise<TextEditResult> {
  const pages = doc.getPages();
  const reports: TextEditReport[] = [];
  let totalGlyphs = 0;
  let totalRuns = 0;

  for (const plan of plans) {
    const page = pages[plan.pageIndex];
    if (!page) continue;

    const analysis = analyzePage(doc, page);
    const keep = plan.keepRect;

    // A click is only a few pixels wide. Rather than deleting nothing (or, with
    // a hard pad, deleting the neighbouring word too) it snaps to the word that
    // is nearest to the pointer.
    const words = wordBoxesForDisplay(doc, plan.pageIndex);
    const selections: PdfRect[] = [];
    // near (a.k.a. permanent) zones, converted from displayed to user space
    const pageBox = page.getCropBox();
    const rotation = page.getRotation().angle;
    const nearAreas: PdfRect[] = (plan.near ?? []).map((r) =>
      displayRectToUserSpace(r, rotation, pageBox.width, pageBox.height),
    );
    const orderedSelections = [...(plan.selections ?? [])].sort(
      (a, b) => Math.abs(a.x1 - a.x0) * Math.abs(a.y1 - a.y0) - Math.abs(b.x1 - b.x0) * Math.abs(b.y1 - b.y0),
    );
    for (const sel of orderedSelections) {
      const w = Math.abs(sel.x1 - sel.x0);
      const h = Math.abs(sel.y1 - sel.y0);
      // A tiny box is a click (or an almost-click without drag). Snap it to the
      // whole word under the pointer and stop: the second pass would otherwise
      // hash the snapped box and pick up the neighbouring word.
      if (w <= 14 && h <= 14) {
        const cx = (sel.x0 + sel.x1) / 2;
        const cy = (sel.y0 + sel.y1) / 2;
        let best: TextPickBox | null = null;
        let bestDistance = Infinity;
        for (const word of words) {
          const dx = Math.max(word.rect.x0 - cx, 0, cx - word.rect.x1);
          const dy = Math.max(word.rect.y0 - cy, 0, cy - word.rect.y1);
          const distance = Math.hypot(dx, dy);
          if (distance < bestDistance) {
            bestDistance = distance;
            best = word;
          }
        }
        if (best && bestDistance <= 18) {
          for (const glyphBox of best.userBoxes) selections.push({ ...glyphBox });
        }
        continue;
      }
      // A real drag: always hit whole words, so a sloppy selection never
      // shaves the first letter off the next word.
      for (const word of words) {
        const overlaps =
          word.rect.x0 < Math.max(sel.x0, sel.x1) &&
          word.rect.x1 > Math.min(sel.x0, sel.x1) &&
          word.rect.y0 < Math.max(sel.y0, sel.y1) &&
          word.rect.y1 > Math.min(sel.y0, sel.y1);
        if (!overlaps) continue;
        for (const glyphBox of word.userBoxes) selections.push({ ...glyphBox });
      }
    }

    const shouldRemove = (box: PdfRect): boolean => {
      if (plan.wipeAll) return true;
      for (const sel of selections) {
        if (centreInside(box, sel) || insideArea(box, sel)) return true;
      }
      // "near" areas are used by the permanent picker: a glyph that only partly
      // overlaps the picked box must go too, otherwise leftovers stay readable
      for (const zone of nearAreas) {
        const overlaps = box.x0 < zone.x1 && box.x1 > zone.x0 && box.y0 < zone.y1 && box.y1 > zone.y0;
        if (overlaps) return true;
      }
      if (keep) {
        // a glyph survives only when its *core* (padding removed) sits fully
        // inside the kept rectangle – padding must never keep a cut glyph alive
        if (!(box.x0 >= keep.x0 - 0.5 && box.x1 <= keep.x1 + 0.5 && box.y0 >= keep.y0 - 0.5 && box.y1 <= keep.y1 + 0.5)) {
          return true;
        }
      }
      return false;
    };

    const editsByStream = new Map<number, { start: number; end: number; text: string }[]>();
    let glyphsRemoved = 0;
    let runsTouched = 0;

    for (const run of analysis.runs) {
      if (!run.boxes.length) continue;
      const flags = run.boxes.map(shouldRemove);
      const removed = flags.filter(Boolean).length;
      if (!removed) continue;
      const streamBytes = decodedStream(doc, pageContentEntries(doc, page)[run.stream] ?? {});
      if (!streamBytes) continue;
      const rebuilt = rebuildRun(streamBytes, run, flags);
      if (rebuilt === null) continue;
      const list = editsByStream.get(run.stream) ?? [];
      list.push({ start: run.spanStart, end: run.spanEnd, text: rebuilt });
      editsByStream.set(run.stream, list);
      runsTouched++;
      glyphsRemoved += removed;
    }

    if (editsByStream.size) {
      const entries = pageContentEntries(doc, page);
      for (const [streamIdx, edits] of editsByStream) {
        const entry = entries[streamIdx];
        if (!entry) continue;
        const bytes = decodedStream(doc, entry);
        if (!bytes) continue;
        const next = applyEditsToBytes(bytes, edits);
        const replacement = doc.context.flateStream(next);
        if (entry.ref) {
          doc.context.assign(entry.ref, replacement);
        } else {
          // the content array holds a direct stream: register the new one
          const contents = page.node.Contents();
          if (contents instanceof PDFArray) {
            contents.set(streamIdx, doc.context.register(replacement));
          }
        }
      }
    }

    // verification pass
    const after = analyzePage(doc, page);
    let remaining = 0;
    for (const run of after.runs) {
      for (const box of run.boxes) {
        if (shouldRemove(box)) remaining++;
      }
    }

    reports.push({ pageIndex: plan.pageIndex, glyphsRemoved, runsTouched, remaining });
    totalGlyphs += glyphsRemoved;
    totalRuns += runsTouched;
  }

  return { reports, totalGlyphs, totalRuns, verified: reports.every((r) => r.remaining === 0) };
}

/**
 * Maps a rectangle expressed in the *displayed* page coordinate system
 * (top-left origin, rotation applied – what the user sees in the preview) to
 * PDF default user space, which is what the matcher works in.
 */
export function displayRectToUserSpace(
  rect: { x0: number; y0: number; x1: number; y1: number },
  rotation: number,
  pageWidth: number,
  pageHeight: number,
): PdfRect {
  const rot = ((Math.round(rotation / 90) * 90) % 360 + 360) % 360;
  const width = pageWidth;
  const height = pageHeight;
  const x0 = Math.min(rect.x0, rect.x1);
  const x1 = Math.max(rect.x0, rect.x1);
  const y0 = Math.min(rect.y0, rect.y1);
  const y1 = Math.max(rect.y0, rect.y1);

  if (rot === 90) {
    // displayed x grows along user +y, displayed y grows along user +x
    return { x0: y0, y0: x0, x1: y1, y1: x1 };
  }
  if (rot === 180) {
    return {
      x0: width - x1,
      y0: y1,
      x1: width - x0,
      y1: y0,
    };
  }
  if (rot === 270) {
    return {
      x0: height - y1,
      y0: width - x1,
      x1: height - y0,
      y1: width - x0,
    };
  }
  return { x0, y0: height - y1, x1, y1: height - y0 };
}

/** Size of the page as displayed (rotation applied). */
export function displayedPageSize(rotation: number, pageWidth: number, pageHeight: number) {
  const rot = ((Math.round(rotation / 90) * 90) % 360 + 360) % 360;
  return rot === 90 || rot === 270
    ? { width: pageHeight, height: pageWidth }
    : { width: pageWidth, height: pageHeight };
}

export interface TextRunBox {
  rect: PdfRect;
  /** concatenated glyph codes, useful for debugging */
  size: number;
}

/** Every text box on a page (used for diagnostics and tests). */
export function collectTextBoxes(doc: PDFDocument, pageIndex: number): TextRunBox[] {
  const page = doc.getPages()[pageIndex];
  if (!page) return [];
  const { runs } = analyzePage(doc, page);
  return runs.flatMap((run) => run.boxes.map((rect) => ({ rect, size: run.boxes.length })));
}

/**
 * Glyph boxes of a page, converted to the displayed coordinate system so the
 * UI can render tight, accurate hit-areas for its "pick text" overlay.
 */
export function glyphBoxesForDisplay(
  doc: PDFDocument,
  pageIndex: number,
): {
  rect: PdfRect;
  userRect: PdfRect;
  run: number;
  line: number;
  horizontal: boolean;
  space: boolean;
  spaceWidth: number;
  key: number;
}[] {
  const page = doc.getPages()[pageIndex];
  if (!page) return [];
  const box = page.getCropBox();
  const rotation = page.getRotation().angle;
  const { runs } = analyzePage(doc, page);
  const out: {
    rect: PdfRect;
    userRect: PdfRect;
    run: number;
    line: number;
    horizontal: boolean;
    space: boolean;
    spaceWidth: number;
    key: number;
  }[] = [];
  let key = 0;
  runs.forEach((run, runIndex) => {
    // Does the run's text-space x axis point along the displayed x axis? For a
    // rotated page the axes swap, so compare against the rotated basis.
    const [a, b] = [Math.abs(run.snapshot.tmBefore[0]), Math.abs(run.snapshot.tmBefore[1])];
    const swapped = rotation === 90 || rotation === 270;
    const horizontal = swapped ? b >= a : a >= b;
    run.boxes.forEach((userRect, glyphIndex) => {
      const rect = userSpaceRectToDisplay(userRect, rotation, box.width, box.height);
      out.push({
        userRect,
        rect,
        run: runIndex,
        line: Math.round(run.origin.y * 100),
        horizontal,
        space: run.spaces[glyphIndex] ?? false,
        spaceWidth: run.spaceWidth,
        key: key++,
      });
    });
  });
  return out;
}

/** Inverse of {@link displayRectToUserSpace}. */
export function userSpaceRectToDisplay(rect: PdfRect, rotation: number, pageWidth: number, pageHeight: number): PdfRect {
  const rot = ((Math.round(rotation / 90) * 90) % 360 + 360) % 360;
  const width = pageWidth;
  const height = pageHeight;
  if (rot === 90) {
    // user (x,y) -> display (y, x)
    return { x0: rect.y0, y0: rect.x0, x1: rect.y1, y1: rect.x1 };
  }
  if (rot === 180) {
    return {
      x0: width - rect.x1,
      y0: rect.y0,
      x1: width - rect.x0,
      y1: rect.y1,
    };
  }
  if (rot === 270) {
    return {
      x0: height - rect.y1,
      y0: width - rect.x1,
      x1: height - rect.y0,
      y1: width - rect.x0,
    };
  }
  return {
    x0: rect.x0,
    y0: height - rect.y1,
    x1: rect.x1,
    y1: height - rect.y0,
  };
}


/** Font-size estimate of a glyph (its box height along the reading direction). */
function glyphSizeOf(glyph: { rect: PdfRect; horizontal: boolean }): number {
  const { x0, y0, x1, y1 } = glyph.rect;
  return glyph.horizontal ? y1 - y0 : x1 - x0;
}

/** One clickable text box (a word, or a run of touching glyphs). */
export interface TextPickBox {
  /** box in displayed page space (top-left origin, scale 1) */
  rect: PdfRect;
  /** box in PDF user space – what the extractor deletes */
  userRect: PdfRect;
  /** per-glyph user-space boxes, so hits must be exact glyph hits */
  userBoxes: PdfRect[];
  /** index of the content-stream run the box belongs to */
  run: number;
  /** baseline group inside that run (distinct for rotated lines) */
  line: number;
  /** number of glyphs inside the box */
  glyphs: number;
}

/**
 * Groups glyphs into word-sized boxes. Glyphs are grouped by the run they come
 * from (never by screen geometry, because rotated text advances along the other
 * axis) and merged while they touch, so one click selects one word.
 */
export function wordBoxesForDisplay(doc: PDFDocument, pageIndex: number): TextPickBox[] {
  const glyphs = glyphBoxesForDisplay(doc, pageIndex);
  if (!glyphs.length) return [];

  const groups = new Map<string, typeof glyphs>();
  glyphs.forEach((glyph) => {
    const key = `${glyph.run}:${glyph.line}`;
    const list = groups.get(key);
    if (list) list.push(glyph);
    else groups.set(key, [glyph]);
  });

  const boxes: TextPickBox[] = [];
  for (const list of groups.values()) {
    // reading direction comes from the text matrix, not from the glyph shape
    const alongX = list[0]?.horizontal ?? true;
    const sorted = [...list].sort((a, b) =>
      alongX ? a.userRect.x0 - b.userRect.x0 || a.userRect.y0 - b.userRect.y0
             : a.userRect.y0 - b.userRect.y0 || a.userRect.x0 - b.userRect.x0,
    );

    // A word ends at a whitespace glyph *or* at a gap wider than the current
    // character (some producers justify text with kerning only, no space bytes).
    let current: TextPickBox | null = null;
    let lastEdge = -Infinity;
    const glyphSize = glyphSizeOf(sorted[0]);
    // only gaps clearly wider than a space (justified text without space codes)
    // are treated as word breaks; real spaces are handled above
    // Some producers write words without space glyphs and rely on kerning only.
    // Compare the gap against the font size along the reading direction
    // (box height for horizontal text, box width for rotated text).
    // 0.09em: tighter than a real word gap, wider than ordinary kerning.
    const gapLimit = glyphSize * 0.09;
    for (const glyph of sorted) {
      if (glyph.space) {
        current = null;
        lastEdge = -Infinity;
        continue;
      }
      const core = glyph.rect;
      const gap = (alongX ? core.x0 : core.y0) - lastEdge;
      const split = current !== null && gapLimit > 0 && gap > gapLimit;
      if (current && !split) {
        current.rect = {
          x0: Math.min(current.rect.x0, glyph.rect.x0),
          y0: Math.min(current.rect.y0, glyph.rect.y0),
          x1: Math.max(current.rect.x1, glyph.rect.x1),
          y1: Math.max(current.rect.y1, glyph.rect.y1),
        };
        current.userRect = {
          x0: Math.min(current.userRect.x0, glyph.userRect.x0),
          y0: Math.min(current.userRect.y0, glyph.userRect.y0),
          x1: Math.max(current.userRect.x1, glyph.userRect.x1),
          y1: Math.max(current.userRect.y1, glyph.userRect.y1),
        };
        current.userBoxes.push({ ...glyph.userRect });
        current.glyphs += 1;
        lastEdge = alongX ? core.x1 : core.y1;
        continue;
      }
      current = {
        // 6% of the font size of click padding: enough to reach between two
        // words from either side, small enough to never touch the next word
        rect: {
          x0: glyph.rect.x0 - (alongX ? glyphSize : 0) * 0.06,
          y0: glyph.rect.y0 - (alongX ? 0 : glyphSize) * 0.06,
          x1: glyph.rect.x1 + (alongX ? glyphSize : 0) * 0.06,
          y1: glyph.rect.y1 + (alongX ? 0 : glyphSize) * 0.06,
        },
        userRect: { ...glyph.userRect },
        userBoxes: [{ ...glyph.userRect }],
        run: glyph.run,
        line: glyph.line,
        glyphs: 1,
      };
      boxes.push(current);
      lastEdge = alongX ? core.x1 : core.y1;
    }
  }

  return boxes;
}

/** Counts how many picks a rectangle would remove (used for previews / hints). */
export function glyphsInArea(doc: PDFDocument, pageIndex: number, area: PdfRect): number {
  return wordBoxesForDisplay(doc, pageIndex).filter((box) => {
    const cx = (box.rect.x0 + box.rect.x1) / 2;
    const cy = (box.rect.y0 + box.rect.y1) / 2;
    return cx >= area.x0 && cx <= area.x1 && cy >= area.y0 && cy <= area.y1;
  }).length;
}

export function countTextInAreas(doc: PDFDocument, pageIndex: number, areas: PdfRect[]): number {
  return collectTextBoxes(doc, pageIndex).filter((b) => areas.some((a) => centreInside(b.rect, a))).length;
}

