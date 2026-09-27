import { readFileSync } from 'node:fs';

const data = JSON.parse(readFileSync(new URL('../data/taipei-mrt.json', import.meta.url), 'utf8'));
const measured = JSON.parse(readFileSync(new URL('../data/mrt-platforms.json', import.meta.url), 'utf8'));
const stations = measured.stations ?? {};
const stationById = new Map(data.stations.flatMap((station) => station.ids.map((id) => [id, station])));
const edges = new Set();
for (const route of data.routes) {
  for (let index = 0; index < route.stations.length - 1; index++) {
    edges.add(`${route.stations[index]}>${route.stations[index + 1]}`);
  }
}

const gold = {
  R19: { pxPerM: 13.3759, platforms: { '1': [374, -1], '2': [2260, 1] }, elevators: [1320, 2646] },
  R18: { pxPerM: 16.9362, platforms: { '1': [336, -1], '2': [2724, 1] }, elevators: [1518] },
  R03: { pxPerM: 9.8582, platforms: { '1': [749, -1], '2': [2139, 1] }, elevators: [1470] },
};
const errors = [];
const stationLengths = [];
const finite = (value) => typeof value === 'number' && Number.isFinite(value);
const median = (values) => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const fmt = (value) => value == null ? '—' : value.toFixed(1);

for (const [id, expected] of Object.entries(gold)) {
  const actual = stations[id];
  if (!actual) { errors.push(`${id} gold 資料遺失`); continue; }
  if (actual.pxPerM !== expected.pxPerM) errors.push(`${id} gold pxPerM 改變`);
  for (const [platformId, [head, travel]] of Object.entries(expected.platforms)) {
    const platform = actual.platforms?.find((item) => item.platform === platformId);
    if (!platform || platform.headZoneX !== head || platform.travel !== travel) errors.push(`${id} ${platformId} 月台 gold 數字改變`);
  }
  if (JSON.stringify(actual.elevators?.map((item) => item.x)) !== JSON.stringify(expected.elevators)) {
    errors.push(`${id} gold 電梯座標改變`);
  }
}

for (const [id, station] of Object.entries(stations).sort(([a], [b]) => a.localeCompare(b, 'en'))) {
  const source = stationById.get(id);
  if (!source) errors.push(`${id} 不是 TDX 站碼`);
  if (source && station.sid !== source.sid) errors.push(`${id} sid 應為 ${source.sid}，實際為 ${station.sid}`);
  if (!finite(station.pxPerM) || station.pxPerM <= 0) {
    errors.push(`${id} pxPerM 無效`);
    continue;
  }
  if (!/^(image-px|pdf-pt) p\d+(?: .+)?$/.test(station.coord ?? '') && !gold[id]) {
    errors.push(`${id} 缺少有效的 coord 與頁碼`);
  }
  const platforms = station.platforms ?? [];
  const elevators = station.elevators ?? [];
  if (!platforms.length) errors.push(`${id} 沒有月台資料`);
  const fallbackMidpoint = platforms.length === 2 && platforms.every((item) => finite(item.headZoneX))
    ? (platforms[0].headZoneX + platforms[1].headZoneX) / 2 : null;
  const lengths = [];
  const distances = [];
  for (const platform of platforms) {
    const label = `${id} ${platform.platform ?? '?'} 月台`;
    if (platform.next && !edges.has(`${id}>${platform.next}`)) errors.push(`${label} next ${platform.next} 不在 TDX 相鄰路線`);
    if (platform.prev && !edges.has(`${platform.prev}>${id}`)) errors.push(`${label} prev ${platform.prev} 不在 TDX 相鄰路線`);
    if (!platform.next && !platform.prev) errors.push(`${label} 沒有 next 或 prev`);
    if (platform.travel !== 1 && platform.travel !== -1) errors.push(`${label} travel 只能是 1 或 -1`);
    if (!finite(platform.headZoneX)) errors.push(`${label} headZoneX 無效`);
    if (platform.tailZoneX !== undefined && !finite(platform.tailZoneX)) errors.push(`${label} tailZoneX 無效`);
    const available = elevators.filter((elevator) => elevator.serves?.includes(platform.platform));
    if (!available.length) errors.push(`${label} 沒有任何可達的月台電梯`);

    const range = platform.range;
    const validRange = Array.isArray(range) && range.length === 2 && range.every(finite) && range[1] > range[0];
    if (range !== undefined && !validRange) errors.push(`${label} range 應為 [起點, 終點]`);
    if (!validRange && !gold[id]) errors.push(`${label} 缺少可量測的月台範圍`);
    if (validRange) lengths.push((range[1] - range[0]) / station.pxPerM);
    const midpoint = validRange ? (range[0] + range[1]) / 2 : fallbackMidpoint;
    if (!id.startsWith('BR') && finite(platform.headZoneX) && midpoint != null
      && (platform.headZoneX - midpoint) * platform.travel <= 0) {
      errors.push(`${label} 頭端輪椅區不在前進方向那一側`);
    }
    if (!id.startsWith('BR') && midpoint == null) errors.push(`${label} 缺少月台範圍，無法檢查頭端方向`);
    if (available.some((elevator) => !finite(elevator.x))) errors.push(`${label} 電梯座標無效`);
    if (!available.length || available.some((elevator) => !finite(elevator.x))
      || !finite(platform.headZoneX) || ![1, -1].includes(platform.travel)) continue;
    const tailX = platform.tailZoneX ?? platform.headZoneX - platform.travel * data.lines[id.match(/^(BR|BL|R|G|O)/)?.[1]]?.trainSpanM * station.pxPerM;
    const nearestM = (point) => Math.min(...available.map((elevator) => Math.abs(point - elevator.x) / station.pxPerM));
    distances.push(`${platform.platform}: 頭 ${fmt(nearestM(platform.headZoneX))} m／尾 ${fmt(nearestM(tailX))} m`);
  }
  const length = median(lengths);
  if (length != null) stationLengths.push({ id, length });
  console.log(`${id} ${station.name}｜月台 ${fmt(length)} m｜${distances.join('；')}`);
}

const missing = [...stationById.keys()].filter((id) => !stations[id]).sort((a, b) => a.localeCompare(b, 'en'));
console.log(`\n涵蓋 ${Object.keys(stations).length}/${stationById.size} 個 TDX 站碼；尚未整理：${missing.length ? missing.join('、') : '無'}`);
const middle = median(stationLengths.map((entry) => entry.length));
if (middle != null) {
  const min = Math.min(...stationLengths.map((entry) => entry.length));
  const max = Math.max(...stationLengths.map((entry) => entry.length));
  const outliers = stationLengths.filter((entry) => Math.abs(entry.length / middle - 1) > 0.15);
  console.log(`月台長度分布：${stationLengths.length} 站，最短 ${fmt(min)} m，中位數 ${fmt(middle)} m，最長 ${fmt(max)} m`);
  console.log(`偏離中位數 ±15%：${outliers.length ? outliers.map((entry) => `${entry.id} ${fmt(entry.length)} m`).join('、') : '無'}`);
}
if (errors.length) {
  console.error(`\n硬錯誤 ${errors.length} 項：`);
  for (const error of errors) console.error(`- ${error}`);
  process.exitCode = 1;
} else {
  console.log('硬錯誤：無');
}
