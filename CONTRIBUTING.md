# Contributing to LottaBots

For security issues, follow [SECURITY.md](SECURITY.md). For other bugs, include the commit, expected behavior, a minimal reproduction and redacted logs. Use fictional teams and disposable test data.

## Local checks

Use Node 24, npm and PostgreSQL 15 or newer. If the Postgres tools are outside the paths in `scripts/local-postgres.ts`, set `PG_BIN` to the directory containing `initdb` and `pg_ctl`.

```sh
npm ci --include=dev
npm run check
npm run db:stop
```

The check covers type checking, lint, formatting, generated notifications, production builds, provider contracts and tests. Leave `TEST_DATABASE_URL` unset for an isolated local database. The test suite creates roles and schemas. Never point it at an existing team database. The checks use synthetic credentials and require no live Render or model keys.

## Changing deployment behavior

Run `node scripts/validate-blueprint.ts` to check the public Render schema. With a signed-in Render CLI, also run `render blueprints validate render.yaml` and review a fresh sync plan in your test workspace. Check the task build and start commands against the owner's release flow. Changes to the web service and Workflow must work during separate deployments.

Keep changes focused. Add tests for access boundaries, interruption and replay when changing task execution. A lost acknowledgement must never repeat an external action. Document which checks used local mocks and which used hosted services. Record sandbox IDs and verify termination for any authorized live tests.

## Dependency and asset updates

Commit `package-lock.json` with dependency changes. Run `npm audit` and the full checks. For Mermaid, regenerate the browser bundle with `npm run mermaid:generate` and test a diagram in the browser. Review [asset notices](NOTICE.md) before adding or redistributing brand assets.
