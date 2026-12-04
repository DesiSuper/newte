// Renders the crop tool with a fake DOM to catch runtime crashes in the pick-text path.
import { build } from 'esbuild';
import { createCanvas } from '@napi-rs/canvas';
import * as pdfjsNS from 'pdfjs-dist/legacy/build/pdf.mjs';
const pdfjs = pdfjsNS.default ?? pdfjsNS;

await build({
  entryPoints: ['src/components/PdfCropTool.tsx'],
  bundle: true, format: 'esm', outfile: 'scripts/text-edit-tests/.tmp_ui.mjs', platform: 'node', jsx: 'automatic',
  external: ['pdf-lib', '@pdf-lib/standard-fonts', 'react', 'react-dom', 'react-dom/client', 'lucide-react', 'pdfjs-dist'],
  alias: { 'react-pdf/dist/Page/AnnotationLayer.css': './scripts/text-edit-tests/stub.css', 'react-pdf/dist/Page/TextLayer.css': './scripts/text-edit-tests/stub.css', 'react-pdf': './scripts/text-edit-tests/stub-react-pdf.mjs', canvas: './scripts/text-edit-tests/stub-canvas.mjs' },
  loader: { '.css': 'empty' },
  logLevel: 'error',
});

const React = await import('react');
const { renderToString } = await import('react-dom/server');
const mod = await import('./.tmp_ui.mjs?v=' + Date.now());
console.log('exports:', Object.keys(mod));

globalThis.document = { createElement: () => createCanvas(1, 1) };
const tree = React.createElement(mod.PdfCropTool, { theme: 'dark' });
const html = renderToString(tree);
console.log('rendered chars:', html.length);
for (const needle of ['Crop PDF', 'Pick text', 'Remove text', 'Upload']) {
  console.log(`${needle}: ${html.includes(needle) ? 'present' : 'MISSING'}`);
}
