// Sidewalk-segment judgment for a wheelchair of a given width. Pure functions.
// Rules (Jason, 2026-09-22 — the obstacle margin may only downgrade):
//   1. Judge the section's net clear width C (m) from the survey, the old way:
//        C < W + 0.20                          → NG
//        W + 0.20 ≤ C < W + 0.30               → CAUTION, but any fixed obstacle in the
//                                                section (count > 0) flips it to NG
//        C ≥ W + 0.30                          → OK
//        no sidewalk polygon matched           → NO DATA (not OK)
//   2. When the polygon has a geometric passable width P (m) (not null), judge
//      m = min(P, C) under the same thresholds → a second verdict.
//   3. The final verdict is the WORSE of the two. The geometric width can only make the
//      verdict worse; it never upgrades NG to CAUTION or CAUTION to OK.
// Why (Jason 2026-09-22): the polygon is the sidewalk's TOTAL width (tree pits and utility
// strips included), while the survey's SWW_WTH is the NET width. Of the 10,036 polygons with
// an obstacle, 7,138 (71.1%) came out with a passable width wider than the net width — mostly
// obstacles that sit inside the total width but outside the net strip. Letting that widen a
// verdict is wrong: it turns NG stretches into CAUTION. So a wider P is capped at C and can
// never improve the verdict.
// Note: P == null does NOT mean "no obstacle". 155 polygons have obstacles whose geometry
// could not be measured (they sit within the 1 m association buffer but outside the polygon),
// so the obstacle COUNT is always passed in, never inferred from P.
import { ROAD_VERDICTS, NO_ROUTE } from './road-risk.mjs';

// 路線層的完整等級：人行道判定（OK／NO_DATA／CAUTION／NG）加上車道風險判定
// （ROAD_CAUTION／LAST_RESORT），以及只在 snap 不到或圖不連通時出現的 NO_ROUTE。
// CAUTION(2) < ROAD_CAUTION(2.5) < NG(3) < LAST_RESORT(3.5)：人行道 NG 比下車道走好一點，
// 但下車道走還是優於「完全沒路」——所以 LAST_RESORT 不會變成 NO_ROUTE。
export const ROUTE_VERDICTS = {
  OK: { key: 'OK', label: '可通行', icon: '✅', rank: 0 },
  NO_DATA: { key: 'NO_DATA', label: '無資料', icon: '❓', rank: 1 },
  CAUTION: { key: 'CAUTION', label: '貼邊小心', icon: '⚠️', rank: 2 },
  ROAD_CAUTION: ROAD_VERDICTS.ROAD_CAUTION,
  NG: { key: 'NG', label: '過不去', icon: '❌', rank: 3 },
  LAST_RESORT: ROAD_VERDICTS.LAST_RESORT,
  NO_ROUTE: NO_ROUTE,
};

export const NG_MARGIN = 0.2; // C < W + NG_MARGIN → NG
export const CAUTION_MARGIN = 0.3; // C ≥ W + CAUTION_MARGIN → OK

/**
 * 固定障礙物的假設寬度（公尺），依 data/taipei-route.json 的 sw[].o 順序：
 * [台電電桿, 路燈, 消防栓, 公車站牌, 行道樹]。前四個未查證，假設值。
 * 行道樹用樹穴的橫向寬度 1.0 m：《市區道路及附屬工程設計規範》（內政部 113/9/12 修正）要求喬木植穴
 * 面積 1.5 m² 以上，正方形約 1.2 m，沿路緣的長方形樹穴橫向會更窄，所以取 1.0 m，仍是假設值。
 * 這一版只影響「障礙物旁邊實際剩多寬」的計算，build 端與執行期共用同一個 judgeSegment。
 */
export const OBSTACLE_WIDTH_M = [0.30, 0.25, 0.30, 0.40, 1.0]; // 電桿, 路燈, 消防栓, 公車站牌, 行道樹

const RANK_OF = { OK: 0, CAUTION: 2, NG: 3 };

/**
 * One width → its tier under the W+0.20／W+0.30 thresholds.
 * Compared in integer millimetres so 0.82 m is CAUTION for a 0.62 m chair (not float-dust NG).
 */
function tierOf(m, chairWidthMm) {
  const xmm = Math.round(m * 1000);
  if (xmm < chairWidthMm + NG_MARGIN * 1000) return 'NG';
  if (xmm < chairWidthMm + CAUTION_MARGIN * 1000) return 'CAUTION';
  return 'OK';
}

/**
 * Judge one sidewalk segment.
 * clearM: net clear width in metres (null when no polygon matched).
 * obstacleCount: number of fixed obstacles in the section (electric poles, street lights,
 *   hydrants, bus-stop signs within 1 m of the polygon). Always pass it — never infer it
 *   from passableM, because 155 polygons have obstacles whose geometry could not be measured.
 * chairWidthM: chair width in metres.
 * passableM: geometric clear width left beside the narrowest fixed obstacle in the section,
 *   in metres — null when there is no measurement (either no obstacle, or no geometry).
 *   It is capped at clearM and can only downgrade the verdict.
 * Returns a ROUTE_VERDICTS entry with a reason. Compared in integer millimetres so 0.82 m is
 * CAUTION for a 0.62 m chair (not float-dust NG).
 */
export function judgeSegment(clearM, obstacleCount, chairWidthM, passableM = null) {
  if (clearM == null) return { ...ROUTE_VERDICTS.NO_DATA, reason: '這一段沒有人行道普查資料。' };
  const wmm = Math.round(chairWidthM * 1000);
  const c = +clearM.toFixed(2);
  const obstacles = obstacleCount ?? 0;

  // 規則 1：淨寬本身的等級。CAUTION 區間裡只要有一個固定障礙物就 NG（6029cad 的規則）。
  const netTier = tierOf(clearM, wmm);
  const netKey = netTier === 'CAUTION' && obstacles > 0 ? 'NG' : netTier;
  const reason = netKey === 'NG'
    ? (netTier === 'CAUTION'
      ? `淨寬 ${c} m 對 ${chairWidthM} m 的椅子只是剛好貼邊，這一段還有 ${obstacles} 個固定障礙物，繞不過去。`
      : `淨寬 ${c} m，小於椅寬 ${chairWidthM} m 加 ${NG_MARGIN} m，輪椅過不去。`)
    : netKey === 'CAUTION'
      ? `淨寬 ${c} m，剛好貼邊、沒有容錯，全程要專注。`
      : `淨寬 ${c} m ≥ 椅寬 ${chairWidthM} m 加 ${CAUTION_MARGIN} m 餘裕。`;
  let verdict = { ...ROUTE_VERDICTS[netKey], reason };

  // 規則 2 + 3：有可通行寬度時，用 m = min(p, C) 再判一次，取較差的那個。
  // 這一個判定只看寬度，不再套障礙物數：障礙物已經由 p 本身（障礙物旁邊剩多寬）表達了，
  // 再套一次數量會讓「障礙物貼邊、旁邊還很寬」的段被重複降級（1.20 m 的帶、路燈貼邊剩 0.90 m，
  // 該是 CAUTION，不是 NG）。p 比淨寬寬時會被夾成 C，所以永遠不會放寬判定。
  if (passableM != null) {
    const m = Math.min(passableM, clearM);
    const mm = +m.toFixed(2);
    const pKey = tierOf(m, wmm);
    if (RANK_OF[pKey] > RANK_OF[verdict.key]) {
      verdict = {
        ...ROUTE_VERDICTS[pKey],
        reason: pKey === 'NG'
          ? `淨寬 ${c} m 本來可以走，但這一段的固定障礙物旁邊只剩 ${mm} m（小於椅寬 ${chairWidthM} m 加 ${NG_MARGIN} m），障礙物處過不去。`
          : `淨寬 ${c} m 本來可以走，但這一段的固定障礙物旁邊只剩 ${mm} m（不到椅寬 ${chairWidthM} m 加 ${CAUTION_MARGIN} m 的餘裕），只能貼邊過。`,
      };
    }
  }
  return verdict;
}

/** 一塊人行道的固定障礙物總數：sw[].o 各欄加總（電桿、路燈、消防栓、公車站牌、行道樹）。 */
export const obstacleTotal = (o) => (o ?? []).reduce((a, b) => a + b, 0);

/**
 * 一塊人行道（data/taipei-route.json 的 sw[i]：淨寬 w、障礙物數 o、可通行寬度 p）對這張椅子的判定。
 * build 與執行期都走這裡，障礙物數一律從 o 各欄加總，不從 p 是不是 null 去猜。
 */
export const judgeSidewalk = (s, chairWidthM) => judgeSegment(s.w, obstacleTotal(s.o), chairWidthM, s.p ?? null);

// ---------- 障礙物旁邊的可通行寬度（build 與執行期共用；純函式，座標須為 TWD97 公尺） ----------

/** 點到線段距離（公尺）。 */
const distSeg = (px, py, ax, ay, bx, by) => {
  const dx = bx - ax, dy = by - ay;
  const t = dx || dy ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
};

/** 點是否在某個環內（射線法）。 */
const pointInRing = (px, py, ring) => {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
};

/** 點是否在某個多邊形（外環 + 洞）內。 */
export const pointInPolygon = (px, py, poly) => pointInRing(px, py, poly[0]) && !poly.slice(1).some((h) => pointInRing(px, py, h));

/** 點是否在 MultiPolygon 內。 */
export const pointInMultiPolygon = (px, py, multi) => multi.some((p) => pointInPolygon(px, py, p));

/**
 * 障礙物所在的「橫斷方向」：取該點附近 20 m 內、長度平方加權的邊方向主軸，再轉 90°。
 * 為什麼不直接用最近邊的法線：多邊形的短端邊偶爾離障礙物最近，它的法線會沿著人行道長軸，
 * 量出來的「橫斷寬度」就變成整條人行道的長度（實測出現 170 m 的值）。加權主軸由長邊主導，
 * 對短端邊不敏感。
 */
function crossDirection(px, py, poly, radius = 20) {
  let sx = 0, sy = 0;
  for (const ring of poly) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [ax, ay] = ring[j], [bx, by] = ring[i];
      const len = Math.hypot(bx - ax, by - ay);
      if (len < 0.01) continue;
      // 這條邊到障礙物的距離（含端點），太遠的不算
      const d = distSeg(px, py, ax, ay, bx, by);
      if (d > radius) continue;
      const a = Math.atan2(by - ay, bx - ax);
      const w = len * len; // 長邊主導
      sx += w * Math.cos(2 * a); sy += w * Math.sin(2 * a);
    }
  }
  if (!sx && !sy) return null;
  const axis = 0.5 * Math.atan2(sy, sx); // 長軸方向
  return [-Math.sin(axis), Math.cos(axis)]; // 橫斷方向（長軸的垂線）
}

/**
 * 一條無限直線 (px,py)+t*(ux,uy) 與單一多邊形（外環＋洞）的「內部區間」。
 * 回傳 [[t0,t1], …]（依 t 排序）；沒有交集則空陣列。
 */
function lineIntervals(px, py, ux, uy, poly) {
  const ts = [];
  for (const ring of poly) {
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [ax, ay] = ring[j], [bx, by] = ring[i];
      const ex = bx - ax, ey = by - ay;
      const den = ux * ey - uy * ex;
      if (Math.abs(den) < 1e-12) continue; // 平行
      const t = ((ax - px) * ey - (ay - py) * ex) / den;
      const s = ((ax - px) * uy - (ay - py) * ux) / den;
      if (s >= -1e-9 && s <= 1 + 1e-9) ts.push(t);
    }
  }
  if (ts.length < 2) return [];
  ts.sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i + 1 < ts.length; i += 2) out.push([ts[i], ts[i + 1]]);
  return out;
}

/**
 * 固定障礙物旁邊實際剩多少寬度（公尺）。
 * px,py 障礙物中心（TWD97 公尺）；multi 該人行道多邊形的 MultiPolygon；halfW 障礙物半寬。
 * 作法是 Jason 的規則：沿該處的橫斷方向量障礙物兩側到多邊形邊界的距離，扣掉障礙物半寬，
 * 取較寬的一側。回傳 { dA, dB, bandM, clearM }；障礙物不在（也不靠近）任何多邊形內則 null。
 * bandM 是該橫斷面的全寬，clearM 會被夾在 [0, bandM]，避免障礙物落在多邊形外時量出比人行道還寬的值。
 */
export function obstaclePassableWidth(px, py, multi, halfW) {
  // 障礙物所在的那個多邊形（真的在裡面，或 1 m 內最近的）
  let poly = null;
  for (const p of multi) if (pointInPolygon(px, py, p)) { poly = p; break; }
  if (!poly) {
    let bestD = Infinity;
    for (const p of multi) {
      let d = Infinity;
      for (const ring of p) for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
        const dd = distSeg(px, py, ring[j][0], ring[j][1], ring[i][0], ring[i][1]);
        if (dd < d) d = dd;
      }
      if (d < bestD) { bestD = d; poly = p; }
    }
    if (!(bestD <= 1.0)) return null;
  }
  const dir = crossDirection(px, py, poly);
  if (!dir) return null;
  const iv = lineIntervals(px, py, dir[0], dir[1], poly);
  if (!iv.length) return null;
  // 離障礙物最近的區間（障礙物在裡面時 gap = 0）
  let best = null, bestGap = Infinity;
  for (const [a, b] of iv) {
    const gap = 0 < a ? a : b < 0 ? -b : 0;
    if (gap < bestGap) { bestGap = gap; best = [a, b]; }
  }
  const [a, b] = best;
  const dA = Math.abs(a), dB = Math.abs(b);
  const bandM = b - a;
  const clearM = Math.max(0, Math.min(Math.max(dA, dB) - halfW, bandM));
  return { dA: +dA.toFixed(3), dB: +dB.toFixed(3), bandM: +bandM.toFixed(3), clearM: +clearM.toFixed(3) };
}

/**
 * 一個多邊形的「可通行寬度」：所有障礙物中最窄的那個可通行寬度。
 * obstacles: [{ x, y, t }]，t 是 OBSTACLE_WIDTH_M 的索引。
 * 沒有障礙物、或沒有任何障礙物量得出來 → null。
 */
export function polygonPassableWidth(multi, obstacles) {
  let min = null;
  for (const o of obstacles) {
    const w = obstaclePassableWidth(o.x, o.y, multi, (OBSTACLE_WIDTH_M[o.t] ?? 0.3) / 2);
    if (!w) continue;
    if (min == null || w.clearM < min) min = w.clearM;
  }
  return min == null ? null : +min.toFixed(2);
}

/** Worse of two route tiers (route verdict = worst section). */
export const worseRoute = (a, b) => (a.rank >= b.rank ? a : b);

/** Common severity scale for combining route and elevator verdicts into the last-100-m verdict. */
export const FINAL_RANK = { OK: 0, FITS: 0, NO_DATA: 1, STRAIGHT_IN: 1, CAUTION: 2, SQUEEZE: 2, ROAD_CAUTION: 2.5, NG: 3, CANT_ENTER: 3, LAST_RESORT: 3.5, NO_ELEVATOR: 4 };