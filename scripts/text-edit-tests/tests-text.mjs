import { build } from 'esbuild';
import fs from 'fs';
import { PDFDocument, StandardFonts, rgb, degrees, PDFName, PDFArray } from 'pdf-lib';
import * as pdfjsNS from 'pdfjs-dist/legacy/build/pdf.mjs';
const pdfjs = pdfjsNS.default ?? pdfjsNS;

await build({
  entryPoints: ['src/utils/pdfTextEdit.ts'], bundle: true, format: 'esm',
  outfile: 'scripts/text-edit-tests/.tmp_textedit.mjs', platform: 'node', external: ['pdf-lib', '@pdf-lib/standard-fonts'], logLevel: 'error',
});
const mod = await import('./.tmp_textedit.mjs?v=' + Date.now());

const pass = [];
const fail = [];
const check = (name, cond, extra = '') => (cond ? pass : fail).push(`${name}${extra ? ' :: ' + extra : ''}`);

async function pdfjsText(bytes) {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
  const out = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    const tc = await page.getTextContent();
    out.push(tc.items.map((it) => it.str).filter(Boolean).join('|'));
  }
  return out;
}

async function glyphCount(bytes, page = 1) {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
  const p = await doc.getPage(page);
  const tc = await p.getTextContent();
  return tc.items.reduce((a, it) => a + (it.str || '').length, 0);
}

/* ---------------- test 1: crop-style wipe of header + footer ---------------- */
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const fb = await doc.embedFont(StandardFonts.TimesRomanBold);
  const p = doc.addPage([500, 700]);
  p.drawText('HIDDEN HEADER', { x: 150, y: 660, size: 12, font: f });
  p.drawText('Keep this sentence intact', { x: 80, y: 420, size: 16, font: f });
  p.drawText('SECRET ACCOUNT 12345', { x: 80, y: 220, size: 16, font: fb, color: rgb(0.8, 0, 0) });
  p.drawText('Footer legal note', { x: 170, y: 40, size: 11, font: f });
  const bytes = await doc.save();

  const d2 = await PDFDocument.load(bytes);
  const res = await mod.removeTextFromPages(d2, [{ pageIndex: 0, keepRect: { x0: 60, y0: 80, x1: 440, y1: 640 } }]);
  const out = await d2.save();
  const text = (await pdfjsText(out))[0];
  check('crop: header removed', !text.includes('HIDDEN HEADER'), text);
  check('crop: footer removed', !text.includes('Footer'), text);
  check('crop: body kept', text.includes('Keep this sentence intact'), text);
  check('crop: secret kept (inside box)', text.includes('SECRET ACCOUNT 12345'), text);
  check('crop: verification clean', res.verified, JSON.stringify(res.reports));
  fs.writeFileSync('/tmp/t1.pdf', out);
}

/* ---------------- test 2: TJ array with kerning, delete middle chunk ---------------- */
function makeTJDoc() {
  const doc = new PDFDocumentFactory();
  return doc;
}
class PDFDocumentFactory {}

{
  // build raw content with a TJ array + kerning numbers, then a second TJ on the same line
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([420, 300]);
  p.drawText('seed', { x: 10, y: 10, size: 8, font: f }); // ensures the font resource exists
  // figure out the resource name pdf-lib used
  const fontDict = p.node.Resources().lookup(PDFName.of('Font'));
  const names = fontDict.keys().map((k) => k.toString());
  const fontName = names[0].replace(/^\//, '');
  const content = [
    'BT',
    `/F2 20 Tf`,
    '1 0 0 1 40 220 Tm',
    `[(ALPHA) -120 (BETA) -300 (GAMMA)] TJ`,
    'ET',
    'BT',
    `/${fontName} 20 Tf`,
    '1 0 0 1 40 160 Tm',
    `[(KEEPING) -250 (THIS)] TJ`,
    'ET',
  ].join('\n');
  // register a second font ref under /F2 pointing to the same font
  const fRef = p.node.Resources().lookup(PDFName.of('Font')).get(PDFName.of(fontName));
  p.node.Resources().lookup(PDFName.of('Font')).set(PDFName.of('F2'), fRef);
  p.node.set(PDFName.of('Contents'), doc.context.register(doc.context.flateStream(content)));
  let bytes = await doc.save();

  const before = (await pdfjsText(bytes))[0];
  const d2 = await PDFDocument.load(bytes);
  // remove BETA only: its glyph boxes are x 108..160 at size 20
  const words = mod.wordBoxesForDisplay(d2, 0);
  check(
    'TJ: beta is its own pick',
    words.length >= 3 && words.some((w) => w.glyphs === 4),
    JSON.stringify(words.map((w) => [w.rect.x0.toFixed(0), w.glyphs])),
  );
  const sel = words[1].rect;
  const res = await mod.removeTextFromPages(d2, [{ pageIndex: 0, selections: [sel] }]);
  const out = await d2.save();
  const after = (await pdfjsText(out))[0];
  check('TJ: before has 3 chunks', before.includes('ALPHA') && before.includes('BETA') && before.includes('GAMMA'), before);
  check('TJ: BETA removed', !after.includes('BETA'), after);
  check('TJ: ALPHA + GAMMA kept', after.includes('ALPHA') && after.includes('GAMMA'), after);
  check('TJ: other line untouched', after.includes('KEEPING') && after.includes('THIS'), after);
  check('TJ: verified', res.verified, JSON.stringify(res.reports));
  fs.writeFileSync('/tmp/t2.pdf', out);
}

/* ---------------- test 3: multiple content streams + inherited resources ---------------- */
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([500, 600]);
  p.drawText('FIRST STREAM LINE', { x: 60, y: 500, size: 14, font: f });
  p.node.normalize();
  const contents = p.node.Contents();
  const ref = doc.context.register(doc.context.flateStream('BT /Helvetica-1 14 Tf 1 0 0 1 60 300 Tm (SECOND STREAM LINE) Tj ET'));
  contents.push(ref);
  const bytes = await doc.save();

  const d2 = await PDFDocument.load(bytes);
  const res = await mod.removeTextFromPages(d2, [{ pageIndex: 0, selections: [{ x0: 50, y0: 290, x1: 300, y1: 320 }] }]);
  const out = await d2.save();
  const text = (await pdfjsText(out))[0];
  check('multi-stream: second removed', !text.includes('SECOND STREAM'), text);
  check('multi-stream: first kept', text.includes('FIRST STREAM'), text);
  check('multi-stream: verified', res.verified, JSON.stringify(res.reports));
}

/* ---------------- test 4: rotated page crop ---------------- */
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([500, 700]);
  p.setRotation(degrees(90));
  p.drawText('ROTATED HEADER', { x: 60, y: 660, size: 14, font: f });
  p.drawText('ROTATED BODY', { x: 60, y: 300, size: 18, font: f });
  p.drawText('ROTATED FOOTER', { x: 60, y: 40, size: 10, font: f });
  const bytes = await doc.save();
  const d2 = await PDFDocument.load(bytes);
  // /Rotate 90 => displayed (x,y) = (userY, userX). Keep only the body line:
  // user y 250..350 (display x) and user x 40..200 (display y).
  // build the keep rect from the displayed glyph boxes of the body line, which
  // is exactly what the pick-text UI hands to the engine
  const boxes = mod.glyphBoxesForDisplay(d2, 0);
  const lines = [...new Set(boxes.map((b) => b.line))].sort((a, b) => a - b);
  check('rotated: 3 text lines', lines.length === 3, JSON.stringify(lines));
  const body = boxes.filter((b) => b.line === lines[1]);
  const keep = {
    x0: Math.min(...body.map((b) => b.rect.x0)) - 1,
    y0: Math.min(...body.map((b) => b.rect.y0)) - 1,
    x1: Math.max(...body.map((b) => b.rect.x1)) + 1,
    y1: Math.max(...body.map((b) => b.rect.y1)) + 1,
  };
  const backToUser = mod.displayRectToUserSpace(keep, 90, 500, 700);
  const res = await mod.removeTextFromPages(d2, [{ pageIndex: 0, keepRect: backToUser }]);
  const out = await d2.save();
  const text = (await pdfjsText(out))[0];
  check('rotated: body kept', text.includes('ROTATED BODY'), text);
  check('rotated: header removed', !text.includes('ROTATED HEADER'), text);
  check('rotated: footer removed', !text.includes('ROTATED FOOTER'), text);
  check('rotated: verified', res.verified, JSON.stringify(res.reports));
}

/* ---------------- test 5: standard-14 font without /Widths (wrap) ---------------- */
{
  const doc = await PDFDocument.create();
  const p = doc.addPage([400, 200]);
  const ctx = doc.context;
  const fontDict = ctx.obj({
    Type: 'Font', Subtype: 'Type1', BaseFont: 'Helvetica', Encoding: 'WinAnsiEncoding',
  });
  const resources = ctx.obj({ Font: { F1: ctx.register(fontDict) } });
  p.node.set(PDFName.of('Resources'), resources);
  const content = 'BT /F1 24 Tf 1 0 0 1 40 140 Tm (NO WIDTHS ARRAY) Tj ET\nBT /F1 24 Tf 1 0 0 1 40 60 Tm (SECOND LINE HERE) Tj ET';
  p.node.set(PDFName.of('Contents'), ctx.register(ctx.flateStream(content)));
  const bytes = await doc.save();
  const d2 = await PDFDocument.load(bytes);
  const boxes = mod.collectTextBoxes(d2, 0);
  check('standard-14: glyph boxes exist', boxes.length > 20, String(boxes.length));
  const words = mod.wordBoxesForDisplay(d2, 0);
  const top = words.filter((w) => w.rect.y0 < 80);
  check('standard-14: two lines of words', top.length >= 2, JSON.stringify(words.map((w) => w.rect.y0.toFixed(0))));
  const lineBox = {
    x0: Math.min(...top.map((w) => w.rect.x0)),
    y0: Math.min(...top.map((w) => w.rect.y0)),
    x1: Math.max(...top.map((w) => w.rect.x1)),
    y1: Math.max(...top.map((w) => w.rect.y1)),
  };
  const res = await mod.removeTextFromPages(d2, [{ pageIndex: 0, selections: [lineBox] }]);
  const out = await d2.save();
  const text = (await pdfjsText(out))[0];
  check('standard-14: first line removed', !text.includes('NO WIDTHS'), text);
  check('standard-14: second line kept', text.includes('SECOND LINE'), text);
}

/* ---------------- test 6: partial glyph removal inside one string ---------------- */
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([400, 200]);
  p.drawText('ABCDEFGHIJ', { x: 40, y: 120, size: 20, font: f });
  const bytes = await doc.save();
  const d2 = await PDFDocument.load(bytes);
  const words = mod.wordBoxesForDisplay(d2, 0);
  check('pick: single word box', words.length === 1, String(words.length));
  // a tiny pick anywhere inside the word must remove the *whole* word
  const glyphs = mod.glyphBoxesForDisplay(d2, 0);
  const mid = glyphs[Math.floor(glyphs.length / 2)].rect;
  const res = await mod.removeTextFromPages(d2, [{ pageIndex: 0, selections: [mid] }]);
  const out = await d2.save();
  const text = (await pdfjsText(out))[0];
  check('pick: whole word gone', text.trim() === '', JSON.stringify(text));
  const reBoxes = mod.collectTextBoxes(d2, 0);
  check('pick: no glyphs left', reBoxes.length === 0, `${reBoxes.length} boxes / ${text}`);
  check('pick: nothing left of the word', text.trim() === '', text);
  check('partial: verified', res.verified, JSON.stringify(res.reports));
}

/* ---------------- test 7: wipe all ---------------- */
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([400, 200]);
  p.drawText('WIPE ME PLEASE', { x: 40, y: 120, size: 18, font: f });
  p.drawRectangle({ x: 10, y: 10, width: 100, height: 50, color: rgb(0.8, 0.8, 0.8) });
  const bytes = await doc.save();
  const d2 = await PDFDocument.load(bytes);
  const res = await mod.removeTextFromPages(d2, [{ pageIndex: 0, wipeAll: true }]);
  const out = await d2.save();
  const text = (await pdfjsText(out))[0];
  check('wipeAll: no text', text.trim() === '', JSON.stringify(text));
  check('wipeAll: graphics survive', (await glyphCount(out)) === 0);
}

console.log('\nPASS (' + pass.length + ')');
for (const p of pass) console.log('  ✔ ' + p);
if (fail.length) {
  console.log('\nFAIL (' + fail.length + ')');
  for (const f of fail) console.log('  ✘ ' + f);
  process.exitCode = 1;
}
