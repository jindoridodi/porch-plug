"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, Navigation, Route, Timer, Zap } from "lucide-react";
import { MapView } from "@/components/MapView";
import { PageHeader, Section, Field, NativeSelect } from "@/components/PageHeader";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { Coordinates, PlannedTrip, PlanningVehicle, TripObjective } from "@/lib/trips/types";
import { PeerTripAlternative } from "@/components/PeerTripAlternative";
import { getBrowserSupabase } from "@/lib/supabase/client";
import { reservationsRequest, type SavedReservation } from "@/lib/client/reservations";
import { useApp } from "@/lib/store";

const batteryLabel = (percent: number) => Number(percent.toFixed(1));

interface Place { id: string; label: string; location: Coordinates; }

async function firstPlace(query: string, signal: AbortSignal) {
  const response = await fetch(`/api/locations?q=${encodeURIComponent(query)}`, { signal });
  const body = await response.json() as { places?: Place[]; error?: string };
  if (!response.ok) throw new Error(body.error ?? "Could not find that location.");
  if (!body.places?.[0]) throw new Error(`No U.S. location found for “${query}”. Try another address or place name.`);
  return body.places[0];
}

export default function Page() {
  const { user } = useApp();
  const [from, setFrom] = useState("San Jose, CA"); const [to, setTo] = useState("Santa Cruz, CA");
  const [vehicles, setVehicles] = useState<PlanningVehicle[]>([]); const [vehicleId, setVehicleId] = useState("");
  const [battery, setBattery] = useState("70"); const [reserve, setReserve] = useState("10"); const [detour, setDetour] = useState("12");
  const [objective, setObjective] = useState<TripObjective>("fastest"); const [trip, setTrip] = useState<PlannedTrip | null>(null);
  const [mapFailed, setMapFailed] = useState(false);
  const [reservations, setReservations] = useState<SavedReservation[]>([]);
  const [reservationId, setReservationId] = useState("");
  const [reservationError, setReservationError] = useState("");
  const [places, setPlaces] = useState<{ origin: Place; destination: Place } | null>(null); const [error, setError] = useState<string | null>(null); const [loading, setLoading] = useState(false);
  useEffect(() => { fetch("/api/vehicles/catalog").then(async (response) => response.json() as Promise<{ vehicles?: PlanningVehicle[] }>).then((body) => { const catalog = body.vehicles ?? []; setVehicles(catalog); setVehicleId(catalog[0]?.id ?? ""); }).catch(() => setError("Vehicle catalog is unavailable.")); }, []);
  const activeRequest = useRef<AbortController | null>(null);
  useEffect(() => () => activeRequest.current?.abort(), []);
  useEffect(() => {
    let cancelled = false;
    activeRequest.current?.abort(); setTrip(null); setPlaces(null); setLoading(false); setError(null);
    setReservationId(""); setReservations([]); setReservationError("");
    if (user) void reservationsRequest("GET").then(({ reservations: items }) => { if (!cancelled) setReservations(items.filter((item) => item.driver_id === user.id && item.status === "confirmed" && Date.parse(item.ends_at) > Date.now())); }).catch(() => { if (!cancelled) setReservationError("Could not load confirmed reservations."); });
    return () => { cancelled = true; };
  }, [user?.id]);
  const selectedVehicle = vehicles.find((vehicle) => vehicle.id === vehicleId);
  const markers = useMemo(() => [...(places ? [{ id: "origin", ...places.origin.location, label: "Start" }, { id: "destination", ...places.destination.location, label: "End" }] : []), ...(trip?.stops.map((stop, index) => ({ id: stop.chargerId, ...stop.location, label: `${index + 1}` })) ?? [])], [places, trip]);
  function invalidateTrip() { activeRequest.current?.abort(); setTrip(null); setPlaces(null); setError(null); setLoading(false); }
  async function plan() {
    invalidateTrip();
    const controller = new AbortController();
    activeRequest.current = controller;
    const { signal } = controller;
    setLoading(true);
    try {
      const [origin, destination] = await Promise.all([firstPlace(from, signal), firstPlace(to, signal)]);
      if (signal.aborted) return;
      setPlaces({ origin, destination });
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (reservationId) {
        const { data: { session } } = await getBrowserSupabase().auth.getSession();
        if (!session || session.user.id !== user?.id) throw new Error("Sign in again to use your reservation.");
        headers["authorization"] = `Bearer ${session.access_token}`;
      }
      const response = await fetch("/api/trips", { method: "POST", signal, headers, body: JSON.stringify({ origin: origin.location, destination: destination.location, vehicle: { catalogVehicleId: vehicleId }, startSocPercent: Number(battery), reserveSocPercent: Number(reserve), objective, maxDetourMiles: Number(detour), ...(reservationId ? { reservationId } : {}) }) });
      const body = await response.json() as PlannedTrip & { error?: string };
      if (signal.aborted) return;
      if (!response.ok) {
        if (body.outcome === "invalid_location") throw new Error(`Invalid or unreachable location. ${body.error ?? ""} Try a different starting point or destination.`);
        if (body.outcome === "provider_unavailable") throw new Error(body.error ?? "Planning provider unavailable. Try again later.");
        throw new Error(body.error ?? "Trip planning is unavailable. Try again later.");
      }
      setTrip(body);
    } catch (reason) {
      if (!signal.aborted) setError(reason instanceof Error ? reason.message : "Trip planning failed.");
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }
  return <div><PageHeader title="EV Trip Planner" subtitle="Plan a feasible U.S. drive with road routing and public charging data." /><Section className="grid gap-6 lg:grid-cols-[360px_1fr]"><div onChange={invalidateTrip} className="h-fit space-y-4 rounded-2xl border bg-card p-5"><Field label="Starting point" hint="Enter a U.S. address or place name."><Input value={from} onChange={(event) => setFrom(event.target.value)} /></Field><Field label="Destination"><Input value={to} onChange={(event) => setTo(event.target.value)} /></Field><Field label="Planning vehicle" hint={selectedVehicle ? `${selectedVehicle.precision === "curated" ? "Curated" : "Custom"} profile · ${selectedVehicle.connector}` : undefined}><NativeSelect value={vehicleId} onChange={(event) => setVehicleId(event.target.value)}>{vehicles.map((vehicle) => <option key={vehicle.id} value={vehicle.id}>{vehicle.name}</option>)}</NativeSelect></Field><div className="grid grid-cols-2 gap-3"><Field label="Current charge"><Input type="number" min="5" max="100" value={battery} onChange={(event) => setBattery(event.target.value)} /><span className="text-xs text-muted-foreground">percent</span></Field><Field label="Battery reserve"><Input type="number" min="5" max="40" value={reserve} onChange={(event) => setReserve(event.target.value)} /><span className="text-xs text-muted-foreground">percent</span></Field></div><Field label="Route objective"><NativeSelect value={objective} onChange={(event) => setObjective(event.target.value as TripObjective)}><option value="fastest">Favor shorter time</option><option value="lowest_cost">Favor lower cost</option></NativeSelect></Field><Field label="Confirmed peer reservation" hint="Optional required stop; the detour limit does not apply to it. Arrival time is not checked against the reservation."><NativeSelect value={reservationId} onChange={(event) => setReservationId(event.target.value)}><option value="">None</option>{reservations.map((reservation) => <option key={reservation.id} value={reservation.id}>{reservation.charger_name} · {new Date(reservation.starts_at).toLocaleString()}</option>)}</NativeSelect>{reservationError && <span className="text-xs text-destructive">{reservationError}</span>}{!user && <span className="text-xs text-muted-foreground"><Link className="text-primary underline" href="/auth">Sign in</Link> to include a reservation.</span>}</Field><Field label="Maximum charger detour"><Input type="number" min="1" max="50" value={detour} onChange={(event) => setDetour(event.target.value)} /><span className="text-xs text-muted-foreground">miles from the routed corridor</span></Field><Button className="w-full" onClick={plan} disabled={loading || !vehicleId}>{loading ? "Planning trip…" : <><Navigation className="h-4 w-4" />Plan route</>}</Button><p className="text-xs text-muted-foreground">Static estimates only: no live traffic, weather, price, or station-availability guarantee.</p></div><div className="space-y-4">{error && <div role="alert" className="flex gap-2 rounded-xl border border-destructive/30 bg-destructive/5 p-4 text-sm"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" /><span>{error}</span></div>}<div className="h-72 overflow-hidden rounded-2xl border bg-card sm:h-96"><MapView onError={() => setMapFailed(true)} markers={markers} route={trip?.route.map((point) => [point.lat, point.lng])} center={places ? [places.origin.location.lat, places.origin.location.lng] : undefined} /></div>{mapFailed && <p role="status" className="text-sm text-muted-foreground">Map unavailable. Use the trip legs and charging plan below.</p>}{!trip && !error && <div className="rounded-2xl border border-dashed p-10 text-center text-muted-foreground">Enter a trip and choose Plan route to evaluate compatible charging stops.</div>}{trip?.outcome === "search_bounds_reached" && <div className="rounded-2xl border bg-card p-6"><h2 className="text-xl font-bold">Search limit reached</h2><p className="mt-2 text-muted-foreground">ChargeBuddy could not evaluate every candidate route within its planning limit. Try a smaller detour or a shorter route.</p></div>}{trip?.outcome === "no_feasible_plan" && <div className="rounded-2xl border bg-card p-6"><h2 className="text-xl font-bold">No feasible plan found</h2><p className="mt-2 text-muted-foreground">No evaluated compatible charger sequence meets your battery reserve within the selected detour limit. Try a lower reserve, wider detour, or another vehicle.</p></div>}{trip?.outcome === "feasible" && <><div className="rounded-2xl border bg-card p-5"><div className="flex flex-wrap justify-between gap-4"><div><p className="text-sm text-muted-foreground">Feasible route estimate</p><p className="mt-1 text-2xl font-bold">{trip.stops.length ? `${trip.stops.length} charging stop${trip.stops.length === 1 ? "" : "s"}` : "No charge needed"}</p></div><div className="flex gap-4 text-sm"><span><Route className="mr-1 inline h-4 w-4" />{trip.distanceMiles} mi</span><span><Timer className="mr-1 inline h-4 w-4" />{(trip.driveMinutes ?? 0) + (trip.chargeMinutes ?? 0)} min</span><span><Zap className="mr-1 inline h-4 w-4" />{trip.estimatedCost == null ? "Cost unknown" : `$${trip.estimatedCost.toFixed(2)} en route`}</span></div></div></div><div className="space-y-3"><h2 className="text-lg font-semibold">Trip legs</h2>{trip.legs?.map((leg, index) => <div key={index} className="rounded-xl border bg-card p-4"><p className="font-semibold">{index === 0 ? "Start" : trip.stops[index - 1]?.chargerName} → {trip.stops[index]?.chargerName ?? "Destination"}</p><p className="text-sm text-muted-foreground">Battery: {batteryLabel(leg.departureSocPercent)}% → {batteryLabel(leg.arrivalSocPercent)}% · {leg.distanceMiles} mi · ~{leg.driveMinutes} min driving</p>{trip.stops[index] && <p className="text-sm">Charge {trip.stops[index].energyAddedKwh} kWh · ~{trip.stops[index].chargeMinutes} min · {trip.stops[index].estimatedChargeCost == null ? "Price unknown" : `$${trip.stops[index].estimatedChargeCost.toFixed(2)}`}</p>}</div>)}</div><div className="space-y-3"><h2 className="text-lg font-semibold">Charging plan</h2>{trip.stops.map((stop, index) => <div key={stop.chargerId} className="rounded-xl border bg-card p-4"><div className="flex flex-wrap justify-between gap-3"><div><p className="font-semibold">{index + 1}. {stop.chargerName}</p>{stop.source === "peer" && <Link className="text-sm text-primary underline" href="/dashboard">View reservation and address →</Link>}<p className="text-sm text-muted-foreground">{stop.source === "peer" ? "Confirmed peer reservation" : "Public station"} · arrive {batteryLabel(stop.arrivalSocPercent)}% → leave {batteryLabel(stop.departureSocPercent)}%</p></div><div className="text-right text-sm"><p className="font-semibold">Add {stop.energyAddedKwh} kWh · ~{stop.chargeMinutes} min</p><p className="text-muted-foreground">{stop.estimatedChargeCost == null ? "Price unknown" : `$${stop.estimatedChargeCost.toFixed(2)} charging`}</p></div></div></div>)}{!trip.stops.length && <p className="rounded-xl border border-dashed p-4 text-sm text-muted-foreground">Your starting charge reaches the destination while retaining the selected reserve.</p>}</div></>}{trip?.peerAlternative && <PeerTripAlternative alternative={trip.peerAlternative} />}{trip && <div className="rounded-xl border bg-muted/30 p-4 text-sm"><p className="font-semibold">Planning assumptions</p><ul className="mt-2 list-disc space-y-1 pl-5 text-muted-foreground">{[...trip.assumptions, ...trip.warnings].map((message) => <li key={message}>{message}</li>)}</ul>{trip.dataFreshness && <p className="mt-2 text-xs text-muted-foreground">Newest evaluated station source update: {new Date(trip.dataFreshness).toLocaleDateString()}.</p>}</div>}</div></Section></div>;
}
