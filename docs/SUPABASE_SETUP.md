# Supabase and public charger data

## Configure Supabase

1. Copy the variables from `.env.example` into an untracked `.env.local` and fill in the values for a development or disposable project.
2. Apply every migration in [`supabase/migrations`](../supabase/migrations) in filename order using the migration tool for that project. For an existing database, check migration history and schema before applying anything; do not replay migrations to repair drift.
3. Enable Supabase Email authentication and configure its confirmation and redirect settings for the environment.
4. Keep `SUPABASE_SERVICE_ROLE_KEY` server-only. Never expose it through a `NEXT_PUBLIC_` variable or commit it.

Peer listing and reservation behavior is described in [Peer listings and reservations](SHARED_LISTINGS_RESERVATIONS.md). For local trip routing and geocoding, see the [infrastructure guide](../infra/README.md).

## Import the NREL/AFDC catalog

Set `NREL_API_KEY`, `NEXT_PUBLIC_SUPABASE_URL`, and `SUPABASE_SERVICE_ROLE_KEY`, then run:

```sh
npm run import:nrel
```

The importer loads active U.S. public stations, upserts by NREL station ID, and preserves operator pricing text without treating it as a current usable price. A successful import does not provide live charger availability.

For a shared database, use the **Refresh NREL catalog** GitHub Actions workflow or coordinate imports so only one import runs at a time. The workflow and CLI do not share a concurrency lock; pause the workflow and wait for its active run before starting a CLI import. Use a separate database for local importer tests.

The importer validates the complete response before reconciling missing records. If an upsert fails, earlier batches may already have been written; fix the cause and rerun. See `package.json` and the importer tests for the current command and validation behavior.
