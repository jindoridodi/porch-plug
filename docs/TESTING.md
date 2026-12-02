# Testing

Run commands from the repository root. CI uses Node.js 24.12.0 and runs type checking, unit tests, a production build, and HTTP smoke checks on Linux and Windows. Linux CI also runs the database and browser suites.

```sh
npm ci
npm run typecheck
npm run test:unit
npm run build
npm test
```

`npm test` starts a production server, checks route responses and static assets, and stops its own server. Build before running it.

Additional checks:

- `npm run test:reports:db` runs database and migration regressions in a disposable PostgreSQL container. Docker with Linux containers is required.
- `npm run test:ui` runs focused browser regressions after a production build. It requires Google Chrome and uses synthetic API responses.
- `npm run verify:shared-listings` exercises the configured Supabase project with temporary accounts and records. Use only a disposable project you are authorized to modify; the command creates and deletes data.

These checks do not replace a real-provider acceptance run or backup/restore rehearsal. See [local acceptance](LOCAL_ACCEPTANCE.md). The package scripts and CI workflow are authoritative if this guide drifts.
