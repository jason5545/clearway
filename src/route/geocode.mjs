// Geocoding for the route API: "lat,lng" passes through; Taipei addresses go to Nominatim
// (1 req/s, User-Agent, results cached in cache/geocode.json which ships with the repo).
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { CITY, formatStreet, parseAddress } from '../address.mjs';

const FILE = new URL('../../cache/geocode.json', import.meta.url).pathname;
const UA = 'can-my-wheelchair-fit/0.1 (+https://github.com/jianruicheng/can-my-wheelchair-fit)';
const LATLNG = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/;

export class GeocodeError extends Error { constructor(message) { super(message); this.status = 422; } }

let cache = null;
function loadCache() {
  if (cache) return cache;
  cache = existsSync(FILE) ? JSON.parse(readFileSync(FILE, 'utf8')) : {};
  return cache;
}
function save(q, entry) {
  const c = loadCache();
  c[q] = { ...entry, at: new Date().toISOString() };
  mkdirSync(dirname(FILE), { recursive: true });
  writeFileSync(FILE, JSON.stringify(c, null, 1));
}

let lastCall = 0;
async function throttle() {
  const wait = 1000 - (Date.now() - lastCall);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  lastCall = Date.now();
}

/** params: { q } for free text, or { street, city } for Nominatim's structured search. */
async function nominatim(params) {
  await throttle();
  const url = 'https://nominatim.openstreetmap.org/search?' + new URLSearchParams({ format: 'jsonv2', limit: '1', countrycodes: 'tw', addressdetails: '1', ...params });
  let res;
  try {
    res = await fetch(url, { headers: { 'User-Agent': UA } });
  } catch (e) {
    throw new GeocodeError(`連不上地理編碼服務：${e.message}`);
  }
  if (!res.ok) throw new GeocodeError(`地理編碼服務回應 HTTP ${res.status}。`);
  const [r] = await res.json();
  return r ? {
    lat: +r.lat, lng: +r.lon, label: r.display_name,
    osmType: r.osm_type, category: r.category, houseNumber: r.address?.house_number ?? null,
  } : null;
}

/** An OSM highway way (a road, not a bus-stop node): the point is somewhere on the road, not a door. */
export const isRoadResult = (r) => r.category === 'highway' && r.osmType !== 'node';

/** OSM writes "217號", "54" or "5之1號"; compare the leading number only. */
export function sameHouseNumber(houseNumber, number) {
  const m = String(houseNumber ?? '').match(/^\s*(\d+)/);
  return m != null && Number(m[1]) === number;
}

/**
 * The lookup chain for one address, first match wins:
 * 1. the full input as free text;
 * 2. structured search street="217 承德路二段" (lane and alley included, e.g. "10 信義路四段53巷"),
 *    only when the input has a house number — the free-text form misses addresses OSM does have
 *    (承德路二段217號, 2026-09-28). A missing number makes Nominatim answer with the street itself,
 *    so a hit counts only when OSM returns the same house number;
 * 3. "road+section, district, 臺北市" → "road+section, 臺北市".
 * The level comes from the result: an OSM highway way is 'road' even when step 1 returned it
 * (「臺北市北投區振華街」), and then step 2 still gets a try. search(params) → result | null.
 * Returns { lat, lng, label, level } or null.
 */
export async function resolveAddress(q, search) {
  const steps = [{ params: { q }, level: 'address' }];
  const a = parseAddress(q); // parseAddress only handles Chinese/English Taipei addresses
  const p = a?.parsed;
  if (p?.road) {
    if (p.number != null) steps.push({ params: { street: `${p.number} ${formatStreet(p, { withNumber: false })}`, city: CITY.zh }, level: 'address', number: p.number });
    const rs = p.road + (p.section != null ? `${p.section}段` : '');
    if (a.districtName) steps.push({ params: { q: `${rs}, ${a.districtName}, 臺北市` }, level: 'road' });
    steps.push({ params: { q: `${rs}, 臺北市` }, level: 'road' });
  }
  let roadHit = null;
  for (const step of steps) {
    if (roadHit && step.level === 'road') break;
    const r = await search(step.params);
    if (!r) continue;
    if (step.number != null && !sameHouseNumber(r.houseNumber, step.number)) continue;
    const entry = { lat: r.lat, lng: r.lng, label: r.label, level: step.level === 'road' || isRoadResult(r) ? 'road' : 'address' };
    if (entry.level === 'address') return entry;
    roadHit ??= entry;
  }
  return roadHit;
}

/**
 * Resolve an endpoint: "lat,lng" or a Taipei address string (chain: see resolveAddress).
 * Returns { lat, lng, label, level: coordinate|address|road }. Throws GeocodeError when nothing is found.
 */
export async function geocode(input) {
  const q = (input ?? '').trim();
  const m = q.match(LATLNG);
  if (m) {
    const lat = +m[1], lng = +m[2];
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new GeocodeError(`「${q}」不是合法的 lat,lng。`);
    return { lat, lng, label: q, level: 'coordinate' };
  }
  if (!q) throw new GeocodeError('地址是空的。');
  const hit = loadCache()[q];
  if (hit) return { ...hit, cached: true };

  const entry = await resolveAddress(q, nominatim);
  if (!entry) throw new GeocodeError(`「${q}」查不到座標，請輸入更完整的臺北市地址，或直接給 lat,lng。`);
  save(q, entry);
  return entry;
}
