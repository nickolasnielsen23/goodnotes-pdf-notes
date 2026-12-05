// Finds the notes on a PDF page. Four strategies:
//
//  annotations  GoodNotes "Editable" export (and Acrobat, Notability, ...): every stroke,
//               highlight and text box is a PDF annotation. Exact.
//  vector       GoodNotes "Flattened" export: the original page is drawn first (as one
//               big Form XObject) and your ink is painted on top as vector paths. We walk
//               the page's drawing commands and keep what was drawn on top.
//  color        Rasterized exports / scans: find colored ink by pixel color.
//  diff         Compare against the original PDF you annotated: anything that changed.
//
// Every strategy returns "marks" (boxes in page pixels at scale 1, top-left origin);
// clusterMarks() then groups nearby strokes of the same pen into notes.

import { pdfjsLib } from './pdf.js';

const OPS = pdfjsLib.OPS;

export const KINDS = {
  ink: { label: 'Handwriting', icon: 'pen' },
  highlight: { label: 'Highlight', icon: 'highlighter' },
  text: { label: 'Comment', icon: 'comment' },
  shape: { label: 'Shape', icon: 'shape' },
  image: { label: 'Image', icon: 'image' },
  mark: { label: 'Marked area', icon: 'frame' },
};

// ------------------------------------------------------------------ colors
export const NAMED = {
  Black: '#2b2b2b', Gray: '#868e96', Red: '#e03131', Orange: '#f08c00', Brown: '#8b5a2b', Yellow: '#f5c400',
  Green: '#2f9e44', Teal: '#0c8599', Blue: '#1c64d4', Purple: '#8e44ad', Pink: '#e64980', White: '#dee2e6',
};

export const hexToRgb = (h) => { const v = parseInt(h.slice(1, 7), 16); return [(v >> 16) & 255, (v >> 8) & 255, v & 255]; };
export const rgbHex = (r, g, b) => '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join('');

export function colorName(hex) {
  const [r, g, b] = hexToRgb(hex).map((v) => v / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2, d = max - min;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  if (s < 0.2 || d < 0.08) return l < 0.35 ? 'Black' : l > 0.85 ? 'White' : 'Gray';
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  if (h < 15 || h >= 345) return l > 0.72 ? 'Pink' : 'Red';
  if (h < 40) return l < 0.42 ? 'Brown' : 'Orange';
  if (h < 68) return 'Yellow';
  if (h < 160) return 'Green';
  if (h < 200) return 'Teal';
  if (h < 255) return 'Blue';
  if (h < 290) return 'Purple';
  return 'Pink';
}

function colorArgs(a) {
  if (!a) return '#000000';
  if (typeof a[0] === 'string') return a[0].toLowerCase();
  if (a.length >= 3) {
    const f = a[0] <= 1 && a[1] <= 1 && a[2] <= 1 && [a[0], a[1], a[2]].some((v) => v % 1 !== 0) ? 255 : 1;
    return rgbHex(a[0] * f, a[1] * f, a[2] * f);
  }
  return '#000000';
}
const grayHex = (v) => rgbHex(v * 255, v * 255, v * 255);
const cmykHex = ([c, m, y, k]) => rgbHex(255 * (1 - c) * (1 - k), 255 * (1 - m) * (1 - k), 255 * (1 - y) * (1 - k));

// ------------------------------------------------------------------ geometry
const mul = (m, n) => [m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1], m[0] * n[2] + m[2] * n[3],
  m[1] * n[2] + m[3] * n[3], m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5]];
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

function boundsOf(pts) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const [x, y] of pts) { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
  return [x0, y0, x1, y1];
}
/** PDF user-space rect -> {x0,y0,x1,y1} in viewport pixels (scale 1, top-left origin). */
export function vpRect(vp, r) {
  const [a, b, c, d] = vp.convertToViewportRectangle(r);
  return { x0: Math.min(a, c), y0: Math.min(b, d), x1: Math.max(a, c), y1: Math.max(b, d) };
}
const area = (r) => Math.max(0, r.x1 - r.x0) * Math.max(0, r.y1 - r.y0);
const overlap = (a, b) => area({ x0: Math.max(a.x0, b.x0), y0: Math.max(a.y0, b.y0), x1: Math.min(a.x1, b.x1), y1: Math.min(a.y1, b.y1) });

// ------------------------------------------------------------------ 1. annotations
const SKIP = new Set(['Link', 'Widget', 'Popup']);
function pdfDate(s) {
  const m = s && /D:(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?/.exec(s);
  return m ? Date.UTC(+m[1], (+m[2] || 1) - 1, +m[3] || 1, +m[4] || 0, +m[5] || 0, +m[6] || 0) : null;
}

export async function annotationMarks(page, vp) {
  let annots;
  try { annots = await page.getAnnotations({ intent: 'display' }); } catch { return []; }
  const marks = [];
  for (const a of annots) {
    if (!a || SKIP.has(a.subtype) || !a.rect) continue;
    const r = vpRect(vp, a.rect);
    if (r.x1 - r.x0 < 0.5 && r.y1 - r.y0 < 0.5) continue;
    let kind = 'ink';
    switch (a.subtype) {
      case 'Highlight': case 'Underline': case 'Squiggly': case 'StrikeOut': kind = 'highlight'; break;
      case 'FreeText': case 'Text': case 'Caret': kind = 'text'; break;
      case 'Square': case 'Circle': case 'Line': case 'Polygon': case 'PolyLine': kind = 'shape'; break;
      case 'Stamp': case 'FileAttachment': case 'Sound': case 'Screen': kind = 'image'; break;
      default: kind = 'ink';
    }
    const opacity = typeof a.opacity === 'number' ? a.opacity : 1;
    if (a.subtype === 'Ink' && (opacity < 0.9 || (a.borderStyle?.width ?? 1) >= 7)) kind = 'highlight';
    const color = a.color && a.color.length >= 3 ? rgbHex(a.color[0], a.color[1], a.color[2])
      : kind === 'highlight' ? NAMED.Yellow : kind === 'text' ? '#e8a400' : NAMED.Black;
    let text = a.contentsObj?.str || '';
    if (!text && Array.isArray(a.textContent)) text = a.textContent.join(' ');
    marks.push({
      ...r, kind, color, text: text.trim(), subtype: a.subtype,
      date: pdfDate(a.modificationDate || a.creationDate),
      cluster: kind === 'ink' || kind === 'highlight',
    });
  }
  return marks;
}

// ------------------------------------------------------------------ 2. vector ink
function pathBounds(ops, a, m) {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const add = (x, y) => {
    const X = m[0] * x + m[2] * y + m[4], Y = m[1] * x + m[3] * y + m[5];
    if (X < x0) x0 = X; if (X > x1) x1 = X; if (Y < y0) y0 = Y; if (Y > y1) y1 = Y;
  };
  let j = 0, cx = 0, cy = 0, sx = 0, sy = 0, curves = 0, lines = 0, diag = 0, rects = 0;
  for (const op of ops) {
    switch (op) {
      case OPS.moveTo: cx = sx = a[j++]; cy = sy = a[j++]; add(cx, cy); break;
      case OPS.lineTo: {
        const x = a[j++], y = a[j++]; lines++;
        if (Math.abs(x - cx) > 0.05 && Math.abs(y - cy) > 0.05) diag++;
        cx = x; cy = y; add(x, y); break;
      }
      case OPS.curveTo: add(a[j], a[j + 1]); add(a[j + 2], a[j + 3]); cx = a[j + 4]; cy = a[j + 5]; add(cx, cy); j += 6; curves++; break;
      case OPS.curveTo2: case OPS.curveTo3: add(a[j], a[j + 1]); cx = a[j + 2]; cy = a[j + 3]; add(cx, cy); j += 4; curves++; break;
      case OPS.closePath: cx = sx; cy = sy; break;
      case OPS.rectangle: {
        const x = a[j++], y = a[j++], w = a[j++], h = a[j++];
        add(x, y); add(x + w, y); add(x, y + h); add(x + w, y + h); rects++; cx = sx = x; cy = sy = y; break;
      }
      default: break;
    }
  }
  return { x0, y0, x1, y1, curves, lines, diag, rects };
}

function applyGState(gs, list) {
  const pairs = Array.isArray(list) ? list : Object.entries(list || {});
  for (const [k, v] of pairs) {
    if (k === 'CA') gs.sa = v;
    else if (k === 'ca') gs.fa = v;
    else if (k === 'LW') gs.lw = v;
    else if (k === 'BM') gs.bm = String(v || 'source-over').toLowerCase();
  }
}

const isTranslucent = (p) => p.alpha < 0.85 || p.bm === 'multiply' || p.bm === 'darken';

/**
 * Walk the page's drawing commands. Returns { marks, hidden, layered }:
 *   hidden  : invisible text strings (GoodNotes handwriting recognition)
 *   layered : true when the page has the "original page + ink on top" structure
 */
export async function vectorScan(page, vp) {
  const opList = await page.getOperatorList({ annotationMode: pdfjsLib.AnnotationMode.DISABLE });
  const fns = opList.fnArray, args = opList.argsArray;
  const PW = vp.width, PH = vp.height, pageArea = PW * PH, pageR = { x0: 0, y0: 0, x1: PW, y1: PH };

  let ctm = [1, 0, 0, 1, 0, 0];
  let gs = { fill: '#000000', stroke: '#000000', fa: 1, sa: 1, bm: 'source-over', lw: 1, tr: 0 };
  const stack = [], forms = [], paths = [], images = [], hidden = [];
  let bgForms = 0, path = null;
  const inBg = () => forms.includes(true);
  const push = () => stack.push([ctm, { ...gs }]);
  const pop = () => { const s = stack.pop(); if (s) { ctm = s[0]; gs = s[1]; } };

  const paint = (mode) => {
    const p = path; path = null;
    if (!p || !(p.x1 >= p.x0)) return;
    const sc = Math.sqrt(Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2])) || 1;
    const pad = mode === 'fill' ? 0 : Math.max(gs.lw, 0.4) * sc / 2;
    const r = vpRect(vp, [p.x0 - pad, p.y0 - pad, p.x1 + pad, p.y1 + pad]);
    paths.push({
      ...r, mode, bg: inBg(), bm: gs.bm, lw: gs.lw * sc,
      color: mode === 'stroke' ? gs.stroke : gs.fill,
      alpha: mode === 'stroke' ? gs.sa : mode === 'fill' ? gs.fa : Math.max(gs.sa, gs.fa),
      curves: p.curves, diag: p.diag, rects: p.rects,
    });
  };

  for (let i = 0; i < fns.length; i++) {
    const a = args[i];
    switch (fns[i]) {
      case OPS.save: push(); break;
      case OPS.restore: pop(); break;
      case OPS.transform: ctm = mul(ctm, a); break;
      case OPS.setLineWidth: gs.lw = a[0]; break;
      case OPS.setGState: applyGState(gs, a[0]); break;
      case OPS.setFillRGBColor: gs.fill = colorArgs(a); break;
      case OPS.setStrokeRGBColor: gs.stroke = colorArgs(a); break;
      case OPS.setFillGray: gs.fill = grayHex(a[0]); break;
      case OPS.setStrokeGray: gs.stroke = grayHex(a[0]); break;
      case OPS.setFillCMYKColor: gs.fill = cmykHex(a); break;
      case OPS.setStrokeCMYKColor: gs.stroke = cmykHex(a); break;
      case OPS.setTextRenderingMode: gs.tr = a[0]; break;
      case OPS.beginGroup: push(); break;
      case OPS.endGroup: pop(); break;
      case OPS.paintFormXObjectBegin: {
        push();
        if (a[0]) ctm = mul(ctm, a[0]);
        let bg = false;
        // The first page-sized form drawn at the top level is the page underneath
        // (the imported PDF or the paper template). Ink is whatever is drawn outside it.
        if (a[1] && !inBg() && bgForms === 0 && forms.length === 0) {
          const b = a[1];
          const r = vpRect(vp, boundsOf([apply(ctm, b[0], b[1]), apply(ctm, b[2], b[1]), apply(ctm, b[0], b[3]), apply(ctm, b[2], b[3])]));
          if (overlap(r, pageR) > 0.6 * pageArea) bg = true;
        }
        if (bg) bgForms++;
        forms.push(bg);
        break;
      }
      case OPS.paintFormXObjectEnd: forms.pop(); pop(); break;
      case OPS.constructPath: path = pathBounds(a[0], a[1], ctm); break;
      case OPS.stroke: case OPS.closeStroke: paint('stroke'); break;
      case OPS.fill: case OPS.eoFill: paint('fill'); break;
      case OPS.fillStroke: case OPS.eoFillStroke: case OPS.closeFillStroke: case OPS.closeEOFillStroke: paint('both'); break;
      case OPS.endPath: path = null; break;
      case OPS.paintImageXObject: case OPS.paintInlineImageXObject: case OPS.paintImageMaskXObject: {
        const r = vpRect(vp, boundsOf([apply(ctm, 0, 0), apply(ctm, 1, 0), apply(ctm, 0, 1), apply(ctm, 1, 1)]));
        images.push({ ...r, bg: inBg() });
        break;
      }
      case OPS.showText:
        if ((gs.tr & 3) === 3 && Array.isArray(a[0])) {
          const s = a[0].map((g) => (g && typeof g === 'object' ? g.unicode || '' : typeof g === 'number' && g < -250 ? ' ' : '')).join('');
          if (s.trim()) hidden.push(s.replace(/\s+/g, ' ').trim());
        }
        break;
      default: break;
    }
  }

  const layered = bgForms > 0 && paths.some((p) => !p.bg);
  let cand = paths.filter((p) => !p.bg && area(p) < 0.5 * pageArea);
  if (!layered) {
    // No layer structure: guess. Ink is freeform (curves / diagonal lines) or translucent;
    // ruled lines, table borders and dot grids are not.
    const sig = new Map();
    const key = (p) => Math.round((p.x1 - p.x0) * 4) + ':' + Math.round((p.y1 - p.y0) * 4);
    for (const p of cand) if (p.x1 - p.x0 < 4 && p.y1 - p.y0 < 4) sig.set(key(p), (sig.get(key(p)) || 0) + 1);
    cand = cand.filter((p) => {
      if (p.x1 - p.x0 < 4 && p.y1 - p.y0 < 4 && (sig.get(key(p)) || 0) > 60) return false;
      if (isTranslucent(p)) return true;
      return p.curves > 0 || p.diag > 0;
    });
  }
  const marks = cand.map((p) => ({
    x0: p.x0, y0: p.y0, x1: p.x1, y1: p.y1, color: p.color, cluster: true,
    kind: isTranslucent(p) || (p.mode === 'stroke' && p.lw >= 7 && p.alpha < 1) ? 'highlight' : 'ink',
  }));
  if (layered) {
    for (const im of images) if (!im.bg && area(im) < 0.5 * pageArea) marks.push({ ...im, kind: 'image', color: NAMED.Gray, cluster: false });
  }
  return { marks, hidden, layered };
}

// ------------------------------------------------------------------ 3 & 4. pixels
async function renderData(page, scale, w, h) {
  const vp = page.getViewport({ scale });
  const c = document.createElement('canvas');
  c.width = w || Math.ceil(vp.width); c.height = h || Math.ceil(vp.height);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, viewport: vp }).promise;
  const d = ctx.getImageData(0, 0, c.width, c.height).data;
  c.width = c.height = 0;
  return { w: Math.ceil(vp.width), h: Math.ceil(vp.height), d };
}

/** mode 'color' finds colored ink; mode 'diff' finds what differs from `original`. */
export async function pixelMarks(page, vp1, mode, original) {
  const scale = Math.min(2, 1000 / vp1.width);
  const A = await renderData(page, scale);
  let B = null;
  if (mode === 'diff') {
    if (!original) return [];
    const ovp = original.getViewport({ scale: 1 });
    B = await renderData(original, scale * vp1.width / ovp.width, A.w, A.h);
  }
  const { w, h, d } = A, mask = new Uint8Array(w * h);
  for (let i = 0, p = 0; i < w * h; i++, p += 4) {
    const r = d[p], g = d[p + 1], b = d[p + 2];
    if (B) {
      const e = B.d;
      if (Math.abs(r - e[p]) + Math.abs(g - e[p + 1]) + Math.abs(b - e[p + 2]) > 90) mask[i] = 1;
    } else {
      const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
      if (mx - mn > 70 && mx + mn < 480) mask[i] = 1;
    }
  }
  return blobs(mask, d, w, h).map((c) => {
    const hex = rgbHex(c.r, c.g, c.b), [R, G, Bb] = hexToRgb(hex);
    const light = (Math.max(R, G, Bb) + Math.min(R, G, Bb)) / 510;
    return {
      x0: c.x0 / scale, y0: c.y0 / scale, x1: c.x1 / scale, y1: c.y1 / scale, cluster: true,
      kind: light > 0.7 ? 'highlight' : 'ink', color: NAMED[colorName(hex)] || hex,
    };
  });
}

function blobs(mask, d, w, h, cell = 4, reach = 2) {
  const gw = Math.ceil(w / cell), gh = Math.ceil(h / cell), N = gw * gh;
  const cnt = new Uint16Array(N), sr = new Float64Array(N), sg = new Float64Array(N), sb = new Float64Array(N);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x; if (!mask[i]) continue;
    const c = ((y / cell) | 0) * gw + ((x / cell) | 0);
    cnt[c]++; sr[c] += d[i * 4]; sg[c] += d[i * 4 + 1]; sb[c] += d[i * 4 + 2];
  }
  const seen = new Uint8Array(N), out = [];
  for (let s = 0; s < N; s++) {
    if (seen[s] || cnt[s] < 3) continue;
    const q = [s]; seen[s] = 1;
    let gx0 = Infinity, gy0 = Infinity, gx1 = -1, gy1 = -1, n = 0, r = 0, g = 0, b = 0;
    while (q.length) {
      const c = q.pop(), cx = c % gw, cy = (c / gw) | 0;
      gx0 = Math.min(gx0, cx); gx1 = Math.max(gx1, cx); gy0 = Math.min(gy0, cy); gy1 = Math.max(gy1, cy);
      n += cnt[c]; r += sr[c]; g += sg[c]; b += sb[c];
      for (let dy = -reach; dy <= reach; dy++) for (let dx = -reach; dx <= reach; dx++) {
        const nx = cx + dx, ny = cy + dy;
        if (nx < 0 || ny < 0 || nx >= gw || ny >= gh) continue;
        const k = ny * gw + nx;
        if (!seen[k] && cnt[k] >= 3) { seen[k] = 1; q.push(k); }
      }
    }
    if (n < 24) continue;
    out.push({ x0: gx0 * cell, y0: gy0 * cell, x1: Math.min(w, (gx1 + 1) * cell), y1: Math.min(h, (gy1 + 1) * cell), r: r / n, g: g / n, b: b / n });
  }
  return out;
}

// ------------------------------------------------------------------ text
export async function textItems(page, vp) {
  let tc;
  try { tc = await page.getTextContent(); } catch { return []; }
  const out = [];
  for (const it of tc.items) {
    if (!it.str || !it.str.trim()) continue;
    const t = it.transform, fs = Math.hypot(t[2], t[3]) || it.height || 10;
    const w = it.width || fs * it.str.length * 0.5;
    out.push({ str: it.str, size: fs, ...vpRect(vp, [t[4], t[5] - fs * 0.22, t[4] + w, t[5] + fs * 0.8]) });
  }
  return out;
}

const norm = (s) => s.replace(/\s+/g, ' ').trim().toLowerCase();
/** Flag text items that are GoodNotes' invisible handwriting-recognition text. */
export function flagHidden(items, hidden) {
  if (!hidden?.length) return;
  const hs = hidden.map(norm);
  for (const it of items) {
    const s = norm(it.str);
    if (s.length && hs.some((h) => h === s || (s.length >= 3 && h.includes(s)))) it.hidden = true;
  }
}

/** Text inside a box. hidden=true returns recognized handwriting, false the printed text. */
export function textIn(items, r, hidden = false, slack = 0.9) {
  const parts = [];
  for (const it of items || []) {
    if (!!it.hidden !== hidden) continue;
    const ih = it.y1 - it.y0; if (ih <= 0) continue;
    const oy = Math.min(it.y1, r.y1) - Math.max(it.y0, r.y0);
    if (oy < ih * 0.4) continue;
    const ox0 = Math.max(it.x0, r.x0), ox1 = Math.min(it.x1, r.x1);
    if (ox1 <= ox0) continue;
    const n = it.str.length, iw = it.x1 - it.x0 || 1;
    let s = 0, e = n;
    if (!hidden) {
      // ~1 character of slack: pen strokes and round highlighter caps overshoot a little
      s = Math.max(0, Math.floor((ox0 - it.x0) / iw * n + slack));
      e = Math.min(n, Math.ceil((ox1 - it.x0) / iw * n - slack));
      if (e <= s) continue;
      while (s > 0 && /\S/.test(it.str[s - 1])) s--;
      while (e < n && /\S/.test(it.str[e])) e++;
    }
    const str = it.str.slice(s, e).trim();
    if (str) parts.push({ y: (it.y0 + it.y1) / 2, x: it.x0, h: ih, str });
  }
  parts.sort((a, b) => (Math.abs(a.y - b.y) < Math.min(a.h, b.h) * 0.5 ? a.x - b.x : a.y - b.y));
  return parts.map((p) => p.str).join(' ').replace(/\s+/g, ' ').trim();
}

/** Headings: lines of text noticeably larger than the body text. */
export function findHeadings(itemsByPage) {
  const hist = new Map();
  for (const items of itemsByPage) for (const it of items || []) {
    if (it.hidden) continue;
    const s = Math.round(it.size * 2) / 2;
    hist.set(s, (hist.get(s) || 0) + it.str.length);
  }
  let body = 0, best = -1;
  for (const [s, c] of hist) if (c > best) { best = c; body = s; }
  if (!body) return [];
  const heads = [];
  itemsByPage.forEach((items, pi) => {
    const big = (items || []).filter((it) => !it.hidden && it.size >= body * 1.12);
    big.sort((a, b) => a.y0 - b.y0 || a.x0 - b.x0);
    const lines = [];
    for (const it of big) {
      const L = lines.find((l) => Math.abs(l.y0 - it.y0) < it.size * 0.4 && Math.abs(l.size - it.size) < 1);
      if (L) { L.parts.push(it); L.x1 = Math.max(L.x1, it.x1); } else lines.push({ y0: it.y0, x0: it.x0, x1: it.x1, size: it.size, parts: [it] });
    }
    for (const L of lines) {
      const text = L.parts.sort((a, b) => a.x0 - b.x0).map((p) => p.str).join(' ').replace(/\s+/g, ' ').trim();
      if (text.length < 2 || text.length > 100 || !/[A-Za-z]/.test(text)) continue;
      heads.push({ page: pi + 1, y: L.y0, text, size: L.size });
    }
  });
  if (heads.length > 600) return [];
  const sizes = [...new Set(heads.map((h) => Math.round(h.size)))].sort((a, b) => b - a);
  for (const h of heads) h.level = Math.min(3, sizes.indexOf(Math.round(h.size)) + 1);
  return heads;
}

// ------------------------------------------------------------------ grouping
/**
 * Group strokes of the same kind and color that are within `gap` of each other.
 * Returns notes with rects in page pixels (scale 1) and the member boxes.
 */
export function clusterMarks(marks, gap) {
  const out = [], groups = new Map();
  for (const m of marks) {
    if (!m.cluster) { out.push(finish([m])); continue; }
    const k = m.kind + m.color;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(m);
  }
  const gx = gap, gy = gap * 0.75;
  for (const list of groups.values()) {
    const n = list.length, parent = new Int32Array(n).map((_, i) => i);
    const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
    const order = [...list.keys()].sort((a, b) => list[a].x0 - list[b].x0);
    for (let ii = 0; ii < n; ii++) {
      const a = list[order[ii]];
      for (let jj = ii + 1; jj < n; jj++) {
        const b = list[order[jj]];
        if (b.x0 > a.x1 + gx) break;
        if (b.y0 > a.y1 + gy || a.y0 > b.y1 + gy) continue;
        const ra = find(order[ii]), rb = find(order[jj]);
        if (ra !== rb) parent[ra] = rb;
      }
    }
    const byRoot = new Map();
    list.forEach((m, i) => { const r = find(i); if (!byRoot.has(r)) byRoot.set(r, []); byRoot.get(r).push(m); });
    for (const members of byRoot.values()) out.push(finish(members));
  }
  return out.filter((n) => Math.max(n.x1 - n.x0, n.y1 - n.y0) >= 2.5);
}

function finish(members) {
  const m0 = members[0];
  const n = {
    x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity, kind: m0.kind, color: m0.color,
    count: members.length, subtype: m0.subtype, date: null,
    text: [...new Set(members.map((m) => m.text).filter(Boolean))].join(' / '),
    members: members.length > 1 ? members.map((m) => [m.x0, m.y0, m.x1, m.y1]) : [[m0.x0, m0.y0, m0.x1, m0.y1]],
  };
  for (const m of members) {
    n.x0 = Math.min(n.x0, m.x0); n.y0 = Math.min(n.y0, m.y0); n.x1 = Math.max(n.x1, m.x1); n.y1 = Math.max(n.y1, m.y1);
    if (m.date && (!n.date || m.date > n.date)) n.date = m.date;
  }
  return n;
}

/** Split a handwriting note into text lines (for the handwriting reader). */
export function lineBoxes(members) {
  const ms = members.map(([x0, y0, x1, y1]) => ({ x0, y0, x1, y1 })).sort((a, b) => (a.y0 + a.y1) - (b.y0 + b.y1));
  const lines = [];
  for (const m of ms) {
    const h = m.y1 - m.y0;
    const L = lines.find((l) => Math.min(l.cy1, m.y1) - Math.max(l.cy0, m.y0) > 0.45 * Math.min(h, l.cy1 - l.cy0));
    if (L) { L.x0 = Math.min(L.x0, m.x0); L.x1 = Math.max(L.x1, m.x1); L.y0 = Math.min(L.y0, m.y0); L.y1 = Math.max(L.y1, m.y1); }
    else lines.push({ ...m, cy0: m.y0, cy1: m.y1 });
  }
  return lines.filter((l) => l.x1 - l.x0 > 4 && l.y1 - l.y0 > 4).sort((a, b) => a.y0 - b.y0);
}
