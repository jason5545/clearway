// Fetch TDX station data and Taipei Metro station detail into data/raw/mrt/.
// Without TDX credentials, the audited local TDX snapshots are reused unchanged.
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const RAW = new URL('../data/raw/mrt/', import.meta.url).pathname;
mkdirSync(RAW, { recursive: true });
const TDX_BASE = 'https://tdx.transportdata.tw/api/basic/v2/Rail/Metro';
const TDX_AUTH = 'https://tdx.transportdata.tw/auth/realms/TDXConnect/protocol/openid-connect/token';
const TDX = [
  ['Station', 'tdx-station.json'],
  ['StationOfRoute', 'tdx-station-of-route.json'],
  ['StationFacility', 'tdx-station-facility.json'],
  ['Line', 'tdx-line.json'],
];
const TRTC_FILE = 'trtc-stationdetail.json';
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (buffer) => createHash('sha256').update(buffer).digest('hex');
const parseJsonFile = (file) => JSON.parse(readFileSync(join(RAW, file), 'utf8'));

function recordCount(file, data) {
  if (file === TRTC_FILE) return data.filter((x) => x?.stationInfo?.Name).length;
  return data.length;
}

function printFile(file, note = '') {
  const bytes = readFileSync(join(RAW, file));
  const data = JSON.parse(bytes.toString('utf8'));
  console.log(`${note}${file}: ${recordCount(file, data).toLocaleString('en-US')} records, ${(bytes.length / 1048576).toFixed(1)} MB, sha256 ${sha256(bytes)}`);
}

async function request(url, options, label) {
  for (let retry = 0; ; retry++) {
    const response = await fetch(url, options);
    if (response.status === 429 && retry < 3) {
      const delay = 500 * (2 ** retry);
      console.log(`  HTTP 429：${label}，${delay} ms 後重試（${retry + 1}/3）`);
      await sleep(delay);
      continue;
    }
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`${label} 回應 HTTP ${response.status}${body ? `：${body.slice(0, 300)}` : ''}`);
    }
    return response;
  }
}

async function fetchTdx() {
  const clientId = process.env.TDX_CLIENT_ID;
  const clientSecret = process.env.TDX_CLIENT_SECRET;
  if (Boolean(clientId) !== Boolean(clientSecret)) throw new Error('TDX_CLIENT_ID 和 TDX_CLIENT_SECRET 必須同時設定。');
  if (!clientId || !clientSecret) {
    const missing = TDX.filter(([, file]) => !existsSync(join(RAW, file))).map(([, file]) => file);
    if (missing.length) {
      throw new Error(`缺少 TDX_CLIENT_ID／TDX_CLIENT_SECRET，且缺少既有檔案：${missing.join('、')}。請到 TDX 會員中心申請金鑰並設定這兩個環境變數。`);
    }
    console.log('TDX：沿用既有檔案（重抓需要 TDX_CLIENT_ID／TDX_CLIENT_SECRET）');
    for (const [, file] of TDX) printFile(file, '  ');
    return;
  }

  const tokenResponse = await request(TDX_AUTH, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret }),
  }, 'TDX OAuth');
  const { access_token: token } = await tokenResponse.json();
  if (!token) throw new Error('TDX OAuth 沒有回傳 access_token。');

  for (const [resource, file] of TDX) {
    const url = `${TDX_BASE}/${resource}/TRTC?$format=JSON`;
    const response = await request(url, { headers: { authorization: `Bearer ${token}` } }, `TDX ${resource}`);
    const body = Buffer.from(await response.arrayBuffer());
    const data = JSON.parse(body.toString('utf8'));
    if (!Array.isArray(data)) throw new Error(`TDX ${resource} 回傳內容不是 JSON 陣列。`);
    writeFileSync(join(RAW, file), body);
    printFile(file, '  ');
  }
}

async function fetchTrtc() {
  const records = new Array(200);
  for (let start = 1; start <= 200; start += 4) {
    const size = Math.min(4, 201 - start);
    const batch = await Promise.all(Array.from({ length: size }, async (_, index) => {
      const sid = String(start + index).padStart(3, '0');
      const response = await request('https://web.metro.taipei/apis/metrostationapi/stationdetail', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ SID: sid, Lang: 'tw' }),
      }, `臺北捷運 SID ${sid}`);
      records[start + index - 1] = await response.json();
    }));
    if (batch.length !== size) throw new Error(`臺北捷運 SID ${start}–${start + size - 1} 回應筆數不完整。`);
    if (start + size <= 200) await sleep(250);
  }
  const body = Buffer.from(JSON.stringify(records));
  writeFileSync(join(RAW, TRTC_FILE), body);
  printFile(TRTC_FILE, '  ');
}

await fetchTdx();
await fetchTrtc();
console.log('\n捷運原始資料已存入 data/raw/mrt/。下一步：npm run build-mrt-data');
