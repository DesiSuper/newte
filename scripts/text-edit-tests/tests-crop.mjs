// End-to-end test of the crop + pick-text pipeline exactly as the UI calls it.
import { build } from 'esbuild';
import fs from 'fs';
import { PDFDocument, StandardFonts, rgb, degrees } from 'pdf-lib';
import * as pdfjsNS from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createCanvas, GlobalFonts } from '@napi-rs/canvas';
globalThis.document = { createElement: (tag) => (tag === 'canvas' ? createCanvas(1, 1) : {}) };
globalThis.canvas = createCanvas(1, 1);
if (typeof globalThis.HTMLCanvasElement === 'undefined') globalThis.HTMLCanvasElement = class {};
if (!globalThis.CanvasRenderingContext2D) globalThis.CanvasRenderingContext2D = class {};
void GlobalFonts;
const pdfjs = pdfjsNS.default ?? pdfjsNS;

// pdfCrop imports react-pdf -> stub it with a pdf.js worker-less shim
await build({
  entryPoints: ['src/utils/pdfCrop.ts'],
  bundle: true, format: 'esm', outfile: 'scripts/text-edit-tests/.tmp_crop.mjs', platform: 'node',
  external: [],
  alias: { 'react-pdf': './scripts/text-edit-tests/stub-react-pdf.mjs', canvas: './scripts/text-edit-tests/stub-canvas.mjs' },
  logLevel: 'error',
});
const crop = await import('./.tmp_crop.mjs?v=' + Date.now());
// the text engine is bundled separately (pdfCrop re-exports only what it needs)
const mod = await import('./.tmp_ink.mjs?v=' + Date.now());

const pass = [];
const fail = [];
const check = (n, c, e = '') => (c ? pass : fail).push(`${n}${e ? ' :: ' + e : ''}`);

const textOf = async (bytes) => {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
  const out = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const p = await doc.getPage(i);
    const tc = await p.getTextContent();
    const vp = p.getViewport({ scale: 1 });
    out.push({ text: tc.items.map((it) => it.str).join(''), w: vp.width, h: vp.height });
  }
  return out;
};

const fileFrom = (bytes, name = 'test.pdf') => new File([bytes], name, { type: 'application/pdf' });

/* 1. pick-text removal on an uncropped page */
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([500, 400]);
  p.drawText('KEEP LEFT', { x: 40, y: 200, size: 18, font: f });
  p.drawText('DELETE MID', { x: 200, y: 200, size: 18, font: f });
  p.drawText('KEEP RIGHT', { x: 360, y: 200, size: 18, font: f });
  const bytes = await doc.save();

  // panel size = displayed page (no rotation, no crop => 500x400)
  const res = await crop.cropPDF(fileFrom(bytes), [
    { pageIndex: 0, rect: { x: 0, y: 0, w: 1, h: 1 }, removeTextAreas: [{ x0: 196, y0: 175, x1: 330, y1: 206 }] },
  ], { wipeCroppedText: false });
  const t = (await textOf(res.bytes))[0];
  check('pick: middle word gone', !t.text.includes('DELETE MID'), t.text);
  check('pick: neighbours kept', t.text.includes('KEEP LEFT') && t.text.includes('KEEP RIGHT'), t.text);
  check('pick: page size untouched', Math.round(t.w) === 500 && Math.round(t.h) === 400, `${t.w}x${t.h}`);
  check('pick: verified', res.verified && res.textLeftBehind === 0, JSON.stringify(res));
}

/* 2. crop + wipe outside */
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([500, 700]);
  p.drawText('HEADER', { x: 200, y: 660, size: 12, font: f });
  p.drawText('BODY LINE', { x: 200, y: 350, size: 16, font: f });
  p.drawText('FOOTER', { x: 200, y: 30, size: 12, font: f });
  const bytes = await doc.save();
  // crop to the middle: display rect 0..500 x 100..600
  const res = await crop.cropPDF(fileFrom(bytes), [
    { pageIndex: 0, rect: { x: 0, y: 100 / 700, w: 1, h: 500 / 700 } },
  ], {});
  const t = (await textOf(res.bytes))[0];
  check('crop: header/footer stripped', !t.text.includes('HEADER') && !t.text.includes('FOOTER'), t.text);
  check('crop: body kept', t.text.includes('BODY LINE'), t.text);
  check('crop: new page height', Math.abs(t.h - 500) < 1.5, String(t.h));
  check('crop: verified', res.verified, JSON.stringify(res));
}

/* 3. rotated page: crop + pick */
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([500, 700]);
  p.setRotation(degrees(90));
  p.drawText('SIDE NOTE', { x: 60, y: 300, size: 16, font: f });
  p.drawText('BODY TEXT', { x: 200, y: 300, size: 16, font: f });
  const bytes = await doc.save();
  // displayed page is 700x500: crop x 0..700, y 100..400
  const res = await crop.cropPDF(fileFrom(bytes), [
    { pageIndex: 0, rect: { x: 0, y: 100 / 500, w: 1, h: 300 / 500 } },
  ], {});
  const t = (await textOf(res.bytes))[0];
  check('rotated crop: page size', Math.round(t.w) === 700 && Math.round(t.h) === 300, `${t.w}x${t.h}`);
  check('rotated crop: text kept', t.text.includes('BODY TEXT') || t.text.includes('SIDE NOTE'), t.text);
}

/* 4. flatten path must not crash and must drop all text */
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([300, 200]);
  p.drawText('SECRET', { x: 40, y: 100, size: 20, font: f, color: rgb(1, 0, 0) });
  const bytes = await doc.save();
  const res = await crop.cropPDF(fileFrom(bytes), [
    { pageIndex: 0, rect: { x: 0.1, y: 0.2, w: 0.6, h: 0.6 } },
  ], { flatten: true, dpi: 96 });
  const t = (await textOf(res.bytes))[0];
  check('flatten: no selectable text', t.text.trim() === '', JSON.stringify(t.text));
  check('flatten: verified flag', res.verified === true);
}

/* 5. pick an ink area: text + shapes + image all go, other content stays */
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([400, 500]);
  p.drawText('KEEP THIS', { x: 40, y: 460, size: 14, font: f });
  p.drawText('SIGNED', { x: 60, y: 200, size: 16, font: f });
  p.drawRectangle({ x: 50, y: 180, width: 200, height: 50, borderColor: rgb(0.8, 0, 0), borderWidth: 2 });
  const png = await doc.embedPng(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
      'base64',
    ),
  );
  p.drawImage(png, { x: 60, y: 60, width: 80, height: 60 });
  const bytes = await doc.save();

  // display space: signature box y 250..320, image y 380..440
  const res = await crop.cropPDF(
    fileFrom(bytes),
    [
      {
        pageIndex: 0,
        rect: { x: 0, y: 0, w: 1, h: 1 },
        removeTextAreas: [{ x0: 45, y0: 250, x1: 260, y1: 320 }],
        removeInkAreas: [
          { x0: 45, y0: 250, x1: 260, y1: 320 },
          { x0: 50, y0: 375, x1: 150, y1: 445 },
        ],
      },
    ],
    { wipeCroppedText: false },
  );
  const t = (await textOf(res.bytes))[0];
  check('ink pick: signed text gone', !t.text.includes('SIGNED'), t.text);
  check('ink pick: other text kept', t.text.includes('KEEP THIS'), t.text);
  check('ink pick: shape removed', res.pathsRemoved > 0, JSON.stringify({ ...res, bytes: 0 }));
  check('ink pick: image removed', res.imagesRemoved > 0, JSON.stringify({ ...res, bytes: 0 }));
  check('ink pick: page size untouched', Math.round(t.w) === 400 && Math.round(t.h) === 500, `${t.w}x${t.h}`);
}

/* 6. repeated headers can be removed on every page through the same pipeline */
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < 4; i++) {
    const p = doc.addPage([400, 500]);
    p.drawText('DRAFT WATERMARK', { x: 110, y: 470, size: 10, font: f, color: rgb(0.7, 0.7, 0.7) });
    p.drawText(['alpha', 'bravo', 'charlie', 'delta'][i], { x: 40, y: 250, size: 12, font: f });
  }
  const bytes = await doc.save();
  const d = await PDFDocument.load(bytes);
  const bands = mod.repeatedTextAreas(d, 3);
  check('repeated: one band detected', bands.length === 1 && bands[0].pageCount === 4, JSON.stringify(bands));
  const band = bands[0].rect;
  const res = await crop.cropPDF(
    fileFrom(bytes),
    Array.from({ length: 4 }, (_, i) => ({
      pageIndex: i,
      rect: { x: 0, y: 0, w: 1, h: 1 },
      removeTextAreas: [{ x0: band.x0 - 1, y0: band.y0 - 1, x1: band.x1 + 1, y1: band.y1 + 1 }],
    })),
    { wipeCroppedText: false },
  );
  const pages = await textOf(res.bytes);
  check('repeated: watermark gone everywhere', pages.every((p) => !p.text.includes('DRAFT')), JSON.stringify(pages.map((p) => p.text)));
  check('repeated: body text kept', pages[0].text.includes('alpha') && pages[3].text.includes('delta'), JSON.stringify(pages.map((p) => p.text)));
}

console.log('\nPASS (' + pass.length + ')');
for (const p of pass) console.log('  ✔ ' + p);
if (fail.length) {
  console.log('\nFAIL (' + fail.length + ')');
  for (const f of fail) console.log('  ✘ ' + f);
  process.exitCode = 1;
}
