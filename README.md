# Can My Wheelchair Fit? （我的輪椅進得去嗎）

**Question:** "Can my wheelchair get into the elevator at *this address*?"
**Answer:** one verdict with the evidence behind it, from Taiwan's national elevator registry.

Every new place says "we have an elevator". This tool asks the registry which cars are actually
registered at the address, decodes the registered spec string (capacity class, door, floors served)
into a cabin size, and compares it with your wheelchair.

Built solo in 90 minutes at **Claude Taipei Build Day, 2026-09-20**, typed with one finger. The demo narration is my cloned voice.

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
npm install          # cheerio only
npm test             # parsers on the raw fixtures + end-to-end over the seeded cache
npm start            # http://localhost:3000  (binds 0.0.0.0)
```

`cache/` ships in the repo, so the five demo addresses work offline. A new address is a cache miss:
the page shows the registry captcha, you type it, and the app runs the live sequence (one session,
5-minute keep-alive). "Live query" bypasses the cache.

API: `GET /api/check?address=&floor=&chair=Leon|KP-40|KP-80|eFlexx|EVO[&length=&width=&radius=][&live=1]`,
`GET /api/route?from=&to=&floor=&chair=…` (A → B route judgment, see below),
`GET /api/session` → `{alive, passedAt}`, `GET /api/captcha`, `POST /api/captcha/check {code}`, `GET /api/recent`.

## Route: A → B plus the last 100 m (Taipei)

The elevator layer answers "can I get in at B". The route layer answers "can I roll from A to B at
all". Both accept a Taipei address or a `lat,lng`; the route card lists every section with its
evidence, and the **last-100-m verdict** is the worse of the route verdict and the elevator verdict
at B (both are shown).

Section rule (chair width W, sidewalk net clear width C in metres, fixed obstacles counted per
section — Taipower poles, street lights, fire hydrants, bus-stop signs within 1 m of the polygon):

| Verdict | Rule |
|---|---|
| ✅ **OK** | C ≥ W + 0.30 |
| ⚠️ **CAUTION** | W + 0.20 ≤ C < W + 0.30 — edge-to-edge, zero margin, full attention; **any fixed obstacle in the section flips it to NG** |
| ❌ **NG** | C < W + 0.20, or a CAUTION-width section with a fixed obstacle |
| ❓ **NO DATA** | no sidewalk survey polygon matched — unknown is not OK |

Route verdict = the worst section on the route. Two routes are computed: **shortest** (pure
distance) and **fewest-blocked** (distance × weight: OK 1.0, NO DATA 1.5, CAUTION 2.0, NG 5.0,
stairs unroutable) — the card shows both when they differ, so you can see how much a detour buys.
Endpoints snap to the nearest OSM way within 100 m (else 422). Geocoding is Nominatim with a
housenumber → road degradation chain (OSM has almost no Taiwan housenumbers), 1 req/s, cached in
`cache/geocode.json`.

### Route data pipeline

```bash
npm run fetch-route-data    # downloads the 7 raw datasets into data/raw/ (gitignored), prints counts + sha256
npm run build-route-graph   # builds data/taipei-route.json (committed, ~14.5 MB)
```

The build works in EPSG:3826 metres (TWD97 TM2, `proj4`) and emits WGS84 nodes. Each OSM way becomes
edges between consecutive nodes; each edge's midpoint probes 1–6 m left/right for sidewalk polygons
(min clear width wins per side; unmatched → NO DATA); at routing time each edge uses its better
side, which the card shows. Junction nodes (degree ≥ 3) get a RAMP flag when a curb ramp is within
8 m, else UNKNOWN — there is no licensed "missing ramp" dataset, so absence is never an NG.

### Route data sources

* **臺北市人行道固定設施物_人行道範圍圖** — sidewalk extent polygons with net clear width
  (`SWW_WTH`), 15,053 MultiPolygons, EPSG:3826.
  [data.taipei](https://data.taipei/dataset/detail?id=715d3a83-8445-4496-b6bf-b0900538b7e7),
  政府資料開放授權條款第 1 版.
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
  The map in Route mode renders OSM tiles (tile.openstreetmap.org) via Leaflet.

Deliberately **not** used: 新工處's tppano.gov.taipei route network — it has no open license, and
verification on 明德路 found it marks sections as narrow as 0.45 m clear as passable, so its
"90 cm passable" line cannot be trusted as a judgment source. Project Sidewalk Taipei — zero labels
on 明德路 as of 2026-09-21; crowdsourcing fills gaps later, it is not a base layer.

### Route known limitations

* Net clear width is one value per surveyed section — the narrowest point inside a section is
  averaged into it.
* No arcade (騎樓) data anywhere; no transformer-box (變電箱) point data exists in open data; no
  curb heights or slopes — ramps are yes/no points only.
* Edge ↔ polygon matching uses edge midpoints with 1–6 m probes: on wide roads a side can be
  missed (one-sided match or NO DATA), and a long edge inherits its midpoint's section.
* The survey's PSTART/PEND text is not an ordered milepost — route distances come from OSM edge
  lengths, never from those fields.
* Nominatim geocoding for Taiwan is road-level at best for most addresses; enter `lat,lng` when the
  exact doorway matters.
* Taipei City only. The whole UI (elevator and route) is zh-TW; verdict keys in the API stay English.


## Demo-driver contract

The on-stage demo is driven by a Playwright script on the narration's timestamps (my muscle control
is not reliable enough for live clicking). The page provides six `data-testid`s from first paint:
`address-input`, `floor-input`, `wheelchair-select` (native `<select>`, option values `Leon`, `KP-40`,
`KP-80`, `eFlexx`, `EVO`), `check-button`, `result-card`, `result-verdict`.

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
