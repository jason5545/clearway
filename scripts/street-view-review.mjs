import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { judgeSegment } from '../src/route/judge.mjs';
import { polygonViewpoint, streetViewUrl, attachStreetViewMetadata } from '../src/route/street-view.mjs';

const ROOT = new URL('../', import.meta.url).pathname;
const ROUTE_FILE = `${ROOT}data/taipei-route.json`;
const RAW_FILE = `${ROOT}data/raw/tpe_sidewalk_range.json`;
const CACHE_FILE = `${ROOT}cache/streetview-meta.json`;
const REPORT_CSV = `${ROOT}reports/street-view-review.csv`;
const REPORT_MD = `${ROOT}reports/street-view-review.md`;
const COLUMNS = ['polygonId', 'road', 'from', 'to', 'side', 'netWidthM', 'totalWidthM', 'poles', 'lamps', 'hydrants', 'busStops', 'leonVerdict', 'signals', 'streetViewUrl', 'panoDate', 'panoStatus'];

const numberOrNull = (value) => value === '' || value == null ? null : Number(value);

/** 建立街景複查列；路線圖與 raw GeoJSON 必須維持 index 對應。 */
export function buildReviewRows(routeData, features) {
  if (routeData.sw.length !== features.length) throw new Error(`sidewalk count mismatch: graph ${routeData.sw.length}, raw ${features.length}`);
  const rows = [];
  for (let i = 0; i < routeData.sw.length; i++) {
    const sw = routeData.sw[i], feature = features[i], p = feature.properties;
    if (sw.i !== p.ID) throw new Error(`sidewalk ID mismatch at index ${i}: graph ${sw.i}, raw ${p.ID}`);
    const obstacleCount = sw.o.reduce((sum, n) => sum + n, 0);
    const verdict = judgeSegment(sw.w, obstacleCount, 0.62, sw.p ?? null).key;
    if (verdict !== 'NG' && verdict !== 'CAUTION') continue;
    const total = numberOrNull(p.SW_WTH_ItemValue), net = numberOrNull(p.SWW_WTH);
    const signals = [];
    if (total !== null && net !== null) {
      if (Math.abs(net - total) < 0.005) signals.push('NET_EQ_TOTAL');
      if (net - total >= 0.005) signals.push('NET_GT_TOTAL');
    }
    const viewpoint = polygonViewpoint(feature.geometry);
    rows.push({
      polygonId: sw.i,
      road: routeData.names[sw.r] ?? '',
      from: routeData.names[sw.ps] ?? '',
      to: routeData.names[sw.pe] ?? '',
      side: sw.d ?? '',
      netWidthM: p.SWW_WTH,
      totalWidthM: p.SW_WTH_ItemValue,
      poles: sw.o[0], lamps: sw.o[1], hydrants: sw.o[2], busStops: sw.o[3],
      leonVerdict: verdict,
      signals,
      streetViewUrl: streetViewUrl(viewpoint, sw.d),
      panoLocation: viewpoint ? `${viewpoint.lat.toFixed(6)},${viewpoint.lng.toFixed(6)}` : '',
      panoDate: '', panoStatus: '',
    });
  }
  const priority = (row) => row.signals.includes('NET_GT_TOTAL') ? 0 : row.signals.includes('NET_EQ_TOTAL') ? 1 : 2;
  rows.sort((a, b) => priority(a) - priority(b) || a.road.localeCompare(b.road, 'zh-TW') || String(a.polygonId).localeCompare(String(b.polygonId), 'en'));
  return rows;
}

export function signalCounts(rows) {
  return {
    NET_EQ_TOTAL: rows.filter((row) => row.signals.includes('NET_EQ_TOTAL')).length,
    NET_GT_TOTAL: rows.filter((row) => row.signals.includes('NET_GT_TOTAL')).length,
  };
}

function csvCell(value) {
  const text = Array.isArray(value) ? value.join('|') : String(value ?? '');
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function renderCsv(rows) {
  return `\uFEFF${[COLUMNS.join(','), ...rows.map((row) => COLUMNS.map((key) => csvCell(row[key])).join(','))].join('\r\n')}\r\n`;
}

function mdCell(value) { return String(value ?? '').replaceAll('|', '\\|').replace(/[\r\n]+/g, ' '); }

export function renderMarkdown(rows) {
  const counts = signalCounts(rows);
  const head = [
    '# 街景複查清單',
    '',
    `總列數：${rows.length}（NG ${rows.filter((r) => r.leonVerdict === 'NG').length}，CAUTION ${rows.filter((r) => r.leonVerdict === 'CAUTION').length}）`,
    '',
    '## Signal 計數',
    '',
    `- NET_EQ_TOTAL：${counts.NET_EQ_TOTAL}`,
    `- NET_GT_TOTAL：${counts.NET_GT_TOTAL}`,
    '',
    '本清單列出 Leon（0.62 m）依普查資料與現行演算法判定為 NG 或 CAUTION 的路段。淨寬等於或大於總寬是資料複查線索，不代表已確認錯誤。找到的先留在清單上，實地複查等系統做好後由 Jason 做。',
    '',
    '## 前 50 列',
    '',
    '| polygonId | 路名 | 起 | 訖 | 側 | 淨寬 m | 總寬 m | Leon 判定 | signals | 街景 |',
    '|---|---|---|---|---|---:|---:|---|---|---|',
  ];
  const body = rows.slice(0, 50).map((r) => `| ${[
    r.polygonId, r.road, r.from, r.to, r.side, r.netWidthM, r.totalWidthM, r.leonVerdict, r.signals.join('|'),
    r.streetViewUrl ? `[開啟](${r.streetViewUrl})` : '',
  ].map(mdCell).join(' | ')} |`);
  return `${head.concat(body).join('\n')}\n`;
}

export async function main() {
  const routeData = JSON.parse(readFileSync(ROUTE_FILE, 'utf8'));
  if (!existsSync(RAW_FILE)) throw new Error('missing data/raw/tpe_sidewalk_range.json; run npm run fetch-route-data first');
  const raw = JSON.parse(readFileSync(RAW_FILE, 'utf8'));
  let rows = buildReviewRows(routeData, raw.features);
  rows = await attachStreetViewMetadata(rows, {
    apiKey: process.env.GOOGLE_MAPS_API_KEY ?? '',
    cacheFile: CACHE_FILE,
    log: (message) => console.log(message),
  });
  mkdirSync(dirname(REPORT_CSV), { recursive: true });
  writeFileSync(REPORT_CSV, renderCsv(rows), 'utf8');
  writeFileSync(REPORT_MD, renderMarkdown(rows), 'utf8');
  const signals = signalCounts(rows);
  console.log(`rows: ${rows.length} (NG ${rows.filter((r) => r.leonVerdict === 'NG').length} + CAUTION ${rows.filter((r) => r.leonVerdict === 'CAUTION').length})`);
  console.log(`NET_EQ_TOTAL: ${signals.NET_EQ_TOTAL}`);
  console.log(`NET_GT_TOTAL: ${signals.NET_GT_TOTAL}`);
  console.log(`wrote reports/street-view-review.csv and reports/street-view-review.md`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
