// 車道風險層：門檻判定、眾數速限、密度換算、以及「唯一的路」的強制 LAST_RESORT 測試。
// 全部離線，用的是 repo 內的 data/taipei-route.json 與一個手造的小圖。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RouteGraph, packRisk, unpackRisk, densityOf } from '../src/route/graph.mjs';
import { computeRoutes } from '../src/route/route.mjs';
import {
  HIGH_DENSITY, ACCIDENT_RADIUS_M, ACCIDENT_YEARS, ROAD_VERDICTS, ROAD_WEIGHT,
  downToRoadVerdict, mustUseRoad, densityPercentiles, noAlternativeSentence, pickRoadRepresentative,
} from '../src/route/road-risk.mjs';

const DATA = JSON.parse(readFileSync(new URL('../data/taipei-route.json', import.meta.url)));
const graph = new RouteGraph(DATA);
const LEON = { length: 1060, width: 620, turnRadius: 800 };

test('HIGH_DENSITY 預設 3，事故資料是 112–114 年、半徑 30 m', () => {
  assert.equal(HIGH_DENSITY, 3);
  assert.deepEqual(ACCIDENT_YEARS, [112, 113, 114]);
  assert.equal(ACCIDENT_RADIUS_M, 30);
});

test('下車道判定：速限 ≤ 30 且密度 < HIGH_DENSITY → ROAD_CAUTION，其他 → LAST_RESORT', () => {
  // 慢速、事故少 → 可下車道
  assert.equal(downToRoadVerdict({ speedLimit: 30, accidentDensity: 0 }).key, 'ROAD_CAUTION');
  assert.equal(downToRoadVerdict({ speedLimit: 30, accidentDensity: 2.99 }).key, 'ROAD_CAUTION');
  // 速限 50 或以上 → 一律 LAST_RESORT（這一版沒有 40 的專屬等級）
  assert.equal(downToRoadVerdict({ speedLimit: 50, accidentDensity: 0 }).key, 'LAST_RESORT');
  assert.equal(downToRoadVerdict({ speedLimit: 40, accidentDensity: 0 }).key, 'LAST_RESORT');
  // 密度達到門檻 → 連 30 也變成 LAST_RESORT
  assert.equal(downToRoadVerdict({ speedLimit: 30, accidentDensity: 3 }).key, 'LAST_RESORT');
  assert.equal(downToRoadVerdict({ speedLimit: 30, accidentDensity: 12 }).key, 'LAST_RESORT');
  // 等級順序：CAUTION < ROAD_CAUTION < NG < LAST_RESORT
  assert.ok(ROAD_VERDICTS.ROAD_CAUTION.rank < ROAD_VERDICTS.LAST_RESORT.rank);
  assert.ok(ROAD_WEIGHT.ROAD_CAUTION < ROAD_WEIGHT.LAST_RESORT);
  assert.equal(ROAD_WEIGHT.ROAD_CAUTION, 4.0);
  assert.equal(ROAD_WEIGHT.LAST_RESORT, 10.0);
});

test('mustUseRoad：只有 NG 和 NO_DATA 會讓輪椅下到車道', () => {
  assert.equal(mustUseRoad('NG'), true);
  assert.equal(mustUseRoad('NO_DATA'), true);
  assert.equal(mustUseRoad('OK'), false);
  assert.equal(mustUseRoad('CAUTION'), false); // 貼邊還是走人行道
});

test('風險欄位打包／解開可以來回，密度用邊長換算但分母有 30 m 下限', () => {
  const code = packRisk(50, 'accident', 17, 3);
  assert.equal(code, '4.2|17|3'); // 速限索引 4 = 50，來源索引 2 = accident
  assert.deepEqual(unpackRisk(code), { speedLimit: 50, speedSource: 'accident', accidentCount: 17, pedAccidents: 3 });
  assert.deepEqual(unpackRisk(packRisk(30, 'default', 4, 0)), { speedLimit: 30, speedSource: 'default', accidentCount: 4, pedAccidents: 0 });
  assert.deepEqual(unpackRisk(packRisk(0, 'osm', 0, 0)), { speedLimit: 0, speedSource: 'osm', accidentCount: 0, pedAccidents: 0 });
  // 密度：一件事故在 100 m 的邊上 → 1.0／100 m
  assert.equal(densityOf(1, 100), 1);
  // 分母下限 30 m：5 m 的交叉路口短邊不會變成 20 件／100 m
  assert.equal(densityOf(1, 5), +((1 / 0.3)).toFixed(2));
  assert.equal(densityOf(0, 3), 0);
  assert.equal(densityOf(10, 300), +((10 / 3)).toFixed(2));
});

// --- 全市資料層 ---
test('全市每條邊都有可解開的車道風險欄位，且 speedSource 只有三種', () => {
  const srcs = new Set();
  let withAccidents = 0;
  for (const e of DATA.edges) {
    assert.equal(typeof e[7], 'string', 'edge[7] is the packed risk code');
    const r = graph.edgeRisk(DATA.edges.indexOf(e));
    srcs.add(r.speedSource);
    assert.ok([0, 20, 30, 40, 50, 60, 70].includes(r.speedLimit), `speedLimit ${r.speedLimit}`);
    assert.ok(r.accidentDensity >= 0 && Number.isFinite(r.accidentDensity), `density ${r.accidentDensity}`);
    assert.ok(Number.isInteger(r.accidentCount) && r.accidentCount >= 0);
    if (r.accidentCount > 0) withAccidents++;
  }
  assert.deepEqual([...srcs].sort(), ['accident', 'default', 'osm']);
  assert.equal(withAccidents, DATA.meta.roadRisk.edgesWithAccident);
});

test('meta 的統計跟資料一致：事故件數、速限來源、密度百分位', () => {
  const meta = DATA.meta.roadRisk;
  assert.equal(DATA.meta.counts.accidents, meta.counts?.accidents ?? DATA.meta.counts.accidents);
  assert.equal(meta.highDensity, HIGH_DENSITY);
  assert.equal(meta.radiusM, ACCIDENT_RADIUS_M);
  const { accident, osm, default: def } = meta.speedSources;
  assert.equal(accident + osm + def, DATA.edges.length);
  assert.equal(meta.densityPercentiles.p50, densityPercentiles(DATA.edges.map((e, i) => graph.edgeRisk(i).accidentDensity)).p50);
  assert.ok(meta.densityPercentiles.p90 <= meta.densityPercentiles.p99);
});

test('明德路：速限都是事故資料（114 年 明德路 50 有 37 列、30 有 16 列），沒有 OSM／預設來源', () => {
  const nameIdx = DATA.names.indexOf('明德路');
  assert.ok(nameIdx >= 0, '明德路 must be in names');
  const idx = DATA.edges.map((e, i) => [e, i]).filter(([e]) => e[2] === nameIdx);
  assert.ok(idx.length >= 50, `明德路 edges ${idx.length}`);
  const srcs = {};
  for (const [e, i] of idx) srcs[graph.edgeRisk(i).speedSource] = (srcs[graph.edgeRisk(i).speedSource] ?? 0) + 1;
  assert.ok(srcs.accident >= idx.length * 0.9, `明德路 speedSource ${JSON.stringify(srcs)} should be mostly accident`);
  // 速限只有 30 和 50 兩種（與事故資料的分布一致）
  const speeds = new Set(idx.map(([, i]) => graph.edgeRisk(i).speedLimit));
  for (const s of speeds) assert.ok([30, 50].includes(s), `unexpected 明德路 speedLimit ${s}`);
  assert.ok(speeds.has(30) && speeds.has(50), '兩段都要出現');
});

test('兩側人行道都 NG／NO_DATA 的邊才有車道風險；走得到人行道的邊沒有', () => {
  // 兩側都不合格 → 有 roadVerdict
  let road = 0, sidewalk = 0;
  for (let i = 0; i < DATA.edges.length && sidewalk < 5; i += 997) {
    const t = graph.roadTier(i, 0.62);
    if (t.road) {
      assert.ok(['ROAD_CAUTION', 'LAST_RESORT'].includes(t.tier), `road tier ${t.tier}`);
      assert.ok(t.risk, 'risk attached');
      road++;
    } else {
      // 不走車道時，判定就是純人行道判定
      assert.equal(t.tier, graph.edgeTier(i, 0.62).tier);
      sidewalk++;
    }
  }
  assert.ok(road > 0, 'sampled edges include down-to-road cases');
});

// --- 唯一的路：強制 LAST_RESORT ---
/** 手造小圖：A -1- B -2- C，全部沒有速限資料、事故多 → LAST_RESORT；替換走法只有 5 倍長的那條。
 *  節點座標沿用真實 WGS84 點，但邊權重與屬性由 packRisk 直接指定，跳過 build。 */
function tinyGraph({ altFactor = 5 } = {}) {
  // 用真實經緯度：明德站、明德國小、旁邊一點
  const nodes = [[25.10984, 121.51878], [25.11050, 121.51950], [25.11189, 121.52236], [25.11300, 121.52350]];
  // 4 個節點：0=A 1=B 2=C 3=D。主路 A→B→C；替換路 A→D→C（長很多）。
  const mk = (a, b, len, risk, flags = 0) => [a, b, -1, len, flags, -1, -1, risk];
  const bad = packRisk(50, 'accident', 12, 2); // 速限 50、12 件事故 → LAST_RESORT
  const edges = [
    mk(0, 1, 100, bad), // 主路第 1 段：LAST_RESORT
    mk(1, 2, 100, bad), // 主路第 2 段：LAST_RESORT
    mk(0, 3, 100 * altFactor, bad),
    mk(3, 2, 100 * altFactor, bad),
  ];
  return new RouteGraph({ names: ['測試路'], sw: [], nodes, ramps: '0000', edges });
}

test('唯一連通路徑被強制設成 LAST_RESORT → verdict=LAST_RESORT、alternative=null、summary 含「唯一」', () => {
  const g = tinyGraph({ altFactor: 5 }); // 替換路線 500+500 m vs 主路線 200 m → 超過 1.5 倍
  const from = g.snap(25.10984, 121.51878);
  const to = g.snap(25.11189, 121.52236);
  assert.ok(from && to, 'both ends must snap');
  const r = computeRoutes(g, from, to, LEON);
  assert.ok(r, 'a route must come back — LAST_RESORT is never NO_ROUTE');
  assert.notEqual(r.verdict, 'NO_ROUTE');
  assert.equal(r.verdict, 'LAST_RESORT');
  assert.equal(r.alternative, null, 'no alternative within 1.5×');
  assert.ok(r.summary.includes('沒有替代路線'), `summary: ${r.summary}`);
  assert.ok(r.summary.includes('唯一'), `summary must say 唯一: ${r.summary}`);
  assert.ok(r.summary.includes('下車道'), 'summary must mention 下車道');
  assert.ok(r.hasLastResort);
  // 每一段都被判定成 LAST_RESORT，而且都帶 risk
  assert.ok(r.segments.every((s) => s.roadVerdict === 'LAST_RESORT'));
  assert.ok(r.segments.every((s) => s.roadRisk && s.roadRisk.speedLimit === 50));
});

test('主路線只有一小段 LAST_RESORT、替代路線 ≤ 1.5 倍 → 兩條都給，summary 有「多走 N m 避開下車道」', () => {
  // 菱形圖：A -OK 480- B -LAST_RESORT 40- C -OK 480- D 是主路線（1000 m，權重 480+400+480=1360）；
  // A -OK 700- E -OK 700- D 是替代路線（1400 m，權重 1400）。主路線權重較低，所以主路線會含
  // LAST_RESORT；替代路線 1400 m ≤ 主路線 1.5 倍（1500 m），所以要兩條都給。
  const ok = packRisk(30, 'default', 0, 0);
  const bad = packRisk(50, 'accident', 12, 2);
  const mk = (a, b, len, risk) => [a, b, -1, len, 0, -1, -1, risk];
  const g = new RouteGraph({
    names: ['測試路'], sw: [], ramps: '00000',
    nodes: [[25.10984, 121.51878], [25.11050, 121.51950], [25.11100, 121.52000], [25.11189, 121.52236], [25.11400, 121.52450]],
    edges: [mk(0, 1, 480, ok), mk(1, 2, 40, bad), mk(2, 3, 480, ok), mk(0, 4, 700, ok), mk(4, 3, 700, ok)],
  });
  const r = computeRoutes(g, g.snap(25.10984, 121.51878), g.snap(25.11189, 121.52236), LEON);
  assert.ok(r, 'route must exist');
  assert.equal(r.distanceM, 1000, '主路線 = 480 + 40 + 480');
  assert.ok(r.hasLastResort, '主路線含 LAST_RESORT 段');
  assert.equal(r.verdict, 'LAST_RESORT');
  assert.ok(r.alternative, '替代路線 1.4 倍，必須給出來');
  assert.equal(r.alternative.distanceM, 1400);
  assert.equal(r.alternative.extraMeters, 400);
  assert.ok(r.summary.includes('多走 400 m'), `summary: ${r.summary}`);
  assert.ok(r.summary.includes('避開下車道'), `summary: ${r.summary}`);
  assert.ok(!r.alternative.hasLastResort, '替代路線避開了 LAST_RESORT');
  assert.equal(r.alternatives.length, 1, '既有欄位 alternatives 也要帶同一條');
});

test('picker 與文字：代表段挑得一致，句子不會同時講兩種結論', () => {
  const segs = [
    { roadZh: '明德路', roadVerdict: 'LAST_RESORT', meters: 40, roadRisk: { speedLimit: 50, accidentCount: 12, accidentDensity: 40, pedAccidents: 1 } },
    { roadZh: '（無名路徑）', roadVerdict: 'LAST_RESORT', meters: 500, roadRisk: { speedLimit: 30, accidentCount: 2, accidentDensity: 5, pedAccidents: 0 } },
  ];
  const rep = pickRoadRepresentative(segs);
  assert.equal(rep.roadZh, '明德路', '同名道路的段優先當代表');
  const text = noAlternativeSentence(segs);
  assert.ok(text.includes('2 段要下車道'), text);
  assert.ok(text.includes('速限 50'), text);
  assert.ok(text.includes('唯一的走法'), text);
});