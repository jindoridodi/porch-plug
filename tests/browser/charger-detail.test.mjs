import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chromium } from "playwright";

let server, browser, origin;
const trip = { outcome: "feasible", objective: "fastest", route: [{ lat: 37, lng: -122 }, { lat: 38, lng: -122 }], distanceMiles: 80, driveMinutes: 90, chargeMinutes: 0, estimatedCost: 23, stops: [], warnings: [], assumptions: ["Synthetic evaluated assumptions"], dataFreshness: null };

async function tripPage(t, overrides = {}) {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(3000);
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/api/vehicles/catalog") return route.fulfill({ json: { vehicles: [{ id: "first", name: "First EV", connector: "CCS", precision: "curated" }, { id: "second", name: "Second EV", connector: "CCS", precision: "curated" }] } });
    if (url.pathname === "/api/locations") return overrides.location ? overrides.location(route) : route.fulfill({ json: { places: [{ id: "place", label: url.searchParams.get("q"), location: { lat: 37, lng: -122 } }] } });
    if (url.pathname === "/api/trips") return overrides.plan ? overrides.plan(route) : route.fulfill({ json: { ...trip, objective: route.request().postDataJSON().objective } });
    return route.continue();
  });
  await page.goto(`${origin}/route-planner`);
  await page.getByRole("button", { name: "Plan route", exact: true }).waitFor();
  await page.getByLabel("Planning vehicle").selectOption("first");
  return page;
}
const id = "00000000-0000-0000-0000-000000000055";
const charger = { id, name: "Public test station", address: "Boston", connector_types: ["CCS"], operational_status: "E", availability_status: "unknown", imported_at: "2026-11-01T00:00:00Z", price_summary: { status: "unknown", price_per_kwh: null, observed_at: null } };

test("anonymous discovery and detail do not fall back to sample chargers", async (t) => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(3000);
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/api/chargers") return route.fulfill({ json: { chargers: [], total: 0 } });
    if (url.pathname === "/api/chargers/c1") return route.fulfill({ status: 404, json: { error: "Charger not found" } });
    return route.continue();
  });
  await page.goto(`${origin}/chargers`);
  await page.getByText("No public chargers match these filters.", { exact: true }).waitFor();
  assert.equal(await page.getByText("My Garage Charger", { exact: true }).count(), 0);
  await page.goto(`${origin}/chargers/c1`);
  await page.getByText("Charger not found.", { exact: true }).waitFor();
});

before(async () => {
  server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", "0"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NEXT_TELEMETRY_DISABLED: "1" } });
  origin = await new Promise((resolve, reject) => {
    let output = "";
    const timeout = setTimeout(() => reject(new Error(`Server startup timed out: ${output}`)), 30000);
    const inspect = (chunk) => {
      output += chunk.toString();
      const url = output.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
      if (url && output.includes("Ready")) { clearTimeout(timeout); resolve(url); }
    };
    server.stdout.on("data", inspect);
    server.stderr.on("data", inspect);
    server.once("error", (error) => { clearTimeout(timeout); reject(error); });
    server.once("exit", (code) => { clearTimeout(timeout); reject(new Error(`Server exited (${code}): ${output}`)); });
  });
  browser = await chromium.launch({ channel: "chrome", headless: true });
});

after(async () => {
  try { await browser?.close(); }
  finally {
    if (server && server.exitCode === null) {
      const exited = once(server, "exit");
      server.kill("SIGTERM");
      await exited;
    }
  }
});

test("public detail distinguishes loading, outages, retry, and missing chargers", async (t) => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(3000);
  let attempts = 0, release;
  const held = new Promise((resolve) => { release = resolve; });
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === `/api/chargers/${id}`) {
      if (++attempts === 1) { await held; return route.fulfill({ status: 503, json: { error: "Charger service is unavailable. Try again." } }); }
      return route.fulfill({ json: { charger, reports: [] } });
    }
    if (url.pathname.startsWith("/api/chargers/")) return route.fulfill({ status: 404, json: { error: "Charger not found" } });
    return route.continue();
  });
  await page.goto(`${origin}/chargers/${id}`);
  try { await page.getByRole("status").filter({ hasText: "Loading charger" }).waitFor(); }
  finally { release(); }
  await page.getByRole("alert").filter({ hasText: "unavailable" }).waitFor();
  assert.equal(await page.getByText("Charger not found.", { exact: true }).count(), 0);
  await page.getByRole("button", { name: "Retry loading charger", exact: true }).click();
  await page.getByRole("heading", { name: charger.name, exact: true }).waitFor();
  await page.goto(`${origin}/chargers/00000000-0000-0000-0000-000000000056`);
  await page.getByText("Charger not found.", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Retry loading charger", exact: true }).count(), 0);
});

test("submitting a report refreshes the displayed authoritative price", async (t) => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(3000);
  const reports = [];
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === `/api/chargers/${id}/price-reports`) {
      const body = route.request().postDataJSON();
      const report = { id: `report-${reports.length}`, charger_id: id, price_per_kwh: body.pricePerKwh, observed_at: body.observedAt, state: "visible", note: null, created_at: new Date().toISOString() };
      reports.push(report);
      return route.fulfill({ status: 201, json: { report } });
    }
    if (url.pathname === `/api/chargers/${id}`) return route.fulfill({ json: { charger: { ...charger, price_summary: reports.length ? { status: "community", price_per_kwh: 0.35, observed_at: reports[0].observed_at } : charger.price_summary }, reports } });
    return route.continue();
  });
  await page.goto(`${origin}/chargers/${id}`);
  const priceCard = page.getByText("Price", { exact: true }).locator("..");
  await priceCard.getByText("Price unknown", { exact: true }).waitFor();
  await page.getByLabel("Price (USD/kWh)").fill("0.35");
  await page.getByRole("button", { name: "Submit report", exact: true }).click();
  await priceCard.getByText("$0.35/kWh", { exact: true }).waitFor();
  assert.equal(reports.length, 1);
  const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  await page.getByLabel("Price (USD/kWh)").fill("0.50");
  await page.getByLabel("Observed date").fill(yesterday);
  await page.getByRole("button", { name: "Submit report", exact: true }).click();
  await page.getByText(`$0.50/kWh · ${yesterday}`, { exact: true }).waitFor();
  await priceCard.getByText("$0.35/kWh", { exact: true }).waitFor();
  assert.equal(reports.length, 2);
});

test("public discovery includes a charger after its price becomes more than fifty cents", async (t) => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(3000);
  let price = null;
  const caps = [];
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/api/chargers") {
      const cap = Number(url.searchParams.get("maxPrice") ?? 10);
      caps.push(cap);
      const visible = price == null || price <= cap;
      return route.fulfill({ json: { chargers: visible ? [{ ...charger, latitude: 42.36, longitude: -71.06, connector_types: [], price_summary: { ...charger.price_summary, price_per_kwh: price } }] : [], total: visible ? 1 : 0 } });
    }
    return route.continue();
  });
  await page.goto(`${origin}/chargers`);
  await page.getByText(charger.name, { exact: true }).waitFor();
  price = 0.60;
  await page.reload();
  await page.getByText(charger.name, { exact: true }).waitFor();
  await page.getByText("$0.60/kWh", { exact: true }).waitFor();
  assert.ok(caps.length >= 2);
  assert.ok(caps.every((cap) => cap >= 9.99));
  await page.getByRole("button", { name: "Filters", exact: true }).click();
  const priceSlider = page.getByRole("slider").nth(1);
  await priceSlider.focus();
  await page.keyboard.press("Home");
  await page.getByText("No public chargers match these filters.", { exact: true }).waitFor();
  await priceSlider.focus();
  await page.keyboard.press("End");
  await page.getByText(charger.name, { exact: true }).waitFor();
});

test("public discovery lets a charger be saved as a favorite", async (t) => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(3000);
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === `/api/chargers/${id}`) return route.fulfill({ json: { charger: { ...charger, latitude: 42.36, longitude: -71.06 }, reports: [] } });
    if (url.pathname === "/api/chargers") return route.fulfill({ json: { chargers: [{ ...charger, latitude: 42.36, longitude: -71.06 }], total: 1 } });
    return route.continue();
  });
  await page.goto(`${origin}/chargers`);
  const favorite = page.locator(`#card-${id}`).getByRole("button", { name: "Favorite", exact: true });
  await favorite.waitFor();
  assert.equal(await favorite.getAttribute("aria-pressed"), "false");
  await favorite.click();
  assert.equal(await favorite.getAttribute("aria-pressed"), "true");
  await page.getByRole("link", { name: "Dashboard", exact: true }).click();
  await page.getByRole("heading", { name: "Favorites", exact: true }).waitFor();
  await page.getByText(charger.name, { exact: true }).waitFor();
});

test("changing any planning input invalidates the completed trip", async (t) => {
  const page = await tripPage(t);
  const changes = [
    () => page.getByLabel("Route objective").selectOption("lowest_cost"),
    () => page.getByLabel("Starting point").fill("Boston, MA"),
    () => page.getByLabel("Destination").fill("Portland, ME"),
    () => page.getByLabel("Planning vehicle").selectOption("second"),
    () => page.getByLabel("Current charge").fill("50"),
    () => page.getByLabel("Battery reserve").fill("15"),
    () => page.getByLabel("Maximum charger detour").fill("20"),
  ];
  for (const change of changes) {
    await page.getByRole("button", { name: "Plan route", exact: true }).click();
    await page.getByText("Synthetic evaluated assumptions", { exact: true }).waitFor();
    await change();
    await page.getByText("Synthetic evaluated assumptions", { exact: true }).waitFor({ state: "hidden" });
    assert.equal(await page.getByRole("heading", { name: "Charging plan", exact: true }).count(), 0);
    assert.equal(await page.getByText("$23.00 en route", { exact: true }).count(), 0);
  }
});

test("completed trip labels use the evaluated response objective", async (t) => {
  const page = await tripPage(t, { plan: (route) => route.fulfill({ json: { ...trip, objective: "lowest_cost" } }) });
  await page.getByRole("button", { name: "Plan route", exact: true }).click();
  await page.getByText("Feasible route estimate", { exact: true }).waitFor();
  assert.equal(await page.getByText("Lowest estimated-cost route", { exact: true }).count(), 0);
});

test("editing while a trip is pending permits replanning and ignores the older response", async (t) => {
  let release, started;
  const held = new Promise((resolve) => { release = resolve; });
  const pending = new Promise((resolve) => { started = resolve; });
  let attempts = 0;
  const page = await tripPage(t, { plan: async (route) => {
    if (++attempts === 1) {
      started();
      await held;
      return route.fulfill({ json: { ...trip, assumptions: ["Obsolete trip assumptions"] } }).catch(() => {});
    }
    return route.fulfill({ json: { ...trip, objective: "lowest_cost", estimatedCost: 12 } });
  } });
  try {
    await page.getByRole("button", { name: "Plan route", exact: true }).click();
    await pending;
    const cancelled = page.waitForEvent("requestfailed", (request) => new URL(request.url()).pathname === "/api/trips");
    await page.getByLabel("Route objective").selectOption("lowest_cost");
    await cancelled;
    await page.getByRole("button", { name: "Plan route", exact: true }).click();
    await page.getByText("$12.00 en route", { exact: true }).waitFor();
    release();
    // A subsequent completed plan also proves the late response cannot keep the UI busy.
    await page.getByRole("button", { name: "Plan route", exact: true }).click();
    await page.getByText("$12.00 en route", { exact: true }).waitFor();
    assert.equal(await page.getByText("Obsolete trip assumptions", { exact: true }).count(), 0);
    assert.equal(await page.getByText("$23.00 en route", { exact: true }).count(), 0);
  } finally { release(); }
});

test("editing cancels pending geocoding and clears errors before the next plan", async (t) => {
  let release, started;
  const held = new Promise((resolve) => { release = resolve; });
  const pending = new Promise((resolve) => { started = resolve; });
  let locations = 0, plans = 0;
  const page = await tripPage(t, {
    location: async (route) => {
      if (++locations === 1) {
        started();
        await held;
        return route.fulfill({ status: 503, json: { error: "Obsolete location failure" } }).catch(() => {});
      }
      return route.fulfill({ json: { places: [{ id: "new", label: "New endpoint", location: { lat: 38, lng: -122 } }] } });
    },
    plan: (route) => ++plans === 1 ? route.fulfill({ json: trip }) : route.fulfill({ status: 503, json: { error: "Current provider failure" } }),
  });
  try {
    await page.getByRole("button", { name: "Plan route", exact: true }).click();
    await pending;
    const cancelled = page.waitForEvent("requestfailed", (request) => new URL(request.url()).pathname === "/api/locations");
    await page.getByLabel("Starting point").fill("Boston, MA");
    await cancelled;
    await page.getByRole("button", { name: "Plan route", exact: true }).click();
    await page.getByText("Synthetic evaluated assumptions", { exact: true }).waitFor();
    release();
    assert.equal(plans, 1);
    assert.equal(await page.getByText("Obsolete location failure", { exact: true }).count(), 0);
    await page.getByRole("button", { name: "Plan route", exact: true }).click();
    await page.getByText("Current provider failure", { exact: true }).waitFor();
    await page.getByLabel("Destination").fill("Portland, ME");
    await page.getByText("Current provider failure", { exact: true }).waitFor({ state: "hidden" });
  } finally { release(); }
});

test("vehicle form rejects invalid account data and accepts valid values", async (t) => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(`${origin}/settings`);
  await page.getByLabel("Make", { exact: true }).fill("Test");
  await page.getByLabel("Model", { exact: true }).fill("EV");
  for (const [label, value] of [["Year", "1800"], ["Year", "2024.5"], ["Battery (kWh)", "0"], ["Efficiency (mi/kWh)", "-1"]]) {
    const input = page.getByLabel(label, { exact: true });
    const original = await input.inputValue();
    await input.fill(value);
    await page.getByRole("button", { name: "Add vehicle" }).click();
    assert.equal(await page.getByText("Test EV", { exact: true }).count(), 0);
    await input.fill(original);
  }
  await page.getByRole("button", { name: "Add vehicle" }).click();
  assert.equal(await page.getByText("Test EV", { exact: true }).count(), 1);
  while (await page.getByRole("button", { name: "Remove", exact: true }).count()) {
    await page.getByRole("button", { name: "Remove", exact: true }).first().click();
  }
  await page.getByLabel("Make", { exact: true }).fill("Test");
  await page.getByLabel("Model", { exact: true }).fill("EV");
  await page.getByRole("button", { name: "Add vehicle" }).click();
  assert.equal(await page.getByText("Default", { exact: true }).count(), 1);
});

test("public quotes stay consistent across discovery, detail and comparison", async (t) => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(3000);
  const priced = { ...charger, latitude: 37, longitude: -122, price_summary: { status: "community", price_per_kwh: 0.5, observed_at: "2026-11-01" } };
  const unknown = { ...priced, id: "unknown", name: "Unknown station", price_summary: { status: "unknown", price_per_kwh: null, observed_at: null } };
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/api/locations") return route.fulfill({ json: { places: [{ label: "Origin", location: { lat: url.searchParams.get("q") === "Far" ? 37.1 : 37, lng: -122 } }] } });
    if (url.pathname === "/api/chargers") return route.fulfill({ json: { chargers: [priced, unknown], total: 2 } });
    if (url.pathname.startsWith("/api/chargers/")) return route.fulfill({ json: { charger: url.pathname.endsWith("unknown") ? unknown : priced, reports: [] } });
    return route.continue();
  });
  await page.goto(`${origin}/chargers`);
  await page.getByLabel("Search location").fill("Origin");
  await page.getByRole("button", { name: "Set location" }).click();
  await page.getByLabel("Requested energy (kWh)").fill("20");
  await page.getByText("Estimated total: $10.00", { exact: true }).waitFor();
  await page.getByLabel("Search location").fill("Far");
  await page.getByRole("button", { name: "Set location" }).click();
  const pricedCard = page.locator(`#card-${id}`);
  await pricedCard.getByText(/Estimated total: \$11\./).waitFor();
  const firstQuote = await pricedCard.getByText(/Estimated total:/).innerText();
  await page.getByLabel("Quote vehicle").selectOption("v2");
  await page.waitForFunction(({ id, firstQuote }) => document.querySelector(`#card-${id}`)?.textContent?.includes(firstQuote) === false, { id, firstQuote });
  const changedQuote = await pricedCard.getByText(/Estimated total:/).innerText();
  assert.notEqual(changedQuote, firstQuote);
  const amount = changedQuote.match(/\$[\d.]+/)[0];
  await page.getByRole("checkbox", { name: "Compare Public test station" }).check();
  await page.getByRole("checkbox", { name: "Compare Unknown station" }).check();
  await page.getByRole("link", { name: /Compare \(2\)/ }).click();
  await page.getByText(amount, { exact: true }).waitFor();
  await page.getByText("Lowest estimated cost", { exact: true }).waitFor();
  assert.equal(await page.getByText("Lowest estimated cost", { exact: true }).count(), 1);
  await page.getByRole("link", { name: "Public test station" }).click();
  await page.getByText(`Estimated total: ${amount}`, { exact: true }).waitFor();
});

test("failed map tiles leave the mobile list and comparison usable", async (t) => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const first = { ...charger, latitude: 37, longitude: -122 };
  const second = { ...first, id: "second", name: "Second station" };
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/api/chargers") return route.fulfill({ json: { chargers: [first, second], total: 2 } });
    if (url.pathname.startsWith("/api/chargers/")) return route.fulfill({ json: { charger: url.pathname.endsWith("second") ? second : first, reports: [] } });
    return route.continue();
  });
  await page.goto(`${origin}/chargers`);
  await page.getByText("Map unavailable. Use the charger list.", { exact: true }).waitFor();
  await page.getByRole("checkbox", { name: "Compare Public test station" }).check();
  await page.getByRole("checkbox", { name: "Compare Second station" }).check();
  await page.getByRole("link", { name: /Compare \(2\)/ }).click();
  await page.getByRole("link", { name: "Second station" }).waitFor();
});
test("listing form requires a signed-in account before publishing", async (t) => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(3000);
  await context.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto(`${origin}/list-charger`);
  await page.getByLabel("Listing name").fill("Neighborhood charger");
  await page.getByLabel("Street address").fill("123 Secret Street");
  await page.getByLabel("City and state").fill("Boston, MA");
  await page.getByRole("button", { name: "Save listing" }).click();
  await page.locator("p[role=alert]").waitFor();
  assert.match(await page.locator("p[role=alert]").innerText(), /sign in|supabase is not configured/i);
});

test("trip results expose legs and actionable outcomes on mobile with a keyboard", async (t) => {
  let outcome = "feasible";
  const stop = { chargerId: "stop", chargerName: "Midway", location: { lat: 37.5, lng: -121.8 }, arrivalSocPercent: 30, departureSocPercent: 70, energyAddedKwh: 28, chargeMinutes: 25, estimatedChargeCost: 9.8, source: "nrel" };
  const page = await tripPage(t, { plan: (route) => outcome === "invalid_location" || outcome === "provider_unavailable" ? route.fulfill({ status: outcome === "invalid_location" ? 422 : 503, json: { outcome, error: outcome === "provider_unavailable" ? "Routing or charger data is unavailable. Please try again later." : "Please retry" } }) : route.fulfill({ json: { ...trip, outcome, stops: outcome === "feasible" ? [stop] : [], legs: [{ departureSocPercent: 70, arrivalSocPercent: 30, distanceMiles: 40, driveMinutes: 45 }, { departureSocPercent: 70, arrivalSocPercent: 20, distanceMiles: 40, driveMinutes: 45 }], warnings: ["Check station access"] } }) });
  await page.setViewportSize({ width: 375, height: 812 });
  const button = page.getByRole("button", { name: "Plan route", exact: true });
  await button.focus();
  await page.keyboard.press("Enter");
  await page.getByText("Start → Midway", { exact: true }).waitFor();
  await page.getByText("Battery: 70% → 30% · 40 mi · ~45 min driving", { exact: true }).waitFor();
  await page.getByText("Charge 28 kWh · ~25 min · $9.80", { exact: true }).waitFor();
  await page.getByText("Check station access", { exact: true }).waitFor();
  assert.ok(await page.locator(".leaflet-interactive").count() > 0);
  for (const [next, text] of [["no_feasible_plan", "No feasible plan found"], ["search_bounds_reached", "Search limit reached"], ["invalid_location", "Invalid or unreachable location"], ["provider_unavailable", "Routing or charger data is unavailable. Please try again later."]]) {
    outcome = next;
    await button.click();
    if (next === "invalid_location" || next === "provider_unavailable") await page.getByRole("alert").filter({ hasText: text }).waitFor();
    else await page.getByText(text, { exact: false }).first().waitFor();
  }
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
});

test("failed URL location search clears the previous origin", async (t) => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/api/locations") return url.searchParams.get("q") === "Bad" ? route.fulfill({ status: 503, json: { error: "Location failed" } }) : route.fulfill({ json: { places: [{ label: "Origin", location: { lat: 37, lng: -122 } }] } });
    if (url.pathname === "/api/chargers") return route.fulfill({ json: { chargers: [], total: 0 } });
    return route.continue();
  });
  await page.goto(`${origin}/chargers?q=Origin`);
  await page.getByText(/Origin · estimates use/).waitFor();
  await page.locator('a[href="/"]').first().click();
  const search = page.getByPlaceholder("City, ZIP code, or address");
  await search.fill("Bad");
  await search.press("Enter");
  await page.getByText("Location failed").first().waitFor();
  await page.locator('a[href="/compare"]').first().click();
  await page.getByText(/set an origin to include travel/).waitFor();
});

test("comparison keeps available chargers and allows removing an unavailable selection", async (t) => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(5000);
  const first = { ...charger, latitude: 37, longitude: -122 };
  const missing = { ...first, id: "missing", name: "Missing station" };
  const second = { ...first, id: "second", name: "Second station" };
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/api/chargers") return route.fulfill({ json: { chargers: [first, missing, second], total: 3 } });
    if (url.pathname.endsWith("/missing")) return route.fulfill({ status: 404, json: { error: "Not found" } });
    if (url.pathname.startsWith("/api/chargers/")) return route.fulfill({ json: { charger: url.pathname.endsWith("second") ? second : first } });
    return route.continue();
  });
  await page.goto(`${origin}/chargers`);
  for (const name of ["Public test station", "Missing station", "Second station"]) await page.getByRole("checkbox", { name: `Compare ${name}` }).check();
  await page.getByRole("link", { name: /Compare \(3\)/ }).click();
  await page.getByRole("link", { name: "Public test station" }).waitFor();
  await page.getByRole("link", { name: "Second station" }).waitFor();
  await page.getByRole("row").filter({ hasText: "missing" }).getByRole("button", { name: "Remove" }).click();
  assert.equal(await page.getByRole("row").filter({ hasText: "missing" }).count(), 0);
});

test("settings cannot create an account by saving an anonymous profile", async (t) => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(`${origin}/settings`);
  await page.getByText("Profile editing is unavailable.", { exact: false }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Save profile" }).count(), 0);
  await page.getByRole("heading", { name: "Notifications (unavailable)" }).waitFor();
  for (const toggle of await page.getByRole("switch").all()) assert.equal(await toggle.isDisabled(), true);
});

test("home location uses browser coordinates rather than a simulated city", async (t) => {
  const context = await browser.newContext({ geolocation: { latitude: 42.36, longitude: -71.06 }, permissions: ["geolocation"] });
  t.after(() => context.close());
  const page = await context.newPage();
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/api/chargers") return route.fulfill({ json: { chargers: [], total: 0 } });
    return route.continue();
  });
  await page.goto(origin);
  const queried = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return url.pathname === "/api/chargers" && url.searchParams.get("lat") === "42.36" && url.searchParams.get("lng") === "-71.06";
  });
  await page.getByRole("button", { name: "Use current location" }).click();
  await queried;
  await page.getByText(/Selected origin · estimates use/).waitFor();
});


test("peer detail identifies host pricing and approximate location without claiming NREL attribution", async (t) => {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  await context.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === `/api/chargers/${id}`) return route.fulfill({ json: { charger: { ...charger, source: "peer", address: "Approximate location", price_summary: { status: "host", price_per_kwh: 0.25, observed_at: null } }, reports: [] } });
    return route.continue();
  });
  await page.goto(`${origin}/chargers/${id}`);
  await page.getByRole("heading", { name: "Host-reported price", exact: true }).waitFor();
  await page.getByText("Peer listing · approximate location.", { exact: false }).waitFor();
  assert.equal(await page.getByText(/NREL source updated|No operator price provided by NREL/).count(), 0);
});

test("route planner labels peer alternatives as preliminary and links to booking", async (t) => {
  const peerId = "00000000-0000-0000-0000-000000000201";
  const page = await tripPage(t, { plan: (route) => route.fulfill({ json: { ...trip, peerAlternative: { estimatedCost: 3, chargeMinutes: 80, stops: [{ chargerId: peerId, chargerName: "Host charger", source: "peer", energyAddedKwh: 10, chargeMinutes: 80, pricePerKwh: 0.3 }] } } }) });
  await page.getByRole("button", { name: "Plan route", exact: true }).click();
  await page.getByRole("heading", { name: "Potential peer charging alternative" }).waitFor();
  await page.getByText(/not been road-validated/).waitFor();
  assert.equal(await page.getByRole("link", { name: /View listing and reserve/ }).getAttribute("href"), `/chargers/${peerId}`);
});

test("a published listing is discoverable and reservable in a separate signed-in browser", async (t) => {
  const hostId = "00000000-0000-0000-0000-000000000101", driverId = "00000000-0000-0000-0000-000000000102";
  const listingId = "00000000-0000-0000-0000-000000000201", reservationId = "00000000-0000-0000-0000-000000000301";
  let listing = null, booking = null;
  async function signedPage(userId, purpose) {
    const context = await browser.newContext({ timezoneId: "UTC" });
    t.after(() => context.close());
    await context.addInitScript(({ userId, purpose }) => {
      const expires = Math.floor(Date.now() / 1000) + 3600;
      const accessToken = `${btoa(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${btoa(JSON.stringify({ sub: userId, exp: expires, role: "authenticated" }))}.test`;
      localStorage.setItem("sb-catalog-test-auth-token", JSON.stringify({ access_token: accessToken, refresh_token: "test-refresh", expires_at: expires, expires_in: 3600, token_type: "bearer", user: { id: userId, email: "test@example.invalid", aud: "authenticated", role: "authenticated", user_metadata: { full_name: purpose, purpose } } }));
    }, { userId, purpose });
    await context.route("**/*", async (route) => {
      const url = new URL(route.request().url()), method = route.request().method();
      if (url.origin !== origin) return route.abort();
      if (url.pathname === "/api/account") {
        if (userId === hostId) await new Promise((resolve) => setTimeout(resolve, 700));
        const settings = userId === hostId ? { connectors: ["CCS"], maxDistance: 15, units: "mi", notifyEmail: false, notifyPush: false, notifyBookings: false, defaultMargin: 50, theme: "light" } : null;
        return route.fulfill({ json: { revision: 0, favorites: [], vehicles: [], defaultVehicleId: null, settings } });
      }
      if (url.pathname === "/api/listings") {
        if (method === "GET") return route.fulfill({ json: { listings: userId === hostId && listing ? [listing] : [] } });
        listing = { ...route.request().postDataJSON(), id: listingId };
        return route.fulfill({ status: 201, json: { listing } });
      }
      const publicListing = listing && { ...charger, id: listingId, name: listing.name, source: "peer", address: "Approximate location", city: "Boston", state: "MA", latitude: 42.4, longitude: -71.1, connector_types: ["CCS"], power_kw: 7.2, price_summary: { status: "host", price_per_kwh: 0.4, observed_at: null } };
      if (url.pathname === "/api/chargers") return route.fulfill({ json: { chargers: publicListing ? [publicListing] : [], total: publicListing ? 1 : 0 } });
      if (url.pathname === `/api/chargers/${listingId}`) return route.fulfill({ json: { charger: publicListing, reports: [] } });
      if (url.pathname === "/api/vehicles/catalog") return route.fulfill({ json: { vehicles: [{ id: "first", name: "First EV", connector: "CCS", precision: "curated" }] } });
      if (url.pathname === "/api/locations") return route.fulfill({ json: { places: [{ id: "place", label: url.searchParams.get("q"), location: { lat: 37, lng: -122 } }] } });
      if (url.pathname === "/api/trips") {
        const body = route.request().postDataJSON();
        assert.equal(body.reservationId, reservationId);
        assert.match(route.request().headers().authorization ?? "", /^Bearer /);
        return route.fulfill({ json: { ...trip, stops: [{ chargerId: listingId, chargerName: listing.name, location: { lat: 37.5, lng: -122 }, source: "peer", arrivalSocPercent: 30, departureSocPercent: 60, energyAddedKwh: 5, chargeMinutes: 120, pricePerKwh: 0.4, estimatedChargeCost: 2 }], legs: [{ departureSocPercent: 70, arrivalSocPercent: 30, distanceMiles: 40, driveMinutes: 45 }, { departureSocPercent: 60, arrivalSocPercent: 20, distanceMiles: 40, driveMinutes: 45 }], warnings: ["Reservation timing is not checked."], chargeMinutes: 120 } });
      }
      if (url.pathname === "/api/reservations/location") {
        assert.equal(url.searchParams.get("reservationId"), reservationId);
        return userId === driverId && booking?.status === "confirmed" ? route.fulfill({ json: { location: { address: listing.address, area: listing.area } } }) : route.fulfill({ status: 404, json: { error: "Address unavailable" } });
      }
      if (url.pathname === "/api/reservations") {
        if (method === "GET") return route.fulfill({ json: { reservations: booking ? [booking] : [] } });
        if (method === "PATCH") booking = { ...booking, status: "cancelled" };
        else {
          const body = route.request().postDataJSON();
          assert.equal(body.listingId, listingId);
          assert.equal("driver_id" in body, false);
          booking = { id: reservationId, listing_id: listingId, driver_id: driverId, host_id: hostId, charger_name: listing.name, area: "Boston, MA", connector: "CCS", starts_at: body.startsAt, ends_at: body.endsAt, requested_kwh: body.requestedKwh, price_per_kwh: 0.4, estimated_total: body.requestedKwh * 0.4, status: "confirmed", created_at: new Date().toISOString() };
        }
        return route.fulfill({ status: method === "POST" ? 201 : 200, json: { reservation: booking } });
      }
      return route.continue();
    });
    const page = await context.newPage(); page.setDefaultTimeout(7000); return page;
  }
  const host = await signedPage(hostId, "host"), driver = await signedPage(driverId, "driver");
  await host.goto(`${origin}/list-charger`);
  await host.getByRole("button", { name: /host/i }).waitFor();
  await host.getByLabel("Listing name", { exact: true }).fill("Persisted peer charger");
  await host.getByLabel("Street address", { exact: false }).fill("123 Private Street");
  await host.getByLabel("City and state", { exact: false }).fill("Boston, MA");
  await host.getByRole("combobox").selectOption("CCS");
  await host.getByLabel("Map latitude", { exact: true }).fill("42.4");
  await host.getByLabel("Map longitude", { exact: true }).fill("-71.1");
  await host.getByLabel("Electricity rate ($/kWh)").fill("9.99");
  await host.getByRole("button", { name: "Save listing", exact: true }).click();
  await host.getByRole("alert").getByText("Enter a listing price below $10/kWh before saving.").waitFor();
  assert.equal(listing, null, "Unsupported suggestions require an explicit price");
  await host.getByLabel("Electricity rate ($/kWh)").fill("0.25");
  assert.equal(await host.getByLabel("Price ($/kWh)").inputValue(), "0.38");
  await host.getByText(/Uses your 50% host markup/).waitFor();
  await host.getByText("Suggested: $0.38/kWh", { exact: false }).waitFor();
  await host.getByRole("button", { name: "Save listing", exact: true }).click();
  await host.getByText("Persisted peer charger", { exact: true }).waitFor();
  assert.equal(listing.price, 0.38, "The suggested price uses the saved margin and is saved");
  await host.getByRole("link", { name: "Edit", exact: true }).click();
  assert.equal(await host.getByLabel("Price ($/kWh)").inputValue(), "0.38");
  await host.getByLabel("Price ($/kWh)").fill("0.4");
  await host.getByRole("button", { name: "Save listing", exact: true }).click();
  await host.getByText("Persisted peer charger", { exact: true }).waitFor();
  assert.equal(listing.price, 0.4, "The host's explicit override is saved");
  await driver.goto(`${origin}/chargers`);
  await driver.getByRole("button", { name: /driver/i }).waitFor();
  await driver.getByRole("heading", { name: "Persisted peer charger", exact: true }).click();
  assert.equal(await driver.getByText("123 Private Street", { exact: false }).count(), 0);
  await driver.getByLabel("Reservation start", { exact: true }).fill(new Date(Date.now() + 2 * 86400_000).toISOString().slice(0, 16));
  await driver.getByLabel("Requested charging energy (kWh)", { exact: true }).fill("5");
  await driver.getByRole("button", { name: "Reserve time slot", exact: true }).click();
  await driver.getByText("Reservation confirmed", { exact: true }).waitFor();
  await driver.getByText("Charger address: 123 Private Street, Boston, MA", { exact: true }).waitFor();
  await driver.getByRole("link", { name: "View my reservations", exact: false }).click();
  await driver.getByText(`Reference: ${reservationId}`, { exact: true }).waitFor();
  await driver.getByText("Charger address: 123 Private Street, Boston, MA", { exact: true }).waitFor();
  await driver.goto(`${origin}/route-planner`);
  await driver.getByLabel("Confirmed peer reservation").selectOption(reservationId);
  await driver.getByRole("button", { name: "Plan route", exact: true }).click();
  await driver.getByText(/Confirmed peer reservation · arrive/).waitFor();
  await driver.getByText("Reservation timing is not checked.").waitFor();
  await driver.goto(`${origin}/dashboard`);
  await driver.getByText(`Reference: ${reservationId}`, { exact: true }).waitFor();
  await host.reload();
  await host.getByText(`Reference: ${reservationId}`, { exact: true }).waitFor();
  await driver.getByRole("button", { name: "Cancel reservation", exact: true }).click();
  await driver.getByText("Cancelled", { exact: true }).waitFor();
  assert.equal(await driver.getByText("123 Private Street", { exact: false }).count(), 0);
  await host.getByRole("button", { name: "Refresh reservations", exact: true }).click();
  await host.getByText("Cancelled", { exact: true }).waitFor();
});
