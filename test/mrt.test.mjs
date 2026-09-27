import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NeedCaptchaError } from '../src/els.mjs';
import { routeApi } from '../src/route/api.mjs';
import { exitDirectMatch, loadMrt, nearbyStations, platformInfo, ridePlan, trainChoice } from '../src/route/mrt.mjs';

const mrt = loadMrt();
const near = (actual, expected, tolerance = 0.1) => assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} m differs from ${expected} m`);
const captchaRegistry = {
  session: { alive: false },
  async list() { throw new NeedCaptchaError(); },
  async detail() { throw new NeedCaptchaError(); },
};

test('curated platform distances match the station-map measurements for head and tail cars', () => {
  const cases = [
    ['R19', { next: 'R18' }, 28.9, 70.7, '月台南端電梯（月台盡頭通道內）', '月台中央電梯'],
    ['R19', { next: 'R20' }, 70.7, 28.9, '月台中央電梯', '月台南端電梯（月台盡頭通道內）'],
    ['R18', { next: 'R17' }, 71.2, 69.8, '月台中央電梯', '月台中央電梯'],
    ['R18', { next: 'R19' }, 69.8, 71.2, '月台中央電梯', '月台中央電梯'],
    ['R03', { prev: 'R04' }, 67.9, 73.1, '月台中央電梯', '月台中央電梯'],
    ['R03', { prev: 'R02' }, 73.1, 67.9, '月台中央電梯', '月台中央電梯'],
  ];
  for (const [stationId, direction, headM, tailM, headElevator, tailElevator] of cases) {
    const head = platformInfo(mrt, stationId, { ...direction, lineId: 'R', car: 'head' });
    const tail = platformInfo(mrt, stationId, { ...direction, lineId: 'R', car: 'tail' });
    assert.equal(head.curated, true);
    near(head.head.m, headM);
    near(head.tail.m, tailM);
    assert.equal(head.head.elevatorLabel, headElevator);
    assert.equal(head.tail.elevatorLabel, tailElevator);
    near(head.chosenM, headM);
    near(tail.chosenM, tailM);
  }
});

test('a measured tail zone takes priority over the train-span estimate', () => {
  const sample = {
    ...mrt,
    platforms: {
      stations: {
        ...mrt.platforms.stations,
        BR99: {
          pxPerM: 2,
          platforms: [{ platform: '1', next: 'BR98', travel: 1, headZoneX: 100, tailZoneX: 60 }],
          elevators: [{ x: 70, serves: ['1'], label: '月台電梯' }],
        },
      },
    },
  };
  const head = platformInfo(sample, 'BR99', { next: 'BR98', lineId: 'BR', car: 'head' });
  const tail = platformInfo(sample, 'BR99', { next: 'BR98', lineId: 'BR', car: 'tail' });
  assert.equal(head.head.m, 15);
  assert.equal(tail.tail.m, 5);
  assert.equal(tail.chosenM, 5);
});

test('trainChoice reports through trains and short-turn trains to avoid', () => {
  assert.deepEqual(trainChoice(mrt, 'R19', 'R03').toward, ['廣慈/奉天宮']);
  assert.deepEqual(trainChoice(mrt, 'R19', 'R03').avoid, ['大安']);
  assert.deepEqual(trainChoice(mrt, 'R19', 'R28'), { toward: ['淡水'], avoid: ['北投'], next: ['唭哩岸'] });
  assert.deepEqual(trainChoice(mrt, 'R19', 'R22'), { toward: ['北投', '淡水'], avoid: [], next: ['唭哩岸'] });
  assert.deepEqual(trainChoice(mrt, 'O05', 'O15').toward, ['迴龍']);
  assert.deepEqual(trainChoice(mrt, 'O05', 'O15').avoid, ['蘆洲']);
  assert.deepEqual(trainChoice(mrt, 'BL12', 'BL18').toward, ['南港展覽館']);
  assert.deepEqual(trainChoice(mrt, 'BL12', 'BL18').avoid, []);
});

test('ridePlan minimizes route changes, then station hops, including branch transfers', () => {
  const direct = ridePlan(mrt, 'R19', 'R03');
  assert.equal(direct.transfers.length, 0);
  assert.equal(direct.stops, 16);
  assert.equal(direct.legs.length, 1);

  const interchange = ridePlan(mrt, 'R19', 'BL18');
  assert.equal(interchange.transfers.length, 1);
  assert.deepEqual(interchange.transfers[0], { sid: '051', station: '台北車站', from: 'R10', to: 'BL12' });

  const branch = ridePlan(mrt, 'R22A', 'R28');
  assert.equal(branch.transfers.length, 1);
  assert.equal(branch.transfers[0].station, '北投');
  assert.equal(branch.legs[0].routeId, 'R-3');
  assert.equal(branch.legs[1].routeId, 'R-1');
});

test('exitDirectMatch only matches exact door numbers or explicit landmark text', () => {
  const station = mrt.stations.find((x) => x.name === '台北101/世貿');
  const exit = station.exits.find((x) => x.no === '出口4');
  assert.equal(exitDirectMatch(exit, '台北101'), 'landmark');
  assert.equal(exitDirectMatch(exit, '臺北市信義區信義路五段7號'), 'address');
  assert.equal(exitDirectMatch(exit, '25.0338352,121.5644995'), null);
});

test('unmapped platform distances use half the line train span and distant coordinates return no stations', () => {
  const heavy = platformInfo(mrt, 'R99', { next: 'R98', lineId: 'R', car: 'head' });
  assert.equal(heavy.curated, false);
  assert.equal(heavy.chosenM, 70.5);
  const wenhu = platformInfo(mrt, 'BR99', { next: 'BR98', lineId: 'BR', car: 'head' });
  assert.equal(wenhu.curated, false);
  assert.equal(wenhu.chosenM, 27.56);
  assert.deepEqual(nearbyStations(mrt, 24.0, 120.5), []);
});

test('MRT gold trip chooses the best station and exit for each car end', async () => {
  const head = await routeApi(captchaRegistry, { from: '振興醫院', to: '台北101', chair: 'Leon', mrt: true, car: 'head' });
  assert.equal(head.mode, 'mrt');
  assert.equal(head.trip.access.station.name, '石牌');
  assert.equal(head.trip.access.exit.no, '出口2');
  assert.equal(head.trip.access.walk.alternative?.distanceM ?? head.trip.access.walk.distanceM, 1016);
  assert.deepEqual(head.trip.rides[0].toward, ['廣慈/奉天宮']);
  assert.deepEqual(head.trip.rides[0].avoid, ['大安']);
  assert.equal(head.trip.stops, 16);
  assert.equal(head.trip.transfers.length, 0);
  near(head.trip.rides[0].board.chosenM, 28.9);
  near(head.trip.rides[0].alight.chosenM, 67.9);
  assert.equal(head.trip.egress.station.name, '台北101/世貿');
  assert.equal(head.trip.egress.exit.no, '出口4');
  assert.equal(head.trip.egress.exit.directMatch, 'landmark');
  assert.equal(head.trip.egress.walk.alternative?.distanceM ?? head.trip.egress.walk.distanceM, 177);
  near(head.trip.pushM, 1289.7, 0.5);
  assert.equal(head.trip.verdict, 'ROAD_CAUTION');
  assert.equal(head.final.pending, 'elevator');
  assert.equal(head.final.verdictKey, 'ROAD_CAUTION');

  const tail = await routeApi(captchaRegistry, { from: '振興醫院', to: '台北101', chair: 'Leon', mrt: true, car: 'tail' });
  assert.equal(tail.trip.car, 'tail');
  assert.equal(tail.trip.access.station.name, '明德');
  assert.equal(tail.trip.access.exit.no, '出口2');
  near(tail.trip.pushM, 1315.9, 0.5);
  assert.ok(tail.trip.candidates.some((x) => x.access === '石牌 出口2' && Math.abs(x.pushM - 1336.9) <= 0.5));
});

// Jason 2026-09-27：轉乘一次算多推 300 m，不再絕對優先少轉乘。永春旁不轉乘的走法是搭到廣慈/奉天宮，
// 要推 1999.4 m；在台北車站轉板南線推 1254.5 m，加 300 m 還是比較少。
test('a transfer counts as 300 m of pushing instead of always losing to a no-transfer trip', async () => {
  const r = await routeApi(captchaRegistry, { from: '振興醫院', to: '25.0409,121.5770', chair: 'Leon', mrt: true, car: 'head' });
  assert.equal(r.trip.access.station.name, '石牌');
  assert.equal(r.trip.egress.station.name, '永春');
  assert.deepEqual(r.trip.transfers.map((x) => x.station), ['台北車站']);
  near(r.trip.pushM, 1254.5, 0.5);
  assert.ok(r.trip.candidates.some((x) => x.egress === '廣慈/奉天宮 出口1' && x.transfers === 0 && Math.abs(x.pushM - 1999.4) <= 0.5));
});

test('same-station MRT fallback preserves the ordinary walk route response', async () => {
  const input = { from: '25.10984,121.51878', to: '25.11189,121.52236', chair: 'Leon' };
  const ordinary = await routeApi(captchaRegistry, input);
  const requested = await routeApi(captchaRegistry, { ...input, mrt: true });
  assert.equal(requested.mode, 'walk');
  assert.equal(requested.mrtNote, '起點和終點最近的是同一個捷運站，直接走。');
  assert.deepEqual(requested.route, ordinary.route);
  assert.deepEqual(requested.elevator, ordinary.elevator);
  assert.deepEqual(requested.final, ordinary.final);
});
