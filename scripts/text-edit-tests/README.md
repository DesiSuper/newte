# Pick-text removal — verification scripts

Node-side checks for `src/utils/pdfTextEdit.ts` (glyph-exact text removal) and the
crop pipeline that uses it. Every PDF is generated on the fly with `pdf-lib` and
the result is read back with `pdf.js`, so the assertions are about what a real
viewer would extract from the output file.

```bash
node scripts/text-edit-tests/tests-text.mjs    # engine: crop wipe, TJ kerning, multi-stream, rotation, Standard-14, quotes
node scripts/text-edit-tests/tests-words.mjs   # word grouping: clicks, drags, rotated pages, small type
node scripts/text-edit-tests/tests-crop.mjs    # end-to-end cropPDF(): pick + crop + ink + repeated bands + flatten
node scripts/text-edit-tests/tests-ink.mjs     # vector shapes, placed images, hidden layers, repeated headers
node scripts/text-edit-tests/tests-ui.mjs      # SSR smoke test of the crop component
```

Each script prints `PASS (n)` and exits non-zero on failure. The scripts bundle the
TypeScript sources with `esbuild` into temporary files in the repo root
(`tmp_*.mjs`); delete them afterwards.

The important guarantees they lock in:

* picking a word deletes exactly its glyphs — neighbouring words keep their
  original positions (removed TJ glyphs are replaced by kerning, not dropped);
* text outside a crop box is gone from the file, not merely clipped;
* rotated pages, multiple/inherited content streams and fonts without
  `/Widths` all behave the same as plain pages;
* every edit is re-parsed afterwards and reports `remaining === 0`;
* picked vector shapes / images are deleted from the content stream, and the
  hidden (white-on-white) background layer is only touched on request.
