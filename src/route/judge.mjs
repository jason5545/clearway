// Sidewalk-segment judgment for a wheelchair of a given width. Pure functions.
// Rules (Jason, 2026-09-21): clear width C (m) vs chair width W (m) —
//   C < W + 0.20                          → NG
//   W + 0.20 ≤ C < W + 0.30               → CAUTION (edge-to-edge, zero margin, full attention);
//                                            any fixed obstacle in the section flips it to NG
//   C ≥ W + 0.30                          → OK
//   no sidewalk polygon matched           → NO DATA (not OK)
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
 * Judge one sidewalk segment.
 * clearM: net clear width in metres (null when no polygon matched), obstacles: fixed-obstacle count,
 * chairWidthM: chair width in metres. Returns a ROUTE_VERDICTS entry with a reason.
 * Compared in integer millimetres so 0.82 m is CAUTION for a 0.62 m chair (not float-dust NG).
 */
export function judgeSegment(clearM, obstacles, chairWidthM) {
  if (clearM == null) return { ...ROUTE_VERDICTS.NO_DATA, reason: '這一段沒有人行道普查資料。' };
  const cmm = Math.round(clearM * 1000), wmm = Math.round(chairWidthM * 1000);
  const c = +clearM.toFixed(2);
  if (cmm < wmm + NG_MARGIN * 1000) {
    return { ...ROUTE_VERDICTS.NG, reason: `淨寬 ${c} m，小於椅寬 ${chairWidthM} m 加 ${NG_MARGIN} m，輪椅過不去。` };
  }
  if (cmm < wmm + CAUTION_MARGIN * 1000) {
    if (obstacles > 0) {
      return { ...ROUTE_VERDICTS.NG, reason: `淨寬 ${c} m 對 ${chairWidthM} m 的椅子只是剛好貼邊，這一段還有 ${obstacles} 個固定障礙物，繞不過去。` };
    }
    return { ...ROUTE_VERDICTS.CAUTION, reason: `淨寬 ${c} m，剛好貼邊、沒有容錯，全程要專注。` };
  }
  return { ...ROUTE_VERDICTS.OK, reason: `淨寬 ${c} m ≥ 椅寬 ${chairWidthM} m 加 ${CAUTION_MARGIN} m 餘裕。` };
}

/** Worse of two route tiers (route verdict = worst section). */
export const worseRoute = (a, b) => (a.rank >= b.rank ? a : b);

/** Common severity scale for combining route and elevator verdicts into the last-100-m verdict. */
export const FINAL_RANK = { OK: 0, FITS: 0, NO_DATA: 1, STRAIGHT_IN: 1, CAUTION: 2, SQUEEZE: 2, ROAD_CAUTION: 2.5, NG: 3, CANT_ENTER: 3, LAST_RESORT: 3.5, NO_ELEVATOR: 4 };
