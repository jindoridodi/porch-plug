import test from "node:test";
import assert from "node:assert/strict";
import { GET } from "../src/app/api/reservations/location/route";

const id = "00000000-0000-0000-0000-000000000301";
const request = (value = id, token = true) => new Request(`https://app.test/api/reservations/location?reservationId=${value}`, { headers: token ? { authorization: "Bearer test-token" } : {} });
function configure(t: test.TestContext) {
  const oldUrl = process.env.NEXT_PUBLIC_SUPABASE_URL, oldKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  process.env.NEXT_PUBLIC_SUPABASE_URL = "https://reservation-test.invalid"; process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = "test-key";
  t.after(() => { if (oldUrl == null) delete process.env.NEXT_PUBLIC_SUPABASE_URL; else process.env.NEXT_PUBLIC_SUPABASE_URL = oldUrl; if (oldKey == null) delete process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY; else process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = oldKey; });
}

test("reservation address requires a valid id and verified session", async (t) => {
  configure(t);
  t.mock.method(globalThis, "fetch", async () => Response.json({ message: "invalid token" }, { status: 401 }));
  assert.equal((await GET(request("bad"))).status, 400);
  assert.equal((await GET(request(id, false))).status, 401);
});

test("address lookup uses the signed-in session and disables caching", async (t) => {
  configure(t);
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request, options?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/auth/v1/user") return Response.json({ id: "driver" });
    assert.equal(url.pathname, "/rest/v1/rpc/reservation_address");
    assert.deepEqual(JSON.parse(String(options?.body)), { p_reservation_id: id });
    return Response.json([{ address: "Private street", area: "Boston, MA" }]);
  });
  const response = await GET(request());
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual((await response.json()).location, { address: "Private street", area: "Boston, MA" });
});

test("an unauthorized or cancelled reservation has no address", async (t) => {
  configure(t);
  t.mock.method(globalThis, "fetch", async (input: string | URL | Request) => new URL(input instanceof Request ? input.url : String(input)).pathname === "/auth/v1/user" ? Response.json({ id: "other" }) : Response.json([]));
  const response = await GET(request());
  assert.equal(response.status, 404);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.doesNotMatch(JSON.stringify(await response.json()), /Private street/);
});
