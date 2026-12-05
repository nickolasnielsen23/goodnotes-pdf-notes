import { pdfjsLib, openPdf } from './pdf.js';
import * as db from './store.js';
import {
  KINDS, NAMED, colorName, annotationMarks, vectorScan, pixelMarks, textItems, flagHidden, textIn,
  findHeadings, clusterMarks, lineBoxes,
} from './detect.js';
import { icon } from './icons.js';
import { toMarkdown, toCsv, summaryHtml, standaloneHtml, zip, download, SUMMARY_CSS } from './exporters.js';

const { AnnotationMode } = pdfjsLib;
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 10);
const clip = (s, n) => (s && s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s || '');
const dpr = () => Math.min(window.devicePixelRatio || 1, 3);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const GAPS = { tight: 5, normal: 12, loose: 24 };
const MODES = {
  auto: ['Automatic', 'Uses saved annotations if the PDF has them, otherwise looks for ink drawn on top of the page.'],
  annot: ['Saved annotations', 'GoodNotes “Editable” export, or PDFs marked up in Acrobat, Preview, Notability, etc. Exact.'],
  vector: ['Ink drawn into the page', 'GoodNotes “Flattened” export. Finds pen and highlighter strokes painted over the original page.'],
  color: ['Colored ink (pixels)', 'For scans or image-only exports. Finds anything written in color.'],
  diff: ['Compare with the original PDF', 'Pick the PDF you imported into GoodNotes. Anything that changed counts as a note.'],
};
const SAMPLES = [
  ['samples/sample-editable.pdf', 'Sample – Editable export.pdf'],
  ['samples/sample-flattened.pdf', 'Sample – Flattened export.pdf'],
];
const MANUAL_COLOR = '#7048e8';
/** Colors for the app UI: near-black ink would vanish on dark panels, so use a theme color. */
const ui = (hex) => {
  const v = parseInt(hex.slice(1, 7), 16), r = (v >> 16) & 255, g = (v >> 8) & 255, b = v & 255;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 60 ? 'var(--ink-dark)' : hex;
};

const S = {
  library: [], doc: null, pdf: null, token: 0,
  sizes: [], marks: [], items: [], headings: [], bookmarks: [],
  source: '', hiddenFound: false, layeredPages: 0, scanning: false,
  detected: [], notes: [], visible: [], user: null,
  zoom: 1, fit: true,
  view: { boxes: true, hideInk: false, dark: false, mark: false },
  filter: { q: '', kinds: new Set(), colors: new Set(), show: 'all', sort: 'page' },
  selected: null, crops: new Map(), cropBusy: false, cropQueue: [],
  pages: [], renderQueue: new Set(), rendering: false, near: new Set(),
  current: 1, olCollapsed: new Set(), original: null, hits: [],
  searchScope: 'doc', review: null,
};

// =================================================================== boot
async function init() {
  const v = JSON.parse(localStorage.getItem('inkmark:view') || '{}');
  Object.assign(S.view, { boxes: v.boxes ?? true, dark: !!v.dark });
  if (localStorage.getItem('inkmark:noLeft') === '1') document.body.classList.add('no-left');
  if (localStorage.getItem('inkmark:noRight') === '1') document.body.classList.add('no-right');
  bindUI();
  applyView();
  S.library = await db.all('docs');
  renderLibrary();
  const params = new URLSearchParams(location.search);
  const sample = params.get('sample');
  const last = localStorage.getItem('inkmark:last');
  if (sample && SAMPLES[+sample]) await loadSample(+sample);
  else if (last && S.library.some((d) => d.id === last)) openDoc(last);
  else showWelcome(true);
  db.askPersistent();
  document.body.classList.add('ready');
}

// =================================================================== library / import
async function sha(buf) {
  const h = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(h)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function importFiles(files) {
  let first = null;
  for (const f of files) {
    if (!/pdf/i.test(f.type) && !/\.pdf$/i.test(f.name)) { toast(`${f.name} isn't a PDF`); continue; }
    setProgress(0.1, `Adding ${f.name}…`);
    const buf = await f.arrayBuffer();
    let pdf;
    try { pdf = await openPdf(buf.slice(0)); } catch { toast(`Couldn't open ${f.name}`); continue; }
    const id = await sha(buf);
    const info = (await pdf.getMetadata().catch(() => null))?.info || {};
    const old = S.library.find((d) => d.id === id);
    const meta = {
      id, name: f.name, size: buf.byteLength, pages: pdf.numPages, added: old?.added || Date.now(), opened: Date.now(),
      noteCount: old?.noteCount ?? null, title: info.Title || '', producer: info.Producer || info.Creator || '',
    };
    pdf.destroy();
    await db.put('files', { id, data: buf });
    await db.put('docs', meta);
    first = first || id;
  }
  setProgress(null);
  S.library = await db.all('docs');
  renderLibrary();
  if (first) openDoc(first);
}

async function loadSample(i) {
  const [url, name] = SAMPLES[i];
  setProgress(0.1, 'Loading sample…');
  const blob = await (await fetch(url)).blob();
  await importFiles([new File([blob], name, { type: 'application/pdf' })]);
}

async function removeDoc(id) {
  const d = S.library.find((x) => x.id === id);
  if (!d || !confirm(`Remove “${d.name}” from this browser? Your tags and notes for it are deleted too.`)) return;
  await db.removeDoc(id);
  S.library = await db.all('docs');
  if (S.doc?.id === id) { closeDoc(); showWelcome(true); localStorage.removeItem('inkmark:last'); }
  renderLibrary();
}

function closeDoc() {
  S.token++;
  if (S.pdf) S.pdf.destroy();
  S.original?.destroy();
  Object.assign(S, { pdf: null, doc: null, original: null, notes: [], visible: [], detected: [], marks: [], items: [], headings: [], bookmarks: [], selected: null, hits: [] });
  for (const c of S.crops.values()) URL.revokeObjectURL(c.url);
  S.crops.clear(); S.cropQueue = []; S.renderQueue.clear(); S.near.clear();
  $('#viewer').innerHTML = ''; S.pages = [];
}

async function openDoc(id, opts = {}) {
  closeDoc();
  const tok = S.token;
  const meta = S.library.find((d) => d.id === id);
  const file = await db.get('files', id);
  if (!meta || !file) { toast('That PDF is no longer in this browser.'); showWelcome(true); return; }
  showWelcome(false);
  setProgress(0.02, 'Opening…');
  const pdf = await openPdf(file.data.slice(0));
  if (tok !== S.token) { pdf.destroy(); return; }
  S.pdf = pdf; S.doc = meta;
  meta.opened = Date.now(); db.put('docs', meta);
  localStorage.setItem('inkmark:last', id);
  S.user = (await db.get('user', id)) || { docId: id, entries: [], outline: [], settings: {}, lastPage: 1 };
  S.user.settings = { mode: 'auto', gap: 'normal', ol: { bm: true, h: true, my: true, notes: true, only: false }, ...S.user.settings };
  S.user.outline ||= [];
  S.sizes = [];
  for (let p = 1; p <= pdf.numPages; p++) {
    const vp = (await pdf.getPage(p)).getViewport({ scale: 1 });
    S.sizes.push({ w: vp.width, h: vp.height });
  }
  if (tok !== S.token) return;
  $('#docName').textContent = meta.name.replace(/\.pdf$/i, '');
  document.title = `${meta.name.replace(/\.pdf$/i, '')} – Inkmark`;
  $('#pageCount').textContent = pdf.numPages;
  S.current = opts.page || S.user.lastPage || 1;
  $('#pageInput').value = S.current;
  S.fit = true; computeFit(); buildViewer();
  goToPage(opts.page || S.user.lastPage || 1, false);
  renderLibrary(); renderNotes(); renderOutline(); renderPagesTab();
  S.bookmarks = await loadBookmarks(pdf);
  await scan(tok);
  if (tok !== S.token) return;
  if (opts.entryId) { const n = S.notes.find((x) => x.entry?.id === opts.entryId); if (n) selectNote(n, true); }
  if (opts.query) { setTab('search'); $('#searchInput').value = opts.query; runSearch(opts.query, opts.page); }
}

async function loadBookmarks(pdf) {
  const out = [];
  let ol = null;
  try { ol = await pdf.getOutline(); } catch { /* none */ }
  const walk = async (items, level) => {
    for (const it of items || []) {
      let page = null, y = 0;
      try {
        let dest = it.dest;
        if (typeof dest === 'string') dest = await pdf.getDestination(dest);
        if (Array.isArray(dest) && dest[0] != null) {
          page = typeof dest[0] === 'object' ? (await pdf.getPageIndex(dest[0])) + 1 : dest[0] + 1;
          const top = dest[1]?.name === 'XYZ' ? dest[3] : /FitB?H/.test(dest[1]?.name || '') ? dest[2] : null;
          if (typeof top === 'number' && S.sizes[page - 1]) {
            const vp = (await pdf.getPage(page)).getViewport({ scale: 1 });
            y = Math.min(1, Math.max(0, vp.convertToViewportPoint(0, top)[1] / vp.height));
          }
        }
      } catch { /* bad destination */ }
      if (page) out.push({ title: it.title || 'Untitled', page, y, level, src: 'bm' });
      if (it.items?.length) await walk(it.items, level + 1);
    }
  };
  await walk(ol, 1);
  return out;
}

// =================================================================== scanning
async function scan(tok) {
  const mode = S.user.settings.mode;
  const n = S.pdf.numPages;
  S.scanning = true; renderNotes();
  S.marks = Array.from({ length: n }, () => []);
  S.items = Array.from({ length: n }, () => []);
  let annots = 0;
  const firstPass = mode === 'auto' || mode === 'annot' ? 0.4 : 0.25;
  for (let p = 1; p <= n; p++) {
    const page = await S.pdf.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    S.items[p - 1] = await textItems(page, vp);
    if (mode === 'auto' || mode === 'annot') {
      S.marks[p - 1] = await annotationMarks(page, vp);
      annots += S.marks[p - 1].length;
    }
    if (tok !== S.token) return;
    setProgress((p / n) * firstPass, `Reading page ${p} of ${n}`);
  }
  let source = mode === 'auto' ? (annots ? 'annot' : 'vector') : mode;
  S.hiddenFound = false; S.layeredPages = 0;
  if (source === 'diff' && !(await loadOriginal())) {
    toast('Choose the original PDF in Detection settings to compare.');
    source = 'vector';
  }
  for (let p = 1; p <= n; p++) {
    const page = await S.pdf.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    // Always walk the drawing ops: GoodNotes' invisible handwriting text must never be mistaken for printed text.
    const r = await vectorScan(page, vp);
    if (r.hidden.length) { flagHidden(S.items[p - 1], r.hidden); S.hiddenFound = true; }
    if (source === 'vector') {
      S.marks[p - 1] = r.marks;
      if (r.layered) S.layeredPages++;
    } else if (source !== 'annot') {
      const orig = source === 'diff' && p <= S.original.numPages ? await S.original.getPage(p) : null;
      S.marks[p - 1] = source === 'diff' && !orig ? [{ x0: 0, y0: 0, x1: vp.width, y1: vp.height, kind: 'mark', color: MANUAL_COLOR, cluster: false }]
        : await pixelMarks(page, vp, source, orig);
    }
    if (tok !== S.token) return;
    setProgress(firstPass + (p / n) * (1 - firstPass), `Looking for notes · page ${p} of ${n}`);
  }
  S.source = source;
  S.headings = findHeadings(S.items);
  db.put('text', { docId: S.doc.id, pages: S.items.map((its) => its.map((i) => i.str).join(' ')), hidden: S.items.map((its) => its.filter((i) => i.hidden).map((i) => i.str).join(' ')) });
  S.scanning = false;
  setProgress(null);
  applyView();
  recluster();
  S.doc.noteCount = S.notes.filter((x) => !x.entry?.hidden).length;
  db.put('docs', S.doc);
  renderLibrary();
}

async function loadOriginal() {
  if (S.original) return S.original;
  const f = await db.get('files', 'orig:' + S.doc.id);
  if (!f) return null;
  try { S.original = await openPdf(f.data.slice(0)); } catch { return null; }
  return S.original;
}

function recluster() {
  const gap = GAPS[S.user.settings.gap] || 12;
  const out = [];
  S.marks.forEach((marks, i) => {
    const sz = S.sizes[i];
    for (const c of clusterMarks(marks, gap)) {
      const r = { x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1 };
      out.push({
        page: i + 1, kind: c.kind, color: c.color, count: c.count, subtype: c.subtype, date: c.date, members: c.members,
        rect: [c.x0 / sz.w, c.y0 / sz.h, c.x1 / sz.w, c.y1 / sz.h], text: c.text,
        hw: c.kind === 'ink' ? textIn(S.items[i], r, true) : '',
        under: c.kind === 'text' || (c.kind === 'ink' && c.y1 - c.y0 > 34) ? '' : textIn(S.items[i], r, false, c.kind === 'highlight' ? 1.6 : 0.9),
      });
    }
  });
  S.detected = out;
  for (const c of S.crops.values()) URL.revokeObjectURL(c.url);
  S.crops.clear();
  mergeUser();
}

const iou = (a, b) => {
  const ix = Math.max(0, Math.min(a[2], b[2]) - Math.max(a[0], b[0])), iy = Math.max(0, Math.min(a[3], b[3]) - Math.max(a[1], b[1]));
  const I = ix * iy, A = (a[2] - a[0]) * (a[3] - a[1]), B = (b[2] - b[0]) * (b[3] - b[1]);
  return Math.max(I / (A + B - I || 1), 0.8 * I / (Math.min(A, B) || 1));
};
const toPx = (rect, page) => { const s = S.sizes[page - 1]; return { x0: rect[0] * s.w, y0: rect[1] * s.h, x1: rect[2] * s.w, y1: rect[3] * s.h }; };
const keyOf = (n) => `${n.page}:${n.rect.map((v) => v.toFixed(4)).join(',')}`;

/** Attach your saved tags/notes to detected notes (matched by page + overlap). */
function mergeUser() {
  const used = new Set(), out = [];
  for (const d of S.detected) {
    let best = null, score = 0.35;
    for (const e of S.user.entries) {
      if (e.page !== d.page || e.manual || used.has(e.id)) continue;
      const s = iou(e.rect, d.rect);
      if (s > score) { score = s; best = e; }
    }
    if (best) used.add(best.id);
    out.push({ ...d, entry: best });
  }
  for (const e of S.user.entries) {
    if (used.has(e.id) || e.page > S.sizes.length) continue;
    if (!e.manual && (e.hidden || !(e.caption || e.tags?.length || e.star || e.ocr))) continue;
    const r = toPx(e.rect, e.page);
    out.push({
      page: e.page, kind: e.manual ? 'mark' : e.kind, color: e.color, rect: e.rect, count: 1, text: '', hw: '',
      under: textIn(S.items[e.page - 1], r, false), entry: e, members: [[r.x0, r.y0, r.x1, r.y1]], saved: !e.manual,
    });
  }
  out.sort((a, b) => a.page - b.page || (Math.abs(a.rect[1] - b.rect[1]) < 0.012 ? a.rect[0] - b.rect[0] : a.rect[1] - b.rect[1]));
  let lp = 0, k = 0;
  for (const n of out) { if (n.page !== lp) { lp = n.page; k = 0; } n.num = ++k; n.key = keyOf(n); }
  S.notes = out;
  refreshAll();
}

function refreshAll() {
  renderFilters(); renderOutline(); renderNotes(); renderAllOverlays(); renderNoteMap(); renderPagesTab();
}

// =================================================================== user data
let saveTimer = 0;
function saveUser() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => { if (S.user) db.put('user', S.user); }, 350);
}

function entryFor(n) {
  if (n.entry) return n.entry;
  n.entry = { id: uid(), page: n.page, rect: n.rect.slice(), kind: n.kind, color: n.color, caption: '', tags: [], created: Date.now() };
  S.user.entries.push(n.entry);
  return n.entry;
}

function update(n, patch) {
  const e = entryFor(n);
  Object.assign(e, patch, { updated: Date.now() });
  if ('star' in patch || 'caption' in patch || 'tags' in patch || 'ocr' in patch) makeThumb(n);
  saveUser();
  if ('hidden' in patch) { refreshAll(); return; }
  refreshCard(n); renderOverlay(n.page); renderOutline(); updateCount();
  if (S.review && !('caption' in patch || 'tags' in patch)) renderReviewSide();
}

async function makeThumb(n) {
  const e = n.entry;
  if (!e || (e.thumb && e.thumbKey === n.key)) return;
  const c = await cropFor(n);
  if (!c) return;
  const img = await loadImg(c.url);
  const w = Math.min(240, img.naturalWidth), h = Math.round(img.naturalHeight * w / img.naturalWidth);
  const cv = Object.assign(document.createElement('canvas'), { width: w, height: h });
  cv.getContext('2d').drawImage(img, 0, 0, w, h);
  e.thumb = cv.toDataURL('image/jpeg', 0.72); e.thumbKey = n.key; e.docName = S.doc.name;
  saveUser();
}

const loadImg = (src) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = src; });

const textLabel = (n) => n.entry?.caption || n.hw || n.entry?.ocr || n.text || (n.under ? `“${n.under}”` : '');
const label = (n) => textLabel(n) || `${KINDS[n.kind].label} on p. ${n.page}`;

// =================================================================== filters + notes list
function visibleNotes() {
  const f = S.filter, q = f.q.trim().toLowerCase();
  let list = S.notes.filter((n) => {
    const e = n.entry;
    if (f.show === 'hidden') { if (!e?.hidden) return false; } else if (e?.hidden) return false;
    if (f.show === 'unreviewed' && e?.reviewed) return false;
    if (f.show === 'reviewed' && !e?.reviewed) return false;
    if (f.show === 'starred' && !e?.star) return false;
    if (f.kinds.size && !f.kinds.has(n.kind)) return false;
    if (f.colors.size && !f.colors.has(colorName(n.color))) return false;
    if (q && !haystack(n).includes(q)) return false;
    return true;
  });
  const by = {
    color: (a, b) => colorName(a.color).localeCompare(colorName(b.color)),
    kind: (a, b) => KINDS[a.kind].label.localeCompare(KINDS[b.kind].label),
    date: (a, b) => (b.entry?.updated || b.date || 0) - (a.entry?.updated || a.date || 0),
    starred: (a, b) => (b.entry?.star ? 1 : 0) - (a.entry?.star ? 1 : 0),
  }[f.sort];
  if (by) list = list.slice().sort((a, b) => by(a, b) || a.page - b.page || a.num - b.num);
  return list;
}

const haystack = (n) => [n.text, n.hw, n.under, n.entry?.caption, n.entry?.ocr, ...(n.entry?.tags || []).map((t) => '#' + t),
  KINDS[n.kind].label, colorName(n.color), 'p' + n.page].join(' ').toLowerCase();

function renderFilters() {
  const live = S.notes.filter((n) => !n.entry?.hidden);
  const kinds = {}, colors = {};
  for (const n of live) { kinds[n.kind] = (kinds[n.kind] || 0) + 1; const c = colorName(n.color); colors[c] = (colors[c] || 0) + 1; }
  $('#kindChips').innerHTML = Object.keys(KINDS).filter((k) => kinds[k]).map((k) =>
    `<button class="chip ${S.filter.kinds.has(k) ? 'on' : ''}" data-kind="${k}" title="Show only ${KINDS[k].label.toLowerCase()}">${icon(KINDS[k].icon, 14)}${KINDS[k].label}<span>${kinds[k]}</span></button>`).join('');
  $('#colorChips').innerHTML = Object.keys(colors).sort((a, b) => colors[b] - colors[a]).map((c) =>
    `<button class="chip color ${S.filter.colors.has(c) ? 'on' : ''}" data-color="${c}" title="Show only ${c.toLowerCase()} notes"><i style="background:${NAMED[c]}"></i>${c}<span>${colors[c]}</span></button>`).join('');
  $('#filterRow').hidden = !S.notes.length;
}

function updateCount() {
  const total = S.notes.filter((n) => !n.entry?.hidden).length;
  const done = S.notes.filter((n) => !n.entry?.hidden && n.entry?.reviewed).length;
  $('#noteCount').textContent = S.notes.length ? (S.visible.length === total ? `${total}` : `${S.visible.length} of ${total}`) : '';
  $('#reviewBar').hidden = !total;
  $('#reviewBar').innerHTML = `<div class="rb-track"><div style="width:${total ? (done / total) * 100 : 0}%"></div></div><span>${done} of ${total} reviewed</span>`;
}

function renderNotes() {
  const el = $('#noteList');
  S.visible = visibleNotes();
  updateCount();
  if (!S.pdf) { el.innerHTML = ''; return; }
  if (S.scanning) { el.innerHTML = `<div class="empty"><div class="spinner"></div>Looking for your notes…</div>`; return; }
  if (!S.notes.length) {
    el.innerHTML = `<div class="empty"><b>No notes found</b><p>${S.source === 'vector' && !S.layeredPages
      ? 'This PDF doesn’t look like a GoodNotes export with ink on top.' : 'Nothing that looks like handwriting, highlights or comments.'}</p>
      <p>Try another way of finding notes:</p><button class="btn" data-open="settings">${icon('sliders', 16)} Detection settings</button>
      <p class="muted">Or use <b>Mark area</b> (M) to box things yourself.</p></div>`;
    return;
  }
  if (!S.visible.length) { el.innerHTML = `<div class="empty"><b>No notes match</b><button class="btn" data-clear>Clear filters</button></div>`; return; }
  let html = '', group = null;
  for (const n of S.visible) {
    const g = S.filter.sort === 'page' ? `Page ${n.page}` : S.filter.sort === 'color' ? colorName(n.color) : S.filter.sort === 'kind' ? KINDS[n.kind].label : null;
    if (g && g !== group) {
      group = g;
      const sec = S.filter.sort === 'page' ? sectionOf(n)?.title : '';
      html += `<div class="grp" ${S.filter.sort === 'page' ? `data-page="${n.page}"` : ''}><span>${esc(g)}</span>${sec ? `<em>${esc(clip(sec, 40))}</em>` : ''}</div>`;
    }
    html += cardHtml(n);
  }
  el.innerHTML = html;
  for (const img of $$('img[data-crop]', el)) cropObserver.observe(img);
}

function cardHtml(n) {
  const e = n.entry || {}, sel = S.selected === n.key, cn = colorName(n.color);
  const crop = S.crops.get(n.key);
  const kindTxt = n.kind === 'text' && n.subtype === 'Text' ? 'Sticky note' : n.kind === 'text' && n.subtype === 'FreeText' ? 'Text box' : KINDS[n.kind].label;
  return `<article class="card${sel ? ' sel' : ''}${e.reviewed ? ' done' : ''}" data-key="${n.key}" style="--c:${ui(n.color)}">
    <header>
      <span class="kind" title="${kindTxt}">${icon(KINDS[n.kind].icon, 15)}</span>
      <span class="meta">${kindTxt}${n.kind !== 'mark' ? ` · <i class="sw" style="background:${n.color}"></i>${cn}` : ''}</span>
      <span class="pg">p.${n.page}</span>
      <button class="ib sm tgl${e.star ? ' on star' : ''}" data-act="star" title="Star (S)">${icon('star', 15)}</button>
      <button class="ib sm tgl${e.reviewed ? ' on rev' : ''}" data-act="reviewed" title="Mark reviewed (X)">${icon('check', 15)}</button>
    </header>
    <div class="crop">${crop ? `<img src="${crop.url}" alt="">` : `<img data-crop="${n.key}" data-page="${n.page}" alt="">`}</div>
    ${n.hw ? `<p class="hw" title="GoodNotes handwriting recognition">${icon('pen', 13)} ${esc(n.hw)}</p>` : ''}
    ${!n.hw && e.ocr ? `<p class="hw ocr" title="Read in your browser">${icon('sparkle', 13)} ${esc(e.ocr)}</p>` : ''}
    ${n.text ? `<p class="said">${esc(n.text)}</p>` : ''}
    ${n.under ? `<p class="under" title="Printed text under this mark">“${esc(clip(n.under, 220))}”</p>` : ''}
    ${e.caption ? `<p class="cap">${esc(e.caption)}</p>` : ''}
    ${e.tags?.length ? `<p class="tags">${e.tags.map((t) => `<span class="tag">#${esc(t)}<button data-untag="${esc(t)}" title="Remove tag">×</button></span>`).join('')}</p>` : ''}
    <footer>
      <button data-act="caption">${icon('note', 14)}${e.caption ? 'Edit note' : 'Add note'}</button>
      <button data-act="tag">${icon('tag', 14)}Tag</button>
      ${(n.kind === 'ink' || n.kind === 'mark') && !n.hw ? `<button data-act="read" title="Turn this handwriting into text">${icon('sparkle', 14)}${e.ocr ? 'Re-read' : 'Read'}</button>` : ''}
      <button data-act="outline" title="Add to outline">${icon('bookmark', 14)}</button>
      <button data-act="copy" title="Copy image">${icon('copy', 14)}</button>
      ${n.kind === 'mark' && !n.saved ? `<button data-act="delete" title="Delete this marked area">${icon('trash', 14)}</button>`
        : `<button data-act="hide" title="${e.hidden ? 'Unhide' : 'Hide — not a note'}">${icon(e.hidden ? 'eye' : 'eyeOff', 14)}</button>`}
    </footer>
  </article>`;
}

function refreshCard(n) {
  const old = $(`#noteList .card[data-key="${CSS.escape(n.key)}"]`);
  if (!old) return;
  const t = document.createElement('template');
  t.innerHTML = cardHtml(n).trim();
  const fresh = t.content.firstElementChild;
  old.replaceWith(fresh);
  const img = $('img[data-crop]', fresh); if (img) cropObserver.observe(img);
}

const cropObserver = new IntersectionObserver((ents) => {
  for (const e of ents) if (e.isIntersecting) { cropObserver.unobserve(e.target); queueCrops(+e.target.dataset.page); }
}, { root: null, rootMargin: '500px' });

// ---------------------------------------------------------------- crops
function cropRect(n) {
  const s = S.sizes[n.page - 1], r = toPx(n.rect, n.page);
  let { x0, y0, x1, y1 } = { x0: r.x0 - 8, y0: r.y0 - 8, x1: r.x1 + 8, y1: r.y1 + 8 };
  const grow = (a, b, min, max) => { const d = Math.max(0, min - (b - a)) / 2; a -= d; b += d; if (a < 0) { b -= a; a = 0; } if (b > max) { a -= b - max; b = max; } return [Math.max(0, a), Math.min(max, b)]; };
  [x0, x1] = grow(x0, x1, 150, s.w); [y0, y1] = grow(y0, y1, 46, s.h);
  return { x0, y0, x1, y1, tight: r };
}

function queueCrops(page) {
  if (!S.cropQueue.includes(page)) S.cropQueue.push(page);
  pumpCrops();
}
async function pumpCrops() {
  if (S.cropBusy) return;
  S.cropBusy = true;
  while (S.cropQueue.length) {
    const p = S.cropQueue.shift();
    try { await makeCrops(p); } catch (e) { console.warn('crop', e); }
  }
  S.cropBusy = false;
}

async function renderPageCanvas(p, scale, withInk = true) {
  const page = await S.pdf.getPage(p);
  const vp = page.getViewport({ scale });
  const c = Object.assign(document.createElement('canvas'), { width: Math.ceil(vp.width), height: Math.ceil(vp.height) });
  const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, viewport: vp, annotationMode: withInk ? AnnotationMode.ENABLE : AnnotationMode.DISABLE }).promise;
  return c;
}

async function makeCrops(p) {
  const tok = S.token;
  const notes = S.notes.filter((n) => n.page === p && !S.crops.has(n.key));
  if (!notes.length || !S.pdf) return;
  const s = S.sizes[p - 1], scale = Math.min(2.5, Math.sqrt(9e6 / (s.w * s.h)));
  const pc = await renderPageCanvas(p, scale);
  if (tok !== S.token) return;
  for (const n of notes) {
    const r = cropRect(n);
    const w = Math.round((r.x1 - r.x0) * scale), h = Math.round((r.y1 - r.y0) * scale);
    if (w < 2 || h < 2) continue;
    const c = Object.assign(document.createElement('canvas'), { width: w, height: h });
    const ctx = c.getContext('2d');
    ctx.drawImage(pc, r.x0 * scale, r.y0 * scale, w, h, 0, 0, w, h);
    const t = r.tight;
    if ((r.x1 - r.x0) > (t.x1 - t.x0) * 1.5 || (r.y1 - r.y0) > (t.y1 - t.y0) * 1.8) {
      ctx.strokeStyle = n.color; ctx.globalAlpha = 0.55; ctx.lineWidth = Math.max(1.5, scale); ctx.setLineDash([5 * scale / 2, 3 * scale / 2]);
      ctx.strokeRect((t.x0 - r.x0 - 3) * scale, (t.y0 - r.y0 - 3) * scale, (t.x1 - t.x0 + 6) * scale, (t.y1 - t.y0 + 6) * scale);
    }
    const blob = await new Promise((res) => c.toBlob(res, 'image/png'));
    const url = URL.createObjectURL(blob);
    S.crops.set(n.key, { url, w, h, blob });
    for (const img of $$(`img[data-crop="${CSS.escape(n.key)}"]`)) { img.src = url; img.removeAttribute('data-crop'); }
    if (n.entry && (n.entry.star || n.entry.caption || n.entry.tags?.length) && n.entry.thumbKey !== n.key) makeThumb(n);
  }
  pc.width = pc.height = 0;
}

async function cropFor(n) {
  if (!S.crops.has(n.key)) await makeCrops(n.page);
  return S.crops.get(n.key);
}

// =================================================================== viewer
const viewer = () => $('#viewer');

function computeFit() {
  if (!S.sizes.length) return;
  const maxW = Math.max(...S.sizes.map((s) => s.w));
  const avail = viewer().clientWidth - 48;
  S.zoom = Math.max(0.3, Math.min(3, avail / maxW));
  $('#zoomLabel').textContent = Math.round(S.zoom * 100) + '%';
}

function buildViewer() {
  const v = viewer();
  v.innerHTML = '';
  S.pages = S.sizes.map((sz, i) => {
    const el = document.createElement('div');
    el.className = 'page'; el.dataset.page = i + 1;
    el.style.width = sz.w * S.zoom + 'px'; el.style.height = sz.h * S.zoom + 'px';
    el.innerHTML = `<canvas></canvas><div class="overlay" data-page="${i + 1}"></div>`;
    v.appendChild(el);
    pageObserver.observe(el);
    return { el, canvas: el.firstChild, overlay: el.lastChild, key: null, task: null };
  });
}

const pageObserver = new IntersectionObserver((ents) => {
  for (const e of ents) {
    const p = +e.target.dataset.page;
    if (e.isIntersecting) { S.near.add(p); S.renderQueue.add(p); } else { S.near.delete(p); release(p); }
  }
  pumpRender();
}, { root: document.getElementById('viewer'), rootMargin: '900px 0px' });

function release(p) {
  const pg = S.pages[p - 1];
  if (!pg) return;
  pg.task?.cancel(); pg.task = null;
  if (pg.key) { pg.canvas.width = pg.canvas.height = 0; pg.key = null; }
  S.renderQueue.delete(p);
}

async function pumpRender() {
  if (S.rendering || !S.pdf) return;
  S.rendering = true;
  while (S.renderQueue.size) {
    const p = [...S.renderQueue].sort((a, b) => Math.abs(a - S.current) - Math.abs(b - S.current))[0];
    S.renderQueue.delete(p);
    if (S.near.has(p)) { try { await renderPage(p); } catch (e) { if (e?.name !== 'RenderingCancelledException') console.warn(e); } }
  }
  S.rendering = false;
}

async function renderPage(p) {
  const pg = S.pages[p - 1], sz = S.sizes[p - 1];
  if (!pg) return;
  let scale = S.zoom * dpr();
  scale = Math.min(scale, Math.sqrt(16e6 / (sz.w * sz.h)));
  const key = `${scale.toFixed(3)}|${S.view.hideInk}`;
  if (pg.key === key) return;
  const tok = S.token;
  const page = await S.pdf.getPage(p);
  const vp = page.getViewport({ scale });
  const c = document.createElement('canvas');
  c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
  const task = page.render({ canvasContext: c.getContext('2d'), viewport: vp, annotationMode: S.view.hideInk ? AnnotationMode.DISABLE : AnnotationMode.ENABLE });
  pg.task = task;
  await task.promise;
  if (tok !== S.token || pg.task !== task) return;
  pg.task = null;
  pg.canvas.replaceWith(c); pg.canvas = c; pg.key = key;
}

function rerenderAll() { for (const pg of S.pages) pg.key = null; for (const p of S.near) S.renderQueue.add(p); pumpRender(); }

function setZoom(z, fit = false) {
  if (!S.pdf) return;
  const v = viewer();
  const cx = (v.scrollLeft + v.clientWidth / 2) / (v.scrollWidth || 1), cy = (v.scrollTop + v.clientHeight / 2) / (v.scrollHeight || 1);
  S.fit = fit;
  S.zoom = Math.max(0.3, Math.min(4, z));
  S.sizes.forEach((sz, i) => { S.pages[i].el.style.width = sz.w * S.zoom + 'px'; S.pages[i].el.style.height = sz.h * S.zoom + 'px'; });
  v.scrollTop = cy * v.scrollHeight - v.clientHeight / 2;
  v.scrollLeft = cx * v.scrollWidth - v.clientWidth / 2;
  $('#zoomLabel').textContent = Math.round(S.zoom * 100) + '%';
  rerenderAll(); renderNoteMap();
}

function goToPage(p, smooth = true) {
  p = Math.max(1, Math.min(S.sizes.length, p | 0));
  const pg = S.pages[p - 1];
  if (pg) viewer().scrollTo({ top: pg.el.offsetTop - 14, behavior: smooth ? 'smooth' : 'auto' });
}

function currentPos() {
  const v = viewer(), y = v.scrollTop + v.clientHeight * 0.3;
  let lo = 0, hi = S.pages.length - 1;
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (S.pages[mid].el.offsetTop <= y) lo = mid; else hi = mid - 1; }
  const pg = S.pages[lo];
  if (!pg) return { page: 1, y: 0 };
  return { page: lo + 1, y: Math.max(0, Math.min(1, (y - pg.el.offsetTop) / pg.el.offsetHeight)) };
}

let scrollRaf = 0, lastSave = 0;
function onScroll() {
  if (scrollRaf) return;
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0;
    if (!S.pdf) return;
    const pos = currentPos();
    if (pos.page !== S.current) {
      S.current = pos.page;
      $('#pageInput').value = pos.page;
      $$('#tab-pages .thumb.cur').forEach((t) => t.classList.remove('cur'));
      $(`#tab-pages .thumb[data-page="${pos.page}"]`)?.classList.add('cur');
      if (Date.now() - lastSave > 1500 && S.user) { lastSave = Date.now(); S.user.lastPage = pos.page; saveUser(); }
    }
    markCurrentSection(pos);
    renderMapViewport();
  });
}

function scrollToNote(n, smooth = true) {
  const pg = S.pages[n.page - 1];
  if (!pg) return;
  const v = viewer();
  const top = pg.el.offsetTop + n.rect[1] * pg.el.offsetHeight - v.clientHeight * 0.28;
  const cx = pg.el.offsetLeft + ((n.rect[0] + n.rect[2]) / 2) * pg.el.offsetWidth - v.clientWidth / 2;
  v.scrollTo({ top, left: v.scrollWidth > v.clientWidth ? cx : 0, behavior: smooth ? 'smooth' : 'auto' });
}

// ---------------------------------------------------------------- overlays
function renderOverlay(p) {
  const pg = S.pages[p - 1];
  if (!pg) return;
  const vis = new Set(S.visible.map((n) => n.key));
  let html = '';
  for (const n of S.notes) {
    if (n.page !== p || !vis.has(n.key)) continue;
    const [x0, y0, x1, y1] = n.rect;
    html += `<div class="box k-${n.kind}${S.selected === n.key ? ' sel' : ''}${n.entry?.reviewed ? ' done' : ''}" data-key="${n.key}" style="left:${x0 * 100}%;top:${y0 * 100}%;width:${(x1 - x0) * 100}%;height:${(y1 - y0) * 100}%;--c:${n.color}" title="${esc(clip(label(n), 80))}"><b>${n.num}</b>${n.entry?.star ? `<i class="st">${icon('star', 11)}</i>` : ''}</div>`;
  }
  for (const h of S.hits) {
    if (h.page !== p) continue;
    html += `<div class="hit${h.cur ? ' cur' : ''}" style="left:${h.r[0] * 100}%;top:${h.r[1] * 100}%;width:${(h.r[2] - h.r[0]) * 100}%;height:${(h.r[3] - h.r[1]) * 100}%"></div>`;
  }
  pg.overlay.innerHTML = html;
}
function renderAllOverlays() { for (let p = 1; p <= S.pages.length; p++) renderOverlay(p); }

function renderNoteMap() {
  const el = $('#noteMap');
  if (!S.pdf || !S.notes.length) { el.innerHTML = ''; el.hidden = true; return; }
  el.hidden = false;
  const total = S.sizes.reduce((a, s) => a + s.h + 16 / S.zoom, 0);
  const offs = []; let acc = 0;
  for (const s of S.sizes) { offs.push(acc); acc += s.h + 16 / S.zoom; }
  el.innerHTML = '<div class="mv"></div>' + S.visible.map((n) => {
    const y = (offs[n.page - 1] + ((n.rect[1] + n.rect[3]) / 2) * S.sizes[n.page - 1].h) / total;
    return `<button class="tick${S.selected === n.key ? ' sel' : ''}" data-key="${n.key}" style="top:${(y * 100).toFixed(2)}%;--c:${ui(n.color)}" title="p.${n.page} · ${esc(clip(label(n), 60))}"></button>`;
  }).join('');
  renderMapViewport();
}
function renderMapViewport() {
  const mv = $('#noteMap .mv'), v = viewer();
  if (!mv || !v.scrollHeight) return;
  mv.style.top = (v.scrollTop / v.scrollHeight) * 100 + '%';
  mv.style.height = Math.max(2, (v.clientHeight / v.scrollHeight) * 100) + '%';
}

// ---------------------------------------------------------------- selection
function selectNote(n, scroll = true, fromList = false) {
  if (!n) return;
  const prev = S.selected;
  S.selected = n.key;
  for (const k of [prev, n.key]) {
    if (!k) continue;
    $$(`[data-key="${CSS.escape(k)}"]`).forEach((el) => el.classList.toggle('sel', k === n.key));
  }
  if (scroll) scrollToNote(n);
  const card = $(`#noteList .card[data-key="${CSS.escape(n.key)}"]`);
  if (card && !fromList) revealIn($('#noteList'), card);
  const box = $(`.overlay .box[data-key="${CSS.escape(n.key)}"]`);
  if (box) { box.classList.remove('flash'); void box.offsetWidth; box.classList.add('flash'); }
  if (isNarrow() && fromList) document.body.classList.remove('show-right');
}

/** Scroll a panel (not the page) so `el` is visible. */
function revealIn(box, el) {
  const b = box.getBoundingClientRect(), r = el.getBoundingClientRect();
  if (r.top < b.top + 40) box.scrollBy({ top: r.top - b.top - 40, behavior: 'smooth' });
  else if (r.bottom > b.bottom - 10) box.scrollBy({ top: Math.min(r.bottom - b.bottom + 10, r.top - b.top - 40), behavior: 'smooth' });
}

function stepNote(d) {
  if (!S.visible.length) return;
  let i = S.visible.findIndex((n) => n.key === S.selected);
  if (i < 0) {
    const pos = currentPos();
    i = d > 0 ? S.visible.findIndex((n) => n.page > pos.page || (n.page === pos.page && n.rect[1] >= pos.y - 0.05)) : -1;
    if (i < 0) i = d > 0 ? 0 : S.visible.length - 1;
    else if (d < 0) i = Math.max(0, i - 1);
  } else i = (i + d + S.visible.length) % S.visible.length;
  selectNote(S.visible[i]);
}

const noteByKey = (k) => S.notes.find((n) => n.key === k);

// =================================================================== card actions
async function cardAction(n, act, btn) {
  const e = n.entry || {};
  switch (act) {
    case 'star': update(n, { star: !e.star }); break;
    case 'reviewed': update(n, { reviewed: !e.reviewed }); break;
    case 'hide': update(n, { hidden: !e.hidden }); toast(e.hidden ? 'Note restored' : 'Hidden. Show it again with Show → Hidden.'); break;
    case 'delete':
      S.user.entries = S.user.entries.filter((x) => x !== n.entry); saveUser(); mergeUser(); break;
    case 'caption': editCaption(n); break;
    case 'tag': editTags(n); break;
    case 'read': readHandwriting([n]); break;
    case 'outline': {
      S.user.outline.push({ id: uid(), title: clip(label(n).replace(/^“|”$/g, ''), 70), page: n.page, y: Math.max(0, n.rect[1] - 0.005), level: 2 });
      saveUser(); renderOutline(); toast('Added to your outline'); break;
    }
    case 'copy': copyImage(n); break;
    default: break;
  }
  btn?.blur();
}

function editCaption(n) {
  const card = $(`#noteList .card[data-key="${CSS.escape(n.key)}"]`);
  if (!card) return;
  $('.editor', card)?.remove();
  const ed = document.createElement('div');
  ed.className = 'editor';
  ed.innerHTML = `<textarea rows="3" placeholder="What does this note mean? (shows up in search & exports)">${esc(n.entry?.caption || '')}</textarea>
    <div class="row"><span class="muted">⌘/Ctrl + Enter to save</span><button class="btn sm" data-cancel>Cancel</button><button class="btn sm primary" data-save>Save</button></div>`;
  $('footer', card).before(ed);
  const ta = $('textarea', ed); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length);
  const done = (save) => { if (save) update(n, { caption: ta.value.trim() }); else ed.remove(); };
  ed.addEventListener('click', (ev) => { ev.stopPropagation(); if (ev.target.closest('[data-save]')) done(true); if (ev.target.closest('[data-cancel]')) done(false); });
  ta.addEventListener('keydown', (ev) => { ev.stopPropagation(); if (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey)) done(true); if (ev.key === 'Escape') done(false); });
}

function allTags() {
  const t = new Map();
  for (const e of S.user?.entries || []) for (const x of e.tags || []) t.set(x, (t.get(x) || 0) + 1);
  return [...t.keys()];
}

function editTags(n) {
  const card = $(`#noteList .card[data-key="${CSS.escape(n.key)}"]`);
  if (!card) return;
  $('.editor', card)?.remove();
  const ed = document.createElement('div');
  ed.className = 'editor';
  const sugg = allTags().filter((t) => !(n.entry?.tags || []).includes(t)).slice(0, 8);
  ed.innerHTML = `<input type="text" placeholder="Add tags, e.g. exam, question, todo" list="tagList">
    ${sugg.length ? `<div class="sugg">${sugg.map((t) => `<button class="chip" data-t="${esc(t)}">#${esc(t)}</button>`).join('')}</div>` : ''}
    <div class="row"><span class="muted">Enter to add · commas for several</span><button class="btn sm" data-cancel>Done</button></div>`;
  $('footer', card).before(ed);
  const input = $('input', ed); input.focus();
  const add = (raw) => {
    const tags = raw.split(',').map((t) => t.trim().replace(/^#/, '').toLowerCase()).filter(Boolean);
    if (!tags.length) return;
    update(n, { tags: [...new Set([...(n.entry?.tags || []), ...tags])] });
    editTags(n);
  };
  ed.addEventListener('click', (ev) => {
    ev.stopPropagation();
    const c = ev.target.closest('[data-t]'); if (c) add(c.dataset.t);
    if (ev.target.closest('[data-cancel]')) { if (input.value.trim()) add(input.value); else ed.remove(); }
  });
  input.addEventListener('keydown', (ev) => {
    ev.stopPropagation();
    if (ev.key === 'Enter') { ev.preventDefault(); add(input.value); }
    if (ev.key === 'Escape') ed.remove();
  });
  $('#tagList').innerHTML = allTags().map((t) => `<option value="${esc(t)}">`).join('');
}

async function copyImage(n) {
  const c = await cropFor(n);
  if (!c) return;
  try {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': c.blob })]);
    toast('Image copied');
  } catch {
    download(c.blob, `${S.doc.name.replace(/\.pdf$/i, '')}-p${n.page}-${n.num}.png`);
  }
}

// ---------------------------------------------------------------- handwriting reading
async function regionCanvas(page, r, targetH = 0, maxScale = 5, scaleOverride = 0) {
  const pg = await S.pdf.getPage(page);
  const scale = scaleOverride || Math.min(maxScale, targetH / Math.max(1, r.y1 - r.y0));
  const vp = pg.getViewport({ scale, offsetX: -r.x0 * scale, offsetY: -r.y0 * scale });
  const c = Object.assign(document.createElement('canvas'), { width: Math.max(1, Math.ceil((r.x1 - r.x0) * scale)), height: Math.max(1, Math.ceil((r.y1 - r.y0) * scale)) });
  const ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  await pg.render({ canvasContext: ctx, viewport: vp, annotationMode: AnnotationMode.ENABLE }).promise;
  return c;
}

let readerWarned = false;
async function readHandwriting(notes) {
  notes = notes.filter((n) => (n.kind === 'ink' || n.kind === 'mark') && !n.hw);
  if (!notes.length) { toast('No handwriting to read here.'); return; }
  const { loadReader, readLines, readerLoaded } = await import('./reader.js');
  if (!readerLoaded() && !readerWarned) {
    if (!confirm('Reading handwriting uses a handwriting-recognition model that runs inside your browser.\n\nThe first time, it downloads about 63 MB (then it is cached). Your pages stay on this device.\n\nContinue?')) return;
    readerWarned = true;
  }
  try {
    setProgress(0.02, 'Loading handwriting reader…');
    await loadReader((f) => setProgress(f * 0.98, `Downloading handwriting reader… ${Math.round(f * 100)}%`));
    let i = 0, empty = 0;
    for (const n of notes) {
      i++;
      setProgress(i / notes.length, `Reading handwriting · ${i} of ${notes.length}`);
      const sz = S.sizes[n.page - 1];
      const mem = n.members || [];
      // Leave out boxes and circles drawn around words, and underlines: they aren't letters.
      const inside = (a, b) => b[0] >= a[0] - 1 && b[1] >= a[1] - 1 && b[2] <= a[2] + 1 && b[3] <= a[3] + 1;
      const frames = mem.filter((a) => mem.some((b) => b !== a && inside(a, b) && b[2] - b[0] >= 0.3 * (a[2] - a[0]) && (a[3] - a[1]) >= 1.4 * (b[3] - b[1])));
      let lines = lineBoxes(mem.filter((m) => !frames.includes(m))).filter((l) => l.y1 - l.y0 >= 7);
      if (!mem.length) { const r = toPx(n.rect, n.page); lines = [r]; }
      if (!lines.length) { empty++; update(n, { ocr: '' }); continue; }
      const canvases = [];
      for (const l of lines.slice(0, 12)) {
        const pad = Math.max(3, (l.y1 - l.y0) * 0.18);
        canvases.push(await regionCanvas(n.page, { x0: Math.max(0, l.x0 - pad), y0: Math.max(0, l.y0 - pad), x1: Math.min(sz.w, l.x1 + pad), y1: Math.min(sz.h, l.y1 + pad) }, 96));
      }
      const text = (await readLines(canvases)).filter(Boolean).join('\n');
      if (!text) empty++;
      update(n, { ocr: text });
    }
    setProgress(null);
    const found = notes.length - empty;
    toast(notes.length === 1
      ? (found ? 'Done. The text is saved with the note and is searchable.' : 'No words found. It looks like a drawing or mark.')
      : `Read ${found} of ${notes.length} notes.${empty ? ` ${empty === 1 ? '1 looked like a drawing or mark' : `${empty} looked like drawings or marks`}, not words.` : ''}`, 4000);
  } catch (err) {
    console.error(err);
    setProgress(null);
    toast('Couldn’t load the handwriting reader. Check your connection and try again.', 5000);
  }
}

// =================================================================== mark-area tool
let drag = null;
function onPointerDown(ev) {
  if (!S.view.mark) return;
  const ov = ev.target.closest('.overlay');
  if (!ov) return;
  ev.preventDefault();
  const r = ov.getBoundingClientRect();
  const rub = document.createElement('div'); rub.className = 'rubber'; ov.appendChild(rub);
  drag = { ov, r, x: (ev.clientX - r.left) / r.width, y: (ev.clientY - r.top) / r.height, rub, page: +ov.dataset.page };
  ov.setPointerCapture?.(ev.pointerId);
}
function onPointerMove(ev) {
  if (!drag) return;
  const x = (ev.clientX - drag.r.left) / drag.r.width, y = (ev.clientY - drag.r.top) / drag.r.height;
  const [x0, x1] = [Math.min(drag.x, x), Math.max(drag.x, x)].map((v) => Math.max(0, Math.min(1, v)));
  const [y0, y1] = [Math.min(drag.y, y), Math.max(drag.y, y)].map((v) => Math.max(0, Math.min(1, v)));
  Object.assign(drag.rub.style, { left: x0 * 100 + '%', top: y0 * 100 + '%', width: (x1 - x0) * 100 + '%', height: (y1 - y0) * 100 + '%' });
  drag.rect = [x0, y0, x1, y1];
}
function onPointerUp() {
  if (!drag) return;
  const d = drag; drag = null; d.rub.remove();
  if (!d.rect || (d.rect[2] - d.rect[0]) * d.r.width < 8 || (d.rect[3] - d.rect[1]) * d.r.height < 8) return;
  const e = { id: uid(), page: d.page, rect: d.rect, kind: 'mark', color: MANUAL_COLOR, manual: true, caption: '', tags: [], created: Date.now() };
  S.user.entries.push(e); saveUser(); mergeUser();
  const n = S.notes.find((x) => x.entry === e);
  if (n) { selectNote(n, false); if (!document.body.classList.contains('no-right')) setTimeout(() => editCaption(n), 50); }
}

// =================================================================== smart outline
const normT = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '').replace(/^\d+/, '');
function outlineData() {
  const o = S.user.settings.ol;
  let list = [];
  if (o.bm) list.push(...S.bookmarks.map((b, i) => ({ ...b, key: 'bm' + i })));
  if (o.h) {
    S.headings.forEach((h, i) => {
      const t = normT(h.text);
      if (o.bm && S.bookmarks.some((b) => b.page === h.page && t && (normT(b.title).includes(t) || t.includes(normT(b.title))))) return;
      list.push({ title: h.text, page: h.page, y: h.y / S.sizes[h.page - 1].h, level: h.level, src: 'h', key: 'h' + i });
    });
  }
  if (o.my) list.push(...S.user.outline.map((e) => ({ ...e, src: 'my', key: 'my' + e.id })));
  const rank = { bm: 0, my: 1, h: 2 };
  list.sort((a, b) => a.page - b.page || a.y - b.y || rank[a.src] - rank[b.src]);

  const notes = S.notes.filter((n) => !n.entry?.hidden);
  const synthetic = !list.length;
  if (synthetic) {
    const pages = [...new Set(notes.map((n) => n.page))];
    list = pages.map((p) => {
      const first = notes.find((n) => n.page === p && (n.hw || n.entry?.ocr || n.entry?.caption));
      return { title: first ? clip(first.entry?.caption || first.hw || first.entry?.ocr, 60) : `Page ${p}`, page: p, y: 0, level: 1, src: 'page', key: 'pg' + p };
    });
  }
  for (const e of list) { e.notes = []; e.total = 0; e.colors = new Set(); }
  const lead = { title: 'Start', page: 1, y: -1, level: 1, src: 'page', key: 'start', notes: [], total: 0, colors: new Set() };
  for (const n of notes) {
    let idx = -1;
    for (let i = 0; i < list.length; i++) {
      const e = list[i];
      if (e.page < n.page || (e.page === n.page && e.y <= n.rect[1] + 0.01)) idx = i; else break;
    }
    (idx < 0 ? lead : list[idx]).notes.push(n);
  }
  if (lead.notes.length) list.unshift(lead);
  // roll up counts to ancestors
  for (let i = list.length - 1; i >= 0; i--) {
    const e = list[i];
    e.total += e.notes.length;
    e.notes.forEach((n) => e.colors.add(n.color));
    for (let j = i - 1; j >= 0; j--) {
      if (list[j].level < e.level) { list[j].total += e.total; e.colors.forEach((c) => list[j].colors.add(c)); break; }
    }
  }
  return list;
}

function sectionOf(n) {
  const data = S._ol || [];
  return data.find((e) => e.notes?.includes(n)) || null;
}
function sectionPath(n) {
  const data = S._ol || [];
  const i = data.findIndex((e) => e.notes?.includes(n));
  if (i < 0 || data[i].src === 'page') return [];
  const path = [data[i].title];
  let lvl = data[i].level;
  for (let j = i - 1; j >= 0; j--) if (data[j].level < lvl && data[j].src !== 'page') { path.unshift(data[j].title); lvl = data[j].level; }
  return path;
}

function renderOutline() {
  const el = $('#tab-outline');
  if (!S.pdf) { el.innerHTML = '<div class="empty muted">Open a PDF to see its outline.</div>'; return; }
  const o = S.user.settings.ol;
  const data = S._ol = outlineData();
  const showNotes = o.notes;
  let html = `<div class="ol-tools">
      <button class="btn sm" data-ol-add>${icon('plus', 14)}Add section here</button>
      <button class="ib sm" data-ol-menu title="What to show">${icon('sliders', 15)}</button>
    </div>`;
  if (!data.length) html += `<div class="empty muted">No headings or bookmarks yet.<br>Add your own with “Add section here”, or from any note with ${icon('bookmark', 12)}.</div>`;
  html += '<div class="ol" role="tree">';
  let hideBelow = Infinity;
  data.forEach((e, i) => {
    if (e.level > hideBelow) return;
    hideBelow = Infinity;
    if (o.only && !e.total) return;
    const hasKids = (showNotes && e.notes.length) || (data[i + 1] && data[i + 1].level > e.level);
    const collapsed = S.olCollapsed.has(e.key);
    if (collapsed) hideBelow = e.level;
    const dots = [...e.colors].slice(0, 5).map((c) => `<i style="background:${ui(c)}"></i>`).join('');
    html += `<div class="ol-row src-${e.src}" style="--lvl:${e.level}" data-ol="${i}" role="treeitem">
      <button class="twist${hasKids ? '' : ' none'}${collapsed ? '' : ' open'}" data-twist="${esc(e.key)}" tabindex="-1">${icon('chevR', 13)}</button>
      <span class="t" ${e.src === 'my' ? 'data-ol-edit' : ''}>${esc(e.title)}</span>
      ${e.total ? `<span class="dots">${dots}</span><span class="cnt">${e.total}</span>` : ''}
      <span class="p">${e.page}</span>
      ${e.src === 'my' ? `<span class="acts"><button class="ib xs" data-ol-act="out" title="Outdent">${icon('outdent', 13)}</button><button class="ib xs" data-ol-act="in" title="Indent">${icon('indent', 13)}</button><button class="ib xs" data-ol-act="rename" title="Rename">${icon('edit', 13)}</button><button class="ib xs" data-ol-act="del" title="Delete">${icon('trash', 13)}</button></span>` : ''}
    </div>`;
    if (showNotes && !collapsed) {
      for (const n of e.notes) {
        html += `<div class="ol-note${n.entry?.reviewed ? ' done' : ''}" style="--lvl:${e.level + 1}" data-key="${n.key}">
          <i style="background:${ui(n.color)}"></i><span>${icon(KINDS[n.kind].icon, 12)} ${textLabel(n) ? esc(clip(textLabel(n), 70)) : miniCrop(n)}</span>${n.entry?.star ? `<b class="st">${icon('star', 11)}</b>` : ''}<span class="p">${n.page}</span></div>`;
      }
    }
  });
  html += '</div>';
  const legend = [o.bm && S.bookmarks.length ? 'bookmarks' : '', o.h && S.headings.length ? 'headings' : '', o.my && S.user.outline.length ? 'your sections' : ''].filter(Boolean);
  if (legend.length) html += `<p class="ol-legend muted">Built from ${legend.join(', ')}${showNotes ? ', with each note under its section' : ''}.</p>`;
  el.innerHTML = html;
  for (const img of $$('img[data-crop]', el)) cropObserver.observe(img);
  markCurrentSection(currentPos());
}

function miniCrop(n) {
  const c = S.crops.get(n.key);
  return c ? `<img class="mini" src="${c.url}" alt="">` : `<img class="mini" data-crop="${n.key}" data-page="${n.page}" alt="">`;
}

function markCurrentSection(pos) {
  const data = S._ol || [];
  let idx = -1;
  for (let i = 0; i < data.length; i++) { const e = data[i]; if (e.page < pos.page || (e.page === pos.page && e.y <= pos.y)) idx = i; }
  $$('#tab-outline .ol-row.cur').forEach((r) => r.classList.remove('cur'));
  if (idx >= 0) $(`#tab-outline .ol-row[data-ol="${idx}"]`)?.classList.add('cur');
}

function outlineClick(ev) {
  const el = $('#tab-outline');
  const tw = ev.target.closest('[data-twist]');
  if (tw) { const k = tw.dataset.twist; S.olCollapsed.has(k) ? S.olCollapsed.delete(k) : S.olCollapsed.add(k); renderOutline(); return; }
  if (ev.target.closest('[data-ol-add]')) return addSection();
  if (ev.target.closest('[data-ol-menu]')) return outlineMenu(ev.target.closest('[data-ol-menu]'));
  const act = ev.target.closest('[data-ol-act]');
  const row = ev.target.closest('.ol-row');
  const data = S._ol || [];
  if (act && row) {
    const e = data[+row.dataset.ol], mine = S.user.outline.find((x) => 'my' + x.id === e.key);
    if (!mine) return;
    const a = act.dataset.olAct;
    if (a === 'in') mine.level = Math.min(4, mine.level + 1);
    if (a === 'out') mine.level = Math.max(1, mine.level - 1);
    if (a === 'del') S.user.outline = S.user.outline.filter((x) => x !== mine);
    if (a === 'rename') return renameSection(row, mine);
    saveUser(); renderOutline(); return;
  }
  const noteRow = ev.target.closest('.ol-note');
  if (noteRow) { const n = noteByKey(noteRow.dataset.key); if (n) selectNote(n); if (isNarrow()) document.body.classList.remove('show-left'); return; }
  if (row) {
    const e = data[+row.dataset.ol];
    if (ev.detail === 2 && e.src === 'my') return renameSection(row, S.user.outline.find((x) => 'my' + x.id === e.key));
    const pg = S.pages[e.page - 1];
    if (pg) viewer().scrollTo({ top: pg.el.offsetTop + Math.max(0, e.y) * pg.el.offsetHeight - 20, behavior: 'smooth' });
    if (isNarrow()) document.body.classList.remove('show-left');
  }
  void el;
}

function renameSection(row, mine) {
  const t = $('.t', row);
  const input = Object.assign(document.createElement('input'), { value: mine.title, className: 'ol-input' });
  t.replaceWith(input); input.focus(); input.select();
  const done = (save) => { if (save && input.value.trim()) { mine.title = input.value.trim(); saveUser(); } renderOutline(); };
  input.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); });
  input.addEventListener('blur', () => done(true));
}

function addSection() {
  const pos = currentPos();
  const mine = { id: uid(), title: `Section on p. ${pos.page}`, page: pos.page, y: Math.max(0, pos.y - 0.25), level: 1 };
  S.user.outline.push(mine); saveUser(); S.user.settings.ol.my = true; renderOutline();
  const i = S._ol.findIndex((e) => e.key === 'my' + mine.id);
  const row = $(`#tab-outline .ol-row[data-ol="${i}"]`);
  if (row) { revealIn($('#tab-outline'), row); renameSection(row, mine); }
}

function outlineMenu(btn) {
  const o = S.user.settings.ol;
  const opt = (k, t, d) => `<label class="opt"><input type="checkbox" data-olk="${k}" ${o[k] ? 'checked' : ''}><span><b>${t}</b><small>${d}</small></span></label>`;
  openPop(btn, `<div class="pop-title">Outline shows</div>
    ${opt('bm', 'Bookmarks', `From the PDF / your GoodNotes outline (${S.bookmarks.length})`)}
    ${opt('h', 'Headings', `Found from large text in the document (${S.headings.length})`)}
    ${opt('my', 'My sections', `Ones you added here (${S.user.outline.length})`)}
    ${opt('notes', 'Notes under sections', 'List every note inside the section it’s in')}
    ${opt('only', 'Only sections with notes', 'Hide sections you didn’t write in')}`, (ev) => {
    const c = ev.target.closest('[data-olk]');
    if (c) { o[c.dataset.olk] = c.checked; saveUser(); renderOutline(); }
  });
}

// =================================================================== pages tab
const thumbObserver = new IntersectionObserver((ents) => {
  for (const e of ents) if (e.isIntersecting) { thumbObserver.unobserve(e.target); queueThumb(+e.target.dataset.page); }
}, { rootMargin: '300px' });
const thumbQ = []; let thumbBusy = false;
function queueThumb(p) { thumbQ.push(p); pumpThumbs(); }
async function pumpThumbs() {
  if (thumbBusy) return; thumbBusy = true;
  while (thumbQ.length) {
    const p = thumbQ.shift(), tok = S.token;
    const slot = $(`#tab-pages .thumb[data-page="${p}"] .tc`);
    if (!slot || !S.pdf) continue;
    try {
      const s = S.sizes[p - 1];
      const c = await renderPageCanvas(p, (130 * dpr()) / s.w, !S.view.hideInk);
      if (tok === S.token) slot.replaceWith(Object.assign(c, { className: 'tc' }));
    } catch { /* ignore */ }
  }
  thumbBusy = false;
}

function renderPagesTab() {
  const el = $('#tab-pages');
  if (!S.pdf) { el.innerHTML = ''; return; }
  const only = el.dataset.only === '1';
  const by = new Map();
  for (const n of S.visible) { if (!by.has(n.page)) by.set(n.page, []); by.get(n.page).push(n); }
  let html = `<label class="opt inline"><input type="checkbox" id="onlyNoted" ${only ? 'checked' : ''}> Only pages with notes</label><div class="thumbs">`;
  S.sizes.forEach((s, i) => {
    const p = i + 1, ns = by.get(p) || [];
    if (only && !ns.length) return;
    const dots = [...new Set(ns.map((n) => n.color))].slice(0, 6).map((c) => `<i style="background:${c}"></i>`).join('');
    html += `<button class="thumb${p === S.current ? ' cur' : ''}" data-page="${p}" title="Page ${p}${ns.length ? ` · ${ns.length} notes` : ''}">
      <span class="tc" style="aspect-ratio:${s.w}/${s.h}"></span>
      <span class="tl"><span>${p}</span>${ns.length ? `<span class="td">${dots}</span><span class="badge">${ns.length}</span>` : ''}</span></button>`;
  });
  el.innerHTML = html + '</div>';
  for (const t of $$('.thumb', el)) thumbObserver.observe(t);
}

// =================================================================== search
function pageMatches(p, q) {
  const items = S.items[p - 1] || [];
  let str = '';
  const spans = [];
  for (const it of items) { spans.push([str.length, str.length + it.str.length, it]); str += it.str + ' '; }
  const low = str.toLowerCase(), out = [];
  let i = low.indexOf(q);
  while (i >= 0 && out.length < 200) {
    const e = i + q.length, rects = [];
    let hidden = false;
    for (const [s0, s1, it] of spans) {
      if (s1 <= i || s0 >= e) continue;
      const a = Math.max(i, s0) - s0, b = Math.min(e, s1) - s0, n = it.str.length || 1, w = it.x1 - it.x0;
      const sz = S.sizes[p - 1];
      rects.push([(it.x0 + (w * a) / n) / sz.w, it.y0 / sz.h, (it.x0 + (w * b) / n) / sz.w, it.y1 / sz.h]);
      if (it.hidden) hidden = true;
    }
    out.push({ page: p, rects, hidden, snippet: snippet(str, i, e) });
    i = low.indexOf(q, e);
  }
  return out;
}
const snippet = (str, i, e) => {
  const a = Math.max(0, i - 50), b = Math.min(str.length, e + 70);
  return (a > 0 ? '…' : '') + esc(str.slice(a, i)) + '<mark>' + esc(str.slice(i, e)) + '</mark>' + esc(str.slice(e, b)) + (b < str.length ? '…' : '');
};

let searchTimer = 0;
async function runSearch(raw, preferPage) {
  const q = raw.trim().toLowerCase();
  const out = $('#searchResults');
  S.hits = [];
  if (q.length < 2) { out.innerHTML = '<p class="muted pad">Search the printed text, your handwriting (if GoodNotes recognized it or you used Read), and your tags & notes.</p>'; renderAllOverlays(); return; }
  if (S.searchScope === 'all') return searchAll(q, out);
  if (!S.pdf) { out.innerHTML = ''; return; }
  const noteHits = S.notes.filter((n) => !n.entry?.hidden && [n.entry?.caption, n.entry?.ocr, n.hw, n.text, ...(n.entry?.tags || [])].join(' ').toLowerCase().includes(q));
  const textHits = [];
  for (let p = 1; p <= S.sizes.length; p++) textHits.push(...pageMatches(p, q));
  S.hits = textHits.flatMap((h, i) => h.rects.map((r) => ({ page: h.page, r, idx: i })));
  let html = '';
  if (noteHits.length) {
    html += `<div class="res-h">In your notes <span>${noteHits.length}</span></div>`;
    html += noteHits.map((n) => `<button class="res" data-key="${n.key}"><i style="background:${n.color}"></i><span>${esc(clip(label(n), 120))}</span><em>p.${n.page}</em></button>`).join('');
  }
  html += `<div class="res-h">In the pages <span>${textHits.length}${textHits.length >= 200 ? '+' : ''}</span></div>`;
  html += textHits.length ? textHits.map((h, i) => `<button class="res" data-hit="${i}"><span>${h.hidden ? `<b class="hwtag">${icon('pen', 11)} handwriting</b> ` : ''}${h.snippet}</span><em>p.${h.page}</em></button>`).join('')
    : '<p class="muted pad">No matches in the page text.</p>';
  out.innerHTML = html;
  out._hits = textHits;
  renderAllOverlays();
  const first = preferPage ? textHits.findIndex((h) => h.page >= preferPage) : -1;
  if (first >= 0) focusHit(first);
}

function focusHit(i) {
  const h = $('#searchResults')._hits?.[i];
  if (!h) return;
  S.hits.forEach((x) => { x.cur = x.idx === i; });
  renderOverlay(h.page);
  const pg = S.pages[h.page - 1], v = viewer();
  v.scrollTo({ top: pg.el.offsetTop + h.rects[0][1] * pg.el.offsetHeight - v.clientHeight * 0.3, behavior: 'smooth' });
  $$('#searchResults .res.cur').forEach((r) => r.classList.remove('cur'));
  $(`#searchResults .res[data-hit="${i}"]`)?.classList.add('cur');
}

async function searchAll(q, out) {
  const [texts, users] = await Promise.all([db.all('text'), db.all('user')]);
  const docs = new Map(S.library.map((d) => [d.id, d]));
  let html = '';
  for (const d of [...S.library].sort((a, b) => (b.opened || 0) - (a.opened || 0))) {
    const t = texts.find((x) => x.docId === d.id), u = users.find((x) => x.docId === d.id);
    const rows = [];
    for (const e of u?.entries || []) {
      if (e.hidden) continue;
      const s = [e.caption, e.ocr, ...(e.tags || [])].join(' ');
      if (s.toLowerCase().includes(q)) rows.push(`<button class="res" data-doc="${d.id}" data-entry="${e.id}" data-page="${e.page}">${e.thumb ? `<img src="${e.thumb}" alt="">` : ''}<span>${esc(clip(e.caption || e.ocr || '#' + e.tags.join(' #'), 100))}</span><em>p.${e.page}</em></button>`);
    }
    (t?.pages || []).forEach((str, i) => {
      const low = str.toLowerCase(), k = low.indexOf(q);
      if (k >= 0) {
        let c = 0, j = k; while (j >= 0 && c < 99) { c++; j = low.indexOf(q, j + q.length); }
        rows.push(`<button class="res" data-doc="${d.id}" data-page="${i + 1}"><span>${snippet(str, k, k + q.length)}${c > 1 ? ` <b class="muted">+${c - 1}</b>` : ''}</span><em>p.${i + 1}</em></button>`);
      }
    });
    if (rows.length) html += `<div class="res-h doc">${icon('file', 13)} ${esc(d.name.replace(/\.pdf$/i, ''))} <span>${rows.length}</span></div>` + rows.slice(0, 60).join('');
  }
  out.innerHTML = html || '<p class="muted pad">No matches in any PDF in your library.</p>';
  void docs;
}

// =================================================================== library tab
async function renderLibrary() {
  const el = $('#tab-library');
  const docs = [...S.library].sort((a, b) => (b.opened || 0) - (a.opened || 0));
  const users = await db.all('user');
  const tags = new Map(); let starred = 0;
  for (const u of users) for (const e of u.entries || []) {
    if (e.hidden) continue;
    if (e.star) starred++;
    for (const t of e.tags || []) tags.set(t, (tags.get(t) || 0) + 1);
  }
  const sel = el.dataset.coll || '';
  let html = `<div class="lib-actions"><button class="btn primary" data-open-file>${icon('upload', 16)}Add PDFs</button><span class="muted">or drop them anywhere</span></div>`;
  html += docs.length ? `<div class="docs">${docs.map((d) => `
      <div class="doc${S.doc?.id === d.id ? ' cur' : ''}" data-doc="${d.id}">
        <span class="di">${icon('file', 18)}</span>
        <span class="dn"><b>${esc(d.name.replace(/\.pdf$/i, ''))}</b><small>${d.pages} page${d.pages === 1 ? '' : 's'}${d.noteCount != null ? ` · ${d.noteCount} notes` : ''} · ${fmtSize(d.size)}</small></span>
        <button class="ib xs" data-rm="${d.id}" title="Remove from this browser">${icon('x', 14)}</button>
      </div>`).join('')}</div>` : '<p class="muted pad">No PDFs yet.</p>';
  html += `<div class="lib-h">Try it</div><div class="samples">${SAMPLES.map(([, n], i) => `<button class="btn sm" data-sample="${i}">${icon('sparkle', 14)}${n.replace(/^Sample – |\.pdf$/g, '')} sample</button>`).join('')}</div>`;
  if (tags.size || starred) {
    html += `<div class="lib-h">Across all your PDFs</div><div class="chips wrap">
      ${starred ? `<button class="chip${sel === '★' ? ' on' : ''}" data-coll="★">${icon('star', 13)}Starred<span>${starred}</span></button>` : ''}
      ${[...tags].sort((a, b) => b[1] - a[1]).map(([t, c]) => `<button class="chip${sel === t ? ' on' : ''}" data-coll="${esc(t)}">#${esc(t)}<span>${c}</span></button>`).join('')}</div>`;
    if (sel) {
      const rows = [];
      for (const u of users) for (const e of u.entries || []) {
        if (e.hidden || !(sel === '★' ? e.star : e.tags?.includes(sel))) continue;
        const d = S.library.find((x) => x.id === u.docId);
        if (!d) continue;
        rows.push(`<button class="res coll" data-doc="${d.id}" data-entry="${e.id}" data-page="${e.page}">${e.thumb ? `<img src="${e.thumb}" alt="">` : `<i style="background:${e.color}"></i>`}
          <span><b>${esc(clip(e.caption || e.ocr || 'Note', 80))}</b><small>${esc(d.name.replace(/\.pdf$/i, ''))} · p.${e.page}</small></span></button>`);
      }
      html += `<div class="coll-list">${rows.join('') || '<p class="muted pad">Nothing here.</p>'}</div>`;
    }
  }
  html += `<div class="lib-h">Backup</div><div class="samples"><button class="btn sm" data-backup>${icon('download', 14)}Save my notes & tags</button><button class="btn sm" data-restore>${icon('upload', 14)}Restore</button></div>
    <p class="muted small">Your PDFs and notes are stored only in this browser on this device. The backup file has your notes, tags, stars and outline (not the PDFs).</p>`;
  el.innerHTML = html;
}
const fmtSize = (b) => (b > 1e6 ? (b / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB');

async function backup() {
  const users = await db.all('user');
  const data = { app: 'inkmark', version: 1, exported: new Date().toISOString(), docs: S.library.map(({ id, name, pages }) => ({ id, name, pages })), user: users };
  download(new Blob([JSON.stringify(data)], { type: 'application/json' }), `inkmark-backup-${new Date().toISOString().slice(0, 10)}.json`);
}
async function restore(file) {
  try {
    const data = JSON.parse(await file.text());
    if (data.app !== 'inkmark' || !Array.isArray(data.user)) throw new Error('not a backup');
    let n = 0;
    for (const u of data.user) { if (u?.docId) { await db.put('user', u); n++; } }
    toast(`Restored notes for ${n} PDF${n === 1 ? '' : 's'}. Re-add the PDFs themselves if they’re missing.`, 5000);
    if (S.doc) openDoc(S.doc.id); else renderLibrary();
  } catch { toast('That file isn’t an Inkmark backup.'); }
}

// =================================================================== review mode
function openReview(shuffle = false) {
  let list = S.visible.slice();
  if (!list.length) { toast('No notes to review with the current filters.'); return; }
  if (shuffle) list = list.sort(() => Math.random() - 0.5);
  const start = Math.max(0, list.findIndex((n) => n.key === S.selected));
  S.review = { list, i: start, context: false, shuffle };
  $('#review').hidden = false;
  document.body.classList.add('reviewing');
  renderReview();
}
function closeReview() {
  if (!S.review) return;
  const n = S.review.list[S.review.i];
  S.review = null;
  $('#review').hidden = true;
  document.body.classList.remove('reviewing');
  if (n) selectNote(n);
}
let reviewTok = 0;
async function renderReview() {
  const R = S.review; if (!R) return;
  const n = R.list[R.i];
  $('#rvPos').textContent = `${R.i + 1} / ${R.list.length}`;
  $('#rvWhere').textContent = `Page ${n.page}${sectionOf(n) && sectionOf(n).src !== 'page' ? ' · ' + clip(sectionOf(n).title, 50) : ''}`;
  $('#rvContext').classList.toggle('on', R.context);
  $('#rvShuffle').classList.toggle('on', R.shuffle);
  renderReviewSide();
  const stage = $('#rvStage'), tok = ++reviewTok;
  const maxW = stage.clientWidth - 40, maxH = stage.clientHeight - 40;
  const sz = S.sizes[n.page - 1];
  let r;
  if (R.context) r = { x0: 0, y0: 0, x1: sz.w, y1: sz.h };
  else {
    const t = toPx(n.rect, n.page), pad = Math.max(24, Math.max(t.x1 - t.x0, t.y1 - t.y0) * 0.25);
    r = { x0: Math.max(0, t.x0 - pad), y0: Math.max(0, t.y0 - pad), x1: Math.min(sz.w, t.x1 + pad), y1: Math.min(sz.h, t.y1 + pad) };
  }
  const scale = Math.min(maxW / (r.x1 - r.x0), maxH / (r.y1 - r.y0), 4) * dpr();
  const c = await regionCanvas(n.page, r, 0, 0, scale);
  if (tok !== reviewTok || !S.review) return;
  const t = toPx(n.rect, n.page), ctx = c.getContext('2d');
  ctx.strokeStyle = n.color; ctx.lineWidth = 2.5 * dpr(); ctx.globalAlpha = R.context ? 0.9 : 0.4; ctx.setLineDash(R.context ? [] : [8, 6]);
  ctx.strokeRect((t.x0 - r.x0 - 4) * scale, (t.y0 - r.y0 - 4) * scale, (t.x1 - t.x0 + 8) * scale, (t.y1 - t.y0 + 8) * scale);
  c.style.width = c.width / dpr() + 'px'; c.style.height = c.height / dpr() + 'px';
  stage.replaceChildren(c);
}
function renderReviewSide() {
  const R = S.review; if (!R) return;
  const n = R.list[R.i], e = n.entry || {};
  $('#rvSide').innerHTML = `
    <div class="rv-kind"><span class="kind">${icon(KINDS[n.kind].icon, 16)}</span>${KINDS[n.kind].label} · <i class="sw" style="background:${n.color}"></i>${colorName(n.color)}</div>
    ${n.hw ? `<p class="hw">${icon('pen', 13)} ${esc(n.hw)}</p>` : e.ocr ? `<p class="hw ocr">${icon('sparkle', 13)} ${esc(e.ocr)}</p>` : ''}
    ${n.text ? `<p class="said">${esc(n.text)}</p>` : ''}
    ${n.under ? `<p class="under">“${esc(clip(n.under, 400))}”</p>` : ''}
    <label class="fld">My note<textarea id="rvCaption" rows="4" placeholder="Explain it to future you…">${esc(e.caption || '')}</textarea></label>
    <label class="fld">Tags<input id="rvTags" value="${esc((e.tags || []).join(', '))}" placeholder="exam, question, todo" list="tagList"></label>
    <div class="rv-btns">
      <button class="btn${e.star ? ' on star' : ''}" data-rv="star">${icon('star', 15)}${e.star ? 'Starred' : 'Star'}</button>
      ${(n.kind === 'ink' || n.kind === 'mark') && !n.hw ? `<button class="btn" data-rv="read">${icon('sparkle', 15)}Read</button>` : ''}
      <button class="btn" data-rv="goto">${icon('page', 15)}Open page</button>
    </div>`;
  $('#tagList').innerHTML = allTags().map((t) => `<option value="${esc(t)}">`).join('');
  $('#rvDone').innerHTML = e.reviewed ? `${icon('check', 16)} Reviewed · next` : `${icon('check', 16)} Mark reviewed & next`;
}
function saveReviewFields() {
  const R = S.review; if (!R) return;
  const n = R.list[R.i], cap = $('#rvCaption')?.value.trim() ?? '', tags = ($('#rvTags')?.value || '').split(',').map((t) => t.trim().replace(/^#/, '').toLowerCase()).filter(Boolean);
  const e = n.entry || {};
  if (cap !== (e.caption || '') || tags.join(',') !== (e.tags || []).join(',')) update(n, { caption: cap, tags });
}
function reviewStep(d, markDone = false) {
  const R = S.review; if (!R) return;
  saveReviewFields();
  if (markDone) update(R.list[R.i], { reviewed: true });
  if (markDone && R.i === R.list.length - 1) { toast('That’s every note. Nice work!'); closeReview(); return; }
  R.i = Math.max(0, Math.min(R.list.length - 1, R.i + d));
  renderReview();
}

// =================================================================== export
function exportNote(n, i) {
  const e = n.entry || {};
  return {
    page: n.page, num: n.num, kindLabel: KINDS[n.kind].label, colorName: colorName(n.color), badge: n.color, rect: n.rect,
    hw: n.hw, ocr: e.ocr, text: n.text, under: n.under, caption: e.caption, tags: e.tags, star: e.star, reviewed: e.reviewed,
    section: sectionPath(n), image: `images/p${String(n.page).padStart(3, '0')}-${String(n.num).padStart(2, '0')}.png`, idx: i,
  };
}
const baseName = () => S.doc.name.replace(/\.pdf$/i, '');
const blobToDataUrl = (b) => new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(b); });

async function exportSummary() {
  const notes = S.visible;
  if (!notes.length) return toast('No notes to export with the current filters.');
  const pages = [...new Set(notes.map((n) => n.page))].sort((a, b) => a - b);
  const out = [];
  let k = 0;
  for (const p of pages) {
    setProgress(k++ / pages.length, `Building summary · page ${p}`);
    const ns = notes.filter((n) => n.page === p).sort((a, b) => a.num - b.num);
    const s = S.sizes[p - 1], scale = 600 / s.w;
    const c = await renderPageCanvas(p, scale);
    const ctx = c.getContext('2d');
    for (const n of ns) {
      const r = toPx(n.rect, p);
      ctx.strokeStyle = n.color; ctx.lineWidth = 2.5; ctx.strokeRect(r.x0 * scale - 3, r.y0 * scale - 3, (r.x1 - r.x0) * scale + 6, (r.y1 - r.y0) * scale + 6);
      const bx = Math.max(12, r.x0 * scale - 3), by = Math.max(12, r.y0 * scale - 3);
      ctx.fillStyle = n.color; ctx.beginPath(); ctx.arc(bx, by, 11, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.font = 'bold 13px -apple-system, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(String(n.num), bx, by + 0.5);
    }
    const image = c.toDataURL('image/jpeg', 0.82); c.width = c.height = 0;
    const list = [];
    for (const n of ns) { const cr = await cropFor(n); list.push({ ...exportNote(n), crop: cr ? await blobToDataUrl(cr.blob) : '' }); }
    out.push({ page: p, image, notes: list });
  }
  setProgress(null);
  const inner = summaryHtml(baseName(), out, notes.length);
  const view = $('#summary');
  view.innerHTML = `<div class="sum-bar"><b>Summary</b><span class="muted">${notes.length} notes · uses your current filters</span><span class="grow"></span>
    <button class="btn" data-sum="print">${icon('print', 15)}Print / Save as PDF</button><button class="btn" data-sum="html">${icon('download', 15)}Download HTML</button><button class="btn primary" data-sum="close">Close</button></div><style>${SUMMARY_CSS}</style>${inner}`;
  view._html = standaloneHtml(baseName(), inner);
  view.hidden = false; view.scrollTop = 0;
  document.body.classList.add('summarizing');
}

async function exportZip() {
  const notes = S.visible;
  if (!notes.length) return toast('No notes to export with the current filters.');
  const files = [];
  const list = [];
  let i = 0;
  for (const n of notes) {
    setProgress(i++ / notes.length, 'Saving note images…');
    const x = exportNote(n);
    const c = await cropFor(n);
    if (c) files.push({ name: x.image, data: new Uint8Array(await c.blob.arrayBuffer()) });
    list.push(x);
  }
  setProgress(null);
  files.unshift(
    { name: 'notes.md', data: toMarkdown(baseName(), list, { images: true }) },
    { name: 'notes.csv', data: toCsv(S.doc.name, list) },
    { name: 'notes.json', data: JSON.stringify({ document: S.doc.name, exported: new Date().toISOString(), notes: list }, null, 2) },
  );
  download(zip(files), `${baseName()} – notes.zip`);
}

function exportCsv() {
  if (!S.visible.length) return toast('No notes to export.');
  download(new Blob([toCsv(S.doc.name, S.visible.map(exportNote).map((x) => ({ ...x, image: '' })))], { type: 'text/csv' }), `${baseName()} – notes.csv`);
}
async function copyMarkdown() {
  if (!S.visible.length) return toast('No notes to copy.');
  const md = toMarkdown(baseName(), S.visible.map(exportNote));
  try { await navigator.clipboard.writeText(md); toast('Markdown copied — paste it into Notion, Obsidian, Docs…'); }
  catch { download(new Blob([md], { type: 'text/markdown' }), `${baseName()} – notes.md`); }
}

// =================================================================== menus & settings
function openPop(anchor, html, onClick) {
  const pop = $('#popover');
  pop.innerHTML = html; pop.hidden = false;
  const r = anchor.getBoundingClientRect();
  const w = Math.min(340, window.innerWidth - 16);
  pop.style.width = w + 'px';
  pop.style.left = Math.max(8, Math.min(window.innerWidth - w - 8, r.right - w)) + 'px';
  pop.style.top = r.bottom + 6 + 'px';
  pop.onclick = onClick;
  pop.onchange = onClick;
  setTimeout(() => document.addEventListener('pointerdown', closePopOutside, { once: false }), 0);
}
function closePop() { $('#popover').hidden = true; document.removeEventListener('pointerdown', closePopOutside); }
function closePopOutside(e) { if (!e.target.closest('#popover')) closePop(); }

function exportMenu(btn) {
  if (!S.pdf) return toast('Open a PDF first.');
  const it = (k, ic, t, d) => `<button class="mi" data-ex="${k}">${icon(ic, 18)}<span><b>${t}</b><small>${d}</small></span></button>`;
  openPop(btn, `<div class="pop-title">Export ${S.visible.length} note${S.visible.length === 1 ? '' : 's'} <small>(current filters)</small></div>
    ${it('summary', 'print', 'Summary to print or save as PDF', 'Like Acrobat’s “Summarize comments”: each page with numbered notes')}
    ${it('zip', 'download', 'Notes + images (.zip)', 'Markdown, CSV and a picture of every note — great for Obsidian/Notion')}
    ${it('md', 'copy', 'Copy as Markdown', 'Text only, organized by section')}
    ${it('csv', 'grid', 'Spreadsheet (.csv)', 'One row per note')}`, (ev) => {
    const b = ev.target.closest('[data-ex]'); if (!b) return;
    closePop();
    ({ summary: exportSummary, zip: exportZip, md: copyMarkdown, csv: exportCsv })[b.dataset.ex]();
  });
}

function settingsMenu(btn) {
  if (!S.pdf) return toast('Open a PDF first.');
  const st = S.user.settings;
  const srcName = { annot: 'saved annotations', vector: 'ink drawn into the page', color: 'colored ink', diff: 'comparison with the original' }[S.source] || '…';
  const live = S.notes.filter((n) => !n.entry?.hidden).length;
  const inkNotes = S.notes.filter((n) => (n.kind === 'ink' || n.kind === 'mark') && !n.hw && !n.entry?.hidden);
  openPop(btn, `<div class="pop-title">Finding notes</div>
    <p class="pop-status">${S.scanning ? 'Scanning…' : `Found <b>${live}</b> notes using <b>${srcName}</b>.`}
    ${S.hiddenFound ? `<br>${icon('pen', 12)} GoodNotes handwriting recognition found — your handwriting is searchable.` : ''}
    ${S.source === 'vector' && !S.layeredPages ? '<br><span class="warn">This PDF doesn’t have the usual GoodNotes layers, so results are a best guess.</span>' : ''}</p>
    ${Object.entries(MODES).map(([k, [t, d]]) => `<label class="opt"><input type="radio" name="mode" value="${k}" ${st.mode === k ? 'checked' : ''}><span><b>${t}</b><small>${d}</small></span></label>`).join('')}
    <div class="orig ${st.mode === 'diff' ? '' : 'dim'}"><button class="btn sm" data-orig>${icon('files', 14)}Choose original PDF…</button><small id="origName">${st.origName ? esc(st.origName) : 'none chosen'}</small></div>
    <div class="pop-title">Group strokes into notes</div>
    <div class="seg">${Object.keys(GAPS).map((g) => `<button data-gap="${g}" class="${st.gap === g ? 'on' : ''}">${g[0].toUpperCase() + g.slice(1)}</button>`).join('')}</div>
    <small class="muted">Tight = word by word. Loose = whole paragraphs.</small>
    <div class="pop-title">Handwriting → text</div>
    <button class="btn sm" data-readall ${inkNotes.length ? '' : 'disabled'}>${icon('sparkle', 14)}Read all handwriting (${inkNotes.length})</button>
    <small class="muted">Runs a handwriting model in your browser (63 MB download the first time). For best results, export from GoodNotes as <b>Flattened</b> with <b>Handwriting recognition</b> on — Inkmark reads that automatically.</small>`,
  async (ev) => {
    const m = ev.target.closest('input[name="mode"]');
    if (m && ev.type === 'change') {
      st.mode = m.value; saveUser();
      if (m.value === 'diff' && !(await db.get('files', 'orig:' + S.doc.id))) { $('#origInput').click(); return; }
      closePop(); rescan(); return;
    }
    const g = ev.target.closest('[data-gap]');
    if (g) { st.gap = g.dataset.gap; saveUser(); $$('#popover [data-gap]').forEach((b) => b.classList.toggle('on', b === g)); recluster(); return; }
    if (ev.target.closest('[data-orig]')) { $('#origInput').click(); return; }
    if (ev.target.closest('[data-readall]')) { closePop(); readHandwriting(inkNotes); }
  });
}

async function rescan() {
  const tok = S.token;
  S.original?.destroy(); S.original = null;
  await scan(tok);
}

function helpDialog() {
  const k = (keys, d) => `<tr><td>${keys.map((x) => `<kbd>${x}</kbd>`).join(' ')}</td><td>${d}</td></tr>`;
  $('#dialog').innerHTML = `<div class="dlg"><button class="ib dlg-x" data-close>${icon('x')}</button>
    <h2>Getting the most out of Inkmark</h2>
    <h3>Exporting from GoodNotes</h3>
    <ol><li>Open the notebook → <b>Share</b> (or ••• ) → <b>Export</b> → <b>PDF</b>.</li>
      <li>Pick <b>Editable</b> to get every pen stroke, highlight and text box exactly (this is what shows up as comments in Acrobat), <i>or</i> pick <b>Flattened</b> and turn on <b>Handwriting recognition</b> so you can search what you wrote.</li>
      <li>Save it to Files/iCloud, then open it here (or drop it on this page). Your PDF never leaves your device.</li></ol>
    <h3>Keyboard shortcuts</h3>
    <table class="keys">${k(['N'], 'Next note')}${k(['P'], 'Previous note')}${k(['J', 'K'], 'Next / previous page')}${k(['S'], 'Star selected note')}${k(['X'], 'Mark selected note reviewed')}
      ${k(['E'], 'Write a note on it')}${k(['T'], 'Tag it')}${k(['R'], 'Review mode (flashcards)')}${k(['M'], 'Mark an area yourself')}${k(['B'], 'Show / hide boxes')}${k(['I'], 'Hide my ink (editable exports)')}
      ${k(['D'], 'Dark pages')}${k(['+', '−', '0'], 'Zoom in / out / fit')}${k(['/'], 'Filter notes')}${k(['⌘F'], 'Search everything')}${k(['[', ']'], 'Toggle side panels')}${k(['Esc'], 'Close / cancel')}</table>
    <h3>Tips</h3>
    <ul><li><b>Outline</b> combines your GoodNotes bookmarks, headings found in the document and sections you add — with every note filed under its section.</li>
      <li><b>Review</b> walks through your notes one at a time, zoomed in, so you can explain, tag and check them off.</li>
      <li>Missed something? Press <b>M</b> and drag a box around it. Not a note? Hide it with ${icon('eyeOff', 13)}.</li>
      <li>Tags and stars work across all your PDFs — see them in <b>Library</b>.</li></ul></div>`;
  $('#dialog').hidden = false;
}

// =================================================================== view toggles
function applyView() {
  document.body.classList.toggle('no-boxes', !S.view.boxes);
  document.body.classList.toggle('dark-pages', S.view.dark);
  document.body.classList.toggle('marking', S.view.mark);
  $('#tBoxes').classList.toggle('on', S.view.boxes);
  $('#tDark').classList.toggle('on', S.view.dark);
  $('#tMark').classList.toggle('on', S.view.mark);
  $('#tInk').classList.toggle('on', S.view.hideInk);
  $('#tInk').hidden = S.source !== 'annot';
  localStorage.setItem('inkmark:view', JSON.stringify({ boxes: S.view.boxes, dark: S.view.dark }));
}
function toggle(k) {
  S.view[k] = !S.view[k];
  applyView();
  if (k === 'hideInk') { rerenderAll(); toast(S.view.hideInk ? 'Showing the page without your ink' : 'Showing your ink'); }
  if (k === 'mark') toast(S.view.mark ? 'Drag a box around anything to save it as a note. Esc to stop.' : 'Mark area off');
}

const isNarrow = () => window.innerWidth < 900;
function toggleSide(side) {
  const b = document.body;
  if (isNarrow()) {
    const other = side === 'left' ? 'show-right' : 'show-left';
    b.classList.remove(other);
    b.classList.toggle('show-' + side);
  } else {
    b.classList.toggle('no-' + side);
    localStorage.setItem(side === 'left' ? 'inkmark:noLeft' : 'inkmark:noRight', b.classList.contains('no-' + side) ? '1' : '0');
  }
}

function setTab(name) {
  if (document.body.classList.contains('no-left') && !isNarrow()) toggleSide('left');
  if (isNarrow()) document.body.classList.add('show-left');
  $$('#left .tabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
  $$('#left .tab').forEach((t) => { t.hidden = t.id !== 'tab-' + name; });
  if (name === 'search') setTimeout(() => $('#searchInput').focus(), 30);
}

function showWelcome(on) {
  $('#welcome').hidden = !on;
  document.body.classList.toggle('no-doc', on);
  if (on) { $('#docName').textContent = ''; document.title = 'Inkmark – see every note in your GoodNotes PDFs'; renderNotes(); renderOutline(); }
}

// =================================================================== status
function setProgress(f, text) {
  const bar = $('#progress');
  if (f == null) { bar.classList.remove('on'); $('#status').hidden = true; return; }
  bar.classList.add('on');
  bar.firstElementChild.style.width = Math.round(f * 100) + '%';
  $('#status').hidden = !text; $('#status').textContent = text || '';
}
let toastT = 0;
function toast(msg, ms = 2800) {
  const t = $('#toast');
  t.textContent = msg; t.classList.add('on');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), ms);
}

// =================================================================== events
function bindUI() {
  // static icons
  for (const el of $$('[data-icon]')) el.insertAdjacentHTML('afterbegin', icon(el.dataset.icon, +(el.dataset.size || 18)));

  $('#tLeft').onclick = () => toggleSide('left');
  $('#tRight').onclick = () => toggleSide('right');
  $('#zIn').onclick = () => setZoom(S.zoom * 1.2);
  $('#zOut').onclick = () => setZoom(S.zoom / 1.2);
  $('#zFit').onclick = () => { computeFit(); setZoom(S.zoom, true); };
  $('#tBoxes').onclick = () => toggle('boxes');
  $('#tDark').onclick = () => toggle('dark');
  $('#tMark').onclick = () => toggle('mark');
  $('#tInk').onclick = () => toggle('hideInk');
  $('#tReview').onclick = () => openReview();
  $('#tExport').onclick = (e) => exportMenu(e.currentTarget);
  $('#tSettings').onclick = (e) => settingsMenu(e.currentTarget);
  $('#tHelp').onclick = helpDialog;
  $('#pPrev').onclick = () => goToPage(S.current - 1);
  $('#pNext').onclick = () => goToPage(S.current + 1);
  $('#pageInput').onchange = (e) => goToPage(+e.target.value);
  $('#pageInput').onkeydown = (e) => e.stopPropagation();

  $('#fileInput').onchange = (e) => { importFiles([...e.target.files]); e.target.value = ''; };
  $('#origInput').onchange = async (e) => {
    const f = e.target.files[0]; e.target.value = '';
    if (!f || !S.doc) return;
    await db.put('files', { id: 'orig:' + S.doc.id, data: await f.arrayBuffer() });
    S.user.settings.origName = f.name; S.user.settings.mode = 'diff'; saveUser();
    closePop(); rescan();
  };
  $('#restoreInput').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) restore(f); };

  document.addEventListener('click', (e) => {
    if (e.target.closest('[data-open-file]')) $('#fileInput').click();
    const s = e.target.closest('[data-sample]'); if (s) loadSample(+s.dataset.sample);
    if (e.target.closest('[data-open="settings"]')) settingsMenu($('#tSettings'));
    if (e.target.closest('[data-clear]')) { Object.assign(S.filter, { q: '', kinds: new Set(), colors: new Set(), show: 'all' }); $('#noteFilter').value = ''; $('#showSel').value = 'all'; refreshAll(); }
    if (e.target.closest('[data-close]')) $('#dialog').hidden = true;
    if (e.target.id === 'dialog') $('#dialog').hidden = true;
  });

  // tabs
  $('#left .tabs').onclick = (e) => { const b = e.target.closest('[data-tab]'); if (b) setTab(b.dataset.tab); };
  $('#tab-outline').onclick = outlineClick;
  $('#tab-pages').onclick = (e) => {
    if (e.target.id === 'onlyNoted') { $('#tab-pages').dataset.only = e.target.checked ? '1' : ''; renderPagesTab(); return; }
    const t = e.target.closest('.thumb'); if (t) { goToPage(+t.dataset.page); if (isNarrow()) document.body.classList.remove('show-left'); }
  };
  $('#searchInput').oninput = (e) => { clearTimeout(searchTimer); searchTimer = setTimeout(() => runSearch(e.target.value), 220); };
  $('#searchInput').onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Escape') e.target.blur(); };
  $('#searchScope').onclick = (e) => {
    const b = e.target.closest('[data-scope]'); if (!b) return;
    S.searchScope = b.dataset.scope;
    $$('#searchScope button').forEach((x) => x.classList.toggle('on', x === b));
    runSearch($('#searchInput').value);
  };
  $('#searchResults').onclick = (e) => {
    const r = e.target.closest('.res'); if (!r) return;
    if (r.dataset.hit) return focusHit(+r.dataset.hit);
    if (r.dataset.key) { const n = noteByKey(r.dataset.key); if (n) selectNote(n); return; }
    if (r.dataset.doc) openFromLibrary(r.dataset.doc, +r.dataset.page, r.dataset.entry, $('#searchInput').value);
  };
  $('#tab-library').onclick = (e) => {
    const rm = e.target.closest('[data-rm]'); if (rm) { e.stopPropagation(); removeDoc(rm.dataset.rm); return; }
    const c = e.target.closest('[data-coll]'); if (c) { const el = $('#tab-library'); el.dataset.coll = el.dataset.coll === c.dataset.coll ? '' : c.dataset.coll; renderLibrary(); return; }
    if (e.target.closest('[data-backup]')) return backup();
    if (e.target.closest('[data-restore]')) return $('#restoreInput').click();
    const r = e.target.closest('.res'); if (r) return openFromLibrary(r.dataset.doc, +r.dataset.page, r.dataset.entry);
    const d = e.target.closest('.doc'); if (d && d.dataset.doc !== S.doc?.id) { openDoc(d.dataset.doc); if (isNarrow()) document.body.classList.remove('show-left'); }
  };

  // notes panel
  $('#noteFilter').oninput = (e) => { S.filter.q = e.target.value; renderNotes(); renderAllOverlays(); renderNoteMap(); };
  $('#noteFilter').onkeydown = (e) => { e.stopPropagation(); if (e.key === 'Escape') { e.target.value = ''; S.filter.q = ''; refreshAll(); e.target.blur(); } };
  $('#sortSel').onchange = (e) => { S.filter.sort = e.target.value; renderNotes(); };
  $('#showSel').onchange = (e) => { S.filter.show = e.target.value; refreshAll(); };
  $('#right').addEventListener('click', (e) => {
    const k = e.target.closest('[data-kind]'); if (k) { const s = S.filter.kinds; s.has(k.dataset.kind) ? s.delete(k.dataset.kind) : s.add(k.dataset.kind); refreshAll(); return; }
    const c = e.target.closest('[data-color]'); if (c) { const s = S.filter.colors; s.has(c.dataset.color) ? s.delete(c.dataset.color) : s.add(c.dataset.color); refreshAll(); return; }
  });
  $('#noteList').addEventListener('click', (e) => {
    const card = e.target.closest('.card');
    const grp = e.target.closest('.grp[data-page]'); if (grp) { goToPage(+grp.dataset.page); return; }
    if (!card) return;
    const n = noteByKey(card.dataset.key); if (!n) return;
    const un = e.target.closest('[data-untag]');
    if (un) { update(n, { tags: (n.entry?.tags || []).filter((t) => t !== un.dataset.untag) }); return; }
    const a = e.target.closest('[data-act]');
    if (a) { e.stopPropagation(); if (S.selected !== n.key) selectNote(n, false, true); cardAction(n, a.dataset.act, a); return; }
    if (e.target.closest('.editor')) return;
    selectNote(n, true, true);
  });
  $('#review').addEventListener('click', (e) => {
    if (e.target.closest('#rvClose')) return closeReview();
    if (e.target.closest('#rvPrev')) return reviewStep(-1);
    if (e.target.closest('#rvNext')) return reviewStep(1);
    if (e.target.closest('#rvDone')) return reviewStep(1, true);
    if (e.target.closest('#rvContext')) { S.review.context = !S.review.context; return renderReview(); }
    if (e.target.closest('#rvShuffle')) { const sh = !S.review.shuffle; closeReview(); return openReview(sh); }
    const b = e.target.closest('[data-rv]'); if (!b) return;
    const n = S.review.list[S.review.i];
    if (b.dataset.rv === 'star') { saveReviewFields(); update(n, { star: !n.entry?.star }); }
    if (b.dataset.rv === 'read') readHandwriting([n]).then(renderReviewSide);
    if (b.dataset.rv === 'goto') { saveReviewFields(); closeReview(); }
  });
  $('#review').addEventListener('focusout', (e) => { if (e.target.id === 'rvCaption' || e.target.id === 'rvTags') saveReviewFields(); });
  $('#summary').addEventListener('click', (e) => {
    const b = e.target.closest('[data-sum]'); if (!b) return;
    if (b.dataset.sum === 'print') window.print();
    if (b.dataset.sum === 'html') download(new Blob([$('#summary')._html], { type: 'text/html' }), `${baseName()} – notes summary.html`);
    if (b.dataset.sum === 'close') { $('#summary').hidden = true; $('#summary').innerHTML = ''; document.body.classList.remove('summarizing'); }
  });

  // viewer
  const v = viewer();
  v.addEventListener('scroll', onScroll, { passive: true });
  v.addEventListener('click', (e) => {
    if (S.view.mark) return;
    const b = e.target.closest('.box'); if (b) { const n = noteByKey(b.dataset.key); if (n) { selectNote(n, false); if (isNarrow() && !document.body.classList.contains('show-right')) toast(clip(label(n), 90)); } }
  });
  v.addEventListener('dblclick', (e) => {
    const b = e.target.closest('.box'); if (!b) return;
    const n = noteByKey(b.dataset.key); if (n) { selectNote(n, false); openReview(); }
  });
  v.addEventListener('pointerdown', onPointerDown);
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
  v.addEventListener('wheel', (e) => {
    if (!(e.ctrlKey || e.metaKey) || !S.pdf) return;
    e.preventDefault(); setZoom(S.zoom * (e.deltaY < 0 ? 1.08 : 1 / 1.08));
  }, { passive: false });
  $('#noteMap').addEventListener('click', (e) => {
    const t = e.target.closest('.tick');
    if (t) { const n = noteByKey(t.dataset.key); if (n) selectNote(n); return; }
    const r = e.currentTarget.getBoundingClientRect(), vv = viewer();
    vv.scrollTo({ top: ((e.clientY - r.top) / r.height) * vv.scrollHeight - vv.clientHeight / 2, behavior: 'smooth' });
  });

  let rz = 0;
  new ResizeObserver(() => {
    clearTimeout(rz);
    rz = setTimeout(() => {
      if (!S.pdf) return;
      if (S.fit) { const z = S.zoom; computeFit(); if (Math.abs(z - S.zoom) > 0.004) setZoom(S.zoom, true); }
      renderNoteMap();
    }, 120);
  }).observe(viewer());

  // drag & drop
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { dragDepth++; document.body.classList.add('dropping'); } });
  window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dropping'); } });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => { e.preventDefault(); dragDepth = 0; document.body.classList.remove('dropping'); const f = [...(e.dataTransfer?.files || [])]; if (f.length) importFiles(f); });

  document.addEventListener('keydown', onKey);
}

async function openFromLibrary(docId, page, entryId, query) {
  if (isNarrow()) document.body.classList.remove('show-left');
  if (S.doc?.id === docId) {
    const n = entryId && S.notes.find((x) => x.entry?.id === entryId);
    if (n) selectNote(n); else if (query) runSearch(query, page); else goToPage(page);
    return;
  }
  const scope = S.searchScope;
  await openDoc(docId, { page, entryId, query: entryId ? '' : query });
  if (query && !entryId) { S.searchScope = 'doc'; $$('#searchScope button').forEach((x) => x.classList.toggle('on', x.dataset.scope === 'doc')); }
  void scope;
}

function onKey(e) {
  const tag = e.target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target.isContentEditable) return;
  if ((e.metaKey || e.ctrlKey) && e.key === 'f' && S.pdf) { e.preventDefault(); setTab('search'); return; }
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (S.review) {
    if (e.key === 'Escape') closeReview();
    else if (e.key === 'ArrowRight' || e.key === 'n') reviewStep(1);
    else if (e.key === 'ArrowLeft' || e.key === 'p') reviewStep(-1);
    else if (e.key === 'Enter' || e.key === 'x') reviewStep(1, true);
    else if (e.key === 'c') { S.review.context = !S.review.context; renderReview(); }
    else if (e.key === 's') { const n = S.review.list[S.review.i]; update(n, { star: !n.entry?.star }); }
    else return;
    e.preventDefault(); return;
  }
  if (e.key === 'Escape') {
    if (!$('#dialog').hidden) $('#dialog').hidden = true;
    else if (!$('#popover').hidden) closePop();
    else if (!$('#summary').hidden) $('#summary [data-sum="close"]').click();
    else if (S.view.mark) toggle('mark');
    else if (S.hits.length) { S.hits = []; renderAllOverlays(); }
    else document.body.classList.remove('show-left', 'show-right');
    return;
  }
  if (e.key === '?') { helpDialog(); return; }
  if (!S.pdf) return;
  const sel = S.selected && noteByKey(S.selected);
  const map = {
    n: () => stepNote(1), p: () => stepNote(-1), j: () => goToPage(S.current + 1), k: () => goToPage(S.current - 1),
    ArrowDown: null, '+': () => setZoom(S.zoom * 1.2), '=': () => setZoom(S.zoom * 1.2), '-': () => setZoom(S.zoom / 1.2),
    0: () => { computeFit(); setZoom(S.zoom, true); }, b: () => toggle('boxes'), d: () => toggle('dark'), m: () => toggle('mark'),
    i: () => S.source === 'annot' && toggle('hideInk'), r: () => openReview(), '/': () => $('#noteFilter').focus(),
    '[': () => toggleSide('left'), ']': () => toggleSide('right'),
    s: () => sel && cardAction(sel, 'star'), x: () => sel && cardAction(sel, 'reviewed'),
    e: () => sel && (selectNote(sel, false), editCaption(sel)), t: () => sel && (selectNote(sel, false), editTags(sel)),
  };
  const f = map[e.key];
  if (f) { e.preventDefault(); f(); }
}

window.addEventListener('beforeunload', () => { if (S.user) db.put('user', S.user); });
void sleep;
init();

