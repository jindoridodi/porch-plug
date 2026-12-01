import "server-only";
import type { NextRequest } from "next/server";
import type { CatalogCharger } from "@/lib/catalog/types";
import { supabaseForRequest } from "@/lib/supabase/server";
import { chargeMinutes, DEFAULT_BUFFER, isCompatible, planChargingStops, searchBoundsResult, SEARCH_LIMITS, type CorridorCandidate } from "@/lib/trips/planner";
import type { Coordinates, PlanningCharger, PlanningVehicle, TripObjective } from "@/lib/trips/types";
import { roadRoute, roadRouteVia, RoutingLocationError, ROUTING_TIMEOUT_MS, type RoadRoute } from "./providers/valhalla";
import { searchLongCorridor, planLongTrip } from "./long-trip";

const milesPerDegreeLatitude = 69;

function milesPerDegreeLongitude(latitude: number) {
  return milesPerDegreeLatitude * Math.cos(latitude * Math.PI / 180);
}

// Valhalla geometry is encoded to six decimal places; missing travel cannot be evaluated.
function samePoint(a: Coordinates, b: Coordinates) {
  return Math.round(a.lat * 1e6) === Math.round(b.lat * 1e6) && Math.round(a.lng * 1e6) === Math.round(b.lng * 1e6);
}
function connects(route: RoadRoute, from: Coordinates, to: Coordinates) {
  const distance = (a: Coordinates, b: Coordinates) => Math.hypot((a.lat - b.lat) * milesPerDegreeLatitude, (a.lng - b.lng) * milesPerDegreeLongitude((a.lat + b.lat) / 2));
  return distance(route.coordinates[0]!, from) <= 0.1 && distance(route.coordinates.at(-1)!, to) <= 0.1;
}

function closestRoutePoint(point: Coordinates, route: Coordinates[]) {
  let closest = Infinity;
  let location = route[0]!;
  for (let i = 1; i < route.length; i++) {
    const a = route[i - 1]!; const b = route[i]!;
    const longitudeScale = milesPerDegreeLongitude((point.lat + a.lat + b.lat) / 3);
    const px = point.lng * longitudeScale; const py = point.lat * milesPerDegreeLatitude;
    const ax = a.lng * longitudeScale; const ay = a.lat * milesPerDegreeLatitude;
    const bx = b.lng * longitudeScale; const by = b.lat * milesPerDegreeLatitude;
    const dx = bx - ax; const dy = by - ay; const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
    const distance = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    if (distance < closest) { closest = distance; location = { lat: a.lat + t * (b.lat - a.lat), lng: a.lng + t * (b.lng - a.lng) }; }
  }
  return { distance: closest, location };
}

function mileAlong(point: Coordinates, route: Coordinates[], totalMiles: number) {
  const segments = route.slice(1).map((b, index) => {
    const a = route[index]!;
    return Math.hypot((b.lng - a.lng) * milesPerDegreeLongitude((a.lat + b.lat) / 2), (b.lat - a.lat) * milesPerDegreeLatitude);
  });
  const routeShapeMiles = segments.reduce((sum, distance) => sum + distance, 0);
  if (!routeShapeMiles) return 0;
  let best = { distance: Infinity, miles: 0 };
  let milesBefore = 0;
  for (let i = 1; i < route.length; i++) {
    const a = route[i - 1]!; const b = route[i]!;
    const longitudeScale = milesPerDegreeLongitude((point.lat + a.lat + b.lat) / 3);
    const px = point.lng * longitudeScale; const py = point.lat * milesPerDegreeLatitude;
    const ax = a.lng * longitudeScale; const ay = a.lat * milesPerDegreeLatitude;
    const bx = b.lng * longitudeScale; const by = b.lat * milesPerDegreeLatitude;
    const dx = bx - ax; const dy = by - ay; const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy || 1)));
    const distance = Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
    if (distance < best.distance) best = { distance, miles: milesBefore + t * segments[i - 1]! };
    milesBefore += segments[i - 1]!;
  }
  return best.miles / routeShapeMiles * totalMiles;
}

async function corridorCandidates(request: NextRequest, route: Coordinates[], routeMiles: number, maxDetourMiles: number, vehicle: PlanningVehicle): Promise<{ candidates: CorridorCandidate[]; truncated: boolean }> {
  const supabase = supabaseForRequest(request);
  const chargers: CatalogCharger[] = [];
  for (let offset = 0; ; ) {
    if (offset >= SEARCH_LIMITS.maxScannedCandidates) return { candidates: [], truncated: true };
    const { data, error } = await supabase.rpc("corridor_chargers", { route_points: route, max_detour_miles: maxDetourMiles }).order("id").range(offset, offset + 99);
    if (error) throw error;
    if (!data?.length) break;
    chargers.push(...(data as CatalogCharger[]).filter((charger) => isCompatible(vehicle, { connectorTypes: charger.connector_types, powerKw: charger.power_kw, publicAccess: charger.public_access, availability: charger.availability_status })));
    if (chargers.length > SEARCH_LIMITS.maxCandidates) return { candidates: [], truncated: true };
    offset += data.length;
  }
  const ids = chargers.map((charger) => charger.id);
  const prices = new Map<string, number | null>();
  for (let offset = 0; offset < ids.length; offset += 50) {
    const { data, error } = await supabase.from("catalog_charger_prices").select("id, community_price_per_kwh, host_price_per_kwh").in("id", ids.slice(offset, offset + 50));
    if (error) throw error;
    for (const row of data ?? []) { const charger = chargers.find((item) => item.id === row.id); const value = charger?.source === "peer" ? row.host_price_per_kwh : row.community_price_per_kwh; prices.set(row.id, value == null ? null : Number(value)); }
  }
  const candidates = chargers.map((charger) => {
    const location = { lat: charger.latitude, lng: charger.longitude };
    const detourMiles = closestRoutePoint(location, route).distance;
    const price = prices.get(charger.id) ?? null;
    return { id: charger.id, name: charger.name, location, connectorTypes: charger.connector_types, powerKw: charger.power_kw == null ? null : Number(charger.power_kw), pricePerKwh: price, source: charger.source, sourceUpdatedAt: charger.source_updated_at, availability: charger.availability_status, publicAccess: charger.public_access, detourMiles, mileAlong: mileAlong(location, route, routeMiles) };
  }).filter((charger) => charger.detourMiles <= maxDetourMiles);
  return { candidates, truncated: false };
}

export async function createTrip(request: NextRequest, origin: Coordinates, destination: Coordinates, vehicle: PlanningVehicle, startSocPercent: number, reserveSocPercent: number, objective: TripObjective, maxDetourMiles: number) {
  const road = await roadRoute(origin, destination);
  const baselineConnected = connects(road, origin, destination);
  const directEnergy = road.miles * vehicle.consumptionWhPerMile / 1000 * 1.12;
  const directPossible = vehicle.usableBatteryKwh * startSocPercent / 100 - directEnergy >= vehicle.usableBatteryKwh * reserveSocPercent / 100;
  const longSearch = !directPossible && (road.miles > 250 || road.coordinates.length > 100);
  const search = !baselineConnected || directPossible ? { candidates: [], truncated: false } : longSearch ? await searchLongCorridor(request, road.coordinates, road.miles, maxDetourMiles, vehicle) : await corridorCandidates(request, road.coordinates, road.miles, maxDetourMiles, vehicle);
  // Peer coordinates are rounded for privacy. Use them only for a separate,
  // explicitly provisional comparison, never for a road-validated trip.
  const allCandidates = search.candidates;
  const candidates = allCandidates.filter((candidate) => candidate.source === "nrel");
  const truncated = search.truncated;
  const projectedPlan = (items: CorridorCandidate[]) => longSearch ? planLongTrip({ vehicle, startSocPercent, reserveSocPercent, objective, roadMiles: road.miles, candidates: items, truncated }) : planChargingStops({ vehicle, startSocPercent, reserveSocPercent, objective, routeMiles: road.miles, candidates: items });
  const projectedPublic = allCandidates.some((candidate) => candidate.source === "peer") ? projectedPlan([...candidates]) : null;
  const projectedPeer = allCandidates.some((candidate) => candidate.source === "peer") ? projectedPlan([...allCandidates]) : null;
  const score = (plan: NonNullable<typeof projectedPeer>) => objective === "lowest_cost" ? plan.estimatedCost : plan.totalChargeMinutes + plan.stops.reduce((total, stop) => total + 2 * (allCandidates.find((candidate) => candidate.id === stop.chargerId)?.detourMiles ?? 0) / 55 * 60, 0);
  const peerScore = projectedPeer?.outcome === "feasible" ? score(projectedPeer) : null;
  const publicScore = projectedPublic?.outcome === "feasible" ? score(projectedPublic) : null;
  const peerStopsBookable = projectedPeer?.stops.every((stop) => stop.source !== "peer" || (stop.energyAddedKwh > 0 && stop.energyAddedKwh <= 500 && stop.chargeMinutes <= 24 * 60 && stop.energyAddedKwh <= (allCandidates.find((candidate) => candidate.id === stop.chargerId)?.powerKw ?? 0) * 24));
  const peerAlternative = projectedPeer?.outcome === "feasible" && projectedPeer.stops.some((stop) => stop.source === "peer") && peerStopsBookable && peerScore != null && (publicScore == null || peerScore < publicScore - 1e-9) ? { stops: projectedPeer.stops, estimatedCost: projectedPeer.estimatedCost, chargeMinutes: Math.round(projectedPeer.totalChargeMinutes) } : null;
  let result = !baselineConnected ? searchBoundsResult() : directPossible ? { outcome: "feasible" as const, stops: [], totalChargeMinutes: 0, estimatedCost: 0, arrivalSocPercent: (vehicle.usableBatteryKwh * startSocPercent / 100 - directEnergy) / vehicle.usableBatteryKwh * 100, warnings: [] } : longSearch ? planLongTrip({ vehicle, startSocPercent, reserveSocPercent, objective, roadMiles: road.miles, candidates, truncated }) : truncated ? searchBoundsResult() : planChargingStops({ vehicle, startSocPercent, reserveSocPercent, objective, routeMiles: road.miles, candidates });
  // Projected search can discard routes that road routing would make viable.
  if (!result && candidates.length) result = searchBoundsResult();
  const freshness = candidates.map((candidate) => candidate.sourceUpdatedAt).filter((value): value is string => Boolean(value)).sort().at(-1) ?? null;
  let route = road.coordinates;
  let distanceMiles = road.miles;
  let driveMinutes = road.minutes;
  let legs: { departureSocPercent: number; arrivalSocPercent: number; distanceMiles: number; driveMinutes: number }[] = [];
  let remainingCandidates = candidates;
  const bypassKey = (from: Coordinates, to: Coordinates) => `${from.lat},${from.lng}:${to.lat},${to.lng}`;
  const bypassCache = new Map<string, RoadRoute | null>([[bypassKey(origin, destination), road]]);
  for (let attempt = 0; result?.outcome === "feasible" && attempt < 5; attempt++) {
    const stops = result.stops.map((stop) => ({ ...stop }));
    const failedAccess = new Set<string>();
    let ambiguousFailure = false;
    // Bound provider work even when a long corridor contains many stations.
    if (stops.length > 20) result = searchBoundsResult();
    else {
      const points = [origin, ...stops.map((stop) => stop.location), destination];
      try {
        const routes = stops.length ? await roadRouteVia(points) : [road];
        if (stops.length && (routes.some((leg, i) => !connects(leg, points[i]!, points[i + 1]!)) || routes.slice(1).some((leg, i) => !samePoint(routes[i]!.coordinates.at(-1)!, leg.coordinates[0]!)))) { result = searchBoundsResult(); ambiguousFailure = true; }
        // Compare the actual approach and departure with the route that skips
        // this stop. Routing to a single nearest highway point in both
        // directions invents long turnarounds on divided roads.
        for (let offset = 0; result.outcome === "feasible" && offset < stops.length; offset += 4) {
          const checks = await Promise.all(stops.slice(offset, offset + 4).map(async (stop, index) => {
            const i = offset + index;
            const from = points[i]!, to = points[i + 2]!;
            const key = bypassKey(from, to);
            let bypass = bypassCache.get(key);
            if (bypass === undefined) {
              try { bypass = await roadRoute(from, to); }
              catch (error) { if (error instanceof RoutingLocationError) bypass = null; else throw error; }
              bypassCache.set(key, bypass);
            }
            if (!bypass || !connects(bypass, from, to)) return stop.chargerId;
            const extra = Math.max(0, routes[i]!.miles + routes[i + 1]!.miles - bypass.miles);
            return extra > 2 * maxDetourMiles + 1e-9 ? stop.chargerId : null;
          }));
          for (const id of checks) if (id) failedAccess.add(id);
        }
        if (failedAccess.size) result = searchBoundsResult();
        let energy = vehicle.usableBatteryKwh * startSocPercent / 100;
        let cost: number | null = 0;
        let charging = 0;
        for (let i = 0; result.outcome === "feasible" && i < routes.length; i++) {
          const leg = routes[i]!;
          const departureSocPercent = energy / vehicle.usableBatteryKwh * 100;
          energy -= leg.miles * vehicle.consumptionWhPerMile / 1000 * DEFAULT_BUFFER;
          const arrivalSocPercent = energy / vehicle.usableBatteryKwh * 100;
          if (arrivalSocPercent < reserveSocPercent - 1e-9 && !(i === 0 && stops.length && leg.miles === 0)) { result = searchBoundsResult(); if (stops[i]) failedAccess.add(stops[i]!.chargerId); else ambiguousFailure = true; break; }
          legs.push({ departureSocPercent, arrivalSocPercent, distanceMiles: Math.round(leg.miles * 10) / 10, driveMinutes: Math.round(leg.minutes) });
          const stop = stops[i];
          if (stop) {
            const required = vehicle.usableBatteryKwh * reserveSocPercent / 100 + routes[i + 1]!.miles * vehicle.consumptionWhPerMile / 1000 * DEFAULT_BUFFER;
            const target = Math.max(energy, required, vehicle.usableBatteryKwh * stop.departureSocPercent / 100);
            if (target > vehicle.usableBatteryKwh + 1e-9) { result = searchBoundsResult(); ambiguousFailure = true; break; }
            const departureSoc = Math.min(target / vehicle.usableBatteryKwh * 100, 100);
            const candidate = candidates.find((c) => c.id === stop.chargerId)!;
            const added = target - energy;
            const minutes = chargeMinutes(vehicle, candidate.powerKw!, arrivalSocPercent, departureSoc) + (target > energy + 1e-9 ? vehicle.stopOverheadMinutes : 0);
            const price = stop.pricePerKwh == null ? null : added * stop.pricePerKwh;
            Object.assign(stop, { arrivalSocPercent, departureSocPercent: departureSoc, energyAddedKwh: Math.round(added * 10) / 10, chargeMinutes: Math.round(minutes), estimatedChargeCost: price == null ? null : Math.round(price * 100) / 100 });
            cost = cost == null || price == null ? null : cost + price;
            charging += minutes;
            energy = target;
          }
        }
        if (result.outcome === "feasible") {
          result = { ...result, stops, arrivalSocPercent: energy / vehicle.usableBatteryKwh * 100, totalChargeMinutes: charging, estimatedCost: cost };
          route = routes.flatMap((leg, i) => i ? leg.coordinates.slice(1) : leg.coordinates);
          distanceMiles = routes.reduce((sum, leg) => sum + leg.miles, 0);
          driveMinutes = routes.reduce((sum, leg) => sum + leg.minutes, 0);
        }
      } catch (error) {
        if (error instanceof RoutingLocationError) { result = searchBoundsResult(); ambiguousFailure = true; }
        else throw error;
      }
    }
    if (result.outcome === "feasible") break;
    legs = [];
    if (!longSearch || attempt === 4 || !stops.length) break;
    const rejected = !ambiguousFailure && failedAccess.size ? failedAccess : new Set(stops.map((stop) => stop.chargerId));
    remainingCandidates = remainingCandidates.filter((candidate) => !rejected.has(candidate.id));
    result = planLongTrip({ vehicle, startSocPercent, reserveSocPercent, objective, roadMiles: road.miles, candidates: remainingCandidates, truncated }) ?? searchBoundsResult();
  }
  return { legs, peerAlternative, outcome: result?.outcome ?? "no_feasible_plan", objective, route, distanceMiles: Math.round(distanceMiles * 10) / 10, driveMinutes: Math.round(driveMinutes), chargeMinutes: result?.totalChargeMinutes, estimatedCost: result?.estimatedCost == null ? result?.estimatedCost : Math.round(result.estimatedCost * 100) / 100, stops: result?.stops ?? [], warnings: result ? [...result.warnings, "Charging availability, prices, weather, traffic, and elevation are not live inputs.", "Routing geometry cannot verify driveway access, road direction, or the physical location of a plug; verify station access before departure."] : ["No feasible plan was found within the selected detour limit."], assumptions: [longSearch ? "Long routes search at intervals of about 35 miles, with at most 100 chargers per area and 120 areas." : `At most ${SEARCH_LIMITS.maxScannedCandidates} corridor records and ${SEARCH_LIMITS.maxCandidates} compatible candidates are evaluated; search is limited to ${SEARCH_LIMITS.maxTransitions} transitions and ${SEARCH_LIMITS.maxQueuedStates} queued states.`, "Energy estimates use a curated vehicle baseline plus a 12% planning buffer.", "Costs cover known electricity purchased during this trip, excluding starting charge.", "Selected legs use road routing. Each stop is checked against a road route that bypasses it; the extra round-trip road distance may not exceed twice the selected detour limit. Selection uses approximate corridor estimates, so the chosen plan may not be fastest or cheapest after road routing. The provider routes all stops together; adjoining leg geometry must match, and each requested point must be within 0.1 mile of its snapped road location. Travel between requested points and snapped locations is not included. At most 20 charging stops are validated; long trips try at most five candidate plans when road validation fails.", "A charging stop includes the vehicle-specific connection overhead.", "The road-validated plan uses public NREL stations; peer alternatives use approximate public locations.", longSearch ? "Long-route search favors the furthest reachable charger that can still reach the destination; it charges to 100% at each stop." : `Search evaluates at most ${SEARCH_LIMITS.maxIterations} states; additional departure charge levels use ${SEARCH_LIMITS.energyStepPercent}% increments.`, `Maximum corridor detour: ${maxDetourMiles} miles. Routing requests time out after ${ROUTING_TIMEOUT_MS / 1000} seconds.`], dataFreshness: freshness };
}
