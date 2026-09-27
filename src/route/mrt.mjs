// Pure helpers for Taipei Metro station lookup, ride planning and platform distances.
import { existsSync, readFileSync } from 'node:fs';
import { parseAddress } from '../address.mjs';

const DATA_FILE = new URL('../../data/taipei-mrt.json', import.meta.url).pathname;
const PLATFORM_FILE = new URL('../../data/mrt-platforms.json', import.meta.url).pathname;
export const MRT_RADIUS_M = 1500;
export const MRT_MAX_STATIONS = 3;
// 比較行程時，每轉乘一次當成多推 300 m（Jason 2026-09-27 定）。月台上到電梯的距離已經另外算在
// 推行距離裡，這 300 m 代表大廳換線和多搭兩次電梯。
export const MRT_TRANSFER_PENALTY_M = 300;
const EARTH_RADIUS_M = 6371008.8;

function loadJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function loadMrt() {
  try {
    if (!existsSync(DATA_FILE) || !existsSync(PLATFORM_FILE)) throw new Error('missing data');
    const data = loadJson(DATA_FILE);
    const platforms = loadJson(PLATFORM_FILE);
    const byId = new Map();
    const bySid = new Map();
    for (const station of data.stations) {
      bySid.set(station.sid, station);
      for (const id of station.ids) byId.set(id, station);
    }
    return { ...data, platforms, byId, bySid };
  } catch {
    const e = new Error('找不到捷運資料，請先執行 npm run build-mrt-data。');
    e.status = 503;
    throw e;
  }
}

function distanceM(aLat, aLng, bLat, bLng) {
  const rad = (degrees) => degrees * Math.PI / 180;
  const dLat = rad(bLat - aLat), dLng = rad(bLng - aLng);
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(x));
}

export function nearbyStations(mrt, lat, lng) {
  return mrt.stations.map((station) => ({
    ...station,
    distanceM: distanceM(lat, lng, station.lat, station.lng),
  }))
    .filter((station) => station.distanceM <= MRT_RADIUS_M)
    .sort((a, b) => a.distanceM - b.distanceM || a.sid.localeCompare(b.sid, 'en'))
    .slice(0, MRT_MAX_STATIONS);
}

function resolveStation(mrt, value) {
  if (value && typeof value === 'object' && Array.isArray(value.ids)) return value;
  if (typeof value === 'string') return mrt.byId.get(value) ?? mrt.bySid.get(value) ?? mrt.stations.find((x) => x.name === value) ?? null;
  return null;
}

const routeKey = (route) => `${route.routeId}\u001f${route.direction}`;
const costLess = (aTransfers, aStops, bTransfers, bStops) => aTransfers < bTransfers || (aTransfers === bTransfers && aStops < bStops);

/**
 * Find a route with the fewest route changes first, then the fewest station-to-station hops.
 * Opposite directions in one TDX RouteID remain distinct directed services during the search.
 */
export function ridePlan(mrt, fromValue, toValue) {
  const fromStation = resolveStation(mrt, fromValue);
  const toStation = resolveStation(mrt, toValue);
  if (!fromStation || !toStation) return null;
  if (fromStation.sid === toStation.sid) return { legs: [], transfers: [], stops: 0 };

  const outgoing = new Map();
  for (const route of mrt.routes) {
    const key = routeKey(route);
    for (let i = 0; i < route.stations.length - 1; i++) {
      const fromId = route.stations[i], toId = route.stations[i + 1];
      const station = mrt.byId.get(fromId), nextStation = mrt.byId.get(toId);
      if (!station || !nextStation || station.sid === nextStation.sid) continue;
      if (!outgoing.has(station.sid)) outgoing.set(station.sid, []);
      outgoing.get(station.sid).push({
        route, key, fromId, toId, fromSid: station.sid, toSid: nextStation.sid,
      });
    }
  }

  const start = { sid: fromStation.sid, stationId: null, key: null, transfers: 0, stops: 0, tie: '', path: [] };
  const queue = [start];
  const best = new Map([[`${start.sid}|*|*`, { transfers: 0, stops: 0, tie: '' }]]);
  let goal = null;
  while (queue.length) {
    queue.sort((a, b) => a.transfers - b.transfers || a.stops - b.stops || a.tie.localeCompare(b.tie, 'en'));
    const current = queue.shift();
    const stateKey = `${current.sid}|${current.key ?? '*'}|${current.stationId ?? '*'}`;
    const known = best.get(stateKey);
    if (!known || known.transfers !== current.transfers || known.stops !== current.stops || known.tie !== current.tie) continue;
    if (current.sid === toStation.sid && current.path.length) { goal = current; break; }

    for (const edge of outgoing.get(current.sid) ?? []) {
      if (current.key === edge.key && current.stationId !== edge.fromId) continue;
      const transfers = current.transfers + (current.key && current.key !== edge.key ? 1 : 0);
      const stops = current.stops + 1;
      const tie = `${current.tie}/${edge.route.routeId}:${edge.route.direction}:${edge.fromId}:${edge.toId}`;
      const next = { sid: edge.toSid, stationId: edge.toId, key: edge.key, transfers, stops, tie, path: [...current.path, edge] };
      const key = `${next.sid}|${next.key}|${next.stationId}`;
      const prev = best.get(key);
      if (prev && !costLess(transfers, stops, prev.transfers, prev.stops) && !(transfers === prev.transfers && stops === prev.stops && tie.localeCompare(prev.tie, 'en') < 0)) continue;
      best.set(key, { transfers, stops, tie });
      queue.push(next);
    }
  }
  if (!goal) return null;

  const legs = [];
  for (const edge of goal.path) {
    let leg = legs.at(-1);
    if (!leg || leg._key !== edge.key) {
      leg = {
        routeId: edge.route.routeId,
        direction: edge.route.direction,
        lineId: edge.route.lineId,
        from: edge.fromId,
        to: edge.toId,
        stops: 1,
        stationIds: [edge.fromId, edge.toId],
        _key: edge.key,
      };
      legs.push(leg);
    } else {
      leg.to = edge.toId;
      leg.stops++;
      leg.stationIds.push(edge.toId);
    }
  }
  const transfers = [];
  for (let i = 1; i < legs.length; i++) {
    const fromId = legs[i - 1].to, toId = legs[i].from;
    const station = mrt.byId.get(fromId);
    transfers.push({ sid: station?.sid ?? null, station: station?.name ?? fromId, from: fromId, to: toId });
  }
  for (const leg of legs) delete leg._key;
  return { legs, transfers, stops: goal.stops };
}

export function trainChoice(mrt, fromValue, toValue) {
  const fromStation = resolveStation(mrt, fromValue);
  const toStation = resolveStation(mrt, toValue);
  if (!fromStation || !toStation) return { toward: [], avoid: [], next: [] };
  const fromIds = new Set(fromStation.ids), toIds = new Set(toStation.ids);
  const nextIds = new Set();
  for (const route of mrt.routes) {
    for (let i = 0; i < route.stations.length - 1; i++) {
      if (!fromIds.has(route.stations[i])) continue;
      if (route.stations.slice(i + 1).some((id) => toIds.has(id))) nextIds.add(route.stations[i + 1]);
    }
  }

  const toward = new Set(), avoid = new Set();
  for (const route of mrt.routes) {
    const terminalId = route.terminal ?? route.stations.at(-1);
    const terminalName = mrt.byId.get(terminalId)?.name ?? terminalId;
    for (let i = 0; i < route.stations.length - 1; i++) {
      if (!fromIds.has(route.stations[i]) || !nextIds.has(route.stations[i + 1])) continue;
      if (route.stations.slice(i + 1).some((id) => toIds.has(id))) toward.add(terminalName);
      else avoid.add(terminalName);
    }
  }
  for (const name of toward) avoid.delete(name);
  const next = [...nextIds].map((id) => mrt.byId.get(id)?.name ?? id);
  return { toward: [...toward].sort(), avoid: [...avoid].sort(), next: [...new Set(next)].sort() };
}

function lineFor(mrt, stationId, lineId) {
  if (lineId && mrt.lines[lineId]) return mrt.lines[lineId];
  const prefix = String(stationId).match(/^(BR|BL|R|G|O)/)?.[1];
  return mrt.lines[prefix] ?? mrt.lines.R;
}

function withExactChosen(info, exact) {
  Object.defineProperty(info, '_exactChosenM', { value: exact, enumerable: false });
  return info;
}

function estimatedPlatform(mrt, stationId, lineId, car) {
  const station = mrt.byId.get(stationId);
  const chosen = car === 'tail' ? 'tail' : 'head';
  const trainSpanM = lineFor(mrt, stationId, lineId).trainSpanM;
  return withExactChosen({
    curated: false,
    estimated: true,
    chosenM: trainSpanM / 2,
    elevatorText: station?.elevatorText ?? '',
    mapUrl: station?.mapUrl ?? null,
    chosen,
  }, trainSpanM / 2);
}

export function platformInfo(mrt, stationId, { next = null, prev = null, lineId = null, car = 'head' } = {}) {
  const chosen = car === 'tail' ? 'tail' : 'head';
  const platformData = mrt.platforms.stations?.[stationId];
  if (!platformData || (!next && !prev)) return estimatedPlatform(mrt, stationId, lineId, chosen);
  const key = next ? 'next' : 'prev';
  const expected = next ?? prev;
  const matches = platformData.platforms.filter((platform) => platform[key] === expected);
  if (!matches.length) return estimatedPlatform(mrt, stationId, lineId, chosen);

  const trainSpanM = lineFor(mrt, stationId, lineId).trainSpanM;
  const choices = matches.map((platform) => {
    const available = platformData.elevators.filter((elevator) => elevator.serves.includes(platform.platform));
    if (!available.length) return null;
    const headX = platform.headZoneX;
    const tailX = platform.tailZoneX ?? headX - platform.travel * trainSpanM * platformData.pxPerM;
    const nearest = (x) => {
      const elevator = available.map((candidate) => ({
        elevatorLabel: candidate.label,
        rawM: Math.abs(x - candidate.x) / platformData.pxPerM,
      })).sort((a, b) => a.rawM - b.rawM || a.elevatorLabel.localeCompare(b.elevatorLabel))[0];
      return { m: +elevator.rawM.toFixed(1), elevatorLabel: elevator.elevatorLabel, rawM: elevator.rawM };
    };
    const head = nearest(headX), tail = nearest(tailX);
    const chosenDistance = chosen === 'tail' ? tail : head;
    return {
      curated: true,
      platform: platform.platform,
      towardLabel: platform.towardLabel,
      head: { m: head.m, elevatorLabel: head.elevatorLabel },
      tail: { m: tail.m, elevatorLabel: tail.elevatorLabel },
      chosen,
      chosenM: chosenDistance.m,
      rawChosenM: chosenDistance.rawM,
    };
  }).filter(Boolean).sort((a, b) => a.rawChosenM - b.rawChosenM || a.platform.localeCompare(b.platform, 'en'));
  if (!choices.length) return estimatedPlatform(mrt, stationId, lineId, chosen);
  const best = choices[0];
  const result = {
    curated: true,
    platform: best.platform,
    towardLabel: best.towardLabel,
    head: best.head,
    tail: best.tail,
    chosen,
    chosenM: best.chosenM,
  };
  if (choices.length > 1) result.note = '終點站兩邊月台都可能發車，看月台螢幕。';
  return withExactChosen(result, best.rawChosenM);
}

function normalizeText(value) {
  return String(value ?? '').replaceAll('臺', '台').replace(/[０-９]/g, (char) => String.fromCharCode(char.charCodeAt(0) - 0xfee0)).replace(/\s+/g, '');
}

const ADDRESS_FIELDS = ['road', 'section', 'lane', 'alley', 'number', 'sub'];

export function exitDirectMatch(exit, destInput) {
  const destination = parseAddress(destInput);
  const destinationParsed = destination?.parsed;
  if (!destinationParsed) return null;
  if (destinationParsed.number != null) {
    const exitParsed = parseAddress(exit?.desc)?.parsed;
    if (!exitParsed || ADDRESS_FIELDS.some((field) => exitParsed[field] !== destinationParsed[field])) return null;
    return 'address';
  }
  const needle = normalizeText(destInput);
  if (needle.length < 3) return null;
  return normalizeText(exit?.desc).includes(needle) ? 'landmark' : null;
}
