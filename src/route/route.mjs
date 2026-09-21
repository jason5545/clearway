// Route-level orchestration: snapped points → Dijkstra paths → judged segments → route verdict.
import proj4 from 'proj4';
import { ROADS } from '../address.mjs';
import { judgeSegment, ROUTE_VERDICTS, worseRoute } from './judge.mjs';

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
    const s = t.swIdx >= 0 ? graph.sw[t.swIdx] : null;
    const roadZh = e[2] >= 0 ? graph.names[e[2]] : '';
    const key = s ? `${roadZh}|${t.swIdx}` : `${roadZh}|none`;
    const lastRow = rows[rows.length - 1];
    if (lastRow && lastRow.key === key) {
      lastRow.meters += len;
      for (const p of legPath(graph, leg).slice(1)) lastRow.path.push(p);
      continue;
    }
    const obs = s ? Object.fromEntries(OBS_LABELS.map((k, i) => [k, s.o[i]])) : null;
    const obsTotal = obs ? obs.pole + obs.lamp + obs.hydrant + obs.busStop : 0;
    const v = t.tier === 'STAIRS'
      ? { ...ROUTE_VERDICTS.NG, reason: 'Stairs — not passable by a wheelchair.' }
      : judgeSegment(s ? s.w : null, obsTotal, chairWidthM);
    rows.push({
      key,
      roadZh: roadZh || '(unnamed path)', road: roadZh ? roadEn(roadZh) : '(unnamed path)',
      side: s ? s.d : null, from: s ? graph.names[s.ps] : null, to: s ? graph.names[s.pe] : null,
      polygonId: s ? s.i : null,
      clearM: s ? s.w : null, obstacles: obs, verdict: v.key, icon: v.icon, reason: v.reason,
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
  OK: () => 'Every surveyed section has at least your chair width + 0.30 m clear.',
  CAUTION: () => 'Passable, but the tight sections are edge-to-edge: no margin, no obstacles allowed, full attention the whole way.',
  NG: () => 'At least one section is too narrow for your chair (or blocked by a fixed obstacle).',
  NO_DATA: () => 'Part of this route has no sidewalk survey data — those sections are unknown, not OK.',
};

/** One computed path → the route card's JSON. */
export function summarizeRoute(graph, path, chair, label) {
  const chairWidthM = +(chair.width / 1000).toFixed(3);
  const segments = legsToSegments(graph, path.legs, chairWidthM);
  let verdict = ROUTE_VERDICTS.OK, worst = null, narrowest = null, worstIdx = -1, narrowestIdx = -1;
  segments.forEach((s, i) => {
    const v = ROUTE_VERDICTS[s.verdict];
    verdict = worseRoute(verdict, v);
    if (!worst || v.rank > ROUTE_VERDICTS[worst.verdict].rank || (v.rank === ROUTE_VERDICTS[worst.verdict].rank && (s.clearM ?? 99) < (worst.clearM ?? 99))) { worst = s; worstIdx = i; }
    if (s.clearM != null && (!narrowest || s.clearM < narrowest.clearM)) { narrowest = s; narrowestIdx = i; }
  });
  if (verdict.key === 'OK') { worst = null; worstIdx = -1; }
  const distM = +segments.reduce((a, s) => a + s.meters, 0).toFixed(0);
  const summaryParts = [PLAIN[verdict.key]()];
  if (worst && worst.clearM != null) summaryParts.push(`Worst: ${roadEn(worst.roadZh === '(unnamed path)' ? '' : worst.roadZh) || worst.roadZh} ${worst.from ?? ''}→${worst.to ?? ''} (${worst.side ?? ''}), ${worst.clearM} m clear — ${worst.reason}`);
  else if (worst) summaryParts.push(`Worst: ${worst.road} — ${worst.reason}`);
  if (narrowest && narrowest !== worst) summaryParts.push(`Narrowest measured section: ${narrowest.road} ${narrowest.from ?? ''}→${narrowest.to ?? ''}, ${narrowest.clearM} m.`);
  return {
    kind: label, verdict: verdict.key, icon: verdict.icon, summary: summaryParts.join(' '),
    distanceM: distM, worst, worstIdx, narrowest, narrowestIdx, segments,
  };
}

/** Compute the two routes (shortest + fewest-NG) between two snapped points. */
export function computeRoutes(graph, fromSnap, toSnap, chair) {
  const chairWidthM = +(chair.width / 1000).toFixed(3);
  const shortest = graph.route(fromSnap, toSnap, chairWidthM, 'shortest');
  if (!shortest) return null;
  const a = summarizeRoute(graph, shortest, chair, 'shortest');
  const bPath = graph.route(fromSnap, toSnap, chairWidthM, 'fewest-ng');
  const alternatives = [];
  if (bPath) {
    const sig = (p) => p.legs.map((l) => l.edge).join(',');
    if (sig(bPath) !== sig(shortest)) alternatives.push(summarizeRoute(graph, bPath, chair, 'fewest-blocked'));
  }
  return { ...a, alternatives };
}
