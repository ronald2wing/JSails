---
title: Migrations
order: 6
section: Building
---

# Migrations

The declared models are the desired state of the database. `db:push` compares
them with the live schema and applies the difference; there is no migration
file to write and no history to replay.

```sh
jsails db:diff                          # print the plan; change nothing
jsails db:push                          # apply what is safe
jsails db:push --approve 4f1c9a0be2d37756   # apply one operation that needs approval
```

Both commands read `jsails.database.js` (or `--config <path>`), whose default
export says where the database is:

```js
// jsails.database.js
import { defineSchemaConfig } from '@jsails/database/schema';

export default defineSchemaConfig({ database: { file: 'storage/app.sqlite' } });
```

The models of `models/` come from the registry the build generated, so run the
build first. `models: [...]` adds tables declared elsewhere.

## What a push applies

Every operation in the plan is one of three kinds:

| Kind | Operations | Applied |
|------|------------|---------|
| safe | creating a table, adopting one that already matches, adding a column (a required one is added nullable), a non-unique index, a foreign key on a new table, dropping an index, loosening `NOT NULL`, changing a default | always |
| blocking | widening a column, `SET NOT NULL`, dropping the default of a `NOT NULL` column, a unique index, a foreign key on an existing table, a primary-key change, a SQLite rebuild that keeps every column | when approved |
| destructive | dropping a table or a column, narrowing a column, changing its type | when approved |

A blocking or destructive operation that was not approved is **deferred**, and
so is anything that depends on it. A deferred operation never holds up unrelated
safe work. A push exits 0 when the declared code can serve and 3 when it cannot;
see [the phases](#deploying-with-phases).

Operations that make sense only together (a foreign key replaced under its
name, or dropped so a column it joins can change type) apply as one unit, all
of them or none.

## Approving an operation

`db:diff` prints a digest for each blocking and destructive operation. The
digest covers the operation and the live table it changes, and
`--approve <digest>` (repeatable) applies that operation and no other. When the
table has changed since the digest was printed, the whole push is refused before
any change (`schema.stale_approval`).

`--approve-all` approves everything but the drop of an [orphaned
table](#plugin-owners-and-orphaned-tables). It is accepted in the `development`
and `test` environments only.

`--json` prints the `jsails.db-diff/1` or `jsails.db-push/1` document, whose
JSON Schemas ship in `@jsails/database` under `schemas/`. You own your backups: a push cannot
undo what it dropped.

## Whose tables

A push manages only the tables it created or adopted, recorded in
`jsails_schema_objects`. A table nobody declared, such as another migrator's or
one made by hand, is reported once and never altered or dropped, so Better
Auth's tables need no declaration.

A declared table that already exists and has no owner is adopted: at once when
it matches, and only with approval when it does not. So a model that happens to
take another migrator's table name never changes that table silently. Rename the
model's table instead of approving the adoption.

Declaring a table another owner holds fails with `schema.owned_by_another`.

## Concurrent pushes

A push takes a lock on the database (an advisory lock on PostgreSQL and MariaDB,
the write lock on SQLite), so two instances pushing at boot run one after the
other and the second finds nothing to do. It waits up to 60 seconds
(`--wait-lock <seconds>`) and then fails with `schema.lock_timeout`.

A push runs on a connection of its own. Behind a transaction-mode pooler, set
`DATABASE_MIGRATION_URL` to a direct connection; a push through such a pooler
stops before any change (`schema.pooled_connection`).

On SQLite a push is one transaction, and on PostgreSQL its expand phase is.
MariaDB commits each DDL statement on its own, as do PostgreSQL's later phases,
so a plan that fails part way leaves what came before it applied, and the next
push plans only what is left.

## At boot

A push after which the declared code can serve records a digest of the declared
schema. `verifySchema` compares
it with the models an app runs with, so a deploy whose push was forgotten can
stop instead of failing on its first query:

```ts
import type { JsailsDataSource } from '@jsails/database';
import { createEngine, resolveDatabaseConfig } from '@jsails/database';
import { verifySchema } from '@jsails/database/schema';

export async function checkSchema(dataSource: JsailsDataSource, root: string) {
  const engine = await createEngine(
    resolveDatabaseConfig({ file: 'storage/app.sqlite' }, { env: process.env, root }),
  );
  try {
    await verifySchema(engine, dataSource.models, { environment: 'production' });
  } finally {
    await engine.close();
  }
}
```

## Phased pushes

A push applies its plan in phases, so that a deploy never blocks the release
that is still serving, and runs the app's data migrations between them.

```ts
// jsails.database.ts, compiled to jsails.database.js
import { column, defineTable } from '@jsails/database/model';
import { defineDataMigration, defineSchemaConfig } from '@jsails/database/schema';

const Posts = defineTable({
  table: 'posts',
  columns: { title: column.string(200), slug: column.string(200) },
  indexes: [{ columns: ['slug'], unique: true }],
});

const backfillSlugs = defineDataMigration({
  name: '2026_11_backfill_post_slugs',
  async up(ctx) {
    await ctx.sql`UPDATE posts SET slug = LOWER(title) WHERE slug IS NULL`;
  },
});

export default defineSchemaConfig({ models: [Posts], dataMigrations: [backfillSlugs] });
```

### The phases

Every operation has a phase, and a push runs them in order:

| Phase | What runs there |
|-------|-----------------|
| expand | new tables and columns (a `NOT NULL` column is added nullable), widened types, loosened constraints, a column about to be dropped made nullable. One transaction on PostgreSQL. |
| online | indexes on existing tables and foreign keys: PostgreSQL `CREATE INDEX CONCURRENTLY` and `ADD CONSTRAINT … NOT VALID` then `VALIDATE`, MariaDB `ALGORITHM=INPLACE, LOCK=NONE`. A writer is never blocked by the build. |
| data | the data migrations not yet recorded, only once every expand and online operation applied. |
| contract | drops, `SET NOT NULL`, narrowing changes, a required column's dropped default, and the SQLite table rebuilds that apply them: everything the previous release may still depend on. Only once the data step ran. |

An index replaced under its name is one online operation: PostgreSQL builds
the replacement concurrently under a temporary name, drops the old index and
renames the new one; MariaDB swaps them in one in-place `ALTER TABLE`. A
concurrent build that fails (duplicate rows for a unique index, a cancelled
push) leaves an invalid index, which the next push detects, drops and rebuilds.
When MariaDB refuses the in-place form, the operation waits as
`online_unsupported` until its digest is approved, and then runs with a lock.

SQLite changes most things by copying the table. A change that both loosens
the table and takes something away is two rebuilds there: one in expand into a
table both releases can use, and one in contract from it to the declaration,
each with its own digest.

Each DDL statement that takes a table lock waits at most 5 seconds for it
(`lock_timeout`, MariaDB's `lock_wait_timeout`), so a long transaction cannot
queue every writer behind the push; a statement that times out is retried
three times with a doubling pause, then the push fails with
`schema.ddl_lock_timeout` and nothing of that statement applied. The
concurrent PostgreSQL statements wait for older transactions without a bound,
since they block no writer.

### Deploying with phases

A deploy runs the push in two steps around the rollout:

```sh
jsails db:push --release --json --wait-lock 120   # before the new release serves
# … roll out the new release …
jsails db:push --approve <digest> --json          # after the old release is gone
```

`--release` runs expand, online and the data migrations and holds every
contract operation back (reason `phase`), so the database serves both
releases. The push before the rollout needs the flag: without it, a push also
applies the contract work that is safe or approved. The one change it cannot
split, a SQLite rebuild of a table with something the planner cannot write
again (a default that is an expression, a partial index), waits too, and the
push exits 3: stop the previous release, then push without `--release`. A
column that changes to a type neither release can share (text turned number, a
plaintext column turned encrypted) is the same: only one of the two releases
can use it, so a release push that holds it back exits 3.

A push reports each waiting operation with the digest the next push accepts,
after the changes it made itself. A push exits 0 once the declared code can
serve, which is when nothing waits but contract work that code can do without,
and 3 when it cannot; add `--strict` to exit 3 whenever anything waits. The
boot check accepts a database whose push left only such work waiting, and
refuses one that is missing what the code declares.

### Data migrations

`defineDataMigration({ name, dependencies?, transactional?, up(ctx) })`
declares a forward-only change to rows. It runs once per database, recorded
by owner and name in `jsails_data_migrations`, between online and contract.
`ctx.sql` is a tagged template whose interpolations are bound parameters, and
`ctx.batches({ table, key, columns?, size? })` walks a table in key order a
batch at a time; a migration never uses models, since it must keep working
after they change. A migration runs in one transaction with its ledger row
unless `transactional: false`, which suits a long backfill and must be safe to
run again. `dependencies` name migrations of the same owner that must run
first; otherwise they run in declaration order.

An owner whose schema a push creates fresh records every migration it declares
without running it (`baselined`), since there is no old data to migrate. An
owner is fresh when it owns no table yet and none of its declared tables
exists: a push that adopts an existing table (one made before the ledger, or
restored without it) runs the migrations on its rows. A recorded migration
whose definition is later deleted is ignored. A failing migration fails the
push with `schema.data_migration_failed` and stays unrecorded.

### Plugin owners and orphaned tables

`defineSchemaConfig({ plugins })` takes the plugin instances the app uses;
each one's `schema` contribution (models, `defineTable` tables, data
migrations) is pushed under the owner `plugin:<name>`. A plugin whose models
are still TypeORM entities cannot be listed yet: the command fails with
`schema.not_a_model`, naming the owner. List a plugin there or its models in
`models`, not both, and bind its models in `database({ models })` either way.
The other commands (`db:encrypt`, `seed`, `console`, `describe`, `jsails test`)
cover the listed plugins too. Listing `plugins` makes the list complete: a table owned by a plugin that is no longer listed is
reported `orphaned` with a destructive `drop_orphaned_table` operation, which
only its own digest approves (`--approve-all` never does). Once the last such
table is dropped, the owner's ledger rows are forgotten. Without `plugins`, a
push leaves every other owner's tables alone.

In managed mode, the plugin source applies an installed plugin's own schema at
runtime with `applyOwnerSchema`, which takes the kernel's `SchemaAuthority`
and refuses without it (`schema.locked_mode`). It runs expand and online only,
never applies destructive or contract work, never adopts a table nobody owns
(`schema.table_exists`) and never touches another owner's table. Its tables are
never reported orphaned by a locked `db:push`. Removing a plugin's data is a
separate, confirmed step: `planOwnerRemoval` lists the drops with their
digests, and `removeOwnerSchema` applies the approved ones.

## Adding a required column

A `NOT NULL` column with no default has no value for the rows already there, so
a push adds it nullable and requires it later. Declare it required, with a
[data migration](#data-migrations) that fills it:

1. Push. The column is added nullable, the migration fills it, and
   `SET NOT NULL`, which is blocking, waits.
2. Deploy the code that writes it.
3. Push with the digest of `SET NOT NULL` approved.

A column with a default (`column.string(20, { default: 'draft' })`) needs none
of this.

## Renaming

The plan compares names, so a renamed field is one column dropped and another
added. Keep the physical name to rename only the property:

```ts
import { ApplicationRecord, type ModelOptions } from '@jsails/database';
import { column } from '@jsails/database/model';

export class Post extends ApplicationRecord {
  static readonly model = {
    columns: { excerpt: column.string(255, { column: 'summary' }) },
  } satisfies ModelOptions<Post>;

  declare excerpt: string;
}
```

To rename the column itself, add the new one, copy the rows, move the code over,
and approve the drop last, or rename it in the database with SQL in the same
deploy. `table: 'posts'` does the same for a renamed class.

## Tests

`jsails test` reconciles a test database before it runs the suite, and only a
test database: the name the server reports must be a test name (`app_test`,
`storage/app_test.sqlite`) and the database must carry the marker the command
wrote when it created it or found it empty. Recreate an older test database
empty once. `createTestDataSource` marks and empties its own databases; see
[Testing](/docs/database#testing).

## Package tables not on the data layer yet

When the config or a plugin declares [legacy
entities](/docs/database#package-tables-not-on-the-data-layer-yet), both
commands run a second phase over exactly those tables after the first:

- The phase plans only the entities' own tables and never drops one.
- Its plan is all or nothing: a destructive operation applies only with
  `--allow-destructive`, which concerns this phase alone.
- `db:diff --sql` prints its SQL.
- It has no phases. Under `--release` it applies its plan only when the previous
  release survives all of it (new tables, optional columns, indexes that are not
  unique); anything else leaves the plan unapplied and the push exits 3.
  `--allow-destructive` is refused beside `--release`.
- `--app-config <path>` says which app config's plugins contribute entities.

A `dataMigrations` named export of `jsails.database.js` runs after this phase on
every push, in dependency order, each in a transaction of its own. Nothing
records that one ran, so each must be idempotent, and `down` is never called.
It is an object; the `dataMigrations` list of `defineSchemaConfig`
([above](#data-migrations)) is separate:

```js
// jsails.database.js
import { defineSchemaConfig } from '@jsails/database/schema';
import { notificationEntities } from '@jsails/notifications/database';
import { defineLegacyDataMigration } from 'jsails';
import { legacyEntities } from 'jsails/database';

export const dataMigrations = {
  clear_empty_types: defineLegacyDataMigration({
    name: 'clear_empty_types',
    async up(ctx) {
      await ctx.queryRunner.query("DELETE FROM jsails_notifications WHERE type = ''");
    },
    async down() {},
  }),
};

export default defineSchemaConfig({
  database: { file: 'storage/app.sqlite' },
  legacyEntities: legacyEntities([...notificationEntities]),
});
```

Without legacy entities, these flags and that export are refused rather than
ignored.

## Next steps

- [Models](/docs/models): what a model declares.
- [Database](/docs/database): queries, transactions and testing.
- [CLI](/docs/cli): `db:push`, `db:diff` and `db:encrypt`.
