import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { pdfjs } from 'react-pdf';
import 'react-pdf/dist/Page/AnnotationLayer.css';
import 'react-pdf/dist/Page/TextLayer.css';
import {
  AlertTriangle,
  Check,
  Copy,
  ChevronLeft,
  ChevronRight,
  Crop,
  Download,
  Eraser,
  Eye,
  FileText,
  Highlighter,
  Loader2,
  Layers,
  Lock,
  Maximize2,
  MousePointer2,
  PencilLine,
  RotateCcw,
  Scan,
  Scissors,
  Shapes,
  Sparkles,
  Type,
  UploadCloud,
  X,
  Zap,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import { cropPDF, clampRect, isFullPageRect } from '../utils/pdfCrop';
import type { CropRectNorm } from '../utils/pdfCrop';
import { wordBoxesForDisplay, repeatedTextAreas, drawingInArea } from '../utils/pdfTextEdit';
import type { DrawingReport } from '../utils/pdfTextEdit';
import { formatBytes } from '../utils/pdfProcessor';
import { PDFPreview } from './PDFPreview';
import { PDFDocument } from 'pdf-lib';
import confetti from 'canvas-confetti';

pdfjs.GlobalWorkerOptions.workerSrc = new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url).toString();

interface PdfCropToolProps {
  theme: 'dark' | 'light';
}

type Mode = 'crop' | 'text';
type PickKind = 'text' | 'ink' | 'both';
type DragKind = 'move' | 'nw' | 'ne' | 'sw' | 'se' | 'n' | 's' | 'e' | 'w' | 'new' | 'text';

interface TextHit {
  /** index inside the page's glyph list (stable between renders) */
  index: number;
  /** content-stream run + baseline group this glyph belongs to */
  run: number;
  line: number;
  /** box in CSS pixels (current render scale) – used for hit-testing only */
  px: { left: number; top: number; right: number; bottom: number };
  /** glyph characters that share one visual box */
  str: string;
  /** box in PDF user space (what the editor deletes) */
  userRect: { x0: number; y0: number; x1: number; y1: number };
  /** box in displayed page space, scale 1 (top-left origin) */
  baseLeft: number;
  baseTop: number;
  baseWidth: number;
  baseHeight: number;
}

interface PageText {
  hits: TextHit[];
  charCount: number;
}

const FULL: CropRectNorm = { x: 0, y: 0, w: 1, h: 1 };

const RATIO_PRESETS: { id: string; label: string; ratio: number | null }[] = [
  { id: 'free', label: 'Free', ratio: null },
  { id: 'original', label: 'Page ratio', ratio: 0 },
  { id: '1:1', label: '1:1', ratio: 1 },
  { id: '4:3', label: '4:3', ratio: 4 / 3 },
  { id: '3:2', label: '3:2', ratio: 3 / 2 },
  { id: '16:9', label: '16:9', ratio: 16 / 9 },
  { id: 'a4p', label: 'A4 ↕', ratio: 210 / 297 },
  { id: 'a4l', label: 'A4 ↔', ratio: 297 / 210 },
];

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/** Size of a page as the user sees it (rotation applied). */
const displayedSizeOf = (doc: PDFDocument, pageIndex: number) => {
  const page = doc.getPages()[pageIndex];
  if (!page) return { width: 1, height: 1 };
  const box = page.getCropBox();
  const rotation = ((Math.round(page.getRotation().angle / 90) * 90) % 360 + 360) % 360;
  return rotation === 90 || rotation === 270
    ? { width: box.height, height: box.width }
    : { width: box.width, height: box.height };
};

/** Finds the tightest box around non-white pixels (auto-trim scanned margins). */
function detectContentBox(canvas: HTMLCanvasElement): CropRectNorm | null {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  const { width, height } = canvas;
  let data: Uint8ClampedArray;
  try {
    data = ctx.getImageData(0, 0, width, height).data;
  } catch {
    return null;
  }
  const threshold = 244;
  const step = Math.max(1, Math.floor(Math.max(width, height) / 900));
  let minX = width;
  let minY = height;
  let maxX = -1;
  let maxY = -1;

  for (let y = 0; y < height; y += step) {
    for (let x = 0; x < width; x += step) {
      const i = (y * width + x) * 4;
      const a = data[i + 3];
      if (a < 12) continue;
      const lum = 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
      if (lum >= threshold) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }

  if (maxX < 0 || maxY < 0) return null;
  const pad = Math.round(Math.max(4, Math.min(width, height) * 0.008));
  const x0 = Math.max(0, minX - pad);
  const y0 = Math.max(0, minY - pad);
  const x1 = Math.min(width, maxX + pad);
  const y1 = Math.min(height, maxY + pad);
  return clampRect({
    x: x0 / width,
    y: y0 / height,
    w: (x1 - x0) / width,
    h: (y1 - y0) / height,
  });
}

export function PdfCropTool({ theme }: PdfCropToolProps) {
  const dark = theme === 'dark';

  /* ---------------- state ---------------- */
  const [file, setFile] = useState<File | null>(null);
  const [pdf, setPdf] = useState<any>(null);
  const [numPages, setNumPages] = useState(0);
  const [pageIndex, setPageIndex] = useState(0);
  const [zoom, setZoom] = useState(1);
  const [mode, setMode] = useState<Mode>('crop');
  const [rects, setRects] = useState<Record<number, CropRectNorm>>({});
  const [removedText, setRemovedText] = useState<Record<number, number[]>>({});
  const [textByPage, setTextByPage] = useState<Record<number, PageText>>({});
  /** What a pick removes: glyphs, vector ink/images, or both. */
  const [pickKind, setPickKind] = useState<PickKind>('text');
  const [inkByPage, setInkByPage] = useState<Record<number, CropRectNorm[]>>({});
  /** Regions that repeat on many pages (headers, footers, watermarks, stamps) */
  const [repeated, setRepeated] = useState<{ rect: { x0: number; y0: number; x1: number; y1: number }; pageCount: number }[]>([]);
  const [repeatedBusy, setRepeatedBusy] = useState(false);
  const [hideCroppedText, setHideCroppedText] = useState(true);
  const [flatten, setFlatten] = useState(false);
  const [dpi, setDpi] = useState(150);
  const [loading, setLoading] = useState(false);
  const [rendering, setRendering] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [resultInfo, setResultInfo] = useState<{ url: string; name: string; size: number } | null>(null);
  const [pageSize, setPageSize] = useState({ width: 0, height: 0 });
  const [renderScale, setRenderScale] = useState(1);
  const [ratioPreset, setRatioPreset] = useState('free');
  /** Signature of the crop plan the current result was produced from */
  const [resultSignature, setResultSignature] = useState<string>('');
  /** Page selected while a result is showing (null = show the result itself) */
  const [targetPage, setTargetPage] = useState<number | null>(null);
  const [editStats, setEditStats] = useState<{
    glyphs: number;
    leftBehind: number;
    verified: boolean;
    paths: number;
    images: number;
  } | null>(null);
  const [selectionBox, setSelectionBox] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  /** what the box currently under the pointer contains (live hint) */
  const [hoverReport, setHoverReport] = useState<DrawingReport | null>(null);

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const miniRef = useRef<HTMLCanvasElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const dragRef = useRef<{
    kind: DragKind;
    startX: number;
    startY: number;
    origin: CropRectNorm;
    pageRect: DOMRect;
  } | null>(null);
  /** last pointer position, so a click without drag can pick a word */
  const pointerRef = useRef<{ x: number; y: number } | null>(null);
  const resultUrlRef = useRef<string | null>(null);
  /** pdf-lib document kept in memory so "pick text" can measure real glyphs */
  const editDocRef = useRef<{ key: string; doc: PDFDocument } | null>(null);

  const currentRect = rects[pageIndex] ?? FULL;

  const pageHits = textByPage[pageIndex]?.hits ?? [];
  const selectedIndices = removedText[pageIndex] ?? [];

  /** Changes whenever the crop box or the picked text changes. */
  const planSignature = useMemo(() => {
    const rectsKey = Object.keys(rects)
      .sort((a, b) => Number(a) - Number(b))
      .map((key) => {
        const r = rects[Number(key)];
        if (!r || isFullPageRect(r)) return '';
        return `${key}:${[r.x, r.y, r.w, r.h].map((v) => v.toFixed(4)).join(',')}`;
      })
      .filter(Boolean)
      .join('|');
    const textKey = Object.keys(removedText)
      .sort((a, b) => Number(a) - Number(b))
      .map((key) => `${key}:${[...(removedText[Number(key)] ?? [])].sort((a, b) => a - b).join('.')}`)
      .filter((entry) => !entry.endsWith(':'))
      .join('|');
    const inkKey = Object.keys(inkByPage)
      .sort((a, b) => Number(a) - Number(b))
      .map((key) => {
        const list = inkByPage[Number(key)] ?? [];
        return `${key}:${list
          .map((r) => `${r.x.toFixed(4)},${r.y.toFixed(4)},${r.w.toFixed(4)},${r.h.toFixed(4)}`)
          .join(';')}`;
      })
      .filter((entry) => !entry.endsWith(':'))
      .join('|');
    return `${rectsKey}#${textKey}#${inkKey}`;
  }, [rects, removedText, inkByPage]);

  const showingResult = Boolean(resultInfo) && targetPage === null;
  const tooLargeForPreview = Boolean(resultInfo) && (resultInfo?.size ?? 0) > 40 * 1024 * 1024;
  /** The result is out of date as soon as the crop plan changes */
  const resultStale = Boolean(resultInfo) && resultSignature !== planSignature;
  const previewFile = useMemo(() => {
    if (!resultInfo || tooLargeForPreview) return null;
    const name = resultInfo.name.replace(/\.pdf$/i, '') || 'cropped';
    return new File([resultInfo.url], `${name}.pdf`, { type: 'application/pdf' });
  }, [resultInfo, tooLargeForPreview]);
  const workingFile = showingResult && previewFile ? previewFile : file;


  const panel = dark ? 'bg-[#0D0F17] border-white/[0.08]' : 'bg-white border-slate-200';
  const heading = dark ? 'text-white' : 'text-slate-900';
  const muted = dark ? 'text-slate-400' : 'text-slate-500';
  const label = `block text-[11px] font-bold uppercase tracking-wider mb-1.5 ${dark ? 'text-slate-400' : 'text-slate-500'}`;
  const input = `w-full px-3 py-2 rounded-xl text-sm border outline-none transition focus:ring-2 focus:ring-rose-500/40 ${
    dark
      ? 'bg-white/[0.04] border-white/[0.1] text-white placeholder-slate-500'
      : 'bg-white border-slate-200 text-slate-900 placeholder-slate-400'
  }`;

  const dismissResult = useCallback(() => {
    setResultInfo((prev) => {
      if (prev) URL.revokeObjectURL(prev.url);
      return null;
    });
    setResultSignature('');
    setTargetPage(null);
  }, []);

  /* ---------------- loading ---------------- */
  const loadFile = useCallback(async (next: File) => {
    if (!next.name.toLowerCase().endsWith('.pdf') && next.type !== 'application/pdf') {
      setError('Please choose a PDF file.');
      return;
    }
    setLoading(true);
    setError(null);
    dismissResult();
    setTargetPage(null);
    try {
      const buffer = await next.arrayBuffer();
      const doc = await pdfjs.getDocument({ data: new Uint8Array(buffer.slice(0)) }).promise;
      setFile(next);
      setPdf(doc);
      setNumPages(doc.numPages);
      setPageIndex(0);
      setRects({});
      setRemovedText({});
      setTextByPage({});
      setInkByPage({});
      setRepeated([]);
      setRatioPreset('free');
    } catch (err) {
      console.error(err);
      setError(
        err instanceof Error && /password/i.test(err.message)
          ? 'This PDF is password protected. Unlock it first, then crop it.'
          : 'This PDF could not be opened. It may be damaged or password protected.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    return () => {
      if (resultUrlRef.current) URL.revokeObjectURL(resultUrlRef.current);
    };
  }, []);

  /** Lazily parses the current file with pdf-lib (so glyph metrics are exact). */
  const ensureDoc = useCallback(async (): Promise<{ key: string; doc: PDFDocument } | null> => {
    if (!file) return null;
    const key = `${file.name}:${file.size}:${file.lastModified}`;
    if (editDocRef.current?.key === key) return editDocRef.current;
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      let doc: PDFDocument;
      try {
        doc = await PDFDocument.load(bytes, { ignoreEncryption: true });
      } catch {
        const { decryptPDF } = await import('../utils/pdfDecrypt');
        const decrypted = await decryptPDF(bytes, '');
        if (!decrypted) return null;
        doc = await PDFDocument.load(decrypted, { ignoreEncryption: true });
      }
      editDocRef.current = { key, doc };
      return editDocRef.current;
    } catch (err) {
      console.warn('text analysis failed', err);
      return null;
    }
  }, [file]);

  /* ---------------- render current page ---------------- */
  useEffect(() => {
    let cancelled = false;
    if (!pdf) return;
    (async () => {
      setRendering(true);
      try {
        const page = await pdf.getPage(pageIndex + 1);
        if (cancelled) return;
        const base = page.getViewport({ scale: 1 });
        const targetWidth = Math.min(760, Math.max(320, (stageRef.current?.clientWidth ?? 620) - 24));
        const fitScale = targetWidth / base.width;
        const scale = Math.max(0.35, Math.min(3, fitScale * zoom));

        const viewport = page.getViewport({ scale });
        const canvas = canvasRef.current;
        if (!canvas) return;
        const dpr = Math.min(2, window.devicePixelRatio || 1);
        canvas.width = Math.round(viewport.width * dpr);
        canvas.height = Math.round(viewport.height * dpr);
        canvas.style.width = `${Math.round(viewport.width)}px`;
        canvas.style.height = `${Math.round(viewport.height)}px`;
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, viewport.width, viewport.height);
        await page.render({ canvasContext: ctx, viewport, canvas } as any).promise;
        if (cancelled) return;

        setPageSize({ width: viewport.width, height: viewport.height });
        setRenderScale(scale);

        if (!textByPage[pageIndex]) {
          const loaded = await ensureDoc();
          if (cancelled) return;
          const boxes = loaded ? wordBoxesForDisplay(loaded.doc, pageIndex) : [];
          const hits: TextHit[] = boxes.map((box, index) => ({
            index,
            run: box.run,
            line: box.line,
            str: '',
            px: { left: 0, top: 0, right: 0, bottom: 0 },
            userRect: box.userRect,
            baseLeft: box.rect.x0,
            baseTop: box.rect.y0,
            baseWidth: Math.max(0.5, box.rect.x1 - box.rect.x0),
            baseHeight: Math.max(0.5, box.rect.y1 - box.rect.y0),
          }));

          // Recover readable labels with pdf.js (the content stream only knows
          // font codes). pdf.js boxes and glyph boxes share the displayed page
          // coordinate system, so word centres match reliably.
          const labels: string[] = new Array(hits.length).fill('');
          let fallbackChars = 0;
          try {
            const content = await page.getTextContent();
            if (cancelled) return;
            const targets = hits.map((hit) => ({
              cx: (hit.baseLeft + hit.baseWidth / 2) * scale,
              cy: (hit.baseTop + hit.baseHeight / 2) * scale,
            }));
            for (const item of content.items as any[]) {
              if (typeof item.str !== 'string') continue;
              fallbackChars += item.str.length;
              const tx = pdfjs.Util.transform(viewport.transform, item.transform);
              const width = Math.max(1, (item.width || 0) * scale);
              const height = Math.max(1, Math.hypot(tx[2], tx[3]) || 10);
              const left = tx[4];
              const top = tx[5] - height * 0.82;
              for (let i = 0; i < targets.length; i++) {
                const inside =
                  targets[i].cx >= left && targets[i].cx <= left + width &&
                  targets[i].cy >= top && targets[i].cy <= top + height;
                if (inside) labels[i] += item.str;
              }
            }
          } catch {
            /* labels are cosmetic – picking still works without them */
          }

          for (const hit of hits) {
            hit.px = {
              left: hit.baseLeft * scale,
              top: hit.baseTop * scale,
              right: (hit.baseLeft + hit.baseWidth) * scale,
              bottom: (hit.baseTop + hit.baseHeight) * scale,
            };
            hit.str = (labels[hit.index] ?? '').trim();
          }

          setTextByPage((prev) => ({
            ...prev,
            [pageIndex]: { hits, charCount: fallbackChars || hits.length },
          }));
          if (!loaded) setError('Text could not be analysed for this page — cropping still works.');
        }
      } catch (err) {
        console.error('render error', err);
        if (!cancelled) setError('This page could not be rendered, but you can still crop the document.');
      } finally {
        if (!cancelled) setRendering(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pdf, pageIndex, zoom]);

  /* ---------------- crop rect helpers ---------------- */
  const setRectForCurrent = (next: CropRectNorm, opts?: { silentRatio?: boolean }) => {
    const clamped = clampRect(next);
    if (resultInfo) dismissResult();
    setRects((prev) => ({ ...prev, [pageIndex]: clamped }));
    if (!opts?.silentRatio) setRatioPreset('free');
  };

  /** Copies this page's crop box onto every page that has no box yet. */
  const applyEverywhere = () => {
    setRects((prev) => {
      const updated: Record<number, CropRectNorm> = { ...prev };
      for (let i = 0; i < numPages; i++) {
        if (!prev[i]) updated[i] = currentRect;
      }
      return updated;
    });
  };
  const clearAllCrops = () => {
    setRects({});
    setRatioPreset('free');
  };

  const applyRatio = (ratio: number | null) => {
    if (!ratio) return;
    if (ratio === 0) {
      // keep every page's natural proportions
      setRectForCurrent(FULL, { silentRatio: true });
      return;
    }
    // rect w/h normalized; page pixel aspect = pageSize.width / pageSize.height
    const pageAspectPx = pageSize.width && pageSize.height ? pageSize.width / pageSize.height : 1;
    const targetWOverH = ratio / pageAspectPx;
    let w = 1;
    let h = w / targetWOverH;
    if (h > 1) {
      h = 1;
      w = h * targetWOverH;
    }
    setRectForCurrent({ x: (1 - w) / 2, y: (1 - h) / 2, w, h }, { silentRatio: true });
  };

  const autoDetect = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const box = detectContentBox(canvas);
    if (!box) {
      setError('No visible content found on this page — nothing to trim.');
      return;
    }
    setError(null);
    setRectForCurrent(box);
  };

  /* ---------------- pointer interactions ---------------- */
  const startDrag = (e: React.PointerEvent, kind: DragKind) => {
    e.preventDefault();
    e.stopPropagation();
    const pageRect = (stageRef.current?.getBoundingClientRect() ?? new DOMRect(0, 0, 1, 1));
    (e.target as HTMLElement).setPointerCapture?.(e.pointerId);
    dragRef.current = {
      kind,
      startX: e.clientX,
      startY: e.clientY,
      origin: currentRect,
      pageRect,
    };
    if (kind === 'new') {
      const nx = clamp01((e.clientX - pageRect.left) / pageRect.width);
      const ny = clamp01((e.clientY - pageRect.top) / pageRect.height);
      setSelectionBox({ x: nx, y: ny, w: 0, h: 0 });
    }
    if (kind === 'text') {
      pointerRef.current = { x: e.clientX - pageRect.left, y: e.clientY - pageRect.top };
      const nx = clamp01((e.clientX - pageRect.left) / pageRect.width);
      const ny = clamp01((e.clientY - pageRect.top) / pageRect.height);
      setSelectionBox({ x: nx, y: ny, w: 0, h: 0 });
    }
  };

  const onPointerMove = (e: React.PointerEvent) => {
    const drag = dragRef.current;
    if (!drag) return;
    const dx = (e.clientX - drag.startX) / drag.pageRect.width;
    const dy = (e.clientY - drag.startY) / drag.pageRect.height;

    if (drag.kind === 'text' || drag.kind === 'new') {
      if (drag.kind === 'text') {
        pointerRef.current = { x: e.clientX - drag.pageRect.left, y: e.clientY - drag.pageRect.top };
      }
      const nx = clamp01((e.clientX - drag.pageRect.left) / drag.pageRect.width);
      const ny = clamp01((e.clientY - drag.pageRect.top) / drag.pageRect.height);
      const sx = (drag.startX - drag.pageRect.left) / drag.pageRect.width;
      const sy = (drag.startY - drag.pageRect.top) / drag.pageRect.height;
      setSelectionBox({
        x: Math.min(nx, sx),
        y: Math.min(ny, sy),
        w: Math.abs(nx - sx),
        h: Math.abs(ny - sy),
      });
      return;
    }

    const o = drag.origin;
    let next: CropRectNorm = { ...o };
    const minSize = 0.02;

    if (drag.kind === 'move') {
      next = {
        ...o,
        x: Math.min(1 - o.w, Math.max(0, o.x + dx)),
        y: Math.min(1 - o.h, Math.max(0, o.y + dy)),
      };
    } else {
      let { x, y, w, h } = o;
      if (drag.kind.includes('w')) {
        const nx = Math.min(o.x + o.w - minSize, Math.max(0, o.x + dx));
        w = o.x + o.w - nx;
        x = nx;
      }
      if (drag.kind.includes('e')) {
        w = Math.min(1 - o.x, Math.max(minSize, o.w + dx));
      }
      if (drag.kind.includes('n')) {
        const ny = Math.min(o.y + o.h - minSize, Math.max(0, o.y + dy));
        h = o.y + o.h - ny;
        y = ny;
      }
      if (drag.kind.includes('s')) {
        h = Math.min(1 - o.y, Math.max(minSize, o.h + dy));
      }
      next = { x, y, w, h };
    }
    setRectForCurrent(clampRect(next));
  };

  const endDrag = () => {
    const drag = dragRef.current;
    if (!drag) return;
    const box = selectionBox;
    if (box && (drag.kind === 'new' || drag.kind === 'text')) {
      const tiny = box.w * pageSize.width < 3 && box.h * pageSize.height < 3;
      if (drag.kind === 'new') {
        if (box.w > 0.01 && box.h > 0.01) {
          setRectForCurrent(clampRect({ x: box.x, y: box.y, w: box.w, h: box.h }));
        }
      } else if (tiny && pointerRef.current) {
        // A simple click picks the word under the pointer, so users never have
        // to draw a perfect rectangle around a word.
        toggleTextAtPoint(pointerRef.current.x, pointerRef.current.y);
      } else if (box.w > 0.001 && box.h > 0.001) {
        selectTextInBox(box);
        if (pickKind !== 'text') {
          addInkArea(clampRect({ x: box.x, y: box.y, w: box.w, h: box.h }));
        }
      }
    }
    setSelectionBox(null);
    dragRef.current = null;
  };

  const selectTextInBox = (box: { x: number; y: number; w: number; h: number }) => {
    if (!textByPage[pageIndex]) return;
    const px0 = box.x * pageSize.width;
    const py0 = box.y * pageSize.height;
    const px1 = px0 + box.w * pageSize.width;
    const py1 = py0 + box.h * pageSize.height;
    const hits = pageHits.filter(
      (hit) => hit.px.left < px1 && hit.px.right > px0 && hit.px.top < py1 && hit.px.bottom > py0,
    );
    if (!hits.length) return;
    setRemovedText((prev) => {
      const current = new Set(prev[pageIndex] ?? []);
      hits.forEach((h) => current.add(h.index));
      return { ...prev, [pageIndex]: Array.from(current).sort((a, b) => a - b) };
    });
  };

  /** Picks the word whose box contains (or is closest to) a point in CSS px. */
  const toggleTextAtPoint = (px: number, py: number) => {
    if (!pageHits.length) {
      if (!textByPage[pageIndex]) setError('Still analysing this page — try again in a second.');
      return;
    }
    const exact = pageHits.find(
      (hit) => px >= hit.px.left && px <= hit.px.right && py >= hit.px.top && py <= hit.px.bottom,
    );
    if (exact) {
      toggleTextHit(exact.index);
      return;
    }
    // The padded boxes already overlap between words, so a small miss still
    // lands on the nearest word instead of doing nothing.
    let best = -1;
    let bestDistance = Infinity;
    pageHits.forEach((hit) => {
      const dx = Math.max(hit.px.left - px, 0, px - hit.px.right);
      const dy = Math.max(hit.px.top - py, 0, py - hit.px.bottom);
      const distance = Math.hypot(dx, dy);
      if (distance < bestDistance) {
        bestDistance = distance;
        best = hit.index;
      }
    });
    if (best >= 0 && bestDistance < 12) toggleTextHit(best);
  };

  const toggleTextHit = (index: number) => {
    if (resultInfo) dismissResult();
    setRemovedText((prev) => {
      const current = new Set(prev[pageIndex] ?? []);
      if (current.has(index)) current.delete(index);
      else current.add(index);
      return { ...prev, [pageIndex]: Array.from(current).sort((a, b) => a - b) };
    });
  };

  /** Adds an ink area (fractional page rect) and returns its new index. */
  const addInkArea = (rect: CropRectNorm) => {
    if (resultInfo) dismissResult();
    setInkByPage((prev) => {
      const list = prev[pageIndex] ?? [];
      const exists = list.some(
        (r) =>
          Math.abs(r.x - rect.x) < 0.004 &&
          Math.abs(r.y - rect.y) < 0.004 &&
          Math.abs(r.w - rect.w) < 0.004 &&
          Math.abs(r.h - rect.h) < 0.004,
      );
      if (exists) return prev;
      return { ...prev, [pageIndex]: [...list, rect] };
    });
  };

  const removeInkArea = (index: number) => {
    setInkByPage((prev) => {
      const list = [...(prev[pageIndex] ?? [])];
      list.splice(index, 1);
      return { ...prev, [pageIndex]: list };
    });
  };

  const clearInkSelection = (allPages = false) => {
    setInkByPage((prev) => {
      if (allPages) return {};
      const next = { ...prev };
      delete next[pageIndex];
      return next;
    });
  };

  /** Finds headers / footers / watermarks that repeat on many pages. */
  const detectRepeated = async () => {
    setRepeatedBusy(true);
    setError(null);
    try {
      const loaded = await ensureDoc();
      if (!loaded) {
        setError('This document could not be analysed for repeated text.');
        return;
      }
      const found = repeatedTextAreas(loaded.doc, Math.min(3, Math.max(2, Math.ceil(numPages / 3))));
      setRepeated(found);
      if (!found.length) setError('No text repeats in the same spot on several pages.');
    } catch (err) {
      console.warn(err);
      setError('Repeated text detection failed for this document.');
    } finally {
      setRepeatedBusy(false);
    }
  };

  /** Applies a detected repeat band to every page it appears on. */
  const removeRepeatedEverywhere = async (band: { rect: { x0: number; y0: number; x1: number; y1: number } }) => {
    const loaded = await ensureDoc();
    if (!loaded) return;
    const pages = loaded.doc.getPages().length;
    const nextText: Record<number, number[]> = { ...removedText };
    const nextInk: Record<number, CropRectNorm[]> = { ...inkByPage };

    for (let i = 0; i < pages; i++) {
      const words = wordBoxesForDisplay(loaded.doc, i);
      const size = displayedSizeOf(loaded.doc, i);
      const overlapping = words.filter(
        (word) =>
          word.rect.x0 < band.rect.x1 &&
          word.rect.x1 > band.rect.x0 &&
          word.rect.y0 < band.rect.y1 &&
          word.rect.y1 > band.rect.y0,
      );
      if (!overlapping.length) continue;
      const existing = textByPage[i]?.hits ?? [];
      const picked = new Set(nextText[i] ?? []);
      for (const word of overlapping) {
        const hit = existing.find(
          (h) =>
            Math.abs(h.baseLeft - word.rect.x0) < 0.6 &&
            Math.abs(h.baseTop - word.rect.y0) < 0.6 &&
            Math.abs(h.baseWidth - (word.rect.x1 - word.rect.x0)) < 0.6 &&
            Math.abs(h.baseHeight - (word.rect.y1 - word.rect.y0)) < 0.6,
        );
        if (hit) picked.add(hit.index);
      }
      if (picked.size) nextText[i] = [...picked].sort((a, b) => a - b);
      if (pickKind !== 'text') {
        const area: CropRectNorm = {
          x: band.rect.x0 / size.width,
          y: band.rect.y0 / size.height,
          w: (band.rect.x1 - band.rect.x0) / size.width,
          h: (band.rect.y1 - band.rect.y0) / size.height,
        };
        nextInk[i] = [...(nextInk[i] ?? []), area];
      }
    }
    setRemovedText(nextText);
    setInkByPage(nextInk);
    if (resultInfo) dismissResult();
  };

  const clearTextSelection = (allPages = false) => {
    setRemovedText((prev) => {
      if (allPages) return {};
      const next = { ...prev };
      delete next[pageIndex];
      return next;
    });
  };

  /* ---------------- export ---------------- */
  const totalSelectedText = useMemo(
    () => Object.values(removedText).reduce((acc, list) => acc + list.length, 0),
    [removedText],
  );

  const totalInkAreas = useMemo(
    () => Object.values(inkByPage).reduce((acc, list) => acc + list.length, 0),
    [inkByPage],
  );

  const pageInkAreas = inkByPage[pageIndex] ?? [];

  const croppedPageCount = useMemo(() => {
    let count = 0;
    for (let i = 0; i < numPages; i++) {
      const rect = rects[i] ?? FULL;
      if (
        !isFullPageRect(rect) ||
        (removedText[i]?.length ?? 0) > 0 ||
        (inkByPage[i]?.length ?? 0) > 0
      ) {
        count++;
      }
    }
    return count;
  }, [rects, removedText, inkByPage, numPages]);

  const runCrop = async () => {
    if (!file || !pdf) return;
    if (croppedPageCount === 0) {
      setError('Drag on the page to choose an area first.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const plans = Array.from({ length: numPages }, (_, i) => i)
        .map((i) => {
          const rect = rects[i] ?? FULL;
          const pageText = textByPage[i];
          const selected = removedText[i] ?? [];
          const isCropped = !isFullPageRect(rect);
          const inkAreas = (inkByPage[i] ?? []).map((r) => ({
            x0: r.x,
            y0: r.y,
            x1: r.x + r.w,
            y1: r.y + r.h,
          }));
          if (!isCropped && selected.length === 0 && inkAreas.length === 0) return null;
          // every selected box is handed over as a display-space area; the
          // engine converts it and deletes the glyphs it really contains
          const areas = pageText
            ? selected
                .map((index) => pageText.hits.find((hit) => hit.index === index))
                .filter(Boolean)
                .map((hit) => ({
                  x0: hit!.baseLeft - 0.5,
                  y0: hit!.baseTop - 0.5,
                  x1: hit!.baseLeft + hit!.baseWidth + 0.5,
                  y1: hit!.baseTop + hit!.baseHeight + 0.5,
                }))
            : [];
          return { pageIndex: i, rect, removeTextAreas: areas, removeInkAreas: inkAreas };
        })
        .filter(Boolean) as {
        pageIndex: number;
        rect: CropRectNorm;
        removeTextAreas: { x0: number; y0: number; x1: number; y1: number }[];
        removeInkAreas: { x0: number; y0: number; x1: number; y1: number }[];
      }[];

      const result = await cropPDF(file, plans, { flatten, dpi, wipeCroppedText: hideCroppedText });
      const blob = new Blob([result.bytes as unknown as BlobPart], { type: 'application/pdf' });
      if (resultUrlRef.current) URL.revokeObjectURL(resultUrlRef.current);
      const url = URL.createObjectURL(blob);
      resultUrlRef.current = url;
      const base = file.name.replace(/\.[^/.]+$/, '');
      setResultInfo({ url, name: `${base}_cropped.pdf`, size: blob.size });
      setResultSignature(planSignature);
      setTargetPage(null);
      setEditStats({
        glyphs: result.textRunsRemoved,
        leftBehind: result.textLeftBehind,
        verified: result.verified,
        paths: result.pathsRemoved,
        images: result.imagesRemoved,
      });
      confetti({ particleCount: 90, spread: 70, origin: { y: 0.65 } });
    } catch (err) {
      console.error(err);
      setError(err instanceof Error ? err.message : 'Cropping failed. Please try another PDF.');
    } finally {
      setBusy(false);
    }
  };

  /** Merges the result with the pages that were not changed into one file. */
  const downloadCombined = async () => {
    if (!resultInfo || !file) return;
    setBusy(true);
    setError(null);
    try {
      const changed = new Set<number>();
      for (let i = 0; i < numPages; i++) {
        const rect = rects[i] ?? FULL;
        if (!isFullPageRect(rect) || (removedText[i]?.length ?? 0) > 0 || (inkByPage[i]?.length ?? 0) > 0) {
          changed.add(i);
        }
      }
      const resultBytes = await new Uint8Array(await (await fetch(resultInfo.url)).arrayBuffer());
      const resultDoc = await PDFDocument.load(resultBytes, { ignoreEncryption: true });
      const originalDoc = await PDFDocument.load(new Uint8Array(await file.arrayBuffer()), {
        ignoreEncryption: true,
      });
      const out = await PDFDocument.create();
      const resultCount = resultDoc.getPageCount();
      const sourceCount = originalDoc.getPageCount();
      // result pages are in the same order; untouched pages come from the original
      let nextResult = 0;
      for (let i = 0; i < sourceCount; i++) {
        if (changed.has(i) && nextResult < resultCount) {
          const [copied] = await out.copyPages(resultDoc, [nextResult++]);
          out.addPage(copied);
        } else if (!changed.has(i)) {
          const [copied] = await out.copyPages(originalDoc, [i]);
          out.addPage(copied);
        }
      }
      while (nextResult < resultCount) {
        const [copied] = await out.copyPages(resultDoc, [nextResult++]);
        out.addPage(copied);
      }
      const bytes = await out.save();
      const blob = new Blob([bytes as unknown as BlobPart], { type: 'application/pdf' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = resultInfo.name.replace(/\.[^/.]+$/, '') + '_merged.pdf';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
    } catch (err) {
      console.warn(err);
      setError('Could not merge the changed pages with the untouched ones.');
    } finally {
      setBusy(false);
    }
  };

  const download = () => {
    if (!resultInfo) return;
    const a = document.createElement('a');
    a.href = resultInfo.url;
    a.download = resultInfo.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  const resetPage = () => {
    setRectForCurrent(FULL, { silentRatio: true });
    setRatioPreset('free');
    clearTextSelection();
  };

  const rectPx = {
    left: currentRect.x * pageSize.width,
    top: currentRect.y * pageSize.height,
    width: currentRect.w * pageSize.width,
    height: currentRect.h * pageSize.height,
  };

  const handleSelections = useMemo(() => {
    const size = 11;
    const half = size / 2;
    return [
      { kind: 'nw' as const, left: rectPx.left - half, top: rectPx.top - half, cursor: 'nwse-resize' },
      { kind: 'n' as const, left: rectPx.left + rectPx.width / 2 - half, top: rectPx.top - half, cursor: 'ns-resize' },
      { kind: 'ne' as const, left: rectPx.left + rectPx.width - half, top: rectPx.top - half, cursor: 'nesw-resize' },
      { kind: 'e' as const, left: rectPx.left + rectPx.width - half, top: rectPx.top + rectPx.height / 2 - half, cursor: 'ew-resize' },
      { kind: 'se' as const, left: rectPx.left + rectPx.width - half, top: rectPx.top + rectPx.height - half, cursor: 'nwse-resize' },
      { kind: 's' as const, left: rectPx.left + rectPx.width / 2 - half, top: rectPx.top + rectPx.height - half, cursor: 'ns-resize' },
      { kind: 'sw' as const, left: rectPx.left - half, top: rectPx.top + rectPx.height - half, cursor: 'nesw-resize' },
      { kind: 'w' as const, left: rectPx.left - half, top: rectPx.top + rectPx.height / 2 - half, cursor: 'ew-resize' },
    ];
  }, [rectPx.left, rectPx.top, rectPx.width, rectPx.height]);

  /** Describes what a fractional rect contains (text / shapes / images). */
  const describeArea = useCallback(
    (box: { x: number; y: number; w: number; h: number } | null) => {
      if (!box || box.w < 0.002 || box.h < 0.002) {
        setHoverReport(null);
        return;
      }
      const loaded = editDocRef.current;
      if (!loaded) return;
      try {
        setHoverReport(
          drawingInArea(loaded.doc, pageIndex, {
            x0: box.x * pageSize.width,
            y0: box.y * pageSize.height,
            x1: (box.x + box.w) * pageSize.width,
            y1: (box.y + box.h) * pageSize.height,
          }),
        );
      } catch {
        setHoverReport(null);
      }
    },
    [pageIndex, pageSize.width, pageSize.height],
  );

  useEffect(() => {
    describeArea(selectionBox);
  }, [selectionBox, describeArea]);

  /* ---------------- live cropped preview ---------------- */
  useEffect(() => {
    const src = canvasRef.current;
    const mini = miniRef.current;
    if (!src || !mini || !src.width || !pageSize.width) return;

    const dpr = src.width / pageSize.width;
    const sx = currentRect.x * src.width;
    const sy = currentRect.y * src.height;
    const sw = Math.max(1, currentRect.w * src.width);
    const sh = Math.max(1, currentRect.h * src.height);
    const targetW = 200;
    const targetH = Math.max(40, Math.min(300, targetW * (sh / sw)));

    mini.width = Math.round(targetW * dpr);
    mini.height = Math.round(targetH * dpr);
    const ctx = mini.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, mini.width, mini.height);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, sx, sy, sw, sh, 0, 0, mini.width, mini.height);

    // px -> minimap px factors (same for ink and text overlays)
    const kx = mini.width / sw;
    const ky = mini.height / sh;

    // paint the picked ink areas (stamps, signatures, images)
    const inkList = inkByPage[pageIndex] ?? [];
    if (inkList.length) {
      ctx.save();
      ctx.fillStyle = 'rgba(244,63,94,0.18)';
      ctx.strokeStyle = 'rgba(244,63,94,0.85)';
      ctx.lineWidth = Math.max(1, mini.width / 200) * 1.2;
      ctx.setLineDash([4, 3]);
      for (const area of inkList) {
        const l = (area.x * pageSize.width - currentRect.x * pageSize.width) * kx;
        const t = (area.y * pageSize.height - currentRect.y * pageSize.height) * ky;
        const w = area.w * pageSize.width * kx;
        const h = area.h * pageSize.height * ky;
        ctx.fillRect(l, t, w, h);
        ctx.strokeRect(l, t, w, h);
      }
      ctx.restore();
    }

    // paint the text runs that are going to be deleted
    const selected = removedText[pageIndex] ?? [];
    if (selected.length) {
      ctx.fillStyle = '#ffffff';
      for (const index of selected) {
        const hit = pageHits.find((h) => h.index === index);
        if (!hit) continue;
        const l = (hit.baseLeft * renderScale - currentRect.x * pageSize.width) * kx;
        const t = (hit.baseTop * renderScale - currentRect.y * pageSize.height) * ky;
        const w = hit.baseWidth * renderScale * kx;
        const h = hit.baseHeight * renderScale * ky;
        ctx.fillRect(l - 1, t - 1, w + 2, h + 2);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentRect, pageSize, pageIndex, renderScale, removedText, inkByPage, rendering]);

  /* ---------------- render ---------------- */
  return (
    <div
      className="grid lg:grid-cols-[352px_1fr] gap-5 animate-fade-in"
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
    >
      {/* ================= SETTINGS ================= */}
      <div
        className={`rounded-2xl border p-5 pb-3 space-y-5 lg:max-h-[calc(100vh-9rem)] lg:overflow-y-auto lg:sticky lg:top-4 ${panel}`}
      >
        <div>
          <p className="text-[11px] font-bold tracking-[0.18em] text-rose-500">DOCUFLOW CROP STUDIO</p>
          <h3 className={`font-display text-2xl font-bold ${heading}`}>Crop PDF</h3>
          <p className={`text-sm ${muted}`}>
            Trim any area, then permanently erase the text inside it — no hidden leftovers.
          </p>
        </div>

        {/* Mode switch */}
        <div className={`flex gap-1 p-1 rounded-xl ${dark ? 'bg-white/[0.04]' : 'bg-slate-100'}`}>
          {[
            { id: 'crop' as Mode, label: 'Crop area', icon: Crop },
            { id: 'text' as Mode, label: 'Pick text', icon: MousePointer2 },
          ].map(({ id, label: text, icon: Icon }) => (
            <button
              key={id}
              onClick={() => setMode(id)}
              className={`flex-1 py-2 rounded-lg text-xs font-bold flex items-center justify-center gap-1.5 transition ${
                mode === id
                  ? dark
                    ? 'bg-rose-500/20 text-rose-300 shadow'
                    : 'bg-white text-rose-600 shadow'
                  : dark
                  ? 'text-slate-400 hover:text-slate-200'
                  : 'text-slate-500 hover:text-slate-800'
              }`}
            >
              <Icon className="w-3.5 h-3.5" />
              {text}
            </button>
          ))}
        </div>

        {/* Crop geometry */}
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <span className={label}>Crop rectangle</span>
            <span className={`text-[11px] font-mono ${muted}`}>
              {Math.round(currentRect.w * 100)}% × {Math.round(currentRect.h * 100)}%
            </span>
          </div>
          <div className="grid grid-cols-4 gap-2">
            {[
              { key: 'x' as const, name: 'X %' },
              { key: 'y' as const, name: 'Y %' },
              { key: 'w' as const, name: 'W %' },
              { key: 'h' as const, name: 'H %' },
            ].map(({ key, name }) => (
              <div key={key}>
                <span className={`text-[10px] font-mono ${muted}`}>{name}</span>
                <input
                  className={`${input} !px-2 text-xs`}
                  inputMode="decimal"
                  value={Math.round(currentRect[key] * 1000) / 10}
                  onChange={(e) => {
                    const v = parseFloat(e.target.value.replace(/[^0-9.]/g, ''));
                    if (!Number.isFinite(v)) return;
                    setRectForCurrent({ ...currentRect, [key]: clamp01(v / 100) });
                  }}
                />
              </div>
            ))}
          </div>

          <div className="flex flex-wrap gap-1.5">
            {RATIO_PRESETS.map((preset) => (
              <button
                key={preset.id}
                onClick={() => {
                  setRatioPreset(preset.id);
                  applyRatio(preset.ratio);
                }}
                className={`px-2 py-1 rounded-lg text-[11px] font-bold border transition ${
                  ratioPreset === preset.id
                    ? 'bg-rose-600 text-white border-rose-600'
                    : dark
                    ? 'border-white/[0.1] text-slate-300 hover:bg-white/[0.06]'
                    : 'border-slate-200 text-slate-600 hover:bg-slate-50'
                }`}
              >
                {preset.label}
              </button>
            ))}
          </div>

          <div className="grid grid-cols-2 gap-2">
            <button
              onClick={autoDetect}
              disabled={!pdf}
              className={`py-2 rounded-xl text-[11px] font-bold flex items-center justify-center gap-1.5 border transition disabled:opacity-40 ${
                dark
                  ? 'border-white/[0.1] text-slate-200 hover:bg-white/[0.06]'
                  : 'border-slate-200 text-slate-700 hover:bg-slate-50'
              }`}
            >
              <Scan className="w-3.5 h-3.5 text-rose-500" /> Auto-trim white
            </button>
            <button
              onClick={() => setRectForCurrent(FULL, { silentRatio: true })}
              className={`py-2 rounded-xl text-[11px] font-bold flex items-center justify-center gap-1.5 border transition ${
                dark
                  ? 'border-white/[0.1] text-slate-200 hover:bg-white/[0.06]'
                  : 'border-slate-200 text-slate-700 hover:bg-slate-50'
              }`}
            >
              <Maximize2 className="w-3.5 h-3.5 text-slate-400" /> Whole page
            </button>
          </div>

          {numPages > 1 && (
            <div className="grid grid-cols-2 gap-2">
              <button
                onClick={applyEverywhere}
                className={`py-2 rounded-xl text-[11px] font-bold border transition ${
                  dark
                    ? 'border-white/[0.1] text-slate-200 hover:bg-white/[0.06]'
                    : 'border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}
              >
                Copy to all {numPages} pages
              </button>
              <button
                onClick={clearAllCrops}
                className={`py-2 rounded-xl text-[11px] font-bold border transition ${
                  dark
                    ? 'border-white/[0.1] text-slate-200 hover:bg-white/[0.06]'
                    : 'border-slate-200 text-slate-700 hover:bg-slate-50'
                }`}
              >
                Reset every page
              </button>
            </div>
          )}
        </div>

        <div className={`h-px ${dark ? 'bg-white/[0.08]' : 'bg-slate-200'}`} />

        {/* Text removal */}
        <div className="space-y-3">
          <h4 className={`font-display text-lg font-bold flex items-center gap-2 ${heading}`}>
            <Eraser className="w-4 h-4 text-rose-500" /> Remove text
          </h4>
          <p className={`text-[11px] leading-relaxed ${muted}`}>
            A normal crop only clips the page — the trimmed text stays buried in the file. Here the cut-away text is
            deleted from the PDF itself. Switch to{' '}
            <strong className={dark ? 'text-slate-200' : 'text-slate-700'}>Pick text</strong> to tap or drag over any
            other line, stamp or signature you want removed.
          </p>

          <label className={`flex items-start gap-2 text-xs cursor-pointer ${heading}`}>
            <input
              type="checkbox"
              checked={hideCroppedText}
              onChange={(e) => setHideCroppedText(e.target.checked)}
              className="w-4 h-4 mt-0.5 accent-rose-600"
            />
            <span>
              Erase the text that gets cropped away
              <span className={`block text-[10px] ${muted}`}>
                Nothing trimmed off stays selectable, searchable or copyable in the output.
              </span>
            </span>
          </label>

          {/* what a pick removes */}
          <div>
            <span className={label}>Pick removes</span>
            <div className={`grid grid-cols-3 gap-1 p-1 rounded-xl ${dark ? 'bg-white/[0.04]' : 'bg-slate-100'}`}>
              {[
                { id: 'text' as PickKind, label: 'Text', icon: Type },
                { id: 'ink' as PickKind, label: 'Images', icon: Shapes },
                { id: 'both' as PickKind, label: 'Both', icon: Eraser },
              ].map(({ id, label: text, icon: Icon }) => (
                <button
                  key={id}
                  onClick={() => setPickKind(id)}
                  className={`py-1.5 rounded-lg text-[11px] font-bold flex items-center justify-center gap-1 transition ${
                    pickKind === id
                      ? dark
                        ? 'bg-rose-500/20 text-rose-300'
                        : 'bg-white text-rose-600 shadow'
                      : dark
                      ? 'text-slate-400 hover:text-slate-200'
                      : 'text-slate-500 hover:text-slate-800'
                  }`}
                >
                  <Icon className="w-3 h-3" /> {text}
                </button>
              ))}
            </div>
            <p className={`mt-1 text-[10px] leading-snug ${muted}`}>
              “Images” also erases vector shapes, stamps, signatures and scans inside the box — not just the
              letters.
            </p>
          </div>

          {/* repeated headers / footers */}
          <button
            onClick={detectRepeated}
            disabled={!pdf || repeatedBusy || numPages < 2}
            className={`w-full py-2 rounded-xl text-[11px] font-bold flex items-center justify-center gap-1.5 border transition disabled:opacity-40 ${
              dark
                ? 'border-white/[0.1] text-slate-200 hover:bg-white/[0.06]'
                : 'border-slate-200 text-slate-700 hover:bg-slate-50'
            }`}
          >
            {repeatedBusy ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Copy className="w-3.5 h-3.5 text-rose-500" />}
            Find repeated headers
          </button>
          {repeated.length > 0 && (
            <div className={`rounded-xl border p-2.5 space-y-1.5 ${dark ? 'border-white/[0.08]' : 'border-slate-200 bg-white'}`}>
              <span className={`text-[10px] font-bold uppercase tracking-wider ${muted}`}>
                {repeated.length} repeating region{repeated.length === 1 ? '' : 's'}
              </span>
              {repeated.slice(0, 6).map((band, index) => (
                <button
                  key={index}
                  onClick={() => removeRepeatedEverywhere(band)}
                  className={`w-full flex items-center justify-between gap-2 px-2 py-1.5 rounded-lg text-[11px] font-bold border transition ${
                    dark
                      ? 'border-white/[0.08] text-slate-200 hover:border-rose-400/60 hover:bg-rose-500/10'
                      : 'border-slate-200 text-slate-700 hover:border-rose-300 hover:bg-rose-50'
                  }`}
                  title="Remove this text on every page it appears"
                >
                  <span className="flex items-center gap-1.5">
                    <Scissors className="w-3 h-3 text-rose-500" />
                    {band.rect.y0 < 80 ? 'Top band' : 'Repeating text'} · {band.pageCount} pages
                  </span>
                  <span className={muted}>remove</span>
                </button>
              ))}
            </div>
          )}

          <div
            className={`rounded-xl border p-3 space-y-2 ${
              dark ? 'bg-white/[0.03] border-white/[0.08]' : 'bg-rose-50/50 border-rose-100'
            }`}
          >
            <div className="flex items-center justify-between text-[11px] font-mono">
              <span className={muted}>Selected on this page</span>
              <span className="text-rose-500 font-bold">
                {selectedIndices.length} text {selectedIndices.length === 1 ? 'piece' : 'pieces'}
              </span>
            </div>
            <div className="flex items-center justify-between text-[11px] font-mono">
              <span className={muted}>Picked ink areas</span>
              <span className={`font-bold ${heading}`}>
                {pageInkAreas.length} here · {totalInkAreas} total
              </span>
            </div>
            {pageInkAreas.length > 0 && (
              <div className="flex flex-wrap gap-1 pt-0.5">
                {pageInkAreas.map((area, index) => (
                  <button
                    key={index}
                    onClick={() => removeInkArea(index)}
                    className={`px-1.5 py-0.5 rounded-md text-[10px] font-bold border flex items-center gap-1 ${
                      dark
                        ? 'border-rose-500/40 text-rose-300 hover:bg-rose-500/15'
                        : 'border-rose-200 text-rose-600 hover:bg-rose-50'
                    }`}
                    title="Remove this area from the selection"
                  >
                    {Math.round(area.w * 100)}×{Math.round(area.h * 100)}%
                    <X className="w-2.5 h-2.5" />
                  </button>
                ))}
              </div>
            )}
            <div className="flex gap-2 pt-1">
              <button
                onClick={() => clearTextSelection(false)}
                disabled={!selectedIndices.length}
                className={`flex-1 py-1.5 rounded-lg text-[11px] font-bold border transition disabled:opacity-40 ${
                  dark ? 'border-white/[0.1] text-slate-200' : 'border-slate-200 text-slate-700 bg-white'
                }`}
              >
                Clear page
              </button>
              <button
                onClick={() => clearTextSelection(true)}
                disabled={!totalSelectedText}
                className={`flex-1 py-1.5 rounded-lg text-[11px] font-bold border transition disabled:opacity-40 ${
                  dark ? 'border-white/[0.1] text-slate-200' : 'border-slate-200 text-slate-700 bg-white'
                }`}
              >
                Clear all
              </button>
            </div>
            {(pageInkAreas.length > 0 || totalInkAreas > 0) && (
              <div className="flex gap-2">
                <button
                  onClick={() => clearInkSelection(false)}
                  disabled={!pageInkAreas.length}
                  className={`flex-1 py-1.5 rounded-lg text-[11px] font-bold border transition disabled:opacity-40 ${
                    dark ? 'border-white/[0.1] text-slate-200' : 'border-slate-200 text-slate-700 bg-white'
                  }`}
                >
                  Clear ink (page)
                </button>
                <button
                  onClick={() => clearInkSelection(true)}
                  disabled={!totalInkAreas}
                  className={`flex-1 py-1.5 rounded-lg text-[11px] font-bold border transition disabled:opacity-40 ${
                    dark ? 'border-white/[0.1] text-slate-200' : 'border-slate-200 text-slate-700 bg-white'
                  }`}
                >
                  Clear ink (all)
                </button>
              </div>
            )}
          </div>
        </div>

        <div className={`h-px ${dark ? 'bg-white/[0.08]' : 'bg-slate-200'}`} />

        {/* Output */}
        <div className="space-y-3">
          <h4 className={`font-display text-lg font-bold ${heading}`}>Output</h4>
          <label className={`flex items-start gap-2 text-xs cursor-pointer ${heading}`}>
            <input
              type="checkbox"
              checked={flatten}
              onChange={(e) => setFlatten(e.target.checked)}
              className="w-4 h-4 mt-0.5 accent-rose-600"
            />
            <span>
              Flatten to images (maximum privacy)
              <span className={`block text-[10px] ${muted}`}>
                Every page becomes a picture: no text layer, no metadata, nothing recoverable.
              </span>
            </span>
          </label>
          {flatten && (
            <div>
              <div className="flex items-center justify-between">
                <span className={label}>Render quality</span>
                <span className="text-xs font-bold text-rose-500">{dpi} DPI</span>
              </div>
              <input
                type="range"
                min={96}
                max={300}
                step={6}
                value={dpi}
                onChange={(e) => setDpi(parseInt(e.target.value, 10))}
                className="w-full accent-rose-600"
              />
            </div>
          )}
        </div>

        {/* Result / export */}
        <div
          className={`lg:sticky lg:bottom-0 z-20 -mx-5 px-5 pt-3 pb-1 mt-1 border-t backdrop-blur-md ${
            dark
              ? 'bg-[#0D0F17]/95 border-white/[0.08]'
              : 'bg-white/95 border-slate-200'
          }`}
        >
          {resultInfo ? (
            <div className="space-y-1.5">
              <div className="flex gap-2">
                <button
                  onClick={download}
                  className="flex-1 py-3.5 rounded-xl font-bold text-white flex items-center justify-center gap-2 bg-gradient-to-r from-emerald-600 to-teal-500 shadow-lg shadow-emerald-900/30 hover:brightness-110 transition"
                >
                  <Download className="w-4 h-4" /> Download PDF
                </button>
                <button
                  onClick={downloadCombined}
                  title="Merge the cropped pages with the untouched ones"
                  disabled={busy}
                  className={`px-3.5 rounded-xl border transition disabled:opacity-40 ${
                    dark
                      ? 'border-white/[0.12] text-slate-300 hover:bg-white/[0.06]'
                      : 'border-slate-200 text-slate-600 hover:bg-slate-50 bg-white'
                  }`}
                >
                  <Layers className="w-4 h-4" />
                </button>
                <button
                  onClick={dismissResult}
                  title="Keep editing"
                  className={`px-3.5 rounded-xl border transition ${
                    dark
                      ? 'border-white/[0.12] text-slate-300 hover:bg-white/[0.06]'
                      : 'border-slate-200 text-slate-600 hover:bg-slate-50 bg-white'
                  }`}
                >
                  <PencilLine className="w-4 h-4" />
                </button>
              </div>
              <p className={`text-[10px] font-mono text-center truncate ${muted}`} title={resultInfo.name}>
                {resultInfo.name} · {formatBytes(resultInfo.size)}
              </p>
            </div>
          ) : (
            <>
              <button
                onClick={runCrop}
                disabled={!pdf || busy || loading || croppedPageCount === 0}
                className="w-full py-3.5 rounded-xl font-bold text-white flex items-center justify-center gap-2 bg-gradient-to-r from-rose-600 via-rose-500 to-amber-500 shadow-lg shadow-rose-900/40 hover:brightness-110 transition disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {busy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Scissors className="w-4 h-4" />}
                {busy ? 'Cropping…' : `Crop ${croppedPageCount || ''} ${croppedPageCount === 1 ? 'page' : 'pages'}`}
              </button>
              <p className={`text-center text-[10px] mt-2 ${muted}`}>
                Runs locally in your browser · nothing is uploaded
              </p>
            </>
          )}
        </div>
        {/* keeps the last control clear of the sticky action bar */}
        <div className="h-1" aria-hidden />
      </div>

      {/* ================= WORKSPACE ================= */}
      <div className="space-y-4 min-w-0">
        {error && (
          <div className="flex items-center justify-between gap-3 px-4 py-3 rounded-xl text-sm bg-red-500/10 border border-red-500/30 text-red-400">
            <span className="flex items-center gap-2">
              <X className="w-4 h-4" /> {error}
            </span>
            <button onClick={() => setError(null)} aria-label="Dismiss">
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {!file ? (
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              const dropped = e.dataTransfer.files?.[0];
              if (dropped) loadFile(dropped);
            }}
            className={`rounded-2xl border-2 border-dashed min-h-[460px] flex flex-col items-center justify-center text-center p-8 transition ${
              dragOver
                ? 'border-rose-500 bg-rose-500/10'
                : dark
                ? 'border-white/[0.14] bg-white/[0.02]'
                : 'border-slate-300 bg-slate-50'
            }`}
          >
            <div className="w-24 h-24 rounded-3xl bg-gradient-to-br from-rose-500 to-amber-500 flex items-center justify-center shadow-xl mb-5">
              <Crop className="w-11 h-11 text-white" />
            </div>
            <h3 className={`font-display text-2xl font-bold ${heading}`}>Crop PDF with text clean-up</h3>
            <p className={`mt-1 mb-6 max-w-md text-sm ${muted}`}>
              Draw a crop box on any page and the text you cut away is erased from the file — not just hidden. Switch to
              Pick text to delete any other line, word or signature you point at.
            </p>
            <button
              onClick={() => fileRef.current?.click()}
              disabled={loading}
              className="px-8 py-3.5 rounded-xl font-bold text-white bg-gradient-to-r from-rose-600 to-amber-500 shadow-lg shadow-rose-900/30 hover:brightness-110 transition flex items-center gap-2"
            >
              {loading ? <Loader2 className="w-4 h-4 animate-spin" /> : <UploadCloud className="w-4 h-4" />}
              {loading ? 'Opening…' : 'Select PDF'}
            </button>
            <p className={`mt-4 text-sm ${muted}`}>or drop the file here</p>
            <div className="flex flex-wrap justify-center gap-2 mt-5">
              {[
                { icon: Lock, text: 'No upload' },
                { icon: Zap, text: 'Vector-preserving' },
                { icon: Eraser, text: 'Text really deleted' },
              ].map(({ icon: Icon, text }) => (
                <span
                  key={text}
                  className={`px-3 py-1.5 rounded-full text-xs font-semibold border flex items-center gap-1.5 ${
                    dark ? 'border-white/[0.1] text-slate-300' : 'border-slate-200 text-slate-600 bg-white'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" /> {text}
                </span>
              ))}
            </div>
          </div>
        ) : (
          <>
            {/* Toolbar */}
            <div className={`rounded-2xl border px-4 py-2.5 flex flex-wrap items-center justify-between gap-3 ${panel}`}>
              <div className="flex items-center gap-2 min-w-0">
                {resultInfo ? (
                  <div className={`flex items-center p-0.5 rounded-xl border ${dark ? 'border-white/[0.08] bg-white/[0.03]' : 'border-slate-200 bg-slate-50'}`}>
                    <button
                      onClick={() => setTargetPage(pageIndex)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-bold flex items-center gap-1 transition ${
                        !showingResult
                          ? dark
                            ? 'bg-white/10 text-white'
                            : 'bg-white text-slate-900 shadow-xs'
                          : muted
                      }`}
                    >
                      <Crop className="w-3 h-3" /> Original
                    </button>
                    <button
                      onClick={() => setTargetPage(null)}
                      className={`px-2.5 py-1 rounded-lg text-[11px] font-bold flex items-center gap-1 transition ${
                        showingResult
                          ? dark
                            ? 'bg-emerald-500/20 text-emerald-300'
                            : 'bg-white text-emerald-700 shadow-xs'
                          : muted
                      }`}
                    >
                      <Eye className="w-3 h-3" /> Result
                    </button>
                  </div>
                ) : (
                  <FileText className="w-4 h-4 text-rose-500 shrink-0" />
                )}
                <span className={`text-xs font-semibold truncate max-w-[180px] ${heading}`}>
                  {showingResult ? resultInfo?.name : file.name}
                </span>
                <span className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${dark ? 'bg-white/[0.06] text-slate-400' : 'bg-slate-100 text-slate-600'}`}>
                  {numPages} {numPages === 1 ? 'page' : 'pages'} ·{' '}
                  {formatBytes(showingResult && resultInfo ? resultInfo.size : file.size)}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => setPageIndex((p) => Math.max(0, p - 1))}
                  disabled={pageIndex === 0}
                  className="p-1.5 rounded-lg disabled:opacity-30 glass-card-interactive"
                  title="Previous page"
                >
                  <ChevronLeft className="w-4 h-4" />
                </button>
                <span className={`font-mono text-xs tabular-nums ${muted}`}>
                  <strong className={heading}>{pageIndex + 1}</strong> / {numPages}
                </span>
                <button
                  onClick={() => setPageIndex((p) => Math.min(numPages - 1, p + 1))}
                  disabled={pageIndex >= numPages - 1}
                  className="p-1.5 rounded-lg disabled:opacity-30 glass-card-interactive"
                  title="Next page"
                >
                  <ChevronRight className="w-4 h-4" />
                </button>
                <div className={`flex items-center rounded-xl border px-1 ${dark ? 'border-white/[0.08]' : 'border-slate-200'}`}>
                  <button
                    onClick={() => setZoom((z) => Math.max(0.5, Math.round((z - 0.2) * 10) / 10))}
                    className="p-1.5 text-slate-400 hover:text-white"
                    title="Zoom out"
                  >
                    <ZoomOut className="w-3.5 h-3.5" />
                  </button>
                  <span className={`px-1 text-[11px] font-mono ${muted}`}>{Math.round(zoom * 100)}%</span>
                  <button
                    onClick={() => setZoom((z) => Math.min(2.4, Math.round((z + 0.2) * 10) / 10))}
                    className="p-1.5 text-slate-400 hover:text-white"
                    title="Zoom in"
                  >
                    <ZoomIn className="w-3.5 h-3.5" />
                  </button>
                </div>
                <button
                  onClick={resetPage}
                  className={`px-2.5 py-1.5 rounded-lg text-[11px] font-bold border flex items-center gap-1 ${
                    dark ? 'border-white/[0.1] text-slate-300' : 'border-slate-200 text-slate-600 bg-white'
                  }`}
                  title="Reset this page"
                >
                  <RotateCcw className="w-3 h-3" /> Reset
                </button>
              </div>
            </div>

            {showingResult && previewFile ? (
              <div className="space-y-3">
                <PDFPreview
                  file={previewFile}
                  fileName={resultInfo?.name}
                  fileSize={resultInfo?.size}
                  theme={theme}
                  className="animate-fade-in"
                />
                {editStats && (
                  <div
                    className={`rounded-xl border px-4 py-2.5 text-[11px] flex items-start gap-2 ${
                      editStats.verified
                        ? dark
                          ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300'
                          : 'border-emerald-200 bg-emerald-50 text-emerald-800'
                        : dark
                        ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                        : 'border-amber-200 bg-amber-50 text-amber-800'
                    }`}
                  >
                    {editStats.verified ? (
                      <Check className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                    ) : (
                      <AlertTriangle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                    )}
                    <span>
                      {editStats.verified ? (
                        <>
                          Verified: {editStats.glyphs} character{editStats.glyphs === 1 ? '' : 's'}
                          {editStats.paths > 0 && `, ${editStats.paths} shape${editStats.paths === 1 ? '' : 's'}`}
                          {editStats.images > 0 && `, ${editStats.images} image${editStats.images === 1 ? '' : 's'}`}{' '}
                          deleted from the file — 0 remain in the removed areas. Nothing is left to copy or search.
                        </>
                      ) : (
                        <>
                          {editStats.glyphs} characters deleted, but {editStats.leftBehind} could not be removed
                          (unusual font encoding). Turn on “Flatten to an image” to guarantee a clean output.
                        </>
                      )}
                    </span>
                  </div>
                )}
                {resultStale && (
                  <div
                    className={`rounded-xl border px-4 py-2.5 text-[11px] font-mono ${
                      dark
                        ? 'border-amber-500/30 bg-amber-500/10 text-amber-300'
                        : 'border-amber-200 bg-amber-50 text-amber-800'
                    }`}
                  >
                    Crop settings changed after this export — run the crop again to refresh the result.
                  </div>
                )}
              </div>
            ) : tooLargeForPreview && showingResult ? (
              <div className={`rounded-2xl border p-8 text-center space-y-2 ${panel}`}>
                <Eye className="w-6 h-6 text-rose-500 mx-auto" />
                <p className={`text-sm font-bold ${heading}`}>Result ready ({formatBytes(resultInfo?.size ?? 0)})</p>
                <p className={`text-xs ${muted}`}>Too large to preview in the browser — download it to check.</p>
              </div>
            ) : (
            <div className="grid xl:grid-cols-[1fr_248px] gap-4 items-start">
              {/* Stage */}
              <div className={`rounded-2xl border p-4 ${panel}`}>
                <div className={`flex items-center justify-between mb-3 text-[11px] font-mono ${muted}`}>
                  <span className="flex items-center gap-1.5">
                    {mode === 'crop' ? (
                      <>
                        <Crop className="w-3.5 h-3.5 text-rose-500" /> Drag the box or its handles
                      </>
                    ) : (
                      <>
                        <MousePointer2 className="w-3.5 h-3.5 text-rose-500" />{' '}
                        {pickKind === 'text'
                          ? 'Tap words or drag across lines to delete'
                          : pickKind === 'ink'
                          ? 'Box a signature, stamp or image to erase it completely'
                          : 'Tap words or box any ink — text, shapes and images go'}
                      </>
                    )}
                  </span>
                  <span>
                    {pageHits.length} text runs on page
                    {selectedIndices.length > 0 && (
                      <span className="text-rose-500 font-bold"> · {selectedIndices.length} marked</span>
                    )}
                  </span>
                </div>

                <div
                  className={`relative mx-auto w-fit max-w-full rounded-lg overflow-hidden ${dark ? 'bg-black/40' : 'bg-slate-100'}`}
                  style={{ touchAction: 'none' }}
                >
                  <div ref={stageRef} className="relative select-none" style={{ width: pageSize.width || 1 }}>
                    <canvas ref={canvasRef} className="block rounded" />
                    {rendering && (
                      <div className={`absolute inset-0 flex items-center justify-center backdrop-blur-[1px] ${dark ? 'bg-black/40' : 'bg-white/50'}`}>
                        <Loader2 className="w-6 h-6 text-rose-500 animate-spin" />
                      </div>
                    )}

                    {/* crop overlay */}
                    {mode === 'crop' && pageSize.width > 0 && (
                      <>
                        <div
                          className="absolute inset-0"
                          onPointerDown={(e) => {
                            if (e.target !== e.currentTarget) return;
                            startDrag(e, 'new');
                          }}
                          style={{ cursor: 'crosshair' }}
                        />
                        <div className="absolute inset-0 pointer-events-none">
                          <div
                            className="absolute bg-black/45"
                            style={{ left: 0, top: 0, right: 0, height: rectPx.top }}
                          />
                          <div
                            className="absolute bg-black/45"
                            style={{ left: 0, bottom: 0, right: 0, height: Math.max(0, pageSize.height - rectPx.top - rectPx.height) }}
                          />
                          <div
                            className="absolute bg-black/45"
                            style={{ left: 0, top: rectPx.top, width: rectPx.left, height: rectPx.height }}
                          />
                          <div
                            className="absolute bg-black/45"
                            style={{
                              left: rectPx.left + rectPx.width,
                              top: rectPx.top,
                              right: 0,
                              height: rectPx.height,
                            }}
                          />
                        </div>
                        <div
                          className="absolute border-2 border-rose-500 cursor-move"
                          style={{
                            left: rectPx.left,
                            top: rectPx.top,
                            width: rectPx.width,
                            height: rectPx.height,
                            boxShadow: '0 0 0 1px rgba(0,0,0,.35)',
                          }}
                          onPointerDown={(e) =>
                            startDrag(e, isFullPageRect(currentRect) ? 'new' : 'move')
                          }
                        >
                          <div className="absolute inset-0 opacity-70"
                            style={{
                              backgroundImage:
                                'repeating-linear-gradient(90deg, rgba(244,63,94,.35) 0 8px, transparent 8px 16px), repeating-linear-gradient(0deg, rgba(244,63,94,.35) 0 8px, transparent 8px 16px)',
                              backgroundSize: '100% 1px, 1px 100%',
                              backgroundPosition: '0 33.33%, 33.33% 0',
                              backgroundRepeat: 'no-repeat',
                            }}
                          />
                          <span className="absolute -top-6 left-0 text-[10px] font-mono font-bold text-white bg-rose-600 px-1.5 py-0.5 rounded whitespace-nowrap">
                            {Math.round(currentRect.w * 100)}% × {Math.round(currentRect.h * 100)}%
                          </span>
                        </div>
                        {handleSelections.map((h) => (
                          <div
                            key={h.kind}
                            onPointerDown={(e) => startDrag(e, h.kind)}
                            style={{
                              left: h.left,
                              top: h.top,
                              cursor: h.cursor,
                            }}
                            className="absolute w-[11px] h-[11px] bg-white border-2 border-rose-500 rounded-[3px] shadow"
                          />
                        ))}
                      </>
                    )}

                    {/* text picking overlay */}
                    {mode === 'text' && pageSize.width > 0 && (
                      <>
                        <div
                          className="absolute inset-0"
                          onPointerDown={(e) => {
                            if (e.target !== e.currentTarget) return;
                            startDrag(e, 'text');
                          }}
                          style={{ cursor: 'text' }}
                        />
                        {pageHits.map((hit) => {
                          const isSelected = selectedIndices.includes(hit.index);
                          return (
                            <button
                              key={hit.index}
                              onPointerDown={(e) => {
                                e.stopPropagation();
                                toggleTextHit(hit.index);
                              }}
                              title={isSelected ? 'Restore this text' : 'Delete this text'}
                              className={`absolute transition-colors ${
                                isSelected
                                  ? 'bg-rose-500/35 ring-1 ring-rose-500'
                                  : 'hover:bg-amber-400/25 ring-1 ring-transparent hover:ring-amber-400/60'
                              }`}
                              style={{
                                left: hit.px.left,
                                top: hit.px.top,
                                width: Math.max(2, hit.px.right - hit.px.left),
                                height: Math.max(2, hit.px.bottom - hit.px.top),
                                lineHeight: 0,
                              }}
                            >
                              {isSelected && (
                                <span
                                  className="absolute left-0 right-0 top-1/2 h-[1.5px] bg-rose-600"
                                  aria-hidden
                                />
                              )}
                            </button>
                          );
                        })}
                        {/* picked ink areas (stamps, signatures, images) */}
                        {pageInkAreas.map((area, index) => (
                          <div
                            key={index}
                            className="absolute border-2 border-dashed border-rose-500/90 bg-rose-500/15 flex items-start justify-end"
                            style={{
                              left: area.x * pageSize.width,
                              top: area.y * pageSize.height,
                              width: area.w * pageSize.width,
                              height: area.h * pageSize.height,
                            }}
                          >
                            <button
                              onPointerDown={(e) => {
                                e.stopPropagation();
                                removeInkArea(index);
                              }}
                              title="Remove this ink area"
                              className="m-0.5 p-0.5 rounded bg-rose-600 text-white hover:bg-rose-500"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </div>
                        ))}
                        {/* remember the chosen crop area as a helper boundary */}
                        {!isFullPageRect(currentRect) && (
                          <div
                            className="absolute border border-dashed border-sky-400/80 pointer-events-none"
                            style={{
                              left: rectPx.left,
                              top: rectPx.top,
                              width: rectPx.width,
                              height: rectPx.height,
                            }}
                          >
                            <span className="absolute -top-5 left-0 text-[9px] font-mono font-bold text-sky-200 bg-sky-600/90 px-1 py-0.5 rounded whitespace-nowrap">
                              crop box
                            </span>
                          </div>
                        )}
                      </>
                    )}

                    {selectionBox && (
                      <div
                        className="absolute border-2 border-dashed border-amber-400 bg-amber-400/20 pointer-events-none"
                        style={{
                          left: selectionBox.x * pageSize.width,
                          top: selectionBox.y * pageSize.height,
                          width: selectionBox.w * pageSize.width,
                          height: selectionBox.h * pageSize.height,
                        }}
                      />
                    )}
                  </div>
                </div>

                <div className={`mt-3 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono ${muted}`}>
                  <span>
                    {hideCroppedText ? (
                      <span className="flex items-center gap-1.5">
                        <Eraser className="w-3.5 h-3.5 text-rose-500" /> everything outside the box is deleted for good
                      </span>
                    ) : (
                      <span className="flex items-center gap-1.5">
                        <Highlighter className="w-3.5 h-3.5 text-amber-500" /> crop only, text layer preserved
                      </span>
                    )}
                  </span>
                  {hoverReport && hoverReport.total > 0 ? (
                    <span className="flex items-center gap-2">
                      <Shapes className="w-3.5 h-3.5 text-rose-500" />
                      in box: {hoverReport.glyphs} char · {hoverReport.paths} shape
                      {hoverReport.paths === 1 ? '' : 's'} · {hoverReport.xobjects} image
                      {hoverReport.xobjects === 1 ? '' : 's'}
                    </span>
                  ) : (
                    <span>{croppedPageCount} of {numPages} pages will change</span>
                  )}
                </div>
              </div>

              {/* Live result preview */}
              <div className={`rounded-2xl border p-4 space-y-3 ${panel}`}>
                <div className="flex items-center gap-1.5 text-xs font-bold">
                  <Eye className="w-3.5 h-3.5 text-rose-500" />
                  <span className={heading}>Page {pageIndex + 1} result</span>
                </div>
                <div className={`rounded-xl overflow-hidden flex items-center justify-center p-2 ${dark ? 'bg-black/30' : 'bg-slate-100'}`}>
                  {pageSize.width > 0 ? (
                    <canvas
                      ref={miniRef}
                      className="rounded bg-white shadow max-w-full"
                      style={{
                        width: 200,
                        height: Math.max(
                          40,
                          Math.min(
                            300,
                            200 * ((currentRect.h * pageSize.height) / Math.max(1, currentRect.w * pageSize.width)),
                          ),
                        ),
                      }}
                    />
                  ) : (
                    <div className={`text-xs ${muted}`}>Rendering…</div>
                  )}
                </div>

                <div className={`space-y-1.5 text-[11px] font-mono ${muted}`}>
                  <div className="flex items-center justify-between">
                    <span>New size</span>
                    <span className={`font-bold ${heading}`}>
                      {Math.round(currentRect.w * (pageSize.width / zoom || 0))} ×{' '}
                      {Math.round(currentRect.h * (pageSize.height / zoom || 0))} px
                    </span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span>Pages cropped</span>
                    <span className={`font-bold ${heading}`}>{croppedPageCount}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span>Text runs deleted</span>
                    <span className={`font-bold ${heading}`}>{totalSelectedText}</span>
                  </div>
                  <div className="flex items-center justify-between">
                    <span>Output</span>
                    <span className={`font-bold ${heading}`}>{flatten ? `Flattened ${dpi} DPI` : 'Vector PDF'}</span>
                  </div>
                </div>

                {pageHits.length === 0 && !rendering && (
                  <p className={`text-[11px] leading-relaxed ${muted}`}>
                    <Sparkles className="w-3 h-3 inline text-amber-500 mr-1" />
                    This page has no selectable text (likely a scan). Use flatten mode to be extra safe.
                  </p>
                )}
              </div>
            </div>
            )}

            {pageHits.length > 0 && (
              <div className={`rounded-2xl border p-4 ${panel}`}>
                <div className="flex items-center justify-between mb-2">
                  <span className={`text-xs font-bold flex items-center gap-1.5 ${heading}`}>
                    <Type className="w-3.5 h-3.5 text-rose-500" /> Text on this page
                  </span>
                  {selectedIndices.length > 0 && (
                    <button
                      onClick={() => clearTextSelection(false)}
                      className="text-[11px] font-bold text-rose-500 hover:text-rose-400 flex items-center gap-1"
                    >
                      <Check className="w-3 h-3" /> clear page selection
                    </button>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5 max-h-28 overflow-y-auto">
                  {pageHits.slice(0, 240).map((hit) => {
                    const isSelected = selectedIndices.includes(hit.index);
                    return (
                      <button
                        key={hit.index}
                        onClick={() => toggleTextHit(hit.index)}
                        className={`px-2 py-1 rounded-md text-[11px] border transition max-w-[220px] truncate ${
                          isSelected
                            ? 'bg-rose-500/20 border-rose-500/60 text-rose-400 line-through'
                            : dark
                            ? 'border-white/[0.08] text-slate-300 hover:border-rose-400/50'
                            : 'border-slate-200 text-slate-700 hover:border-rose-300 bg-white'
                        }`}
                        title={hit.str}
                      >
                        {hit.str.slice(0, 40) || 'text block'}
                      </button>
                    );
                  })}
                  {pageHits.length > 240 && (
                    <span className={`text-[11px] ${muted}`}>+{pageHits.length - 240} more…</span>
                  )}
                </div>
              </div>
            )}
          </>
        )}

        <input
          ref={fileRef}
          type="file"
          accept="application/pdf,.pdf"
          className="hidden"
          onChange={(e) => {
            const chosen = e.target.files?.[0];
            if (chosen) loadFile(chosen);
            e.target.value = '';
          }}
        />
      </div>
    </div>
  );
}
