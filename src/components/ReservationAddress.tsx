"use client";

import { useEffect, useState } from "react";
import { getBrowserSupabase } from "@/lib/supabase/client";

export function ReservationAddress({ reservationId }: { reservationId: string }) {
  const [location, setLocation] = useState<{ address: string; area: string } | null>(null);
  const [error, setError] = useState("");
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLocation(null); setError("");
    void (async () => {
      const { data: { session } } = await getBrowserSupabase().auth.getSession();
      if (!session) throw new Error("Sign in to view the address.");
      const response = await fetch(`/api/reservations/location?reservationId=${encodeURIComponent(reservationId)}`, { headers: { Authorization: `Bearer ${session.access_token}` }, signal: controller.signal, cache: "no-store" });
      const body = await response.json() as { location?: { address: string; area: string }; error?: string };
      if (!response.ok || !body.location) throw new Error(body.error ?? "Could not load the address.");
      if (!controller.signal.aborted) setLocation(body.location);
    })().catch((reason: unknown) => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "Could not load the address."); });
    return () => controller.abort();
  }, [reservationId, retry]);

  if (error) return <p className="text-sm" role="status">{error} <button className="text-primary underline" onClick={() => setRetry(value => value + 1)}>Retry</button></p>;
  if (!location) return <p className="text-sm text-muted-foreground" role="status">Loading address…</p>;
  return <p className="text-sm"><span className="font-semibold">Charger address: </span>{location.address}, {location.area}</p>;
}
