# Peer listings and reservations

## Listing flow

1. Sign in and publish a charger through **List Your Charger**. The host may provide approximate coordinates or use the location action; geocoding is required when coordinates are omitted.
2. The server derives ownership from the verified Supabase session and stores the private address separately from public catalog data.
3. Other accounts can discover the published listing in **Find Chargers**. Public catalog responses use an approximate location and do not include the private street address.
4. The host can edit or pause the listing. Paused listings leave public discovery and cannot receive new reservations; existing reservations remain visible to their participants.

## Reservation flow

Drivers can reserve a future time slot on another account's listing. Reservations are immediately confirmed and visible only to the driver and host. Either participant can cancel before the start; a cancelled slot can be reserved again.

Reservations schedule time only. They do not process payments or payouts, notify users, require host approval, control hardware, or guarantee charging access. The saved cost is based on requested energy and the host's current price; driver travel cost is not charged.

The trip planner can include one confirmed Peer reservation as a required stop. The server authorizes the request before retrieving the private address for geocoding. The estimate does not verify arrival time against the reserved slot or guarantee a charge. Users should confirm access and timing with the host.

Hosts can enter an electricity rate to suggest a price. The suggestion uses the saved markup with a minimum $0.05/kWh margin and rounds to cents. The host can override the suggested price. A price that exceeds the supported listing limit requires a valid manual price.

Browser-only demo listings are not automatically assigned to an account; publish them through the listing form to create shared records.

## Database guarantees

Reservation creation validates ownership, future start time, duration, requested energy, and listing availability in the database. Concurrent overlapping reservations are serialized. Reservation writes use validated database functions; row-level security limits reads to the driver and host. See `supabase/migrations` for the current schema and policies.

## Live verification

To exercise Auth and database behavior against a disposable project you are authorized to modify, run:

```sh
npm run verify:shared-listings
```

The command creates and deletes temporary accounts and records. It requires `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, and server-only `SUPABASE_SERVICE_ROLE_KEY`. Never run it against production data.
