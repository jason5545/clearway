import { test } from 'node:test';
import assert from 'node:assert/strict';
import { polygonPassableWidth } from '../src/route/judge.mjs';
import { combineClearances, distanceBetweenMulti, footprintPassableWidth } from '../src/route/footprints.mjs';

const rect = (x0, y0, x1, y1) => [[[
  [x0, y0], [x1, y0], [x1, y1], [x0, y1], [x0, y0],
]]];
const feature = (multi, name = '面圖障礙物', kind = 'other') => ({ multi, name, kind });
const sidewalk = rect(0, 0, 2, 10);

test('置中矩形 footprint：以真實邊界計算左右剩餘淨寬', () => {
  const result = footprintPassableWidth(sidewalk, [feature(rect(0.5, 4, 1.5, 6))]);
  assert.equal(result.clearM, 0.5);
  assert.equal(result.witness.bandM, 2);
  assert.ok([-1, 1].includes(result.witness.side));
});

test('貼人行道邊的矩形 footprint：使用較寬的另一側通道', () => {
  const result = footprintPassableWidth(sidewalk, [feature(rect(0, 4, 0.25, 6))]);
  assert.equal(result.clearM, 1.75);
  assert.equal(result.witness.side, 1);
});

test('旋轉、不規則 footprint：依實際 polygon 邊界量測，不退化成中心點半徑', () => {
  const diagonal = [
    [0.35, 4.2], [1.1, 4.6], [1.55, 5.3], [1.2, 5.7], [0.65, 5.2], [0.35, 4.2],
  ];
  const result = footprintPassableWidth(sidewalk, [feature([[diagonal]])]);
  assert.ok(result);
  assert.ok(result.clearM > 0.3 && result.clearM < 0.8, `measured ${result.clearM}`);
});

test('MultiPolygon footprint：以落在人行道上的部分判斷', () => {
  const separated = [...rect(0.2, 2, 0.4, 3), ...rect(0.7, 5, 1.3, 7)];
  const result = footprintPassableWidth(sidewalk, [feature(separated)]);
  assert.ok(result);
  assert.ok(result.clearM <= 0.7);
});

test('多個並排障礙物合併成同一橫斷面瓶頸', () => {
  const result = footprintPassableWidth(sidewalk, [
    feature(rect(0.25, 4, 0.85, 6), '左側箱體'),
    feature(rect(1.15, 4, 1.75, 6), '右側箱體'),
  ]);
  assert.ok(result);
  assert.ok(result.clearM <= 0.3, `measured ${result.clearM}`);
});

test('位在人行道外、距邊界不到 1 m 的 footprint 不造出可通行寬度', () => {
  assert.equal(distanceBetweenMulti(sidewalk, rect(2.5, 4, 3, 6)), 0.5);
  assert.equal(footprintPassableWidth(sidewalk, [feature(rect(2.5, 4, 3, 6))]), null);
});

test('沒有可用面圖時沿用既有點位尺寸 fallback', () => {
  const point = { x: 1, y: 5, t: 0 };
  const fallback = polygonPassableWidth(sidewalk, [point]);
  assert.ok(fallback > 0 && fallback < 1);
  assert.equal(footprintPassableWidth(sidewalk, []), null);
  assert.deepEqual(combineClearances(fallback, null), { passableM: fallback, source: 'point', footprint: null });
});

test('實際 footprint 只在比舊點位估算更窄時取代 fallback', () => {
  const footprint = footprintPassableWidth(sidewalk, [feature(rect(0.5, 4, 1.5, 6))]);
  assert.equal(combineClearances(0.8, footprint).source, 'footprint');
  assert.equal(combineClearances(0.3, footprint).source, 'point');
  assert.equal(combineClearances(null, footprint).passableM, footprint.clearM);
});
