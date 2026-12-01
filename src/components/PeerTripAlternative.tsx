import Link from "next/link";
import type { PlannedTrip } from "@/lib/trips/types";

export function PeerTripAlternative({ alternative }: { alternative: NonNullable<PlannedTrip["peerAlternative"]> }) {
  const peers = alternative.stops.filter((stop) => stop.source === "peer");
  return <section className="space-y-3 rounded-2xl border bg-card p-5" aria-label="Potential peer charging alternative">
    <h2 className="text-lg font-semibold">Potential peer charging alternative</h2>
    <p className="text-sm text-muted-foreground">A preliminary comparison found a possible alternative using a host-listed charger. Locations are approximate, and this alternative has not been road-validated. The bounded search may miss other chargers. Reserve the required slot and replan with your confirmed reservation before relying on it.</p>
    <p className="text-sm">Estimated charging: {alternative.chargeMinutes} min · {alternative.estimatedCost == null ? "Cost unknown" : `$${alternative.estimatedCost.toFixed(2)} en route`}. Reservation timing and availability are not checked.</p>
    {peers.length > 1 && <p className="text-sm text-muted-foreground">This alternative includes multiple host chargers. The planner currently supports one confirmed peer reservation per trip.</p>}
    {peers.map((stop) => <div key={stop.chargerId} className="rounded-xl border p-3 text-sm"><p className="font-semibold">{stop.chargerName}</p><p>Estimated charge: {stop.energyAddedKwh} kWh · ~{stop.chargeMinutes} min · {stop.pricePerKwh == null ? "Price unknown" : `$${stop.pricePerKwh.toFixed(2)}/kWh`}</p><Link className="font-semibold text-primary underline" href={`/chargers/${encodeURIComponent(stop.chargerId)}`}>View listing and reserve →</Link></div>)}
  </section>;
}
