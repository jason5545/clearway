# 坦坦 Clearway

**問題：**「我的輪椅從 A 點出發，推得到 B 那棟樓門口、進得了電梯嗎？」
**回答：**逐段的人行道判定，加上 B 那棟樓的電梯判定，每一項都附上證據。

名稱出自《易經．履卦》「履道坦坦」與《淮南子．原道》「大道坦坦，去身不遠」：坦坦是寬平的樣子，路夠寬、沒有階梯，心裡也就泰然。

英文名稱 Clearway 不是「坦坦」的音譯（Tantan 是中國交友 App 探探的拼法），是另外取的：淨寬的英文是 clear width（美國 ADA 規範 403.5.1），clear 加 way 就是淨寬夠的路；航空的 clearway 是跑道末端外那塊沒有障礙物的區域（ICAO Annex 14），飛機在上面完成初始爬升，正好是整趟的最後一段。程式代號 `clearway`。

名稱不綁輪椅：目標是所有靠輪子移動的人，嬰兒車、手推車也算。目前的預設尺寸和判定門檻還是用輪椅校準的，其他尺寸可以用「自訂尺寸」輸入。

一張表單、一張卡片：**出發點 A 留空**只查目的地電梯（比賽版流程，不另外留入口）；**A 有填**就查整趟，
卡片從 A 排到目的樓層，最上面只有一個總判定（路線和電梯取較差的）。目的地還沒有快取時，路線照樣顯示，
電梯那一步等驗證碼，輸入後補上。

這個專案接續 [Can My Wheelchair Fit?](https://github.com/jason5545/can-my-wheelchair-fit)。
那個 repo 是 2026-09-20 Claude Taipei Build Day 當天的參賽版本，只回答「這個地址的電梯進不進得去」，
凍結在比賽當天的狀態。這裡從同一份程式碼接著往下做，git 歷史保留完整：

| 層 | 回答什麼 | 從哪裡來 |
|---|---|---|
| 電梯層 | B 的電梯車廂和門，我的輪椅進不進得去 | Build Day 版本（2026-09-20），原封不動 |
| 路線層 | A 到 B 每一段人行道淨寬夠不夠、障礙物旁邊還剩多寬 | 2026-09-21 起新增，臺北市 |
| 車道風險 | 人行道過不去、只能下車道時，那一段車道有多危險 | 2026-09-21 起新增，臺北市交通事故明細 |

介面是繁體中文；API 的判定 key 維持英文（`FITS`、`NG`、`LAST_RESORT`⋯）。
判定門檻以 Jason 自己的輪椅（Karma Leon，寬 0.62 m）和實地經驗校準。各段的判定全部來自普查資料加現行演算法，目前還沒有逐段實地修正；實地複查排在系統完成之後，由 Jason 進行。

以下「Verdicts」到「Run」是電梯層的判定規則，沿用 Build Day 的說明；「Route」之後是路線層和車道風險。

## Verdicts

| Verdict | Rule (checked top to bottom, first match wins) |
|---|---|
| ✅ **FITS** | gets through the door, fits inside, and can turn around (cabin short side ≥ 2 × turning radius — our own reference threshold) |
| ⚠️ **STRAIGHT-IN ONLY** | gets in and fits, but cannot turn — ride in, back out |
| ⚠️❌ **SQUEEZE** | cabin depth < chair length — footrests must come off |
| ❌ **CAN'T ENTER** | door width < chair width + 50 mm |
| ❌ **NO ELEVATOR** | nothing registered at the address, only park / car-park lifts, or no car serves that floor |

The card shows *why*: door, cabin, chair numbers, floors served, the registry spec string, device ID
and the building's occupancy permit. Change the wheelchair preset and the verdict recomputes live.

## How it works

1. **Address in** — Chinese (`台北市大安區忠孝東路三段54號`) or Chunghwa Post English
   (`No. 54, Sec. 3, Zhongxiao E. Rd., Da'an Dist., Taipei City`). The UI is Traditional Chinese
   (zh-TW) since 2026-09-21; the API keeps both `zh` and `en` (static romanisation tables) for every
   address and building name, and verdict `key`s stay English (`FITS`, `NG`, …) for scripts and tests.
2. **Registry lookup** (`src/els.mjs`) — the national elevator registry
   [ELS](https://cloudbm.nlma.gov.tw/ELS/ELSQuery.do): query page tokens → captcha (solved by the
   human, never by the machine) → list query → page size 200 → one detail page per elevator.
   Every response is stored in a JSON cache keyed by the query (`cache/`); a cache hit needs no captcha.
3. **Address degradation chain** (`src/lookup.mjs`) — registry keys are not postal addresses:
   * exact address → numeral-form variants (`三段` ↔ `3段` are disjoint sets in the registry; the
     clinic at 忠孝東路三段54號 is only found under `3段`);
   * occupancy-permit expansion — cars of the same 使用執照 registered under a sibling number (52號 + 54號);
   * park / car-park lifts (`公園`, `停車場`) are excluded — they pass the device-type filter but are not building elevators;
   * **sideways link** — a mechanical-parking row on the queried number proves the address exists and
     points to the sibling number that holds the elevators (承德路二段215號 parking ↔ 217號 elevators,
     same permit `084-0202` = `084-00202`). Candidates are ranked STRONG (same normalised permit) /
     MEDIUM (name overlap + adjacent same-parity number) / WEAK (proximity only) and **the human confirms**
     before any verdict is shown. If still unsure: the permit sticker inside the car is the ground truth.
4. **Spec decoding** (`src/parse.mjs`) — `P24 1600-CO 150-16 S/1 -16F` = 24 persons / 1600 kg,
   centre-opening door, 150 m/min, 16 stops, floors 1–16. Only `P`/`B` passenger codes count;
   escalators (`C…`) and parking devices (`I`/`K`/`N`/`G…`) are filtered by ID prefix and 設備種類.
5. **Cabin size** (`src/dimensions.mjs`) — JIS A 4301 capacity class → width × depth × door, one table
   for every vendor (P8 = 1400×1030/800 … P24 = 2000×1750/1100). The registry never says
   machine-room (MR) vs machine-room-less (MRL); for small cars the card states the assumption, and a
   permit older than 1999 pins the MR variant.
6. **Judgment** (`src/judge.mjs`) — pure function, shared by server and browser.

## Data sources

* **Taiwan national elevator registry** — 內政部國土管理署 全國建築管理資訊系統 ELS,
  https://cloudbm.nlma.gov.tw/ELS/ELSQuery.do (public, captcha-protected, no login).
* **JIS A 4301** cabin dimensions by capacity class, via public manufacturer catalogs (Mitsubishi MR
  series, cross-checked with Fujitec). Reference estimates: door width and geometry still vary by vendor.
* **Karma** official wheelchair specs: Leon 1060×620 R800, KP-40 1180×665 R900, KP-80 1205×640 R745,
  eFlexx 1085×565 R740, EVO (Altus) 1200×660 R750. Custom L/W/R inputs are supported. The product photos
  in `public/chairs/` are from Karma's official product pages (© Karma Medical), stored locally so the demo
  does not depend on the venue network.

## Fairness note

> 這一節只適用於 Build Day 當天的 commit（到 `db53c70` 為止）。路線層和車道風險是比賽後才寫的，不在比賽範圍內。

Prompts, domain research (request sequence, field names, spec-string format, address-resolution
facts), the raw HTML fixtures, public reference data and the dimension table (compiled beforehand from
public manufacturer catalogs) were prepared **before** the event. **Every line of code in this
repository was written during the event** — see the commit log.

The live registry path (`src/els.mjs`) was verified end-to-end with curl on 2026-09-18 (captcha check
→ list → page size 200 with the 302 followed → detail spec). On Build Day itself nothing was queried
live: the cache was seeded from raw HTML responses captured on 2026-09-18 and 2026-09-20
(`npm run seed`), so the demo runs 100 % from cache, and no captcha was typed during the event.

## Run

```bash
npm install                         # install package dependencies
npm test                            # run the offline test suite
npm start                           # http://localhost:3000 (binds 0.0.0.0)
npm run seed                        # seed the elevator lookup cache
npm run fetch-route-data            # fetch Taipei route-layer sources into data/raw/
npm run build-route-graph           # rebuild data/taipei-route.json
npm run street-view-review          # write reports/street-view-review.csv and .md
npm run county-sidewalk-gaps        # write docs/county-sidewalk-gaps.json and .md
```

The nationwide 202606 ZIP is optional and is not fetched by default. Fetch it only when needed with
`npm run fetch-route-data -- --include-national-sidewalks`.

`cache/` ships in the repo, so the five demo addresses work offline. A new address is a cache miss:
the page shows the registry captcha, you type it, and the app runs the live sequence (one session,
5-minute keep-alive). "Live query" bypasses the cache.

One form, one card. Leave **出發點 A** empty and the page only answers the elevator question at the
destination — exactly the Build Day flow, no separate entry point. Fill A in and the same submit
answers the whole trip: A → each sidewalk section → B's doorstep → B's elevator → the target floor,
with a single total verdict at the top (the worse of the route verdict and the elevator verdict).
The elevator is the last step *of the route card*, not a second card: when the destination has no
cached registry data yet, the route still renders in full, the elevator step shows the captcha
inline, and the total verdict says so until you type the code and it re-runs.

API: `GET /api/check?address=&floor=&chair=Leon|KP-40|KP-80|eFlexx|EVO[&length=&width=&radius=][&live=1]`,
`GET /api/route?from=&to=&floor=&chair=…[&mrt=1&car=head|tail]` (A → B route judgment, see below),
`GET /api/session` → `{alive, passedAt}`, `GET /api/captcha`, `POST /api/captcha/check {code}`, `GET /api/recent`.

Successful `/api/route` requests answer **HTTP 200** with `{route, elevator, final}`; invalid or
unsnappable endpoints answer HTTP 422. When the destination address is not cached yet, `elevator` is
`{needCaptcha: true, message}` instead of a verdict and `final` carries `pending: 'elevator'` with
`verdictKey` set to the route verdict alone — the route is never thrown away. When the destination is
a `lat,lng`, `elevator` is `null` and the total verdict is the route verdict only.

Each route segment includes a `streetViewUrl` at the segment's path midpoint. The main route and any
alternative route each include `roadRuns`, which group consecutive road sections and identify the
nearby curb ramp to leave and rejoin the sidewalk.

## Route: A → B plus the last 100 m (Taipei)

The elevator layer answers "can I get in at B". The route layer answers "can I roll from A to B at
all". Both accept a Taipei address or a `lat,lng`; the route card lists every section with its
evidence, and the **last-100-m verdict** is the worse of the route verdict and the elevator verdict
at B (both are shown).

The card reads top to bottom as one trip: the total verdict, then **A 起點** (road-risk flag, summary,
map, section table, alternative route), then **B 門口 → 電梯** (the elevator judgment, final answer,
cabin diagram, door/cabin/chair numbers, elevators serving the floor, building and permit, spec
string — the same data and the same functions as the elevator-only card), then a closing line naming
the target floor. The elevator step has four states: a normal verdict; a candidate list with a
confirm button (a neighbouring number holds the elevators); the registry captcha when the address is
not cached yet; and "destination is a coordinate, no elevator data" when B is not a door number.

Section rule (chair width W, sidewalk net clear width C in metres, fixed obstacles counted per
section — point fallbacks plus surveyed fixed-facility footprints within 1 m of the polygon):

Two verdicts are computed and **the worse one wins**:
1. the surveyed net clear width **C**, and
2. the clear width left beside the narrowest fixed obstacle in the section, **capped at the net
   width** — m = min(P, C), judged with the same thresholds. Where a real MultiPolygon footprint
   exists, P comes from its actual outline. Otherwise the existing point-width assumption remains
   as a fallback.

| Verdict | Rule (X = C for the first judgment, X = min(P, C) for the second) |
|---|---|
| ✅ **OK** | X ≥ W + 0.30 |
| ⚠️ **CAUTION** | W + 0.20 ≤ X < W + 0.30 — edge-to-edge, zero margin, full attention |
| ❌ **NG** | X < W + 0.20, or a CAUTION-width **net** section (X = C) with a fixed obstacle |
| ❓ **NO DATA** | no sidewalk survey polygon matched — unknown is not OK |

**The obstacle margin may only downgrade.** The polygon geometry is the sidewalk's *total* width
(kerb to kerb, tree pits and utility strips included), while the survey's `SWW_WTH` is the *net*
width. Of the 10,036 polygons with a fixed obstacle, **7,138 (71.1%) came out with a passable
width wider than the net width** — mostly obstacles that sit inside the total width but outside
the net strip. Letting that widen a verdict would turn NG stretches into CAUTION, which is how a
0.85 m stretch beside a pole got called walkable. So P is capped at C and can never improve the
verdict; it can only add a downgrade.

The obstacle count is always passed into the judgment explicitly, never inferred from P. If a
footprint is associated within 1 m but lies outside the surveyed sidewalk polygon, it still counts
as obstacle evidence while its geometric P remains unknown. Point fallback widths are assumptions:
Taipower pole 0.30 m, street light 0.25 m, fire hydrant 0.30 m, bus-stop sign 0.40 m, and an
unmatched street tree 1.0 m. When the corresponding official face geometry covers a point, that
point fallback is removed to avoid counting the same object twice.

### 2D footprint clearance

The route detail can show a local, scaled top-down SVG for the narrowest official footprint
bottleneck. It draws the surveyed obstacle polygon, the sidewalk cross-section, the `SWW_WTH` net
width reference band, the wheelchair's length × width, and the measured side gap. The saved route
graph carries only the compact bottleneck witness, not the raw citywide face layers.

This is a local cross-section measurement around one fixed object. It does not plan a connected
wheelchair path, test entry/exit poses or turning reachability, and does not use wheelchair length
to infer a new verdict. The `SWW_WTH` survey remains the upper bound, and footprint geometry can
only preserve or downgrade the existing result. Where there is no usable face witness, the detail
shows the existing cross-section instead of inventing an obstacle position.

Route verdict = the worst section on the route. The main route is **weighted** (distance × weight:
OK 1.0, NO DATA 1.5, CAUTION 2.0, ROAD CAUTION 4.0, NG 5.0, LAST RESORT 10.0, stairs unroutable).
Endpoints snap to the nearest OSM way within 100 m (else 422). Geocoding is Nominatim, 1 req/s,
cached in `cache/geocode.json`: the full input as free text → a structured search
`street=217 承德路二段` (lane and alley included) → road level. The free-text form misses house
numbers OSM does have: on 2026-09-28 it missed all four road-level destinations in the cache and
recent list, while the structured form found all five house numbers tried (承德路二段 215/217,
忠孝東路三段54號, 南京東路二段100號, 松仁路123號) — five addresses, not a citywide rate. For a
number OSM lacks, the structured search answers with the street itself, so a hit counts only when
the returned house number matches. `level` comes from the result: an OSM highway way is `road`
even when the free-text step returned it.

### 下車道：車道風險（2026-09-21）

**「不可下車道」是最後手段，不是判定。** 人行道走不通（NG）或沒有普查資料（NO_DATA）的路段，
輪椅實際上會下到車道走；路線層要回答的是「下車道有多危險」，不是把那段擋掉。**只有樓梯是真的
走不了。** 沒有替代路線時，任何一段都不會被標成不可通行——它就是那條唯一的路，卡片會老實說。

判定只在該邊**兩側人行道都**是 NG 或 NO_DATA **且這條邊有車道（等級 1／2）**時觸發（只要有一側走得過去，走的就是人行道）。OSM 的 footway／path／pedestrian 本來就是走路用的路，沒有車道可下，兩側沒多邊形也只算 NO_DATA：

| Verdict | Rule |
|---|---|
|  **ROAD_CAUTION**（可下車道，注意來車） | 速限 ≤ 30 km/h **且** 近三年事故密度 < 門檻（`meta.roadRisk.highDensity`，由等級 1／2 且有事故的邊的密度 p90 算出） |
| ⚠️ **LAST_RESORT**（下車道很危險，只有沒別條路時才走） | 其他：速限 50 以上，或密度達門檻 |

任一情況 `pedAccidents > 0` 時，段落會多一句「此段三年內有行人事故 N 件」。路線 verdict 取最差段，
等級包含 `OK < NO_DATA < CAUTION < ROAD_CAUTION < NG < LAST_RESORT < NO_ROUTE`；**NO_ROUTE 只在起終點 snap 不到或
圖不連通時出現**，不會因為 LAST_RESORT 而回 NO_ROUTE。主路線含 LAST_RESORT 段時，會再算一條
「避開 LAST_RESORT」的替代路線：替代存在且長度 ≤ 主路線 1.5 倍就兩條都給，卡片預設顯示替代路線
並寫「多走 N m 避開下車道」；否則只給主路線，卡片頂端寫「沒有替代路線，X 段要下車道（速限…、三年
…件事故），這是唯一的走法」。`/api/route` 每段多 `roadRisk: { speedLimit, speedSource,
accidentDensity, pedAccidents, roadVerdict }`，路線多 `alternative`（null 或路線物件）；既有欄位全部保留。

每條邊的兩個風險屬性在 build 階段算好、存進 `data/taipei-route.json`。事故只指派給**最近的一條車道邊**
（等級 1／2；步行路與樓梯不收事故），路口一件事故不會被每一條接到路口的邊重複算：`speedLimit` 是
「指派到這條邊的事故」的速限眾數（排除 0），沒有事故才用 OSM `maxspeed`，再沒有則依道路等級預設
（住宅區 30、其餘 50），來源記在 `speedSource: accident|osm|default`；`accidentDensity` 是近三年
指派到該邊的事故數 ÷ 邊長（每 100 m，**分母下限 30 m**，因為事故座標本身就有數公尺定位誤差，
5 m 的交叉路口短邊不該算出「1000 件／100 m」）。密度門檻不寫死：build 取「等級 1／2 且至少有 1 件事故
的邊」的密度 p90、四捨五入到小數 1 位，寫進 `meta.roadRisk.highDensity`，執行期用這個值；
`src/route/road-risk.mjs` 的 `HIGH_DENSITY`（3）只是圖檔沒有這個值時的 fallback。

為什麼不接即時車流（VD）：臺北市 VD 即時資料 2024/11/14 起停更，TDX 需要申請金鑰；這一版用
112–114 年事故明細當靜態風險代理。

### 下車道斜坡道指引

卡片會把相鄰的下車道段合成一段，標出起點前 100 m 內最近的下坡斜坡道、車道距離，以及終點後 100 m
內最近的回人行道斜坡道。斜坡道必須距離路線折線 15 m 內；搜尋依行進方向標示左手邊或右手邊。
標題寫出該段的路名；距離一律照行進方向說「進車道前 N m」「出車道後再走 N m」，不到 0.5 m 時寫
「進車道／出車道的地方就有」。登錄資料找不到合適斜坡道時，卡片會明確說明前後 100 m 內沒有登錄點。

### 街景複查

每段路線都提供 Google Maps 街景連結，連到該段路徑中點並依人行道側別設定朝向。`npm run street-view-review`
會輸出需複查路段清單；它只提供連結與普查資料線索，不下載街景影像，也不替人判讀。若設定
`GOOGLE_MAPS_API_KEY`，才會查詢 Street View metadata 的拍攝日期與狀態，最多並行 4 筆；未設定時略過。
`cache/streetview-meta.json` 只存 `OK`、`ZERO_RESULTS`、`NOT_FOUND` 三種確定答案，額度、權限、伺服器錯誤和
連線失敗下次會重查。

### Route data pipeline

```bash
npm run fetch-route-data    # downloads 14 raw source files into data/raw/ (gitignored), prints counts + sha256
npm run build-route-graph   # builds data/taipei-route.json (committed, ~14.5 MB)
npm run county-sidewalk-gaps # reads the optional nationwide 202606 sidewalk ZIP and writes county summaries
```

The nationwide ZIP is not part of the default fetch. To fetch it explicitly, run
`npm run fetch-route-data -- --include-national-sidewalks`.

The optional archive is the 202606 national sidewalk dataset (22 county/city WGS84 GeoJSON files).
The county summary reports missing or suspicious width fields; it does not estimate sidewalk coverage.

The build works in EPSG:3826 metres (TWD97 TM2, `proj4`) and emits WGS84 nodes plus all 34,684 curb-ramp
coordinates as a delta-encoded `rampPts` string. Each OSM way becomes
edges between consecutive nodes; each edge's midpoint probes 1–6 m left/right for sidewalk polygons
(min clear width wins per side; unmatched → NO DATA); at routing time each edge uses its better
side, which the card shows. Junction nodes (degree ≥ 3) get a RAMP flag when a curb ramp is within
8 m, else UNKNOWN — there is no licensed "missing ramp" dataset, so absence is never an NG.

### Route data sources

* **臺北市人行道固定設施物_人行道範圍圖** — sidewalk extent polygons with net clear width
  (`SWW_WTH`), 15,053 MultiPolygons, EPSG:3826.
  [data.taipei](https://data.taipei/dataset/detail?id=715d3a83-8445-4496-b6bf-b0900538b7e7),
  政府資料開放授權條款第 1 版.
* **國土署全國人行道資料 202606 版** — 22 個縣市的 WGS84 GeoJSON，只供缺漏比例報告使用，不參與臺北路線判定。
  臺北的淨寬跟市府資料有 5,069 筆說法不同（全國檔寫淨寬＝總寬，市府扣很多）；2026-09-27 比對過兩輪街景盲測、
  行道樹分布和 Jason 的實地判定（有實地判定的 4 段全部是市府對），判定照市府。
  [data.gov.tw/dataset/58791](https://data.gov.tw/dataset/58791).
* **臺北市行道樹及公園樹木分布圖**（行道樹 CSV）— 90,804 street trees with TWD97 coordinates;
  5,076 sidewalk polygons have at least one. [data.gov.tw/dataset/128274](https://data.gov.tw/dataset/128274),
  政府資料開放授權條款第 1 版.
* **臺北市人行道固定設施物_樹穴** — 56,720 MultiPolygons: 50,904 tree pits and 5,816 flower beds.
  The tree-pit outline replaces the nearby tree point fallback when they match within 1 m.
  [data.taipei](https://data.taipei/dataset/detail?id=693705fa-4604-4207-bd50-8a9ce9fcfbc6), 公開.
* **臺北市人行道固定設施物_人行道箱類設施（面圖）** — 7,426 MultiPolygons, including utility,
  signal and lighting boxes. [data.taipei](https://data.taipei/dataset/detail?id=23d75428-b97d-42bf-8aa3-04795e1f56c4), 公開.
* **臺北市人行道固定設施物_人行道其他設施（面圖）** — 10,591 MultiPolygons. Named physical
  objects such as seats, bollards, shelters, stairs, signs, bins, kiosks, fences and permanent
  structures are included. Records named 「其他」、「通風口」、「方形瓦斯閥」、「監測系統」 and
  「無障礙坡道」 are excluded because the name alone does not establish an above-ground obstruction.
  [data.taipei](https://data.taipei/dataset/detail?id=cb7c3b97-30f8-4dd7-b038-ca8f072fe74a), 公開.
* **臺北市人行道固定設施物_無障礙斜坡道** — 34,684 curb ramp points.
  [data.taipei](https://data.taipei/dataset/detail?id=8ab0c662-b560-4310-a825-001ae7fdc524),
  政府資料開放授權條款第 1 版.
* **台灣電力公司電桿坐標及桿號** — nationwide CSV (316 MB), filtered to 28,745 Taipei poles.
  [data.gov.tw/dataset/33305](https://data.gov.tw/dataset/33305), 政府資料開放授權條款第 1 版.
* **臺北市路燈位置分布圖** — 146,372 street lights.
  [data.gov.tw/dataset/128270](https://data.gov.tw/dataset/128270), 政府資料開放授權條款第 1 版.
* **大臺北地區消防栓分布點位圖** — 21,940 Taipei hydrants.
  [data.taipei](https://data.taipei/dataset/detail?id=c106a00b-5a21-4393-b213-475a0ece9f2b),
  政府資料開放授權條款第 1 版.
* **臺北市公車站牌位置圖** — 3,401 bus-stop signs; the SHP is parsed with a minimal built-in
  reader (no dependency). [data.gov.tw/dataset/121156](https://data.gov.tw/dataset/121156),
  政府資料開放授權條款第 1 版.
* **OpenStreetMap** walkable ways (`footway|path|pedestrian|residential|living_street|
  unclassified|tertiary|secondary|primary` + `_link`, plus `steps` flagged unroutable;
  motorway/trunk excluded), 48,439 ways → 261,192 edges. © OpenStreetMap contributors, **ODbL**.
  The route card's map renders OSM tiles (tile.openstreetmap.org) via Leaflet.

Deliberately **not** used: 新工處's tppano.gov.taipei route network — it has no open license, and
verification on 明德路 found it marks sections as narrow as 0.45 m clear as passable, so its
"90 cm passable" line cannot be trusted as a judgment source. Project Sidewalk Taipei — zero labels
on 明德路 as of 2026-09-21; crowdsourcing fills gaps later, it is not a base layer.

### Route known limitations

* Net clear width is one value per surveyed section — the narrowest point inside a section is
  averaged into it.
* No arcade (騎樓) geometry or sidewalk surface heights. Official tree pits, utility boxes and named
  fixed-facility footprints improve the 2D plan view, but the open ramp dataset downloaded here has
  only point coordinates; width and slope are absent. The WheelRoute API advertises those fields,
  but its current ramp records have no positive widths or slopes, and its sidewalk slopes are all
  `-1`. The nationwide 20 m DTM is too coarse to infer sidewalk cross-slope, curb height or a small
  level change. Ramp search still uses distance to the route line and does not distinguish which
  side of the road the ramp is on.
* The footprint layer contains registered fixed objects only. Temporary motorcycles, vendors,
  construction works, and other day-to-day blockages are not in this static clearance verdict.
  Taipei publishes [today's road-work notices](https://data.gov.tw/dataset/145614) with an
  `IsBlock` field, but they are not yet joined to sidewalk geometry and are not a substitute for
  current on-site observation.
* 人行道判定全部來自普查資料加現行演算法，目前還沒有實地修正；實地複查排在系統完成之後，由 Jason 進行。
* 街景功能只提供連結，不下載影像，也不自動判讀畫面。
* 全國缺漏指標只檢查寬度欄位，不是人行道覆蓋率；計算覆蓋率還需要道路路網長度。
* Edge ↔ polygon matching uses edge midpoints with 1–6 m probes: on wide roads a side can be
  missed (one-sided match or NO DATA), and a long edge inherits its midpoint's section.
* The survey's PSTART/PEND text is not an ordered milepost — route distances come from OSM edge
  lengths, never from those fields.
* When OSM has no point for the house number, the destination is one point somewhere on the road:
  for the four addresses above those points were 31–208 m from the door, and the same road query
  (`松仁路, 信義區, 臺北市`) returned points about 630 m apart on different calls. The card flags a
  road-level B; enter `lat,lng` when the exact doorway matters.
* Taipei City only. The whole UI (elevator and route) is zh-TW; verdict keys in the API stay English.

## 捷運：接車站電梯（2026-09-27）

在路線表單勾選「搭捷運（接車站電梯）」後，系統會依序處理：

1. A、B 各地理編碼一次，在 1.5 km 內各取最近的三個車站。任一端沒有車站，或兩端最近的是同一站，就退回原本的步行規劃。
2. 對每個候選站的出口電梯或無障礙出口計算步行路線；出口貼不到路網就略過。起點站選判定較好、距離較短的出口；目的站先選出口說明直接提到 B 門牌或地標的出口，再比較步行判定和距離。
3. 對每組起訖站規劃搭車路線。先減少轉乘，再減少站數；同一實體站不同路線代碼之間可以轉乘。每一趟車會列出方向、要避開的區間車、月台，以及頭端和尾端車廂到月台電梯的距離。
4. 比較候選行程時，依序看兩段步行中較差的判定、推行總距離加上轉乘換算、總站數，最後以站碼穩定排序。總推行距離包含 A 到出口、每趟車上車與下車位置到月台電梯、出口到 B。每轉乘一次當成多推 300 m（`MRT_TRANSFER_PENALTY_M`，Jason 2026-09-27 定），代表大廳換線和多搭兩次電梯；轉乘不再絕對優先，例如振興醫院到永春站旁，不轉乘要搭到廣慈/奉天宮再推 1999.4 m，在台北車站轉板南線推 1254.5 m，就選轉乘。卡片上的推行距離仍是實際距離，不含這 300 m。
5. 回傳前三個行程；第一個是主要建議，另外兩個列為其他選擇。行程判定取兩段步行中較差的一段，再和 B 的電梯判定比較，仍由較差者決定最後判定。
6. 上車位置預設頭端（高運量第 1 節、文湖線 1 號月台門）；也可選尾端（高運量最後一節、文湖線 8 號月台門）。卡片同時列出兩端距離，依所選位置計算總推行距離。尚未整理月台位置的車站以半列車長估算，並標示估計值。

API：`GET /api/route?from=&to=&floor=&chair=…&mrt=1&car=head|tail`。`car` 預設 `head`，只有 `tail` 會選尾端。捷運成功回 `{mode: 'mrt', trip: {access, rides, transfers, egress, candidates, pushM, pushEstimated, attribution}, elevator, final}`；退回步行時回 `{mode: 'walk', mrtNote, route, elevator, final}`。不傳 `mrt=1` 時維持既有 `{route, elevator, final}` 回應。

### 資料來源與授權

* TDX 的車站、路線、設施和路線名稱資料依政府資料開放授權條款第 1 版使用，回應需標示「資料介接『交通部TDX平臺』」。免金鑰額度只回應瀏覽器 User-Agent；程式重抓需先到 TDX 會員中心申請金鑰，設定 `TDX_CLIENT_ID` 和 `TDX_CLIENT_SECRET`，取用方式參考 [TDX 官方範例](https://github.com/tdxmotc/SampleCode)。沒有金鑰時，建置流程沿用 `data/raw/mrt/` 的既有快照。
* 臺北捷運公司 `stationdetail` 是公開網頁 API，未標示開放授權。同內容的開放資料版列於 [data.gov.tw 128408](https://data.gov.tw/dataset/128408) 和 [data.gov.tw 128414](https://data.gov.tw/dataset/128414)。2026-09-27 當天 `data.taipei` 下載端點全站回 HTTP 500，因此本功能使用官網 API 回應。
* 月台位置取自臺北捷運車站資訊圖；點陣圖與向量圖先用 `scripts/measure-mrt-raster.py`、`scripts/measure-mrt-vector.py` 找候選，再逐站檢視圖示與疊圖。原始 PDF 和疊圖只放在 Git 忽略的 `data/raw/mrt/maps/`，倉庫只保留判讀後的座標。詳細方法、全站結果與未映射原因見 [月台覆核報告](reports/mrt-platform-review.md)。

目前 122 個 TDX 站碼中有 36 個整理過月台電梯位置（含原有的石牌 R19、明德 R18、台北101/世貿 R03），其餘 86 個站碼的圖面尚無可靠量測，逐站原因列在覆核報告。`npm run check-mrt-platforms` 會檢查 TDX 相鄰站、月台方向、電梯服務範圍與三站原有數字，並列出月台長度及頭尾到電梯距離。

### 限制

* 其餘 86 個站碼的月台距離是估計值。資訊圖是示意圖，依圖面比例換算會有誤差；站內大廳和轉乘通道不計距離。文湖線 BR13 以八扇門等距推估 1 號至 8 號月台門中心距 48.23 m，已標記 `scaleAssumed`；[臺北捷運說明](https://www.metro.taipei/News_Content.aspx?n=C0EB9D07B84907D9&s=9687F54B1B18691D)只建議從這兩扇門候車，沒有直接給出兩門中心距離。
* 新北捷運環狀線不在範圍內。北投－新北投、七張－小碧潭支線沒有另外調整列車長度。
* 出口直通建築物的判斷只比對出口說明文字，不代表已確認室內通道無障礙或可通行。


## Demo-driver contract

The on-stage demo is driven by a Playwright script on the narration's timestamps (my muscle control
is not reliable enough for live clicking). The page provides nine `data-testid`s from first paint:
`address-input`, `floor-input`, `wheelchair-select` (native `<select>`, option values `Leon`, `KP-40`,
`KP-80`, `eFlexx`, `EVO`), `check-button`, `result-card`, `result-verdict` (the elevator-only card,
shown when 出發點 A is empty), and `from-input`, `route-card`, `route-verdict` (the route card, shown
when A is filled). Only one card is ever visible at a time.

捷運模式另外提供 `mrt-input`、`car-select` 與 `mrt-steps`，不改動上述九個既有測試識別碼。

## Known limitations

* The registry's accessibility flags (無障礙, 設置無障礙設施) are never populated — the tool infers
  everything from the spec string and says so.
* One building's devices may be registered under a neighbouring number, a different numeral form or a
  different name — which is why the tool shows evidence and confidence instead of a bare yes/no.
* No real-estate open data and no 門牌 coordinate layer: candidates are ranked by registry evidence only.
  Listing-site "community" groupings are deliberately not used (they merge different buildings — e.g.
  忠孝東路三段54號 is *not* 至德大樓 at 86/88號: different permit, different floor coverage).
* Cabin sizes are JIS class estimates, not measurements; MR/MRL is stated as an assumption when unknown.
* Taipei City only (district codes); other cities need their city/district codes added.
* Romanisation tables cover the demo roads and all Taipei districts; unknown road names stay in Chinese.
* Open-data advocacy: the national building-management open API defines an elevator dataset but it is
  not published yet and has no spec field — this tool shows what that field would make possible.
