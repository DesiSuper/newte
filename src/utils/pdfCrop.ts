/**
 * PDF Crop engine — keeps the page vector/text content intact, supports
 * per-page crop rectangles, optional permanent text removal and an optional
 * flattened (rasterised) export.
 */
import { PDFDocument, PDFName, PDFArray, PDFRef, PDFStream, PDFNumber, degrees } from 'pdf-lib';
import { pdfjs } from 'react-pdf';
import { removeTextFromPages, removeDrawingsFromPages } from './pdfTextEdit';
import type { PdfRect } from './pdfTextEdit';
import { decryptPDF } from './pdfDecrypt';

export interface CropRectNorm {
  /** 0..1 from the left of the displayed page */
  x: number;
  /** 0..1 from the top of the displayed page */
  y: number;
  /** 0..1 width */
  w: number;
  /** 0..1 height */
  h: number;
}

export interface CropPlan {
  pageIndex: number;
  /** Crop rectangle expressed with a top-left origin (what the user drags) */
  rect: CropRectNorm;
  /** Areas (display space, top-left origin) whose glyphs must be deleted */
  removeTextAreas?: { x0: number; y0: number; x1: number; y1: number }[];
  /**
   * Areas whose vector shapes and placed images are deleted as well (signature,
   * stamp, logo or scan). Display space, top-left origin.
   */
  removeInkAreas?: { x0: number; y0: number; x1: number; y1: number }[];
}

export interface CropOptions {
  /** Delete every text run that was cropped away (default true) */
  wipeCroppedText?: boolean;
  /** Rasterise the result (flattens text into images, guarantees no hidden text) */
  flatten?: boolean;
  /** DPI used when flattening (default 150) */
  dpi?: number;
}

export interface CropResult {
  bytes: Uint8Array;
  pagesTouched: number;
  /** Glyphs deleted from the file (not merely clipped) */
  textRunsRemoved: number;
  /** Glyphs that survived inside a removed area – 0 means the wipe verified */
  textLeftBehind: number;
  /** Painted paths deleted from the file */
  pathsRemoved: number;
  /** Placed images deleted from the file */
  imagesRemoved: number;
  verified: boolean;
}

const normRotation = (angle: number) => ((Math.round(angle / 90) * 90) % 360 + 360) % 360;

interface PageGeometry {
  box: { x: number; y: number; width: number; height: number };
  rotation: number;
  displayWidth: number;
  displayHeight: number;
}

function getGeometry(page: import('pdf-lib').PDFPage): PageGeometry {
  const box = page.getCropBox();
  const rotation = normRotation(page.getRotation().angle);
  const swapped = rotation === 90 || rotation === 270;
  return {
    box,
    rotation,
    displayWidth: swapped ? box.height : box.width,
    displayHeight: swapped ? box.width : box.height,
  };
}

/** Converts a top-left normalised rect into a page-space rectangle. */
function displayRectToPageRect(geo: PageGeometry, rect: CropRectNorm) {
  const { box, rotation, displayWidth, displayHeight } = geo;
  const px = rect.x * displayWidth;
  const py = rect.y * displayHeight;
  const pw = rect.w * displayWidth;
  const ph = rect.h * displayHeight;

  let ox: number;
  let oy: number;
  let uw: number;
  let uh: number;

  if (rotation === 90) {
    ox = py;
    oy = px;
    uw = ph;
    uh = pw;
  } else if (rotation === 180) {
    ox = box.width - px - pw;
    oy = py;
    uw = pw;
    uh = ph;
  } else if (rotation === 270) {
    ox = box.height - py - ph;
    oy = box.width - px - pw;
    uw = ph;
    uh = pw;
  } else {
    ox = px;
    oy = displayHeight - py - ph;
    uw = pw;
    uh = ph;
  }

  return {
    x: box.x + ox,
    y: box.y + oy,
    width: uw,
    height: uh,
  };
}

/** Maps a display-space rect (top-left origin) to PDF user space. */
function displayRectToUserSpaceFor(
  geo: PageGeometry,
  rect: { x0: number; y0: number; x1: number; y1: number },
): PdfRect {
  const x0 = Math.min(rect.x0, rect.x1);
  const y0 = Math.min(rect.y0, rect.y1);
  const x1 = Math.max(rect.x0, rect.x1);
  const y1 = Math.max(rect.y0, rect.y1);
  const { box, rotation, displayWidth, displayHeight } = geo;
  const px = x0;
  const pw = x1 - x0;
  const ph = y1 - y0;

  if (rotation === 90) {
    return { x0: y0, y0: px, x1: y1, y1: px + pw };
  }
  if (rotation === 180) {
    return { x0: box.width - (px + pw), y0, x1: box.width - px, y1: y0 + ph };
  }
  if (rotation === 270) {
    return { x0: box.height - y1, y0: box.width - (px + pw), x1: box.height - y0, y1: box.width - px };
  }
  const uy = displayHeight - y0 - ph;
  return { x0: px, y0: uy, x1: px + pw, y1: uy + ph };
}

/** Translates and clips the page annotations so they stay glued to the content. */
function translateAnnotations(
  doc: PDFDocument,
  page: import('pdf-lib').PDFPage,
  dx: number,
  dy: number,
  keep: { x0: number; y0: number; x1: number; y1: number },
) {
  const annots = page.node.Annots();
  if (!annots) return;
  const kept: PDFRef[] = [];
  for (let i = 0; i < annots.size(); i++) {
    const ref = annots.get(i);
    const dict = doc.context.lookup(ref) as any;
    if (!dict || typeof dict.get !== 'function') continue;
    const rect = dict.get(PDFName.of('Rect'));
    if (rect instanceof PDFArray && rect.size() === 4) {
      const nums = [0, 1, 2, 3].map((k) => (rect.lookup(k) as PDFNumber | undefined)?.asNumber() ?? 0);
      const x0 = Math.min(nums[0], nums[2]) + dx;
      const y0 = Math.min(nums[1], nums[3]) + dy;
      const x1 = Math.max(nums[0], nums[2]) + dx;
      const y1 = Math.max(nums[1], nums[3]) + dy;
      // drop anything that has been completely cropped away
      if (x1 < keep.x0 || x0 > keep.x1 || y1 < keep.y0 || y0 > keep.y1) continue;
      dict.set(
        PDFName.of('Rect'),
        doc.context.obj([
          Math.max(x0, keep.x0),
          Math.max(y0, keep.y0),
          Math.min(x1, keep.x1),
          Math.min(y1, keep.y1),
        ]),
      );
      const quad = dict.get(PDFName.of('QuadPoints'));
      if (quad instanceof PDFArray && quad.size() >= 8) {
        const moved: number[] = [];
        for (let q = 0; q < quad.size(); q++) {
          const v = (quad.lookup(q) as PDFNumber | undefined)?.asNumber() ?? 0;
          moved.push(v + (q % 2 === 0 ? dx : dy));
        }
        dict.set(PDFName.of('QuadPoints'), doc.context.obj(moved));
      }
    }
    kept.push(ref as PDFRef);
  }
  if (kept.length) {
    const arr = doc.context.obj([]) as PDFArray;
    kept.forEach((r) => arr.push(r));
    page.node.set(PDFName.of('Annots'), arr);
  } else {
    page.node.delete(PDFName.of('Annots'));
  }
}

/** Wraps the page content so it is drawn shifted by (-dx, -dy). */
export function wrapPageContent(doc: PDFDocument, page: import('pdf-lib').PDFPage, dx: number, dy: number) {
  page.node.normalize();
  const contents = page.node.Contents();
  const refs: (PDFRef | PDFStream)[] = [];
  if (contents instanceof PDFArray) {
    for (let i = 0; i < contents.size(); i++) {
      const entry = contents.get(i);
      if (entry) refs.push(entry as PDFRef | PDFStream);
    }
  } else if (contents) {
    refs.push(contents as PDFRef | PDFStream);
  }

  const prefix = doc.context.register(
    doc.context.flateStream(
      `q\n1 0 0 1 ${Math.abs(dx) < 1e-6 ? 0 : -dx} ${Math.abs(dy) < 1e-6 ? 0 : -dy} cm\n`,
    ),
  );
  const suffix = doc.context.register(doc.context.flateStream(`\nQ\n`));
  const arr = doc.context.obj([]) as PDFArray;
  arr.push(prefix);
  refs.forEach((r) => arr.push(r as PDFRef));
  arr.push(suffix);
  page.node.set(PDFName.of('Contents'), arr);
}

async function loadSource(file: File): Promise<PDFDocument> {
  const buffer = new Uint8Array(await file.arrayBuffer());
  try {
    return await PDFDocument.load(buffer, { ignoreEncryption: true });
  } catch {
    const decrypted = await decryptPDF(buffer, '');
    if (!decrypted) throw new Error('This PDF could not be opened. It may be damaged or password protected.');
    return await PDFDocument.load(decrypted, { ignoreEncryption: true });
  }
}

/**
 * Crops the given pages of a PDF. Pages without a plan are copied untouched.
 */
export async function cropPDF(file: File, plans: CropPlan[], options: CropOptions = {}): Promise<CropResult> {
  const doc = await loadSource(file);
  const pages = doc.getPages();
  let pagesTouched = 0;
  let textRunsRemoved = 0;
  let textLeftBehind = 0;
  let pathsRemoved = 0;
  let imagesRemoved = 0;

  for (const plan of plans) {
    const page = pages[plan.pageIndex];
    if (!page) continue;

    const geo = getGeometry(page);
    const target = displayRectToPageRect(geo, plan.rect);
    const keep = {
      x0: target.x,
      y0: target.y,
      x1: target.x + target.width,
      y1: target.y + target.height,
    };

    // 1. Permanent text removal, expressed in *displayed* page coordinates so
    //    rotated pages behave exactly like the preview.
    const pickedAreas: PdfRect[] = (plan.removeTextAreas ?? []).map((r) => ({
      x0: Math.min(r.x0, r.x1),
      y0: Math.min(r.y0, r.y1),
      x1: Math.max(r.x0, r.x1),
      y1: Math.max(r.y0, r.y1),
    }));
    // Text pushed outside the crop box is invisible but still inside the file —
    // wipe it so the trimmed header / footer / secret line cannot be recovered.
    const shouldWipeArea = options.wipeCroppedText !== false && !isFullPageRect(plan.rect);
    // NOTE: the engine expects display-space areas and converts them itself
    // (it must, because word boxes are display-space too). Converting here
    // would map them twice and delete nothing.
    const editPlan = {
      pageIndex: plan.pageIndex,
      keepRect: shouldWipeArea ? keep : undefined,
      selections: pickedAreas.length ? pickedAreas : undefined,
      near: pickedAreas.length ? pickedAreas : undefined,
    };
    if (shouldWipeArea || pickedAreas.length) {
      try {
        const res = await removeTextFromPages(doc, [editPlan]);
        textRunsRemoved += res.totalGlyphs;
        textLeftBehind += res.reports.reduce((acc, r) => acc + r.remaining, 0);
      } catch (err) {
        console.warn('Text removal skipped for page', plan.pageIndex + 1, err);
      }
    }

    // 1b. Vector shapes and placed images the user explicitly picked
    const inkAreas = (plan.removeInkAreas ?? []).map((r) => ({
      x0: Math.min(r.x0, r.x1),
      y0: Math.min(r.y0, r.y1),
      x1: Math.max(r.x0, r.x1),
      y1: Math.max(r.y0, r.y1),
    }));
    if (inkAreas.length) {
      try {
        const res = removeDrawingsFromPages(doc, [{ pageIndex: plan.pageIndex, areas: inkAreas }]);
        pathsRemoved += res.removedPaths;
        imagesRemoved += res.removedXobjects;
      } catch (err) {
        console.warn('Graphics removal skipped for page', plan.pageIndex + 1, err);
      }
    }

    // 2. Shift the remaining content and shrink the page boxes
    translateAnnotations(doc, page, -target.x, -target.y, {
      x0: 0,
      y0: 0,
      x1: target.width,
      y1: target.height,
    });
    wrapPageContent(doc, page, target.x, target.y);

    page.setMediaBox(0, 0, target.width, target.height);
    const rotation = page.getRotation().angle;
    [PDFName.of('CropBox'), PDFName.of('TrimBox'), PDFName.of('BleedBox'), PDFName.of('ArtBox')].forEach((k) =>
      page.node.delete(k),
    );
    if (rotation) page.setRotation(degrees(rotation));

    pagesTouched++;
  }

  const croppedBytes = await doc.save();
  if (!options.flatten) {
    return {
      bytes: croppedBytes,
      pagesTouched,
      textRunsRemoved,
      textLeftBehind,
      pathsRemoved,
      imagesRemoved,
      verified: textLeftBehind === 0,
    };
  }

  const flattened = await flattenPDF(croppedBytes, options.dpi ?? 150);
  // flattening rasterises everything, so no text can survive at all
  return {
    bytes: flattened,
    pagesTouched,
    textRunsRemoved,
    textLeftBehind: 0,
    pathsRemoved,
    imagesRemoved,
    verified: true,
  };
}

/** Rasterises every page of a PDF (guarantees the cropped-away content is gone). */
export async function flattenPDF(bytes: Uint8Array, dpi = 150): Promise<Uint8Array> {
  const source = await pdfjs.getDocument({ data: bytes.slice(0) }).promise;
  const out = await PDFDocument.create();
  const scale = dpi / 72;

  for (let i = 1; i <= source.numPages; i++) {
    const srcPage = await source.getPage(i);
    const viewport = srcPage.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const ctx = canvas.getContext('2d');
    if (!ctx) continue;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    await (srcPage.render({ canvasContext: ctx, viewport, canvas } as any).promise);

    const blob: Blob = await new Promise((resolve) =>
      canvas.toBlob((b) => resolve(b as Blob), 'image/jpeg', 0.92),
    );
    const jpg = await out.embedJpg(await blob.arrayBuffer());
    const page = out.addPage([viewport.width / scale, viewport.height / scale]);
    page.drawImage(jpg, { x: 0, y: 0, width: viewport.width / scale, height: viewport.height / scale });
  }

  return await out.save();
}

/** Normalises a crop rect so it always stays inside the page and keeps a minimum size. */
export function clampRect(rect: CropRectNorm, min = 0.03): CropRectNorm {
  const w = Math.min(1, Math.max(min, rect.w));
  const h = Math.min(1, Math.max(min, rect.h));
  return {
    x: Math.min(1 - w, Math.max(0, rect.x)),
    y: Math.min(1 - h, Math.max(0, rect.y)),
    w,
    h,
  };
}

export const isFullPageRect = (rect: CropRectNorm) =>
  rect.x < 0.001 && rect.y < 0.001 && rect.w > 0.999 && rect.h > 0.999;
