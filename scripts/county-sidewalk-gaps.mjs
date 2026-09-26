import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readWgs84GeoJsonEntries } from '../src/zip.mjs';

const ROOT = new URL('../', import.meta.url).pathname;
const ZIP_FILE = `${ROOT}data/raw/sidewalk_202606.zip`;
const JSON_FILE = `${ROOT}docs/county-sidewalk-gaps.json`;
const MD_FILE = `${ROOT}docs/county-sidewalk-gaps.md`;

function numeric(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function decimalMillimetres(value) { return Math.round(value * 1_000_000_000); }

/** 依指定欄位彙整各縣市人行道缺漏與寬度異常指標。 */
export function summarizeCountyGeoJson(files) {
  const counties = new Map();
  for (const file of files) {
    for (const feature of file.features ?? []) {
      const p = feature.properties ?? {};
      const county = String(p.COUNTY_NA ?? '').trim();
      if (!county) throw new Error(`missing COUNTY_NA in ${file.name ?? 'GeoJSON feature'}`);
      let row = counties.get(county);
      if (!row) {
        row = { county, count: 0, totalLengthM: 0, missNet: 0, netEqTotal: 0, netGtTotal: 0 };
        counties.set(county, row);
      }
      row.count++;
      const length = numeric(p.SW_LENG);
      if (length !== null) row.totalLengthM += length;
      const net = numeric(p.SWW_WTH), total = numeric(p.SW_WTH);
      if (net === null || net <= 0) row.missNet++;
      if (net !== null && net > 0 && total !== null) {
        const difference = decimalMillimetres(net - total);
        if (Math.abs(difference) < 5_000_000) row.netEqTotal++;
        if (difference > 5_000_000) row.netGtTotal++;
      }
    }
  }
  return [...counties.values()].map((row) => ({
    county: row.county,
    count: row.count,
    totalLengthKm: +(row.totalLengthM / 1000).toFixed(1),
    missNet: { count: row.missNet, percent: +(row.missNet * 100 / row.count).toFixed(1) },
    netEqTotal: { count: row.netEqTotal, percent: +(row.netEqTotal * 100 / row.count).toFixed(1) },
    netGtTotal: { count: row.netGtTotal, percent: +(row.netGtTotal * 100 / row.count).toFixed(1) },
  })).sort((a, b) => b.count - a.count || a.county.localeCompare(b.county, 'zh-TW'));
}

export function renderCountyMarkdown(rows) {
  const lines = [
    '# 各縣市人行道資料缺漏比例（國土署 202606 版）',
    '',
    '- `missNet`：淨寬 `SWW_WTH` 缺漏、不是數字或小於等於 0。',
    '- `netEqTotal`：淨寬大於 0，且與總寬 `SW_WTH` 的差小於 0.005 m；可能代表沒有扣除設施帶，淨寬不可信。',
    '- `netGtTotal`：淨寬比總寬大於 0.005 m，資料錯誤。',
    '- 三項百分比的分母都是該縣市資料筆數，四捨五入至小數 1 位。',
    '',
    '覆蓋率（人行道長度 ÷ 道路長度）需要道路路網資料，這一版沒有計算；本表不能稱為覆蓋率。臺北市兩份資料筆數：全國檔 18,304、市府人行道範圍圖 15,053，不做解讀。',
    '',
    '| 縣市 | 筆數 | 總長 km | missNet | netEqTotal | netGtTotal |',
    '|---|---:|---:|---:|---:|---:|',
  ];
  for (const r of rows) lines.push(`| ${r.county} | ${r.count} | ${r.totalLengthKm.toFixed(1)} | ${r.missNet.count}（${r.missNet.percent.toFixed(1)}%） | ${r.netEqTotal.count}（${r.netEqTotal.percent.toFixed(1)}%） | ${r.netGtTotal.count}（${r.netGtTotal.percent.toFixed(1)}%） |`);
  return `${lines.join('\n')}\n`;
}

export function main() {
  if (!existsSync(ZIP_FILE)) throw new Error('missing data/raw/sidewalk_202606.zip; run npm run fetch-route-data -- --include-national-sidewalks');
  const files = readWgs84GeoJsonEntries(ZIP_FILE);
  if (files.length !== 22) throw new Error(`expected 22 WGS84 GeoJSON files, got ${files.length}`);
  const rows = summarizeCountyGeoJson(files.map((entry) => ({ name: entry.name, features: entry.geojson.features })));
  const result = { source: '國土署全國人行道資料 202606 版', sourceFiles: files.map(({ name }) => name), counties: rows };
  mkdirSync(dirname(JSON_FILE), { recursive: true });
  writeFileSync(JSON_FILE, `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(MD_FILE, renderCountyMarkdown(rows));
  console.log(`WGS84 GeoJSON files: ${files.length}`);
  console.log(`counties: ${rows.length}`);
  console.log(`features: ${rows.reduce((sum, r) => sum + r.count, 0)}`);
  for (const county of ['台北市', '新北市', '台中市', '新竹市', '金門縣']) {
    const row = rows.find((r) => r.county === county);
    if (row) console.log(`${row.county}: ${row.count} rows, ${row.totalLengthKm.toFixed(1)} km, missNet ${row.missNet.count} (${row.missNet.percent.toFixed(1)}%), netEqTotal ${row.netEqTotal.count} (${row.netEqTotal.percent.toFixed(1)}%), netGtTotal ${row.netGtTotal.count} (${row.netGtTotal.percent.toFixed(1)}%)`);
  }
  console.log('wrote docs/county-sidewalk-gaps.md and docs/county-sidewalk-gaps.json');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
