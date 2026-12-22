# Tenant schema 18 fixture

`tenant-v18.sql` is a schema-only PostgreSQL 15 dump created by the actual migration code from commit `c87e9f3` (main before people conversations). It includes the original table definitions, functions, row-security policies, and runtime grants. It contains no user data or credentials.

`__TENANT_SCHEMA__` and `__RUNTIME_ROLE__` replace the disposable schema and runtime role used to capture it. The psql `\restrict` guard lines were removed so the test can apply the dump as one statement batch.

Keep this fixture frozen. Regenerating it from the current migration would remove the old-to-new compatibility coverage.
