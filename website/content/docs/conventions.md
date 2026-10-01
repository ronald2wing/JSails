---
title: Conventions
order: 2
section: Orientation
---

# Conventions

JSails delivers Rails-style ergonomics through **convention, generators, a
declarative model DSL, and imports the build writes** — so project code needs
none of its own. This page explains the mental model so a new project reads like a
framework, not a pile of imports.

## How conventions are chosen

Every convention here is a deliberate choice, reached the same way. We adopt an
idea only when it is a good idea, and we build it properly rather than taking the
easy path. Ergonomics are a means, never an excuse to ship a wrong or
half-thought-through design. When a feature is hard to build well, the answer is
to build it well — not to skip it because the easy path is shorter, and not to add
it because implementation is cheap. Each surface below is a decided answer,
documented with its rationale and its limits so the trade-off is visible rather
than implicit.

## No import: the authoring surface is already available

The framework's authoring surface is available as **bare names** the build
imports, so a server module uses services, validation and server components
with no import line:

```ts
// server/subscribe.ts — no import; the build writes them for `validateFields` and `z`.
const schema = z.object({ email: z.email() });

export function subscriptionErrors(values: unknown) {
  return validateFields(schema, values);
}
```

`defineService`, `validateFields`, `z` and the rest of the
[catalog](/docs/symbols#where-names-come-from) are declared by a generated
`.d.ts`, so `tsc` type-checks a bare reference, and imported in the compiled
module. Nothing is put on `globalThis`.

The data layer is a package of its own, so `ApplicationRecord` and the rest of
`@jsails/database` are explicit imports, like every `@jsails/*` package.

When you _want_ an explicit import — a plain Node script, a config module, or a
symbol you prefer to see in the file — every subpath (`jsails/api`,
`jsails/validation`, …) re-exports the same surface
from a browser/server-appropriate barrel (the subpath's index module, which
re-exports its public API), so you never hunt for which subpath a symbol lives
in. Imports are **optional**, not wrong.

## Models are declarative

A model is a class that declares only its shape. It extends `ApplicationRecord`
and lists its fields; the build derives the table, columns and relations from
them, and `static readonly model` states what a type cannot. The authoring
surface is [Models](/docs/models); the data source, queries and transactions are
[Database](/docs/database).

## Autoloading: no imports for project code

Rails auto-loads constants with Zeitwerk, which relies on Ruby's `const_missing`
hook and a deterministic file↔constant convention. **Node ESM has neither**: an
unqualified identifier is a `ReferenceError` (there is nothing to intercept), and
`import` requires an explicit specifier. JSails closes that gap by
**writing the imports at build time** rather than asking you to hand-write them.

A module placed under one of these directories is available by name, with no
import:

| Directory                                          | Side    | Notes                                             |
| -------------------------------------------------- | ------- | ------------------------------------------------- |
| `app/composables/`, `app/utils/`                   | both    | client-safe helpers                               |
| `shared/`                                          | both    | client-safe values shared by server and client    |
| `server/`                                          | server  | server-only modules                               |
| `models/`                                          | server  | Active Record models                              |
| `ui/`                                              | both    | PascalCase Preact components                       |
| `jobs/`, `commands/`, `services/`, `extensions/`, `components/` | server  | jobs, CLI commands, domain services, extensions, server components |

`pages/` and `api/` are **consumers**, not providers: they use bare names and
provide none. `ui/` is a whole-tree
provider for **PascalCase component exports**: every PascalCase named value
export from every `.ts`/`.tsx` file under `ui/`, including nested directories,
is a bare name. Helpers and constants (`loadLayout`, `INITIAL_COUNT`,
`summarizeNote`) stay explicit imports. Starter components use a standout `Ui*`
prefix (`UiField`, `UiDialog`, `UiLayout`, `UiCounter`) so they can be app-wide
names without colliding with ordinary ones. The prefix is a convention, not
the filter; PascalCase is the filter. Default exports are not bare names.

[The build](/docs/build) reads each module's named value exports into one
table and adds the import to every module that uses one, in the server modules
and the client bundle alike. See [Bare Names](/docs/symbols) for the table, the
declarations, and the two errors it can raise.

The build also extracts every model under `models/` into the model registry the
manifest names. A field it cannot extract (an unsupported type, an unresolvable
relation, an unparseable model) fails the build with a positioned
`file:line:column` diagnostic, so `db:push`/`db:diff` never see a schema
silently missing a column. Each model is imported from the file it was found
in, so nested modules and class names that differ from their file name both
work.

Both come from one project index in `@jsails/dev`, a development dependency of
every starter: one scan of the routes, components, jobs, commands, models,
hooks and bare-name providers. Any error in it (two route files with one
pattern, two components with one id, two jobs, commands or models with one
name, a `.jsails` file beside a module of the same name, a `public/` file at a
route's URL, a model it cannot extract) fails `jsails build` and `jsails sync`
naming every file involved, and nothing is written. On a clean tree the build
writes the application manifest, `dist/manifest.js`: the running app reads its
routes, components, jobs, commands, hooks (`app/access`, `app/error`,
`pages/_error`) and models from it and never lists a directory. Every source
extension is compiled (`.ts`, `.tsx`, `.js`, `.jsx`, `.mts`, `.mjs`), so a page
or a job in plain JavaScript is part of the app like any other.

Two providers of one bare name are a `duplicate_symbol` error naming every
provider: two modules that export it, a module and a plugin or the framework, or
a `.jsails` file (its default export under the PascalCase name of the file, and
what its `<script>` exports) beside any of them. A read that fails because of an
import cycle is an `eval_cycle` error at its line.

```tsx
// server/content.ts — a provider; consumers reach its exports by bare name.
import { defineContentCollection } from '@jsails/content';

export const posts = await defineContentCollection({ dir: 'content/posts' });

// pages/index.tsx — a consumer; `posts` and `Layout` are bare.
export function load() {
  return { posts };
}
export default function Home() {
  return <Layout>{/* ... */}</Layout>;
}
```

Everything outside those directories is reached by _convention_ plus
**generators**: a single base class, declarative model factories, and
`jsails make:*` commands that emit import-complete, compilable files. Symbols
from a package that lists no bare names — `@jsails/database`, `@jsails/content`,
… — stay explicit imports, and a local import of a bare name always wins.

Preact's hooks and the signal hooks (`useState`, `useSignal`, …) are bare names
too, on both sides, so a component renders on the server with the imports it
hydrates with.

## Generators write the imports for you

`jsails make:*` emits an **import-complete, compilable** file in the conventional
directory, so a generated file compiles against a fresh scaffold with no further
editing:

```sh
jsails make:model post           # models/post.ts — extends ApplicationRecord
jsails make:page about-us        # pages/about-us.jsails — a page with its load
jsails make:view post-card       # ui/post-card.jsails — a view, <PostCard> in templates
jsails make:api health           # api/health.ts — a read-only GET route
jsails make:job send-reminder    # jobs/send-reminder.job.ts — a Zod-validated job
jsails make:command report       # commands/report.ts — a CLI command
jsails make:server-component todo # components/todo.tsx — a live server component
jsails make:page about-us --mfc  # pages/about-us/about-us.jsails + about-us.ts
jsails make:serializer post      # serializers/post.ts — a field serializer
jsails make:middleware cache     # middleware/cache.ts — a route middleware
```

Each generated file follows the starter's own conventions. A generated file that
references a sibling provider needs no import for it — only third-party packages
stay explicit.

Code generators also emit a companion `test/<kind>/<name>.test.ts` (page, view,
API, job, model, command, server component, serializer, and middleware). The
tests are executable documentation: a page renders through `load`, a view with
its props, an API handler is called with `createTestRequestContext`, and a
server component is driven through `createComponentTestHarness`. Pass
`--no-test` when you want only the artifact. Content, post, and doc generators
write Markdown only. A page and a view are `.jsails` components. A page gets
the document its app gives every page: where a root `pages/layout` wraps
every page (the static preset), the page renders its content only; where the
app's pages wrap themselves in the `UiLayout` of `ui/layout` (the admin, saas
and blog presets), so does the generated page, with `loadLayout` in its
`load`; with neither, it writes its own `<html>` and links the client bundle
with `<ClientAssetTags>`.
`make:page`, `make:view` and `make:server-component` with `--mfc` write a
`.jsails` component as a folder (see
[One file or a folder](/docs/view#one-file-or-a-folder)), in a project that
syncs `.jsails` sidecars (`.jsails/sfc`) only; a page's or a view's test
imports the component path, which both layouts share, and a live
component's folder gets no test.

## Declarative plugins and resources

The same "one object is the whole thing" idea extends to plugins and API
resources, so the imperative wiring is collapsed into a single declarative spec:

```ts
// A plugin as data: services, routes, and commands without manual setup.
import {
  defineDeclarativeResource,
  integer,
  optional,
  publicAccess,
  resourcePolicy,
  string,
} from 'jsails/api';
import { defineDeclarativePlugin } from 'jsails/extensions';
import { clockToken } from './tokens.js';

export const clock = defineDeclarativePlugin({
  name: 'clock',
  requires: [/* ... */],
  provide: [[clockToken, { now: () => new Date().toISOString() }]],
  routes: (routes) =>
    routes.add({
      methods: ['GET'],
      path: '/time',
      access: publicAccess('the time is public'),
      handler: () => Response.json({ now: Date.now() }),
    }),
});

// An API resource as data: serializer + store + authorize in one object.
export const posts = defineDeclarativeResource({
  name: 'post',
  serializer: {
    id: { schema: integer(), readOnly: true },
    title: string(),
    body: optional(string()),
  },
  store,
  authorize: resourcePolicy({ list: require(isStaff) }),
});
// posts.serializer / posts.handlers / posts.routes / posts.authorize
```

`defineDeclarativePlugin` and `defineDeclarativeResource` are thin wrappers over
the existing `definePlugin` and `defineSerializer`/`createResourceHandlers`/
`createResourceRouter` primitives — they reshape a declarative object into the
imperative wiring, never reimplement the engine.

Three further shorthands collapse the remaining boilerplate:

- **`defineStoreResource({ slug, store, serializer })`** (`@jsails/admin`) builds an
  admin resource whose `list`/`get`/`save` are derived from a `ResourceStore`, so a
  database-backed CRUD shares one store/serializer with the API side.
- **`defineComponent({ stateSchema, actions, derived, style, render })`**
  (`jsails/server-components`) is the friendly authoring surface for a full
  component: `actions` split by capability into `serverAction` (round-trips through
  the snapshot) and `localAction` (pure, client-runnable), `derived` view values,
  and a `defineStyle` named-slot style contract. It lowers onto
  `defineServerComponent`, which stays the primitive. The three artifacts — model,
  view, style — can live in one file or several; a component with server-only code
  must split client-safe from `*.server` so the build's clean-bundle assertion
  holds. See [Server components](/docs/server-components) for the shapes and the
  client-safe vs server-only seam.
- **`defineApp({ env, config })`** (`jsails/kernel`) is the typed app definition
  `jsails.config.ts` default-exports: a misspelt config key is a type error, and
  the loader validates the result with value-free errors (never echoes input,
  secrets, or raw values). See [Configuration](/docs/configuration#jsails-config-ts).

## Next steps

- [Architecture](/docs/architecture) — how the framework is assembled.
- [Models](/docs/models) — the declarative Active Record model surface.
