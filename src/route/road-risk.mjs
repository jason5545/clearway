// 車道風險（road traffic risk）——「下車道走」的那一段到底有多危險。
//
// 規則（Jason，2026-09-21）：「不可下車道」是最後手段，不是判定。人行道 NG 或 NO_DATA 的段，
// 輪椅會下到車道走，路線層要算的是「下車道有多危險」，不是把它擋掉。只有樓梯是真的走不了。
// 沒有替代路線時，任何段都不能標成不能走——它就是那條唯一的路，卡片要老實說。
//
// 觸發條件：該邊「兩側」人行道都比椅寬不合格（NG）或沒有普查資料（NO_DATA）時，輪椅才會下到
// 車道，這時才有車道風險。只要有一側的人行道 OK 或 CAUTION，走的是人行道，不算車道風險。
// 但這只在有「車道」的邊上才成立：OSM 的 footway／path／pedestrian 本來就是走路用的路，
// 沒有車道可下，兩側沒多邊形也只是 NO_DATA，不是「要下車道」。
//
// 兩個風險屬性在 build 階段就從臺北市死傷交通事故明細（112–114 年）算好，存進
// data/taipei-route.json：指派到該邊的事故速限眾數（speedLimit）、近三年每 100 m 事故數
// （accidentDensity），以及其中含行人（車種 H01）的事故數（pedAccidents）。

/**
 * 密度門檻的 fallback：每 100 m、近三年事故數。達到或超過就算高密度。
 *
 * 正式值不是這個常數。build 會從實際分布算：取「等級 1、2 且至少有 1 件事故的邊」的密度 p90，
 * 四捨五入到小數 1 位，寫進 data/taipei-route.json 的 meta.roadRisk.highDensity；執行期
 * （graph.mjs）讀那個值，不是讀這個常數。這個常數只在圖檔沒有 meta.roadRisk.highDensity
 * （舊檔、或測試用的手造小圖）時當作預設門。
 */
export const HIGH_DENSITY = 3;

/** 事故資料涵蓋的年度（民國）。 */
export const ACCIDENT_YEARS = [112, 113, 114];

/** 事故列到邊的距離門檻（公尺）。 */
export const ACCIDENT_RADIUS_M = 30;

/**
 * 邊的 OSM 道路等級碼，存在每條邊第 5 欄 flags 的 bit1–2（bit0 仍是樓梯）。
 * 為什麼要分等級：OSM 的 footway／path／pedestrian 本來就是走路用的路，不是車道。它們沒有
 * 人行道多邊形是正常的，不能因此說「輪椅要下車道」——那裡根本沒有車道可下。
 */
export const EDGE_CLASS = { WALK: 0, LANE: 1, ARTERIAL: 2 };

/** OSM highway 值 → 等級碼。steps 也算步行路（它另外用 bit0 標記樓梯）。 */
export const HIGHWAY_CLASS = {
  footway: EDGE_CLASS.WALK, path: EDGE_CLASS.WALK, pedestrian: EDGE_CLASS.WALK, steps: EDGE_CLASS.WALK,
  residential: EDGE_CLASS.LANE, living_street: EDGE_CLASS.LANE, unclassified: EDGE_CLASS.LANE,
  tertiary: EDGE_CLASS.ARTERIAL, tertiary_link: EDGE_CLASS.ARTERIAL,
  secondary: EDGE_CLASS.ARTERIAL, secondary_link: EDGE_CLASS.ARTERIAL,
  primary: EDGE_CLASS.ARTERIAL, primary_link: EDGE_CLASS.ARTERIAL,
};

/** OSM highway 值 → 等級碼；沒列到的當巷道（保守：可能有車，所以不當步行路）。 */
export const highwayClass = (hw) => HIGHWAY_CLASS[hw] ?? EDGE_CLASS.LANE;

/** 從邊的 flags 欄讀出等級碼（bit1–2）。 */
export const edgeClass = (flags) => (flags >> 1) & 3;

/** 這個等級有沒有車道（才會收到事故、才可能「下車道」）。 */
export const isLaneClass = (cls) => cls === EDGE_CLASS.LANE || cls === EDGE_CLASS.ARTERIAL;

/** 車道風險判定。rank 為路線層 severity，插在人行道判定之間：
 *  CAUTION(2) < ROAD_CAUTION(2.5) < NG(3) < LAST_RESORT(3.5)。 */
export const ROAD_VERDICTS = {
  ROAD_CAUTION: { key: 'ROAD_CAUTION', label: '可下車道，注意來車', icon: '🚸', rank: 2.5 },
  LAST_RESORT: { key: 'LAST_RESORT', label: '下車道很危險，只有沒別條路時才走', icon: '⚠️', rank: 3.5 },
};

/** 只有沒別條路時才走的等級，路由時可以被排除。 */
export const LAST_RESORT_KEY = 'LAST_RESORT';

/** 路線層權重係數：OK 1.0、CAUTION 2.0、ROAD_CAUTION 4.0、LAST_RESORT 10.0、樓梯不可走。 */
export const ROAD_WEIGHT = { ROAD_CAUTION: 4.0, LAST_RESORT: 10.0 };

/** 路線層 verdict 等級（人行道判定 + 車道判定）；NO_ROUTE 只在 snap 不到或圖不連通時用。 */
export const NO_ROUTE = { key: 'NO_ROUTE', label: '找不到路線', icon: '🚫', rank: 5 };

/** 人行道判定是不是「走不了人行道、要下車道」。 */
export const mustUseRoad = (sidewalkVerdict) => sidewalkVerdict === 'NG' || sidewalkVerdict === 'NO_DATA';

/**
 * 下車道判定：速限 ≤ 30 且密度 < 門檻 → ROAD_CAUTION；其他（快車道、或高密度）→ LAST_RESORT。
 * 這一版不做速限 40 的專屬等級（資料裡 40 幾乎不存在），所以非 30 一律併入 LAST_RESORT。
 *
 * highDensity 由呼叫端傳入（執行期是 data/taipei-route.json 的 meta.roadRisk.highDensity），
 * 只有在沒帶值時才退回 build fallback HIGH_DENSITY。密度剛好等於門算高密度（LAST_RESORT）。
 */
export function downToRoadVerdict({ speedLimit, accidentDensity }, highDensity = HIGH_DENSITY) {
  const slow = speedLimit != null && speedLimit > 0 && speedLimit <= 30;
  const quiet = accidentDensity != null && accidentDensity < highDensity;
  return slow && quiet ? ROAD_VERDICTS.ROAD_CAUTION : ROAD_VERDICTS.LAST_RESORT;
}

/** 速限來源的中文說明（卡片與 README 共用）。 */
export const SPEED_SOURCE_LABEL = {
  accident: '事故資料（指派到這條邊的事故速限眾數）',
  osm: 'OSM maxspeed',
  default: '依道路等級預設（住宅區 30，其餘 50）',
};

/**
 * 一段下車道的事實（速限、密度、行人事故）。只講數字不講建議——建議由呼叫端組，這樣
 * 「最差的一段」不會同時出現兩種結論。
 * risk: { speedLimit, speedSource, accidentDensity, pedAccidents }
 */
export function roadRiskFacts(risk) {
  if (!risk) return '';
  const parts = [`速限 ${risk.speedLimit ?? '未知'}`];
  if ((risk.accidentCount ?? 0) > 0 || (risk.accidentDensity ?? 0) > 0) parts.push(`近三年每 100 m ${risk.accidentDensity ?? 0} 件事故`);
  if (risk.pedAccidents > 0) parts.push(`其中行人事故 ${risk.pedAccidents} 件`);
  return parts.join('、');
}

/** 速限與來源的完整寫法（段落清單用）。 */
export const roadSpeedSource = (risk) => `${risk.speedLimit ?? '未知'} km/h（${SPEED_SOURCE_LABEL[risk.speedSource] ?? risk.speedSource}）`;

/**
 * 一段下車道的白話說明（事實 + 建議）。有行人事故時多一句「此段三年內有行人事故 N 件」。
 * risk: { speedLimit, speedSource, accidentDensity, pedAccidents }
 */
export function roadRiskSentence(roadVerdict, risk) {
  if (!roadVerdict || !risk) return '';
  const tail = roadVerdict === ROAD_VERDICTS.ROAD_CAUTION.key
    ? '車速慢、事故也少，下車道走可以，但要靠邊、注意來車。'
    : '車速快或事故密集，下車道走風險高。';
  const ped = risk.pedAccidents > 0 ? `此段三年內有行人事故 ${risk.pedAccidents} 件。` : '';
  return `${roadSpeedSource(risk)}，近三年每 100 m ${risk.accidentDensity ?? 0} 件事故。${ped}${tail}`;
}

/** 主路線含下車道段時，替代路線那句「多走 N m 避開下車道」。 */
export const avoidSentence = (extraMeters) => `多走 ${extraMeters} m 避開下車道。`;

/** 代表段：先比嚴重度，同一等級時有路名的優先，再比長度（走得最久的那一段）。 */
export function pickRoadRepresentative(segs) {
  const named = (s) => (s.roadZh && s.roadZh !== '（無名路徑）' ? 1 : 0);
  return segs.reduce((a, b) => {
    const ra = ROAD_VERDICTS[a.roadVerdict].rank, rb = ROAD_VERDICTS[b.roadVerdict].rank;
    if (rb !== ra) return rb > ra ? b : a;
    if (named(b) !== named(a)) return named(b) > named(a) ? b : a;
    return (b.meters ?? 0) > (a.meters ?? 0) ? b : a;
  });
}

/**
 * 沒有替代路線時的白話說明——不是命令句，只把事實講清楚。
 * segs: 路線上的下車道段（含 roadRisk），取最嚴重的一段當代表。
 */
export function noAlternativeSentence(segs) {
  if (!segs.length) return '沒有替代路線。';
  // 代表段跟路線層「最差的一段」用同一套規則，免得主句和下面那句各講一段。
  const worst = pickRoadRepresentative(segs);
  const head = `沒有替代路線，${segs.length} 段要下車道（${roadRiskFacts(worst.roadRisk)}），這是唯一的走法。`;
  const what = worst.roadVerdict === ROAD_VERDICTS.ROAD_CAUTION.key
    ? '這幾段車速慢、事故少，靠邊走、注意來車。'
    : '這幾段車速快或事故密集，只能靠邊、放慢、注意來車。';
  return head + what;
}

/** 下車道代表段的一句完整說明（主句已經有數字，這裡補路段名與淨寬）。 */
export function roadSegmentSentence(seg) {
  const side = seg.side ? `（${seg.side}）` : '';
  const span = seg.from || seg.to ? ` ${seg.from ?? ''}→${seg.to ?? ''}` : '';
  const width = seg.clearM != null ? `人行道淨寬 ${seg.clearM} m，輪椅過不去` : '這兩側沒有人行道普查資料';
  return `最差的一段：${seg.roadZh}${span}${side}。${width}，要下車道。${roadRiskFacts(seg.roadRisk)}。`;
}

/** build 腳本用的密度百分位（p50／p90／p99）。 */
export function densityPercentiles(values) {
  const a = [...values].sort((x, y) => x - y);
  if (!a.length) return { p50: 0, p90: 0, p99: 0 };
  const at = (p) => +a[Math.min(a.length - 1, Math.floor(p * a.length))].toFixed(2);
  return { p50: at(0.5), p90: at(0.9), p99: at(0.99) };
}

// ---------- 事故指派（build 與測試共用，不讀整份圖） ----------

/** 點到線段距離（公尺；座標已在 TWD97 平面）。 */
function distSeg(px, py, ax, ay, bx, by) {
  const dx = bx - ax, dy = by - ay;
  const t = dx || dy ? Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy))) : 0;
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

/**
 * 一件事故指派到「30 m 內距離最近的一條車道邊」（等級 1／2）。步行路與樓梯不收事故。
 * edges: [{ a: [x, y], b: [x, y], cls }]（cls 為等級碼；也可給 flags 由 edgeClass 解）。
 * 同距離時取邊索引較小的那條——固定規則，rebuild 才會逐位元相同。
 * 回傳邊索引；30 m 內沒有車道邊則回 -1（呼叫端把這件事故丟掉）。
 */
export function nearestLaneEdge(px, py, edges, maxDist = ACCIDENT_RADIUS_M) {
  let best = -1, bestD = Infinity;
  for (let i = 0; i < edges.length; i++) {
    const e = edges[i];
    const cls = e.cls ?? edgeClass(e.flags ?? 0);
    if (!isLaneClass(cls)) continue;
    const d = distSeg(px, py, e.a[0], e.a[1], e.b[0], e.b[1]);
    if (d > maxDist) continue;
    if (d < bestD || (d === bestD && i < best)) { best = i; bestD = d; }
  }
  return best;
}

/**
 * 高密度門檻：從實際分布算，不寫死。取傳入密度的 p90，四捨五入到小數 1 位。
 * build 只把「等級 1、2 且至少有 1 件事故的邊」的密度傳進來。
 */
export function densityP90(accidentDensities) {
  const a = [...accidentDensities].sort((x, y) => x - y);
  if (!a.length) return 0;
  return +a[Math.min(a.length - 1, Math.floor(0.9 * a.length))].toFixed(1);
}