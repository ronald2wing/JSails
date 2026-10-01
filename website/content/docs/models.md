---
title: Models
order: 7
section: Building
---

# Models

A model is an exported class in `models/` that extends `ApplicationRecord` and
declares the shape of its records. The build reads the fields, derives the
table, columns, relations and foreign keys from them, and lists the model in a
generated registry; there is no decorator, no entity list and no registration
call to write.

```ts
// models/post.ts
import { ApplicationRecord, type ModelOptions, type Relation } from '@jsails/database';
import { column } from '@jsails/database/model';

export class Post extends ApplicationRecord {
  static readonly model = {
    columns: { body: column.text() },
    indexes: [{ columns: ['slug'], unique: true }],
    relations: { comments: { dependent: 'destroy' } },
  } satisfies ModelOptions<Post>;

  declare id: number;
  declare title: string;
  declare slug: string;
  declare body: string;
  declare status: 'draft' | 'live';
  declare publishedAt: Date | null;
  declare comments: Relation<Comment[]>;
}

// models/comment.ts
export class Comment extends ApplicationRecord {
  declare id: number;
  declare text: string;
  declare postId: number;
  declare post: Relation<Post>;
}
```

The fields must be `declare` fields. They are types only and hold no value of
their own, so a class field initializer cannot overwrite what the data layer
loaded.

## What the fields mean

| Field                          | Column                                                        |
| ------------------------------ | ------------------------------------------------------------- |
| `id: number`                   | The generated key. Every model has one, declared or not.      |
| `string`                       | `string(255)`                                                 |
| `'draft' \| 'live'`            | `string(255)` that accepts only those values                  |
| `number`                       | `integer`                                                     |
| `bigint`                       | `bigint`                                                      |
| `boolean`                      | `boolean`                                                     |
| `Date`                         | `timestamp`, to the millisecond on every driver                |
| `Uint8Array`                   | `binary`                                                      |
| `T \| null`                    | The same column, nullable. Columns are `NOT NULL` otherwise.  |
| `Relation<Author>`             | `belongsTo`: this table holds `author_id`                     |
| `Relation<Author \| null>`     | `belongsTo` with a nullable key                               |
| `Relation<Comment[]>`          | `hasMany`, through the relation on `Comment` named after this model |

The table is the class name in snake_case (`BlogPost` is `blog_post`) and a
column is its field in snake_case (`publishedAt` is `published_at`). A
`belongsTo` creates its key column, its foreign key and an index on it. Declare
the key field as well (`postId: number`) to read and set it on a record; it
is the relation's column, not another one.

A field the rules do not cover (an array, an object, an alias the build cannot
read) fails `jsails build` with a positioned `file:line:column`
diagnostic until the options name it. Nothing is guessed, and nothing is left
out silently, so `db:push` never sees a schema missing a column.

## Options

Whatever the field types do not say goes into `static readonly model`. Writing
it with `satisfies ModelOptions<Post>` checks every name against the class.

| Option        | Meaning                                                                        |
| ------------- | ------------------------------------------------------------------------------ |
| `table`, `name` | The table, and the name polymorphic columns store.                           |
| `columns`     | Columns by property, built with `column.*`.                                     |
| `primaryKey`  | The key properties, when the key is not `id`.                                   |
| `relations`   | Extends an inferred relation, or (with a `kind`) declares one whole.            |
| `indexes`     | `{ columns, unique?, name? }`, in key order.                                    |
| `tenant`      | The tenant property; see [Tenancy](/docs/tenancy#tenant-scoped-models).         |
| `lockVersion` | `true` adds the `lockVersion` column of optimistic locking.                     |
| `attachments` | Named files per record.                                                         |
| `hooks`, `validate` | What runs around a record write (below).                                  |

A column in the options keeps the nullability and the allowed values its field
states, whether or not a column can be inferred from the field's type: with
`declare tags: string[] | null`, `tags: column.json()` is nullable.

The column types are portable: each means the same thing on SQLite, MariaDB and
PostgreSQL.

```ts
import { column, defineTable } from '@jsails/database/model';

export const invoices = defineTable({
  table: 'invoices',
  columns: {
    number: column.string(40),
    note: column.text({ nullable: true }),
    total: column.decimal(12, 2),
    paid: column.boolean({ default: false }),
    issuedOn: column.date(),
    createdAt: column.timestamp({ default: { now: true } }),
    lines: column.json(),
    reference: column.uuid(),
  },
  indexes: [{ columns: ['number'], unique: true }],
});
```

`defineTable` declares a table with no class, such as a link table; its rows are
plain objects. An exported `defineTable` in `models/` is registered like a
model.

## Structured values in a JSON column

A structured value has one contract for validation, JSON Schema and storage.
Type the field with `DataValue` and give the column the contract:

```ts
import { ApplicationRecord, type ModelOptions } from '@jsails/database';
import { column } from '@jsails/database/model';
import { defineData, type DataValue } from 'jsails/data';
import { z } from 'jsails/zod';

export const Preferences = defineData({
  name: 'Preferences',
  properties: {
    theme: z.enum(['light', 'dark']),
    density: z.enum(['comfortable', 'compact']),
  },
});

export class Account extends ApplicationRecord {
  static readonly model = {
    columns: { preferences: column.json({ data: Preferences }) },
  } satisfies ModelOptions<Account>;

  declare email: string;
  declare preferences: DataValue<typeof Preferences>;
}
```

Every value written is parsed through the contract, and every value read is
checked against it. See [Data Contracts](/docs/data-contracts).

## Relations

```ts
import { ApplicationRecord, type ModelOptions, type Relation } from '@jsails/database';

export class Author extends ApplicationRecord {
  static readonly model = {
    relations: {
      // A one-to-one inverse: the profile holds the key.
      profile: { kind: 'hasOne', target: () => Profile, inverse: 'author' },
    },
  } satisfies ModelOptions<Author>;

  declare name: string;
  declare profile: Relation<Profile | null>;
}

export class Profile extends ApplicationRecord {
  static readonly model = {
    relations: { author: { onDelete: 'cascade' } },
    indexes: [{ columns: ['authorId'], unique: true }],
  } satisfies ModelOptions<Profile>;

  declare bio: string;
  declare authorId: number;
  declare author: Relation<Author>;
}
```

- `belongsTo` takes `foreignKey`, `onDelete` (`cascade`, `set null`,
  `restrict`), `index: false`, `counterCache` (the integer property on the
  target that counts this model's rows), `touch` (the timestamp property on the
  target set when this row is written) and `autosave`.
- `hasMany` and `hasOne` take `inverse` (the `belongsTo` on the target),
  `dependent` (`destroy` or `nullify`) and `autosave`. Either can go `through`
  another relation of the model to a `source` on its target, which is how a
  many-to-many is written.
- A polymorphic owner is `{ kind: 'belongsTo', polymorphic: true }`. It stores
  `<relation>Type` and `<relation>Id` and has no foreign key in the database.
- A self-referential `hasMany` must state its `inverse`.

Counter caches, `touch` and dependents are part of the write. They apply to
set writes (`updateAll`, `deleteAll`, `insertAll`) as well as to `save()` and
`destroy()`.

A relation has no value until it is loaded, and the type says so: reading
through `post.comments` compiles only on a record a query loaded it for. See
[Loading relations](/docs/database#loading-relations).

## Hooks and validation

```ts
import { ApplicationRecord, type ModelOptions } from '@jsails/database';
import { z } from 'jsails/zod';

export class Member extends ApplicationRecord {
  static readonly model = {
    validate: z.object({
      email: z.email('A valid email address is required.'),
      name: z.string().min(1, 'Name is required.'),
    }),
    hooks: {
      beforeSave({ record }) {
        record.email = record.email.trim().toLowerCase();
      },
      afterCommit({ record, operation }) {
        console.info('member', operation, record.id);
      },
    },
  } satisfies ModelOptions<Member>;

  declare id: number;
  declare email: string;
  declare name: string;
}
```

A hook receives the record, the operation, the changed columns as
`[before, after]` pairs, and the transaction. The order of a save is
`beforeSave`, `beforeInsert` or `beforeUpdate`, validation, the write and its
declared effects, `afterInsert` or `afterUpdate`, `afterSave`. A delete runs
`beforeDelete` and `afterDelete`. `afterCommit` runs once the outermost
transaction has committed and never when it rolls back. A hook that throws
fails the write and rolls it back.

`validate` takes any schema with a synchronous `safeParse`. A failure throws
`record.invalid`, which a boundary answers with 422; its issues carry the path,
a rule code and the message the schema's author wrote, never the value.

Hooks and validation belong to record writes. A set write on a model with hooks
must say that it skips them (`{ skipHooks: true }`). Nothing validates on load:
refusing old rows at read time turns a data-quality problem into an outage.

## Encrypted columns

A column is encrypted by its declaration, and every write path seals it:

```ts
import { ApplicationRecord, type ModelOptions } from '@jsails/database';
import { column } from '@jsails/database/model';

export class Patient extends ApplicationRecord {
  static readonly model = {
    columns: { notes: column.text({ encrypted: { mode: 'random' } }) },
  } satisfies ModelOptions<Patient>;

  declare name: string;
  declare notes: string;
}
```

See [Encryption](/docs/encryption) for the modes, the keyring and rotation.

## The generated registry

The build generates the model registry, a module that imports every model
module and passes each class, with what the build read from its fields, to
`defineAppModel`. It exists only in the build (`dist/`), never as a source
file. The application manifest names the registry, and the `database()` plugin and the schema commands load it from the
manifest, so a model needs no entry in a config. Two modules that declare one
model name fail the build, which names both files, and so does a relation to a
class that is not a model of `models/`.

A class can also be attached to a spec by hand, with `defineModel(Class, spec)`
from `@jsails/database/model`. It is the same declaration with every column
stated, and the form for a package that ships tables, which has no build step
reading its models:

```ts
import { ApplicationRecord } from '@jsails/database';
import { column, defineModel } from '@jsails/database/model';

export class AuditEntry extends ApplicationRecord {
  declare id: number;
  declare action: string;
  declare at: Date;
}

defineModel(AuditEntry, {
  table: 'audit_entries',
  columns: { action: column.string(80), at: column.timestamp() },
});
```

## Next steps

- [Database](/docs/database): the plugin, queries, relations and transactions.
- [Migrations](/docs/migrations): how the declared models reach the database.
- [Tenancy](/docs/tenancy): models that belong to a tenant.
