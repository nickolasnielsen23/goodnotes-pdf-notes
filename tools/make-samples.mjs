// Builds the demo PDFs in /samples. They imitate the two ways GoodNotes exports a notebook:
//
//   sample-editable.pdf   "Editable" export: every handwritten word, pen stroke and
//                         highlight is a PDF annotation (what Acrobat lists as comments),
//                         plus a typed text box and a sticky note.
//   sample-flattened.pdf  "Flattened" export with handwriting recognition: the original
//                         page is drawn as a Form XObject, the ink is painted on top,
//                         and GoodNotes' recognized text sits under the ink as hidden text.
//   sample-original.pdf   The same lecture with no notes, for "Compare with original".
//
// The handwriting is drawn with a handwriting font so the samples look (and OCR) like
// real notes. Run:  cd tools && npm install && node make-samples.mjs

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import opentype from 'opentype.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, '..', 'samples');
const FONT = '/System/Library/Fonts/Supplemental/Bradley Hand Bold.ttf';
const hand = opentype.loadSync(FONT);

const W = 612, H = 792;
const n = (v) => String(Math.round(v * 100) / 100);
const esc = (s) => s.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');

// ---------------------------------------------------------------- Helvetica metrics
const HV = {}; // AFM widths (1/1000 em) for Helvetica
' !"#$%&\'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~'
  .split('').forEach((c, i) => {
    HV[c] = [278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,556,556,556,556,556,556,556,556,556,556,278,278,584,584,584,556,1015,667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,278,278,278,469,556,333,556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,334,260,334,584][i];
  });
const textW = (s, size, font = 'F1') =>
  [...s].reduce((a, c) => a + (HV[c] ?? 556), 0) * size / 1000 * (font === 'F2' ? 1.06 : 1);

// ---------------------------------------------------------------- tiny PDF writer
class PDF {
  constructor() { this.objs = []; }
  reserve() { this.objs.push(null); return this.objs.length; }
  set(num, s) { this.objs[num - 1] = Buffer.isBuffer(s) ? s : Buffer.from(s, 'latin1'); return num; }
  add(s) { return this.set(this.reserve(), s); }
  stream(dict, data, num) {
    const comp = zlib.deflateSync(Buffer.from(data, 'latin1'));
    const buf = Buffer.concat([
      Buffer.from(`<< ${dict} /Length ${comp.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
      comp, Buffer.from('\nendstream', 'latin1')]);
    return num ? this.set(num, buf) : this.add(buf);
  }
  save(file, root, info) {
    const head = Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1');
    const parts = [head]; let len = head.length; const offs = [];
    this.objs.forEach((o, i) => {
      offs.push(len);
      const b = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), o, Buffer.from('\nendobj\n')]);
      parts.push(b); len += b.length;
    });
    let x = `xref\n0 ${this.objs.length + 1}\n0000000000 65535 f \n`;
    x += offs.map((o) => String(o).padStart(10, '0') + ' 00000 n \n').join('');
    x += `trailer\n<< /Size ${this.objs.length + 1} /Root ${root} 0 R /Info ${info} 0 R >>\nstartxref\n${len}\n%%EOF\n`;
    parts.push(Buffer.from(x, 'latin1'));
    fs.writeFileSync(file, Buffer.concat(parts));
  }
}

// ---------------------------------------------------------------- geometry helpers
// A "path" is a list of commands: ['m',[x,y]] ['l',[x,y]] ['c',[x,y],[x,y],[x,y]] ['h']
function handText(text, x, y, size, tilt = 0) {
  const p = hand.getPath(text, 0, 0, size);
  const cs = Math.cos(tilt), sn = Math.sin(tilt);
  const T = (px, py) => [x + px * cs + py * sn, y + px * sn - py * cs]; // flip y, rotate
  const cmds = []; let cur = [x, y];
  for (const c of p.commands) {
    if (c.type === 'M') cmds.push(['m', cur = T(c.x, c.y)]);
    else if (c.type === 'L') cmds.push(['l', cur = T(c.x, c.y)]);
    else if (c.type === 'C') cmds.push(['c', T(c.x1, c.y1), T(c.x2, c.y2), cur = T(c.x, c.y)]);
    else if (c.type === 'Q') {
      const q = T(c.x1, c.y1), e = T(c.x, c.y);
      cmds.push(['c', [cur[0] + 2 / 3 * (q[0] - cur[0]), cur[1] + 2 / 3 * (q[1] - cur[1])],
        [e[0] + 2 / 3 * (q[0] - e[0]), e[1] + 2 / 3 * (q[1] - e[1])], e]);
      cur = e;
    } else if (c.type === 'Z') cmds.push(['h']);
  }
  return { cmds, width: hand.getAdvanceWidth(text, size) };
}

function smooth(pts) { // Catmull-Rom through the points, as cubic Beziers
  const cmds = [['m', pts[0]]];
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[Math.max(i - 1, 0)], p1 = pts[i], p2 = pts[i + 1], p3 = pts[Math.min(i + 2, pts.length - 1)];
    cmds.push(['c', [p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6],
      [p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6], p2]);
  }
  return cmds;
}

const ops = (cmds) => cmds.map((c) => c[0] === 'h' ? 'h'
  : c.slice(1).map((p) => `${n(p[0])} ${n(p[1])}`).join(' ') + ' ' + c[0]).join(' ');

function bbox(cmds, pad = 0) {
  let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
  for (const c of cmds) for (const p of c.slice(1)) {
    x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]);
  }
  return [x0 - pad, y0 - pad, x1 + pad, y1 + pad];
}

function contours(cmds) { // sample the outline into polylines (for /InkList)
  const out = []; let cur = null, pts = null;
  for (const c of cmds) {
    if (c[0] === 'm') { if (pts && pts.length > 1) out.push(pts); pts = [c[1]]; cur = c[1]; }
    else if (c[0] === 'l') { pts.push(c[1]); cur = c[1]; }
    else if (c[0] === 'c') {
      for (let t = 0.25; t <= 1.001; t += 0.25) {
        const u = 1 - t, [a, b, d] = [c[1], c[2], c[3]];
        pts.push([u * u * u * cur[0] + 3 * u * u * t * a[0] + 3 * u * t * t * b[0] + t * t * t * d[0],
          u * u * u * cur[1] + 3 * u * u * t * a[1] + 3 * u * t * t * b[1] + t * t * t * d[1]]);
      }
      cur = c[3];
    }
  }
  if (pts && pts.length > 1) out.push(pts);
  return out;
}

// ---------------------------------------------------------------- note marks
const BLUE = [0.12, 0.27, 0.68], RED = [0.84, 0.13, 0.15], GREEN = [0.09, 0.52, 0.27],
  INK = [0.12, 0.12, 0.14], YELLOW = [1, 0.86, 0.1], PINK = [1, 0.45, 0.7];

const marks = { // per page; each item is one GoodNotes "object"
  1: [], 2: [], 3: [], 4: [],
};
const writeNote = (pg, text, x, y, size, color, tilt = 0) => {
  const h = handText(text, x, y, size, tilt);
  marks[pg].push({ type: 'hand', text, cmds: h.cmds, color, x, y, size, width: h.width, tilt });
  return h.width;
};
const stroke = (pg, pts, color, width = 1.6, alpha = 1) =>
  marks[pg].push({ type: 'stroke', pts, color, width, alpha });

function ellipse(cx, cy, rx, ry) {
  const pts = [];
  for (let t = 0.3; t <= Math.PI * 2 + 0.75; t += 0.22) {
    const w = 1 + 0.035 * Math.sin(3 * t);
    pts.push([cx + rx * w * Math.cos(t), cy + ry * w * Math.sin(t) + (t - 3) * 0.35]);
  }
  return pts;
}
function arrow(pg, x0, y0, x1, y1, color) {
  const mx = (x0 + x1) / 2 + (y1 - y0) * 0.12, my = (y0 + y1) / 2 - (x1 - x0) * 0.12;
  stroke(pg, [[x0, y0], [mx, my], [x1, y1]], color);
  const a = Math.atan2(y1 - my, x1 - mx), L = 8;
  stroke(pg, [[x1 - L * Math.cos(a - 0.45), y1 - L * Math.sin(a - 0.45)], [x1, y1], [x1 - L * Math.cos(a + 0.45), y1 - L * Math.sin(a + 0.45)]], color);
}
const wave = (x0, x1, y, amp = 0.8) => {
  const pts = []; for (let x = x0; x <= x1 + 0.1; x += (x1 - x0) / 10) pts.push([x, y + amp * Math.sin(x / 9)]);
  return pts;
};
const highlighter = (pg, x0, x1, yMid, h, color) => stroke(pg, wave(x0, x1, yMid, 0.6), color, h, 0.35);
function star(cx, cy, r) {
  const pts = [];
  for (let i = 0; i <= 5; i++) { const a = Math.PI / 2 + i * 4 * Math.PI / 5; pts.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]); }
  return pts;
}

// ---------------------------------------------------------------- the lecture pages
class Page {
  constructor() { this.ops = []; this.lines = []; }
  text(x, y, s, size = 11, font = 'F1', gray = 0) {
    this.ops.push(`BT /${font} ${size} Tf ${gray} g ${n(x)} ${n(y)} Td (${esc(s)}) Tj ET`);
    this.lines.push({ x, y, s, size, font });
  }
  para(x, y, s, width = 330, size = 11, lead = 15) {
    const words = s.split(' '); let line = '';
    for (const w of words) {
      const t = line ? line + ' ' + w : w;
      if (textW(t, size) > width && line) { this.text(x, y, line, size); y -= lead; line = w; } else line = t;
    }
    if (line) { this.text(x, y, line, size); y -= lead; }
    return y;
  }
  find(word, nth = 0) { // position of a word that appears in the page text
    for (const l of this.lines) {
      let i = -1;
      while ((i = l.s.indexOf(word, i + 1)) >= 0) {
        if (nth-- === 0) return { x: l.x + textW(l.s.slice(0, i), l.size, l.font), y: l.y, w: textW(word, l.size, l.font), size: l.size };
      }
    }
    throw new Error('not found: ' + word);
  }
}

const pages = [new Page(), new Page(), new Page(), new Page()];
{ // page 1
  const p = pages[0];
  p.text(72, 730, 'Lecture 3: Nozzle Flow Basics', 20, 'F2');
  p.text(72, 708, 'Intro to Rocket Propulsion  |  Week 3', 10, 'F1', 0.45);
  p.text(72, 672, '3.1 Why the nozzle matters', 13, 'F2');
  let y = p.para(72, 650, 'A rocket engine turns the chemical energy of its propellants into a hot, high-pressure gas. The nozzle converts that thermal energy into directed kinetic energy. A converging-diverging nozzle accelerates the subsonic flow to Mach 1 at the throat and keeps accelerating it to supersonic speed in the diverging section.');
  y -= 14;
  p.text(72, y, '3.2 Key assumptions', 13, 'F2'); y -= 22;
  for (const b of ['Steady, one-dimensional flow along the nozzle axis',
    'Calorically perfect gas with a constant ratio of specific heats',
    'No heat transfer through the walls and no friction (isentropic)',
    'The flow is choked: the throat sits at Mach 1 at design conditions']) {
    p.text(80, y, '-  ' + b, 11); y -= 17;
  }
  // figure: converging-diverging nozzle
  p.ops.push('0.2 g 0.2 G 1.4 w 1 J',
    '84 330 m 150 330 l 190 330 210 300 240 296 c 290 292 340 318 400 344 c S',
    '84 214 m 150 214 l 190 214 210 244 240 248 c 290 252 340 226 400 200 c S',
    '[4 3] 0 d 0.6 w 76 272 m 410 272 l S [] 0 d');
  p.text(96, 262, 'chamber', 9, 'F1', 0.35);
  p.text(226, 262, 'throat', 9, 'F1', 0.35);
  p.text(360, 262, 'exit', 9, 'F1', 0.35);
  p.text(72, 182, 'Figure 3.1: Converging-diverging (de Laval) nozzle.', 9.5, 'F1', 0.35);

  // notes
  const h = p.find('3.1 Why the nozzle matters');
  stroke(1, wave(h.x - 2, h.x + textW('3.1 Why the nozzle matters', 13, 'F2') + 2, h.y - 4), BLUE, 1.5);
  writeNote(1, 'ask about', 438, 640, 17, BLUE, 0.02);
  writeNote(1, 'choked flow', 438, 618, 17, BLUE, 0.02);
  const m = p.find('Mach 1');
  stroke(1, ellipse(m.x + m.w / 2, m.y + 3.5, m.w / 2 + 7, 10), RED, 1.5);
  arrow(1, m.x + m.w + 8, m.y + 6, 444, 590, RED);
  writeNote(1, 'exam!', 450, 578, 20, RED, -0.04);
  const b3 = p.find('No heat transfer');
  highlighter(1, b3.x - 2, b3.x + textW('No heat transfer through the walls and no friction (isentropic)', 11) + 2, b3.y + 3.5, 12, YELLOW);
  writeNote(1, 'throat = min area', 270, 352, 16, GREEN, 0.03);
  arrow(1, 282, 346, 244, 304, GREEN);
}
{ // page 2
  const p = pages[1];
  p.text(72, 730, '3.3 Isentropic relations', 13, 'F2');
  let y = p.para(72, 708, 'For isentropic flow of a perfect gas the stagnation properties stay constant along the nozzle. Static temperature, pressure and density can be written in terms of the local Mach number M:');
  y -= 10;
  const eqs = ['T0 / T = 1 + ((gamma - 1) / 2) M^2', 'p0 / p = (T0 / T)^(gamma / (gamma - 1))',
    'A / A* = (1/M) [ (2/(gamma+1)) (1 + ((gamma-1)/2) M^2) ]^((gamma+1)/(2(gamma-1)))'];
  for (const e of eqs) { p.text(92, y, e, 10.5); y -= 24; }
  y -= 4;
  y = p.para(72, y, 'The area ratio A/A* has two solutions for every value greater than one: a subsonic one and a supersonic one. Which branch the flow follows depends on the back pressure.');
  y -= 16;
  p.text(72, y, 'Table 3.1: Isentropic flow, gamma = 1.4', 10, 'F2'); y -= 20;
  const cols = [80, 160, 240, 320]; const top = y + 14;
  const rows = [['Mach', 'T / T0', 'p / p0', 'A / A*'], ['0.5', '0.952', '0.843', '1.340'], ['1.0', '0.833', '0.528', '1.000'], ['2.0', '0.556', '0.128', '1.688'], ['3.0', '0.357', '0.0272', '4.235']];
  rows.forEach((r, i) => { r.forEach((c, j) => p.text(cols[j], y, c, 10.5, i ? 'F1' : 'F2')); y -= 20; });
  p.ops.push(`0.5 G 0.6 w 72 ${top} m 400 ${top} l S 72 ${top - 20} m 400 ${top - 20} l S 72 ${y + 14} m 400 ${y + 14} l S`);

  const e1 = p.find('T0 / T = 1');
  highlighter(2, e1.x - 3, e1.x + textW(eqs[0], 10.5) + 3, e1.y + 3.5, 12, PINK);
  writeNote(2, 'derive at home', 430, 640, 17, BLUE, 0.02);
  const e3 = p.find('A / A* = (1/M)');
  writeNote(2, '?', 30, e3.y - 2, 22, RED);
  const v = p.find('0.528');
  stroke(2, ellipse(v.x + v.w / 2, v.y + 3.5, v.w / 2 + 8, 10), RED, 1.5);
  writeNote(2, 'p*/p0 !', 300, v.y - 1, 17, RED);
}
{ // page 3
  const p = pages[2];
  p.text(72, 730, '3.4 Thrust', 13, 'F2');
  let y = p.para(72, 708, 'Thrust has two parts: momentum thrust from the exhaust leaving the nozzle, and pressure thrust from the difference between the exit pressure and the ambient pressure acting on the exit area.');
  y -= 8; p.text(110, y, 'F = mdot * Ve + (pe - pa) * Ae', 12); y -= 28;
  y = p.para(72, y, 'An ideally expanded nozzle has pe = pa, which gives the most thrust for a given chamber condition. Over-expanded nozzles (pe < pa) can see flow separation, while under-expanded nozzles (pe > pa) leave performance on the table.');
  y -= 18;
  p.text(72, y, 'Practice problems', 13, 'F2'); y -= 22;
  for (const q of ['1. A nozzle has a throat area of 4 cm^2 and an exit area of 16 cm^2.', '    Find the exit Mach number.',
    '2. For the nozzle in problem 1, find pe / p0 for the supersonic solution.',
    '3. Explain why the throat of a choked nozzle sits at exactly Mach 1.',
    '4. Estimate the thrust for mdot = 2 kg/s, Ve = 2100 m/s and pe = pa.']) { p.text(72, y, q, 11); y -= 18; }

  const pe = p.find('pe = pa', 0);
  marks[3].push({ type: 'highlightAnnot', x0: pe.x - 1, x1: pe.x + pe.w + 1, y0: pe.y - 3, y1: pe.y + 10, color: YELLOW });
  const sep = p.find('Over-expanded');
  stroke(3, [[426, sep.y + 30], [421, sep.y + 26], [421, sep.y - 18], [426, sep.y - 22]], BLUE, 1.5);
  writeNote(3, 'separation', 434, sep.y + 6, 17, BLUE, 0.02);
  writeNote(3, '= bad', 446, sep.y - 14, 17, BLUE, 0.02);
  const q2 = p.find('2. For the nozzle');
  stroke(3, star(56, q2.y + 4, 8), RED, 1.4);
  writeNote(3, 'do #2 first', 450, q2.y - 2, 17, RED, -0.03);
}
{ // page 4: a native notebook page (lined paper)
  const p = pages[3];
  p.ops.push('0.72 0.82 0.93 RG 0.6 w');
  for (let y = 700; y >= 60; y -= 28) p.ops.push(`36 ${y} m 576 ${y} l S`);
  p.ops.push('0.93 0.55 0.55 RG 0.8 w 86 36 m 86 756 l S');
  writeNote(4, 'Hot fire 3 notes', 100, 708, 28, INK, 0.01);
  stroke(4, wave(98, 300, 700, 1.2), INK, 1.6);
  writeNote(4, 'chamber pressure peaked early', 100, 647, 21, INK, 0.005);
  writeNote(4, 'check igniter timing', 100, 619, 21, INK, 0.01);
  writeNote(4, 'nozzle looked clean after', 100, 591, 21, INK, 0.0);
  writeNote(4, 'why throat erosion?', 100, 535, 21, RED, 0.01);
  // a small sketch: tank -> valve -> chamber
  stroke(4, [[110, 470], [110, 400], [160, 400], [160, 470], [110, 470]], BLUE, 1.6);
  arrow(4, 165, 435, 225, 435, BLUE);
  stroke(4, ellipse(255, 435, 26, 24), BLUE, 1.6);
  writeNote(4, 'LOX', 118, 428, 18, BLUE);
  writeNote(4, 'TCA', 241, 428, 18, BLUE);
}
pages.forEach((p, i) => { marks[i + 1].page = p; });

// ---------------------------------------------------------------- build the three PDFs
function build(kind) {
  const pdf = new PDF();
  const catalog = pdf.reserve(), pagesId = pdf.reserve(), outlinesId = pdf.reserve();
  const f1 = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const f2 = pdf.add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>');
  const fonts = `/Font << /F1 ${f1} 0 R /F2 ${f2} 0 R /Helv ${f1} 0 R >>`;
  const gh = pdf.add('<< /Type /ExtGState /CA 0.35 /ca 0.35 /BM /Multiply >>');
  const pageIds = [];
  const date = 'D:20261118143000Z';

  pages.forEach((pg, i) => {
    const pid = pdf.reserve(); pageIds.push(pid);
    const base = pg.ops.join('\n');
    const list = marks[i + 1];
    const annots = [];
    let content, res;
    if (kind === 'flattened') {
      // the original page becomes a Form XObject, ink is painted on top (like CoreGraphics output)
      const bg = pdf.stream(`/Type /XObject /Subtype /Form /BBox [0 0 ${W} ${H}] /Resources << ${fonts} >>`, base);
      const ink = [], hidden = [];
      for (const m of list) {
        const [r, g, b] = m.color;
        if (m.type === 'hand') {
          ink.push(`q ${r} ${g} ${b} rg ${ops(m.cmds)} f Q`);
          const tz = 100 * m.width / Math.max(1, textW(m.text, m.size * 0.7));
          hidden.push(`BT 3 Tr /F1 ${n(m.size * 0.7)} Tf ${n(tz)} Tz ${n(m.x)} ${n(m.y)} Td (${esc(m.text)}) Tj ET`);
        } else if (m.type === 'stroke') {
          ink.push(`q ${m.alpha < 1 ? '/GH gs ' : ''}${r} ${g} ${b} RG ${m.width} w 1 J 1 j ${ops(smooth(m.pts))} S Q`);
        } else if (m.type === 'highlightAnnot') {
          ink.push(`q /GH gs ${r} ${g} ${b} RG 12 w 1 J ${n(m.x0)} ${n((m.y0 + m.y1) / 2)} m ${n(m.x1)} ${n((m.y0 + m.y1) / 2)} l S Q`);
        }
      }
      content = `q /Bg Do Q\n${ink.join('\n')}\n${hidden.join('\n')}`;
      res = `<< ${fonts} /XObject << /Bg ${bg} 0 R >> /ExtGState << /GH ${gh} 0 R >> >>`;
    } else {
      content = base;
      res = `<< ${fonts} >>`;
    }

    if (kind === 'editable') {
      const ap = (rect, body, extra = '') => pdf.stream(
        `/Type /XObject /Subtype /Form /BBox [${rect.map(n).join(' ')}] /Resources << ${fonts} /ExtGState << /GH ${gh} 0 R >> >>${extra}`, body);
      let k = 0;
      const annot = (dict) => annots.push(pdf.add(`<< /Type /Annot ${dict} /F 4 /P ${pid} 0 R /M (${date}) /NM (gn-${i + 1}-${k++}) >>`));
      for (const m of list) {
        const col = m.color.map(n).join(' ');
        if (m.type === 'hand') {
          const rect = bbox(m.cmds, 1);
          const inks = contours(m.cmds).map((c) => '[' + c.map((p) => `${n(p[0])} ${n(p[1])}`).join(' ') + ']').join(' ');
          annot(`/Subtype /Ink /Rect [${rect.map(n).join(' ')}] /C [${col}] /BS << /W 1 >> /InkList [${inks}] /AP << /N ${ap(rect, `${col} rg ${ops(m.cmds)} f`)} 0 R >>`);
        } else if (m.type === 'stroke') {
          const cmds = smooth(m.pts); const rect = bbox(cmds, m.width / 2 + 1);
          const inkList = '[' + m.pts.map((p) => `${n(p[0])} ${n(p[1])}`).join(' ') + ']';
          annot(`/Subtype /Ink /Rect [${rect.map(n).join(' ')}] /C [${col}] /CA ${m.alpha} /BS << /W ${m.width} >> /InkList [${inkList}] ` +
            `/AP << /N ${ap(rect, `${m.alpha < 1 ? '/GH gs ' : ''}${col} RG ${m.width} w 1 J 1 j ${ops(cmds)} S`)} 0 R >>`);
        } else if (m.type === 'highlightAnnot') {
          const rect = [m.x0, m.y0, m.x1, m.y1];
          annot(`/Subtype /Highlight /Rect [${rect.map(n).join(' ')}] /C [${col}] /QuadPoints [${[m.x0, m.y1, m.x1, m.y1, m.x0, m.y0, m.x1, m.y0].map(n).join(' ')}] ` +
            `/AP << /N ${ap(rect, `/GH gs ${col} rg ${n(m.x0)} ${n(m.y0)} ${n(m.x1 - m.x0)} ${n(m.y1 - m.y0)} re f`)} 0 R >>`);
        }
      }
      if (i === 1) { // a typed GoodNotes text box
        const r = [430, 700, 580, 740], t = 'Review before Friday quiz';
        annot(`/Subtype /FreeText /Rect [${r.join(' ')}] /Contents (${t}) /DA (/Helv 10 Tf 0.12 0.27 0.68 rg) ` +
          `/AP << /N ${ap(r, `0.99 0.97 0.85 rg 430 700 150 40 re f 0.85 0.75 0.4 RG 0.8 w 430.4 700.4 149.2 39.2 re S BT /Helv 10 Tf 0.12 0.27 0.68 rg 438 716 Td (${t}) Tj ET`)} 0 R >>`);
      }
      if (i === 2) { // a sticky note
        const r = [330, 662, 350, 682];
        annot(`/Subtype /Text /Name /Comment /Rect [${r.join(' ')}] /C [1 0.82 0.2] /Contents (Check the sign on the pressure thrust term) ` +
          `/AP << /N ${ap(r, '1 0.82 0.2 rg 0.6 0.45 0 RG 0.8 w 330.5 662.5 19 19 re B 0.6 0.45 0 RG 334 676 m 346 676 l 334 672 m 346 672 l 334 668 m 342 668 l S')} 0 R >>`);
      }
    }

    const cid = pdf.stream('', content);
    pdf.set(pid, `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${W} ${H}] /Resources ${res} /Contents ${cid} 0 R` +
      (annots.length ? ` /Annots [${annots.map((a) => a + ' 0 R').join(' ')}]` : '') + ' >>');
  });
  pdf.set(pagesId, `<< /Type /Pages /Kids [${pageIds.map((p) => p + ' 0 R').join(' ')}] /Count ${pageIds.length} >>`);

  // bookmarks (GoodNotes keeps its outline in editable exports)
  const titles = [['Lecture 3: Nozzle Flow Basics', 0, 750], ['Isentropic relations', 1, 750], ['Thrust and practice problems', 2, 750], ['Hot fire 3 notes', 3, 750]];
  const ids = titles.map(() => pdf.reserve());
  titles.forEach(([t, pi, top], j) => {
    pdf.set(ids[j], `<< /Title (${esc(t)}) /Parent ${outlinesId} 0 R /Dest [${pageIds[pi]} 0 R /XYZ 0 ${top} null]` +
      (j > 0 ? ` /Prev ${ids[j - 1]} 0 R` : '') + (j < ids.length - 1 ? ` /Next ${ids[j + 1]} 0 R` : '') + ' >>');
  });
  pdf.set(outlinesId, `<< /Type /Outlines /First ${ids[0]} 0 R /Last ${ids[ids.length - 1]} 0 R /Count ${ids.length} >>`);
  pdf.set(catalog, `<< /Type /Catalog /Pages ${pagesId} 0 R /Outlines ${outlinesId} 0 R >>`);
  const info = pdf.add(`<< /Title (Nozzle Flow - sample ${kind}) /Producer (Inkmark sample generator) /CreationDate (${date}) >>`);
  pdf.save(path.join(OUT, `sample-${kind}.pdf`), catalog, info);
}

fs.mkdirSync(OUT, { recursive: true });
for (const k of ['editable', 'flattened', 'original']) build(k);
console.log('wrote', fs.readdirSync(OUT).join(', '));
