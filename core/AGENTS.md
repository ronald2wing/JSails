# Working with JSails

The framework guide for an application built on JSails. It ships inside the
`jsails` package and is copied into every generated app's `AGENTS.md`. The full
reference is <https://jsails.org/docs>; the framework source is
<https://github.com/ronald2wing/JSails>.

## What JSails is

- A TypeScript full-stack framework: an Active Record data layer plus a bounded
  runtime — plugins, filesystem pages and API routes, server components, jobs,
  broadcast, an admin panel, and a CLI. It is not a complete MVC framework.
- ESM only, Node `>=26`. The core is the `jsails` package with many subpaths
  (`jsails/kernel`, `jsails/api`, `jsails/server-components`, …); the data layer
  is `@jsails/database`, and optional capabilities are `@jsails/*` packages
  (`@jsails/auth`, `@jsails/admin`, `@jsails/blog`, …).
- It builds on maintained libraries — Zod, BullMQ, Socket.IO, Preact, Hono —
  rather than replacing them.

## Data layer and migrations

- A model is an exported class in `models/` that extends `ApplicationRecord`
  (`@jsails/database`) with `declare` fields: the types give the columns,
  `Relation<T>` / `Relation<T[]>` the relations, and `static readonly model = {
  … } satisfies ModelOptions<Post>` whatever a type cannot say (`table`,
  `columns` with `column.*`, `indexes`, `relations`, `tenant`, `hooks`,
  `validate`). There are no decorators. Nothing is guessed: an uncovered field
  fails the build.
- A JSON column takes a data contract (`column.json({ data: Contract })`),
  parsed on write and checked on read. An encrypted column is
  `column.text({ encrypted: { mode } })` under `JSAILS_ENCRYPTION_KEYS`.
- Queries are immutable (`Post.where({ … }).orderBy('id').getMany()`); conditions
  are plain data, every value is a bound parameter, and relations are loaded
  explicitly (`includes`), never lazily. `updateAll`/`deleteAll`/`insertAll` run
  no hooks and say so (`{ skipHooks: true }`) on a model that has them. Raw SQL
  is `unguarded(ds).sql` (`@jsails/database/unguarded`): no tenant scope, no
  codecs, no effects.
- `transaction(ds, body)` binds everything its body does; a nested call is a
  savepoint; a failed statement poisons its frame, so retry an expected failure
  in a nested `transaction()`. Side effects go in `tx.afterCommit`.
- Migrations are desired state, not files. `jsails.database.js` default-exports
  `defineSchemaConfig({ database })`, and the app config lists `database(…)`
  with the same settings. `jsails db:push` applies every safe operation and
  defers the blocking and destructive ones until `--approve <digest>` names
  each; `jsails db:diff` previews. It touches only tables it created or adopted.
  Operations run in phases (expand, online, data migrations, contract): a deploy
  pushes with `--release` before the new release serves, which holds contract
  work back, and once more after the old one stopped; exit 3 means the declared
  code cannot serve. Row changes are `defineDataMigration` values in
  `defineSchemaConfig({ dataMigrations })`. You own backups.
- Package models (`configModels`, `flagsModels`, `tenancyModels`) go in the
  `models` of `database()` and `defineSchemaConfig()` beside the app's own; the
  config and flag stores take the data source.
- The blog, media, notifications, failed-job and attachment tables are still
  TypeORM entities: list them once in `legacyEntities([…])`
  (`jsails/database`), hand the set to `database()`, which initializes it, and
  `defineSchemaConfig()`, and give stores `legacy.getDataSource`, or its result
  in a plugin that requires `legacyEntitiesToken`. Never declare an application
  model that way.
- Tests use `@jsails/database/testing`: `createTestDataSource`,
  `transactionalTests`, `defineFactory`, `countStatements`. `FileDataSource` is a
  read-only in-memory source for tests and demos; it is not a sandbox.

## Runtime and security invariants

- Every route states its access (`publicAccess(reason)` from `jsails/api`, or
  a check function: `defineApi({ access })`, an API module's `authorize`
  export); there is no default, and an API module that states none fails at
  startup. A check allows only on an exact `true`; an anonymous caller it
  denies is answered 401, a signed-in one 403, and a throwing check 503.
  A policy (`definePolicy` from `jsails/security`) is the shared form:
  `policyAccess(policy, action)` is a route's access, its gate allows only on
  an exact `true`, and only its `publicAccess` rules admit an anonymous actor.
  Every route is a registered surface, and core runs one access chain for it
  before any body byte is read: an unsafe request (not GET, HEAD or OPTIONS)
  to a surface that accepts the session cookie must carry an `Origin` equal to
  the app's origin (or, without one, `Sec-Fetch-Site: same-origin`), signed in
  or not. There is no CSRF token. Who a request acts for is `context.actor`
  (a user, the system, or anonymous; never absent), settled by the app's one
  authenticator from the credential kinds the route declares: a cookie is no
  credential on a `credentials: ['token']` route, a header token on a
  cookie-only route is refused 401, and a `credentials: []` route is always
  anonymous. A credential the authenticator refuses is 401, never anonymous,
  so a route that starts or ends a session declares `credentials: [],
  sameOrigin: true` (reads no credential, keeps the cross-site check) and its
  form's page `definePage(path, { access, credentials: [] })`: a stale cookie
  must not refuse the sign-in that replaces it.
  A denial carries no `Set-Cookie` (but the clearing of a rejected cookie)
  and is `private, no-store`. Jobs and commands act as `systemActor(reason)`. Middleware is `(context, next) => Response`, wraps one
  route, and runs after the access chain; there is no app-wide chain (a wall
  is a guard, a rewrite of every answer a `routes.transform`).
- A plugin adds routes only through its registrar (`routes.add`,
  `routes.mount`), each with its access and the credentials it accepts; no
  plugin receives the router.
- The client address and the request's origin come from the socket and the
  proxies `server.trustedProxies` trusts, never from a header alone: read
  `context.client` and `context.origin`, not `Host`, `X-Forwarded-*`,
  `Forwarded` or `X-Real-IP`. With `server.origin` set, an unknown `Host` is
  answered 421, and rate limits key on `context.client.bucket`.
- Outbound HTTP to an address an operator or user can choose goes through
  `guardedFetch` (`jsails/support/server`), which refuses private and loopback
  addresses and re-checks every redirect.
- Redirects stay on the origin: `Respond.redirect`, a page's `reply.redirect`
  and a server-component action's `redirect` accept only a same-origin path.
  A target that came with the request goes through
  `safeRedirectPath(input, fallback)` (`jsails/api`); another origin needs
  the explicit `Respond.redirectExternal`, with a URL the code chose.
- Server-component state is signed for integrity, **not encrypted**, and
  readable by the client — never put secrets in it. There is no exactly-once or
  replay protection, so actions must be idempotent. A static export renders a
  component's static form: `staticFallback` (`<template static>`), or, with
  `staticRender: 'initial'`, its own render over `initialState` with inert
  tools when `authorize` returns exactly `true` for the anonymous static
  context; a component with neither, or whose static form is denied or fails,
  fails the build.
- The built-in Socket.IO broadcast adapter enforces the framework's auth,
  origin, and channel checks; a custom adapter owns all of that itself.
- Never trust producer HTML. Rich text is persisted as a canonical block
  document (`jsails/rich-text`), read only through `parseRichText` (which
  refuses rather than repairs), stored only after `normalizeRichText`, and
  rendered through the allowlisted server renderer (`@jsails/editor/server`),
  which escapes every text and emits only URLs the model's predicates accepted.

## Plugins

- A new plugin is written with `definePlugin` from `jsails/kernel`. Its
  options are a Zod schema of data, `fn()`, `tokenRef()` and `moduleOption()`
  (never instances); its variables are declared in `env` with `envVar.*`, never
  read from `process.env`; its setup only wires services, and a connection is a
  substrate resource. Check it with `testPlugin` from `jsails/testing`.
- A `definePlugin` plugin cannot run long-running work (a worker, a
  listener, a poller) yet: `lifecycle.register` for a role the process runs
  fails boot with `plugin.lifecycle_unavailable` until the kernel starts
  lifecycle units, so such a plugin stays on the `JsailsPlugin` contract of
  `jsails/extensions` for now.
- A plugin configured more than once (two disks) declares `key`, a function
  of its options; each instance is named `<plugin>:<key>` and provides keyed
  tokens (`diskToken.named(key)`). Without `key`, two instances fail boot.
- `plugins.use` entries always run, and nothing else activates plugin code:
  no database row, file or admin page.
- A plugin owns tables through its `schema` contribution
  (`schema: lazy(() => import('./schema.js'))` default-exporting
  `{ models, tables, dataMigrations }`); the app binds those models in
  `database({ models })` and lists the plugin in
  `defineSchemaConfig({ plugins })`, or names the models in its `models`, never
  both. Package entities that are still TypeORM ones are collected
  from `plugins.use` without calling `setup`.
- A plugin package describes itself in the `jsails` field of its
  `package.json`: a v1 manifest (id, version, name, summary, publisher,
  `jsailsCompat`, apiTier, registered `permissions`, `entry`, and optional
  settings, schema, admin and env). A bundle's `manifest.json` uses the same
  schema and may not declare commands, generators, autoload or env.
- Browser-safe subpaths include `jsails/api`, `jsails/client`,
  `jsails/rich-text`, `jsails/view`, and `@jsails/theme`. `jsails/database`, `@jsails/blog`,
  `@jsails/media`, `@jsails/editor/server`, and most plugins are server-only —
  never import a server-only module into a client island.

## Jobs, commands, and autoload

- Jobs are `defineJob` results of `@jsails/jobs`, default-exported from
  `jobs/**/*.job.ts`; the build lists them, so there is no job registry. The
  app lists the `@jsails/jobs` plugin, dispatches typed calls
  (`services.get(jobsToken).dispatch(Job.with(payload))`), importing
  `defineJob` and `jobsToken` from `@jsails/jobs` (they are never bare names:
  the previous `jsails/jobs` runtime has the same names), declares schedules
  with `schedule()` in the plugin's `schedules` option, and reconciles them in
  the release (`jsails schedules:reconcile`), never from a worker.
- A command is a module under `commands/**` that default-exports
  `defineCommand({ summary, options, positionals, needs, run })`; its path is
  its name (`commands/db/seed-demo.ts` is `jsails db:seed-demo`) and it runs
  from the build: the application manifest lists it. A package contributes commands through
  the `jsails.commands` field of its `package.json`. Commands are not part of
  the app config. `defineCommandJob` is the explicit bridge from a command to
  a job; commands never become jobs by name.
- `jsails build` runs one Vite build (`jsails()` from the `@jsails/dev`
  devDependency, in `vite.config.ts`): the server modules into `dist/`, one
  output file per source, and the client bundle into `public/assets/` under
  hashed names, recorded in `dist/client.json`. A layout links the bundle with
  `context.clientAssets()`; never hard-code an `/assets/` URL. The build indexes
  the project once and writes `dist/manifest.js`, the application manifest the
  running app reads its routes, components, jobs, commands, models and hooks
  (`app/error.ts` default-exports the request-error hook, `pages/_error.tsx`
  the error page) from (it never lists a directory). `tsc` only type-checks:
  `jsails typecheck` runs `jsails sync` (the route register `defineApi`/`definePage`
  check patterns against and the ambient declarations of the bare names,
  `autoload.server.d.ts` and `autoload.client.d.ts`, under `.jsails/`) and then
  `tsc --noEmit` over each tsconfig. `jsails lint` runs the app's own ESLint over
  the project and each `.jsails` component that type-checks (through its shadow
  under `.jsails/sfc/`, which the ESLint config must not ignore), reporting at the
  `.jsails` position; `--fix` edits only text the author wrote.
  Two files with one route pattern, one component id or one model name fail it, naming both.
  A bare name (a framework name, a plugin's, or an export of `models/`, `jobs/`,
  `services/`, `server/`, `shared/`, `ui/` components or `app/utils`) is an import the
  build writes into every module it compiles, server and client. Nothing is on
  `globalThis`, so a module the build does not compile (a root `jsails.*.js`,
  `jamal.config.ts`, a script) imports explicitly, and so does a job (`defineJob` is no
  bare name). A name the platform defines (`fetch`, `URL`) is never one. Two providers of
  one name fail the build (`duplicate_symbol`), and so does an import cycle in which a
  module reads another's binding while it evaluates (`eval_cycle`).
  `jsails serve` refuses an app with no built manifest.
  Never hand-edit `.jsails/` or `dist/`.

## Code conventions

- TypeScript is strict with `noUncheckedIndexedAccess`: an indexed read can be
  `undefined`. Relative ESM imports need the `.js` extension.
- Reach for the support namespaces (`Str`, `Arr`, `Async`, `Files`,
  `HttpClient`, `CacheStore`, `JobsRuntime`, `I18n`) before writing a private
  helper.
- Errors are declared with `defineErrors(domain, codes)` from `jsails/errors`
  (the error kernel: browser-safe, no dependencies), raised as
  `new Registry.Error(code, context)` and recognized with `Registry.is(error,
  code)`, never `instanceof`. Each code is snake_case (`invalid_<thing>`,
  `missing_<thing>`, `unsupported_<thing>`, `not_found`), declares its `kind`
  and its `audience` (`operator` unless the caller may see it), and renders its
  message from typed context (identifiers, counts, relative paths, enum
  members), so a message never echoes secrets or raw input.
- Wrap a failure with `{ cause }` rather than putting its text in your
  message. The CLI prints a failure's cause chain under its message, value-free:
  a registry error in full (rendered from its code and context, so appending to
  `error.message` adds nothing), any other error only as its class name, Node
  error code and `path:line:column`; a thrown error that is not a framework
  error gets a fixed top line, not its message. Set `JSAILS_DEBUG=1` in the
  shell to also print the underlying messages and stacks, which may hold values
  from your code or environment; a `.env` file or credentials may not set it.
  An `identifier` context slot admits any name-shaped string, so a registry
  author never puts a token, key or user input in one.
- Tests use `node:test` with `node:assert/strict`. `jsails test` needs a live
  database, uses the `*_test` database, and `withTestTransaction` rolls back each
  test.
