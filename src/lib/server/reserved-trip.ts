import "server-only";
import type { NextRequest } from "next/server";
import { requireUser } from "@/lib/supabase/server";
import { searchPlaces } from "@/lib/server/providers/nominatim";
import { createTrip } from "@/lib/server/trips";
import { isCompatible } from "@/lib/trips/planner";
import type { Coordinates, PlanningVehicle, TripObjective, TripStop } from "@/lib/trips/types";

export class ReservedTripError extends Error {
  constructor(message: string, readonly status = 422) { super(message); }
}

export async function createReservedTrip(request: NextRequest, reservationId: string, origin: Coordinates, destination: Coordinates, vehicle: PlanningVehicle, startSocPercent: number, reserveSocPercent: number, objective: TripObjective, maxDetourMiles: number) {
  const { supabase, user } = await requireUser(request);
  if (!user) throw new ReservedTripError("Sign in to plan a trip using your reservation.", 401);
  const { data: reservation, error } = await supabase.from("peer_reservations").select("id,listing_id,driver_id,charger_name,connector,starts_at,ends_at,requested_kwh,price_per_kwh,estimated_total,status").eq("id", reservationId).eq("driver_id", user.id).eq("status", "confirmed").maybeSingle();
  if (error) throw error;
  if (!reservation || Date.parse(reservation.ends_at) <= Date.now()) throw new ReservedTripError("A current confirmed reservation was not found.", 404);
  if (!isCompatible(vehicle, { connectorTypes: [reservation.connector], powerKw: 1, publicAccess: true, availability: "unknown" })) throw new ReservedTripError("The reserved charger's connector is not compatible with the selected vehicle.");
  const { data: locations, error: locationError } = await supabase.rpc("reservation_address", { p_reservation_id: reservationId });
  if (locationError) throw locationError;
  if (!locations?.[0]?.address || !locations[0].area) throw new ReservedTripError("The reservation address is no longer available.", 404);
  const place = (await searchPlaces(`${locations[0].address}, ${locations[0].area}`))[0];
  if (!place) throw new ReservedTripError("The reserved address could not be located. Check it with the host.");

  const before = await createTrip(request, origin, place.location, vehicle, startSocPercent, reserveSocPercent, objective, maxDetourMiles);
  if (before.outcome !== "feasible" || !before.legs.length) throw new ReservedTripError("Could not find a verified route to the reserved charger with the selected battery reserve.");
  const arrival = before.legs[before.legs.length - 1]!.arrivalSocPercent;
  const added = Math.min(Number(reservation.requested_kwh), vehicle.usableBatteryKwh * (100 - arrival) / 100);
  if (!(added > 0)) throw new ReservedTripError("The vehicle has no battery capacity available at the reserved charger.");
  const departure = Math.min(100, arrival + added / vehicle.usableBatteryKwh * 100);
  const after = await createTrip(request, place.location, destination, vehicle, departure, reserveSocPercent, objective, maxDetourMiles);
  if (after.outcome !== "feasible" || !after.legs.length) throw new ReservedTripError("Could not find a verified route from the reserved charger to the destination with the selected battery reserve.");
  const left = before.route.at(-1)!, right = after.route[0]!;
  if (Math.round(left.lat * 1e6) !== Math.round(right.lat * 1e6) || Math.round(left.lng * 1e6) !== Math.round(right.lng * 1e6)) throw new ReservedTripError("The routes to and from the reserved address could not be connected. Check the address with the host.");
  const duration = Math.round((Date.parse(reservation.ends_at) - Date.parse(reservation.starts_at)) / 60_000);
  const peerStop: TripStop = { chargerId: reservation.listing_id, chargerName: reservation.charger_name, location: place.location, arrivalSocPercent: arrival, departureSocPercent: departure, energyAddedKwh: Math.round(added * 10) / 10, chargeMinutes: duration, pricePerKwh: Number(reservation.price_per_kwh), estimatedChargeCost: Number(reservation.estimated_total), source: "peer" };
  const beforeCost = before.estimatedCost, afterCost = after.estimatedCost;
  const cost = beforeCost == null || afterCost == null ? null : Math.round((beforeCost + Number(reservation.estimated_total) + afterCost) * 100) / 100;
  return { outcome: "feasible" as const, objective, route: [...before.route, ...after.route.slice(1)], legs: [...before.legs, ...after.legs], stops: [...before.stops, peerStop, ...after.stops], distanceMiles: Math.round(((before.distanceMiles ?? 0) + (after.distanceMiles ?? 0)) * 10) / 10, driveMinutes: (before.driveMinutes ?? 0) + (after.driveMinutes ?? 0), chargeMinutes: (before.chargeMinutes ?? 0) + duration + (after.chargeMinutes ?? 0), estimatedCost: cost, peerAlternative: null, warnings: [...new Set([...before.warnings, ...after.warnings, `Reserved address search matched: ${place.label}. Confirm the match and charger access with the host.`, "The selected reservation is a required stop and is not limited by the maximum charger detour.", "Reservation timing is not checked against your departure or arrival time. The estimate includes the full reserved slot duration and the reservation's quoted cost.", ...(added + 1e-9 < Number(reservation.requested_kwh) ? ["The reserved energy exceeds available battery capacity; the trip estimate caps energy at full charge without changing the reservation cost."] : [])])], assumptions: [...new Set([...before.assumptions, ...after.assumptions, "The peer stop uses the confirmed driver's street address, geocoded for this request. The host may have changed the address since booking."])], dataFreshness: [before.dataFreshness, after.dataFreshness].filter((value): value is string => Boolean(value)).sort().at(-1) ?? null };
}
