// Sidewalk-segment judgment for a wheelchair of a given width. Pure functions.
// Rules (Jason, 2026-09-21): clear width C (m) vs chair width W (m) —
//   C < W + 0.20                          → NG
//   W + 0.20 ≤ C < W + 0.30               → CAUTION (edge-to-edge, zero margin, full attention);
//                                            any fixed obstacle in the section flips it to NG
//   C ≥ W + 0.30                          → OK
//   no sidewalk polygon matched           → NO DATA (not OK)
export const ROUTE_VERDICTS = {
  OK: { key: 'OK', label: 'OK', icon: '✅', rank: 0 },
  NO_DATA: { key: 'NO_DATA', label: 'NO DATA', icon: '❓', rank: 1 },
  CAUTION: { key: 'CAUTION', label: 'CAUTION', icon: '⚠️', rank: 2 },
  NG: { key: 'NG', label: 'NG', icon: '❌', rank: 3 },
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
  if (clearM == null) return { ...ROUTE_VERDICTS.NO_DATA, reason: 'No sidewalk survey polygon covers this section.' };
  const cmm = Math.round(clearM * 1000), wmm = Math.round(chairWidthM * 1000);
  const c = +clearM.toFixed(2);
  if (cmm < wmm + NG_MARGIN * 1000) {
    return { ...ROUTE_VERDICTS.NG, reason: `Clear width ${c} m < chair ${chairWidthM} m + ${NG_MARGIN} m — the chair does not fit through.` };
  }
  if (cmm < wmm + CAUTION_MARGIN * 1000) {
    if (obstacles > 0) {
      return { ...ROUTE_VERDICTS.NG, reason: `Clear width ${c} m is edge-to-edge for a ${chairWidthM} m chair and the section has ${obstacles} fixed obstacle(s) — no room to get by.` };
    }
    return { ...ROUTE_VERDICTS.CAUTION, reason: `Clear width ${c} m — the chair passes edge-to-edge with zero margin; full attention the whole way.` };
  }
  return { ...ROUTE_VERDICTS.OK, reason: `Clear width ${c} m ≥ chair ${chairWidthM} m + ${CAUTION_MARGIN} m margin.` };
}

/** Worse of two route tiers (route verdict = worst section). */
export const worseRoute = (a, b) => (a.rank >= b.rank ? a : b);

/** Common severity scale for combining route and elevator verdicts into the last-100-m verdict. */
export const FINAL_RANK = { OK: 0, FITS: 0, NO_DATA: 1, STRAIGHT_IN: 1, CAUTION: 2, SQUEEZE: 2, NG: 3, CANT_ENTER: 3, NO_ELEVATOR: 4 };
