import { z } from "zod";
import { requireUser } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
const privateHeaders = { "Cache-Control": "private, no-store" };

export async function GET(request: Request) {
  const id = z.guid().safeParse(new URL(request.url).searchParams.get("reservationId"));
  if (!id.success) return Response.json({ error: "Invalid reservation." }, { status: 400, headers: privateHeaders });
  try {
    const { supabase, user } = await requireUser(request);
    if (!user) return Response.json({ error: "Sign in to view the address." }, { status: 401, headers: privateHeaders });
    const { data, error } = await supabase.rpc("reservation_address", { p_reservation_id: id.data });
    if (error) return Response.json({ error: "Could not load the address. Try again." }, { status: 503, headers: privateHeaders });
    if (!data?.length) return Response.json({ error: "Address is unavailable for this reservation." }, { status: 404, headers: privateHeaders });
    return Response.json({ location: { address: data[0].address, area: data[0].area } }, { headers: privateHeaders });
  } catch {
    return Response.json({ error: "Could not load the address. Try again." }, { status: 503, headers: privateHeaders });
  }
}
