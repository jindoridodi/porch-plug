import test from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { POST } from "../src/app/api/trips/route";

const id = "00000000-0000-0000-0000-000000000301";
const origin = { lat: 37, lng: -122 }, destination = { lat: 38, lng: -122 };
const body = { origin, destination, vehicle: { catalogVehicleId: "tesla-model-3-2023-long-range" }, startSocPercent: 70, reserveSocPercent: 10, objective: "fastest", maxDetourMiles: 12, reservationId: id };
const request = (payload = body, token = "test-token") => new NextRequest("https://app.test/api/trips", { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(payload) });

function shapeFor(points: { lat: number; lon: number }[]) {
  let lat = 0, lon = 0, shape = "";
  for (const point of points) {
    const nextLat = Math.round(point.lat * 1e6), nextLon = Math.round(point.lon * 1e6);
    for (let delta of [nextLat - lat, nextLon - lon]) { delta = delta < 0 ? ~(delta << 1) : delta << 1; while (delta >= 32) { shape += String.fromCharCode((32 | (delta & 31)) + 63); delta >>>= 5; } shape += String.fromCharCode(delta + 63); }
    lat = nextLat; lon = nextLon;
  }
  return shape;
}

function configure(t: test.TestContext, mode: "valid" | "not-owned" | "expired" | "incompatible" | "address-withheld" = "valid") {
  const config = { NEXT_PUBLIC_SUPABASE_URL: "https://reservation-test.invalid", NEXT_PUBLIC_SUPABASE_ANON_KEY: "test-key", NOMINATIM_URL: "https://geocoder-test.invalid", VALHALLA_URL: "https://routing-test.invalid" };
  const previous = Object.fromEntries([...Object.keys(config), "STADIA_MAPS_API_KEY"].map(key => [key, process.env[key]]));
  Object.assign(process.env, config); delete process.env.STADIA_MAPS_API_KEY;
  t.after(() => { for (const [key, value] of Object.entries(previous)) { if (value == null) delete process.env[key]; else process.env[key] = value; } });
  let addressCalls = 0, routingCalls = 0;
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, options?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/auth/v1/user") return Response.json({ id: "driver" });
    if (url.pathname === "/rest/v1/peer_reservations") {
      assert.equal(url.searchParams.get("driver_id"), "eq.driver");
      assert.equal(url.searchParams.get("status"), "eq.confirmed");
      if (mode === "not-owned") return Response.json(null);
      return Response.json({ id, listing_id: "00000000-0000-0000-0000-000000000201", driver_id: "driver", charger_name: "Host charger", connector: mode === "incompatible" ? "CCS" : "NACS", starts_at: new Date(Date.now() + 86400_000).toISOString(), ends_at: new Date(Date.now() + (mode === "expired" ? -86400_000 : 90000_000)).toISOString(), requested_kwh: 10, price_per_kwh: 0.2, estimated_total: 2, status: "confirmed" });
    }
    if (url.pathname === "/rest/v1/rpc/reservation_address") { addressCalls++; assert.deepEqual(JSON.parse(String(options?.body)), { p_reservation_id: id }); return Response.json(mode === "address-withheld" ? [] : [{ address: "123 Private Street", area: "Boston, MA" }]); }
    if (url.origin === config.NOMINATIM_URL) { assert.match(url.searchParams.get("q") ?? "", /123 Private Street/); return Response.json([{ place_id: 1, display_name: "123 Private Street, Boston, MA", lat: "37.5", lon: "-122" }]); }
    if (url.origin === config.VALHALLA_URL) { routingCalls++; const locations = JSON.parse(String(options?.body)).locations; return Response.json({ trip: { summary: { length: 50, time: 3600 }, legs: [{ shape: shapeFor(locations) }] } }); }
    throw new Error(`Unexpected request: ${url.pathname}`);
  });
  return { calls: () => ({ addressCalls, routingCalls }) };
}

test("confirmed driver can route through their reserved charger without caching the private route", async (t) => {
  const fixture = configure(t);
  const response = await POST(request());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const trip = await response.json();
  assert.equal(trip.outcome, "feasible");
  assert.equal(trip.stops.length, 1);
  assert.equal(trip.stops[0].source, "peer");
  assert.equal(trip.stops[0].chargerName, "Host charger");
  assert.equal(trip.stops[0].estimatedChargeCost, 2);
  assert.equal(trip.legs.length, 2);
  assert.ok(trip.legs.every((leg: { arrivalSocPercent: number }) => leg.arrivalSocPercent >= 10));
  assert.match(trip.warnings.join(" "), /timing is not checked/i);
  assert.deepEqual(fixture.calls(), { addressCalls: 1, routingCalls: 2 });
});

test("other users, ended reservations and incompatible vehicles cannot reach the private address", async (t) => {
  for (const mode of ["not-owned", "expired", "incompatible"] as const) {
    await t.test(mode, async (sub) => {
      const fixture = configure(sub, mode);
      const response = await POST(request());
      assert.equal(response.status, mode === "incompatible" ? 422 : 404);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(fixture.calls(), { addressCalls: 0, routingCalls: 0 });
    });
  }
});

test("a reservation cannot be used without a signed-in session", async (t) => {
  const fixture = configure(t);
  const response = await POST(request(body, ""));
  assert.equal(response.status, 401);
  assert.deepEqual(fixture.calls(), { addressCalls: 0, routingCalls: 0 });
});

test("an address revoked during planning never falls back to an approximate peer route", async (t) => {
  const fixture = configure(t, "address-withheld");
  const response = await POST(request());
  assert.equal(response.status, 404);
  assert.deepEqual(fixture.calls(), { addressCalls: 1, routingCalls: 0 });
});
