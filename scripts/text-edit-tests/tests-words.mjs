import { build } from 'esbuild';
import { PDFDocument, StandardFonts, degrees, rgb } from 'pdf-lib';
import fs from 'fs';
await build({ entryPoints: ['src/utils/pdfTextEdit.ts'], bundle: true, format: 'esm', outfile: 'scripts/text-edit-tests/.tmp_textedit.mjs', platform: 'node', external: ['pdf-lib','@pdf-lib/standard-fonts'], logLevel: 'error' });
const mod = await import('./.tmp_textedit.mjs?v=' + Date.now());

const pass = [], fail = [];
const check = (n, c, e = '') => (c ? pass : fail).push(`${n}${e ? ' :: ' + e : ''}`);

// 1. words, not characters
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([400, 200]);
  p.drawText('one two three', { x: 40, y: 120, size: 16, font: f });
  const bytes = await doc.save();
  const d = await PDFDocument.load(bytes);
  const boxes = mod.wordBoxesForDisplay(d, 0);
  check('words: 3 boxes for 3 words', boxes.length === 3, JSON.stringify(boxes.map(b => [b.rect.x0.toFixed(0), b.rect.x1.toFixed(0)])));
  // click the middle word
  const mid = boxes[1];
  const out = await PDFDocument.load(bytes);
  const res = await mod.removeTextFromPages(out, [{ pageIndex: 0, selections: [mid.rect] }]);
  const after = mod.wordBoxesForDisplay(out, 0);
  check('words: middle word removed', after.length === 2, `${after.length} left`);
  check('words: verified', res.verified, JSON.stringify(res.reports));
  check('words: kept spacing', after[0].rect.x1 < mid.rect.x0 && after[1].rect.x0 > mid.rect.x1,
    JSON.stringify([after[0].rect, after[1].rect]));
}

// 2. clicking between two words removes exactly one
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([400, 200]);
  p.drawText('alpha beta gamma', { x: 40, y: 120, size: 16, font: f });
  const bytes = await doc.save();
  const d = await PDFDocument.load(bytes);
  const boxes = mod.wordBoxesForDisplay(d, 0);
  // a real click (2x2 pt) on the second word removes exactly that word
  const clickX = (boxes[1].rect.x0 + boxes[1].rect.x1) / 2;
  const clickY = (boxes[1].rect.y0 + boxes[1].rect.y1) / 2;
  const res = await mod.removeTextFromPages(d, [
    { pageIndex: 0, selections: [{ x0: clickX - 1, y0: clickY - 1, x1: clickX + 1, y1: clickY + 1 }] },
  ]);
  check('click: removes one word', res.totalGlyphs === 4, JSON.stringify(res.reports));
  check('click: verified', res.verified);
  const left = mod.wordBoxesForDisplay(d, 0);
  check('click: 2 words left', left.length === 2, JSON.stringify(left.map((b) => b.rect.x0.toFixed(0))));
}

// 3. tiny drag inside a word removes the whole word
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.TimesRoman);
  const p = doc.addPage([400, 200]);
  p.drawText('select whole word', { x: 40, y: 100, size: 20, font: f });
  const bytes = await doc.save();
  const d = await PDFDocument.load(bytes);
  const boxes = mod.wordBoxesForDisplay(d, 0);
  const second = boxes[1];
  const res = await mod.removeTextFromPages(d, [{
    pageIndex: 0,
    selections: [{ x0: second.rect.x0 + 4, y0: second.rect.y0 + 4, x1: second.rect.x0 + 8, y1: second.rect.y0 + 9 }],
  }]);
  check('small drag: whole word', res.totalGlyphs === second.glyphs, `${res.totalGlyphs} vs ${second.glyphs}`);
  check('small drag: verified', res.verified);
}

// 4. words on a rotated page stay separate lines
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([400, 600]);
  p.setRotation(degrees(90));
  p.drawText('first line here', { x: 60, y: 500, size: 14, font: f });
  p.drawText('second line here', { x: 60, y: 300, size: 14, font: f });
  const bytes = await doc.save();
  const d = await PDFDocument.load(bytes);
  const boxes = mod.wordBoxesForDisplay(d, 0);
  const lines = new Set(boxes.map((b) => b.line));
  check('rotated: words split by line', lines.size === 2, JSON.stringify([...lines]));
  check('rotated: 6 words', boxes.length === 6, String(boxes.length));
  const lineList = [...lines].sort((a, b) => a - b);
  const target = boxes.filter((b) => b.line === lineList[0])[1] ?? boxes[1];
  const res = await mod.removeTextFromPages(d, [{ pageIndex: 0, selections: [target.rect] }]);
  const left = mod.wordBoxesForDisplay(d, 0);
  check('rotated: 5 words left', left.length === 5, String(left.length));
  check('rotated: verified', res.verified, JSON.stringify(res.reports));
}

// 5. coloured + small text (8pt) still hit
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([300, 150]);
  p.drawText('tiny label', { x: 20, y: 100, size: 8, font: f, color: rgb(0.4, 0.4, 0.4) });
  const bytes = await doc.save();
  const d = await PDFDocument.load(bytes);
  const boxes = mod.wordBoxesForDisplay(d, 0);
  check('small text: 2 words', boxes.length === 2, String(boxes.length));
  const res = await mod.removeTextFromPages(d, [{ pageIndex: 0, selections: [boxes[0].rect] }]);
  check('small text: label removed', res.totalGlyphs === 4 && res.verified, JSON.stringify(res.reports));
}

// 6. glyphsInArea helper
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([400, 200]);
  p.drawText('count these words', { x: 40, y: 100, size: 16, font: f });
  const bytes = await doc.save();
  const d = await PDFDocument.load(bytes);
  const boxes = mod.wordBoxesForDisplay(d, 0);
  const span = { x0: boxes[0].rect.x0, y0: boxes[0].rect.y0, x1: boxes[1].rect.x1, y1: boxes[0].rect.y1 };
  check('glyphsInArea: two words', mod.glyphsInArea(d, 0, span) === 2, String(mod.glyphsInArea(d, 0, span)));
}

console.log('\nPASS (' + pass.length + ')');
for (const p of pass) console.log('  ✔ ' + p);
if (fail.length) { console.log('\nFAIL (' + fail.length + ')'); for (const f of fail) console.log('  ✘ ' + f); process.exitCode = 1; }
