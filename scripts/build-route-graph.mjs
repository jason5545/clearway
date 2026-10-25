// Build data/taipei-route.json from data/raw/:
//   nodes (WGS84) + edges (OSM ways split at nodes; stairs flagged) + per-edge left/right
//   sidewalk-segment match (clear width, polygon ID, PSTART/PEND, side, obstacle counts incl. street
//   trees) + curb-ramp flags on junction nodes. All spatial work is done in EPSG:3826 metres
//   (TWD97 TM2); WGS84 is only the output encoding. Run: npm run build-route-graph
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import proj4 from 'proj4';
import { downToRoadVerdict, densityPercentiles, densityP90, ACCIDENT_RADIUS_M, ACCIDENT_YEARS, EDGE_CLASS, highwayClass, nearestLaneEdge } from '../src/route/road-risk.mjs';
import { judgeSegment, judgeSidewalk, obstacleTotal, polygonPassableWidth, OBSTACLE_WIDTH_M, NG_MARGIN, CAUTION_MARGIN } from '../src/route/judge.mjs';
import { combineClearances, compactFootprintWitness, distanceBetweenMulti, distancePointToMulti, footprintPassableWidth, geometryBounds } from '../src/route/footprints.mjs';
import { packRisk, densityOf } from '../src/route/graph.mjs';

const RAW = new URL('../data/raw/', import.meta.url).pathname;
const OUT = new URL('../data/taipei-route.json', import.meta.url).pathname;
const PREVIOUS_GRAPH = JSON.parse(readFileSync(OUT, 'utf8'));
const PREVIOUS_SIDEWALKS = new Map(PREVIOUS_GRAPH.sw.map((s) => [s.i, s]));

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
// OSM names arrive XML-escaped (&amp; → &). The old build stored them raw, so 36 names carried "&amp; ".
const htmlDecode = (v) => String(v ?? '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');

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
  atCell(i, j) { return this.map.get(`${i},${j}`) ?? []; }
  queryBBox(bbox) {
    const found = new Set();
    const x0 = Math.floor(bbox[0] / this.cell), x1 = Math.floor(bbox[2] / this.cell);
    const y0 = Math.floor(bbox[1] / this.cell), y1 = Math.floor(bbox[3] / this.cell);
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) for (const i of this.atCell(x, y)) found.add(i);
    return found;
  }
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
    multi, bbox: bboxOf(multi), obs: [0, 0, 0, 0, 0, 0], // poles, lamps, hydrants, bus stops, tree fallback, official faces
    obsAt: [], // 這塊多邊形收到的障礙物座標（用來量障礙物旁邊剩多少寬度）
    shapeAt: [], // 有實際面圖的固定障礙物 MultiPolygon
  };
});
console.log(`  ${sw.length} polygons`);

// ---------- 2. obstacles ----------
const obstacles = []; // { x, y, t: 0 pole | 1 lamp | 2 hydrant | 3 busStop | 4 tree }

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

console.log('street trees …');
let rawTreeCount = 0;
{
  const lines = readFileSync(RAW + 'TaipeiTree.csv', 'utf8').replace(/^\uFEFF/, '').split('\n');
  const head = lines[0].split(',');
  const ix = head.indexOf('TWD97X'), iy = head.indexOf('TWD97Y');
  if (ix < 0 || iy < 0) throw new Error(`TaipeiTree.csv header changed: ${lines[0]}`);
  let kept = 0;
  for (const line of lines.slice(1)) {
    const f = line.split(',');
    const x = +f[ix], y = +f[iy];
    if (!x || !y || Number.isNaN(x) || Number.isNaN(y)) continue;
    obstacles.push({ x, y, t: 4 });
    rawTreeCount++;
    kept++;
  }
  console.log(`  ${kept} street trees`);
}

// Actual face geometries. Only named, visible physical objects are hard obstacles; unknown or
// surface-level records stay out of the verdict so a map label alone cannot turn into an NG.
const OTHER_FACE_NAMES = new Set([
  '座椅', '墩柱', '候車亭', '階梯', '電話亭', '標示牌', '資源回收箱', '燈桿', '永久性房屋', '標誌',
  '停車阻', '號誌', '垃圾桶', '郵筒', '收費亭', '鐵皮圍籬', '候車座椅', '石獅子', '站牌', '立式消防栓',
  '自動送水箱', '佈告欄', 'UBIKE站', '電力桿', '金爐', '臨時性房屋', '設施基座', '紐澤西護欄',
  '消防栓', '桌子', '抽水站設施', '紀念碑',
]);
const FACE_SOURCES = [
  { file: 'tpe_treepit.json', kinds: new Map([['樹穴', 'treePit'], ['花圃', 'flowerBed']]) },
  { file: 'tpe_sidewalk_boxes.json', kinds: new Map([
    ['變電箱', 'utilityBox'], ['電信箱', 'utilityBox'], ['號誌箱', 'utilityBox'],
    ['路燈箱', 'utilityBox'], ['廢棄墩座', 'fixedBase'], ['其他箱涵', 'utilityBox'],
  ]) },
  { file: 'tpe_sidewalk_other.json', kinds: new Map([...OTHER_FACE_NAMES].map((name) => [name, 'other'])) },
];
const officialShapes = [];
const faceNameCounts = new Map();
const includedFaceNames = new Set();
const faceSourceCounts = {};
const includedCountsByName = new Map();
for (const source of FACE_SOURCES) {
  const geo = JSON.parse(readFileSync(RAW + source.file, 'utf8'));
  faceSourceCounts[source.file] = geo.features?.length ?? 0;
  for (const f of geo.features ?? []) {
    const name = f.properties?.Name ?? f.properties?.NAME ?? '';
    faceNameCounts.set(name || '(空)', (faceNameCounts.get(name || '(空)') ?? 0) + 1);
    const kind = source.kinds.get(name);
    if (!kind || f.geometry?.type !== 'MultiPolygon' || !f.geometry.coordinates?.length) continue;
    const multi = f.geometry.coordinates;
    officialShapes.push({ id: `${source.file}:${f.properties?.OBJECTID ?? officialShapes.length}`, name, kind, multi, bbox: bboxOf(multi) });
    includedFaceNames.add(name);
    includedCountsByName.set(name, (includedCountsByName.get(name) ?? 0) + 1);
  }
}
console.log(`official fixed footprints: ${officialShapes.length} included from ${FACE_SOURCES.length} datasets`);
console.log(`  included names: ${[...includedFaceNames].sort().join('、')}`);
console.log(`  skipped names: ${[...faceNameCounts.keys()].filter((name) => !includedFaceNames.has(name)).sort().join('、')}`);

// Face footprints replace the corresponding point estimates when they are within the same
// 1 m association tolerance. Other point records remain the conservative fallback.
const replacementNames = [
  new Set(['電力桿']), new Set(['燈桿']), new Set(['立式消防栓', '消防栓']),
  new Set(['站牌', '候車亭']), new Set(['樹穴']),
];
const pointOriginalCounts = Array(5).fill(0), pointReplacedCounts = Array(5).fill(0);
const invalidPointCounts = Array(5).fill(0);
const pointGridByType = Array.from({ length: 5 }, () => new Grid(10));
const replacedPoint = new Uint8Array(obstacles.length);
const pointTypesByFaceName = new Map();
replacementNames.forEach((names, t) => names.forEach((name) => {
  if (!pointTypesByFaceName.has(name)) pointTypesByFaceName.set(name, []);
  pointTypesByFaceName.get(name).push(t);
}));
obstacles.forEach((point, i) => {
  pointOriginalCounts[point.t]++;
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)
      || point.x < 200000 || point.x > 400000 || point.y < 2700000 || point.y > 2900000) {
    invalidPointCounts[point.t]++;
    replacedPoint[i] = 1; // outside valid TWD97 Taipei extent; it cannot match a sidewalk.
    return;
  }
  pointGridByType[point.t].insertBBox([point.x, point.y, point.x, point.y], i);
});
let replacementShapeCount = 0;
for (let si = 0; si < officialShapes.length; si++) {
  const shape = officialShapes[si];
  const types = pointTypesByFaceName.get(shape.name);
  if (!types) continue;
  replacementShapeCount++;
  const near = [shape.bbox[0] - 1, shape.bbox[1] - 1, shape.bbox[2] + 1, shape.bbox[3] + 1];
  for (const t of types) for (const oi of pointGridByType[t].queryBBox(near)) {
    if (replacedPoint[oi]) continue;
    const point = obstacles[oi];
    if (distancePointToMulti(point.x, point.y, shape.multi) <= 1.0) {
      replacedPoint[oi] = 1;
      pointReplacedCounts[t]++;
    }
  }
  if (replacementShapeCount % 5000 === 0) console.log(`  face-to-point deduplication: ${replacementShapeCount} matching shapes`);
}
const remainingPoints = obstacles.filter((_, i) => !replacedPoint[i]);
obstacles.length = 0;
for (const point of remainingPoints) obstacles.push(point);
console.log(`point fallbacks replaced by faces: ${pointReplacedCounts.map((n, i) => `${['pole', 'lamp', 'hydrant', 'bus stop', 'tree'][i]} ${n}/${pointOriginalCounts[i]} (invalid/outside ${invalidPointCounts[i]})`).join('、')}｜fallback points left ${obstacles.length}`);

// Obstacle → polygon: counts when within the polygon expanded by 1.0 m.
// The same 1.0 m association decides which obstacles a polygon "has", and those same obstacles
// are the ones whose alongside-clearance is measured for the polygon's passable width.
console.log(`matching ${obstacles.length} obstacles to polygons (1.0 m buffer) …`);
{
  // Small cells keep point-to-polygon candidate lists short in dense central districts.
  const grid = new Grid(25);
  sw.forEach((s, i) => grid.insertBBox([s.bbox[0] - 1, s.bbox[1] - 1, s.bbox[2] + 1, s.bbox[3] + 1], i));
  for (let oi = 0; oi < obstacles.length; oi++) {
    const o = obstacles[oi];
    for (const i of grid.at(o.x, o.y)) {
      const s = sw[i];
      const b = s.bbox;
      if (o.x < b[0] - 1 || o.x > b[2] + 1 || o.y < b[1] - 1 || o.y > b[3] + 1) continue;
      if (distToMulti(o.x, o.y, s.multi) <= 1.0) { s.obs[o.t]++; s.obsAt.push(o); }
    }
    if ((oi + 1) % 50000 === 0) console.log(`  point-to-sidewalk matching: ${oi + 1}/${obstacles.length}`);
  }
  let pairs = 0, intersectingFeatures = 0, matchedFeatures = 0;
  for (let shapeIndex = 0; shapeIndex < officialShapes.length; shapeIndex++) {
    const shape = officialShapes[shapeIndex];
    let matched = false, intersects = false;
    const candidates = grid.queryBBox([shape.bbox[0] - 1, shape.bbox[1] - 1, shape.bbox[2] + 1, shape.bbox[3] + 1]);
    for (const i of candidates) {
      const s = sw[i];
      if (shape.bbox[0] > s.bbox[2] + 1 || shape.bbox[2] < s.bbox[0] - 1 || shape.bbox[1] > s.bbox[3] + 1 || shape.bbox[3] < s.bbox[1] - 1) continue;
      const distance = distanceBetweenMulti(shape.multi, s.multi);
      if (distance > 1.0) continue;
      matched = true; pairs++; s.shapeAt.push(shape); s.obs[5]++;
      if (distance === 0) intersects = true;
    }
    if (matched) matchedFeatures++;
    if (intersects) intersectingFeatures++;
    if ((shapeIndex + 1) % 10000 === 0) console.log(`  face-to-sidewalk matching: ${shapeIndex + 1}/${officialShapes.length}`);
  }
  console.log(`  official faces: ${matchedFeatures} match sidewalk, ${intersectingFeatures} intersect, ${pairs} sidewalk-feature pairs`);
}

// ---------- 2b. 障礙物旁邊剩下的可通行寬度 ----------
// 每個有固定障礙物的多邊形，取「所有障礙物中最窄的那個可通行寬度」（公尺，小數 2 位）。
// 沒有障礙物 → null。幾何細節與判定都在 src/route/judge.mjs（build 與執行期共用同一個函式）。
console.log('clear width beside each fixed obstacle …');
const passableW = new Array(sw.length).fill(null);
const footprintEvidence = new Array(sw.length).fill(null);
const passableSource = new Array(sw.length).fill(null);
{
  const t0 = Date.now();
  sw.forEach((s, i) => {
    const pointWidth = polygonPassableWidth(s.multi, s.obsAt);
    const faces = footprintPassableWidth(s.multi, s.shapeAt);
    const combined = combineClearances(pointWidth, faces);
    passableW[i] = combined.passableM;
    passableSource[i] = combined.source;
    if (combined.footprint) footprintEvidence[i] = compactFootprintWitness(combined.footprint, s.w);
    if ((i + 1) % 1000 === 0) console.log(`  footprint clearance: ${i + 1}/${sw.length}`);
  });
  console.log(`  polygons with point or face obstacles: ${sw.filter((s) => obstacleTotal(s.obs) > 0).length}`);
  console.log(`  polygons with actual face bottleneck: ${footprintEvidence.filter(Boolean).length} (${Date.now() - t0} ms)`);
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
  else if (e.type === 'way' && e.tags?.highway) ways.push({ nodes: e.nodes, name: htmlDecode(e.tags.name), hw: e.tags.highway, cls: highwayClass(e.tags.highway), maxspeed: e.tags.maxspeed ?? '' });
}
console.log(`  ${osmNodes.size} nodes, ${ways.length} ways`);

// edges between consecutive way nodes; shared OSM nodes give the topology
const nodeIdx = new Map(); // osmId → our index
const nodesT = []; // [x, y]
const degree = [];
const edges = []; // { a, b, name, len, stairs, hw, maxspeed }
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
    edges.push({ a, b, name: w.name, len, stairs, hw: w.hw, cls: w.cls, maxspeed: w.maxspeed });
    degree[a]++; degree[b]++;
  }
}
console.log(`  ${nodesT.length} graph nodes, ${edges.length} edges (${edges.filter((e) => e.stairs).length} stairs)`);
{
  const byClass = { [EDGE_CLASS.WALK]: 0, [EDGE_CLASS.LANE]: 0, [EDGE_CLASS.ARTERIAL]: 0 };
  for (const e of edges) byClass[e.cls]++;
  console.log(`  road class: walk ${byClass[EDGE_CLASS.WALK].toLocaleString('en-US')} (footway/path/pedestrian/steps), lane ${byClass[EDGE_CLASS.LANE].toLocaleString('en-US')} (residential/living_street/unclassified), arterial ${byClass[EDGE_CLASS.ARTERIAL].toLocaleString('en-US')} (tertiary/secondary/primary + _link)`);
}

// ---------- 5. edge ↔ sidewalk (midpoint probes 1–12 m each side, min clear width wins) ----------
// 第 4 個改動（probe 6 → 12 m）：兩側人行道常常不在路緣 6 m 內（明德路的西側人行道在 7.0–7.5 m），
// 6 m 會只對到一側、把「只有一側不合格」誤判成「兩側都不合格 → 要下車道」。放寬到 12 m 後，
// 這裡同時把 6 m 與 12 m 各印一組核對數字：對到多邊形的邊數，以及「對到的多邊形道路名（sw.road）
// 與邊的 OSM name 都非空、而且不同」的邊數。12 m 的不一致比例比 6 m 高超過 2 個百分點就停手。
console.log('matching edges to sidewalk polygons …');
const PROBE_6_M = 6, PROBE_M = 12;
{
  const grid = new Grid(100);
  sw.forEach((s, i) => grid.insertBBox(s.bbox, i));
  /** 對一條邊的左右兩側各探測 1…maxOff m，回傳 { L, R }（多邊形索引，找不到 = -1）。淨寬最小者勝。 */
  function matchSides(e, maxOff) {
    const [ax, ay] = nodesT[e.a], [bx, by] = nodesT[e.b];
    const mx = (ax + bx) / 2, my = (ay + by) / 2;
    const ux = (bx - ax) / e.len, uy = (by - ay) / e.len;
    const nx = -uy, ny = ux; // left normal (CCW)
    const out = { L: -1, R: -1 };
    for (const side of [1, -1]) {
      let best = -1;
      for (let off = 1; off <= maxOff; off++) {
        const px = mx + nx * side * off, py = my + ny * side * off;
        for (const i of grid.at(px, py)) {
          const s = sw[i];
          const b = s.bbox;
          if (px < b[0] || px > b[2] || py < b[1] || py > b[3]) continue;
          if (!pointInMulti(px, py, s.multi)) continue;
          if (best < 0 || s.w < sw[best].w) best = i;
        }
      }
      if (side === 1) out.L = best; else out.R = best;
    }
    return out;
  }
  // 實際存進圖檔的是 12 m 的結果（第 4 個改動）。
  for (const e of edges) {
    const m = matchSides(e, PROBE_M);
    e.L = m.L; e.R = m.R;
  }
  // 同一個探測器各跑 6 m 與 12 m 一次，核對放寬有沒有把邊對到隔壁道路的多邊形。
  // 「不一致」只算「邊有名字、多邊形也有名字、而且兩個名字不同」；任一邊沒名字的不列入分母。
  function probeStats(maxOff) {
    let matched = 0, named = 0, mismatch = 0;
    for (const e of edges) {
      const m = matchSides(e, maxOff);
      const idx = [m.L, m.R].filter((i) => i >= 0);
      if (idx.length) matched++;
      if (!e.name) continue; // 邊沒有 OSM name → 不算
      for (const i of idx) {
        const roadName = sw[i].road;
        if (!roadName) continue; // 多邊形沒有道路名 → 不算
        named++;
        if (roadName !== e.name) mismatch++;
      }
    }
    return { matched, named, mismatch };
  }
  const s6 = probeStats(PROBE_6_M), s12 = probeStats(PROBE_M);
  const rate = (s) => (s.named ? (s.mismatch / s.named) * 100 : 0);
  const pct = (x) => `${x.toFixed(2)}%`;
  console.log(`  probe 6 m : matched ${s6.matched.toLocaleString('en-US')} edges (${((s6.matched / edges.length) * 100).toFixed(1)}%), named pairs ${s6.named.toLocaleString('en-US')}, name mismatch ${s6.mismatch.toLocaleString('en-US')} (${pct(rate(s6))})`);
  console.log(`  probe 12 m: matched ${s12.matched.toLocaleString('en-US')} edges (${((s12.matched / edges.length) * 100).toFixed(1)}%), named pairs ${s12.named.toLocaleString('en-US')}, name mismatch ${s12.mismatch.toLocaleString('en-US')} (${pct(rate(s12))})`);
  console.log(`  mismatch delta (12 m − 6 m): ${pct(rate(s12) - rate(s6))} pp (guard: more than +2.00 pp → stop, do not commit)`);
  if (rate(s12) - rate(s6) > 2) {
    console.error('  !! 12 m probe name mismatch exceeds 6 m by more than 2 pp — the wider probe is picking up neighbouring roads. Stopping; not committing.');
    process.exit(2);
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

// 「兩側人行道都不合格或沒資料」的判定跟椅寬有關，所以統計用一個固定的參考椅寬（Leon 0.62 m，
// 也就是預設輪椅）。真正的路線判定在執行期用實際椅寬重算，這裡只為了建檔統計與可重現的報表。
const REF_CHAIR_W = 0.62;
const NG_OR_NODATA = new Set(['NG', 'NO_DATA']);
/** 一個多邊形的固定障礙物總數（電桿＋路燈＋消防栓＋公車站牌＋行道樹）。p 是 null 不代表沒有障礙物。 */
const obsTotalOf = (s) => obstacleTotal(s.obs);
/** 跟執行期同一個判定，用參考椅寬。 */
const sidewalkVerdict = (i) => judgeSidewalk({ w: sw[i].w, o: sw[i].obs, p: passableW[i] }, REF_CHAIR_W).key;
/** 這條邊兩側的人行道是不是都走不了（都 NG 或都 NO_DATA，或根本沒匹配到側面）。
 *  只對有車道的邊成立：步行路（footway／path／pedestrian）沒有車道可下，兩側沒多邊形是 NO_DATA。 */
function sidesAllBad(e) {
  if (e.stairs) return false;
  if (e.cls === EDGE_CLASS.WALK) return false;
  const idx = [e.L, e.R].filter((i) => i >= 0);
  if (!idx.length) return true; // 兩側都沒有普查資料 → 只能下車道
  return idx.every((i) => NG_OR_NODATA.has(sidewalkVerdict(i)));
}

// ---------- 6b. 交通事故（112–114 年）→ 每條邊的車道風險屬性 ----------
// 每筆事故在原始 CSV 是一位當事者，所以事故數要用（年月日時分＋肇事地點＋座標）去重。
// 邊 30 m 內的事故列，取速限眾數當這條邊的速限；密度是近三年事故數 ÷ 邊長（每 100 m）。
console.log('交通事故（112–114 年）…');
const ACC_FILES = [['a1_112.csv', 112], ['a1_113.csv', 113], ['a1_114.csv', 114]];
const accidents = []; // { year, sp, ped, t: [x, y] TWD97 }
const accByKey = new Map();
let accRows = 0, accRowsUsable = 0;
for (const [file, year] of ACC_FILES) {
  const text = readFileSync(RAW + file, 'utf8').replace(/^\uFEFF/, '');
  const lines = text.split('\n');
  const hdr = lines[0].trim().split(',');
  const col = (n) => hdr.indexOf(n);
  const I = { m: col('發生月'), d: col('發生日'), h: col('發生時-Hours'), mi: col('發生分'), place: col('肇事地點'), sp: col('速限-速度限制'), veh: col('車種'), X: col('座標-X'), Y: col('座標-Y') };
  const addRow = (f) => {
    accRows++;
    const wx = +f[I.X], wy = +f[I.Y];
    if (!wx || !wy || wx < 120 || wx > 123 || wy < 24 || wy > 26) return null; // 座標不在臺北，略過
    accRowsUsable++;
    return { key: `${year}|${f[I.m]}|${f[I.d]}|${f[I.h]}|${f[I.mi]}|${f[I.place]}|${wx}|${wy}`, sp: +f[I.sp] || 0, wgs: [wx, wy] };
  };
  for (let i = 1; i < lines.length; i++) {
    const f = lines[i].trim().split(',');
    if (f.length !== hdr.length) continue;
    const r = addRow(f);
    if (!r) continue;
    let a = accByKey.get(r.key);
    if (!a) { a = { ...r, ped: false }; accByKey.set(r.key, a); accidents.push(a); }
    if (f[I.veh] === 'H01') a.ped = true; // 行人當事者
  }
}
for (const a of accidents) { const [x, y] = toTWD97(a.wgs[0], a.wgs[1]); a.t = [x, y]; }
console.log(`  事故列 ${accRows.toLocaleString('en-US')} 筆（去重前），可用座標 ${accRowsUsable.toLocaleString('en-US')} 筆`);
console.log(`  去重後事故 ${accidents.length.toLocaleString('en-US')} 件，其中含行人 ${accidents.filter((a) => a.ped).length.toLocaleString('en-US')} 件`);

// 事故只指派給「30 m 內距離最近的一條車道邊」（等級 1／2）。步行路與樓梯不收事故。
// 舊版用「30 m 內所有邊」，路口一件事故會被每一條接到路口的邊重複算一次，密度因此虛高。
const laneEdges = edges.map((e, gi) => ({ e, gi })).filter(({ e }) => e.cls !== EDGE_CLASS.WALK && !e.stairs); // 事故只可能落在這些邊上
const laneGeom = laneEdges.map(({ e }) => ({ a: nodesT[e.a], b: nodesT[e.b], cls: e.cls }));
// 車道邊格網：每條車道邊的 bbox 外擴 30 m 塞進 30 m 格網；事故查自己那格與鄰格，就能拿到所有
// 「可能」在 30 m 內的車道邊。真正的距離比較與「同距取小索引」由 nearestLaneEdge 決定。
const laneGrid = new Grid(ACCIDENT_RADIUS_M);
laneEdges.forEach(({ e }, i) => {
  const [ax, ay] = nodesT[e.a], [bx, by] = nodesT[e.b];
  laneGrid.insertBBox([Math.min(ax, bx) - ACCIDENT_RADIUS_M, Math.min(ay, by) - ACCIDENT_RADIUS_M,
    Math.max(ax, bx) + ACCIDENT_RADIUS_M, Math.max(ay, by) + ACCIDENT_RADIUS_M], i);
});

const accidentEdge = new Int32Array(accidents.length).fill(-1); // 事故索引 → 邊索引（-1 = 丟掉）
let assignedCount = 0, droppedCount = 0;
{
  const t0 = Date.now();
  for (let i = 0; i < accidents.length; i++) {
    const [px, py] = accidents[i].t;
    const cx = Math.floor(px / ACCIDENT_RADIUS_M), cy = Math.floor(py / ACCIDENT_RADIUS_M);
    const cand = new Set();
    for (let u = cx - 1; u <= cx + 1; u++) for (let v = cy - 1; v <= cy + 1; v++) {
      for (const li of laneGrid.atCell(u, v)) cand.add(li);
    }
    // 依車道邊索引遞增排序：nearestLaneEdge 同距取較小索引，這個順序讓它等於「較小的全域邊索引」。
    const candIdx = [...cand].sort((x, y) => x - y);
    const pick = nearestLaneEdge(px, py, candIdx.map((li) => laneGeom[li]));
    if (pick < 0) { droppedCount++; continue; } // 30 m 內沒有車道邊
    accidentEdge[i] = laneEdges[candIdx[pick]].gi;
    assignedCount++;
  }
  console.log(`  指派用時 ${Date.now() - t0} ms`);
}

for (const e of edges) { e.accidentCount = 0; e.pedAccidents = 0; }
for (let i = 0; i < accidents.length; i++) {
  const gi = accidentEdge[i];
  if (gi < 0) continue;
  edges[gi].accidentCount++;
  if (accidents[i].ped) edges[gi].pedAccidents++;
}

const parseSpeed = (v) => { const m = String(v ?? '').match(/(\d{2,3})/); return m ? +m[1] : 0; };
const DEFAULT_SPEED = (hw) => (hw === 'residential' || hw === 'living_street' ? 30 : 50);
/** 眾數；同票時取較高的速限（保守）。 */
function modalSpeed(vals) {
  const c = new Map(); let best = 0, bestN = 0;
  for (const v of vals) { const n = (c.get(v) ?? 0) + 1; c.set(v, n); if (n > bestN || (n === bestN && v > best)) { bestN = n; best = v; } }
  return best;
}

// 每條邊的密度（每 100 m、近三年；分母下限 30 m，理由見 densityOf）。步行路與樓梯不收事故 → 密度 0。
for (const { e } of laneEdges) e.accidentDensity = densityOf(e.accidentCount, e.len);
for (const e of edges) if (e.cls === EDGE_CLASS.WALK || e.stairs) e.accidentDensity = 0;

// 指派到每條邊的事故速限（這條邊速限眾數的來源）。
const speedOfAssigned = new Map();
for (let i = 0; i < accidents.length; i++) {
  const gi = accidentEdge[i];
  if (gi < 0) continue;
  if (!speedOfAssigned.has(gi)) speedOfAssigned.set(gi, []);
  speedOfAssigned.get(gi).push(accidents[i].sp);
}

const speedSources = { accident: 0, osm: 0, default: 0 };
let edgesWithAccident = 0, edgesPedAccident = 0;
const densities = []; // 全部車道邊（等級 1／2）的密度
const densitiesWithAccident = []; // 等級 1／2 且至少 1 件事故的邊（用來定高密度門檻）
for (let gi = 0; gi < edges.length; gi++) {
  const e = edges[gi];
  if (e.accidentCount) edgesWithAccident++;
  if (e.pedAccidents) edgesPedAccident++;
  // 速限：指派到這條邊的事故速限眾數 → OSM maxspeed → 等級預設。
  const sp = modalSpeed((speedOfAssigned.get(gi) ?? []).filter((v) => v));
  if (sp) { e.speedLimit = sp; e.speedSource = 'accident'; }
  else {
    const osmSpeed = parseSpeed(e.maxspeed);
    if (osmSpeed) { e.speedLimit = osmSpeed; e.speedSource = 'osm'; }
    else { e.speedLimit = DEFAULT_SPEED(e.hw); e.speedSource = 'default'; }
  }
  speedSources[e.speedSource]++;
}
for (const { e } of laneEdges) {
  densities.push(e.accidentDensity);
  if (e.accidentCount > 0) densitiesWithAccident.push(e.accidentDensity);
}

// 高密度門檻：從實際分布算，不寫死（等級 1／2 且至少有 1 件事故的邊的密度 p90，取到小數 1 位）。
const highDensity = densityP90(densitiesWithAccident);

// 下車道判定：只有「有車道（等級 1／2）」且兩側人行道都不合格或沒資料的邊才算。
let downToRoadCount = 0, roadCautionCount = 0, lastResortCount = 0;
for (const e of edges) {
  const bad = sidesAllBad(e);
  e.downToRoad = bad;
  e.roadVerdict = bad ? downToRoadVerdict(e, highDensity).key : null;
  if (bad) {
    downToRoadCount++;
    if (e.roadVerdict === 'LAST_RESORT') lastResortCount++; else roadCautionCount++;
  }
}

const pct = densityPercentiles(densities);
console.log(`  事故：去重後 ${accidents.length.toLocaleString('en-US')} 件，指派到車道邊 ${assignedCount.toLocaleString('en-US')} 件，30 m 內沒有車道邊而丟掉 ${droppedCount.toLocaleString('en-US')} 件`);
console.log(`  密度（每 100 m、近三年事故，全部車道邊）p50 ${pct.p50}／p90 ${pct.p90}／p99 ${pct.p99}`);
console.log(`  高密度門檻（等級 1／2 且有事故的邊的密度 p90，小數 1 位）meta.highDensity = ${highDensity}`);
console.log(`  有事故的邊 ${edgesWithAccident.toLocaleString('en-US')}（${((edgesWithAccident / edges.length) * 100).toFixed(1)}%），有行人事故的邊 ${edgesPedAccident.toLocaleString('en-US')}`);
console.log(`  速限來源：事故 ${speedSources.accident}（${((speedSources.accident / edges.length) * 100).toFixed(1)}%）／OSM ${speedSources.osm}／預設 ${speedSources.default}`);
console.log(`  下車道邊數 ${downToRoadCount.toLocaleString('en-US')}（${((downToRoadCount / edges.length) * 100).toFixed(1)}%）：ROAD_CAUTION ${roadCautionCount.toLocaleString('en-US')}（${((roadCautionCount / edges.length) * 100).toFixed(1)}%）、LAST_RESORT ${lastResortCount.toLocaleString('en-US')}（${((lastResortCount / edges.length) * 100).toFixed(1)}%）`);

// ---------- 6c. 障礙物旁可通行寬度的報表（Jason 2026-09-22 混合規則） ----------
// 混合規則：先照舊規則判淨寬（CAUTION 區間有障礙物 → NG），再用 m = min(p, C) 判一次，
// 取兩者較差。可通行寬度只能降級、不能升級。
// 上一輪（commit 6029cad，本 repo 歷史）的全市數字只當對照，不用來調任何門檻或障礙物寬度。
const PREV_ROUND = { commit: '6029cad', edges: 261192, edgesDownToRoad: 56671, edgesLastResort: 30589 };

/** 取百分位（升冪取位，與 build 內其他百分位一致）。 */
const percentile = (values, p) => {
  if (!values.length) return 0;
  const a = [...values].sort((x, y) => x - y);
  return a[Math.min(a.length - 1, Math.floor(p * a.length))];
};
const verdictRank = { OK: 0, NO_DATA: 1, CAUTION: 2, NG: 3 };

console.log('\n=== 1. 有障礙物的多邊形與可通行寬度分布 ===');
{
  const withObs = sw.filter((s) => obsTotalOf(s) > 0);
  const idxWithObs = sw.map((s, i) => i).filter((i) => passableW[i] != null);
  const widths = idxWithObs.map((i) => passableW[i]);
  const q = (p) => percentile(widths, p).toFixed(2);
  console.log(`有固定障礙物的多邊形：${withObs.length} / ${sw.length}（${((withObs.length / sw.length) * 100).toFixed(1)}%）`);
  console.log(`其中有量到可通行寬度的：${idxWithObs.length}（${withObs.length - idxWithObs.length} 個障礙物在多邊形外、量不出來 → p 是 null）`);
  console.log(`可通行寬度 p10 ${q(0.1)} m／p50 ${q(0.5)} m／p90 ${q(0.9)} m`);
  const below = widths.filter((x) => x < REF_CHAIR_W + NG_MARGIN).length;
  console.log(`可通行寬度 < W+${NG_MARGIN}（Leon ${REF_CHAIR_W} m）的多邊形：${below}（${((below / widths.length) * 100).toFixed(1)}%）`);
  const wider = sw.filter((s, i) => passableW[i] != null && s.w != null && passableW[i] > s.w).length;
  console.log(`可通行寬度 > 淨寬的多邊形：${wider} / ${idxWithObs.length}（${((wider / idxWithObs.length) * 100).toFixed(1)}%）← 多邊形是總寬、SWW_WTH 是淨寬，所以只能降級`);
}

console.log('\n=== 2. 判定改變的多邊形（舊 → 新） ===');
{
  const changes = new Map();
  const oldRank = { OK: 0, NO_DATA: 1, CAUTION: 2, NG: 3 };
  let upgrades = 0, downgrades = 0, unchanged = 0;
  const rows = [];
  sw.forEach((s, i) => {
    if (s.w == null) return;
    const previous = PREVIOUS_SIDEWALKS.get(s.id);
    const oldV = previous ? judgeSidewalk(previous, REF_CHAIR_W).key : 'NO_DATA';
    const newV = judgeSegment(s.w, obsTotalOf(s), REF_CHAIR_W, passableW[i]).key;
    if (oldRank[newV] < oldRank[oldV]) upgrades++;
    else if (oldRank[newV] > oldRank[oldV]) downgrades++;
    else unchanged++;
    if (oldV === newV) return;
    const k = `${oldV}→${newV}`;
    changes.set(k, (changes.get(k) ?? 0) + 1);
    rows.push({ id: s.id, oldV, newV, width: s.w, old: previous, counts: s.obs, p: passableW[i], source: passableSource[i], footprint: footprintEvidence[i] });
  });
  const total = [...changes.values()].reduce((a, b) => a + b, 0);
  console.log(`判定改變的多邊形：${total} / ${sw.length}（${((total / sw.length) * 100).toFixed(1)}%）｜升級 ${upgrades}、降級 ${downgrades}、不變 ${unchanged}`);
  for (const [k, n] of [...changes.entries()].sort((a, b) => b[1] - a[1])) console.log(`  ${k}：${n}`);
  if (!total) console.log('  （無）');
  for (const row of rows) console.log(`  ${row.id} ${row.oldV}→${row.newV}｜淨寬 ${row.width} m｜舊點/可通行 ${JSON.stringify(row.old?.o ?? [])}/${row.old?.p ?? null} m｜新點 ${JSON.stringify(row.counts.slice(0, 5))}、面 ${row.counts[5]}｜新可通行 ${row.p} m（${row.source ?? '未量得'}）`);
  if (upgrades !== 0) {
    console.error(`\n!! 停止：新 footprint 將 ${upgrades} 塊人行道從現有判定升級。只能維持或降級，不調參數掩蓋，停止且不寫圖檔。`);
    process.exit(3);
  }
}

console.log('\n=== 3. 全市下車道／LAST_RESORT 邊數與比例（本輪 vs 上一輪 6029cad） ===');
{
  const fmt = (n, d) => `${n.toLocaleString('en-US')}（${((n / d) * 100).toFixed(2)}%）`;
  console.log(`本輪      ：${edges.length} 條邊，下車道 ${fmt(downToRoadCount, edges.length)}，LAST_RESORT ${fmt(lastResortCount, edges.length)}（ROAD_CAUTION ${roadCautionCount.toLocaleString('en-US')}）`);
  console.log(`上一輪    ：${PREV_ROUND.edges} 條邊（commit ${PREV_ROUND.commit}），下車道 ${fmt(PREV_ROUND.edgesDownToRoad, PREV_ROUND.edges)}，LAST_RESORT ${fmt(PREV_ROUND.edgesLastResort, PREV_ROUND.edges)}`);
  console.log(`差異      ：下車道 ${(downToRoadCount - PREV_ROUND.edgesDownToRoad).toLocaleString('en-US')} 條，LAST_RESORT ${(lastResortCount - PREV_ROUND.edgesLastResort).toLocaleString('en-US')} 條（${(((lastResortCount / edges.length) - (PREV_ROUND.edgesLastResort / PREV_ROUND.edges)) * 100).toFixed(2)} 個百分點）`);
}

console.log('\n=== 4. 對照表（只印出，不用來調參數、也不寫成測試） ===');
{
  // Jason 實地判定：僅供對照顯示，程式中任何計算都不讀這張表。
  const JASON_FIELD = {
    BT3958026: 'CAUTION（過電桿要小心，過得去）',
    BT3958013: 'NG（幾乎不能用）',
    BT3958010: 'NG',
    '111E0065': 'NG',
    '111E0067': '（無）',
    BT3857027: 'CAUTION',
    BT3857038: '（無）',
    BT3958032: 'NG（下車道，到斜坡道再上來）',
    BT3958033: 'NG（下車道，到斜坡道再上來）',
    BT3958024: 'NG（樹穴旁邊過不去，2026-09-27）',
  };
  const OBS_NAMES = ['電桿', '路燈', '消防栓', '公車站牌', '行道樹 fallback', '官方面圖'];
  const rows = [];
  for (const id of Object.keys(JASON_FIELD)) {
    sw.forEach((s, i) => {
      if (s.id !== id) return;
      const kinds = s.obs.map((n, k) => (n ? `${OBS_NAMES[k]}×${n}` : '')).filter(Boolean).join('＋') || '無';
      rows.push({
        id: s.id, dir: s.dir, w: s.w, kinds, obs: obsTotalOf(s),
        pass: passableW[i],
        old: PREVIOUS_SIDEWALKS.has(s.id) ? judgeSidewalk(PREVIOUS_SIDEWALKS.get(s.id), REF_CHAIR_W).key : 'NO_DATA',
        now: judgeSegment(s.w, obsTotalOf(s), REF_CHAIR_W, passableW[i]).key,
        field: JASON_FIELD[id],
      });
    });
  }
  const pad = (v, n) => String(v ?? '－').padEnd(n, ' ');
  console.log(`  ${pad('polygonId', 11)} ${pad('側別', 5)} ${pad('淨寬', 7)} ${pad('障礙物', 16)} ${pad('障礙數', 7)} ${pad('可通行寬', 9)} ${pad('舊判定', 8)} ${pad('新判定', 8)} Jason 實地判定`);
  for (const r of rows) {
    console.log(`  ${pad(r.id, 11)} ${pad(r.dir, 5)} ${pad(r.w, 7)} ${pad(r.kinds, 16)} ${pad(r.obs, 7)} ${pad(r.pass, 9)} ${pad(r.old, 8)} ${pad(r.now, 8)} ${r.field}`);
  }
  if (!rows.length) console.log('  （這幾個 polygonId 都不在圖上）');
}

console.log('\n=== 5. 行道樹（參考椅寬 Leon 0.62 m） ===');
{
  const tally = (f) => { const m = {}; sw.forEach((s, i) => { const k = f(i); m[k] = (m[k] ?? 0) + 1; }); return m; };
  const fmt = (m) => Object.entries(m).sort().map(([k, v]) => `${k} ${v}`).join('、');
  const withoutTrees = (i) => {
    const s = sw[i];
    if (!s.obs[4] && !s.shapeAt.some((o) => o.kind === 'treePit')) return judgeSidewalk({ w: s.w, o: s.obs, p: passableW[i] }, REF_CHAIR_W).key;
    const rest = s.obsAt.filter((o) => o.t !== 4);
    const restShapes = s.shapeAt.filter((o) => o.kind !== 'treePit');
    const otherCount = s.obs.slice(0, 4).reduce((a, b) => a + b, 0) + restShapes.length;
    const pointM = polygonPassableWidth(s.multi, rest);
    const faceM = footprintPassableWidth(s.multi, restShapes);
    const combined = combineClearances(pointM, faceM);
    return judgeSegment(s.w, otherCount, REF_CHAIR_W, combined.passableM).key;
  };
  console.log(`行道樹原始點 ${rawTreeCount}；由樹穴面圖替代 ${pointReplacedCounts[4]} 點；fallback 剩餘 ${obstacles.filter((o) => o.t === 4).length} 點`);
  console.log(`有樹穴或樹穴 fallback 的多邊形：${sw.filter((s) => s.obs[4] > 0 || s.shapeAt.some((o) => o.kind === 'treePit')).length} / ${sw.length}`);
  console.log(`不算行道樹：${fmt(tally(withoutTrees))}`);
  console.log(`算行道樹  ：${fmt(tally(sidewalkVerdict))}`);
}

// ---------- 6d. 停止條件 ----------
{
  const withObs = sw.map((s, i) => i).filter((i) => passableW[i] != null).map((i) => passableW[i]);
  const p50 = withObs.length ? percentile(withObs, 0.5) : 0;
  const lrRate = (lastResortCount / edges.length) * 100;
  if (lrRate > 15) {
    console.error(`\n!! 停止：LAST_RESORT 比例 ${lrRate.toFixed(2)}% 超過 15%（${lastResortCount} / ${edges.length}）。不調門檻、不改障礙物寬度，停手回報。`);
    process.exit(3);
  }
  if (p50 < 0.5) {
    console.error(`\n!! 停止：可通行寬度 p50 ${p50.toFixed(2)} m 低於 0.5 m，座標誤差大到算不準。不調參數，停手回報。`);
    console.error(`   分布：p10 ${percentile(withObs, 0.1).toFixed(2)}／p25 ${percentile(withObs, 0.25).toFixed(2)}／p50 ${p50.toFixed(2)}／p75 ${percentile(withObs, 0.75).toFixed(2)}／p90 ${percentile(withObs, 0.9).toFixed(2)}`);
    process.exit(3);
  }
  console.log(`\n停止條件檢查：LAST_RESORT ${lrRate.toFixed(2)}%（門檻 15%）OK、可通行寬度 p50 ${p50.toFixed(2)} m（門檻 0.5 m）OK。`);
}
// ---------- 7. emit ----------
const names = []; const nameIdx = new Map();
const ni = (s) => {
  if (!s) return -1;
  if (!nameIdx.has(s)) { nameIdx.set(s, names.length); names.push(s); }
  return nameIdx.get(s);
};
const swOut = sw.map((s, i) => ({ i: s.id, r: ni(s.road), d: s.dir, ps: ni(s.ps), pe: ni(s.pe), w: s.w, o: s.obs, p: passableW[i], g: footprintEvidence[i] ?? undefined }));
// 節點：公寸差分字串（見 src/route/graph.mjs decodeNodes），比 [[lat,lng],…] 小 3 倍。
// 差分是與前一個節點的差，直接累加，不會因為順序而有誤差累積（整數運算）。
const nodesOut = (() => {
  const parts = [];
  let px = 0, py = 0;
  nodesT.forEach(([x, y], i) => {
    const dx = Math.round(x * 10), dy = Math.round(y * 10);
    if (i === 0) parts.push(String(dx), String(dy));
    else parts.push(String(dx - px), String(dy - py));
    px = dx; py = dy;
  });
  return parts.join(',');
})();
// 全部斜坡道座標依原始資料順序，以 EPSG:3826 公寸差分字串保存。
const rampPtsOut = (() => {
  const parts = [];
  let px = 0, py = 0;
  ramps.forEach(([x, y], i) => {
    const dx = Math.round(x * 10), dy = Math.round(y * 10);
    if (i === 0) parts.push(String(dx), String(dy));
    else parts.push(String(dx - px), String(dy - py));
    px = dx; py = dy;
  });
  return parts.join(',');
})();
// 第 5 欄 flags：bit0 = 樓梯，bit1–2 = 道路等級碼（0 步行路／1 巷道／2 幹道），見 road-risk.mjs EDGE_CLASS。
const edgesOut = edges.map((e) => [e.a, e.b, ni(e.name), +e.len.toFixed(1), (e.cls << 1) | (e.stairs ? 1 : 0), e.L, e.R,
  packRisk(e.speedLimit, e.speedSource, e.accidentCount, e.pedAccidents)]);

const matched = edges.filter((e) => e.L >= 0 || e.R >= 0).length;
const both = edges.filter((e) => e.L >= 0 && e.R >= 0).length;
const out = {
  meta: {
    crs: 'WGS84 (nodes); matching done in EPSG:3826',
    counts: { sidewalks: sw.length, nodes: nodesT.length, edges: edges.length, accidents: accidents.length, ramps: ramps.length,
      trees: rawTreeCount, treeFallbacks: obstacles.filter((o) => o.t === 4).length,
      treePointsReplacedByPitFaces: pointReplacedCounts[4], officialFaceFeatures: officialShapes.length,
      sidewalksWithTree: sw.filter((s) => s.obs[4] > 0 || s.shapeAt.some((o) => o.kind === 'treePit')).length,
      sidewalksWithOfficialFaces: sw.filter((s) => s.shapeAt.length).length,
      sidewalksWithFootprintEvidence: footprintEvidence.filter(Boolean).length },
    footprints: {
      version: 1, associationBufferM: 1, includedCount: officialShapes.length,
      sourceFeatureCounts: faceSourceCounts,
      includedNameCounts: Object.fromEntries([...includedCountsByName.entries()].sort((a, b) => a[0].localeCompare(b[0], 'zh-Hant'))),
      excludedNames: [...faceNameCounts.keys()].filter((name) => !includedFaceNames.has(name)).sort((a, b) => a.localeCompare(b, 'zh-Hant')),
      pointFallbacksReplacedByType: { pole: pointReplacedCounts[0], lamp: pointReplacedCounts[1], hydrant: pointReplacedCounts[2], busStop: pointReplacedCounts[3], tree: pointReplacedCounts[4] },
      invalidPointCoordinatesByType: { pole: invalidPointCounts[0], lamp: invalidPointCounts[1], hydrant: invalidPointCounts[2], busStop: invalidPointCounts[3], tree: invalidPointCounts[4] },
    },
    roadRisk: {
      years: ACCIDENT_YEARS, radiusM: ACCIDENT_RADIUS_M, highDensity,
      referenceChairWidthM: REF_CHAIR_W,
      densityPercentiles: pct,
      densityAllEdges: pct,
      speedSources,
      edgesWithAccident, edgesPedAccident, edgesDownToRoad: downToRoadCount,
      edgesRoadCaution: roadCautionCount, edgesLastResort: lastResortCount,
      accidentsAssigned: assignedCount, accidentsDropped: droppedCount,
    },
    sources: Object.fromEntries(['tpe_sidewalk_range.json', 'tpe_ramp.json', 'taipower_poles_all.csv', 'taipei_lights.json', 'TaipeiTree.csv', 'tpe_treepit.json', 'tpe_sidewalk_boxes.json', 'tpe_sidewalk_other.json', 'tpe_fire_hydrants.csv', 'busstop.zip', 'osm_taipei_walk.json', 'a1_112.csv', 'a1_113.csv', 'a1_114.csv']
      .map((f) => [f, createHash('sha256').update(readFileSync(RAW + f)).digest('hex')])),
  },
  names,
  sw: swOut,
  nodes: nodesOut,
  rampPts: rampPtsOut,
  ramps: nodeRamp.join(''), // 每節點一位數字：0 非路口、1 RAMP、2 UNKNOWN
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
console.log(`accidents (3 yrs):     ${accidents.length}`);
console.log(`edges down to road:    ${downToRoadCount} (ROAD_CAUTION ${roadCautionCount}, LAST_RESORT ${lastResortCount})`);
console.log(`speed source:          accident ${speedSources.accident}, osm ${speedSources.osm}, default ${speedSources.default}`);
console.log(`density p50/p90/p99:   ${pct.p50} / ${pct.p90} / ${pct.p99} (每 100 m、近三年、全部車道邊)`);
console.log(`output:                ${(Buffer.byteLength(text, 'utf8') / 1e6).toFixed(2)} MB / ${(text.length / 1048576).toFixed(2)} MiB → data/taipei-route.json`);
console.log(`  (下車道判定用參考椅寬 ${REF_CHAIR_W} m；路線層用實際椅寬重算。)`);
