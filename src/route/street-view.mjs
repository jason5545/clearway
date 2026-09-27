import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import proj4 from 'proj4';

const TWD97 = '+proj=tmerc +lat_0=0 +lon_0=121 +k=0.9999 +x_0=250000 +y_0=0 +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs';
const SIDE_HEADING = { 北側: 0, 東側: 90, 南側: 180, 西側: 270 };
// 只有這三種是 Google 對該座標的確定答案；額度、權限、伺服器錯誤與請求失敗都要在下次重查。
const FINAL_STATUSES = new Set(['OK', 'ZERO_RESULTS', 'NOT_FOUND']);
const toTWD97 = (lng, lat) => proj4('WGS84', TWD97, [lng, lat]);
const toWGS84 = (x, y) => proj4(TWD97, 'WGS84', [x, y]);

/** 將路線段 path 按實際長度取中點，回傳六位小數的 WGS84 座標。 */
export function pathMidpoint(path) {
  if (!path?.length) return null;
  const points = path.map(([lat, lng]) => toTWD97(lng, lat));
  const lengths = points.slice(1).map((p, i) => Math.hypot(p[0] - points[i][0], p[1] - points[i][1]));
  const total = lengths.reduce((sum, n) => sum + n, 0);
  let x = points[0][0], y = points[0][1];
  if (total > 0) {
    const target = total / 2;
    let walked = 0;
    for (let i = 0; i < lengths.length; i++) {
      const len = lengths[i];
      if (walked + len >= target) {
        const t = len ? (target - walked) / len : 0;
        x = points[i][0] + (points[i + 1][0] - points[i][0]) * t;
        y = points[i][1] + (points[i + 1][1] - points[i][1]) * t;
        break;
      }
      walked += len;
    }
  }
  const [lng, lat] = toWGS84(x, y);
  return { lat: +lat.toFixed(6), lng: +lng.toFixed(6) };
}

/** Google Maps Street View URL；側別無法對應方位時省略 heading。 */
export function streetViewUrl(point, side = null) {
  if (!point) return null;
  const heading = SIDE_HEADING[side];
  return `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${point.lat.toFixed(6)},${point.lng.toFixed(6)}${heading === undefined ? '' : `&heading=${heading}`}`;
}

/** 將 raw MultiPolygon 的全部頂點平均後轉成六位小數的 WGS84 座標。 */
export function polygonViewpoint(geometry) {
  const vertices = [];
  const visit = (value) => {
    if (!Array.isArray(value)) return;
    if (value.length >= 2 && typeof value[0] === 'number' && typeof value[1] === 'number') vertices.push(value);
    else for (const child of value) visit(child);
  };
  visit(geometry?.coordinates);
  if (!vertices.length) return null;
  const x = vertices.reduce((sum, p) => sum + p[0], 0) / vertices.length;
  const y = vertices.reduce((sum, p) => sum + p[1], 0) / vertices.length;
  const [lng, lat] = toWGS84(x, y);
  return { lat: +lat.toFixed(6), lng: +lng.toFixed(6) };
}

async function readMetadataCache(cacheFile) {
  if (!existsSync(cacheFile)) return {};
  try { return JSON.parse(readFileSync(cacheFile, 'utf8')); } catch { return {}; }
}

/** 有金鑰才查 Static Street View metadata；快取只以座標為 key，不保存金鑰，也不保存暫時性錯誤。 */
export async function attachStreetViewMetadata(rows, {
  apiKey = '', fetchImpl = globalThis.fetch, cacheFile = 'cache/streetview-meta.json', log = () => {},
} = {}) {
  const blank = rows.map((row) => ({ ...row, panoDate: '', panoStatus: '' }));
  if (!apiKey) {
    log('skipped: no GOOGLE_MAPS_API_KEY');
    return blank;
  }
  const cache = await readMetadataCache(cacheFile);
  const pending = new Map();
  for (const row of blank) {
    const key = row.panoLocation;
    if (key && !FINAL_STATUSES.has(cache[key]?.panoStatus)) pending.set(key, row);
  }
  const tasks = [...pending.entries()];
  const fresh = new Map();
  let cursor = 0;
  const worker = async () => {
    while (cursor < tasks.length) {
      const [location] = tasks[cursor++];
      const url = new URL('https://maps.googleapis.com/maps/api/streetview/metadata');
      url.searchParams.set('location', location);
      url.searchParams.set('key', apiKey);
      let result = { panoDate: '', panoStatus: 'REQUEST_ERROR' };
      try {
        const response = await fetchImpl(url);
        if (response.ok === false) throw new Error('metadata request failed');
        const body = await response.json();
        result = { panoDate: body.date ?? '', panoStatus: body.status ?? '' };
      } catch {
        // 不輸出帶查詢參數的 URL，避免把金鑰寫進 log。
      }
      fresh.set(location, result);
      if (FINAL_STATUSES.has(result.panoStatus)) cache[location] = result;
      else delete cache[location];
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, tasks.length) }, () => worker()));
  if (tasks.length) {
    mkdirSync(dirname(cacheFile), { recursive: true });
    writeFileSync(cacheFile, JSON.stringify(cache, null, 2));
  }
  return blank.map((row) => ({ ...row, ...(fresh.get(row.panoLocation) ?? cache[row.panoLocation] ?? {}) }));
}
