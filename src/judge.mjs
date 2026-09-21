// Chair vs cabin judgment. Pure functions; shared by the server and the browser.
import { lookupCabin } from './dimensions.mjs';

export const VERDICTS = {
  FITS: { key: 'FITS', label: '進得去', icon: '✅', rank: 0 },
  STRAIGHT_IN: { key: 'STRAIGHT_IN', label: '只能直進倒出', icon: '⚠️', rank: 1 },
  SQUEEZE: { key: 'SQUEEZE', label: '深度不足', icon: '⚠️❌', rank: 2 },
  CANT_ENTER: { key: 'CANT_ENTER', label: '進不了門', icon: '❌', rank: 3 },
  NO_ELEVATOR: { key: 'NO_ELEVATOR', label: '沒有可用電梯', icon: '❌', rank: 4 },
};

const DOOR_CLEARANCE = 50; // mm of slack needed either side of the chair

/**
 * Evaluate top to bottom; the first state that matches is the verdict.
 * cabin: { width, depth, door }, chair: { length, width, turnRadius }
 */
export function judgeCabin(cabin, chair) {
  const reasons = [];
  const shortSide = Math.min(cabin.width, cabin.depth);
  const turningCircle = 2 * chair.turnRadius;
  if (cabin.door < chair.width + DOOR_CLEARANCE) {
    reasons.push(`電梯門寬 ${cabin.door} mm，小於椅寬 ${chair.width} mm 加 ${DOOR_CLEARANCE} mm 餘裕，輪椅進不了門。`);
    return { ...VERDICTS.CANT_ENTER, reasons };
  }
  reasons.push(`電梯門寬 ${cabin.door} mm ≥ 椅寬 ${chair.width} mm 加 ${DOOR_CLEARANCE} mm 餘裕，進得了門。`);
  if (cabin.depth < chair.length) {
    reasons.push(`車廂深度 ${cabin.depth} mm 小於椅長 ${chair.length} mm，差 ${chair.length - cabin.depth} mm，腳踏必須拆掉。`);
    return { ...VERDICTS.SQUEEZE, reasons };
  }
  reasons.push(`車廂深度 ${cabin.depth} mm ≥ 椅長 ${chair.length} mm，放得進去。`);
  if (shortSide < turningCircle) {
    reasons.push(`車廂短邊 ${shortSide} mm 小於迴轉圓 ${turningCircle} mm（迴轉半徑 ${chair.turnRadius} 的 2 倍，參考值），只能直進、倒出。`);
    return { ...VERDICTS.STRAIGHT_IN, reasons };
  }
  reasons.push(`車廂短邊 ${shortSide} mm ≥ 迴轉圓 ${turningCircle} mm（迴轉半徑 ${chair.turnRadius} 的 2 倍，參考值），車廂裡轉得了身。`);
  return { ...VERDICTS.FITS, reasons };
}

/** Cabin geometry for a parsed spec, with the MR/MRL note. licenseYear is the ROC year of the 使用執照. */
export function cabinForSpec(spec, { licenseYear } = {}) {
  const c = lookupCabin(spec.persons);
  const notes = [];
  if (!c.exact) notes.push(`JIS 表沒有 ${spec.code} 這一級，改用最接近的 ${c.classPersons} 人級當參考。`);
  if (c.mrl) {
    // First machine-room-less elevator shipped 1996 (Taiwan ~1999 = ROC 88): older permits are MR for sure.
    if (licenseYear && licenseYear < 88) notes.push(`機房型（MR）：使用執照是民國 ${licenseYear} 年（${licenseYear + 1911}），早於無機房電梯問世，確定是機房型。`);
    else notes.push(`登記資料沒寫機房型或無機房型，先假設機房型（MR）${c.width}×${c.depth}；若是無機房型（MRL）則為 ${c.mrl.width}×${c.mrl.depth}。`);
  }
  return { width: c.width, depth: c.depth, door: c.door, source: c.source, classPersons: c.classPersons, notes };
}

/**
 * Rank the elevators that serve the floor for this chair: best verdict first; among equal verdicts
 * the roomiest car (largest short side, then area) so the card stays on the same elevator when the
 * chair changes. Returns [{ elevator, verdict }].
 */
export function judgeBuilding(elevators, chair) {
  const judged = elevators.map((e) => ({ elevator: e, verdict: judgeCabin(e.cabin, chair) }));
  const short = (e) => Math.min(e.cabin.width, e.cabin.depth);
  const area = (e) => e.cabin.width * e.cabin.depth;
  judged.sort((a, b) => a.verdict.rank - b.verdict.rank || short(b.elevator) - short(a.elevator) || area(b.elevator) - area(a.elevator));
  return judged;
}
