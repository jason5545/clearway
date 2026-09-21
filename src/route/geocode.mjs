// Geocoding for the route API: "lat,lng" passes through; Taipei addresses go to Nominatim
// (1 req/s, User-Agent, results cached in cache/geocode.json which ships with the repo).
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { parseAddress } from '../address.mjs';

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

async function nominatim(q) {
  await throttle();
  const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&countrycodes=tw&q=' + encodeURIComponent(q);
  let res;
  try {
    res = await fetch(url, { headers: { 'User-Agent': UA } });
  } catch (e) {
    throw new GeocodeError(`Geocoder unreachable: ${e.message}`);
  }
  if (!res.ok) throw new GeocodeError(`Geocoder HTTP ${res.status}.`);
  const arr = await res.json();
  return arr.length ? { lat: +arr[0].lat, lng: +arr[0].lon, label: arr[0].display_name } : null;
}

/**
 * Resolve an endpoint: "lat,lng" or a Taipei address string.
 * Nominatim has almost no Taiwan housenumber coverage, so the chain degrades:
 * full input → "road+section, district, 臺北市" → "road+section, 臺北市" (level = address|road).
 * Returns { lat, lng, label, level }. Throws GeocodeError when nothing is found.
 */
export async function geocode(input) {
  const q = (input ?? '').trim();
  const m = q.match(LATLNG);
  if (m) {
    const lat = +m[1], lng = +m[2];
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) throw new GeocodeError(`"${q}" is not a valid lat,lng.`);
    return { lat, lng, label: q, level: 'coordinate' };
  }
  if (!q) throw new GeocodeError('Empty address.');
  const hit = loadCache()[q];
  if (hit) return { ...hit, cached: true };

  const queries = [{ q, level: 'address' }];
  const a = parseAddress(q); // parseAddress only handles Chinese/English Taipei addresses
  if (a?.parsed?.road) {
    const rs = a.parsed.road + (a.parsed.section != null ? `${a.parsed.section}段` : '');
    if (a.districtName) queries.push({ q: `${rs}, ${a.districtName}, 臺北市`, level: 'road' });
    queries.push({ q: `${rs}, 臺北市`, level: 'road' });
  }
  for (const { q: query, level } of queries) {
    const r = await nominatim(query);
    if (r) {
      const entry = { ...r, level };
      save(q, entry);
      return entry;
    }
  }
  throw new GeocodeError(`No geocode result for "${q}" — try a fuller Taipei address or lat,lng.`);
}
