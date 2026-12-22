# Tenant schema 16 fixture

`tenant-v16.sql` is a schema-only PostgreSQL 15 dump created by the actual migration code from commit `69c5580` (the main branch before multiplayer). It includes the original table definitions, functions, row-security policies, and runtime grants. It contains no user data or credentials.

`__TENANT_SCHEMA__` and `__RUNTIME_ROLE__` replace the disposable schema and runtime role used to capture it. The test supplies validated generated identifiers, seeds schema metadata and ownership, and inserts synthetic personal data before applying the current migration.

Keep this fixture frozen. Regenerating it from the current migration would remove the old-to-new compatibility coverage. The independent rehearsal also opened and populated the database using the old runtime before upgrading it.
