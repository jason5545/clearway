// Build data/taipei-route.json from data/raw/:
//   nodes (WGS84) + edges (OSM ways split at nodes; stairs flagged) + per-edge left/right
//   sidewalk-segment match (clear width, polygon ID, PSTART/PEND, side, obstacle counts)
//   + curb-ramp flags on junction nodes. All spatial work is done in EPSG:3826 metres
//   (TWD97 TM2); WGS84 is only the output encoding. Run: npm run build-route-graph
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import proj4 from 'proj4';

const RAW = new URL('../data/raw/', import.meta.url).pathname;
const OUT = new URL('../data/taipei-route.json', import.meta.url).pathname;

const TWD97 = '+proj=tmerc +lat_0=0 +lon_0=121 +k=0.9999 +x_0=250000 +y_0=0 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs';
const toWGS84 = (x, y) => proj4(TWD97, 'WGS84', [x, y]); // → [lon, lat]
const toTWD97 = (lon, lat) => proj4('WGS84', TWD97, [lon, lat]); // → [x, y]

// ---------- planar geometry (TWD97 metres) ----------
const pointInRing = (px, py, ring) => {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};
// polygon = [outer, ...holes]; multi = [polygon, ...]
const pointInPolygon = (px, py, poly) => pointInRing(px, py, poly[0]) && !poly.slice(1).some((h) => pointInRing(px, py, h));
const pointInMulti = (px, py, multi) => multi.some((p) => pointInPolygon(px, py, p));
const distSeg = (px, py, ax, ay, bx, by) => {
  const dx = bx - ax, dy = by - ay;
  const t = dx || dy ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
};
const distToPolygon = (px, py, poly) => {
  if (pointInPolygon(px, py, poly)) return 0;
  let min = Infinity;
  for (const ring of poly) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const d = distSeg(px, py, ring[j][0], ring[j][1], ring[i][0], ring[i][1]);
      if (d < min) min = d;
    }
  }
  return min;
};
const distToMulti = (px, py, multi) => Math.min(...multi.map((p) => distToPolygon(px, py, p)));

class Grid {
  constructor(cell) { this.cell = cell; this.map = new Map(); }
  key(x, y) { return `${Math.floor(x / this.cell)},${Math.floor(y / this.cell)}`; }
  insertBBox(bbox, idx) {
    const x0 = Math.floor(bbox[0] / this.cell), x1 = Math.floor(bbox[2] / this.cell);
    const y0 = Math.floor(bbox[1] / this.cell), y1 = Math.floor(bbox[3] / this.cell);
    for (let i = x0; i <= x1; i++) for (let j = y0; j <= y1; j++) {
      const k = `${i},${j}`;
      if (!this.map.has(k)) this.map.set(k, []);
      this.map.get(k).push(idx);
    }
  }
  at(x, y) { return this.map.get(this.key(x, y)) ?? []; }
}
const bboxOf = (multi) => {
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  for (const poly of multi) for (const ring of poly) for (const [x, y] of ring) {
    if (x < b[0]) b[0] = x; if (y < b[1]) b[1] = y; if (x > b[2]) b[2] = x; if (y > b[3]) b[3] = y;
  }
  return b;
};

// ---------- 1. sidewalk polygons ----------
console.log('sidewalk polygons …');
const swGeo = JSON.parse(readFileSync(RAW + 'tpe_sidewalk_range.json', 'utf8'));
const sw = swGeo.features.map((f) => {
  const p = f.properties;
  const multi = f.geometry.coordinates; // [ [ ring, hole? ] ] in TWD97
  return {
    id: p.ID, road: p.NAME_Road ?? '', dir: p.SW_DIRECT ?? '', ps: p.PSTART ?? '', pe: p.PEND ?? '',
    w: Math.round((+p.SWW_WTH || 0) * 100) / 100, code: p.code ?? '',
    multi, bbox: bboxOf(multi), obs: [0, 0, 0, 0], // poles, lamps, hydrants, bus stops
  };
});
console.log(`  ${sw.length} polygons`);

// ---------- 2. obstacles ----------
const obstacles = []; // { x, y, t: 0 pole | 1 lamp | 2 hydrant | 3 busStop }

console.log('taipower poles (Taipei only) …');
{
  const text = readFileSync(RAW + 'taipower_poles_all.csv', 'utf8');
  let kept = 0;
  for (const line of text.split('\n')) {
    if (!line.startsWith('"臺北市"')) continue;
    const f = line.trim().slice(1, -1).split('","'); // all fields quoted; no embedded '","' in this dataset
    const x = +f[6], y = +f[7];
    if (!x || !y || Number.isNaN(x) || Number.isNaN(y)) continue;
    obstacles.push({ x, y, t: 0 });
    kept++;
  }
  console.log(`  ${kept} poles in Taipei`);
}
console.log('street lights …');
{
  const arr = JSON.parse(readFileSync(RAW + 'taipei_lights.json', 'utf8'));
  let kept = 0;
  for (const r of arr) {
    const x = +r.TWD97X, y = +r.TWD97Y;
    if (!x || !y || Number.isNaN(x) || Number.isNaN(y)) continue;
    obstacles.push({ x, y, t: 1 });
    kept++;
  }
  console.log(`  ${kept} lights`);
}
console.log('fire hydrants (Taipei only) …');
{
  const text = readFileSync(RAW + 'tpe_fire_hydrants.csv', 'utf8').replace(/^﻿/, '');
  let kept = 0;
  for (const line of text.split('\n').slice(1)) {
    const f = line.trim().split(',');
    if (f.length < 10 || !f[9]?.startsWith('臺北市')) continue;
    const x = +f[4], y = +f[5];
    if (!x || !y || Number.isNaN(x) || Number.isNaN(y)) continue;
    obstacles.push({ x, y, t: 2 });
    kept++;
  }
  console.log(`  ${kept} hydrants`);
}
console.log('bus stops (SHP points) …');
{
  const shp = execFileSync('unzip', ['-p', RAW + 'busstop.zip', 'busstop/busstop.shp'], { maxBuffer: 64 * 1024 * 1024 });
  const shapeType = shp.readInt32LE(32);
  if (shapeType !== 1) throw new Error(`busstop.shp shape type ${shapeType}, expected 1 (Point)`);
  let off = 100, kept = 0;
  while (off + 8 <= shp.length) {
    const words = shp.readInt32BE(off + 4);
    const x = shp.readDoubleLE(off + 8), y = shp.readDoubleLE(off + 16);
    if (x && y) { obstacles.push({ x, y, t: 3 }); kept++; }
    off += 8 + words * 2;
  }
  console.log(`  ${kept} bus stops`);
}

// Obstacle → polygon: counts when within the polygon expanded by 1.0 m.
console.log(`matching ${obstacles.length} obstacles to polygons (1.0 m buffer) …`);
{
  const grid = new Grid(100);
  sw.forEach((s, i) => grid.insertBBox([s.bbox[0] - 1, s.bbox[1] - 1, s.bbox[2] + 1, s.bbox[3] + 1], i));
  for (const o of obstacles) {
    for (const i of grid.at(o.x, o.y)) {
      const s = sw[i];
      const b = s.bbox;
      if (o.x < b[0] - 1 || o.x > b[2] + 1 || o.y < b[1] - 1 || o.y > b[3] + 1) continue;
      if (distToMulti(o.x, o.y, s.multi) <= 1.0) s.obs[o.t]++;
    }
  }
}

// ---------- 3. curb ramps ----------
console.log('curb ramps …');
const ramps = JSON.parse(readFileSync(RAW + 'tpe_ramp.json', 'utf8')).features.map((f) => f.geometry.coordinates);
console.log(`  ${ramps.length} ramps`);
const rampGrid = new Grid(50);
ramps.forEach((r, i) => rampGrid.insertBBox([r[0], r[1], r[0], r[1]], i));

// ---------- 4. OSM graph ----------
console.log('OSM parse …');
const osm = JSON.parse(readFileSync(RAW + 'osm_taipei_walk.json', 'utf8'));
const osmNodes = new Map(); // id → [x, y] TWD97
const ways = [];
const STAIRS = new Set(['steps']);
for (const e of osm.elements) {
  if (e.type === 'node') osmNodes.set(e.id, toTWD97(e.lon, e.lat));
  else if (e.type === 'way' && e.tags?.highway) ways.push({ nodes: e.nodes, name: e.tags.name ?? '', hw: e.tags.highway });
}
console.log(`  ${osmNodes.size} nodes, ${ways.length} ways`);

// edges between consecutive way nodes; shared OSM nodes give the topology
const nodeIdx = new Map(); // osmId → our index
const nodesT = []; // [x, y]
const degree = [];
const edges = []; // { a, b, name, len, stairs }
const nodeFor = (osmId) => {
  if (!nodeIdx.has(osmId)) {
    nodeIdx.set(osmId, nodesT.length);
    nodesT.push(osmNodes.get(osmId));
    degree.push(0);
  }
  return nodeIdx.get(osmId);
};
for (const w of ways) {
  const stairs = STAIRS.has(w.hw);
  for (let i = 0; i + 1 < w.nodes.length; i++) {
    const aId = w.nodes[i], bId = w.nodes[i + 1];
    if (!osmNodes.has(aId) || !osmNodes.has(bId)) continue;
    const a = nodeFor(aId), b = nodeFor(bId);
    const [ax, ay] = nodesT[a], [bx, by] = nodesT[b];
    const len = Math.hypot(bx - ax, by - ay);
    if (len < 0.01) continue;
    edges.push({ a, b, name: w.name, len, stairs });
    degree[a]++; degree[b]++;
  }
}
console.log(`  ${nodesT.length} graph nodes, ${edges.length} edges (${edges.filter((e) => e.stairs).length} stairs)`);

// ---------- 5. edge ↔ sidewalk (midpoint probes 1–6 m each side, min clear width wins) ----------
console.log('matching edges to sidewalk polygons …');
{
  const grid = new Grid(100);
  sw.forEach((s, i) => grid.insertBBox(s.bbox, i));
  for (const e of edges) {
    const [ax, ay] = nodesT[e.a], [bx, by] = nodesT[e.b];
    const mx = (ax + bx) / 2, my = (ay + by) / 2;
    const ux = (bx - ax) / e.len, uy = (by - ay) / e.len;
    const nx = -uy, ny = ux; // left normal (CCW)
    e.L = -1; e.R = -1;
    for (const side of [1, -1]) {
      let best = -1;
      for (let off = 1; off <= 6; off++) {
        const px = mx + nx * side * off, py = my + ny * side * off;
        for (const i of grid.at(px, py)) {
          const s = sw[i];
          const b = s.bbox;
          if (px < b[0] || px > b[2] || py < b[1] || py > b[3]) continue;
          if (!pointInMulti(px, py, s.multi)) continue;
          if (best < 0 || s.w < sw[best].w) best = i;
        }
      }
      if (side === 1) e.L = best; else e.R = best;
    }
  }
}

// ---------- 6. ramp flags on junctions (degree ≥ 3): RAMP if a ramp within 8 m, else UNKNOWN ----------
const nodeRamp = new Array(nodesT.length).fill(0); // 0 not a junction, 1 RAMP, 2 UNKNOWN
{
  let ramped = 0, unknown = 0;
  for (let i = 0; i < nodesT.length; i++) {
    if (degree[i] < 3) continue;
    const [x, y] = nodesT[i];
    let found = false;
    const cx = Math.floor(x / 50), cy = Math.floor(y / 50);
    for (let a = cx - 1; a <= cx + 1 && !found; a++) for (let b = cy - 1; b <= cy + 1 && !found; b++) {
      for (const r of rampGrid.map.get(`${a},${b}`) ?? []) {
        if (Math.hypot(ramps[r][0] - x, ramps[r][1] - y) <= 8) { found = true; break; }
      }
    }
    nodeRamp[i] = found ? 1 : 2;
    if (found) ramped++; else unknown++;
  }
  console.log(`junctions: ${ramped + unknown} (RAMP ${ramped}, UNKNOWN ${unknown})`);
}

// ---------- 7. emit ----------
const names = []; const nameIdx = new Map();
const ni = (s) => {
  if (!s) return -1;
  if (!nameIdx.has(s)) { nameIdx.set(s, names.length); names.push(s); }
  return nameIdx.get(s);
};
const swOut = sw.map((s) => ({ i: s.id, r: ni(s.road), d: s.dir, ps: ni(s.ps), pe: ni(s.pe), w: s.w, o: s.obs }));
const nodesOut = nodesT.map(([x, y]) => { const [lon, lat] = toWGS84(x, y); return [+lat.toFixed(6), +lon.toFixed(6)]; });
const edgesOut = edges.map((e) => [e.a, e.b, ni(e.name), +e.len.toFixed(1), e.stairs ? 1 : 0, e.L, e.R]);

const matched = edges.filter((e) => e.L >= 0 || e.R >= 0).length;
const both = edges.filter((e) => e.L >= 0 && e.R >= 0).length;
const out = {
  meta: {
    crs: 'WGS84 (nodes); matching done in EPSG:3826',
    counts: { sidewalks: sw.length, nodes: nodesT.length, edges: edges.length },
    sources: Object.fromEntries(['tpe_sidewalk_range.json', 'tpe_ramp.json', 'taipower_poles_all.csv', 'taipei_lights.json', 'tpe_fire_hydrants.csv', 'busstop.zip', 'osm_taipei_walk.json']
      .map((f) => [f, createHash('sha256').update(readFileSync(RAW + f)).digest('hex')])),
  },
  names,
  sw: swOut,
  nodes: nodesOut,
  ramps: nodeRamp,
  edges: edgesOut,
};
mkdirSync(new URL('../data/', import.meta.url).pathname, { recursive: true });
const text = JSON.stringify(out);
writeFileSync(OUT, text);

console.log('\n=== build stats ===');
console.log(`edges:                 ${edges.length}`);
console.log(`edges with a sidewalk: ${matched} (${((matched / edges.length) * 100).toFixed(1)}%), both sides ${both} (${((both / edges.length) * 100).toFixed(1)}%)`);
console.log(`edges NO DATA:         ${edges.length - matched} (${(((edges.length - matched) / edges.length) * 100).toFixed(1)}%)`);
console.log(`stairs edges:          ${edges.filter((e) => e.stairs).length}`);
console.log(`sidewalk segments:     ${sw.length}`);
console.log(`output:                ${(text.length / 1048576).toFixed(1)} MB → data/taipei-route.json`);
