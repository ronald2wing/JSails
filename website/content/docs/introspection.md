---
title: Introspection
order: 22
section: Operating
---

# Introspection & AI-first Tooling

Agents and tooling need to read an application's shape without assembling it.
JSails exposes three read-only CLI surfaces plus one opt-in runtime endpoint that
return machine-readable state — routes, the plugin graph, the app definition,
and the request pipeline — without importing page or API modules and without
opening a connection.

All CLI surfaces are read-only and own their own subcommands and flags, so they
are routed before the shared flag-gating and never import an app config.

## The code index

`build:meta` writes `.jsails/index.json` beside the other artifacts: one
versioned, fingerprinted document holding the source-derivable facts about the
app — routes, models and their fields, server components, and autoloadable
symbols. It is the single answer to "what is in this app", shared by the CLI,
the MCP server, and (later) an LSP.

The index carries a **fingerprint** of the sources it was built from (a SHA-256
over each indexed source file's path and content hash), checked against the tree
before it is read. A stale index is a hard error (`stale_index`), never a silent
fallback: an answer built from a source tree that has since changed is worse
than no answer. When the index is absent entirely, the read-only surfaces answer
from the built application manifest and report `source: "manifest"`; when it is
present and current they report `source: "index"`.

The index scans the **source** tree (modules and `.jsails` files), not the
compiled output, so it works before a build. It lists `.jsails` routes and
components beside the others, and every one of those files is part of the
fingerprint; `jsails inspect routes` lists what the built manifest serves.

## `jsails inspect routes`

`inspect routes` prints the route manifest of the built app (its
`dist/.jsails/manifest.js`). It never imports a page/API module or opens a
connection.

```sh
jsails inspect routes --config jsails.app.js
jsails inspect routes --config jsails.app.js --json
```

With `--json` it emits one line with resolved absolute file paths.

## `jsails describe`

`describe` composes one machine-readable snapshot of an app's static
**definition** — no runtime state — as `{ app, routes, plugins, components,
schema }`.

```sh
jsails describe --config jsails.app.js
jsails describe --config jsails.app.js --db-config jsails.database.js --json
```

- `app` carries the resolved dirs, host, port, `healthPath`, and `origin`
  (`server.origin`, when set).
- `routes` is `{ kind, route, dynamic, catchAll, params }` and **omits `file`**
  (no absolute paths). Routes come from the code index when it is current, and
  from a live scan otherwise.
- `plugins` is `{ graph, liveOnly }`. `graph` is the kernel's plugin graph in
  safe mode, `{ name, origin }[]` in setup order: the plugins the config
  declares (`origin` is `framework`, `config` or `extension`). `liveOnly`
  names the declared plugins, `plugins.use` instances and extensions alike,
  that only work in a live process (`PluginGraph.liveOnly`): those that
  provide or require a live service, require a service only such plugins
  provide, or say `needsLive` in `describe()`. A `static` shape excludes them
  from `graph`; any other shape runs them.
- `components` and `commands` come from the graph's plugins, a `plugins.use`
  plugin as well as a legacy `extensions` one.
- `components` is `{ name, actions, writableKeys }[]`. The descriptor is read
  through the plugin's static `describe()` without materializing a runtime, so it
  reflects the same fields whether a component was defined with
  `defineServerComponent` or the `defineComponent` authoring sugar (which lowers
  onto it).
- `schema` is `{ tables: [{ name, columns, indexes, uniques, foreignKeys }] }`,
  or `[]` when there are no entities or no db config.

Default config is `jsails.app.js`; `--db-config` defaults to `jsails.database.js`
and is used only to extract the entity schema via `getModelSchema()`, which
builds metadata without connecting.

Like the other surfaces it never imports page/API modules, never opens a
connection, and never runs `setup`.

## `jsails explain <path>`

`explain` resolves one request path against the discovered route manifest and
reports which route matches, its params, and the fixed request pipeline it would
traverse.

```sh
jsails explain /dashboard --config jsails.app.js
jsails explain /dashboard --config jsails.app.js --json
```

It is a pure CLI command: it never assembles an application, imports page/API
modules, or opens a connection. A path in the reserved `/_jsails` namespace
reports `reserved: true, matched: false`.

## Runtime endpoint — `GET /_jsails/introspect`

Beyond the CLI, the runtime can expose the same kind of state over HTTP through
an **opt-in, default-off, default-deny** endpoint. Configure it in
`jsails.app.js`:

```js
export default {
  introspect: {
    enabled: true,
    authorize: (context) => context.actor.kind === 'user' && context.actor.roles.includes('admin'),
    sections: ['routes', 'plugins', 'components', 'pipeline', 'config', 'health'],
  },
};
```

`authorize` is **required** when `enabled` is `true` — the loader raises a
load-time `AppConfigError` otherwise — and is the route's access: the same
exact-`true` default-deny rule as the rest of the runtime, decided by the
access gate before the handler runs. A throwing `authorize` denies and is
reported to `onError`.

```sh
curl http://127.0.0.1:3000/_jsails/introspect
curl 'http://127.0.0.1:3000/_jsails/introspect?section=i18n'
```

The full valid section set is `routes, plugins, components, pipeline, config,
diagnostics, jobs, i18n, health`. The safe subset (`routes`, `plugins`,
`components`, `pipeline`, `config`, `health`) ships by default, and `sections` in
config is the **default** set returned when no `?section=` is given. An explicit
`?section=` may name **any** valid section, including the live ones, which then
report `unavailable` if no provider handles them.

Three live sections are available at runtime:

- The `diagnostics` section returns `stats()` counts and durations only, never raw `entries`, and reports `unavailable` when the diagnostics plugin is not enabled.
- The `jobs` section returns `{ metrics, failed: [{ id, job, failedAt, attempts, error }] }` — metadata only, never job payloads (`data`) or stack traces — and reports `unavailable` when there is no jobs runtime.
- The `i18n` section returns `{ activeLocale, fallbackLocale, availableLocales }` and reports `unavailable` when the i18n plugin is not enabled.

The `pipeline` section reports the fixed stage list, the registered middleware
names, and the global middleware count. The `config` section reports a
**redacted** projection of the resolved app config — booleans for callbacks and
directory basenames only, never absolute paths, secrets, or callback identities.

Each response is an envelope of `{ generatedAt, sections: { [name]: { status,
data? | error? } } }`, with every section collected independently so one failure
never fails the rest. The endpoint never exposes secrets, session ids, CSRF
tokens, raw bodies, job payloads, or absolute filesystem paths.

`jsails/introspect` exports the pieces behind the endpoint for embedders and
tests: `INTROSPECT_SECTIONS`, the `IntrospectProvider` contract and
`introspectProvidersToken`, `createBuiltinIntrospectProviders`, and
`registerIntrospectRoute`.

## Next steps

- [CLI](/docs/cli) — the `jsails` binary and its commands.
- [Observability](/docs/observability) — diagnostics, logging, and request/query/exception watchers.
