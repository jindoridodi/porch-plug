# Local acceptance and recovery

Use a disposable Supabase project or local instance. Do not run acceptance writes or recovery rehearsals against the only copy of useful data. Record the commit, date, environment, command results, and non-sensitive observations; never record credentials, tokens, or private addresses.

## Acceptance path

1. Install from the lockfile and run the checks in [Testing](TESTING.md). Use the project's supported Node version from CI.
2. Apply migrations in `supabase/migrations` in filename order. For an existing database, compare its migration history and schema first; do not replay or rename migrations to force them through.
3. Configure environment variables from `.env.example`. Set up routing/geocoding as described in the [infrastructure guide](../infra/README.md), and import the public charger catalog using [Supabase setup](SUPABASE_SETUP.md).
4. Create two disposable accounts and use separate browser profiles. As account A, save a vehicle and favorite, then publish a peer listing. As account B, verify the listing is discoverable at an approximate public location and that A's private account data is not visible.
5. Check a shared cost comparison, then plan a route that requires charging. Record the inputs and verify the displayed route, stop, reserve, assumptions, and failure state. Use real providers for acceptance evidence; fixture-backed tests do not prove provider coverage.
6. Verify that account B and an anonymous caller cannot change A's listing. Exercise reservation creation, participant visibility, cancellation, and slot reuse if those flows are part of the release.
7. Record the provider, data source freshness, geographic coverage, and known limits. A successful local or synthetic run does not establish production readiness.

## Recovery rehearsal

Before changing a database that contains data worth keeping, stop writes and imports, record the application commit and migration history, and take a provider-supported backup that includes the required database and Auth data. Store it outside the repository.

Restore the backup into a separate disposable instance using the provider's documented procedure. Verify migration history, sign-in, representative account data, peer listing privacy, and the acceptance path. Keep the source and backup intact until recovery succeeds. Database migrations are not automatically reversed by rolling back application code, and database backups may not include object storage.

For a failed release, stop writes/imports and assess schema compatibility before rolling back application code. Resume service only after account access, discovery, quotes, and trip planning work against the selected recovery point. Record the recovery point and any lost changes without secrets.
