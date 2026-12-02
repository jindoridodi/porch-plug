# Self-hosted routing services

## Hosted Stadia Maps option

For a hosted setup, create a Stadia Maps property and API key at https://client.stadiamaps.com/ and add `STADIA_MAPS_API_KEY` to the server's `.env.local`. Restart the application after changing the environment. The key is sent in an authorization header by the server and must not use a `NEXT_PUBLIC_` prefix. Stadia takes precedence over the self-hosted URLs below when the key is set. Use an appropriate Stadia plan and observe its attribution and usage terms. Charger stops still depend on the Supabase catalog and its NREL import.

PorchPlug includes a Docker Compose stack for Valhalla and Nominatim. Both APIs bind to `127.0.0.1` by default, so they are available to the application server on the VM but are not public internet services.

## Start the stack

On the routing VM, install Docker plus the Compose plugin, then:

```bash
cd /srv/chargebuddy
cp /path/to/charge-buddy/infra/docker-compose.yml .
cp /path/to/charge-buddy/infra/.env.example .env
# Edit .env: set a long NOMINATIM_PASSWORD and choose an OSM extract.
docker compose --env-file .env up -d
docker compose logs -f valhalla nominatim
```

The first boot downloads the U.S. OSM extract, including Alaska and Hawaii, and imports/builds data. Do not restart or delete the named volumes while that work is running. Size the VM for the national import before starting. Changing an extract requires a fresh staged import; changing the URL alone does not replace existing named-volume data.

## Validate and connect PorchPlug

```bash
curl -fsS http://127.0.0.1:8002/status
curl -fsS "http://127.0.0.1:8080/search?format=jsonv2&q=San%20Jose%2C%20CA"
```

When PorchPlug runs on the same VM, set its server-only `.env.local` values to:

```env
VALHALLA_URL=http://127.0.0.1:8002
NOMINATIM_URL=http://127.0.0.1:8080
```

If PorchPlug runs on another host, preserve the loopback binding and connect the hosts with a private VPC/VPN plus an authenticated reverse proxy. Never expose either port directly to the public internet.

## Required service contracts

- `VALHALLA_URL` must expose Valhalla's `POST /route` API and accept `auto` costing with GeoJSON route shapes.
- `NOMINATIM_URL` must expose Nominatim's `GET /search` API. PorchPlug restricts requests to U.S. results.
- Both services need U.S. OpenStreetMap extracts. Refresh map data with a versioned operation outside application deploys, validate it in staging, then atomically switch the active dataset.

The application deliberately does not expose either URL as a `NEXT_PUBLIC_*` variable. A missing service produces a typed `provider_unavailable` trip result instead of a misleading route.

## Capacity baseline

Use a VM with SSD-backed persistent volumes for map data and separate memory limits for Valhalla/Nominatim. National extracts are large; size disk and memory from the image/provider documentation before provisioning. Back up Supabase independently from OSM-derived artifacts, which can be rebuilt from their documented source extracts.

## Operations

1. Download licensed U.S. OSM extracts and build the service-specific indexes in a staging volume.
2. Health-check geocoding and routes within the contiguous states, Alaska, and Hawaii. Verify a long connected route and that disconnected locations return no route. The U.S.-only extract does not include Canadian roads, so routes requiring travel through Canada are outside its coverage.
3. Set `VALHALLA_URL` and `NOMINATIM_URL` only in the Next.js server environment.
4. Run `npm run import:nrel` on a scheduled worker after the catalog migration.
5. Monitor provider latency/error rates and catalog import freshness. Do not advertise live traffic, weather, availability, or prices.
