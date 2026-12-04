/**
 * Minimal, dependency-free PDF content-stream text remover.
 *
 * It walks a page's decoded content streams, tracks the graphics + text state
 * (CTM, text matrix, Td / T* / TL / Tf), and deletes text-showing operators
 * (`Tj`, `TJ`, `'`, `"`) whose glyph origin falls inside a target area.
 *
 * Everything else in the stream is preserved byte-for-byte, so fonts,
 * vectors, images and layout stay untouched.
 */
import { PDFArray, PDFDocument, PDFRawStream, PDFRef, PDFStream, decodePDFRawStream } from 'pdf-lib';
import type { PDFPage } from 'pdf-lib';

export interface PdfRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export interface Origin {
  x: number;
  y: number;
}

export interface TextRemovalTarget {
  /** Baseline origins (PDF user space) of the runs that must disappear. */
  origins?: Origin[];
  /** Areas (PDF user space) that must not contain any text any more. */
  rects?: PdfRect[];
  /** When true, text inside `rects` is kept and everything outside is removed. */
  outside?: boolean;
  /** Extra slack in points when matching origins (default 1.2). */
  tolerance?: number;
}

type Matrix = [number, number, number, number, number, number];

interface GraphicsState {
  ctm: Matrix;
  fontSize: number;
  leading: number;
}

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];

const isWhite = (c: number) =>
  c === 0 || c === 9 || c === 10 || c === 12 || c === 13 || c === 32;

const isDelim = (c: number) =>
  c === 0x28 || // (
  c === 0x29 || // )
  c === 0x3c || // <
  c === 0x3e || // >
  c === 0x5b || // [
  c === 0x5d || // ]
  c === 0x7b || // {
  c === 0x7d || // }
  c === 0x2f || // /
  c === 0x25; // %

const latin1 = (bytes: Uint8Array, start: number, end: number) => {
  let out = '';
  for (let i = start; i < end; i++) out += String.fromCharCode(bytes[i]);
  return out;
};

interface Token {
  start: number;
  end: number;
  kind: 'value' | 'op';
  text?: string;
}

/** Skip a `( ... )` literal string, honouring escapes + nesting. */
function skipLiteralString(bytes: Uint8Array, i: number): number {
  const n = bytes.length;
  i++;
  let depth = 1;
  while (i < n && depth > 0) {
    const ch = bytes[i];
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

/** Skip an inline image (`BI … ID <bytes> EI`). */
function skipInlineImage(bytes: Uint8Array, i: number): number {
  const n = bytes.length;
  // find the ID keyword
  while (i < n) {
    const c = bytes[i];
    if (c === 0x49 && bytes[i + 1] === 0x44 && isWhite(bytes[i - 1] ?? 32) && isWhite(bytes[i + 2] ?? 32)) {
      i += 3;
      break;
    }
    if (c === 0x28) {
      i = skipLiteralString(bytes, i);
      continue;
    }
    i++;
  }
  // find EI surrounded by whitespace / delimiters
  while (i < n) {
    if (bytes[i] === 0x45 && bytes[i + 1] === 0x49) {
      const before = bytes[i - 1];
      const after = bytes[i + 2];
      if (before !== undefined && isWhite(before) && (after === undefined || isWhite(after) || isDelim(after))) {
        return i + 2;
      }
    }
    i++;
  }
  return n;
}

function readToken(bytes: Uint8Array, from: number): Token | null {
  const n = bytes.length;
  let i = from;
  while (i < n && isWhite(bytes[i])) i++;
  if (i >= n) return null;
  const start = i;
  const c = bytes[i];

  // comment
  if (c === 0x25) {
    while (i < n && bytes[i] !== 10 && bytes[i] !== 13) i++;
    return { start, end: i, kind: 'value' };
  }
  if (c === 0x28) return { start, end: skipLiteralString(bytes, i), kind: 'value' };

  if (c === 0x3c) {
    // dictionary
    if (bytes[i + 1] === 0x3c) {
      i += 2;
      let depth = 1;
      while (i < n && depth > 0) {
        const ch = bytes[i];
        if (ch === 0x28) {
          i = skipLiteralString(bytes, i);
          continue;
        }
        if (ch === 0x3c && bytes[i + 1] === 0x3c) {
          depth++;
          i += 2;
          continue;
        }
        if (ch === 0x3e && bytes[i + 1] === 0x3e) {
          depth--;
          i += 2;
          continue;
        }
        i++;
      }
      return { start, end: i, kind: 'value' };
    }
    // hex string
    i++;
    while (i < n && bytes[i] !== 0x3e) i++;
    if (i < n) i++;
    return { start, end: i, kind: 'value' };
  }

  if (c === 0x5b) {
    // array
    i++;
    let depth = 1;
    while (i < n && depth > 0) {
      const ch = bytes[i];
      if (ch === 0x28) {
        i = skipLiteralString(bytes, i);
        continue;
      }
      if (ch === 0x25) {
        while (i < n && bytes[i] !== 10 && bytes[i] !== 13) i++;
        continue;
      }
      if (ch === 0x5b) {
        depth++;
        i++;
        continue;
      }
      if (ch === 0x5d) {
        depth--;
        i++;
        continue;
      }
      if (ch === 0x3c) {
        if (bytes[i + 1] === 0x3c) {
          i += 2;
          let d2 = 1;
          while (i < n && d2 > 0) {
            if (bytes[i] === 0x3c && bytes[i + 1] === 0x3c) {
              d2++;
              i += 2;
              continue;
            }
            if (bytes[i] === 0x3e && bytes[i + 1] === 0x3e) {
              d2--;
              i += 2;
              continue;
            }
            i++;
          }
          continue;
        }
        i++;
        while (i < n && bytes[i] !== 0x3e) i++;
        if (i < n) i++;
        continue;
      }
      i++;
    }
    return { start, end: i, kind: 'value' };
  }

  if (c === 0x2f) {
    // name
    i++;
    while (i < n && !isWhite(bytes[i]) && !isDelim(bytes[i])) i++;
    return { start, end: i, kind: 'value' };
  }

  if (c === 0x5d || c === 0x3e || c === 0x7b || c === 0x7d) {
    i++;
    return { start, end: i, kind: 'value' };
  }

  while (i < n && !isWhite(bytes[i]) && !isDelim(bytes[i])) i++;
  if (i === start) {
    i++;
    return { start, end: i, kind: 'value' };
  }
  const text = latin1(bytes, start, i);
  if (
    /^[+-]?(\d+\.?\d*|\.\d+)$/.test(text) ||
    text === 'true' ||
    text === 'false' ||
    text === 'null' ||
    text === 'R'
  ) {
    return { start, end: i, kind: 'value' };
  }
  return { start, end: i, kind: 'op', text };
}

const num = (bytes: Uint8Array, tok: Token | undefined): number => {
  if (!tok) return 0;
  const v = parseFloat(latin1(bytes, tok.start, tok.end));
  return Number.isFinite(v) ? v : 0;
};

/** apply `m1` first, then `m2` */
function concat(m1: Matrix, m2: Matrix): Matrix {
  return [
    m1[0] * m2[0] + m1[1] * m2[2],
    m1[0] * m2[1] + m1[1] * m2[3],
    m1[2] * m2[0] + m1[3] * m2[2],
    m1[2] * m2[1] + m1[3] * m2[3],
    m1[4] * m2[0] + m1[5] * m2[2] + m2[4],
    m1[4] * m2[1] + m1[5] * m2[3] + m2[5],
  ];
}

function translate(tx: number, ty: number, m: Matrix): Matrix {
  return [m[0], m[1], m[2], m[3], tx * m[0] + ty * m[2] + m[4], tx * m[1] + ty * m[3] + m[5]];
}

function pointFrom(m: Matrix, x: number, y: number): Origin {
  return { x: x * m[0] + y * m[2] + m[4], y: x * m[1] + y * m[3] + m[5] };
}

interface Edit {
  start: number;
  end: number;
  text?: string;
}

interface StreamResult {
  out: Uint8Array;
  removed: number;
}

/**
 * Rewrites one content stream, deleting the targeted text-showing operators.
 * The text/graphics state object is mutated so it can be carried across the
 * multiple content streams that make up a single page.
 */
function rewriteContentStream(
  bytes: Uint8Array,
  state: { gs: GraphicsState; stack: GraphicsState[]; tm: Matrix; tlm: Matrix },
  isTarget: (origin: Origin, fontSize: number) => boolean,
): StreamResult {
  const edits: Edit[] = [];
  const operands: Token[] = [];
  let removed = 0;
  let i = 0;

  const showText = (tok: Token, replacement: (() => string) | null) => {
    const origin = pointFrom(concat(state.tm, state.gs.ctm), 0, 0);
    if (isTarget(origin, state.gs.fontSize)) {
      removed++;
      edits.push({ start: tok.start, end: tok.end, text: replacement ? replacement() : '' });
    }
  };

  while (true) {
    const tok = readToken(bytes, i);
    if (!tok) break;
    i = tok.end;

    if (tok.kind === 'value') {
      operands.push(tok);
      if (operands.length > 40) operands.shift();
      continue;
    }

    const op = tok.text!;

    switch (op) {
      case 'BI':
        i = skipInlineImage(bytes, i);
        operands.length = 0;
        break;
      case 'q':
        state.stack.push({
          ctm: [...state.gs.ctm] as Matrix,
          fontSize: state.gs.fontSize,
          leading: state.gs.leading,
        });
        if (state.stack.length > 200) state.stack.shift();
        operands.length = 0;
        break;
      case 'Q': {
        const prev = state.stack.pop();
        if (prev) state.gs = prev;
        operands.length = 0;
        break;
      }
      case 'cm': {
        const n = operands.length;
        const m: Matrix = [
          num(bytes, operands[n - 6]),
          num(bytes, operands[n - 5]),
          num(bytes, operands[n - 4]),
          num(bytes, operands[n - 3]),
          num(bytes, operands[n - 2]),
          num(bytes, operands[n - 1]),
        ];
        state.gs.ctm = concat(m, state.gs.ctm);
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
        const n = operands.length;
        const m: Matrix = [
          num(bytes, operands[n - 6]),
          num(bytes, operands[n - 5]),
          num(bytes, operands[n - 4]),
          num(bytes, operands[n - 3]),
          num(bytes, operands[n - 2]),
          num(bytes, operands[n - 1]),
        ];
        state.tm = m;
        state.tlm = [...m] as Matrix;
        operands.length = 0;
        break;
      }
      case 'Td':
      case 'TD': {
        const n = operands.length;
        const tx = num(bytes, operands[n - 2]);
        const ty = num(bytes, operands[n - 1]);
        if (op === 'TD') state.gs.leading = -ty;
        state.tlm = translate(tx, ty, state.tlm);
        state.tm = [...state.tlm] as Matrix;
        operands.length = 0;
        break;
      }
      case 'T*':
        state.tlm = translate(0, -state.gs.leading, state.tlm);
        state.tm = [...state.tlm] as Matrix;
        operands.length = 0;
        break;
      case 'TL': {
        const n = operands.length;
        state.gs.leading = num(bytes, operands[n - 1]);
        operands.length = 0;
        break;
      }
      case 'Tf': {
        const n = operands.length;
        state.gs.fontSize = Math.abs(num(bytes, operands[n - 1]));
        operands.length = 0;
        break;
      }
      case 'Tj':
        showText(tok, null);
        operands.length = 0;
        break;
      case 'TJ':
        showText(tok, null);
        operands.length = 0;
        break;
      case "'": {
        // move to the next line, then show text
        const tl = state.gs.leading;
        state.tlm = translate(0, -tl, state.tlm);
        state.tm = [...state.tlm] as Matrix;
        showText(tok, () => `T*`);
        operands.length = 0;
        break;
      }
      case '"': {
        const n = operands.length;
        const aw = num(bytes, operands[n - 3]);
        const ac = num(bytes, operands[n - 2]);
        const tl = state.gs.leading;
        state.tlm = translate(0, -tl, state.tlm);
        state.tm = [...state.tlm] as Matrix;
        showText(tok, () => `${aw} Tw ${ac} Tc T*`);
        operands.length = 0;
        break;
      }
      default:
        operands.length = 0;
        break;
    }
  }

  if (!edits.length) return { out: bytes, removed };

  // Rebuild the stream with the deleted / replaced ranges.
  edits.sort((a, b) => a.start - b.start);
  const chunks: Uint8Array[] = [];
  let cursor = 0;
  for (const edit of edits) {
    if (edit.start < cursor) continue;
    if (edit.start > cursor) chunks.push(bytes.subarray(cursor, edit.start));
    if (edit.text) {
      const enc = new Uint8Array(edit.text.length);
      for (let k = 0; k < edit.text.length; k++) enc[k] = edit.text.charCodeAt(k) & 0xff;
      chunks.push(enc);
    }
    cursor = edit.end;
  }
  if (cursor < bytes.length) chunks.push(bytes.subarray(cursor, bytes.length));

  const total = chunks.reduce((acc, c) => acc + c.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return { out, removed };
}

/**
 * Deletes every text-showing operator on `page` whose origin matches
 * `target.origins` (within tolerance) or falls inside one of `target.rects`.
 *
 * Returns the number of text runs that were actually removed.
 */
export function removeTextFromPage(
  doc: PDFDocument,
  page: PDFPage,
  target: TextRemovalTarget,
): { removed: number; streams: number } {
  const tolerance = target.tolerance ?? 1.4;
  const origins = target.origins ?? [];
  const rects = target.rects ?? [];
  const outside = Boolean(target.outside) && rects.length > 0;

  const isTarget = (origin: Origin, fontSize: number) => {
    for (const o of origins) {
      if (Math.abs(o.x - origin.x) <= tolerance && Math.abs(o.y - origin.y) <= tolerance) return true;
    }
    if (!rects.length) return false;
    const pad = Math.max(0.25, Math.min(1.5, fontSize * 0.08));
    let inside = false;
    for (const r of rects) {
      if (
        origin.x >= r.x0 - pad &&
        origin.x <= r.x1 + pad &&
        origin.y >= r.y0 - pad &&
        origin.y <= r.y1 + pad
      ) {
        inside = true;
        break;
      }
    }
    return outside ? !inside : inside;
  };

  page.node.normalize();
  const contents = page.node.Contents();
  const entries: (PDFRef | PDFStream)[] = [];
  if (contents instanceof PDFArray) {
    for (let i = 0; i < contents.size(); i++) {
      const entry = contents.get(i);
      if (entry) entries.push(entry as PDFRef | PDFStream);
    }
  } else if (contents) {
    entries.push(contents as PDFRef | PDFStream);
  }

  const state = {
    gs: { ctm: [...IDENTITY] as Matrix, fontSize: 12, leading: 0 } as GraphicsState,
    stack: [] as GraphicsState[],
    tm: [...IDENTITY] as Matrix,
    tlm: [...IDENTITY] as Matrix,
  };

  let removed = 0;
  let streams = 0;

  for (let idx = 0; idx < entries.length; idx++) {
    const entry = entries[idx];
    const isRef = entry instanceof PDFRef;
    const obj = isRef ? doc.context.lookup(entry as PDFRef) : entry;

    // pdf-lib parses content streams into PDFContentStream (decoded operators);
    // re-serialise those before rewriting the bytes.
    let decoded: Uint8Array | null = null;
    if (obj instanceof PDFRawStream) {
      try {
        decoded = decodePDFRawStream(obj).decode();
      } catch {
        decoded = null;
      }
    } else if (obj instanceof PDFStream) {
      try {
        const text = (obj as PDFStream).getContentsString();
        decoded = new Uint8Array(text.length);
        for (let i = 0; i < text.length; i++) decoded[i] = text.charCodeAt(i) & 0xff;
      } catch {
        decoded = null;
      }
    }
    if (!decoded) continue;

    const result = rewriteContentStream(decoded, state, isTarget);
    streams++;
    if (result.removed === 0) continue;
    removed += result.removed;

    const replacement = doc.context.flateStream(result.out);
    if (isRef) {
      doc.context.assign(entry as PDFRef, replacement);
    } else if (contents instanceof PDFArray) {
      const newRef = doc.context.register(replacement);
      contents.set(idx, newRef);
    }
  }

  return { removed, streams };
}
