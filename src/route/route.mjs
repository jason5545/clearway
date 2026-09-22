// Route-level orchestration: snapped points → Dijkstra paths → judged segments → route verdict.
import proj4 from 'proj4';
import { ROADS } from '../address.mjs';
import { judgeSegment, ROUTE_VERDICTS, worseRoute } from './judge.mjs';
import { avoidSentence, noAlternativeSentence, pickRoadRepresentative, roadRiskFacts, roadRiskSentence, roadSegmentSentence, roadSpeedSource, ROAD_VERDICTS, LAST_RESORT_KEY } from './road-risk.mjs';

const TWD97 = '+proj=tmerc +lat_0=0 +lon_0=121 +k=0.9999 +x_0=250000 +y_0=0 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs';
const proj4wgs = (x, y) => proj4(TWD97, 'WGS84', [x, y]);

export const roadEn = (zh) => ROADS.find((r) => r.zh === zh)?.en ?? zh;

const OBS_LABELS = ['pole', 'lamp', 'hydrant', 'busStop'];

/**
 * Legs (RouteGraph.route output) → judged display segments.
 * Consecutive legs sharing (road, chosen side polygon) merge into one segment; the polygon's own
 * PSTART/PEND give the section extent, so merging never invents an order along the road.
 */
export function legsToSegments(graph, legs, chairWidthM) {
  const rows = [];
  for (const leg of legs) {
    const e = graph.edges[leg.edge];
    const len = Math.abs(leg.f1 - leg.f0) * e[3];
    const t = graph.edgeTier(leg.edge, chairWidthM);
    const rt = graph.roadTier(leg.edge, chairWidthM);
    const s = t.swIdx >= 0 ? graph.sw[t.swIdx] : null;
    const roadZh = e[2] >= 0 ? graph.names[e[2]] : '';
    // key 一定要含車道風險等級：同一條路、同一塊人行道，也可能一段下車道、一段不用
    // （速限與事故密度是逐邊算的），合併會把「要下車道」那段吃掉。
    const key = `${roadZh}|${s ? t.swIdx : 'none'}|${rt.road ? rt.tier : ''}`;
    const lastRow = rows[rows.length - 1];
    if (lastRow && lastRow.key === key) {
      lastRow.meters += len;
      for (const p of legPath(graph, leg).slice(1)) lastRow.path.push(p);
      continue;
    }
    const obs = s ? Object.fromEntries(OBS_LABELS.map((k, i) => [k, s.o[i]])) : null;
    // 障礙物數（s.o 四欄加總）與可通行寬度 s.p 都要傳：判定規則 1 用的是障礙物數，
    // 規則 2 用的是 min(p, C)。p 是 null 不代表沒有障礙物（155 個多邊形就是這樣）。
    const obsTotal = obs ? obs.pole + obs.lamp + obs.hydrant + obs.busStop : 0;
    const passableM = s ? (s.p ?? null) : null;
    const sidewalk = t.tier === 'STAIRS'
      ? { ...ROUTE_VERDICTS.NG, reason: '樓梯，輪椅走不了。' }
      : judgeSegment(s ? s.w : null, obsTotal, chairWidthM, passableM);
    // 兩側人行道都不合格或沒資料 → 這一段輪椅會下到車道，判定改用車道風險。
    const risk = rt.road ? rt.risk : null;
    const roadVerdict = rt.road ? rt.tier : null;
    const v = rt.road
      ? { ...ROAD_VERDICTS[roadVerdict], reason: roadRiskSentence(roadVerdict, risk) }
      : sidewalk;
    const riskText = risk ? roadRiskFacts(risk) : '';
    rows.push({
      key,
      roadZh: roadZh || '（無名路徑）', road: roadZh ? roadEn(roadZh) : '(unnamed path)',
      side: s ? s.d : null, from: s ? graph.names[s.ps] : null, to: s ? graph.names[s.pe] : null,
      polygonId: s ? s.i : null,
      clearM: s ? s.w : null, passableM, obstacles: obs, verdict: v.key, icon: v.icon, reason: v.reason,
      sidewalkVerdict: sidewalk.key, roadVerdict, roadRisk: risk, riskText, speedText: risk ? roadSpeedSource(risk) : null,
      meters: 0, stairs: t.tier === 'STAIRS', path: legPath(graph, leg),
    });
    rows[rows.length - 1].meters += len;
  }
  for (const r of rows) { delete r.key; r.meters = +r.meters.toFixed(1); }
  return rows;
}

/** Lat/lng points along one leg (in travel order; endpoints included). */
function legPath(graph, leg) {
  const e = graph.edges[leg.edge];
  const [ax, ay] = graph.xy[e[0]], [bx, by] = graph.xy[e[1]];
  const p0 = leg.f0 === 0 ? graph.nodes[e[0]] : leg.f0 === 1 ? graph.nodes[e[1]] : null;
  const p1 = leg.f1 === 0 ? graph.nodes[e[0]] : leg.f1 === 1 ? graph.nodes[e[1]] : null;
  const mix = (f) => {
    const [lng, lat] = proj4wgs(ax + (bx - ax) * f, ay + (by - ay) * f);
    return [+lat.toFixed(6), +lng.toFixed(6)];
  };
  return [p0 ?? mix(leg.f0), p1 ?? mix(leg.f1)];
}

const PLAIN = {
  OK: () => '沿途每一段有普查資料的人行道，淨寬都至少有椅寬加 0.30 m。',
  CAUTION: () => '走得通，但最窄的幾段只是剛好貼邊：沒有容錯、不能有障礙物，全程要專注。',
  NG: () => '至少有一段人行道對你的椅子太窄，或被固定障礙物擋住。',
  NO_DATA: () => '這條路線有一部分沒有人行道普查資料，那幾段是未知，不是可通行。',
  ROAD_CAUTION: () => '有一段人行道走不通，要下到車道走；這段車速慢、事故少。',
  LAST_RESORT: () => '有一段人行道走不通，要下到車道走；這段車速快或事故密集。',
};

/** One computed path → the route card's JSON. */
export function summarizeRoute(graph, path, chair, label) {
  const chairWidthM = +(chair.width / 1000).toFixed(3);
  const segments = legsToSegments(graph, path.legs, chairWidthM);
  let verdict = ROUTE_VERDICTS.OK, worst = null, narrowest = null, worstIdx = -1, narrowestIdx = -1;
  segments.forEach((s, i) => {
    const v = ROUTE_VERDICTS[s.verdict];
    verdict = worseRoute(verdict, v);
    // 最差的一段：先比嚴重度；同一等級時，有路名的段優先（「最差的一段：明德路」比
    // 「（無名路徑）」有用得多），再比淨寬。這樣交叉路口的短段不會搶走最差代表。
    const onRoad = (x) => (x.roadZh && x.roadZh !== '（無名路徑）' ? 1 : 0);
    if (!worst
      || v.rank > ROUTE_VERDICTS[worst.verdict].rank
      || (v.rank === ROUTE_VERDICTS[worst.verdict].rank && onRoad(s) > onRoad(worst))
      || (v.rank === ROUTE_VERDICTS[worst.verdict].rank && onRoad(s) === onRoad(worst) && (s.clearM ?? 99) < (worst.clearM ?? 99))) { worst = s; worstIdx = i; }
    if (s.clearM != null && (!narrowest || s.clearM < narrowest.clearM)) { narrowest = s; narrowestIdx = i; }
  });
  if (verdict.key === 'OK') { worst = null; worstIdx = -1; }
  const distM = +segments.reduce((a, s) => a + s.meters, 0).toFixed(0);
  const roadSegs = segments.filter((s) => s.roadVerdict);
  const lastResortSegs = roadSegs.filter((s) => s.roadVerdict === LAST_RESORT_KEY);
  // 下車道段的最差代表：跟主句用同一套規則挑，主句跟細節就不會各講一段。
  const roadRep = roadSegs.length ? pickRoadRepresentative(roadSegs) : null;
  const summaryParts = [];
  if (lastResortSegs.length) summaryParts.push(noAlternativeSentence(lastResortSegs));
  else summaryParts.push(PLAIN[verdict.key]());
  if (roadRep) summaryParts.push(roadSegmentSentence(roadRep));
  else if (worst && worst.clearM != null) summaryParts.push(`最差的一段：${worst.roadZh} ${worst.from ?? ''}→${worst.to ?? ''}（${worst.side ?? ''}），淨寬 ${worst.clearM} m。${worst.reason}`);
  else if (worst) summaryParts.push(`最差的一段：${worst.roadZh}。${worst.reason}`);
  if (narrowest && narrowest !== worst && !roadRep) summaryParts.push(`實測最窄的一段：${narrowest.roadZh} ${narrowest.from ?? ''}→${narrowest.to ?? ''}，${narrowest.clearM} m。`);
  return {
    kind: label, verdict: verdict.key, verdictLabel: verdict.label, icon: verdict.icon, summary: summaryParts.join(''),
    distanceM: distM, worst, worstIdx, narrowest, narrowestIdx, segments,
    hasLastResort: lastResortSegs.length > 0,
    roadSegments: roadSegs.map((s) => ({ roadZh: s.roadZh, from: s.from, to: s.to, meters: s.meters, roadVerdict: s.roadVerdict, roadRisk: s.roadRisk })),
  };
}

/**
 * 路線規劃：主路線用路線層權重（OK 1.0、CAUTION 2.0、ROAD_CAUTION 4.0、LAST_RESORT 10.0、樓梯不可走）。
 * 主路線含 LAST_RESORT 段時，再算一條「避開 LAST_RESORT」的替代路線；替代存在且長度 ≤ 主路線
 * 1.5 倍就兩條都給，並在主路線 summary 前面加上「多走 N m 避開下車道」。
 * 替代不存在或太長 → 只給主路線，summary 就是上面那段「沒有替代路線…這是唯一的走法」。
 */
export function computeRoutes(graph, fromSnap, toSnap, chair) {
  const chairWidthM = +(chair.width / 1000).toFixed(3);
  const main = graph.route(fromSnap, toSnap, chairWidthM, 'weighted');
  if (!main) return null;
  const a = summarizeRoute(graph, main, chair, 'weighted');
  let alternative = null;
  if (a.hasLastResort) {
    const altPath = graph.route(fromSnap, toSnap, chairWidthM, 'avoid-lastresort');
    if (altPath) {
      const alt = summarizeRoute(graph, altPath, chair, 'avoid-lastresort');
      if (alt.distanceM <= a.distanceM * 1.5) alternative = { ...alt, extraMeters: alt.distanceM - a.distanceM };
    }
  }
  if (alternative) {
    a.summary = avoidSentence(alternative.extraMeters) + a.summary;
  }
  a.alternative = alternative;
  // 既有欄位保留：alternatives 現在放的是「避開下車道」那條（沒有就空陣列）。
  a.alternatives = alternative ? [alternative] : [];
  return a;
}
