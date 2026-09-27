// Clearance ribbon: the whole trip straightened out and seen from above.
// Band thickness = sidewalk clear width, to scale (capped at CAP_M); the dashed channel = chair width.
// Length is square-root scaled so a 2 m stretch stays visible next to a 200 m one.
// The elevator sits at the far end, drawn at the SAME width scale: door, cabin, turning circle.
// Pure: API result in → SVG string out, shared by the page and the tests.
import { tone } from './tone.mjs';

export const CAP_M = 2.5;
/** The walk the verdicts are computed on: the LAST_RESORT-avoiding alternative when there is one. */
export const effectiveWalk = (walk) => walk?.alternative ?? walk;
export const stationLabel = (name) => (name.endsWith('站') ? name : `${name}站`);
// Approximate line colours for the ride pill (a visual cue only, not an official palette).
const LINE_COLORS = { R: '#d6282f', BL: '#1f5fbf', G: '#128a5a', O: '#e8931a', BR: '#9a6b3e', Y: '#c9a600' };
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const f = (n) => Math.round(n * 10) / 10;
export const fmtM = (m) => (m < 10 ? String(Math.round(m * 10) / 10) : String(Math.round(m)));
const textW = (s, size) => [...String(s)].reduce((w, ch) => w + (ch.codePointAt(0) > 0x2e80 ? size : size * 0.6), 0);

/**
 * Flatten a /api/route result into ribbon pieces (walk segments, platform legs, rides) plus
 * boundary marks and the elevator "gate" at the end.
 */
export function ribbonModel(r, floor) {
  const pieces = [], marks = [];
  const walk = (w, part) => effectiveWalk(w).segments.forEach((s, i) => pieces.push({ kind: 'walk', part, i, v: s.verdict, clear: s.clearM, m: s.meters, seg: s }));
  marks.push({ at: 0, label: 'A' });
  if (r.mode === 'mrt') {
    const t = r.trip;
    walk(t.access.walk, 'access');
    marks.push({ at: pieces.length, label: `${stationLabel(t.access.station.name)} ${t.access.exit.no}` });
    t.rides.forEach((ride, k) => {
      if (k > 0) marks.push({ at: pieces.length, label: `${stationLabel(ride.from.name)}換車` });
      pieces.push({ kind: 'plat', m: ride.board.chosenM, est: !ride.board.curated });
      pieces.push({ kind: 'ride', line: ride.lineName, lineId: ride.lineId, stops: ride.stops });
      pieces.push({ kind: 'plat', m: ride.alight.chosenM, est: !ride.alight.curated });
    });
    marks.push({ at: pieces.length, label: `${stationLabel(t.egress.station.name)} ${t.egress.exit.no}` });
    walk(t.egress.walk, 'egress');
  } else {
    walk(r.route, 'main');
  }
  marks.push({ at: pieces.length, label: 'B' });
  const e = r.elevator;
  let gate = null;
  if (e?.needCaptcha) gate = { state: 'pending' };
  else if (e?.needsConfirmation) gate = { state: 'confirm' };
  else if (e && !e.error) {
    const ev = e.evidence ?? {};
    gate = ev.cabin
      ? { state: 'cabin', w: ev.cabin.width, d: ev.cabin.depth, door: ev.door, chair: ev.chair, v: e.verdictKey, floor }
      : { state: 'none', v: e.verdictKey, floor };
  }
  return { pieces, marks, gate };
}

/**
 * Render the ribbon. orient 'h' (desktop, 1000 wide) or 'v' (phone, 340 wide, runs downward).
 * selected: { part, i } of the walk segment to outline. id: prefix for pattern ids (two ribbons can share a page).
 */
export function renderRibbon(model, { chairWidthM, orient = 'h', selected = null, id = 'rb' } = {}) {
  const V = orient === 'v';
  const S = V ? 44 : 72;                 // px per metre of WIDTH
  const c = V ? 76 : 152;                // centre line on the thickness axis
  const capH = CAP_M * S;
  const RIDE = V ? 64 : 92;
  const u0 = V ? 34 : 18;
  const { pieces, marks, gate } = model;
  const gateLen = !gate ? 0 : gate.state === 'cabin' ? 24 + (gate.d / 1000) * S + 8 : 64;
  const rides = pieces.filter((p) => p.kind === 'ride').length;
  const units = pieces.reduce((a, p) => a + (p.kind === 'ride' ? 0 : Math.sqrt(Math.max(p.m, 0.4))), 0) || 1;
  const lenBudget = V ? Math.min(720, Math.max(380, units * 8)) : 1000 - 2 * u0 - gateLen - rides * RIDE;
  const ppu = lenBudget / units;
  const W = V ? 340 : 1000;
  const H = V ? u0 + lenBudget + rides * RIDE + gateLen + 40 : 292;

  // (u, t): u runs along the trip, t across it.
  const rect = (u, len, t, th, a) => (V ? `<rect x="${f(t)}" y="${f(u)}" width="${f(th)}" height="${f(len)}" ${a}/>` : `<rect x="${f(u)}" y="${f(t)}" width="${f(len)}" height="${f(th)}" ${a}/>`);
  const line = (ua, ta, ub, tb, a) => (V ? `<line x1="${f(ta)}" y1="${f(ua)}" x2="${f(tb)}" y2="${f(ub)}" ${a}/>` : `<line x1="${f(ua)}" y1="${f(ta)}" x2="${f(ub)}" y2="${f(tb)}" ${a}/>`);
  const text = (u, t, s, a) => (V ? `<text x="${f(t)}" y="${f(u)}" ${a}>${esc(s)}</text>` : `<text x="${f(u)}" y="${f(t)}" ${a}>${esc(s)}</text>`);

  const out = [`<svg class="ribbon ribbon-${orient}" viewBox="0 0 ${W} ${f(H)}" width="${W}" height="${f(H)}" xmlns="http://www.w3.org/2000/svg" role="group" aria-label="淨寬帶：整趟人行道拉直來看，帶子粗細是淨寬，虛線是你的總寬">`,
    `<defs><pattern id="${id}-hatch" width="7" height="7" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="7" height="7" class="rb-hatch-bg"/><line x1="0" y1="0" x2="0" y2="7" class="rb-hatch-ln"/></pattern></defs>`];

  let u = u0;
  const pos = [];
  for (const p of pieces) {
    const len = p.kind === 'ride' ? RIDE : Math.sqrt(Math.max(p.m, 0.4)) * ppu;
    pos.push({ u, len });
    u += len;
  }
  const uEnd = u;

  pieces.forEach((p, k) => {
    const { u: a, len } = pos[k];
    if (p.kind === 'ride') {
      const col = LINE_COLORS[p.lineId] ?? '#6b7280';
      for (const z of [a + 6, a + len - 6]) {
        const pts = [];
        for (let j = 0; j <= 16; j++) pts.push(V ? `${f(c - capH / 2 + j * capH / 16)},${f(z + (j % 2 ? 4 : -4))}` : `${f(z + (j % 2 ? 4 : -4))},${f(c - capH / 2 + j * capH / 16)}`);
        out.push(`<polyline points="${pts.join(' ')}" class="rb-break"/>`);
      }
      if (V) {
        out.push(`<rect x="${c - 34}" y="${f(a + 8)}" width="68" height="${f(len - 16)}" rx="14" fill="${col}"/>`);
        out.push(text(a + len / 2 + 6, c, `${p.stops} 站`, 'text-anchor="middle" class="rb-pill-big"'));
        out.push(text(a + len / 2 + 5, 150, p.line, `class="rb-label" style="fill:${col}"`));
      } else {
        out.push(`<rect x="${f(a + 12)}" y="${c - 40}" width="${len - 24}" height="80" rx="16" fill="${col}"/>`);
        out.push(text(a + len / 2, c - 10, p.line, 'text-anchor="middle" class="rb-pill-small"'));
        out.push(text(a + len / 2, c + 20, `${p.stops} 站`, 'text-anchor="middle" class="rb-pill-big"'));
      }
      return;
    }
    if (p.kind === 'plat') {
      out.push(rect(a, len, c - capH / 2, capH, 'class="rb-plat"'));
      for (const t of [c - capH / 2, c + capH / 2]) out.push(line(a, t, a + len, t, `class="rb-plat-edge${p.est ? ' est' : ''}"`));
      if (!V && len >= 40) out.push(text(a + len / 2, c - capH / 2 + 18, '月台', 'text-anchor="middle" class="rb-muted"'));
      return;
    }
    const t = tone(p.v);
    const nd = p.v === 'NO_DATA' || p.clear == null;
    const th = nd ? capH : Math.max(3, Math.min(p.clear, CAP_M) * S);
    out.push(rect(a, len, c - th / 2, th, nd ? `fill="url(#${id}-hatch)"` : `class="rb-fill t-${t}"`));
    for (const tt of [c - th / 2, c + th / 2]) out.push(line(a, tt, a + len, tt, `class="rb-edge t-${t}${nd ? ' nd' : ''}"`));
    if (!V && len >= 44) {
      if (!nd) out.push(text(a + len / 2, p.clear < CAP_M ? c - th / 2 - 8 : c - th / 2 + 18, `${p.clear.toFixed(2)} m`, `text-anchor="middle" class="rb-num t-${t}"`));
      else if (len >= 56) out.push(text(a + len / 2, c - capH / 2 + 18, '無資料', 'text-anchor="middle" class="rb-muted"'));
    }
    const s = p.seg;
    const name = `${s.roadZh ?? ''}${s.side ? ' ' + s.side : ''}`.trim();
    const tip = `${name || '路段'}，${nd ? '沒有普查資料' : '淨寬 ' + p.clear.toFixed(2) + ' m'}，${fmtM(p.m)} m`;
    const sel = selected && selected.part === p.part && selected.i === p.i;
    if (sel) out.push(rect(a - 1, len + 2, c - capH / 2 - 5, capH + 10, 'class="rb-sel"'));
    out.push(rect(a, len, c - capH / 2 - 4, capH + 8, `class="rb-hit" data-part="${p.part}" data-i="${p.i}" tabindex="0" role="button" aria-pressed="${sel ? 'true' : 'false'}" aria-label="${esc(tip)}"`).replace('/>', `><title>${esc(tip)}</title></rect>`));
  });

  // Chair channel, broken at each ride; the last run continues through the elevator door.
  const spans = [];
  let start = null;
  pieces.forEach((p, k) => {
    if (p.kind === 'ride') { if (start != null) spans.push([start, pos[k].u]); start = null; }
    else if (start == null) start = pos[k].u;
  });
  if (start != null) spans.push([start, uEnd + (gate?.state === 'cabin' ? 30 : 0)]);
  const ch = (chairWidthM * S) / 2;
  for (const [a, b] of spans) for (const t of [c - ch, c + ch]) out.push(line(a, t, b, t, 'class="rb-chair"'));

  // Elevator gate.
  let gateEnd = uEnd;
  if (gate) {
    const g = uEnd + 24;
    if (gate.state === 'cabin') {
      const D = (gate.d / 1000) * S, Wc = (gate.w / 1000) * S, door = (gate.door / 1000) * S;
      const ok = gate.v === 'FITS', cant = gate.v === 'CANT_ENTER';
      out.push(rect(g, D, c - Wc / 2, Wc, 'class="rb-cabin"'));
      out.push(line(g, c - door / 2, g, c + door / 2, 'class="rb-door-gap"'));
      for (const t of [c - door / 2, c + door / 2]) out.push(line(g - 7, t, g + 7, t, `class="rb-jamb${cant ? ' t-ng' : ''}"`));
      out.push(V
        ? `<circle cx="${c}" cy="${f(g + D / 2)}" r="${f(((gate.chair?.turnRadius ?? 800) / 1000) * S)}" class="rb-turn t-${ok ? 'ok' : 'ng'}"/>`
        : `<circle cx="${f(g + D / 2)}" cy="${c}" r="${f(((gate.chair?.turnRadius ?? 800) / 1000) * S)}" class="rb-turn t-${ok ? 'ok' : 'ng'}"/>`);
      if (!cant && gate.chair) {
        const L = (gate.chair.length / 1000) * S, cw = (gate.chair.width / 1000) * S;
        const a = gate.v === 'SQUEEZE' ? g + D - L : g + 4;
        out.push(rect(a, L, c - cw / 2, cw, `rx="5" class="rb-chair-box${gate.v === 'SQUEEZE' ? ' t-road' : ''}"`));
      }
      if (V) {
        out.push(text(g + D / 2 - 4, 150, `電梯門 ${(gate.door / 1000).toFixed(2)} m`, 'class="rb-label"'));
        out.push(text(g + D / 2 + 13, 150, ok ? '轉得了身' : cant ? '門太窄' : gate.v === 'SQUEEZE' ? '要拆腳踏' : '轉不了身', `class="rb-small t-${tone(gate.v)}"`));
      } else {
        out.push(text(g + D / 2, c - Math.max(Wc / 2, 40) - 10, `門 ${(gate.door / 1000).toFixed(2)} m`, 'text-anchor="middle" class="rb-muted"'));
        out.push(text(g + D / 2, c + capH / 2 + 30, ok ? '轉得了身' : cant ? '門太窄' : gate.v === 'SQUEEZE' ? '要拆腳踏' : '轉不了身', `text-anchor="middle" class="rb-small t-${tone(gate.v)}"`));
      }
      gateEnd = g + D;
    } else {
      const sz = 40;
      out.push(rect(g, sz, c - sz / 2, sz, `rx="6" class="rb-gate-${gate.state === 'none' ? 'none' : 'wait'}"`));
      out.push(gate.state === 'none'
        ? line(g + 8, c - 12, g + sz - 8, c + 12, 'class="rb-x"') + line(g + 8, c + 12, g + sz - 8, c - 12, 'class="rb-x"')
        : text(g + sz / 2 + (V ? 6 : 0), c + (V ? 0 : 6), '?', 'text-anchor="middle" class="rb-q"'));
      const lab = gate.state === 'none' ? '沒有電梯' : gate.state === 'pending' ? '電梯待查' : '待確認';
      out.push(V ? text(g + sz / 2 + 5, 150, lab, 'class="rb-label"') : text(g + sz / 2, c + capH / 2 + 30, lab, 'text-anchor="middle" class="rb-small"'));
      gateEnd = g + sz;
    }
  }

  // Boundary marks (A, stations, B, floor). Horizontal: two label rows to dodge overlaps.
  const markList = marks.map((m) => ({ u: m.at < pos.length ? pos[m.at].u : uEnd, label: m.label }));
  if (gate?.state === 'cabin') markList.push({ u: gateEnd, label: `${gate.floor} 樓` });
  if (V) {
    let last = -99;
    for (const m of markList) {
      const y = Math.max(m.u, last + 18);
      out.push(line(m.u, c + capH / 2 + 2, y, 144, 'class="rb-mark-ln"'));
      out.push(`<circle cx="${c + capH / 2 + 2}" cy="${f(m.u)}" r="3.5" class="rb-dot"/>`);
      out.push(text(y + 5, 150, m.label, 'class="rb-mark"'));
      last = y;
    }
  } else {
    const rowEnd = [-99, -99];
    markList.forEach((m, k) => {
      const w = textW(m.label, 13.5);
      const anchor = k === 0 ? 'start' : m.u + w / 2 > W - 4 ? 'end' : 'middle';
      const left = anchor === 'start' ? m.u : anchor === 'end' ? m.u - w : m.u - w / 2;
      const row = left > rowEnd[0] + 8 ? 0 : 1;
      rowEnd[row] = left + w;
      const ty = row === 0 ? 16 : 34;
      out.push(line(m.u, ty + 6, m.u, c - capH / 2 - 3, 'class="rb-mark-ln"'));
      out.push(`<circle cx="${f(m.u)}" cy="${ty + 7}" r="3.5" class="rb-dot"/>`);
      out.push(text(m.u, ty, m.label, `text-anchor="${anchor}" class="rb-mark"`));
    });
    // Bottom brackets: each walk block and each platform leg, when there is room for the words.
    const blocks = [];
    pieces.forEach((p, k) => {
      if (p.kind === 'ride') return;
      const key = p.kind === 'walk' ? p.part : `plat${k}`;
      const b = blocks.at(-1);
      if (b && b.key === key) { b.len += pos[k].len; b.m += p.m; }
      else blocks.push({ key, u: pos[k].u, len: pos[k].len, m: p.m, plat: p.kind === 'plat', est: p.est });
    });
    const yb = c + capH / 2 + 12;
    for (const b of blocks) {
      const lab = b.plat ? `月台 ${fmtM(b.m)} m${b.est ? '（估）' : ''}` : `${model.pieces.some((p) => p.kind === 'ride') ? '步行' : '全程'} ${fmtM(b.m)} m`;
      if (b.len < textW(lab, 13) + 10) continue;
      out.push(`<path d="M${f(b.u + 2)} ${yb} v7 H${f(b.u + b.len - 2)} v-7" class="rb-bracket"/>`);
      out.push(text(b.u + b.len / 2, yb + 24, lab, 'text-anchor="middle" class="rb-muted"'));
    }
  }
  out.push('</svg>');
  return out.join('');
}
