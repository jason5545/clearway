// In-memory route graph loaded from data/taipei-route.json (built by scripts/build-route-graph.mjs).
// Metric work is done in EPSG:3826 (TWD97 TM2 metres); the file's nodes are WGS84 [lat, lng].
import { readFileSync } from 'node:fs';
import proj4 from 'proj4';
import { judgeSegment, ROUTE_VERDICTS } from './judge.mjs';
import { downToRoadVerdict, mustUseRoad, ROAD_WEIGHT, ACCIDENT_RADIUS_M, HIGH_DENSITY, EDGE_CLASS, edgeClass, isLaneClass } from './road-risk.mjs';

const TWD97 = '+proj=tmerc +lat_0=0 +lon_0=121 +k=0.9999 +x_0=250000 +y_0=0 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs';
export const toTWD97 = (lon, lat) => proj4('WGS84', TWD97, [lon, lat]);
const RAMP_GRID_M = 100;

// 路線層權重係數：OK 1.0、CAUTION 2.0、ROAD_CAUTION 4.0、LAST_RESORT 10.0、NO_DATA 1.5、
// NG 5.0；樓梯不可走。NO_DATA 留 1.5 是因為它多半不是人行道資料缺漏，而是小巷、廣場、
// 私有通道等本來就沒有普查的人行空間，不該一律當成「要下到車道」。
// 真正「有車道、且兩側人行道都不合格或沒資料」而必須下車道的邊，會拿到 ROAD_CAUTION／LAST_RESORT；
// 步行路（footway／path／pedestrian）沒有車道可下，維持 NO_DATA。
export const EDGE_WEIGHT = { OK: 1.0, NO_DATA: 1.5, CAUTION: 2.0, ROAD_CAUTION: ROAD_WEIGHT.ROAD_CAUTION, NG: 5.0, LAST_RESORT: ROAD_WEIGHT.LAST_RESORT }; // stairs: Infinity
const SNAP_MAX_M = 100;

const SPEED_SOURCES = ['default', 'osm', 'accident'];
const SPEED_VALUES = [0, 20, 30, 40, 50, 60, 70];

/** 交通工具名稱（供卡片顯示）。 */
export const VEHICLE_LABEL = { H01: '行人', C03: '機車', B03: '小客車' };

/**
 * 風險屬性打包欄位：每條邊一個短字串 `速限值.來源碼|三年事故件數|行人事故件數`，例 `4.2|17|3`。
 * 存的是「件數」不是密度——密度要用邊長換算，而邊長本來就在同一條邊的第 4 欄，所以在讀取時
 * 才算密度，件數保持精確、字串也短。
 */
export function packRisk(speedLimit, speedSource, accidentCount, pedAccidents) {
  const si = Math.max(0, SPEED_SOURCES.indexOf(speedSource));
  const vi = Math.max(0, SPEED_VALUES.indexOf(speedLimit));
  return `${vi}.${si}|${Math.min(99999, accidentCount ?? 0)}|${Math.min(999, pedAccidents ?? 0)}`;
}

/** 解開打包欄位 → { speedLimit, speedSource, accidentCount, pedAccidents }（不含密度）。 */
export function unpackRisk(code) {
  const s = typeof code === 'string' ? code : String(code ?? '');
  const [a, c, p] = s.split('|');
  const [vi, si] = a.split('.');
  return {
    speedLimit: SPEED_VALUES[+vi] ?? 0,
    speedSource: SPEED_SOURCES[+si] ?? 'default',
    accidentCount: +c || 0,
    pedAccidents: +p || 0,
  };
}

/**
 * 密度：近三年事故數 ÷ 邊長，換算成每 100 m。
 * 分母下限定成 30 m（＝事故的半徑）：事故座標本身就有幾公尺的定位誤差，30 m 半徑分不出
 * 30 m 以內的距離差，所以不該有一條 5 m 的邊拿到「1000 件／100 m」這種數字。這條下限
 * 只在分母生效，件數不變。
 */
export function densityOf(accidentCount, lenM) {
  const denom = Math.max(lenM, ACCIDENT_RADIUS_M) / 100;
  return +((accidentCount ?? 0) / denom).toFixed(2);
}

/** 節點座標以「公寸」為單位的差分字串解回 WGS84 [lat, lng]。
 *  格式："x0,y0,dx1,dy1,dx2,dy2,…"，x 向東、y 向北，單位 0.1 m（EPSG:3826），
 *  差分是與前一個節點的差，依序累加即可。1 公寸 ≈ 0.9 cm，遠小於人行道判定的尺度。
 *  這樣存比 [[lat,lng],…] 的浮點陣列小 3 倍，讀進記憶體後仍是原本的 [lat, lng]。 */
export function decodeNodes(s) {
  const v = String(s).split(',').map(Number);
  const n = v.length >> 1;
  const out = new Array(n);
  let x = v[0], y = v[1];
  for (let i = 0; i < n; i++) {
    if (i) { x += v[2 * i]; y += v[2 * i + 1]; }
    const [lng, lat] = proj4(TWD97, 'WGS84', [x / 10, y / 10]);
    out[i] = [+lat.toFixed(6), +lng.toFixed(6)];
  }
  return out;
}

export class RouteGraph {
  /** data: parsed taipei-route.json. */
  constructor(data) {
    this.names = data.names;
    this.sw = data.sw;
    // nodes: [lat6, lng6] pairs, or an "x0,y0,dx,dy,…" delta string in decimetres (see decodeNodes)
    this.nodes = Array.isArray(data.nodes) ? data.nodes : decodeNodes(data.nodes);
    this.rampPts = typeof data.rampPts === 'string' ? decodeNodes(data.rampPts) : (data.rampPts ?? []);
    this.rampXY = this.rampPts.map(([lat, lng]) => toTWD97(lng, lat));
    this.rampGrid = new Map();
    this.rampXY.forEach(([x, y], i) => {
      const key = `${Math.floor(x / RAMP_GRID_M)},${Math.floor(y / RAMP_GRID_M)}`;
      if (!this.rampGrid.has(key)) this.rampGrid.set(key, []);
      this.rampGrid.get(key).push(i);
    });
    this.ramps = typeof data.ramps === 'string' ? [...data.ramps].map(Number) : data.ramps; // per node: 0 not a junction, 1 RAMP, 2 UNKNOWN
    this.edges = data.edges; // [a, b, nameIdx, len, flags, L, R, riskCode]
    // 高密度門檻由 build 從實際分布算出來、寫在圖檔裡（meta.roadRisk.highDensity）；
    // 舊圖檔或手造小圖沒有這個值時才退回 road-risk.mjs 的 fallback HIGH_DENSITY。
    this.highDensity = data.meta?.roadRisk?.highDensity ?? HIGH_DENSITY;
    this.xy = this.nodes.map(([lat, lng]) => toTWD97(lng, lat));
    this.adj = Array.from({ length: this.nodes.length }, () => []);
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

  snap(lat, lng) {
    const [px, py] = toTWD97(lng, lat);
    const cx = Math.floor(px / 100), cy = Math.floor(py / 100);
    let best = null, bestAny = null;
    for (let i = cx - 1; i <= cx + 1; i++) for (let j = cy - 1; j <= cy + 1; j++) {
      for (const ei of this.grid.get(i + ',' + j) ?? []) {
        const e = this.edges[ei];
        const [ax, ay] = this.xy[e[0]], [bx, by] = this.xy[e[1]];
        const dx = bx - ax, dy = by - ay;
        const frac = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
        const dist = Math.hypot(px - (ax + frac * dx), py - (ay + frac * dy));
        if (dist > SNAP_MAX_M) continue;
        const cand = { edge: ei, frac, distM: dist };
        if ((e[4] & 1) === 0) { if (!best || dist < best.distM) best = cand; } // 樓梯不能當起終點
        else if (!bestAny || dist < bestAny.distM) bestAny = cand;
      }
    }
    // 附近只有樓梯時才退回樓梯（保持原本行為，不讓 snap 回 null）。
    return best ?? bestAny;
  }

  /** 這條邊的 OSM 道路等級碼（0 步行路／1 巷道／2 幹道）；存在 flags 的 bit1–2。 */
  edgeClass(ei) {
    return edgeClass(this.edges[ei][4]);
  }

  /** 這條邊有沒有車道（等級 1／2）。步行路（0）與樓梯沒有車道可下。 */
  hasLane(ei) {
    return isLaneClass(this.edgeClass(ei));
  }

  /** 回傳指定範圍內的斜坡道索引，供路線折線的近鄰查詢使用。 */
  rampCandidatesInBBox([minX, minY, maxX, maxY], paddingM = 0) {
    const ids = new Set();
    const x0 = Math.floor((minX - paddingM) / RAMP_GRID_M), x1 = Math.floor((maxX + paddingM) / RAMP_GRID_M);
    const y0 = Math.floor((minY - paddingM) / RAMP_GRID_M), y1 = Math.floor((maxY + paddingM) / RAMP_GRID_M);
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) {
      for (const i of this.rampGrid.get(`${x},${y}`) ?? []) ids.add(i);
    }
    return ids;
  }

  /**
   * Per-chair tier of one edge: stairs → 'STAIRS'; else the better of the two matched sides
   * (lower verdict rank, ties → wider clear width); no side matched → NO_DATA.
   * Every sidewalk verdict here is a real sidewalk judgment; the down-to-road verdicts
   * (ROAD_CAUTION／LAST_RESORT) are layered on top by roadTier(), which is what routing uses.
   * Returns { tier, side: 'L'|'R'|null, swIdx }.
   */
  edgeTier(ei, chairWidthM) {
    const e = this.edges[ei];
    if (e[4] & 1) return { tier: 'STAIRS', side: null, swIdx: -1 };
    const sides = [];
    for (const [side, swIdx] of [['L', e[5]], ['R', e[6]]]) {
      if (swIdx < 0) continue;
      const s = this.sw[swIdx];
      // 障礙物數一定要傳：155 個多邊形有障礙物但算不出可通行寬度（p 是 null），
      // 不能用 p 有沒有值來判斷這一段有沒有障礙物。
      const obs = s.o[0] + s.o[1] + s.o[2] + s.o[3];
      sides.push({ side, swIdx, v: judgeSegment(s.w, obs, chairWidthM, s.p ?? null), w: s.w });
    }
    if (!sides.length) return { tier: 'NO_DATA', side: null, swIdx: -1 };
    sides.sort((a, b) => a.v.rank - b.v.rank || b.w - a.w);
    return { tier: sides[0].v.key, side: sides[0].side, swIdx: sides[0].swIdx };
  }

  /** 這條邊的車道風險屬性（build 階段算好、存在 data/taipei-route.json 的每條邊第 8 欄）。 */
  edgeRisk(ei) {
    const r = unpackRisk(this.edges[ei][7]);
    return { ...r, accidentDensity: densityOf(r.accidentCount, this.edges[ei][3]) };
  }

  /**
   * Routing tier: 只有在「有車道（等級 1／2）」且「兩側人行道都不合格或沒有資料」時，輪椅才真的
   * 會下到車道，這時才用車道風險判定（ROAD_CAUTION／LAST_RESORT）。只要有一側人行道走得過去，
   * 走的是人行道，就是原來的人行道判定。步行路（footway／path／pedestrian）沒有車道可下，
   * 兩側沒多邊形也維持 NO_DATA。樓梯不變。
   * allowLastResort=false 時 LAST_RESORT 回 Infinity（用來算「避開下車道」的替代路線）。
   * Returns { tier, road: boolean, sidewalkTier, side, swIdx }.
   */
  roadTier(ei, chairWidthM, allowLastResort = true) {
    const t = this.edgeTier(ei, chairWidthM);
    if (t.tier === 'STAIRS') return { ...t, road: false, sidewalkTier: 'STAIRS' };
    const bothBad = this.sidesAllBad(ei, chairWidthM);
    if (!bothBad) return { ...t, road: false, sidewalkTier: t.tier };
    const risk = this.edgeRisk(ei);
    const rv = downToRoadVerdict(risk, this.highDensity);
    const tier = (!allowLastResort && rv.key === 'LAST_RESORT') ? 'BLOCKED' : rv.key;
    return { tier, road: true, sidewalkTier: t.tier, side: t.side, swIdx: t.swIdx, risk };
  }

  /**
   * 兩側人行道判定是不是都不合格（NG）或沒有資料（NO_DATA）。沒有匹配到任何一側也算。
   * 但只對「有車道」的邊成立：OSM 的 footway／path／pedestrian 本來就是走路用的路，沒有車道
   * 可下，兩側沒多邊形是 NO_DATA，不是「要下車道」。
   */
  sidesAllBad(ei, chairWidthM) {
    const e = this.edges[ei];
    if (e[4] & 1) return false;
    if (!isLaneClass(edgeClass(e[4]))) return false; // 步行路：沒有車道可下
    const idx = [e[5], e[6]].filter((i) => i >= 0);
    if (!idx.length) return true; // 兩側都沒有普查資料 → 只能下車道
    return idx.every((i) => {
      const s = this.sw[i];
      // 同 edgeTier：障礙物數一定要傳，不能用 p 是不是 null 來判斷有沒有障礙物。
      const obs = s.o[0] + s.o[1] + s.o[2] + s.o[3];
      return mustUseRoad(judgeSegment(s.w, obs, chairWidthM, s.p ?? null).key);
    });
  }

  /**
   * Dijkstra between two snapped points. mode 'shortest' = pure length; 'fewest-ng' = length × EDGE_WEIGHT.
   * Returns { distM, legs: [{ edge, f0, f1 }] } (f0→f1 fractions along each edge, in travel order) or null.
   */
  route(fromSnap, toSnap, chairWidthM, mode = 'shortest') {
    const weigh = (ei, partLen) => {
      if (mode === 'shortest') return partLen;
      const t = this.roadTier(ei, chairWidthM, mode !== 'avoid-lastresort');
      if (t.tier === 'STAIRS' || t.tier === 'BLOCKED') return Infinity;
      return partLen * EDGE_WEIGHT[t.tier];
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
