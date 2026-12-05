// Reads handwriting with TrOCR (Microsoft's handwriting model) running inside the
// browser via Transformers.js. The model (~63 MB) downloads once and is cached by the
// browser; your pages never leave this device.

const TJS = 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1/dist/transformers.min.js';
const MODEL = 'Xenova/trocr-small-handwritten';

let loading = null;

export function readerLoaded() { return loading !== null; }

export function loadReader(onProgress) {
  if (!loading) {
    loading = (async () => {
      const { pipeline, env } = await import(TJS);
      env.allowLocalModels = false;
      const files = new Map();
      return pipeline('image-to-text', MODEL, {
        dtype: 'q8',
        progress_callback: (e) => {
          if (e.status === 'progress' && e.total) {
            files.set(e.file, [e.loaded, e.total]);
            let l = 0, t = 0;
            for (const [a, b] of files.values()) { l += a; t += b; }
            onProgress?.(l / t);
          }
        },
      });
    })().catch((err) => { loading = null; throw err; });
  }
  return loading;
}

/**
 * The model was trained on dark ink scanned on white paper. Colored ink (blue, red,
 * green…) straight from the PDF makes it hallucinate, so turn every line into
 * high-contrast gray first: anything colored or dark becomes near-black.
 */
function prepare(src, pad = 16) {
  const c = document.createElement('canvas');
  c.width = src.width + pad * 2; c.height = src.height + pad * 2;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.fillStyle = '#fff'; x.fillRect(0, 0, c.width, c.height);
  x.drawImage(src, pad, pad);
  const img = x.getImageData(0, 0, c.width, c.height), d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i], g = d[i + 1], b = d[i + 2];
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    let v = Math.min(0.3 * r + 0.59 * g + 0.11 * b, 255 - chroma * 1.5);
    if (v < 200) v = Math.max(0, (v - 40) * 0.6);
    d[i] = d[i + 1] = d[i + 2] = v; d[i + 3] = 255;
  }
  x.putImageData(img, 0, 0);
  return c;
}

/** canvases: one per handwritten line. Returns the text of each line. */
export async function readLines(canvases, onProgress) {
  const ocr = await loadReader(onProgress);
  const out = [];
  for (const c of canvases) {
    const aspect = c.width / Math.max(1, c.height);
    const res = await ocr(prepare(c).toDataURL('image/png'), { max_new_tokens: Math.max(6, Math.min(48, Math.round(aspect * 2) + 4)) });
    // The model likes to end lines with a period nobody wrote.
    const text = (res?.[0]?.generated_text || '').trim().replace(/(\w)\.$/, '$1');
    out.push(looksLikeJunk(text, aspect) ? '' : text);
  }
  return out;
}

/**
 * Circles, arrows and doodles aren't words, but the model always answers with
 * something. Throw away answers that repeat themselves or are far longer than
 * the ink could hold.
 */
function looksLikeJunk(text, aspect) {
  if (!text) return true;
  if (text.length > aspect * 3.5 + 8) return true;
  const words = text.toLowerCase().split(/\s+/);
  for (let i = 2; i < words.length; i++) if (words[i] === words[i - 1] && words[i] === words[i - 2]) return true;
  if (/^[\s0oO()[\]|.,'"-]+$/.test(text)) return true;
  return false;
}
