import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { readWgs84GeoJsonEntries } from '../src/zip.mjs';
import { summarizeCountyGeoJson } from '../scripts/county-sidewalk-gaps.mjs';

const RAW_ZIP = new URL('../data/raw/sidewalk_202606.zip', import.meta.url);

function makeZip(files) {
  const locals = [], centrals = [];
  let localOffset = 0;
  for (const [name, content] of files) {
    const nameBytes = Buffer.from(name, 'utf8');
    const raw = Buffer.from(content, 'utf8');
    const compressed = deflateRawSync(raw);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    locals.push(local, nameBytes, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(localOffset, 42);
    centrals.push(central, nameBytes);
    localOffset += local.length + nameBytes.length + compressed.length;
  }
  const centralBytes = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBytes.length, 12);
  eocd.writeUInt32LE(localOffset, 16);
  return Buffer.concat([...locals, centralBytes, eocd]);
}

const feature = (county, net, total, length = 1000) => ({
  type: 'Feature',
  properties: { COUNTY_NA: county, SW_LENG: length, SW_WTH: total, SWW_WTH: net },
  geometry: { type: 'LineString', coordinates: [] },
});

test('ZIP reader decodes UTF-8 filenames without the UTF-8 flag and selects WGS84 only', () => {
  const geo = { type: 'FeatureCollection', features: [feature('台北市', 1, 1)] };
  const zip = makeZip([
    ['folder/SIDEWALK_台北市_202606_WGS84.geojson', JSON.stringify(geo)],
    ['folder/SIDEWALK_台北市_202606_TWD97.geojson', JSON.stringify(geo)],
  ]);
  const entries = readWgs84GeoJsonEntries(zip);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].name, 'folder/SIDEWALK_台北市_202606_WGS84.geojson');
  assert.equal(entries[0].geojson.features[0].properties.COUNTY_NA, '台北市');
});

test('county indicators handle missing widths and strict 0.005 m boundaries', () => {
  const rows = summarizeCountyGeoJson([{ name: 'fixture', features: [
    feature('甲縣', null, 1, 1000),
    feature('甲縣', 'not numeric', 1, 1000),
    feature('甲縣', 0, 1, 1000),
    feature('甲縣', -1, 1, 1000),
    feature('甲縣', 1.004, 1, 2000),
    feature('甲縣', 2.005, 2, 1000),
    feature('甲縣', 1.006, 1, 3000),
    feature('乙市', 1, 1, 500),
  ] }]);
  assert.deepEqual(rows[0], {
    county: '甲縣', count: 7, totalLengthKm: 10,
    missNet: { count: 4, percent: 57.1 },
    netEqTotal: { count: 1, percent: 14.3 },
    netGtTotal: { count: 1, percent: 14.3 },
  });
  assert.equal(rows[1].county, '乙市');
  assert.deepEqual(rows[1].netEqTotal, { count: 1, percent: 100 });
});

test('national raw ZIP summary matches the 202606 acceptance figures', { skip: !existsSync(RAW_ZIP) }, () => {
  const entries = readWgs84GeoJsonEntries(readFileSync(RAW_ZIP));
  assert.equal(entries.length, 22);
  const rows = summarizeCountyGeoJson(entries.map(({ name, geojson }) => ({ name, features: geojson.features })));
  assert.equal(rows.length, 22);
  assert.equal(rows.reduce((sum, row) => sum + row.count, 0), 92326);
  const city = (name) => rows.find((row) => row.county === name);
  assert.deepEqual(city('台北市'), {
    county: '台北市', count: 18304, totalLengthKm: 1378.6,
    missNet: { count: 0, percent: 0 }, netEqTotal: { count: 8345, percent: 45.6 }, netGtTotal: { count: 0, percent: 0 },
  });
  assert.equal(city('新北市').count, 13992);
  assert.deepEqual(city('新北市').missNet, { count: 334, percent: 2.4 });
  assert.deepEqual(city('新北市').netEqTotal, { count: 1055, percent: 7.5 });
  assert.equal(city('台中市').count, 14345);
  assert.deepEqual(city('台中市').missNet, { count: 168, percent: 1.2 });
  assert.deepEqual(city('台中市').netEqTotal, { count: 3599, percent: 25.1 });
  assert.equal(city('新竹市').netGtTotal.count, 50);
  assert.equal(city('金門縣').count, 110);
  assert.deepEqual(city('金門縣').netEqTotal, { count: 74, percent: 67.3 });
});
