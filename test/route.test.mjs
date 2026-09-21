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

test('route gold 1: MRT 明德站 → 明德國小 — route exists, walks 明德路, 350–800 m, never NO_ROUTE', () => {
  const r = computeRoutes(graph, graph.snap(...MRT_MINGDE), graph.snap(...MINGDE_SCHOOL), LEON);
  assert.ok(r, 'route must exist');
  assert.ok(r.segments.some((s) => s.roadZh === '明德路'), 'route must use 明德路 edges');
  assert.ok(r.distanceM >= 350 && r.distanceM <= 800, `distance ${r.distanceM} m in [350, 800]`);
  // 車道風險不是「走不了」：起終點都在圖上，所以永遠不該是 NO_ROUTE。
  assert.notEqual(r.verdict, 'NO_ROUTE');
  // 這條路線會經過站前的懷德街→東華街一段（人行道 NG、只能下車道），所以 verdict 通常是
  // LAST_RESORT。但不把它釘死：只要求「如果是 LAST_RESORT，最差段必須在明德路上、且一端是懷德街」。
  if (r.verdict === 'LAST_RESORT') {
    assert.ok(r.hasLastResort, 'LAST_RESORT verdict must be flagged');
    assert.ok(r.worst, 'a LAST_RESORT route has a worst segment');
    assert.equal(r.worst.roadVerdict, 'LAST_RESORT');
    assert.equal(r.worst.roadZh, '明德路', `worst ${r.worst.roadZh} must be 明德路`);
    assert.ok([r.worst.from, r.worst.to].includes('懷德街'), `worst ${r.worst.from}→${r.worst.to} must touch 懷德街`);
    // 有 LAST_RESORT 且沒有替代路線時，summary 要老實說「沒有替代路線…唯一的走法」。
    if (r.alternative === null) {
      assert.ok(r.summary.includes('沒有替代路線'), 'summary must say there is no alternative');
      assert.ok(r.summary.includes('唯一的走法'), 'summary must say this is the only way');
    }
  }
  // 每一段下車道都要帶完整的 roadRisk。
  for (const s of r.segments.filter((x) => x.roadVerdict)) {
    assert.ok(s.roadRisk, 'road segment must carry roadRisk');
    for (const k of ['speedLimit', 'speedSource', 'accidentDensity', 'pedAccidents']) {
      assert.ok(s.roadRisk[k] !== undefined, `roadRisk.${k} present`);
    }
    assert.ok(['ROAD_CAUTION', 'LAST_RESORT'].includes(s.roadVerdict));
  }
});

test('route gold 2: 明德國小 → 振興街/337巷 — LAST_RESORT only on the surveyed narrow 明德路 stretches', () => {
  const r = computeRoutes(graph, graph.snap(...MINGDE_SCHOOL), graph.snap(...ZHENXING_337), LEON);
  assert.ok(r, 'route must exist');
  // 2026-09-21 修訂：原本斷言「整條不能有 LAST_RESORT」，但普查資料不同意 —— 明德路 188 巷以南的
  // 東側只有 0.54 m＋3 個固定障礙物（BT3958026），對面西側 0.69 m＋路燈（BT3958013）、0.85 m＋路燈
  // （BT3958010）也過不去，這幾段判 LAST_RESORT 是對的，不是 bug。
  // 改成：路線上的 LAST_RESORT 只能落在這幾塊實測過不去的多邊形，而且每一段都要指出 polygonId。
  const ALLOWED = new Set(['BT3958026', 'BT3958013', 'BT3958010', '111E0065', '111E0067']);
  const lr = r.segments.filter((s) => s.roadVerdict === 'LAST_RESORT');
  assert.ok(lr.length > 0, 'this route does have LAST_RESORT stretches — that is the point of this gold');
  for (const s of lr) {
    assert.equal(s.roadZh, '明德路', `LAST_RESORT must be on 明德路, got ${s.roadZh}`);
    assert.ok(s.polygonId, `LAST_RESORT segment must name the surveyed polygon, got ${s.polygonId}`);
    assert.ok(ALLOWED.has(s.polygonId), `unexpected LAST_RESORT polygon ${s.polygonId} (${s.roadZh} ${s.from}→${s.to} ${s.clearM} m)`);
  }
  // 每一段 LAST_RESORT 所在的邊，兩側人行道都要過不去。判法是 judgeSegment（W=0.62）。
  // 邊直接從同一條加權路徑重算（segments 只帶座標，不帶邊索引；computeRoutes 主路線就是這條）。
  const path = graph.route(graph.snap(...MINGDE_SCHOOL), graph.snap(...ZHENXING_337), 0.62, 'weighted');
  const lrEdges = [...new Set(path.legs.map((l) => l.edge).filter((ei) => graph.roadTier(ei, 0.62).tier === 'LAST_RESORT'))];
  assert.ok(lrEdges.length > 0, 'the weighted path must contain LAST_RESORT edges');
  for (const ei of lrEdges) {
    const e = graph.edges[ei];
    const sides = [e[5], e[6]].filter((i) => i >= 0);
    assert.ok(sides.length > 0, `LAST_RESORT edge ${ei} must match at least one sidewalk polygon`);
    for (const i of sides) {
      const s = graph.sw[i];
      const v = judgeSegment(s.w, obsTotal(s), 0.62);
      assert.equal(v.key, 'NG', `edge ${ei} side ${s.i} (${s.w} m) must judge NG, got ${v.key}`);
    }
    // 兩側都不可用。78916（2.1 m 的連接段）東側 40 m 內沒有任何多邊形：那裡真的沒有人行道，
    // NO_DATA 也是下車道的理由之一，所以用 sidesAllBad 一併確認，而不是硬要求那一側有 NG。
    assert.ok(graph.sidesAllBad(ei, 0.62), `edge ${ei} must have both sides unusable`);
  }
  // 明德路上每一段 NG 也要有普查依據，不是憑空冒出來的。
  for (const s of r.segments.filter((x) => x.roadZh === '明德路' && x.verdict === 'NG')) {
    assert.ok(s.polygonId, `NG segment must name its polygon: ${s.from}→${s.to}`);
    const poly = graph.sw.find((x) => x.i === s.polygonId);
    assert.ok(poly, `polygon ${s.polygonId} must exist`);
    assert.equal(judgeSegment(poly.w, obsTotal(poly), 0.62).key, 'NG', `NG segment ${s.polygonId} must judge NG from the survey`);
  }
});

test('route gold 3: 忠孝東路三段 → 大安森林公園 — route must come back, not null / not NO_ROUTE', () => {
  const r = computeRoutes(graph, graph.snap(25.0416, 121.5395), graph.snap(25.0330, 121.5350), LEON);
  assert.ok(r, 'route must exist (not null)');
  assert.notEqual(r.verdict, 'NO_ROUTE');
  assert.ok(r.distanceM > 0, `distance ${r.distanceM} m`);
  // 目的地座標最靠近一條 stairs 邊；snap 要跳過樓梯，改貼最近的可行邊，否則整條會變 NO_ROUTE。
  const to = graph.snap(25.0330, 121.5350);
  assert.ok(to, 'destination must snap');
  assert.equal(graph.edges[to.edge][4] & 1, 0, 'destination must not snap onto a stairs edge');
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
