// Fetch the raw route-layer datasets into data/raw/ (gitignored).
// Every file is reported with its record count and sha256 so the build can be audited.
// Existing files are kept (pass --force to re-download); Overpass falls back across mirrors.
import { createHash } from 'node:crypto';
import { mkdirSync, existsSync, createWriteStream, readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { readZipEntries } from '../src/zip.mjs';

const RAW = new URL('../data/raw/', import.meta.url).pathname;
mkdirSync(RAW, { recursive: true });
const FORCE = process.argv.includes('--force');
const UA = 'can-my-wheelchair-fit/0.1 (+https://github.com/jianruicheng/can-my-wheelchair-fit)';

const SOURCES = [
  {
    file: 'tpe_sidewalk_range.json',
    url: 'https://data.taipei/api/dataset/715d3a83-8445-4496-b6bf-b0900538b7e7/resource/b11d6142-1d71-41d5-a843-7b7cfcea61ef/download',
    note: 'Taipei sidewalk extent polygons (GeoJSON MultiPolygon, EPSG:3826)',
    count: (buf) => JSON.parse(buf.toString('utf8')).features.length,
  },
  {
    file: 'tpe_ramp.json',
    url: 'https://data.taipei/api/dataset/8ab0c662-b560-4310-a825-001ae7fdc524/resource/ee522d94-daa7-4118-b52a-4bf144af2744/download',
    note: 'Taipei curb ramps (GeoJSON Point, EPSG:3826)',
    count: (buf) => JSON.parse(buf.toString('utf8')).features.length,
  },
  {
    file: 'taipower_poles_all.csv',
    url: 'https://service.taipower.com.tw/data/opendata/apply/file/d077006/all.csv',
    note: 'Taipower utility poles, nationwide CSV (filtered to Taipei at build time)',
    count: (buf) => buf.toString('utf8').trim().split('\n').length - 1,
  },
  {
    file: 'taipei_lights.json',
    url: 'https://tppkl.blob.core.windows.net/blobfs/TaipeiLight.json',
    note: 'Taipei street lights (JSON, TWD97X/TWD97Y)',
    count: (buf) => JSON.parse(buf.toString('utf8')).length,
  },
  {
    file: 'TaipeiTree.csv',
    url: 'https://tppkl.blob.core.windows.net/blobfs/TaipeiTree.csv',
    note: 'Taipei street trees (CSV, TWD97X/TWD97Y) — tree pits become fixed obstacles',
    count: csvRows,
  },
  {
    file: 'tpe_treepit.json',
    url: 'https://data.taipei/api/frontstage/tpeod/dataset/resource.download?rid=3e2b359b-8dae-46e4-a747-5912d8743d0e',
    note: 'Taipei sidewalk tree-pit and flower-bed footprints (GeoJSON MultiPolygon, EPSG:3826)',
    count: (buf) => JSON.parse(buf.toString('utf8')).features.length,
  },
  {
    file: 'tpe_sidewalk_boxes.json',
    url: 'https://data.taipei/api/frontstage/tpeod/dataset/resource.download?rid=2f10116a-7101-4d9f-bffd-45982f2bb6b7',
    note: 'Taipei sidewalk utility boxes (GeoJSON MultiPolygon, EPSG:3826)',
    count: (buf) => JSON.parse(buf.toString('utf8')).features.length,
  },
  {
    file: 'tpe_sidewalk_other.json',
    url: 'https://data.taipei/api/frontstage/tpeod/dataset/resource.download?rid=c5923db1-049a-4cd9-9e29-0fc60bdd290a',
    note: 'Taipei other sidewalk fixed-facility footprints (GeoJSON MultiPolygon, EPSG:3826)',
    count: (buf) => JSON.parse(buf.toString('utf8')).features.length,
  },
  {
    file: 'tpe_fire_hydrants.csv',
    url: 'https://data.taipei/api/frontstage/tpeod/dataset/resource.download?rid=b9f8154d-c627-48a8-b3ef-512ed9cde9e7',
    note: 'Taipei fire hydrants (CSV, 97X/97Y + WGS84)',
    count: (buf) => buf.toString('utf8').trim().split('\n').length - 1,
  },
  {
    file: 'busstop.zip',
    url: 'https://data.taipei/api/dataset/48aa5bca-2a4f-4fb7-a658-43cba51d5d56/resource/dfd68d8e-d3b9-44df-b614-8850c103239f/download',
    note: 'Taipei bus stop signs (SHP zip, TWD97)',
    count: (buf, file) => countShpPoints(unzipEntry(file, 'busstop/busstop.shp')),
  },
  {
    file: 'osm_taipei_walk.json',
    url: null, // Overpass, see below
    note: 'OSM walkable highway ways for Taipei City (ODbL) — maxspeed is read from these tags at build time',
    count: (buf) => JSON.parse(buf.toString('utf8')).elements.length,
  },
  {
    file: 'a1_112.csv',
    url: 'https://data.taipei/api/dataset/2f238b4f-1b27-4085-93e9-d684ef0e2735/resource/abf81068-1bb7-414f-868e-29dffd7561bf/download',
    note: '臺北市死傷交通事故明細 112 年（A1+A2，每位當事者一列）',
    count: csvRows,
  },
  {
    file: 'a1_113.csv',
    url: 'https://data.taipei/api/dataset/2f238b4f-1b27-4085-93e9-d684ef0e2735/resource/1a08afea-6b2e-4c07-a7a2-17dfba7541f5/download',
    note: '臺北市死傷交通事故明細 113 年（A1+A2，每位當事者一列）',
    count: csvRows,
  },
  {
    file: 'a1_114.csv',
    url: 'https://data.taipei/api/dataset/2f238b4f-1b27-4085-93e9-d684ef0e2735/resource/83d6d29c-6801-41a2-95c6-47d551646db3/download',
    note: '臺北市死傷交通事故明細 114 年（A1+A2，每位當事者一列；年度尚在進行中）',
    count: csvRows,
  },
];

const OPTIONAL_SOURCES = [
  {
    file: 'sidewalk_202606.zip',
    url: 'https://opdadm.moi.gov.tw/api/v1/no-auth/resource/api/dataset/11D38E3D-F980-40BF-B714-4E0DB8AA1252/resource/673E16B8-66BC-4DD6-BA39-767BE3324F5C/download',
    note: 'National sidewalk data 202606 (WGS84 GeoJSON files are used by county-sidewalk-gaps)',
    count: (buf) => `${readZipEntries(buf).filter(({ name }) => name.replaceAll('\\', '/').endsWith('_WGS84.geojson')).length} WGS84 GeoJSON files`,
  },
];
const FETCH_SOURCES = process.argv.includes('--include-national-sidewalks') ? [...SOURCES, ...OPTIONAL_SOURCES] : SOURCES;

const OVERPASS_MIRRORS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
];
const OVERPASS_QUERY = `[out:json][timeout:300];
area(3601293250)->.a;
way[highway~"^(footway|path|pedestrian|residential|living_street|unclassified|tertiary|secondary|primary|steps)(_link)?$"](area.a);
out body;
>;
out skel qt;`;

// 資料列數（扣掉表頭）。112／113 年檔是 50 欄，114 年是 47 欄，欄位名稱我用 indexOf 找，
// 所以多出來的欄位不影響解析。
function csvRows(buf) {
  const lines = buf.toString('utf8').replace(/^\uFEFF/, '').split('\n').filter((l) => l.trim());
  return Math.max(0, lines.length - 1);
}

function unzipEntry(zipPath, entry) {
  return execFileSync('unzip', ['-p', zipPath, entry], { maxBuffer: 64 * 1024 * 1024 });
}

/** Count Point records in a .shp buffer (100-byte header, then 8-byte record headers). */
function countShpPoints(buf) {
  let off = 100, n = 0;
  while (off + 8 <= buf.length) {
    const contentWords = buf.readInt32BE(off + 4);
    n++;
    off += 8 + contentWords * 2;
  }
  return n;
}

async function downloadTo(url, dest) {
  const res = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${url}`);
  await pipeline(Readable.fromWeb(res.body), createWriteStream(dest));
}

async function fetchOverpass(dest) {
  let lastErr = null;
  for (const mirror of OVERPASS_MIRRORS) {
    try {
      console.log(`  overpass: trying ${mirror} …`);
      const res = await fetch(mirror, {
        method: 'POST',
        headers: { 'User-Agent': UA, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'data=' + encodeURIComponent(OVERPASS_QUERY),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const text = await res.text();
      const parsed = JSON.parse(text); // Overpass error pages are not JSON
      if (!parsed.elements) throw new Error('no elements in response');
      writeFileSync(dest, text);
      return;
    } catch (e) {
      console.log(`  overpass: ${mirror} failed (${e.message})`);
      lastErr = e;
    }
  }
  throw lastErr;
}

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');

for (const s of FETCH_SOURCES) {
  const dest = join(RAW, s.file);
  if (existsSync(dest) && !FORCE) {
    console.log(`KEEP ${s.file} (already downloaded; --force to redo)`);
  } else if (s.url) {
    process.stdout.write(`GET  ${s.file} ← ${s.url} … `);
    await downloadTo(s.url, dest);
    console.log('done');
  } else {
    console.log(`GET  ${s.file} ← Overpass`);
    await fetchOverpass(dest);
  }
  let buf;
  if (s.file.endsWith('.zip')) buf = readFileSync(dest);
  else buf = await readFile(dest);
  const mb = (buf.length / 1048576).toFixed(1);
  let countText = '?';
  try {
    const n = s.count(buf, dest);
    countText = typeof n === 'number' ? `${n.toLocaleString('en-US')} records` : String(n);
  } catch (e) { countText = `count failed: ${e.message}`; }
  console.log(`     ${s.note}\n     ${countText}, ${mb} MB, sha256 ${sha256(buf)}`);
}
console.log('\nRaw data ready in data/raw/ (gitignored). Next: npm run build-route-graph');
