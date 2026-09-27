// Plain-language summary of a /api/route result: the one-sentence headline, the numbers for the
// tiles, and which segment the detail drawing should open on. Pure, so the wording is testable.
import { effectiveWalk, fmtM } from './ribbon.mjs';

const RANK = { OK: 0, NO_DATA: 1, CAUTION: 2, ROAD_CAUTION: 2.5, NG: 3, LAST_RESORT: 3.5 };
const sumM = (segs) => segs.reduce((a, s) => a + s.meters, 0);

/** Facts about the walked part of a route result (walk mode or both MRT walks), on the effective walks. */
export function tripFacts(r) {
  const parts = r.mode === 'mrt'
    ? [['access', effectiveWalk(r.trip.access.walk)], ['egress', effectiveWalk(r.trip.egress.walk)]]
    : [['main', effectiveWalk(r.route)]];
  const segs = parts.flatMap(([part, w]) => w.segments.map((s, i) => ({ ...s, part, i })));
  const by = (...keys) => segs.filter((s) => keys.includes(s.verdict));
  const measured = segs.filter((s) => s.clearM != null);
  const narrowest = measured.reduce((a, s) => (!a || s.clearM < a.clearM ? s : a), null);
  // Worst by verdict rank; among equals, the longest stretch (so a no-data note points at the biggest gap).
  const worst = segs.reduce((a, s) => {
    if (!a) return s;
    const d = (RANK[s.verdict] ?? 0) - (RANK[a.verdict] ?? 0);
    return d > 0 || (d === 0 && s.meters > a.meters) ? s : a;
  }, null);
  return {
    parts, segs,
    routeKey: r.mode === 'mrt' ? r.trip.verdict : effectiveWalk(r.route).verdict,
    pushM: r.mode === 'mrt' ? r.trip.pushM : effectiveWalk(r.route).distanceM,
    roadM: sumM(by('ROAD_CAUTION', 'LAST_RESORT')), lastResortM: sumM(by('LAST_RESORT')),
    nodataM: sumM(by('NO_DATA')), nodataN: by('NO_DATA').length,
    ngN: by('NG').length, cautionN: by('CAUTION').length,
    narrowest, worst: worst && worst.verdict !== 'OK' ? worst : narrowest,
  };
}

const ROUTE_CAVEAT = {
  OK: () => '一路都推得過去',
  CAUTION: (x) => `有 ${x.cautionN} 段要貼邊小心`,
  NO_DATA: (x) => `有 ${fmtM(x.nodataM)} m 沒有普查資料`,
  ROAD_CAUTION: (x) => `有 ${fmtM(x.roadM)} m 要下車道`,
  // 「很危險」已經寫在總判定的標籤上；標題只在一部分下車道危險時才分開講。
  LAST_RESORT: (x) => (x.roadM - x.lastResortM < 0.5
    ? `有 ${fmtM(x.roadM)} m 要下車道`
    : `有 ${fmtM(x.roadM)} m 要下車道，其中 ${fmtM(x.lastResortM)} m 車快或事故多`),
  NG: (x) => `有 ${x.ngN} 段人行道過不去`,
};
const ELEVATOR_NOTE = {
  FITS: '電梯進得去、轉得了身。',
  STRAIGHT_IN: '電梯進得去，轉不了身，要倒退出來。',
  SQUEEZE: '電梯車廂深度不夠，腳踏要拆。',
  CANT_ENTER: '電梯門比你窄。',
  NO_ELEVATOR: '這裡沒有到那一層的可用電梯。',
};

/**
 * Headline for a route result: lead (where you end up) + rest (what the way there is like),
 * plus a sub line about the elevator. A good lead takes 「，但」 before a bad route; a bad lead
 * takes 「；路上」 so the two pieces of news do not read as a contrast. floor: the floor asked for.
 */
export function routeHeadline(r, floor) {
  const x = tripFacts(r);
  const e = r.elevator;
  const elevNote = e && !e.needCaptcha && !e.error && !e.needsConfirmation ? ELEVATOR_NOTE[e.verdictKey] ?? '' : '';
  if (x.routeKey === 'NG') {
    const road = x.roadM >= 0.5 ? `另有 ${fmtM(x.roadM)} m 要下車道。` : '';
    return { lead: ROUTE_CAVEAT.NG(x), sep: road ? '，' : '。', rest: road, sub: e ? elevNote : '目的地是座標，沒有電梯資料。' };
  }
  let lead, sub = null, good = true;
  if (!e) lead = '推得到 B 點';
  else if (e.needCaptcha) { lead = '推得到門口，電梯還沒查'; sub = '輸入登記系統的驗證碼後補上電梯判定。'; good = false; }
  else if (e.error) { lead = '推得到門口，電梯查詢失敗'; sub = e.error; good = false; }
  else if (e.needsConfirmation) { lead = '推得到門口，電梯要先確認是哪一棟'; sub = '這個門牌沒有電梯，隔壁有很像的一棟，請在下面確認。'; good = false; }
  else if (e.verdictKey === 'FITS' || e.verdictKey === 'STRAIGHT_IN') lead = `到得了 ${floor} 樓`;
  else if (e.verdictKey === 'SQUEEZE') lead = `拆掉腳踏才上得了 ${floor} 樓`;
  else { lead = `推得到門口，上不了 ${floor} 樓`; good = false; }
  if (sub == null) sub = e ? elevNote : '目的地是座標，沒有電梯資料。';
  const caveat = (ROUTE_CAVEAT[x.routeKey] ?? ROUTE_CAVEAT.NO_DATA)(x);
  const routeOk = x.routeKey === 'OK';
  const sep = good ? '，' : '；';
  const rest = good ? `${routeOk ? '' : '但'}${caveat}。` : `${routeOk ? '' : '路上'}${caveat}。`;
  return { lead, sep, rest, sub };
}
