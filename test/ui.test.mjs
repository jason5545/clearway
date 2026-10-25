// UI layer: clearance ribbon, headline wording and the detail drawings. Pure functions, small fixtures.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ribbonModel, renderRibbon, effectiveWalk } from '../src/ui/ribbon.mjs';
import { routeHeadline, tripFacts } from '../src/ui/summary.mjs';
import { renderSection, renderFootprintPlan, renderCabinPlan } from '../src/ui/drawings.mjs';
import { tone } from '../src/ui/tone.mjs';

const seg = (verdict, clearM, meters, extra = {}) => ({ verdict, clearM, meters, roadZh: '（無名路徑）', side: '東側', from: '甲街', to: '乙街', path: [[25, 121], [25.0001, 121]], ...extra });
const walk = (segments, extra = {}) => ({ verdict: extra.verdict ?? 'OK', distanceM: Math.round(segments.reduce((a, s) => a + s.meters, 0)), segments, roadRuns: [], summary: '', to: { level: 'address' }, ...extra });
const elevator = (verdictKey, extra = {}) => ({
  verdictKey, verdict: verdictKey, floor: 7,
  evidence: { cabin: { width: 1400, depth: 1250 }, door: 800, chair: { length: 1060, width: 620, turnRadius: 800 }, counts: { servingFloor: 2 } },
  ...extra,
});
const LR = seg('LAST_RESORT', 0.64, 2, { roadZh: '承德路二段', roadRisk: { speedLimit: 50, accidentDensity: 3.03, pedAccidents: 0 } });

test('ribbon model: walk mode draws the effective walk (the alternative when there is one) and ends at the elevator', () => {
  const main = walk([seg('OK', 3.29, 18.5), LR], { verdict: 'LAST_RESORT' });
  main.alternative = walk([seg('OK', 2.1, 30), seg('CAUTION', 0.85, 12)], { verdict: 'CAUTION', extraMeters: 21.5 });
  const r = { route: main, elevator: elevator('STRAIGHT_IN') };
  assert.equal(effectiveWalk(main), main.alternative);
  const m = ribbonModel(r, 7);
  assert.deepEqual(m.pieces.map((p) => p.v), ['OK', 'CAUTION']);
  assert.deepEqual(m.marks.map((k) => k.label), ['A', 'B']);
  assert.deepEqual({ state: m.gate.state, w: m.gate.w, d: m.gate.d, door: m.gate.door }, { state: 'cabin', w: 1400, d: 1250, door: 800 });
});

test('ribbon model: MRT trips get platform legs around each ride and a transfer mark', () => {
  const ride = (from, to, lineId) => ({ lineName: lineId === 'R' ? '淡水信義線' : '中和新蘆線', lineId, stops: 4, from: { name: from }, to: { name: to }, board: { chosenM: 71.2, curated: true }, alight: { chosenM: 70.5, curated: false } });
  const r = {
    mode: 'mrt',
    trip: {
      verdict: 'OK', pushM: 600,
      access: { station: { name: '明德' }, exit: { no: '出口2' }, walk: walk([seg('OK', 3.29, 18.5)]) },
      egress: { station: { name: '忠孝新生' }, exit: { no: '出口3' }, walk: walk([seg('OK', 2.2, 200)]) },
      rides: [ride('明德', '民權西路', 'R'), ride('民權西路', '忠孝新生', 'O')],
    },
    elevator: { needCaptcha: true },
  };
  const m = ribbonModel(r, 4);
  assert.deepEqual(m.pieces.map((p) => p.kind), ['walk', 'plat', 'ride', 'plat', 'plat', 'ride', 'plat', 'walk']);
  assert.deepEqual(m.marks.map((k) => k.label), ['A', '明德站 出口2', '民權西路站換車', '忠孝新生站 出口3', 'B']);
  assert.equal(m.pieces[3].est, true, 'an uncurated platform is marked as an estimate');
  assert.equal(m.gate.state, 'pending');
});

test('ribbon SVG: one clickable band per walk segment, the selection outlined, no NaN in either orientation', () => {
  const r = { route: walk([seg('OK', 3.29, 18.5), seg('NO_DATA', null, 49.6), seg('NG', 0.64, 3.2), LR], { verdict: 'LAST_RESORT' }), elevator: elevator('NO_ELEVATOR', { evidence: { counts: {} } }) };
  const m = ribbonModel(r, 3);
  for (const orient of ['h', 'v']) {
    const svg = renderRibbon(m, { chairWidthM: 0.62, orient, selected: { part: 'main', i: 2 }, id: orient });
    assert.ok(!/NaN|undefined/.test(svg), `${orient}: no NaN/undefined`);
    assert.equal((svg.match(/class="rb-hit"/g) ?? []).length, 4);
    assert.equal((svg.match(/class="rb-sel"/g) ?? []).length, 1);
    assert.match(svg, /data-part="main" data-i="2"[^>]*aria-pressed="true"/);
    assert.match(svg, /沒有電梯/);
  }
  assert.match(renderRibbon(m, { chairWidthM: 0.62 }), /0\.64 m|3\.29 m/, 'measured widths are labelled');
});

test('headline: good lead + bad route reads 「，但」; bad lead + bad route reads 「；路上」', () => {
  const ok = { route: walk([seg('OK', 2, 100)]), elevator: elevator('FITS') };
  const h1 = routeHeadline(ok, 7);
  assert.equal(`${h1.lead}${h1.sep}${h1.rest}`, '到得了 7 樓，一路都推得過去。');

  const lr = { route: walk([seg('OK', 2, 100), LR], { verdict: 'LAST_RESORT' }), elevator: elevator('STRAIGHT_IN') };
  const h2 = routeHeadline(lr, 7);
  assert.equal(`${h2.lead}${h2.sep}${h2.rest}`, '到得了 7 樓，但有 2 m 要下車道。');
  assert.equal(h2.sub, '電梯進得去，轉不了身，要倒退出來。');

  const mixed = { route: walk([seg('ROAD_CAUTION', null, 356), { ...LR, meters: 9 }], { verdict: 'LAST_RESORT' }), elevator: elevator('NO_ELEVATOR') };
  const h3 = routeHeadline(mixed, 3);
  assert.equal(`${h3.lead}${h3.sep}${h3.rest}`, '推得到門口，上不了 3 樓；路上有 365 m 要下車道，其中 9 m 車快或事故多。');

  const ng = { route: walk([seg('NG', 0.9, 12)], { verdict: 'NG' }), elevator: null };
  const h4 = routeHeadline(ng, 1);
  assert.equal(`${h4.lead}${h4.sep}${h4.rest}`, '有 1 段人行道過不去。');

  const pending = { route: walk([seg('NO_DATA', null, 111.8)], { verdict: 'NO_DATA' }), elevator: { needCaptcha: true } };
  const h5 = routeHeadline(pending, 3);
  assert.equal(`${h5.lead}${h5.sep}${h5.rest}`, '推得到門口，電梯還沒查；路上有 112 m 沒有普查資料。');
});

test('trip facts: worst segment ties go to the longest stretch; narrowest is the smallest measured width', () => {
  const r = { route: walk([seg('NO_DATA', null, 5), seg('OK', 0.95, 40), seg('NO_DATA', null, 49.6)], { verdict: 'NO_DATA' }), elevator: null };
  const x = tripFacts(r);
  assert.equal(x.worst.i, 2);
  assert.equal(x.narrowest.clearM, 0.95);
  assert.equal(Math.round(x.nodataM * 10) / 10, 54.6);
});

test('section drawing: states the clear width, the chair width and the spare; road runs put the chair on the carriageway', () => {
  const s = renderSection(seg('CAUTION', 0.85, 12), 620);
  assert.match(s, /淨寬 0\.85 m/);
  assert.match(s, /總寬 0\.62 m/);
  assert.match(s, /兩側各剩約 12 cm/);
  const road = renderSection(LR, 620);
  assert.match(road, /下車道 2 m/);
  assert.match(road, /速限 50 km\/h/);
  assert.match(renderSection(seg('NO_DATA', null, 20), 620), /淨寬 無資料/);
  assert.match(renderSection(seg('NG', 0.5, 3), 620), /比你窄 12 cm/);
  for (const svg of [s, road]) assert.ok(!/NaN|undefined/.test(svg));
});

test('2D footprint drawing: renders a measured obstruction polygon, net-width band and full chair envelope', () => {
  const evidence = {
    v: 1, c: 0.5, w: 1.2, b: [-100, 100], s: -1,
    o: [{ k: 'utilityBox', n: '變電箱', p: [[[-20, -20, 0, 120, 80, 0, 0, -120]]] }],
  };
  const svg = renderFootprintPlan(evidence, 1060, 620);
  assert.match(svg, /2D footprint clearance/);
  assert.match(svg, /淨寬參考帶 1\.20 m/);
  assert.match(svg, /輪椅 1\.06 × 0\.62 m/);
  assert.match(svg, /剩 0\.50 m/);
  assert.match(svg, /fp-chair blocked/);
  assert.ok(!/NaN|undefined/.test(svg));
  assert.equal(renderFootprintPlan(null, 1060, 620), null);
});

test('cabin plan: dimensions and the turning circle for every verdict', () => {
  for (const verdict of ['FITS', 'STRAIGHT_IN', 'SQUEEZE', 'CANT_ENTER']) {
    const svg = renderCabinPlan({ cabinWidth: 1400, cabinDepth: 1030, doorWidth: 800, chairLength: 1060, chairWidth: verdict === 'CANT_ENTER' ? 800 : 620, turnRadius: 800, verdict });
    assert.ok(!/NaN|undefined/.test(svg), verdict);
    assert.match(svg, />1400</);
    assert.match(svg, />門 800</);
    assert.match(svg, /⌀1600/);
    assert.match(svg, new RegExp(`d-turn t-${verdict === 'FITS' ? 'ok' : 'ng'}`));
  }
  assert.equal(tone('LAST_RESORT'), 'last');
  assert.equal(tone('SQUEEZE'), 'road');
});
