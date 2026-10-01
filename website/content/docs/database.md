---
title: Database
order: 5
section: Building
---

# Database

`@jsails/database` is the data layer: [models](/docs/models), queries,
transactions, the schema commands and the testing tools, on SQLite, MariaDB
(10.6 or newer) and PostgreSQL (14 or newer). Every driver answers a query the
same way. MySQL is not supported.

```sh
npm install @jsails/database
npm install mysql2   # MariaDB
npm install pg       # PostgreSQL
```

SQLite runs on Node's own `node:sqlite` and needs no package.

## Connecting

The database is declared once, in `jsails.database.js`, and handed to the
`database()` plugin:

```js
// jsails.database.js
import { defineSchemaConfig } from '@jsails/database/schema';

export const connection = { file: 'storage/app.sqlite' };

export default defineSchemaConfig({ database: connection });
```

```ts fragment
// jsails.app.js
import { database } from '@jsails/database';

const connection = { file: 'storage/app.sqlite' };

export default {
  plugins: { use: [database(connection)] },
};
```

The connection is a `file`, the fields of a server (`dialect`, `host`, `port`,
`user`, `database`, `ssl`), or a `url` without a password. Secrets come from the
environment only:

| Variable                 | Meaning                                                              |
| ------------------------ | -------------------------------------------------------------------- |
| `DATABASE_URL`           | The whole connection. It wins over the options.                      |
| `DATABASE_PASSWORD`      | The password of a connection given as fields.                        |
| `DATABASE_MIGRATION_URL` | The connection schema changes run on, past a transaction pooler.     |
| `JSAILS_ENCRYPTION_KEYS` | The keyring of [encrypted columns](/docs/encryption).                |

`pool: { max }`, `acquireTimeoutMs`, `statementTimeoutMs`, `connectTimeoutMs`
and `busyTimeoutMs` (SQLite) set the limits. An unknown option is refused by
name, so a misspelled one cannot be ignored.

The models of `models/` are bound without being listed. `models: () => [...]`
adds others. The kernel owns the data source: a plugin that declares
`requires: [databaseToken]` gets its handle, opening it binds the models, nothing
connects until the first statement, and it closes after the last cleanup.

```ts
import { databaseToken } from '@jsails/database';
import { definePlugin } from 'jsails/kernel';

export const reports = definePlugin({
  name: 'reports',
  requires: [databaseToken],
  setup({ services }) {
    const handle = services.get(databaseToken);
    return async () => {
      const dataSource = await handle.get();
      await dataSource.transaction(async () => {});
    };
  },
});
```

## Records

```ts fragment
const created = await Post.create({ title: 'Hello', body: 'First', authorId: 1 });

const found = await Post.find(created.id); // throws record.not_found
const maybe = await Post.findBy({ title: 'Hello' }); // Post | null

found.title = 'Renamed';
found.changed(); // ['title']
await found.save(); // updates only the changed columns
await found.reload();
await found.destroy();
```

`build(values)` makes an unsaved record. `save()` inserts it, or updates the
changed columns by the key it was loaded with. With `lockVersion: true` a save
requires the version it loaded. A record whose row is gone, or whose version
moved, throws `record.stale_record`; it never reports success over a row it did
not write.

## Queries

`Post.where(...)` and `Post.all()` start a query, and `query(model)` starts one
of any model or table. A query is immutable, so sharing it or running it twice
leaks nothing from one use to the next.

```ts fragment
import { Q } from '@jsails/database';

const recent = Post.where({ published: true })
  .where({ createdAt: { gte: new Date('2026-01-01') } })
  .orderBy({ column: 'createdAt', direction: 'desc' })
  .limit(20);

const posts = await recent.getMany();
const total = await Post.where({ authorId: 1 }).count();
const titles = await Post.where({ id: [1, 2, 3] }).pluck('title');
const rows = await Post.all().select('id', 'title').getMany(); // frozen plain rows

const found = await Post.where(
  Q.or<Post>({ title: { like: 'Draft%' } }, Q.not({ published: true })),
).getMany();
```

- A condition is a value, `null`, a list (`IN`), or operators: `eq`, `ne`, `lt`,
  `lte`, `gt`, `gte`, `in`, `notIn`, and `like` and `notLike` on strings. `Q.and`,
  `Q.or` and `Q.not` combine conditions. Every value is a bound parameter.
- A column that does not exist fails where it is written, and so does a value
  its type does not accept. An `undefined` value is refused rather than
  dropped, so a missing input cannot widen a query.
- `getMany`, `getOne`, `count`, `exists` and `pluck` read. `lock()` reads for
  update inside a transaction.
- `updateAll(set)` and `deleteAll()` are one statement each, with the model's
  effects, and return the rows they matched. A query with `limit`, `offset`,
  `lock` or `select` is refused there.
- `insertAll(rows)` inserts many rows in as few statements as the driver
  allows, in one transaction. With `{ onConflict: { target, update } }` it is an
  upsert; see [Upserts](#upserts).
- `getPairs(relation, filter?)` reads each matching row with each row of a
  relation that matches, or `null`, in one statement, as frozen plain rows.

`like` takes a raw pattern, so `%` and `_` in it are wildcards. Escape text that
came from a user, or search it another way.

There is no query builder to fall into. For SQL the query API does not write,
see [Raw SQL](#raw-sql).

### Upserts

`insertAll(rows, { onConflict: { target, update } })` inserts each row, or, when
a row with the same `target` is stored, sets its `update` columns to the given
values. It is one statement per batch, and concurrent first writes converge on
one row:

```ts
import { ApplicationRecord, type ModelOptions } from '@jsails/database';

export class Visit extends ApplicationRecord {
  static readonly model = {
    indexes: [{ columns: ['page', 'day'], unique: true }],
  } satisfies ModelOptions<Visit>;

  declare id: number;
  declare page: string;
  declare day: string;
  declare total: number;
}

export async function recordTotal(page: string, day: string, total: number): Promise<void> {
  await Visit.insertAll([{ page, day, total }], {
    onConflict: { target: ['page', 'day'], update: ['total'] },
  });
}
```

`target` is a unique index or the primary key, and every row states it.
`affected` is the number of rows given. MariaDB resolves a conflict on any
unique key and the other drivers on the target only, so an upsert they would not
agree on is refused before it runs (`query.unsupported_upsert`): a model with
another unique key the rows could collide on, a `lockVersion` model, a repeated
target within one call, and an update of a target column or of a foreign key
with a counter cache. Hooks of inserts or updates need `{ skipHooks: true }`, as
in any set write, and a live query sees one invalidation of the table.

### Scopes

A scope is a function from a query to a query:

```ts fragment
import { defineScope } from '@jsails/database';

const published = defineScope<Post>((q) => q.where({ published: true }));
const by = defineScope<Post, [authorId: number]>((q, authorId) => q.where({ authorId }));

const posts = await Post.all().scope(published).scope(by, 1).getMany();
```

### Walking many rows

`findEach` and `inBatches` read in the query's order with the key as tiebreak,
one statement per batch, each continuing after the last row read. The cost of a
batch does not grow along the walk.

```ts fragment
await Post.where({ published: false }).findEach(
  async (draft) => {
    await draft.destroy();
  },
  { batchSize: 500 },
);
```

## Loading relations

A relation is loaded by asking for it, with one statement per level:

```ts
import { ApplicationRecord, loadRelation, relationCount, type Relation } from '@jsails/database';

export class Article extends ApplicationRecord {
  declare id: number;
  declare title: string;
  declare notes: Relation<Note[]>;
}

export class Note extends ApplicationRecord {
  declare id: number;
  declare approved: boolean;
  declare article: Relation<Article>;
}

export async function page() {
  const articles = await Article.all()
    .whereHas<Note>('notes', { approved: true })
    .includes({ notes: { where: { approved: true }, order: 'id', limit: 3 } })
    .getMany();
  articles[0]?.notes[0]?.approved; // compiles: the query loaded it

  const plain = await Article.all().getMany();
  await loadRelation(Article, plain, 'notes');
  return relationCount(Article, plain, 'notes'); // per article
}
```

`whereHas(relation, filter?)` keeps the rows with a match, and
`has(relation, '>=', 3)` compares the count. `limit` inside `includes` is per
parent. Reading a relation nothing loaded throws; there is no lazy loading, so
a loop never turns into a query per row.

## Transactions

```ts fragment
import { transaction } from '@jsails/database';
import type { JsailsDataSource } from '@jsails/database';

declare const dataSource: JsailsDataSource;

await transaction(
  dataSource,
  async (tx) => {
    const author = await User.create({ email: 'ada@example.com', name: 'Ada' });
    await Post.create({ authorId: author.id, title: 'Hello', body: '' });
    tx.afterCommit(() => console.info('written'));
  },
  { isolation: 'serializable', retry: { attempts: 3 }, timeoutMs: 5_000 },
);
```

- Everything the body runs joins the transaction, including work in promises it
  starts. It commits when the body fulfils and rolls back when it rejects,
  rejecting with the same failure.
- A nested `transaction()` is a savepoint: its failure undoes its own writes and
  leaves the enclosing transaction usable.
- After a failed statement the frame it ran in refuses further statements
  (`transaction.aborted`) and rolls back, on every driver. Recover from an
  expected failure by trying it in a nested `transaction()`.
- `afterCommit` callbacks run after the outermost commit, one at a time, and
  `afterRollback` callbacks once the work is undone.
- `retry` runs the body again on a deadlock, a serialization failure, a lock
  timeout or a busy SQLite file. `isolation`, `readOnly`, `retry` and
  `timeoutMs` belong to the outermost call.
- `enclosingTransaction(Model)` is the open transaction the calling context runs
  in, or `undefined`. Code that caches what it reads needs it: inside one, read
  past the cache, and drop the cached value in its `afterEnd(callback)`, which
  runs with `'committed'` or `'rolled_back'` once the work is final.
- Work that outlives the body fails with `transaction.closed` instead of writing
  outside the transaction. `detached(fn)` runs work that must commit on its own.

SQLite allows one writer at a time. Writers queue in arrival order, and reads
outside a transaction see the last commit without waiting for the writer.

### Database errors

A failed statement throws a `DatabaseError` whose `code` means the same on every
driver: `unique_violation`, `foreign_key_violation`, `not_null_violation`,
`deadlock`, `statement_timeout` and so on. `isDatabaseError(error)` recognizes
one. The message never carries SQL, values or credentials.

```ts fragment
import { isDatabaseError } from '@jsails/database';

try {
  await User.create({ email: 'ada@example.com', name: 'Ada' });
} catch (error) {
  if (!isDatabaseError(error) || error.code !== 'unique_violation') throw error;
}
```

A check that looks for a duplicate before inserting can still lose to a
concurrent writer, so a unique index and this catch are the check.

## Raw SQL

`unguarded(dataSource)` runs SQL the query API does not write. An interpolated
value is always a bound parameter. Nothing on this path applies the tenant
scope, hooks, encryption or effects, which is what the name says.

```ts
import type { JsailsDataSource } from '@jsails/database';
import { unguarded } from '@jsails/database/unguarded';

export function busiestDay(dataSource: JsailsDataSource, since: string) {
  return unguarded(dataSource).sql`
    SELECT day, COUNT(*) AS total FROM visits WHERE day >= ${since}
    GROUP BY day ORDER BY total DESC LIMIT 1`;
}
```

It joins the transaction it runs in.

## Testing

`@jsails/database/testing` gives a test a database of its own, with the models'
tables in place:

```ts
import { ApplicationRecord } from '@jsails/database';
import { column, defineModel } from '@jsails/database/model';
import { createTestDataSource, defineFactory, transactionalTests } from '@jsails/database/testing';
import assert from 'node:assert/strict';

class Task extends ApplicationRecord {
  declare id: number;
  declare title: string;
}
defineModel(Task, { table: 'tasks', columns: { title: column.string(200) } });

const dataSource = await createTestDataSource([Task]);
const tasks = defineFactory(Task, (n) => ({ title: `task ${n}` }));
const { it } = transactionalTests(dataSource);

it('starts empty', async () => {
  await tasks.createList(3);
  assert.equal(await Task.all().count(), 3);
});
```

Each test runs in a transaction that always rolls back. A test that needs real
commits says so (`{ commits: true }`). `countStatements` states a statement
budget, and `loadFixtures` writes named rows. See [Testing](/docs/testing).

### Seeders

`jsails seed` runs the seeders of `jsails.seed.js`, in order, each in a
transaction of its own:

```ts fragment
// jsails.seed.js
import { defineSchemaConfig } from '@jsails/database/schema';
import { defineSeeder } from '@jsails/database/testing';

const database = defineSchemaConfig({ database: { file: 'storage/app.sqlite' } });

export default {
  database,
  seeders: [
    defineSeeder('users', async () => {
      await User.create({ email: 'ada@example.com', name: 'Ada' });
    }),
  ],
};
```

### Read-only data

`FileDataSource.open({ models: [{ model, rows }] })` is a read-only, in-memory
data source for demos and previews. It loads the rows (or a JSON `file`) and
then refuses every write.

## Package tables not on the data layer yet

The tables of `@jsails/blog`, `@jsails/media`, `@jsails/notifications`, the
failed-job store and attachments are still TypeORM entities. An application that
uses one declares its entities once, with `legacyEntities`, and hands the set to
the plugin and to the schema config:

```ts
// jsails.database.js
import { database } from '@jsails/database';
import { defineSchemaConfig } from '@jsails/database/schema';
import { mediaEntities } from '@jsails/media';
import { legacyEntities } from 'jsails/database';

const connection = { file: 'storage/app.sqlite' };

export const legacy = legacyEntities([...mediaEntities]);
export const databasePlugin = database({ ...connection, legacyEntities: legacy });

export default defineSchemaConfig({ database: connection, legacyEntities: legacy });
```

The plugin attaches the set when it is set up. From then on `legacy.getDataSource()`
is an initialized data source, the entities' statics work, and nothing has
connected: the first statement does. A store that takes a data source lazily is
given `legacy.getDataSource`; one that takes the data source itself is built in the
`setup` of a plugin that requires `legacyEntitiesToken` (`jsails/database`). Before
the plugin is set up, and after the application closed,
`getDataSource()` fails with `legacy_entities.not_attached`.

Their statements run on the data layer's own connections and join its
transactions, in both directions and at any nesting. `afterCommit` and
`afterRollback` callbacks wait for the outermost transaction, whichever side
opened it. A process that runs no plugin opens a set of its own with
`openLegacyEntities` (`@jsails/database/schema`). The set
accepts the entities of those packages only (`legacy_entities.table_not_allowed`
otherwise): an application model extends `ApplicationRecord`. The entry goes
away as each package moves.

Two surfaces still take a TypeORM entity and no application model: the
[API resource](/docs/api-resources) model store and
[live publications](/docs/live). A live publication of rows written inside a
data-layer transaction is sent after that transaction commits.

## Next steps

- [Migrations](/docs/migrations): `db:push`, `db:diff` and approval.
- [Models](/docs/models): declaring models.
