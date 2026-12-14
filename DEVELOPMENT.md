# MY-PRIME development workflow

## Fast deployment gate

Railway builds the production service from `main`. The build runs `npm run check` before a new release can become live. This check uses Node's built-in test runner and covers:

- JavaScript syntax in the server and service worker;
- parsing every inline browser script;
- critical app/authentication entry points;
- restoring a saved session after a page reload;
- keeping API requests outside the service-worker cache;
- required API routes and basic access-control safeguards;
- keeping the offline fallback separate from the online app;
- avoiding destructive database initialization.

A failed check blocks that deployment before it replaces the live version.

## Integration tests

`npm run test:integration` requires a dedicated local PostgreSQL database whose name ends in `_test`. The test deliberately refuses remote or non-test databases. Never point it at production.

`npm test` runs both static and integration tests and therefore requires that isolated test database to be available.

## Release verification

After a Git push, verify the newest Railway deployment reaches `SUCCESS`, then check the public `/health` endpoint. Railway's health check is configured to use `/health`; a failed health check prevents an unhealthy release from being treated as ready.

If a release fails, inspect its build/deploy logs and use Railway's deployment rollback to return to the last known-good release. Do not repeatedly push speculative fixes.

## Speed rules

- Keep the production build gate fast and deterministic.
- Run integration tests only against an isolated test database.
- Change related files in one commit to avoid unnecessary duplicate builds.
- Let Railway handle build caching and automatic deployment from `main`.
- Do not introduce extra services or external CI runners for routine checks.
