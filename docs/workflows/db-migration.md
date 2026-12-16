# Workflow: database migration

Change the schema without stopping replication to the local mirror.

## Inputs

- The schema change in `packages/db/src/schema.ts`
- Access to both databases: the primary (`DATABASE_URL`) and the local mirror (`DATABASE_URL_FALLBACK`)
- Background: section 4.8 of [HOW_TO_MIGRATE_N_SYNC_DB.md](../operations/HOW_TO_MIGRATE_N_SYNC_DB.md)

## Steps

### 1. Write the migration (development machine)

```bash
pnpm db:generate
pnpm db:migrate        # development database
pnpm typecheck && pnpm test:api
```

Read the generated SQL in `packages/db/drizzle/`. Commit it together with the schema change.

The test databases need the migration too, including the extra ones used by the mirror integration tests. Point `DATABASE_URL` at each and run `pnpm db:migrate`.

### 2. Choose the order

Replication copies rows, not schema. The mirror must always be able to accept every column the primary sends.

| Change | Order |
|---|---|
| Add a table or column | mirror, then primary, then cold database |
| Drop a table or column | primary, then mirror, then cold database |

### 3. Apply it (server)

Pull the code first. For an addition:

```bash
pnpm db:migrate --fallback    # mirror
pnpm db:migrate               # primary
```

`pnpm db:migrate --fallback` automatically uses `DATABASE_URL_FALLBACK_ADMIN` when present in `.env`, otherwise it falls back to `DATABASE_URL_FALLBACK`.

If the mirror step fails with `permission denied`, the application role has no DDL rights. Run it as the database owner:

```bash
DATABASE_URL_FALLBACK='<owner connection string>' pnpm db:migrate --fallback
```

Then check that the application role can still read and write what changed (section 4.3 of the guide above).

### 4. New tables only

A new table needs a primary key and an entry in `SYNC_PLAN` (`packages/db/src/sync-plan.ts`), then:

```sql
-- on the primary
ALTER PUBLICATION morphic_mirror ADD TABLE public.<new_table>;
-- on the mirror, as a superuser
ALTER SUBSCRIPTION morphic_mirror REFRESH PUBLICATION;
```

When a new table's rows are seeded by the migration itself, the rows already exist on both the
mirror and the primary (because the migration runs on both). Copying them again would duplicate
them, so refresh the publication without copying initial data:

```sql
ALTER SUBSCRIPTION morphic_mirror REFRESH PUBLICATION WITH (copy_data = false);
```

### 5. Deploy

Build and restart the API after both databases have the change.

## Output

Primary and mirror share the same schema, and replication is running.

## Check

```bash
pnpm db:mirror-verify
```

The verdict is `MATCH`, and the API startup log shows `migrations=match` and `lagBytes=0`. Tables excluded from replication (`MIRROR_EXCLUDED_TABLES`) show as drift; that is expected.

## Common failures

| Message | Cause | Fix |
|---|---|---|
| `column ... already exists` | The column is there but the migration is not recorded in `drizzle.__drizzle_migrations` | Compare the schema with the migration file before recording it by hand |
| `column ... does not exist` in replication or mirror tests | One database was not migrated | Run the migration on that database |
