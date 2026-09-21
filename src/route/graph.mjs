// In-memory route graph loaded from data/taipei-route.json (built by scripts/build-route-graph.mjs).
// Metric work is done in EPSG:3826 (TWD97 TM2 metres); the file's nodes are WGS84 [lat, lng].
import { readFileSync } from 'node:fs';
import proj4 from 'proj4';
import { judgeSegment, ROUTE_VERDICTS } from './judge.mjs';

const TWD97 = '+proj=tmerc +lat_0=0 +lon_0=121 +k=0.9999 +x_0=250000 +y_0=0 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs';
export const toTWD97 = (lon, lat) => proj4('WGS84', TWD97, [lon, lat]);

export const EDGE_WEIGHT = { OK: 1.0, NO_DATA: 1.5, CAUTION: 2.0, NG: 5.0 }; // stairs: Infinity
const SNAP_MAX_M = 100;

export class RouteGraph {
  /** data: parsed taipei-route.json. */
  constructor(data) {
    this.names = data.names;
    this.sw = data.sw;
    this.nodes = data.nodes; // [[lat, lng]]
    this.ramps = data.ramps; // per node: 0 not a junction, 1 RAMP, 2 UNKNOWN
    this.edges = data.edges; // [a, b, nameIdx, len, flags, L, R]
    this.xy = data.nodes.map(([lat, lng]) => toTWD97(lng, lat));
    this.adj = Array.from({ length: data.nodes.length }, () => []);
    this.edges.forEach((e, i) => { this.adj[e[0]].push(i); this.adj[e[1]].push(i); });
    // snap index: edge bboxes on a 100 m grid
    this.grid = new Map();
    this.edges.forEach((e, i) => {
      const [ax, ay] = this.xy[e[0]], [bx, by] = this.xy[e[1]];
      const x0 = Math.floor(Math.min(ax, bx) / 100), x1 = Math.floor(Math.max(ax, bx) / 100);
      const y0 = Math.floor(Math.min(ay, by) / 100), y1 = Math.floor(Math.max(ay, by) / 100);
      for (let cx = x0; cx <= x1; cx++) for (let cy = y0; cy <= y1; cy++) {
        const k = cx + ',' + cy;
        if (!this.grid.has(k)) this.grid.set(k, []);
        this.grid.get(k).push(i);
      }
    });
  }

  static load(path = new URL('../../data/taipei-route.json', import.meta.url).pathname) {
    return new RouteGraph(JSON.parse(readFileSync(path, 'utf8')));
  }

  /** Nearest edge within SNAP_MAX_M. Returns { edge, frac, distM } (frac: 0 at a → 1 at b) or null. */
  snap(lat, lng) {
    const [px, py] = toTWD97(lng, lat);
    const cx = Math.floor(px / 100), cy = Math.floor(py / 100);
    let best = null;
    for (let i = cx - 1; i <= cx + 1; i++) for (let j = cy - 1; j <= cy + 1; j++) {
      for (const ei of this.grid.get(i + ',' + j) ?? []) {
        const e = this.edges[ei];
        const [ax, ay] = this.xy[e[0]], [bx, by] = this.xy[e[1]];
        const dx = bx - ax, dy = by - ay;
        const frac = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
        const dist = Math.hypot(px - (ax + frac * dx), py - (ay + frac * dy));
        if (dist <= SNAP_MAX_M && (!best || dist < best.distM)) best = { edge: ei, frac, distM: dist };
      }
    }
    return best;
  }

  /**
   * Per-chair tier of one edge: stairs → 'STAIRS'; else the better of the two matched sides
   * (lower verdict rank, ties → wider clear width); no side matched → NO_DATA.
   * Returns { tier, side: 'L'|'R'|null, swIdx }.
   */
  edgeTier(ei, chairWidthM) {
    const e = this.edges[ei];
    if (e[4] & 1) return { tier: 'STAIRS', side: null, swIdx: -1 };
    const sides = [];
    for (const [side, swIdx] of [['L', e[5]], ['R', e[6]]]) {
      if (swIdx < 0) continue;
      const s = this.sw[swIdx];
      const obs = s.o[0] + s.o[1] + s.o[2] + s.o[3];
      sides.push({ side, swIdx, v: judgeSegment(s.w, obs, chairWidthM), w: s.w });
    }
    if (!sides.length) return { tier: 'NO_DATA', side: null, swIdx: -1 };
    sides.sort((a, b) => a.v.rank - b.v.rank || b.w - a.w);
    return { tier: sides[0].v.key, side: sides[0].side, swIdx: sides[0].swIdx };
  }

  /**
   * Dijkstra between two snapped points. mode 'shortest' = pure length; 'fewest-ng' = length × EDGE_WEIGHT.
   * Returns { distM, legs: [{ edge, f0, f1 }] } (f0→f1 fractions along each edge, in travel order) or null.
   */
  route(fromSnap, toSnap, chairWidthM, mode = 'shortest') {
    const weigh = (ei, partLen) => {
      if (mode === 'shortest') return partLen;
      const t = this.edgeTier(ei, chairWidthM);
      return t.tier === 'STAIRS' ? Infinity : partLen * EDGE_WEIGHT[t.tier];
    };
    const fE = this.edges[fromSnap.edge], tE = this.edges[toSnap.edge];
    const fLen = fE[3], tLen = tE[3];
    const fA = fE[0], fB = fE[1], tA = tE[0], tB = tE[1];
    const wFA = weigh(fromSnap.edge, fromSnap.frac * fLen), wFB = weigh(fromSnap.edge, (1 - fromSnap.frac) * fLen);
    const wTA = weigh(toSnap.edge, toSnap.frac * tLen), wTB = weigh(toSnap.edge, (1 - toSnap.frac) * tLen);
    if (!isFinite(wFA) || !isFinite(wFB) || !isFinite(wTA) || !isFinite(wTB)) return null; // snapped onto stairs

    const dist = new Float64Array(this.nodes.length).fill(Infinity);
    const prev = new Int32Array(this.nodes.length).fill(-2); // edge used to reach node; -1 = seed
    const done = new Uint8Array(this.nodes.length);
    dist[fA] = wFA; prev[fA] = -1;
    dist[fB] = wFB; prev[fB] = -1;

    // Same-edge shortcut: from and to on one edge, travel along it directly.
    let sameEdge = null;
    if (fromSnap.edge === toSnap.edge) {
      const d = Math.abs(toSnap.frac - fromSnap.frac) * fLen;
      const w = weigh(fromSnap.edge, d);
      if (isFinite(w)) sameEdge = { distM: d, legs: [{ edge: fromSnap.edge, f0: fromSnap.frac, f1: toSnap.frac }] };
    }

    // Binary heap of [dist, node].
    const heap = [];
    const push = (d, n) => { heap.push([d, n]); let i = heap.length - 1; while (i > 0) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
    const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
    push(dist[fA], fA); push(dist[fB], fB);

    let settled = 0;
    while (heap.length) {
      const [d, u] = pop();
      if (done[u]) continue;
      done[u] = 1;
      if (done[tA] && done[tB]) break;
      for (const ei of this.adj[u]) {
        const e = this.edges[ei];
        const v = e[0] === u ? e[1] : e[0];
        if (done[v]) continue;
        const w = weigh(ei, e[3]);
        if (!isFinite(w)) continue;
        const nd = d + w;
        if (nd < dist[v]) { dist[v] = nd; prev[v] = ei; push(nd, v); }
      }
      settled++;
    }

    const viaA = dist[tA] + wTA, viaB = dist[tB] + wTB;
    let best = null;
    if (viaA <= viaB && viaA < Infinity) best = { endNode: tA, endW: wTA, distM: dist[tA] + toSnap.frac * tLen };
    else if (viaB < Infinity) best = { endNode: tB, endW: wTB, distM: dist[tB] + (1 - toSnap.frac) * tLen };
    if (sameEdge && (!best || sameEdge.distM <= best.distM)) return sameEdge;
    if (!best) return null;

    // Reconstruct [seedNode, edge, node, edge, …, endNode] by walking prev back to a seed.
    const nodesRev = [];
    for (let n = best.endNode; ; ) {
      nodesRev.push(n);
      if (prev[n] === -1) break;
      const ei = prev[n];
      const e = this.edges[ei];
      nodesRev.push(ei);
      n = e[0] === n ? e[1] : e[0];
    }
    nodesRev.reverse();
    // nodesRev = [seedNode, edge, node, edge, ..., endNode]
    const legs = [];
    const seedNode = nodesRev[0];
    legs.push({ edge: fromSnap.edge, f0: fromSnap.frac, f1: seedNode === fA ? 0 : 1 });
    for (let i = 1; i + 1 < nodesRev.length; i += 2) legs.push({ edge: nodesRev[i], f0: null, f1: null }); // full edges; direction resolved below
    legs.push({ edge: toSnap.edge, f0: best.endNode === tA ? 0 : 1, f1: toSnap.frac });
    // Direction of full edges: travel enters at one endpoint and leaves at the other; f0/f1 = 0/1 in travel direction.
    let entry = seedNode;
    for (let i = 1; i < legs.length - 1; i++) {
      const e = this.edges[legs[i].edge];
      legs[i].f0 = e[0] === entry ? 0 : 1;
      legs[i].f1 = e[0] === entry ? 1 : 0;
      entry = e[0] === entry ? e[1] : e[0];
    }
    return { distM: best.distM, legs };
  }
}

export { ROUTE_VERDICTS };
