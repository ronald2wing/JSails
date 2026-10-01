---
title: Data Contracts
order: 31
section: Reference
---

# Data Contracts

`jsails/data` is a small, human-first contract for structured data. A contract
names a shape once and then serves three jobs without a class, constructor, or
serializer:

- **Validation** — `contract.schema.parse(value)` returns a plain object.
- **JSON Schema** — `contract.jsonSchema` (input) and
  `contract.outputJsonSchema` (output) describe the same shape for AI tools,
  editors, or an API response.
- **Model columns** — `column.json({ data: Contract })` stores the value in a `json`
  column and validates it on every insert and update.

The parsed value is always a plain object. There is no `toJSON`, no `fromArray`,
and no framework-owned instance. Zod owns parsing; `JSON.stringify` owns
serialization.

## Defining a contract

```ts
import { defineData } from 'jsails/data';
import { z } from 'jsails/zod';

export const Preferences = defineData({
  name: 'Preferences',
  description: 'Display preferences for one account.',
  properties: {
    theme: z.enum(['light', 'dark']).describe('The active theme.'),
    density: z.enum(['comfortable', 'compact']).default('comfortable'),
  },
});
```

`properties` is an ordinary object of Zod schemas. `defineData` builds a strict
object schema internally, so a contract rejects unknown keys. `name` is required
and is also the default AI tool name; `description` is optional and becomes the
JSON Schema and AI tool description.

| Member | Type | Meaning |
| --- | --- | --- |
| `name` | `string` | Stable contract name. |
| `description` | `string \| undefined` | Human description. |
| `properties` | `ZodRawShape` | Field schemas, in declaration order. |
| `schema` | `ZodObject` | The generated strict object schema. |
| `jsonSchema` | `object` | Lazy input JSON Schema (`io: 'input'`). |
| `outputJsonSchema` | `object` | Lazy output JSON Schema (`io: 'output'`). |

Validation is explicit:

```ts
const preferences = Preferences.schema.parse(input); // typed plain object
```

`defineData` never throws for invalid *data* — that belongs to `parse` — and
throws a value-free `DataContractError` (`code: 'invalid_contract'`) only for a
malformed contract. JSON Schema generation is lazy: an unrepresentable schema
fails at first access with a value-free error, not at module load.

### A list of contracts

Use `defineDataList` when the value is an array of the same object:

```ts
import { defineDataList } from 'jsails/data';

export const PreferencesList = defineDataList(Preferences, {
  name: 'PreferencesList',
  description: 'A list of display preferences.',
});
```

The list exposes `item` (the object contract), `schema` (`z.array(item.schema)`),
and the same input/output JSON Schema properties. The default name is
`<item name>List`. `defineDataList` rejects anything that is not a data contract.

### Deriving the value type

`DataValue` turns a contract into its parsed TypeScript value:

```ts
import type { DataValue } from 'jsails/data';

type PreferencesValue = DataValue<typeof Preferences>;
// { theme: 'light' | 'dark'; density: 'comfortable' | 'compact' }

type PreferencesListValue = DataValue<typeof PreferencesList>;
// PreferencesValue[]
```

`DataValue` is a type-only projection: it names the value's type and enforces
nothing by itself.

## Data-backed JSON columns

Type a model field with `DataValue`, and give its column the contract:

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

  declare id: number;
  declare preferences: DataValue<typeof Preferences>;
}
```

- **Every write** parses the value through the contract: a record save, a set
  write and `insertAll` alike. Parsing is applied, not just checked, so Zod
  defaults and transforms become the stored JSON, and the stored value matches
  `DataValue<typeof Contract>`.
- **Every read** checks the stored value and fails on one the contract refuses,
  rather than handing out data of another shape.

A list column takes `defineDataList(Preferences)`. A nullable field
(`DataValue<typeof Preferences> | null`) makes the column and the contract
nullable. A contract column can be encrypted like any other:
`column.json({ data: Preferences, encrypted: { mode: 'random' } })`.

`db:push` sees an ordinary `json` column. Changing a contract changes no schema,
so rewrite the stored values first when the new contract would refuse them.

### What this does not do

- It does not query inside JSON. `json` is opaque to SQL; filter on real columns.
- It does not statically verify that the field type matches the contract.
  `DataValue<typeof Contract>` is the type-level half, and the column's `data`
  the runtime half.

## AI tools

An AI tool needs a name, a description, and a schema. A data contract already
has all three, so `defineTool` from `@jsails/ai` takes it directly as `input`
and validates the model's arguments through the same schema before `execute`
runs:

```ts
import { defineTool } from '@jsails/ai';
import { defineData, type DataValue } from 'jsails/data';
import { z } from 'jsails/zod';

const Preferences = defineData({
  name: 'Preferences',
  properties: { theme: z.enum(['light', 'dark']) },
});

declare function savePreferences(value: DataValue<typeof Preferences>): Promise<string>;

export const setPreferences = defineTool({
  input: Preferences,
  // `input` is already validated and typed.
  execute: async (input) => savePreferences(input),
});
```

`execute` also receives the call's context as its second argument. The tool's
name and description default to the contract's. The contract is
matched by shape (`name`, `description`, `schema`), so `@jsails/ai` never
imports the data layer.

For structured output, pass the contract as the `schema` of `generateObject`.
The provider adapter lowers it to the provider's strict schema dialect, and the
answer is parsed through the contract's own schema afterwards:

```ts
import { generateObject, userMessage } from '@jsails/ai';

const { object } = await generateObject({
  model,
  messages: [userMessage('Dark mode, compact layout please.')],
  schema: Preferences,
});
```

The full model pipeline is therefore: the model returns JSON → the contract's
schema validates it → the column validates it again at persistence → the
database stores the same plain object in a `json` column.

## Honest limits

- **No class instances.** The value is a plain object by design; methods belong
  on services, not on data.
- **No nested data contracts as first-class fields.** A nested shape is a nested
  Zod object today. `DataValue` only projects top-level contracts.
- **No collection wrapper.** `defineDataList` is an array contract, not a
  paginator, cursor, or Eloquent-style collection.
- **No casts beyond JSON.** The contract is storage-neutral; it does not attach a
  database cast or driver-specific transform.
