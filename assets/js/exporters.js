// Export helpers: Acrobat-style summary page, Markdown, CSV and a tiny ZIP writer.

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** A note prepared for export: {page, num, kind, color, colorName, hw, ocr, text, under, caption, tags[], star, reviewed, section[], image} */

export function toMarkdown(title, notes, { images = false } = {}) {
  const lines = [`# ${title}`, '', `_Notes exported ${new Date().toLocaleDateString()} · ${notes.length} note${notes.length === 1 ? '' : 's'}_`, ''];
  let path = [];
  for (const n of notes) {
    const sec = n.section || [];
    let i = 0;
    while (i < sec.length && sec[i] === path[i]) i++;
    for (let j = i; j < sec.length; j++) lines.push('', `${'#'.repeat(Math.min(6, j + 2))} ${sec[j]}`, '');
    path = sec;
    const head = [`**p. ${n.page}**`, n.kindLabel, n.colorName].filter(Boolean).join(' · ');
    const flags = [n.star ? '★' : '', n.reviewed ? '✓ reviewed' : '', ...(n.tags || []).map((t) => '#' + t.replace(/\s+/g, '-'))].filter(Boolean).join(' ');
    lines.push(`- ${head}${flags ? ' ' + flags : ''}`);
    if (n.hw || n.ocr) lines.push(`  - Handwriting: ${n.hw || n.ocr}`);
    if (n.text) lines.push(`  - Comment: ${n.text}`);
    if (n.under) lines.push(`  - Marked text: “${n.under}”`);
    if (n.caption) lines.push(`  - My note: ${n.caption}`);
    if (images && n.image) lines.push(`  - ![p${n.page} note ${n.num}](${n.image})`);
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n') + '\n';
}

export function toCsv(docName, notes) {
  const cols = ['document', 'page', 'note', 'type', 'color', 'section', 'handwriting', 'comment', 'marked_text', 'my_note', 'tags', 'starred', 'reviewed', 'x_pct', 'y_pct', 'w_pct', 'h_pct', 'image'];
  const q = (v) => { const s = String(v ?? ''); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const rows = notes.map((n) => [docName, n.page, n.num, n.kindLabel, n.colorName, (n.section || []).join(' > '), n.hw || n.ocr, n.text, n.under, n.caption,
    (n.tags || []).join('; '), n.star ? 'yes' : '', n.reviewed ? 'yes' : '',
    ...n.rect.map((v, i) => (i < 2 ? v * 100 : (v - n.rect[i - 2]) * 100).toFixed(1)), n.image || ''].map(q).join(','));
  return '﻿' + [cols.join(','), ...rows].join('\n');
}

export const SUMMARY_CSS = `
.sum{font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;color:#1d1d1f;max-width:980px;margin:0 auto;padding:28px 24px 60px;background:#fff}
.sum h1{font-size:22px;margin:0 0 2px}.sum .sub{color:#6e6e73;margin:0 0 22px}
.sum .pg{display:grid;grid-template-columns:300px 1fr;gap:22px;padding:18px 0;border-top:1px solid #e5e5ea;break-inside:avoid}
.sum .pg>div:first-child{position:sticky;top:0;align-self:start}
.sum .pg img.pi{width:100%;border:1px solid #d2d2d7;border-radius:4px;display:block}
.sum .pl{font-weight:600;margin:6px 0 0;color:#6e6e73;font-size:12px}
.sum .n{display:grid;grid-template-columns:26px 1fr;gap:10px;margin:0 0 14px;break-inside:avoid}
.sum .b{width:22px;height:22px;border-radius:50%;color:#fff;font-weight:700;font-size:12px;display:flex;align-items:center;justify-content:center}
.sum .h{font-weight:600;font-size:12px;color:#3a3a3c;margin-bottom:4px}
.sum .h .st{color:#d4a000}.sum .h .rv{color:#2f9e44}
.sum .c{max-width:100%;max-height:220px;border:1px solid #e5e5ea;border-radius:4px;display:block;margin:2px 0 6px}
.sum p{margin:2px 0}.sum .q{color:#3a3a3c;font-style:italic}.sum .hw{color:#1c4fb8}.sum .cap{background:#fff8db;padding:3px 6px;border-radius:4px}
.sum .tg{display:inline-block;background:#eef1ff;color:#3b4cca;border-radius:10px;padding:0 7px;margin:2px 4px 0 0;font-size:11px}
.sum .sec{font-size:11px;color:#8e8e93;margin-bottom:2px}
@media (max-width:700px){.sum .pg{grid-template-columns:1fr}.sum .pg>div:first-child{position:static}}
@media print{.sum{padding:0}.sum .pg{grid-template-columns:240px 1fr}}`;

/** pages: [{page, image (data URL with numbered boxes), notes: [...]}] */
export function summaryHtml(title, pages, total) {
  const body = pages.map((p) => `
    <section class="pg">
      <div><img class="pi" src="${p.image}" alt="Page ${p.page}"><p class="pl">Page ${p.page} · ${p.notes.length} note${p.notes.length === 1 ? '' : 's'}</p></div>
      <div>${p.notes.map((n) => `
        <div class="n"><span class="b" style="background:${n.badge}">${n.num}</span><div>
          ${n.section?.length ? `<div class="sec">${esc(n.section.join(' › '))}</div>` : ''}
          <div class="h">${esc(n.kindLabel)} · ${esc(n.colorName)}${n.star ? ' <span class="st">★</span>' : ''}${n.reviewed ? ' <span class="rv">✓</span>' : ''}</div>
          ${n.crop ? `<img class="c" src="${n.crop}" alt="">` : ''}
          ${n.hw || n.ocr ? `<p class="hw">✍ ${esc(n.hw || n.ocr)}</p>` : ''}
          ${n.text ? `<p>${esc(n.text)}</p>` : ''}
          ${n.under ? `<p class="q">“${esc(n.under)}”</p>` : ''}
          ${n.caption ? `<p class="cap">${esc(n.caption)}</p>` : ''}
          ${(n.tags || []).map((t) => `<span class="tg">#${esc(t)}</span>`).join('')}
        </div></div>`).join('')}
      </div>
    </section>`).join('');
  return `<div class="sum"><h1>${esc(title)}</h1><p class="sub">Summary of ${total} note${total === 1 ? '' : 's'} · ${new Date().toLocaleDateString()}</p>${body}</div>`;
}

export function standaloneHtml(title, inner) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} – notes</title><style>body{margin:0;background:#fff}${SUMMARY_CSS}</style></head><body>${inner}</body></html>`;
}

// ------------------------------------------------------------------ ZIP (stored, no compression)
const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(b) { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = CRC[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

/** files: [{name, data: Uint8Array | string}] -> Blob */
export function zip(files) {
  const enc = new TextEncoder(), parts = [], central = [];
  const d = new Date();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name), data = typeof f.data === 'string' ? enc.encode(f.data) : f.data, crc = crc32(data);
    const h = new DataView(new ArrayBuffer(30));
    [[0, 0x04034b50, 4], [4, 20, 2], [6, 0x0800, 2], [8, 0, 2], [10, time, 2], [12, date, 2], [14, crc, 4], [18, data.length, 4], [22, data.length, 4], [26, name.length, 2], [28, 0, 2]]
      .forEach(([o, v, s]) => (s === 4 ? h.setUint32(o, v, true) : h.setUint16(o, v, true)));
    parts.push(new Uint8Array(h.buffer), name, data);
    const c = new DataView(new ArrayBuffer(46));
    [[0, 0x02014b50, 4], [4, 20, 2], [6, 20, 2], [8, 0x0800, 2], [10, 0, 2], [12, time, 2], [14, date, 2], [16, crc, 4], [20, data.length, 4], [24, data.length, 4], [28, name.length, 2], [30, 0, 2], [32, 0, 2], [34, 0, 2], [36, 0, 2], [38, 0, 4], [42, offset, 4]]
      .forEach(([o, v, s]) => (s === 4 ? c.setUint32(o, v, true) : c.setUint16(o, v, true)));
    central.push(new Uint8Array(c.buffer), name);
    offset += 30 + name.length + data.length;
  }
  const size = central.reduce((a, b) => a + b.length, 0);
  const e = new DataView(new ArrayBuffer(22));
  [[0, 0x06054b50, 4], [4, 0, 2], [6, 0, 2], [8, files.length, 2], [10, files.length, 2], [12, size, 4], [16, offset, 4], [20, 0, 2]]
    .forEach(([o, v, s]) => (s === 4 ? e.setUint32(o, v, true) : e.setUint16(o, v, true)));
  return new Blob([...parts, ...central, new Uint8Array(e.buffer)], { type: 'application/zip' });
}

export function download(blob, name) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
