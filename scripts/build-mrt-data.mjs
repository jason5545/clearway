// Build deterministic station, route, exit and elevator data from audited raw snapshots.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const RAW = new URL('../data/raw/mrt/', import.meta.url).pathname;
const OUT = new URL('../data/taipei-mrt.json', import.meta.url).pathname;
const FILES = {
  station: 'tdx-station.json',
  stationOfRoute: 'tdx-station-of-route.json',
  stationFacility: 'tdx-station-facility.json',
  line: 'tdx-line.json',
  trtc: 'trtc-stationdetail.json',
};
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const inputs = Object.fromEntries(Object.entries(FILES).map(([key, file]) => {
  const bytes = readFileSync(join(RAW, file));
  return [key, { file, bytes, sha256: hash(bytes), data: JSON.parse(bytes.toString('utf8')) }];
}));
const { station: tdxStations, stationOfRoute: routeRows, stationFacility: facilityRows, line: lineRows, trtc: trtcRows } = Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, v.data]));

const lineSpecs = { R: [6, 23.5, 141], BL: [6, 23.5, 141], G: [6, 23.5, 141], O: [6, 23.5, 141], BR: [4, 13.78, 55.12] };
const tdxLineById = new Map(lineRows.map((line) => [line.LineID, line]));
const lines = {};
for (const lineId of ['R', 'BL', 'G', 'O', 'BR']) {
  const line = tdxLineById.get(lineId);
  if (!line) throw new Error(`TDX Line 缺少 ${lineId}。`);
  const [cars, carLengthM, trainSpanM] = lineSpecs[lineId];
  lines[lineId] = { name: line.LineName.Zh_tw, cars, carLengthM, trainSpanM };
}

const tdxIds = new Set(tdxStations.map((station) => station.StationID));
const facilityById = new Map(facilityRows.map((station) => [station.StationID, station]));
const idToSid = new Map();
const stations = [];
for (const response of trtcRows) {
  const stationInfo = response?.stationInfo;
  if (!stationInfo?.Name) continue;
  const ids = String(stationInfo.Label ?? '').split(/[,，、\s]+/).map((id) => id.trim()).filter((id) => id && !id.startsWith('Y'));
  for (const id of ids) {
    if (!tdxIds.has(id)) continue;
    if (idToSid.has(id)) throw new Error(`TDX StationID ${id} 重複對到 SID ${idToSid.get(id)} 與 ${stationInfo.SID}。`);
    idToSid.set(id, stationInfo.SID);
  }
  const coords = stationInfo.StationCoordinates ?? {};
  const elevatorText = String(stationInfo.Elevator ?? '')
    .replace(/<br\s*\/?>|\r\n?/gi, '\n')
    .split('\n').map((line) => line.trim()).filter(Boolean).join('\n');
  const exitRows = (response.stationExitInfoList ?? []).map((exit) => {
    const coordinate = exit.ExitCoordinates ?? {};
    return {
      no: String(exit.ExitNO ?? ''),
      kind: exit.Type1 === '1' ? 'elevator' : exit.Disabled === '1' ? 'accessible' : 'none',
      lat: coordinate.Latitude == null ? null : Number(coordinate.Latitude),
      lng: coordinate.Longitude == null ? null : Number(coordinate.Longitude),
      desc: String(exit.Describe ?? ''),
      note: String(exit.Note ?? ''),
    };
  });
  const mapUrl = ids.map((id) => facilityById.get(id)?.FacilityMapURLs?.[0]?.MapURL).find(Boolean) ?? null;
  stations.push({
    sid: String(stationInfo.SID),
    name: stationInfo.Name,
    ids,
    lat: Number(coords.Latitude),
    lng: Number(coords.Longitude),
    elevatorText,
    mapUrl,
    exits: exitRows,
  });
}
stations.sort((a, b) => a.sid.localeCompare(b.sid, 'en'));
const missing = [...tdxIds].filter((id) => !idToSid.has(id)).sort();
if (missing.length) throw new Error(`官網 Label 無法對應 TDX StationID：${missing.join('、')}`);

const stationById = new Map(tdxStations.map((station) => [station.StationID, station]));
const routes = routeRows.map((route) => {
  const routeStations = route.Stations.map((station) => station.StationID);
  for (const id of routeStations) if (!stationById.has(id)) throw new Error(`TDX route ${route.RouteID} 引用了未知 StationID ${id}。`);
  return {
    routeId: route.RouteID,
    lineId: route.LineID,
    direction: route.Direction,
    stations: routeStations,
    terminal: routeStations.at(-1),
  };
});
const exits = stations.reduce((sum, station) => sum + station.exits.length, 0);
const data = {
  meta: {
    sources: {
      tdxStation: '交通部 TDX Rail/Metro/Station',
      tdxStationOfRoute: '交通部 TDX Rail/Metro/StationOfRoute',
      tdxStationFacility: '交通部 TDX Rail/Metro/StationFacility',
      tdxLine: '交通部 TDX Rail/Metro/Line',
      trtcStationdetail: '臺北捷運公司 stationdetail 公開網頁 API',
    },
    sha256: Object.fromEntries(Object.entries(inputs).map(([key, value]) => [key, value.sha256])),
    counts: {
      tdxStations: tdxStations.length,
      routes: routes.length,
      facilities: facilityRows.length,
      lines: lineRows.length,
      stations: stations.length,
      stationIds: idToSid.size,
      exits,
      elevatorExits: stations.reduce((sum, station) => sum + station.exits.filter((exit) => exit.kind === 'elevator').length, 0),
      accessibleWithoutElevator: stations.reduce((sum, station) => sum + station.exits.filter((exit) => exit.kind === 'accessible').length, 0),
    },
  },
  lines,
  stations,
  routes,
};
writeFileSync(OUT, `${JSON.stringify(data, null, 2)}\n`);
console.log(`建立 data/taipei-mrt.json：${stations.length} 站、${routes.length} 條 route、${exits} 個出口。`);
for (const [key, value] of Object.entries(inputs)) console.log(`  ${value.file}: sha256 ${value.sha256}`);
