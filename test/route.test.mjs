// Route layer: segment judgment golds (明德路 survey rows), route golds (MRT 明德站 ↔ 明德國小 ↔ 振興街),
// and the /api/route ↔ /api/check deep-equal contract. All offline: the graph is data/taipei-route.json,
// the geocode and ELS caches ship with the repo.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { judgeSegment, judgeSidewalk, obstacleTotal } from '../src/route/judge.mjs';
import { RouteGraph } from '../src/route/graph.mjs';
import { computeRoutes } from '../src/route/route.mjs';
import { routeApi } from '../src/route/api.mjs';
import { NeedCaptchaError } from '../src/els.mjs';
import { roadRunSentence, roadRunTitle } from '../src/route/presentation.mjs';
import { pathMidpoint, streetViewUrl } from '../src/route/street-view.mjs';

const DATA = JSON.parse(readFileSync(new URL('../data/taipei-route.json', import.meta.url)));
const graph = new RouteGraph(DATA);
const LEON = { length: 1060, width: 620, turnRadius: 800 }; // W = 0.62 m

const swById = (id) => DATA.sw.filter((s) => s.i === id).map((s) => ({ ...s, road: DATA.names[s.r], ps: DATA.names[s.ps], pe: DATA.names[s.pe] }));
// 每個多邊形的可通行寬度：build 已經算好存在第 7 欄 p（沒有障礙物 = null）。
// 判定要用兩個輸入：障礙物數（s.o 各欄加總，規則 1）與可通行寬度（s.p，規則 2）。
// 兩者都要傳：p 是 null 不代表沒有障礙物（155 個多邊形就是這樣）。
const obsTotal = (s) => obstacleTotal(s.o); // 電桿、路燈、消防栓、公車站牌、行道樹
const passable = (s) => s.p ?? null;

// 6029cad 的門檻測試（三個參數的舊呼叫要照舊能用）：淨寬 C 對椅寬 W，障礙物只在 CAUTION 區間降級。
test('judgeSegment thresholds (Leon W=0.62: NG <0.82, CAUTION 0.82–0.92, OK ≥0.92; obstacle flips CAUTION→NG)', () => {
  assert.equal(judgeSegment(0.81, 0, 0.62).key, 'NG');
  assert.equal(judgeSegment(0.82, 0, 0.62).key, 'CAUTION');
  assert.equal(judgeSegment(0.89, 1, 0.62).key, 'NG'); // fixed obstacle in a CAUTION band
  assert.equal(judgeSegment(0.92, 5, 0.62).key, 'OK'); // no p given → obstacles never downgrade OK
  assert.equal(judgeSegment(null, 0, 0.62).key, 'NO_DATA'); // unmatched side is not OK
});

// --- Hybrid rule (Jason 2026-09-22): the passable width beside the obstacles is judged too, ---
// --- but it may only make the verdict WORSE (m = min(p, C), the worse of the two wins). ---
test('obstacle margin: a pole mid-strip halves the walkable width', () => {
  // 1.20 m strip, pole dead centre → 0.60 m to each boundary, minus half the 0.30 m pole → 0.45 m
  assert.equal(judgeSegment(1.20, 1, 0.62, 0.45).key, 'NG'); // 0.45 < 0.82
});

test('obstacle margin: a pole tight against the kerb leaves almost the whole strip', () => {
  // 1.20 m strip, pole at the kerb → 1.20 − half the pole (0.15) → ≈ 0.90 m
  assert.equal(judgeSegment(1.20, 1, 0.62, 0.90).key, 'CAUTION'); // 0.82 ≤ 0.90 < 0.92
});

test('obstacle margin: no obstacle means only the net width is judged', () => {
  assert.equal(judgeSegment(0.89, 0, 0.62).key, 'CAUTION'); // the station-front stretch
});

test('obstacle margin: a lamp at the kerb of a 1.50 m strip stays OK', () => {
  // 1.50 m strip, lamp at the kerb → 1.50 − half the lamp (0.125) → ≈ 1.37 m
  assert.equal(judgeSegment(1.50, 1, 0.62, 1.37).key, 'OK'); // ≥ 0.92
});

test('obstacle margin cannot upgrade: a passable width wider than the net width is capped at the net width', () => {
  // 111E0065: 0.85 m of net width with a Taipower pole — the polygon is the sidewalk's TOTAL
  // width, so the measured passable width (1.25 m) came out wider than the surveyed net width.
  // It must never turn NG into CAUTION; capped at C it just confirms NG.
  assert.equal(judgeSegment(0.85, 1, 0.62, 1.25).key, 'NG');
  // And a cap alone is never an upgrade either: OK net width stays OK, it cannot be promoted.
  assert.equal(judgeSegment(1.50, 1, 0.62, 1.60).key, 'OK');
});

test('obstacle margin downgrades a wide strip: only 0.67 m left beside the obstacle', () => {
  // BT3958032: 1.08 m of net width looks fine, but a street light leaves 0.67 m beside it
  // (Jason's 2026-09-22 field note: the east sidewalk cannot be used here).
  assert.equal(judgeSegment(1.10, 2, 0.62, 0.67).key, 'NG');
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
    assert.equal(judgeSegment(s.w, obsTotal(s), 0.62, passable(s)).key, want, `${id} verdict`);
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
  assert.equal(judgeSegment(s.w, obsTotal(s), 0.665, passable(s)).key, 'CAUTION'); // 0.865 ≤ 0.89 < 0.965
  assert.equal(judgeSegment(s.w, obsTotal(s), 0.66, passable(s)).key, 'CAUTION'); // 0.86 ≤ 0.89 < 0.96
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
  // 2026-09-26 重跑結果是 NG、623 m。保留條件分支，供路線日後變成 LAST_RESORT 時檢查最差段位置。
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
  // BT3958032／BT3958033：Jason 2026-09-22 實地，東側人行道過不去，下車道到下一個斜坡道再上來。
  const ALLOWED = new Set(['BT3958026', 'BT3958013', 'BT3958010', 'BT3958032', 'BT3958033', '111E0065', '111E0067']);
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
      const v = judgeSegment(s.w, obsTotal(s), 0.62, passable(s));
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
    assert.equal(judgeSegment(poly.w, obsTotal(poly), 0.62, passable(poly)).key, 'NG', `NG segment ${s.polygonId} must judge NG from the survey`);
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

test('road-run ramp guidance matches the gold routes and remains survey-only', () => {
  const gold1 = computeRoutes(graph, graph.snap(...MRT_MINGDE), graph.snap(...MINGDE_SCHOOL), LEON);
  // 2026-09-27 起行道樹算固定障礙物：明德路 188 巷北側（BT3958024，總寬 1.44 m、15 棵樹）樹穴旁邊
  // 只剩 0.29 m，兩條 gold 都多一段 65.9 m 的下車道。Jason 同日確認「樹穴旁邊應該過不去」。
  assert.equal(gold1.roadRuns.length, 4);
  const treeRun = gold1.roadRuns.find((run) => gold1.segments.slice(run.fromSeg, run.toSeg + 1).some((s) => s.polygonId === 'BT3958024'));
  assert.ok(treeRun, 'the street-tree stretch on 明德路188巷 must be a road run');
  assert.ok(Math.abs(treeRun.meters - 65.9) <= 1);
  const shortJianmin = gold1.roadRuns.find((run) => Math.abs(run.meters - 50.8) < 0.1);
  assert.ok(shortJianmin);
  assert.equal(shortJianmin.rampUp, null);
  assert.ok(roadRunSentence(shortJianmin).includes('出車道後 100 m 內沒有登錄的斜坡道可以回人行道。'));
  assert.equal(roadRunTitle(shortJianmin, 1, '可下車道，注意來車'), '下車道 2：建民路（可下車道，注意來車）');
  const longRun = gold1.roadRuns.find((run) => Math.abs(run.meters - 109.4) <= 1);
  assert.ok(longRun);
  assert.ok(Math.abs(longRun.rampDown.metersBefore - 80.6) <= 3);

  const gold2 = computeRoutes(graph, graph.snap(...MINGDE_SCHOOL), graph.snap(...ZHENXING_337), LEON);
  assert.equal(gold2.roadRuns.length, 5);
  const east = gold2.roadRuns.find((run) => gold2.segments.slice(run.fromSeg, run.toSeg + 1).some((s) => s.polygonId === 'BT3958032'));
  assert.ok(east);
  assert.ok(Math.abs(east.meters - 68.4) <= 1);
  assert.ok(east.rampDown.metersBefore <= 15);
  assert.ok(east.rampUp.metersAfter <= 15);
  const west = gold2.roadRuns.find((run) => gold2.segments.slice(run.fromSeg, run.toSeg + 1).some((s) => s.polygonId === 'BT3958013'));
  assert.ok(west);
  assert.ok(Math.abs(west.meters - 46.4) <= 1);
  assert.ok(west.rampDown.metersBefore <= 15);
  assert.ok(west.rampUp.metersAfter <= 15);
  assert.ok(Math.abs(west.rampDown.metersBefore - 4.0) <= 0.2);
  assert.ok(Math.abs(west.rampUp.metersAfter - 2.6) <= 0.2);
  assert.equal(roadRunSentence(east),
    '進車道前 8.5 m，左手邊有斜坡道可以下去。沿車道走 68.4 m。出車道後再走 1.3 m，右手邊有斜坡道可以回人行道。');
  assert.ok(gold2.segments.every((segment) => !Object.hasOwn(segment, 'fieldNote')));

  const gold3 = computeRoutes(graph, graph.snap(25.0416, 121.5395), graph.snap(25.0330, 121.5350), LEON);
  assert.deepEqual(gold3.roadRuns, []);
});

// 「只能降級」由 build 的停止條件保證（判定變好的多邊形數必須是 0，否則 exit 3），這裡只釘住實例。
test('street trees are fixed obstacles: tree pits narrow the passable width', () => {
  assert.equal(DATA.meta.counts.trees, 90804);
  assert.equal(DATA.meta.counts.sidewalksWithTree, 5076);
  assert.ok(DATA.sw.every((s) => s.o.length === 5));
  const s = DATA.sw.find((x) => x.i === 'BT3958024');
  assert.equal(s.o[4], 15);
  assert.equal(s.p, 0.29);
  const v = judgeSidewalk(s, 0.62);
  assert.equal(v.key, 'NG');
  assert.match(v.reason, /障礙物旁邊只剩 0\.29 m/);
});

test('route graph decodes and indexes the complete ordered curb-ramp point set', () => {
  assert.equal(DATA.meta.counts.ramps, 34684);
  assert.equal(graph.rampPts.length, 34684);
  assert.ok(graph.rampCandidatesInBBox([...graph.rampXY[0], ...graph.rampXY[0]]).has(0));
});

test('road-run card uses fixed wording when either ramp is missing', () => {
  assert.equal(roadRunSentence({ meters: 50.8, rampDown: null, rampUp: null }),
    '進車道前 100 m 內沒有登錄的斜坡道可以下去。沿車道走 50.8 m。出車道後 100 m 內沒有登錄的斜坡道可以回人行道。');
});

test('road-run card never prints 0.0 m and names the road only when it has one', () => {
  const run = { roads: ['（無名路徑）'], meters: 90.3, rampDown: { metersBefore: 0, hand: 'left' }, rampUp: { metersAfter: 0.4, hand: 'right' } };
  assert.equal(roadRunSentence(run),
    '進車道的地方，左手邊就有斜坡道可以下去。沿車道走 90.3 m。出車道的地方，右手邊就有斜坡道可以回人行道。');
  assert.equal(roadRunTitle(run, 0, '可下車道，注意來車'), '下車道 1：無名路徑（可下車道，注意來車）');
  assert.equal(roadRunTitle({ ...run, roads: ['（無名路徑）', '建民路'] }, 2, 'X'), '下車道 3：建民路（X）');
});

test('Street View URL uses the segment midpoint and side heading', () => {
  const point = pathMidpoint([[25.100000, 121.500000], [25.102000, 121.502000]]);
  assert.ok(Math.abs(point.lat - 25.101) < 0.00001);
  assert.ok(Math.abs(point.lng - 121.501) < 0.00001);
  assert.equal(streetViewUrl(point, '北側'), `https://www.google.com/maps/@?api=1&map_action=pano&viewpoint=${point.lat.toFixed(6)},${point.lng.toFixed(6)}&heading=0`);
  assert.ok(streetViewUrl(point, '東側').endsWith('&heading=90'));
  assert.ok(streetViewUrl(point, '南側').endsWith('&heading=180'));
  assert.ok(streetViewUrl(point, '西側').endsWith('&heading=270'));
  assert.ok(!streetViewUrl(point, null).includes('heading='));
  assert.ok(!streetViewUrl(point, '中間').includes('heading='));
});

test('route table renders each Street View URL in a safe new tab', () => {
  const page = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.ok(page.includes('<a href="${esc(s.streetViewUrl)}" target="_blank" rel="noopener">街景</a>'));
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
  assert.ok(r.route.segments.every((s) => !Object.hasOwn(s, 'fieldNote')));
  assert.ok(r.route.segments.every((s) => typeof s.streetViewUrl === 'string' && s.streetViewUrl.includes('map_action=pano')));
  assert.equal(r.route.segments[0].streetViewUrl, streetViewUrl(pathMidpoint(r.route.segments[0].path), r.route.segments[0].side));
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

// --- 目的地還沒快取（needCaptcha）：路線不能被丟掉 ---
// 用一個「每次 list/detail 都丟 NeedCaptchaError」的 registry stub，完全不連網。
const captchaRegistry = {
  session: { alive: false },
  async list() { throw new NeedCaptchaError(); },
  async detail() { throw new NeedCaptchaError(); },
};

test('routeApi: check() throws needCaptcha → route survives, elevator.needCaptcha, final.pending=elevator', async () => {
  const r = await routeApi(captchaRegistry, { from: '25.0416,121.5395', to: '台北市大安區忠孝東路三段54號', floor: '4', chair: 'Leon' });
  assert.ok(r.route, 'route must still be returned');
  assert.ok(r.route.segments.length, 'route has segments');
  assert.equal(r.route.verdict, r.final.verdictKey, 'final falls back to the route verdict while the elevator is pending');
  assert.equal(r.elevator.needCaptcha, true, 'elevator reports needCaptcha instead of throwing');
  assert.equal(r.final.pending, 'elevator', 'final flags the pending elevator');
  assert.equal(r.final.elevator, null, 'no elevator verdict yet');
});

test('routeApi: coordinate destination → elevator null, final.verdictKey === route.verdict', async () => {
  const r = await routeApi(captchaRegistry, { from: '25.0416,121.5395', to: '25.0330,121.5350', floor: '1', chair: 'Leon' });
  assert.equal(r.elevator, null, 'a coordinate destination has no elevator data');
  assert.equal(r.final.verdictKey, r.route.verdict, 'final is the route verdict alone');
});
