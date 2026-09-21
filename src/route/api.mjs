// /api/route orchestration: geocode both ends, snap to the graph, compute the two routes,
// and combine with the existing building-layer verdict at the destination.
import { CHAIR_PRESETS } from '../chairs.mjs';
import { check } from '../lookup.mjs';
import { RouteGraph } from './graph.mjs';
import { geocode, GeocodeError } from './geocode.mjs';
import { computeRoutes } from './route.mjs';
import { FINAL_RANK } from './judge.mjs';

export class RouteInputError extends Error { constructor(message) { super(message); this.status = 422; } }

let graph = null;
export function getGraph() {
  if (!graph) {
    try {
      graph = RouteGraph.load();
    } catch {
      const e = new Error('data/taipei-route.json is missing — run `npm run fetch-route-data && npm run build-route-graph` first.');
      e.status = 503;
      throw e;
    }
  }
  return graph;
}

const isLatLng = (s) => /^\s*-?\d+(?:\.\d+)?\s*,\s*-?\d+(?:\.\d+)?\s*$/.test(s ?? '');

function snapOr422(g, point, label) {
  const s = g.snap(point.lat, point.lng);
  if (!s) throw new RouteInputError(`${label}: no walkable OSM way within 100 m of (${point.lat}, ${point.lng}) — outside Taipei or too far from the road network.`);
  return s;
}

/** Worse of route verdict and elevator verdict; both are always reported in the reason. */
function finalVerdict(route, elevator) {
  if (!elevator) return { verdict: route.verdict, reason: 'Destination is a coordinate, not a street address — the last-100-m verdict is the route verdict alone.', route: route.verdict, elevator: null };
  if (elevator.error) return { verdict: route.verdict, reason: `Route: ${route.verdict}. Elevator check failed: ${elevator.error}`, route: route.verdict, elevator: null };
  const r = FINAL_RANK[route.verdict], e = FINAL_RANK[elevator.verdictKey];
  const verdict = e >= r ? elevator.verdict : route.verdict;
  return {
    verdict, route: route.verdict, elevator: elevator.verdictKey,
    reason: `Route: ${route.verdict} (${route.summary}) Elevator at destination: ${elevator.verdict}. The worse of the two decides the last 100 m.`,
  };
}

/**
 * { from, to, floor, chair, customChair } →
 * { route: { verdict, summary, worst, segments, alternatives, … }, elevator: <check() result|null>, final: { verdict, reason } }
 */
export async function routeApi(registry, { from, to, floor = '1', chair = 'Leon', customChair = null }) {
  const chairSpec = customChair ?? CHAIR_PRESETS[chair] ?? CHAIR_PRESETS.Leon;
  if (!from?.trim()) throw new RouteInputError('from is required (Taipei address or lat,lng).');
  if (!to?.trim()) throw new RouteInputError('to is required (Taipei address or lat,lng).');
  const g = getGraph();
  const [gFrom, gTo] = await Promise.all([geocode(from), geocode(to)]);
  const sFrom = snapOr422(g, gFrom, 'from');
  const sTo = snapOr422(g, gTo, 'to');
  const route = computeRoutes(g, sFrom, sTo, chairSpec);
  if (!route) throw new RouteInputError('No route without stairs connects these two points.');

  const elevator = isLatLng(to) ? null : await check(registry, { address: to, floor, chair, live: false, customChair });
  return {
    route: {
      ...route,
      from: { input: from, lat: gFrom.lat, lng: gFrom.lng, label: gFrom.label, level: gFrom.level, snapM: +sFrom.distM.toFixed(1) },
      to: { input: to, lat: gTo.lat, lng: gTo.lng, label: gTo.label, level: gTo.level, snapM: +sTo.distM.toFixed(1) },
      chair: { name: customChair ? 'Custom' : chair, width: chairSpec.width },
    },
    elevator,
    final: finalVerdict(route, elevator),
  };
}

export { GeocodeError };
