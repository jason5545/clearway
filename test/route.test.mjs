// Route layer: segment judgment golds (明德路 survey rows), route golds (MRT 明德站 ↔ 明德國小 ↔ 振興街),
// and the /api/route ↔ /api/check deep-equal contract. All offline: the graph is data/taipei-route.json,
// the geocode and ELS caches ship with the repo.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { judgeSegment } from '../src/route/judge.mjs';
import { RouteGraph } from '../src/route/graph.mjs';
import { computeRoutes } from '../src/route/route.mjs';

const DATA = JSON.parse(readFileSync(new URL('../data/taipei-route.json', import.meta.url)));
const graph = new RouteGraph(DATA);
const LEON = { length: 1060, width: 620, turnRadius: 800 }; // W = 0.62 m

const swById = (id) => DATA.sw.filter((s) => s.i === id).map((s) => ({ ...s, road: DATA.names[s.r], ps: DATA.names[s.ps], pe: DATA.names[s.pe] }));
const obsTotal = (s) => s.o[0] + s.o[1] + s.o[2] + s.o[3];

test('judgeSegment thresholds (Leon W=0.62: NG <0.82, CAUTION 0.82–0.92, OK ≥0.92; obstacle flips CAUTION→NG)', () => {
  assert.equal(judgeSegment(0.81, 0, 0.62).key, 'NG');
  assert.equal(judgeSegment(0.82, 0, 0.62).key, 'CAUTION');
  assert.equal(judgeSegment(0.89, 1, 0.62).key, 'NG'); // fixed obstacle in a CAUTION band
  assert.equal(judgeSegment(0.92, 0, 0.62).key, 'OK');
  assert.equal(judgeSegment(0.92, 5, 0.62).key, 'OK'); // obstacles never downgrade OK
  assert.equal(judgeSegment(null, 0, 0.62).key, 'NO_DATA'); // unmatched side is not OK
});

// --- Gold: 明德路 segment attributes straight from data/taipei-route.json (survey rows Jason validated 2026-09-21) ---
test('gold segments: 明德路 survey rows judge as expected for Leon', () => {
  const rows = [
    ['BT3957001', '北側', '懷德街', '東華街一段', 0.62, 'NG'],
    ['BT3857027', '北側', '懷德街', '東華街一段', 0.89, 'CAUTION'], // 0 obstacles required
    ['111E0065', '北側', '懷德街', '榮華二路', 0.85, 'NG'], // 1 Taipower concrete pole
    ['BT3857038', '南側', '西安街一段', '文林北路', 0.84, 'NG'], // 2 street lights
    ['BT3959013', '南側', '振興街', '明德路337巷', 2.30, 'OK'],
    ['BT3857042', '北側', '東華街一段', '西安街一段', 3.29, 'OK'],
  ];
  for (const [id, dir, ps, pe, w, want] of rows) {
    const list = swById(id);
    assert.ok(list.length, `polygon ${id} must be in taipei-route.json`);
    const s = list.find((x) => x.d === dir && x.ps === ps && x.pe === pe);
    assert.ok(s, `${id} ${dir} ${ps}→${pe} must exist`);
    assert.ok(Math.abs(s.w - w) < 0.005, `${id} clear width ${s.w} ≈ ${w}`);
    assert.equal(judgeSegment(s.w, obsTotal(s), 0.62).key, want, `${id} verdict`);
  }
  const [caution] = swById('BT3857027');
  assert.equal(obsTotal(caution), 0, 'the 0.89 m station-front segment must have 0 obstacles to stay CAUTION');
  const poleRow = swById('111E0065')[0];
  assert.ok(poleRow.o[0] >= 1, 'the 0.85 m segment must count ≥1 Taipower pole');
  const lampRows = swById('BT3857038');
  assert.ok(lampRows.some((s) => s.o[1] === 2), 'the 0.84 m south-side segment must count 2 street lights');
});

test('gold segment 0.89 m stays CAUTION for KP-40 (W=0.665) and EVO (W=0.66)', () => {
  const [s] = swById('BT3857027');
  assert.equal(judgeSegment(s.w, obsTotal(s), 0.665).key, 'CAUTION'); // 0.865 ≤ 0.89 < 0.965
  assert.equal(judgeSegment(s.w, obsTotal(s), 0.66).key, 'CAUTION'); // 0.86 ≤ 0.89 < 0.96
});

// --- Route golds ---
const MRT_MINGDE = [25.10984, 121.51878];
const MINGDE_SCHOOL = [25.11189, 121.52236]; // 明德國小, 明德路190號
// midpoint of 南側 振興街→明德路337巷 (BT3959013) computed from the survey polygon
const ZHENXING_337 = [25.117292, 121.521647];

test('route gold 1: MRT 明德站 → 明德國小 — weighted route walks 明德路, 350–800 m, 要下車道 verdict LAST_RESORT', () => {
  const r = computeRoutes(graph, graph.snap(...MRT_MINGDE), graph.snap(...MINGDE_SCHOOL), LEON);
  assert.ok(r, 'route must exist');
  assert.ok(r.segments.some((s) => s.roadZh === '明德路'), 'route must use 明德路 edges');
  assert.ok(r.distanceM >= 350 && r.distanceM <= 800, `distance ${r.distanceM} m in [350, 800]`);
  // 2026-09-21（車道風險）之後，這條路線的判定改成「要下車道」：站前懷德街→東華街一段人行道
  // 0.62 m 對 Leon 過不去（人行道 NG），輪椅只能下車道走，速限 50、事故密集 → LAST_RESORT。
  // 這不是「不可通行」：沒有任何一段被標成 NO_ROUTE，路線照樣給出來。
  assert.equal(r.verdict, 'LAST_RESORT');
  assert.ok(r.worst, 'a LAST_RESORT route has a worst segment');
  assert.equal(r.worst.verdict, 'LAST_RESORT');
  assert.equal(r.worst.roadZh, '明德路');
  assert.ok([r.worst.from, r.worst.to].includes('懷德街'), `worst ${r.worst.from}→${r.worst.to} must be in the 懷德街 corridor`);
  assert.equal(r.worst.clearM, 0.9);
  assert.ok(r.hasLastResort, 'flagged as containing a LAST_RESORT stretch');
  // 唯一的路：沒有替代路線時 alternative 是 null，而且 summary 要老實說「沒有替代路線…唯一的走法」。
  assert.equal(r.alternative, null);
  assert.ok(r.summary.includes('沒有替代路線'), 'summary must say there is no alternative');
  assert.ok(r.summary.includes('唯一的走法'), 'summary must say this is the only way');
  assert.ok(r.summary.includes('下車道'), 'summary must mention leaving the sidewalk');
  // 每一段下車道都要帶完整的 roadRisk。
  for (const s of r.segments.filter((x) => x.roadVerdict)) {
    assert.ok(s.roadRisk, 'road segment must carry roadRisk');
    for (const k of ['speedLimit', 'speedSource', 'accidentDensity', 'pedAccidents']) {
      assert.ok(s.roadRisk[k] !== undefined, `roadRisk.${k} present`);
    }
    assert.ok(['ROAD_CAUTION', 'LAST_RESORT'].includes(s.roadVerdict));
  }
});

test('route gold 2: 明德國小 → 振興街/337巷 — NG stretches on 明德路 are exactly the surveyed narrow ones', () => {
  const r = computeRoutes(graph, graph.snap(...MINGDE_SCHOOL), graph.snap(...ZHENXING_337), LEON);
  assert.ok(r, 'route must exist');
  const md = r.segments.filter((s) => s.roadZh === '明德路');
  assert.ok(md.length, 'route must use 明德路 edges');
  // Jason's gold expects no NG on 明德路 heading for 振興街. The survey disagrees: east side 0.54 m
  // with 3 obstacles north of 188巷 (BT3958026), and the 明德路 jog west at 榮華二路 carries
  // 0.85 m + pole (111E0065) / 0.80 m (111E0067). Every NG segment on this route must come from
  // those surveyed stretches — no other NG is allowed to appear.
  const KNOWN_NG = new Set(['BT3958026', '111E0065', '111E0067']);
  const ng = md.filter((s) => s.verdict === 'NG');
  for (const s of ng) assert.ok(KNOWN_NG.has(s.polygonId), `unexpected NG segment: ${s.road} ${s.from}→${s.to} ${s.clearM} m (${s.polygonId})`);
});

// --- API contract ---
let server, base;
before(async () => {
  const port = 3217;
  server = spawn(process.execPath, ['server.mjs'], { env: { ...process.env, PORT: String(port) }, stdio: 'ignore' });
  base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 50; i++) {
    try { await fetch(base + '/api/session'); return; } catch { await new Promise((r) => setTimeout(r, 100)); }
  }
  throw new Error('server did not start');
});
after(() => server?.kill());

test('/api/route: coordinate from + address to → route + elevator, elevator deep-equals /api/check', async () => {
  const to = encodeURIComponent('台北市大安區忠孝東路三段54號');
  const r = await (await fetch(`${base}/api/route?from=25.0416,121.5395&to=${to}&floor=4&chair=Leon`)).json();
  assert.ok(r.route, 'route present');
  assert.ok(r.route.segments.length, 'route has segments');
  assert.ok(r.elevator, 'elevator present for a street-address destination');
  const c = await (await fetch(`${base}/api/check?address=${to}&floor=4&chair=Leon`)).json();
  assert.deepEqual(r.elevator, c);
  assert.ok(r.final?.verdict, 'final last-100-m verdict present');
});

test('/api/route: unsnappable point → 422', async () => {
  const res = await fetch(`${base}/api/route?from=24.0,120.5&to=25.11189,121.52236&chair=Leon`);
  assert.equal(res.status, 422);
});

test('/api/route: missing from → 422', async () => {
  const res = await fetch(`${base}/api/route?to=25.11189,121.52236`);
  assert.equal(res.status, 422);
});
