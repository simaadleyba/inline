// Shared PDF.js setup and helpers.
//
// The modern PDF.js build needs Safari 17.4+ (Promise.withResolvers, AbortSignal.any).
// Older WebKit (macOS 13 without Safari updates) gets PDF.js's own legacy build.
const MODERN = typeof Promise.withResolvers === 'function' && typeof AbortSignal?.any === 'function';
const BASE = MODERN ? '/vendor/pdfjs/' : '/vendor/pdfjs/legacy/';
const pdfjsLib = await import(BASE + 'build/pdf.mjs');

globalThis.pdfjsLib = pdfjsLib; // pdf_viewer.mjs reads it from here
pdfjsLib.GlobalWorkerOptions.workerSrc = BASE + 'build/pdf.worker.mjs';

export { pdfjsLib };
export const pdfjsBuild = MODERN ? 'modern' : 'legacy';

let viewerMod = null;
export async function viewerLib() {
  viewerMod ||= await import(BASE + 'web/pdf_viewer.mjs');
  return viewerMod;
}

export function openPdf(paperId) {
  return pdfjsLib.getDocument({
    url: `/api/papers/${paperId}/pdf`,
    cMapUrl: '/vendor/pdfjs/cmaps/',
    cMapPacked: true,
    standardFontDataUrl: '/vendor/pdfjs/standard_fonts/',
  }).promise;
}

export async function renderThumb(doc, width = 360) {
  const page = await doc.getPage(1);
  const vp1 = page.getViewport({ scale: 1 });
  const vp = page.getViewport({ scale: width / vp1.width });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(vp.width);
  canvas.height = Math.round(vp.height);
  await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
  return new Promise((r) => canvas.toBlob(r, 'image/png'));
}

const BAD_TITLE = /^(untitled|microsoft word|document\d*|main|paper|title|arxiv|pdf|slides?)\b|\.(dvi|pdf|docx?|tex|ps)$/i;

// Title from PDF metadata, else the largest text near the top of page 1.
export async function guessMeta(doc) {
  let title = '', authors = '';
  try {
    const { info } = await doc.getMetadata();
    if (info?.Title && info.Title.trim().length > 6 && !BAD_TITLE.test(info.Title.trim())) title = info.Title.trim();
    if (info?.Author && info.Author.trim().length > 2 && !/^(admin|user|author)$/i.test(info.Author.trim())) authors = info.Author.trim();
  } catch {}
  if (!title) {
    const page = await doc.getPage(1);
    const vp = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    const items = tc.items.filter((it) =>
      it.str && it.str.trim() &&
      Math.abs(it.transform[1]) < 0.01 && Math.abs(it.transform[2]) < 0.01 && // skip rotated text (arXiv sidebar)
      it.transform[5] > vp.height * 0.35);
    const size = (it) => Math.abs(it.transform[3]) || it.height;
    const max = Math.max(0, ...items.map(size));
    const big = items.filter((it) => size(it) >= max * 0.9);
    title = big.map((it) => it.str).join(' ').replace(/\s+/g, ' ').trim().slice(0, 220);
    if (title.length < 6) title = '';
  }
  return { title, authors };
}
