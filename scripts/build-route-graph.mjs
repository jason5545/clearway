// Build data/taipei-route.json from data/raw/:
//   nodes (WGS84) + edges (OSM ways split at nodes; stairs flagged) + per-edge left/right
//   sidewalk-segment match (clear width, polygon ID, PSTART/PEND, side, obstacle counts)
//   + curb-ramp flags on junction nodes. All spatial work is done in EPSG:3826 metres
//   (TWD97 TM2); WGS84 is only the output encoding. Run: npm run build-route-graph
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import proj4 from 'proj4';
import { downToRoadVerdict, densityPercentiles, densityP90, ACCIDENT_RADIUS_M, ACCIDENT_YEARS, EDGE_CLASS, highwayClass, nearestLaneEdge } from '../src/route/road-risk.mjs';
import { judgeSegment } from '../src/route/judge.mjs';
import { packRisk, densityOf } from '../src/route/graph.mjs';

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
/** 這條邊兩側的人行道是不是都走不了（都 NG 或都 NO_DATA，或根本沒匹配到側面）。
 *  只對有車道的邊成立：步行路（footway／path／pedestrian）沒有車道可下，兩側沒多邊形是 NO_DATA。 */
function sidesAllBad(e) {
  if (e.stairs) return false;
  if (e.cls === EDGE_CLASS.WALK) return false;
  const idx = [e.L, e.R].filter((i) => i >= 0);
  if (!idx.length) return true; // 兩側都沒有普查資料 → 只能下車道
  return idx.every((i) => {
    const sw2 = sw[i];
    return NG_OR_NODATA.has(judgeSegment(sw2.w, sw2.obs[0] + sw2.obs[1] + sw2.obs[2] + sw2.obs[3], REF_CHAIR_W).key);
  });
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
// ---------- 7. emit ----------
const names = []; const nameIdx = new Map();
const ni = (s) => {
  if (!s) return -1;
  if (!nameIdx.has(s)) { nameIdx.set(s, names.length); names.push(s); }
  return nameIdx.get(s);
};
const swOut = sw.map((s) => ({ i: s.id, r: ni(s.road), d: s.dir, ps: ni(s.ps), pe: ni(s.pe), w: s.w, o: s.obs }));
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
// 第 5 欄 flags：bit0 = 樓梯，bit1–2 = 道路等級碼（0 步行路／1 巷道／2 幹道），見 road-risk.mjs EDGE_CLASS。
const edgesOut = edges.map((e) => [e.a, e.b, ni(e.name), +e.len.toFixed(1), (e.cls << 1) | (e.stairs ? 1 : 0), e.L, e.R,
  packRisk(e.speedLimit, e.speedSource, e.accidentCount, e.pedAccidents)]);

const matched = edges.filter((e) => e.L >= 0 || e.R >= 0).length;
const both = edges.filter((e) => e.L >= 0 && e.R >= 0).length;
const out = {
  meta: {
    crs: 'WGS84 (nodes); matching done in EPSG:3826',
    counts: { sidewalks: sw.length, nodes: nodesT.length, edges: edges.length, accidents: accidents.length },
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
    sources: Object.fromEntries(['tpe_sidewalk_range.json', 'tpe_ramp.json', 'taipower_poles_all.csv', 'taipei_lights.json', 'tpe_fire_hydrants.csv', 'busstop.zip', 'osm_taipei_walk.json', 'a1_112.csv', 'a1_113.csv', 'a1_114.csv']
      .map((f) => [f, createHash('sha256').update(readFileSync(RAW + f)).digest('hex')])),
  },
  names,
  sw: swOut,
  nodes: nodesOut,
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
