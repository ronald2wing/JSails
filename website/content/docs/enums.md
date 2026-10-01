---
title: Enums
order: 45
section: Building
---

# Enums

A column that holds one value from a closed set, such as a post's status, is a
field whose type is a union of string literals:

```ts
import { ApplicationRecord, type ModelOptions } from '@jsails/database';
import { column } from '@jsails/database/model';

export class Article extends ApplicationRecord {
  static readonly model = {
    columns: { status: column.string(10, { default: 'draft' }) },
  } satisfies ModelOptions<Article>;

  declare id: number;
  declare title: string;
  declare status: 'draft' | 'published' | 'archived';
}
```

The build reads the union and gives the column its values, so every write and
every read is held to the set on every driver. The options are needed only to
set a length or a default; without them the column is `string(255)`. A value is
stored as the string itself, with no database enum type, so adding one never
changes the column's type. Add `| null` to the union to allow `NULL`.

A value outside the set is refused before any SQL is sent, with a codec error
that never repeats the value. A row that already holds one fails when it is
read, so the set cannot drift silently. In a query, TypeScript checks the
literal:

```ts fragment
import { ApplicationRecord, defineScope } from '@jsails/database';

class Article extends ApplicationRecord {
  declare status: 'draft' | 'published' | 'archived';
}

const published = defineScope<Article>((q) => q.where({ status: 'published' }));
const open = await Article.where({ status: ['draft', 'published'] }).getMany();
const live = await Article.all().scope(published).count();
```

A spec written by hand states the values on the column:
`column.string(10, { enum: ['draft', 'published'] })`.

Input from a request is a string until something checks it. Parse it at the
boundary, for example with `z.enum(['draft', 'published', 'archived'])`.

## Changing the set

Adding a value keeps every row valid. Removing or renaming one leaves rows that
the model can no longer read; rewrite them first. A value longer than the
column's length needs a longer column, which `db:diff` shows.

## Next steps

- [Models](/docs/models): fields, options and relations.
- [Database](/docs/database): queries and scopes.
