import { build } from 'esbuild';
import { PDFDocument, StandardFonts, rgb, degrees } from 'pdf-lib';
import * as pdfjsNS from 'pdfjs-dist/legacy/build/pdf.mjs';
const pdfjs = pdfjsNS.default ?? pdfjsNS;

await build({
  entryPoints: ['src/utils/pdfTextEdit.ts'], bundle: true, format: 'esm',
  outfile: 'scripts/text-edit-tests/.tmp_ink.mjs', platform: 'node',
  external: ['pdf-lib', '@pdf-lib/standard-fonts'], logLevel: 'error',
});
const mod = await import('./.tmp_ink.mjs?v=' + Date.now());

const pass = [], fail = [];
const check = (n, c, e = '') => (c ? pass : fail).push(`${n}${e ? ' :: ' + e : ''}`);

const textOf = async (bytes) => {
  const doc = await pdfjs.getDocument({ data: new Uint8Array(bytes), verbosity: 0 }).promise;
  const out = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const p = await doc.getPage(i);
    const tc = await p.getTextContent();
    out.push(tc.items.map((it) => it.str).join(''));
  }
  return out;
};

/* 1. drawing report sees text, rectangles and images */
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([400, 300]);
  p.drawText('signature block', { x: 40, y: 200, size: 14, font: f });
  p.drawRectangle({ x: 40, y: 60, width: 160, height: 40, borderColor: rgb(0, 0, 0), borderWidth: 1.5 });
  p.drawLine({ start: { x: 60, y: 80 }, end: { x: 180, y: 95 }, thickness: 2, color: rgb(0.1, 0.1, 0.6) });
  const png = await doc.embedPng(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
      'base64',
    ),
  );
  p.drawImage(png, { x: 250, y: 60, width: 100, height: 60 });
  const bytes = await doc.save();
  const d = await PDFDocument.load(bytes);

  // display space: y is measured from the top of the 300pt page
  const sigArea = { x0: 30, y0: 80, x1: 220, y1: 215 };
  const report = mod.drawingInArea(d, 0, sigArea);
  check('ink: text reported', report.glyphs > 0, JSON.stringify(report));
  check('ink: rect/line reported', report.paths > 0, JSON.stringify(report));
  const imgArea = { x0: 240, y0: 125, x1: 360, y1: 195 };
  const imgReport = mod.drawingInArea(d, 0, imgArea);
  check('ink: image reported', imgReport.xobjects > 0, JSON.stringify(imgReport));
  check('ink: empty area stays empty', mod.drawingInArea(d, 0, { x0: 300, y0: 10, x1: 380, y1: 40 }).total === 0);
}

/* 2. removing a picked signature removes text + shapes and nothing else */
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([400, 300]);
  p.drawText('KEEP THIS LINE', { x: 40, y: 250, size: 14, font: f });
  p.drawText('SIGNED BY BOB', { x: 40, y: 120, size: 14, font: f });
  p.drawRectangle({ x: 30, y: 90, width: 220, height: 50, borderColor: rgb(0.8, 0, 0), borderWidth: 2 });
  const bytes = await doc.save();
  const d = await PDFDocument.load(bytes);

  const area = { x0: 25, y0: 155, x1: 260, y1: 215 };
  const textRes = await mod.removeTextFromPages(d, [{ pageIndex: 0, near: [area] }]);
  const inkRes = mod.removeDrawingsFromPages(d, [{ pageIndex: 0, areas: [area] }]);
  const out = await d.save();
  const text = (await textOf(out))[0];
  check('erase: signature text gone', !text.includes('SIGNED BY BOB'), text);
  check('erase: other text kept', text.includes('KEEP THIS LINE'), text);
  check('erase: rectangle gone', inkRes.removedPaths > 0, JSON.stringify(inkRes));
  check('erase: text verified', textRes.verified, JSON.stringify(textRes.reports));

  const afterReport = mod.drawingInArea(await PDFDocument.load(out), 0, area);
  check('erase: area is empty afterwards', afterReport.total === 0, JSON.stringify(afterReport));
}

/* 3. removing an image */
{
  const doc = await PDFDocument.create();
  const p = doc.addPage([300, 200]);
  const png = await doc.embedPng(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
      'base64',
    ),
  );
  p.drawImage(png, { x: 40, y: 40, width: 100, height: 100 });
  const bytes = await doc.save();
  const d = await PDFDocument.load(bytes);
  const area = { x0: 30, y0: 35, x1: 150, y1: 165 }; // display space
  const res = mod.removeDrawingsFromPages(d, [{ pageIndex: 0, areas: [area] }]);
  const out = await d.save();
  check('image: removed', res.removedXobjects > 0, JSON.stringify(res));
  const report = mod.drawingInArea(await PDFDocument.load(out), 0, area);
  check('image: area clean', report.xobjects === 0, JSON.stringify(report));
}

/* 4. repeated header detection */
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  for (let i = 0; i < 5; i++) {
    const p = doc.addPage([400, 500]);
    p.drawText('CONFIDENTIAL DRAFT', { x: 120, y: 470, size: 10, font: f, color: rgb(0.6, 0.6, 0.6) });
    // genuinely different words per page, so only the header can repeat
    p.drawText(['alpha', 'bravo', 'charlie', 'delta', 'echo'][i], { x: 40, y: 250, size: 12, font: f });
  }
  const d = await PDFDocument.load(await doc.save());
  const repeated = mod.repeatedTextAreas(d, 3);
  check('repeated: header found', repeated.length === 1, JSON.stringify(repeated));
  check('repeated: on all pages', repeated[0]?.pageCount === 5, JSON.stringify(repeated[0]));
}

/* 5. rotated page: ink area uses displayed coordinates */
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([400, 600]);
  p.setRotation(degrees(90));
  p.drawText('ROTATED SIG', { x: 60, y: 400, size: 14, font: f });
  p.drawRectangle({ x: 50, y: 380, width: 200, height: 40, borderColor: rgb(0, 0, 0), borderWidth: 1 });
  const d = await PDFDocument.load(await doc.save());
  // displayed page is 600x400: user x -> display y, user y -> display x
  const area = { x0: 375, y0: 45, x1: 425, y1: 260 };
  const report = mod.drawingInArea(d, 0, area);
  check('rotated ink: text + shape seen', report.glyphs > 0 && report.paths > 0, JSON.stringify(report));
  await mod.removeTextFromPages(d, [{ pageIndex: 0, near: [area] }]);
  mod.removeDrawingsFromPages(d, [{ pageIndex: 0, areas: [area] }]);
  const after = mod.drawingInArea(d, 0, area);
  check('rotated ink: clean', after.total === 0, JSON.stringify(after));
}

/* 6. invisible background layer can be included */
{
  const doc = await PDFDocument.create();
  const f = await doc.embedFont(StandardFonts.Helvetica);
  const p = doc.addPage([300, 200]);
  p.drawText('visible', { x: 40, y: 120, size: 14, font: f });
  p.drawRectangle({ x: 40, y: 40, width: 100, height: 40, color: rgb(1, 1, 1) }); // white box = invisible on white
  const d = await PDFDocument.load(await doc.save());
  const area = { x0: 30, y0: 115, x1: 150, y1: 165 }; // display space around the white box
  const normal = mod.drawingInArea(d, 0, area);
  const hidden = mod.drawingInArea(d, 0, area, { includeHidden: true });
  check('hidden layer: ignored by default', normal.paths === 0, JSON.stringify(normal));
  check('hidden layer: reported when asked', hidden.paths > 0, JSON.stringify(hidden));
}

console.log('\nPASS (' + pass.length + ')');
for (const p of pass) console.log('  ✔ ' + p);
if (fail.length) { console.log('\nFAIL (' + fail.length + ')'); for (const f of fail) console.log('  ✘ ' + f); process.exitCode = 1; }
