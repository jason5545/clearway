// Planar clearance around surveyed obstacle footprints. Coordinates are TWD97 metres.
// This measures local side clearance at the narrowest cross-section; it is not a route planner.

const EPS = 1e-8;

export function geometryBounds(multi) {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const poly of multi ?? []) for (const ring of poly ?? []) for (const [x, y] of ring ?? []) {
    b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y);
    b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y);
  }
  return b;
}

const pointSeg = (px, py, ax, ay, bx, by) => {
  const dx = bx - ax, dy = by - ay;
  const t = dx || dy ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
};
const orient = (a, b, c) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

function segmentsIntersect(a, b, c, d) {
  const o1 = orient(a, b, c), o2 = orient(a, b, d), o3 = orient(c, d, a), o4 = orient(c, d, b);
  if (((o1 > EPS && o2 < -EPS) || (o1 < -EPS && o2 > EPS))
      && ((o3 > EPS && o4 < -EPS) || (o3 < -EPS && o4 > EPS))) return true;
  if (Math.abs(o1) <= EPS && pointSeg(c[0], c[1], a[0], a[1], b[0], b[1]) <= EPS) return true;
  if (Math.abs(o2) <= EPS && pointSeg(d[0], d[1], a[0], a[1], b[0], b[1]) <= EPS) return true;
  if (Math.abs(o3) <= EPS && pointSeg(a[0], a[1], c[0], c[1], d[0], d[1]) <= EPS) return true;
  return Math.abs(o4) <= EPS && pointSeg(b[0], b[1], c[0], c[1], d[0], d[1]) <= EPS;
}

function ringEdges(ring) {
  const n = ring?.length ?? 0;
  if (n < 2) return [];
  const closed = ring[0][0] === ring[n - 1][0] && ring[0][1] === ring[n - 1][1];
  const edgeCount = closed ? n - 1 : n;
  return Array.from({ length: edgeCount }, (_, i) => [ring[i], ring[(i + 1) % edgeCount]]);
}

function inRing(x, y, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
const inPoly = (x, y, poly) => inRing(x, y, poly[0]) && !poly.slice(1).some((hole) => inRing(x, y, hole));
const inMulti = (x, y, multi) => multi.some((poly) => inPoly(x, y, poly));

export function distancePointToMulti(x, y, multi) {
  if (inMulti(x, y, multi)) return 0;
  let best = Infinity;
  for (const poly of multi ?? []) for (const ring of poly ?? []) for (const [a, b] of ringEdges(ring)) {
    best = Math.min(best, pointSeg(x, y, a[0], a[1], b[0], b[1]));
  }
  return best;
}

export function distanceBetweenMulti(a, b) {
  const ba = geometryBounds(a), bb = geometryBounds(b);
  const dx = Math.max(ba[0] - bb[2], bb[0] - ba[2], 0);
  const dy = Math.max(ba[1] - bb[3], bb[1] - ba[3], 0);
  let best = Math.hypot(dx, dy);
  if (best > 1) return best;
  if (a.flatMap((p) => p[0]).some(([x, y]) => inMulti(x, y, b))
      || b.flatMap((p) => p[0]).some(([x, y]) => inMulti(x, y, a))) return 0;
  for (const pa of a) for (const ra of pa) for (const [a0, a1] of ringEdges(ra)) {
    for (const pb of b) for (const rb of pb) for (const [b0, b1] of ringEdges(rb)) {
      if (segmentsIntersect(a0, a1, b0, b1)) return 0;
      best = Math.min(best,
        pointSeg(a0[0], a0[1], b0[0], b0[1], b1[0], b1[1]),
        pointSeg(a1[0], a1[1], b0[0], b0[1], b1[0], b1[1]),
        pointSeg(b0[0], b0[1], a0[0], a0[1], a1[0], a1[1]),
        pointSeg(b1[0], b1[1], a0[0], a0[1], a1[0], a1[1]));
    }
  }
  return best;
}

function allPoints(multi) { return multi.flatMap((poly) => poly.flatMap((ring) => ring)); }

/** Major axis near a point; long edges dominate and short end caps do not rotate the section. */
function crossAxisAt(x, y, multi, radius = 20) {
  let sx = 0, sy = 0;
  for (const poly of multi ?? []) for (const ring of poly ?? []) for (const [a, b] of ringEdges(ring)) {
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (len < 0.01 || pointSeg(x, y, a[0], a[1], b[0], b[1]) > radius) continue;
    const angle = Math.atan2(b[1] - a[1], b[0] - a[0]), weight = len * len;
    sx += weight * Math.cos(2 * angle); sy += weight * Math.sin(2 * angle);
  }
  if (!sx && !sy) return null;
  const angle = 0.5 * Math.atan2(sy, sx);
  const cross = [-Math.sin(angle), Math.cos(angle)];
  return { cross, along: [Math.cos(angle), Math.sin(angle)] };
}

function lineIntervals(px, py, ux, uy, poly) {
  const ts = [];
  for (const ring of poly) for (const [a, b] of ringEdges(ring)) {
    const ex = b[0] - a[0], ey = b[1] - a[1];
    const den = ux * ey - uy * ex;
    if (Math.abs(den) < 1e-12) continue;
    const t = ((a[0] - px) * ey - (a[1] - py) * ex) / den;
    const s = ((a[0] - px) * uy - (a[1] - py) * ux) / den;
    if (s >= -EPS && s <= 1 + EPS) ts.push(t);
  }
  ts.sort((a, b) => a - b);
  const unique = ts.filter((t, i) => i === 0 || Math.abs(t - ts[i - 1]) > 1e-7);
  const out = [];
  for (let i = 0; i + 1 < unique.length; i += 2) {
    const lo = unique[i], hi = unique[i + 1];
    if (hi - lo > 1e-6) out.push([lo, hi]);
  }
  return out;
}

function mergedIntervals(intervals) {
  const sorted = intervals.filter(([a, b]) => b > a).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const cur of sorted) {
    const last = out.at(-1);
    if (last && cur[0] <= last[1] + 1e-6) last[1] = Math.max(last[1], cur[1]);
    else out.push([...cur]);
  }
  return out;
}

function localGroups(obstacles, axis, origin) {
  const items = obstacles.map((obstacle, index) => {
    const ys = allPoints(obstacle.multi).map(([x, y]) => (x - origin[0]) * axis.along[0] + (y - origin[1]) * axis.along[1]);
    return { obstacle, index, lo: Math.min(...ys), hi: Math.max(...ys) };
  }).sort((a, b) => a.lo - b.lo);
  const groups = [];
  for (const item of items) {
    const last = groups.at(-1);
    if (last && item.lo <= last.hi + 1e-6) {
      last.items.push(item); last.lo = Math.min(last.lo, item.lo); last.hi = Math.max(last.hi, item.hi);
    } else groups.push({ lo: item.lo, hi: item.hi, items: [item] });
  }
  return groups;
}

function sideClearance(side, candidates) {
  let min = Infinity, witness = null;
  for (const c of candidates) {
    const value = side < 0 ? c.left : c.right;
    if (value < min) { min = value; witness = c; }
  }
  return { min, witness };
}

/**
 * Measure the widest continuous side gap next to surveyed MultiPolygon footprints.
 * `clearM` is a local cross-section width. The function does not establish that a chair can
 * enter, turn, or follow a connected path through a whole sidewalk segment.
 */
export function footprintPassableWidth(sidewalkMulti, obstacles) {
  const usable = (obstacles ?? []).filter((o) => Array.isArray(o.multi) && o.multi.length);
  if (!sidewalkMulti?.length || !usable.length) return null;
  let best = null;
  for (const swPoly of sidewalkMulti) {
    const swMulti = [swPoly];
    if (!allPoints(swMulti).length) continue;
    const nearby = usable.filter((o) => distanceBetweenMulti(swMulti, o.multi) <= 1.0);
    if (!nearby.length) continue;
    const centers = nearby.map((o) => {
      const b = geometryBounds(o.multi);
      return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2];
    });
    const seed = [centers.reduce((s, p) => s + p[0], 0) / centers.length, centers.reduce((s, p) => s + p[1], 0) / centers.length];
    const seedAxis = crossAxisAt(seed[0], seed[1], swMulti);
    if (!seedAxis) continue;
    for (const seedGroup of localGroups(nearby, seedAxis, seed)) {
      const seedPts = seedGroup.items.flatMap(({ obstacle }) => allPoints(obstacle.multi));
      const cx = seedPts.reduce((s, p) => s + p[0], 0) / seedPts.length;
      const cy = seedPts.reduce((s, p) => s + p[1], 0) / seedPts.length;
      const axis = crossAxisAt(cx, cy, swMulti);
      if (!axis) continue;
      for (const group of localGroups(seedGroup.items.map((x) => x.obstacle), axis, [cx, cy])) {
        const centerY = (group.lo + group.hi) / 2;
        const alongOrigin = [cx + axis.along[0] * centerY, cy + axis.along[1] * centerY];
        const breakpoints = [];
        for (const { obstacle: o } of group.items) for (const [x, y] of allPoints(o.multi)) {
          breakpoints.push((x - alongOrigin[0]) * axis.along[0] + (y - alongOrigin[1]) * axis.along[1]);
        }
        breakpoints.sort((a, b) => a - b);
        const stations = breakpoints.filter((v, i) => i === 0 || Math.abs(v - breakpoints[i - 1]) > 1e-5);
        const samples = [...stations];
        for (let i = 0; i + 1 < stations.length; i++) if (stations[i + 1] - stations[i] > 1e-4) samples.push((stations[i] + stations[i + 1]) / 2);
        const candidates = [];
        for (const u of samples) {
          const px = alongOrigin[0] + axis.along[0] * u, py = alongOrigin[1] + axis.along[1] * u;
          const swIntervals = lineIntervals(px, py, axis.cross[0], axis.cross[1], swPoly);
          if (!swIntervals.length) continue;
          const obstacleIntervals = [];
          for (const { obstacle: o, index } of group.items) {
            for (let part = 0; part < o.multi.length; part++) {
              const intervals = lineIntervals(px, py, axis.cross[0], axis.cross[1], o.multi[part]);
              for (const interval of intervals) obstacleIntervals.push({ interval, index, part, obstacle: o });
            }
          }
          if (!obstacleIntervals.length) continue;
          const occupied = mergedIntervals(obstacleIntervals.map((x) => x.interval));
          for (const [swLo, swHi] of swIntervals) {
            const clipped = mergedIntervals(occupied.map(([a, b]) => [Math.max(a, swLo), Math.min(b, swHi)]).filter(([a, b]) => b > a + 1e-6));
            if (!clipped.length) continue;
            const left = Math.max(0, clipped[0][0] - swLo), right = Math.max(0, swHi - clipped.at(-1)[1]);
            const leftBoundary = clipped[0][0], rightBoundary = clipped.at(-1)[1];
            const leftOwners = obstacleIntervals.filter((x) => x.interval[0] <= leftBoundary + 1e-5 && x.interval[1] >= leftBoundary - 1e-5);
            const rightOwners = obstacleIntervals.filter((x) => x.interval[1] >= rightBoundary - 1e-5 && x.interval[0] <= rightBoundary + 1e-5);
            candidates.push({ left, right, swLo, swHi, occupied: clipped, u, px, py,
              leftOwners, rightOwners, axis, origin: alongOrigin });
          }
        }
        if (!candidates.length) continue;
        const left = sideClearance(-1, candidates), right = sideClearance(1, candidates);
        const selectedSide = left.min >= right.min ? -1 : 1;
        const selected = selectedSide < 0 ? left : right;
        const c = selected.witness;
        if (!c || !Number.isFinite(selected.min)) continue;
        const clearM = Math.max(0, Math.min(selected.min, c.swHi - c.swLo));
        if (!best || clearM < best.clearM) {
          const owners = selectedSide < 0 ? c.leftOwners : c.rightOwners;
          const objects = [...new Map(owners.map((o) => [`${o.index}:${o.part}`, o])).values()].map((o) => ({
            id: o.obstacle.id ?? null, name: o.obstacle.name ?? o.obstacle.kind ?? '固定設施',
            kind: o.obstacle.kind ?? 'other', multi: o.obstacle.multi,
          }));
          best = {
            clearM: +clearM.toFixed(3),
            witness: {
              side: selectedSide,
              sidewalk: [c.swLo, c.swHi],
              bandM: +(c.swHi - c.swLo).toFixed(3),
              netM: null,
              station: [c.px, c.py],
              cross: c.axis.cross,
              along: c.axis.along,
              objects: objects.length ? objects : group.items.map(({ obstacle }) => ({ id: obstacle.id ?? null, name: obstacle.name ?? obstacle.kind ?? '固定設施', kind: obstacle.kind ?? 'other', multi: obstacle.multi })),
            },
          };
        }
      }
    }
  }
  return best;
}

/** Compact only the bottleneck witness: local centimetre coordinates and obstacle outer rings. */
export function compactFootprintWitness(result, netM) {
  if (!result?.witness) return null;
  const w = result.witness;
  const [ox, oy] = w.station, [cx, cy] = w.cross, [ax, ay] = w.along;
  const toLocal = ([x, y]) => [Math.round(((x - ox) * cx + (y - oy) * cy) * 100), Math.round(((x - ox) * ax + (y - oy) * ay) * 100)];
  const encodeRing = (ring) => {
    const pts = ring.length > 1 && ring[0][0] === ring.at(-1)[0] && ring[0][1] === ring.at(-1)[1] ? ring.slice(0, -1) : ring;
    const local = pts.map(toLocal);
    const deltas = [];
    let px = 0, py = 0;
    for (const [x, y] of local) { deltas.push(x - px, y - py); px = x; py = y; }
    return deltas;
  };
  const objects = w.objects.slice(0, 8).map((o) => ({
    k: o.kind, n: o.name, id: o.id,
    p: o.multi.slice(0, 4).map((poly) => poly.slice(0, 3).map(encodeRing)),
  }));
  return {
    v: 1, c: result.clearM, w: +netM.toFixed(2),
    b: w.sidewalk.map((x) => Math.round(x * 100)),
    s: w.side,
    o: objects,
  };
}

/** Existing point based clearance remains the fallback; a real footprint only wins if tighter. */
export function combineClearances(pointClearanceM, footprintResult) {
  const face = footprintResult?.clearM ?? null;
  if (face != null && (pointClearanceM == null || face <= pointClearanceM)) {
    return { passableM: face, source: 'footprint', footprint: footprintResult };
  }
  if (pointClearanceM != null) return { passableM: pointClearanceM, source: 'point', footprint: null };
  return { passableM: null, source: null, footprint: null };
}
