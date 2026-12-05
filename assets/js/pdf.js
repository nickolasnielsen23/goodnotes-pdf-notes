// Loads PDF.js (Mozilla's PDF renderer) from a pinned CDN version.
const VERSION = '4.10.38';
const BASE = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${VERSION}`;

export const pdfjsLib = await import(`${BASE}/build/pdf.min.mjs`);
pdfjsLib.GlobalWorkerOptions.workerSrc = `${BASE}/build/pdf.worker.min.mjs`;

/** Open a PDF from bytes. PDF.js takes ownership of the buffer, so pass a copy. */
export function openPdf(bytes) {
  return pdfjsLib.getDocument({
    data: bytes,
    cMapUrl: `${BASE}/cmaps/`,
    cMapPacked: true,
    standardFontDataUrl: `${BASE}/standard_fonts/`,
    isEvalSupported: false,
  }).promise;
}
