// /api/route orchestration: geocode both ends, snap to the graph, compute the two routes,
// and combine with the existing building-layer verdict at the destination.
import { CHAIR_PRESETS } from '../chairs.mjs';
import { check } from '../lookup.mjs';
import { RouteGraph } from './graph.mjs';
import { geocode, GeocodeError } from './geocode.mjs';
import { computeRoutes } from './route.mjs';
import { FINAL_RANK, ROUTE_VERDICTS } from './judge.mjs';

export class RouteInputError extends Error { constructor(message) { super(message); this.status = 422; } }

let graph = null;
export function getGraph() {
  if (!graph) {
    try {
      graph = RouteGraph.load();
    } catch {
      const e = new Error('找不到 data/taipei-route.json，請先執行 npm run fetch-route-data && npm run build-route-graph。');
      e.status = 503;
      throw e;
    }
  }
  return graph;
}

const isLatLng = (s) => /^\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*$/.test(s ?? '');

function snapOr422(g, point, label) {
  const s = g.snap(point.lat, point.lng);
  if (!s) throw new RouteInputError(`${label}：(${point.lat}, ${point.lng}) 100 m 內沒有可步行的 OSM 路段，可能在臺北市外或離路網太遠。`);
  return s;
}

/** Worse of route verdict and elevator verdict; both are always reported in the reason. */
function finalVerdict(route, elevator) {
  const routeLabel = ROUTE_VERDICTS[route.verdict].label;
  if (!elevator) return { verdict: routeLabel, verdictKey: route.verdict, reason: '目的地是座標不是門牌，最後一百公尺的判定只看路線。', route: route.verdict, elevator: null };
  // 目的地地址還沒快取、人也還沒輸入驗證碼：路線已經算好了，先回總判定＝路線判定，
  // 前端在「B 門口 → 電梯」那一步顯示驗證碼，驗過再重跑。
  if (elevator.needCaptcha) return { verdict: routeLabel, verdictKey: route.verdict, pending: 'elevator', reason: '路線已算好；電梯還沒查，輸入驗證碼後補上。', route: route.verdict, elevator: null };
  if (elevator.error) return { verdict: routeLabel, verdictKey: route.verdict, reason: `路線：${routeLabel}。電梯查詢失敗：${elevator.error}`, route: route.verdict, elevator: null };
  const r = FINAL_RANK[route.verdict], e = FINAL_RANK[elevator.verdictKey];
  const worseIsElevator = e >= r;
  return {
    verdict: worseIsElevator ? elevator.verdict : routeLabel, verdictKey: worseIsElevator ? elevator.verdictKey : route.verdict,
    route: route.verdict, elevator: elevator.verdictKey,
    reason: `路線：${routeLabel}。目的地電梯：${elevator.verdict}。兩者取較差的當最後一百公尺的判定。`,
  };
}

/**
 * { from, to, floor, chair, customChair } →
 * { route: { verdict, summary, worst, segments, alternatives, … }, elevator: <check() result | {needCaptcha:true} | null>, final: { verdict, reason } }
 *
 * 目的地地址還沒快取時，電梯那一格回 { needCaptcha: true, message }，HTTP 200，路線照常回傳；
 * final 會帶 pending: 'elevator'，前端在電梯那一步顯示驗證碼，驗過再重跑整趟。
 */
export async function routeApi(registry, { from, to, floor = '1', chair = 'Leon', customChair = null }) {
  const chairSpec = customChair ?? CHAIR_PRESETS[chair] ?? CHAIR_PRESETS.Leon;
  if (!from?.trim()) throw new RouteInputError('請輸入出發點 A（臺北市地址或 lat,lng）。');
  if (!to?.trim()) throw new RouteInputError('請輸入目的地 B（臺北市地址或 lat,lng）。');
  const g = getGraph();
  const [gFrom, gTo] = await Promise.all([geocode(from), geocode(to)]);
  const sFrom = snapOr422(g, gFrom, '出發點 A');
  const sTo = snapOr422(g, gTo, '目的地 B');
  const route = computeRoutes(g, sFrom, sTo, chairSpec);
  if (!route) throw new RouteInputError('這兩點之間找不到不經樓梯的路線。');

  // 目的地地址還沒快取時，接住 needCaptcha：路線不受影響，照常回傳，電梯那一格換成 needCaptcha 訊息。
  // 卡片（final）在 finalVerdict 裡會帶 pending: 'elevator'；驗證碼是前端在電梯那一步處理的。
  let elevator = null;
  if (!isLatLng(to)) {
    try {
      elevator = await check(registry, { address: to, floor, chair, live: false, customChair });
    } catch (e) {
      if (!e.needCaptcha) throw e;
      elevator = { needCaptcha: true, message: '目的地地址還沒有快取，請輸入登記系統的驗證碼。' };
    }
  }
  const endFrom = { input: from, lat: gFrom.lat, lng: gFrom.lng, label: gFrom.label, level: gFrom.level, snapM: +sFrom.distM.toFixed(1) };
  const endTo = { input: to, lat: gTo.lat, lng: gTo.lng, label: gTo.label, level: gTo.level, snapM: +sTo.distM.toFixed(1) };
  // 替代路線（避開 LAST_RESORT）如果存在，也要有自己的起終點，卡片才能單獨畫它。
  const alternative = route.alternative ? { ...route.alternative, from: endFrom, to: endTo, chair: { name: customChair ? 'Custom' : chair, width: chairSpec.width } } : null;
  return {
    route: {
      ...route,
      alternative,
      alternatives: alternative ? [alternative] : [],
      from: endFrom,
      to: endTo,
      chair: { name: customChair ? 'Custom' : chair, width: chairSpec.width },
    },
    elevator,
    final: finalVerdict(alternative ?? route, elevator),
  };
}

export { GeocodeError };
