// Detail drawings in the architectural style: a street cross-section of one route segment and
// an elevator floor plan. Both are TO SCALE (one px/m factor per drawing, stated by a scale bar or
// by the dimensions) and pure: numbers in → SVG string out. Colours come from CSS classes (d-*, t-*).
import { tone } from './tone.mjs';

const f = (n) => Math.round(n * 10) / 10;
const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const ROAD = new Set(['ROAD_CAUTION', 'LAST_RESORT']);

function dimH(x1, x2, y, label, cls = 'd-dim', ty = y - 8) {
  const t = 5;
  return `<line x1="${f(x1)}" y1="${y}" x2="${f(x2)}" y2="${y}" class="${cls}"/>`
    + `<line x1="${f(x1 - t)}" y1="${y + t}" x2="${f(x1 + t)}" y2="${y - t}" class="${cls} tick"/>`
    + `<line x1="${f(x2 - t)}" y1="${y + t}" x2="${f(x2 + t)}" y2="${y - t}" class="${cls} tick"/>`
    + `<text x="${f((x1 + x2) / 2)}" y="${f(ty)}" text-anchor="middle" class="${cls}-t">${esc(label)}</text>`;
}
function dimV(x, y1, y2, label, cls = 'd-dim') {
  const t = 5, my = (y1 + y2) / 2;
  return `<line x1="${x}" y1="${f(y1)}" x2="${x}" y2="${f(y2)}" class="${cls}"/>`
    + `<line x1="${x - t}" y1="${f(y1 + t)}" x2="${x + t}" y2="${f(y1 - t)}" class="${cls} tick"/>`
    + `<line x1="${x - t}" y1="${f(y2 + t)}" x2="${x + t}" y2="${f(y2 - t)}" class="${cls} tick"/>`
    + `<text x="${x - 10}" y="${f(my)}" text-anchor="middle" class="${cls}-t" transform="rotate(-90 ${x - 10} ${f(my)})">${esc(label)}</text>`;
}

/** Front view of a wheelchair of outer width w px standing on ground y, centred on cx; s = px per metre. */
function chairFront(cx, y, w, s) {
  const L = cx - w / 2, R = cx + w / 2, wheel = 0.6 * s, tire = Math.max(3, 0.035 * s);
  const seat = y - 0.5 * s, back = y - 0.9 * s, arm = y - 0.7 * s;
  return `<g class="d-chair">`
    + `<rect x="${f(L)}" y="${f(y - wheel)}" width="${f(tire)}" height="${f(wheel)}" rx="${f(tire / 2)}" class="fill"/>`
    + `<rect x="${f(R - tire)}" y="${f(y - wheel)}" width="${f(tire)}" height="${f(wheel)}" rx="${f(tire / 2)}" class="fill"/>`
    + `<rect x="${f(L + w * 0.14)}" y="${f(back)}" width="${f(w * 0.72)}" height="${f(seat - back)}" class="line"/>`
    + `<rect x="${f(L + w * 0.1)}" y="${f(seat)}" width="${f(w * 0.8)}" height="${f(Math.max(3, 0.04 * s))}" class="seat"/>`
    + `<rect x="${f(L + w * 0.08)}" y="${f(arm)}" width="${f(w * 0.16)}" height="${f(Math.max(2, 0.025 * s))}" class="fill"/>`
    + `<rect x="${f(R - w * 0.24)}" y="${f(arm)}" width="${f(w * 0.16)}" height="${f(Math.max(2, 0.025 * s))}" class="fill"/>`
    + `<line x1="${f(L + w * 0.2)}" y1="${f(seat + 0.04 * s)}" x2="${f(L + w * 0.2)}" y2="${f(y - 0.08 * s)}" class="line"/>`
    + `<line x1="${f(R - w * 0.2)}" y1="${f(seat + 0.04 * s)}" x2="${f(R - w * 0.2)}" y2="${f(y - 0.08 * s)}" class="line"/>`
    + `<rect x="${f(L + w * 0.16)}" y="${f(y - 0.08 * s)}" width="${f(w * 0.08)}" height="${f(0.08 * s)}" rx="2" class="fill"/>`
    + `<rect x="${f(R - w * 0.24)}" y="${f(y - 0.08 * s)}" width="${f(w * 0.08)}" height="${f(0.08 * s)}" rx="2" class="fill"/>`
    + `<rect x="${f(cx - w * 0.24)}" y="${f(y - 0.12 * s)}" width="${f(w * 0.48)}" height="${f(Math.max(2, 0.025 * s))}" class="mid"/>`
    + `</g>`;
}

/**
 * Cross-section of one route segment: building face | sidewalk (clear width) | curb | carriageway.
 * The chair stands on the sidewalk, or on the road when the segment is a road run.
 * seg: a route segment (clearM, verdict, roadRisk, obstacleCount…); chairWidthMm: the chair's width.
 */
export function renderSection(seg, chairWidthMm) {
  const W = 640, H = 330, y0 = 262;
  const chairM = chairWidthMm / 1000;
  const nd = seg.clearM == null;
  const clear = nd ? 1.2 : Math.min(seg.clearM, 3.2);
  const onRoad = ROAD.has(seg.verdict);
  const s = Math.min(210, 300 / Math.max(clear, chairM + 0.1));
  const x0 = 58, xs = x0 + clear * s, xc = xs + Math.max(10, 0.12 * s), dy = Math.max(14, 0.15 * s), yr = y0 + dy;
  const t = tone(seg.verdict);
  const o = [`<svg class="drawing section" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${esc(nd ? '剖面：這段沒有人行道普查資料' : `剖面：人行道淨寬 ${seg.clearM} m，你的總寬 ${chairM} m`)}">`,
    `<defs><pattern id="d-earth" width="8" height="8" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="8" height="8" class="d-paper"/><line x1="0" y1="0" x2="0" y2="8" class="d-hatch"/></pattern>`
    + `<pattern id="d-wall" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(-45)"><rect width="6" height="6" class="d-wallbg"/><line x1="0" y1="0" x2="0" y2="6" class="d-hatch2"/></pattern>`
    + `<marker id="d-arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10Z" class="d-arrhead t-${t}"/></marker></defs>`];
  o.push(`<rect x="20" y="40" width="${x0 - 20}" height="${y0 - 40}" fill="url(#d-wall)" class="d-outline"/>`);
  o.push(`<text x="${(20 + x0) / 2}" y="150" text-anchor="middle" class="d-note" transform="rotate(-90 ${(20 + x0) / 2} 150)">建物</text>`);
  o.push(`<path d="M${x0} ${y0} H${f(xc)} V${f(yr)} H${W - 24} V${H - 22} H${x0} Z" fill="url(#d-earth)"/>`);
  if (nd) o.push(`<rect x="${x0}" y="${y0 - 3}" width="${f(clear * s)}" height="6" class="d-nd"/>`);
  o.push(`<rect x="${f(xc)}" y="${f(yr)}" width="${f(W - 24 - xc)}" height="8" class="d-asphalt"/>`);
  o.push(`<rect x="${f(xs)}" y="${y0}" width="${f(xc - xs)}" height="${f(dy)}" class="d-curb"/>`);
  o.push(`<path d="M20 ${y0} H${f(xc)} V${f(yr)} H${W - 24}" class="d-ground"/>`);
  const zz = Array.from({ length: 9 }, (_, k) => `${W - 24 + (k % 2 ? 6 : -6)},${f(yr - 30 + k * 10)}`).join(' ');
  o.push(`<polyline points="${zz}" class="d-break"/>`);
  // Chair.
  const cw = chairM * s;
  const cx = onRoad ? xc + 0.25 * s + cw / 2 : x0 + clear * s / 2;
  o.push(chairFront(cx, onRoad ? yr : y0, cw, s));
  // Dimensions.
  o.push(`<line x1="${f(xs)}" y1="26" x2="${f(xs)}" y2="${y0 - 2}" class="d-ext"/>`);
  o.push(dimH(x0, xs, 32, nd ? '淨寬 無資料' : `淨寬 ${seg.clearM.toFixed(2)} m`));
  o.push(dimH(cx - cw / 2, cx + cw / 2, 60, `總寬 ${chairM.toFixed(2)} m`, 'd-dim2', 52));
  if (!nd && !onRoad) {
    const spareCm = Math.round((seg.clearM - chairM) * 100); // whole cm first: 0.85 - 0.62 is 0.2299… in floating point
    const msg = spareCm < 0 ? `比你窄 ${-spareCm} cm` : spareCm < 30 ? `兩側各剩約 ${Math.round(spareCm / 2)} cm` : `比你寬 ${spareCm} cm`;
    o.push(`<text x="${f(Math.max(xs + 16, cx + cw / 2 + 16))}" y="${f(y0 - 0.35 * s)}" class="d-callout t-${t}">${esc(msg)}</text>`);
  }
  if (onRoad) {
    o.push(`<path d="M${f(x0 + clear * s / 2)} ${f(y0 - 0.85 * s)} C ${f(xc + 10)} ${f(y0 - 0.85 * s)}, ${f(cx)} ${f(y0 - 0.9 * s)}, ${f(cx)} ${f(yr - 0.98 * s)}" class="d-arrow t-${t}" marker-end="url(#d-arr)"/>`);
    o.push(`<text x="${f(cx + cw / 2 + 14)}" y="${f(yr - 0.7 * s)}" class="d-callout t-${t}">下車道 ${Math.round(seg.meters * 10) / 10} m</text>`);
  }
  const rx = Math.max(xc + 20, onRoad ? cx + cw / 2 + 14 : xc + 20);
  const risk = seg.roadRisk;
  o.push(`<text x="${f(rx)}" y="${f(yr - (risk ? 46 : 16))}" class="d-road">${risk ? `車道　速限 ${risk.speedLimit} km/h` : '車道'}</text>`);
  if (risk) o.push(`<text x="${f(rx)}" y="${f(yr - 24)}" class="d-note">近三年每 100 m ${risk.accidentDensity} 件事故${risk.pedAccidents > 0 ? `，行人 ${risk.pedAccidents} 件` : ''}</text>`);
  // Scale bar: 0.5 m.
  o.push(`<line x1="${x0}" y1="${H - 8}" x2="${f(x0 + 0.5 * s)}" y2="${H - 8}" class="d-scale"/>`);
  for (let k = 0; k <= 2; k++) o.push(`<line x1="${f(x0 + k * 0.25 * s)}" y1="${H - 13}" x2="${f(x0 + k * 0.25 * s)}" y2="${H - 3}" class="d-scale"/>`);
  o.push(`<text x="${f(x0 + 0.5 * s + 8)}" y="${H - 4}" class="d-note">0.5 m</text>`);
  o.push('</svg>');
  return o.join('');
}

/**
 * Elevator floor plan: cabin (door on the bottom wall), the chair driven in footrests-first,
 * and the turning circle (2 × turning radius). All in mm, scaled to fit.
 */
export function renderCabinPlan({ cabinWidth, cabinDepth, doorWidth, chairLength, chairWidth, turnRadius, verdict }) {
  const W = 420, H = 400;
  const out = verdict === 'CANT_ENTER' ? chairLength + 120 : verdict === 'SQUEEZE' ? chairLength - cabinDepth + 40 : 60;
  const k = Math.min(250 / Math.max(cabinWidth, 2 * turnRadius), 250 / Math.max(cabinDepth + out, 2 * turnRadius));
  const cw = cabinWidth * k, cd = cabinDepth * k, dw = doorWidth * k;
  const ox = 70 + (250 - cw) / 2, oy = 58;
  const cx = ox + cw / 2, cy = oy + cd / 2;
  const L = chairLength * k, w = chairWidth * k;
  const o = [`<svg class="drawing plan" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" xmlns="http://www.w3.org/2000/svg" role="img" aria-label="${esc(`電梯平面：車廂 ${cabinWidth} × ${cabinDepth} mm，門 ${doorWidth} mm，迴轉圓 ${2 * turnRadius} mm`)}">`];
  o.push(`<rect x="${f(ox - 3.5)}" y="${f(oy - 3.5)}" width="${f(cw + 7)}" height="${f(cd + 7)}" class="d-cabin"/>`);
  o.push(`<line x1="${f(cx - dw / 2)}" y1="${f(oy + cd + 3.5)}" x2="${f(cx + dw / 2)}" y2="${f(oy + cd + 3.5)}" class="d-doorgap"/>`);
  for (const x of [cx - dw / 2, cx + dw / 2]) o.push(`<line x1="${f(x)}" y1="${f(oy + cd - 2)}" x2="${f(x)}" y2="${f(oy + cd + 12)}" class="d-jamb${verdict === 'CANT_ENTER' ? ' t-ng' : ''}"/>`);
  // Chair, top view, footrests toward the back wall.
  const x1 = cx - w / 2;
  const y1 = verdict === 'CANT_ENTER' ? oy + cd + 26 : verdict === 'SQUEEZE' ? oy + 4 : oy + Math.max(6, (cd - L) / 2);
  const wheelL = 0.6 * 1000 * k, wheelW = Math.max(4, 50 * k);
  o.push(`<g class="d-chairplan${verdict === 'CANT_ENTER' ? ' outside' : ''}">`
    + `<rect x="${f(x1)}" y="${f(y1)}" width="${f(w)}" height="${f(L)}" class="env"/>`
    + `<rect x="${f(x1)}" y="${f(y1 + L - wheelL)}" width="${f(wheelW)}" height="${f(wheelL)}" rx="2" class="fill"/>`
    + `<rect x="${f(x1 + w - wheelW)}" y="${f(y1 + L - wheelL)}" width="${f(wheelW)}" height="${f(wheelL)}" rx="2" class="fill"/>`
    + `<rect x="${f(x1 + w * 0.14)}" y="${f(y1 + L * 0.42)}" width="${f(w * 0.72)}" height="${f(L * 0.46)}" class="seat"/>`
    + `<rect x="${f(x1 + w * 0.24)}" y="${f(y1 + L * 0.04)}" width="${f(w * 0.52)}" height="${f(L * 0.12)}" class="line"/>`
    + `</g>`);
  if (verdict === 'SQUEEZE') o.push(`<text x="${f(cx + w / 2 + 10)}" y="${f(oy + cd + 20)}" class="d-callout t-road">超出門檻 ${chairLength - cabinDepth} mm</text>`);
  const turnOk = verdict === 'FITS';
  o.push(`<circle cx="${f(cx)}" cy="${f(cy)}" r="${f(turnRadius * k)}" class="d-turn t-${turnOk ? 'ok' : 'ng'}"/>`);
  o.push(dimH(ox, ox + cw, 26, String(cabinWidth), 'd-dim', 18));
  o.push(dimV(40, oy, oy + cd, String(cabinDepth)));
  const doorY = verdict === 'CANT_ENTER' ? oy + cd + 26 + L + 26 : oy + cd + 34;
  o.push(dimH(cx - dw / 2, cx + dw / 2, Math.min(doorY, H - 24), `門 ${doorWidth}`, 'd-dim', Math.min(doorY, H - 24) + 18));
  const lx = Math.max(ox + cw, cx + turnRadius * k) + 10;
  o.push(`<text x="${f(Math.min(lx, W - 80))}" y="${f(oy + 10)}" class="d-callout t-${turnOk ? 'ok' : 'ng'}">⌀${2 * turnRadius}</text>`);
  o.push(`<text x="${f(Math.min(lx, W - 80))}" y="${f(oy + 26)}" class="d-note">迴轉圓</text>`);
  o.push('</svg>');
  return o.join('');
}
