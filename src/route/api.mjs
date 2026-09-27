// /api/route orchestration: walk-only routes or a complete station-elevator metro trip.
import { CHAIR_PRESETS } from '../chairs.mjs';
import { check } from '../lookup.mjs';
import { RouteGraph } from './graph.mjs';
import { geocode, GeocodeError } from './geocode.mjs';
import { computeRoutes } from './route.mjs';
import { FINAL_RANK, ROUTE_VERDICTS } from './judge.mjs';
import { exitDirectMatch, loadMrt, MRT_TRANSFER_PENALTY_M, nearbyStations, platformInfo, ridePlan, trainChoice } from './mrt.mjs';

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
function finalVerdict(route, elevator, mrt = false) {
  const routeLabel = ROUTE_VERDICTS[route.verdict].label;
  const routeLead = mrt ? `路線（兩段步行）：${routeLabel}。` : `路線：${routeLabel}。`;
  if (!elevator) return {
    verdict: routeLabel,
    verdictKey: route.verdict,
    reason: mrt ? `${routeLead}目的地電梯：座標沒有電梯資料。` : '目的地是座標不是門牌，最後一百公尺的判定只看路線。',
    route: route.verdict,
    elevator: null,
  };
  if (elevator.needCaptcha) return {
    verdict: routeLabel,
    verdictKey: route.verdict,
    pending: 'elevator',
    reason: mrt ? `${routeLead}目的地電梯：尚未查詢，輸入驗證碼後補上。` : '路線已算好；電梯還沒查，輸入驗證碼後補上。',
    route: route.verdict,
    elevator: null,
  };
  if (elevator.error) return {
    verdict: routeLabel,
    verdictKey: route.verdict,
    reason: mrt ? `${routeLead}目的地電梯查詢失敗：${elevator.error}` : `路線：${routeLabel}。電梯查詢失敗：${elevator.error}`,
    route: route.verdict,
    elevator: null,
  };
  const r = FINAL_RANK[route.verdict], e = FINAL_RANK[elevator.verdictKey];
  const worseIsElevator = e >= r;
  return {
    verdict: worseIsElevator ? elevator.verdict : routeLabel,
    verdictKey: worseIsElevator ? elevator.verdictKey : route.verdict,
    route: route.verdict,
    elevator: elevator.verdictKey,
    reason: mrt
      ? `${routeLead}目的地電梯：${elevator.verdict}。兩者取較差的當最後一百公尺的判定。`
      : `路線：${routeLabel}。目的地電梯：${elevator.verdict}。兩者取較差的當最後一百公尺的判定。`,
  };
}

function endpoint(input, point, snap) {
  return { input, lat: point.lat, lng: point.lng, label: point.label, level: point.level, snapM: +snap.distM.toFixed(1) };
}

/** Shared wrapper so walk mode and each MRT access/egress segment have the same route shape. */
function routeWithEndpoints(route, from, to, chairName, chairSpec, customChair) {
  const chair = { name: customChair ? 'Custom' : chairName, width: chairSpec.width };
  const alternative = route.alternative ? { ...route.alternative, from, to, chair } : null;
  return { ...route, alternative, alternatives: alternative ? [alternative] : [], from, to, chair };
}

function routeVerdict(route) {
  return route.alternative ?? route;
}

async function checkDestination(registry, { to, floor, chair, customChair }) {
  if (isLatLng(to)) return null;
  try {
    return await check(registry, { address: to, floor, chair, live: false, customChair });
  } catch (e) {
    if (!e.needCaptcha) throw e;
    return { needCaptcha: true, message: '目的地地址還沒有快取，請輸入登記系統的驗證碼。' };
  }
}

function rank(route) {
  return ROUTE_VERDICTS[route.verdict]?.rank ?? Number.MAX_SAFE_INTEGER;
}

function accessExit(station, exit, route, exitSnap, origin, chairName, chairSpec, customChair) {
  const walk = routeWithEndpoints(route, origin, endpoint(`${station.name} ${exit.no}`, { lat: exit.lat, lng: exit.lng, label: exit.desc, level: 'station-exit' }, exitSnap), chairName, chairSpec, customChair);
  return { station, exit, walk, effective: routeVerdict(walk) };
}

function egressExit(station, exit, route, exitSnap, destination, destInput, chairName, chairSpec, customChair) {
  const directMatch = exitDirectMatch(exit, destInput);
  const walk = routeWithEndpoints(route, endpoint(`${station.name} ${exit.no}`, { lat: exit.lat, lng: exit.lng, label: exit.desc, level: 'station-exit' }, exitSnap), destination, chairName, chairSpec, customChair);
  return { station, exit: { ...exit, directMatch }, walk, effective: routeVerdict(walk) };
}

function compareAccess(a, b) {
  return rank(a.effective) - rank(b.effective)
    || a.effective.distanceM - b.effective.distanceM
    || a.exit.no.localeCompare(b.exit.no, 'en');
}

function compareEgress(a, b) {
  return Number(Boolean(b.exit.directMatch)) - Number(Boolean(a.exit.directMatch))
    || rank(a.effective) - rank(b.effective)
    || a.effective.distanceM - b.effective.distanceM
    || a.exit.no.localeCompare(b.exit.no, 'en');
}

function stationSummary(station) {
  return { ids: station.ids, sid: station.sid, name: station.name };
}

function exitSummary(exit) {
  return { no: exit.no, kind: exit.kind, desc: exit.desc, note: exit.note, lat: exit.lat, lng: exit.lng };
}

// 轉乘不再絕對優先：換算成推行距離一起比，少轉一次但要多推很遠的走法就不會被選上。
const tripScore = (trip) => trip.pushExact + trip.plan.transfers.length * MRT_TRANSFER_PENALTY_M;

function compareTrip(a, b) {
  return a.walkRank - b.walkRank
    || tripScore(a) - tripScore(b)
    || a.plan.stops - b.plan.stops
    || a.stationKey.localeCompare(b.stationKey, 'en');
}

async function walkAtStation(g, point, station, direction, destInput, chairName, chairSpec, customChair, originEndpoint, destinationEndpoint) {
  const candidates = [];
  for (const exit of station.exits) {
    if (exit.kind === 'none' || !Number.isFinite(exit.lat) || !Number.isFinite(exit.lng)) continue;
    const exitSnap = g.snap(exit.lat, exit.lng);
    if (!exitSnap) continue;
    const fromSnap = direction === 'access' ? g.snap(point.lat, point.lng) : exitSnap;
    const toSnap = direction === 'access' ? exitSnap : g.snap(point.lat, point.lng);
    if (!fromSnap || !toSnap) continue;
    const rawRoute = computeRoutes(g, fromSnap, toSnap, chairSpec);
    if (!rawRoute) continue;
    const candidate = direction === 'access'
      ? accessExit(station, exit, rawRoute, exitSnap, originEndpoint, chairName, chairSpec, customChair)
      : egressExit(station, exit, rawRoute, exitSnap, destinationEndpoint, destInput, chairName, chairSpec, customChair);
    candidates.push(candidate);
  }
  candidates.sort(direction === 'access' ? compareAccess : compareEgress);
  return candidates;
}

function makeRides(mrt, plan, car) {
  const rides = [];
  let pushExact = 0, pushEstimated = false;
  for (const leg of plan.legs) {
    const fromStation = mrt.byId.get(leg.from), toStation = mrt.byId.get(leg.to);
    const board = platformInfo(mrt, leg.from, { next: leg.stationIds[1], lineId: leg.lineId, car });
    const alight = platformInfo(mrt, leg.to, { prev: leg.stationIds.at(-2), lineId: leg.lineId, car });
    const choice = trainChoice(mrt, leg.from, leg.to);
    pushExact += (board._exactChosenM ?? board.chosenM) + (alight._exactChosenM ?? alight.chosenM);
    pushEstimated ||= board.estimated === true || alight.estimated === true;
    rides.push({
      routeId: leg.routeId,
      lineId: leg.lineId,
      lineName: mrt.lines[leg.lineId]?.name ?? leg.lineId,
      cars: mrt.lines[leg.lineId]?.cars ?? 6,
      from: { id: leg.from, name: fromStation.name },
      to: { id: leg.to, name: toStation.name },
      stops: leg.stops,
      toward: choice.toward,
      avoid: choice.avoid,
      board,
      alight,
      path: leg.stationIds.map((id) => {
        const station = mrt.byId.get(id);
        return [station.lat, station.lng];
      }),
    });
  }
  return { rides, pushExact, pushEstimated };
}

function tripVerdict(access, egress) {
  return rank(access.effective) >= rank(egress.effective) ? access.effective.verdict : egress.effective.verdict;
}

function makeCandidate(mrt, access, egress, plan, car) {
  const ride = makeRides(mrt, plan, car);
  const pushExact = access.effective.distanceM + ride.pushExact + egress.effective.distanceM;
  const verdict = tripVerdict(access, egress);
  return {
    access,
    egress,
    plan,
    rides: ride.rides,
    pushExact,
    pushM: +pushExact.toFixed(1),
    pushEstimated: ride.pushEstimated,
    verdict,
    walkRank: Math.max(rank(access.effective), rank(egress.effective)),
    stationKey: `${access.station.ids.join(',')}|${egress.station.ids.join(',')}`,
  };
}

function publicCandidate(candidate) {
  return {
    access: `${candidate.access.station.name} ${candidate.access.exit.no}`,
    egress: `${candidate.egress.station.name} ${candidate.egress.exit.no}`,
    verdict: candidate.verdict,
    transfers: candidate.plan.transfers.length,
    pushM: candidate.pushM,
    pushEstimated: candidate.pushEstimated,
  };
}

async function planMrt({ g, mrt, from, to, floor, chair, customChair, chairSpec, gFrom, gTo, sFrom, sTo, car, registry }) {
  const fromStations = nearbyStations(mrt, gFrom.lat, gFrom.lng);
  const toStations = nearbyStations(mrt, gTo.lat, gTo.lng);
  if (!fromStations.length) return { fallback: '附近 1.5 km 內沒有捷運站。' };
  if (!toStations.length) return { fallback: '附近 1.5 km 內沒有捷運站。' };
  if (fromStations[0].sid === toStations[0].sid) return { fallback: '起點和終點最近的是同一個捷運站，直接走。' };

  const origin = endpoint(from, gFrom, sFrom), destination = endpoint(to, gTo, sTo);
  const accessBySid = new Map(), egressBySid = new Map();
  for (const station of fromStations) {
    const candidates = await walkAtStation(g, gFrom, station, 'access', to, chair, chairSpec, customChair, origin, null);
    if (candidates[0]) accessBySid.set(station.sid, candidates[0]);
  }
  for (const station of toStations) {
    const candidates = await walkAtStation(g, gTo, station, 'egress', to, chair, chairSpec, customChair, null, destination);
    if (candidates.length) egressBySid.set(station.sid, candidates);
  }

  const trips = [];
  for (const access of accessBySid.values()) {
    for (const egressCandidates of egressBySid.values()) {
      const egress = egressCandidates[0];
      if (access.station.sid === egress.station.sid) continue;
      const plan = ridePlan(mrt, access.station, egress.station);
      if (!plan?.legs.length) continue;
      trips.push(makeCandidate(mrt, access, egress, plan, car));
    }
  }
  if (!trips.length) return { fallback: '附近車站之間沒有可搭乘的捷運路線。' };
  trips.sort(compareTrip);
  const best = trips[0];
  const otherExits = (egressBySid.get(best.egress.station.sid) ?? []).slice(1).map((candidate) => ({
    no: candidate.exit.no,
    kind: candidate.exit.kind,
    desc: candidate.exit.desc,
    walkM: candidate.effective.distanceM,
    verdict: candidate.effective.verdict,
  }));
  const trip = {
    car,
    verdict: best.verdict,
    verdictLabel: ROUTE_VERDICTS[best.verdict].label,
    icon: ROUTE_VERDICTS[best.verdict].icon,
    pushM: best.pushM,
    pushEstimated: best.pushEstimated,
    stops: best.plan.stops,
    access: {
      station: stationSummary(best.access.station),
      exit: exitSummary(best.access.exit),
      walk: best.access.walk,
    },
    rides: best.rides,
    transfers: best.plan.transfers,
    egress: {
      station: stationSummary(best.egress.station),
      exit: best.egress.exit,
      otherExits,
      walk: best.egress.walk,
    },
    candidates: trips.slice(1, 3).map(publicCandidate),
    attribution: '捷運路線資料介接「交通部TDX平臺」；出口與電梯說明：臺北捷運公司官網；月台電梯位置：臺北捷運車站資訊圖（人工判讀）',
  };
  const elevator = await checkDestination(registry, { to, floor, chair, customChair });
  return { trip, elevator, final: finalVerdict({ verdict: trip.verdict }, elevator, true) };
}

/**
 * { from, to, floor, chair, customChair, mrt, car } → walk or MRT trip plus the destination elevator result.
 */
export async function routeApi(registry, { from, to, floor = '1', chair = 'Leon', customChair = null, mrt: useMrt = false, car = 'head' }) {
  const chairSpec = customChair ?? CHAIR_PRESETS[chair] ?? CHAIR_PRESETS.Leon;
  if (!from?.trim()) throw new RouteInputError('請輸入出發點 A（臺北市地址或 lat,lng）。');
  if (!to?.trim()) throw new RouteInputError('請輸入目的地 B（臺北市地址或 lat,lng）。');
  const g = getGraph();
  const [gFrom, gTo] = await Promise.all([geocode(from), geocode(to)]);
  const sFrom = snapOr422(g, gFrom, '出發點 A');
  const sTo = snapOr422(g, gTo, '目的地 B');
  const start = endpoint(from, gFrom, sFrom), end = endpoint(to, gTo, sTo);

  if (useMrt) {
    const mrtData = loadMrt();
    const result = await planMrt({
      g, mrt: mrtData, from, to, floor, chair, customChair, chairSpec, gFrom, gTo, sFrom, sTo,
      car: car === 'tail' ? 'tail' : 'head', registry,
    });
    if (!result.fallback) return { mode: 'mrt', trip: result.trip, elevator: result.elevator, final: result.final };
    const route = computeRoutes(g, sFrom, sTo, chairSpec);
    if (!route) throw new RouteInputError('這兩點之間找不到不經樓梯的路線。');
    const fullRoute = routeWithEndpoints(route, start, end, chair, chairSpec, customChair);
    const elevator = await checkDestination(registry, { to, floor, chair, customChair });
    return { mode: 'walk', mrtNote: result.fallback, route: fullRoute, elevator, final: finalVerdict(routeVerdict(fullRoute), elevator) };
  }

  const route = computeRoutes(g, sFrom, sTo, chairSpec);
  if (!route) throw new RouteInputError('這兩點之間找不到不經樓梯的路線。');
  const fullRoute = routeWithEndpoints(route, start, end, chair, chairSpec, customChair);
  const elevator = await checkDestination(registry, { to, floor, chair, customChair });
  return { route: fullRoute, elevator, final: finalVerdict(routeVerdict(fullRoute), elevator) };
}

export { GeocodeError };
