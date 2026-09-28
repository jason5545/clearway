// Geocoding chain without network: search() is a stub answering with Nominatim responses recorded
// on 2026-09-28 (only the fields the chain reads).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isRoadResult, resolveAddress, sameHouseNumber } from '../src/route/geocode.mjs';

const HOUSE_217 = { lat: 25.0598359, lng: 121.5184323, label: '217號, 承德路二段, 雙連里, 大同區, 雙連, 臺北市, 103, 臺灣', osmType: 'node', category: 'place', houseNumber: '217號' };
const ROAD_CHENGDE = { lat: 25.0600848, lng: 121.5183019, label: '承德路二段, 雙連里, 大同區, 雙連, 臺北市, 103047, 臺灣', osmType: 'way', category: 'highway', houseNumber: null };
const ROAD_ZHENHUA = { lat: 25.1157235, lng: 121.5189223, label: '振華街, 振華里, 北投區, 蘭雅, 臺北市, 112042, 臺灣', osmType: 'way', category: 'highway', houseNumber: null };
const HOSPITAL = { lat: 25.1164527, lng: 121.5221881, label: '振興醫院, 45, 振興街, 榮華里, 北投區, 蘭雅, 臺北市, 112, 臺灣', osmType: 'relation', category: 'amenity', houseNumber: '45' };
const LANE_HOUSE = { lat: 25.0338595, lng: 121.5450066, label: '10號, 信義路四段53巷, 仁慈里, 大安區, 東區商圈, 臺北市, 106, 臺灣', osmType: 'node', category: 'place', houseNumber: '10號' };

/** answer(params) → result | null; records every call. */
function stub(answer) {
  const calls = [];
  const search = async (params) => { calls.push(params); return answer(params) ?? null; };
  return { calls, search };
}

test('free text misses, structured search finds the house → address level at the door', async () => {
  const { calls, search } = stub((p) => (p.street === '217 承德路二段' ? HOUSE_217 : p.q?.startsWith('承德路2段') ? ROAD_CHENGDE : null));
  const r = await resolveAddress('臺北市大同區承德路二段217號', search);
  assert.deepEqual(r, { lat: HOUSE_217.lat, lng: HOUSE_217.lng, label: HOUSE_217.label, level: 'address' });
  assert.deepEqual(calls, [{ q: '臺北市大同區承德路二段217號' }, { street: '217 承德路二段', city: '臺北市' }]);
});

test('structured search answering with the street itself (number not in OSM) is not a house hit', async () => {
  const { calls, search } = stub((p) => (p.street ? ROAD_CHENGDE : p.q === '承德路2段, 大同區, 臺北市' ? ROAD_CHENGDE : null));
  const r = await resolveAddress('臺北市大同區承德路二段999號', search);
  assert.equal(r.level, 'road');
  assert.equal(r.lat, ROAD_CHENGDE.lat);
  assert.deepEqual(calls.map((c) => c.q ?? c.street), ['臺北市大同區承德路二段999號', '999 承德路二段', '承德路2段, 大同區, 臺北市']);
});

test('free text returning a road is level road, not address (振華街), with no extra lookups', async () => {
  const { calls, search } = stub((p) => (p.q === '臺北市北投區振華街' ? ROAD_ZHENHUA : null));
  const r = await resolveAddress('臺北市北投區振華街', search);
  assert.equal(r.level, 'road');
  assert.equal(calls.length, 1, 'no house number → no structured search; the road is already found');
});

test('free text returning a road for a numbered address still tries the structured search', async () => {
  const { calls, search } = stub((p) => (p.street ? HOUSE_217 : ROAD_CHENGDE));
  const r = await resolveAddress('臺北市大同區承德路二段217號', search);
  assert.equal(r.level, 'address');
  assert.equal(r.lat, HOUSE_217.lat);
  assert.equal(calls.length, 2);
});

test('lane and alley go into the structured street name', async () => {
  const { calls, search } = stub((p) => (p.street === '10 信義路四段53巷' ? LANE_HOUSE : null));
  const r = await resolveAddress('臺北市大安區信義路四段53巷10號', search);
  assert.equal(r.level, 'address');
  assert.equal(calls[1].street, '10 信義路四段53巷');
  const { calls: c2, search: s2 } = stub(() => null);
  await resolveAddress('臺北市中山區南京東路二段100巷3弄5號之1', s2);
  assert.equal(c2[1].street, '5 南京東路二段100巷3弄');
});

test('a named place (hospital) stays address level', async () => {
  const { search } = stub((p) => (p.q === '振興醫院' ? HOSPITAL : null));
  const r = await resolveAddress('振興醫院', search);
  assert.equal(r.level, 'address');
});

test('nothing found anywhere → null', async () => {
  const { search } = stub(() => null);
  assert.equal(await resolveAddress('臺北市大同區承德路二段217號', search), null);
});

test('house number forms: 217號, 54, 5之1號 match; 2170號 and missing do not', () => {
  assert.ok(sameHouseNumber('217號', 217));
  assert.ok(sameHouseNumber('54', 54));
  assert.ok(sameHouseNumber('5之1號', 5));
  assert.ok(!sameHouseNumber('2170號', 217));
  assert.ok(!sameHouseNumber(null, 217));
});

test('road results: highway ways count, a bus-stop node does not', () => {
  assert.ok(isRoadResult(ROAD_CHENGDE));
  assert.ok(!isRoadResult({ osmType: 'node', category: 'highway' }));
  assert.ok(!isRoadResult(HOUSE_217));
});
