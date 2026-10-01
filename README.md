# JSails

[![CI](https://github.com/ronald2wing/JSails/actions/workflows/ci.yml/badge.svg)](https://github.com/ronald2wing/JSails/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/jsails.svg)](https://www.npmjs.com/package/jsails)
[![npm downloads](https://img.shields.io/npm/dm/jsails.svg)](https://www.npmjs.com/package/jsails)
[![license](https://img.shields.io/npm/l/jsails.svg)](./LICENSE)
[![node](https://img.shields.io/node/v/jsails.svg)](https://www.npmjs.com/package/jsails)

JSails is **a TypeScript application framework** with an Active Record data layer and
a bounded application runtime. It deliberately reuses maintained libraries (Zod,
BullMQ, Socket.IO, Preact, Hono) rather than implementing its own renderer, auth
stack, or queue.

Small utilities — duration parsing, byte formatting, deep equality, defaults
merging, concurrency limiting, retry scheduling, base64, error serialization,
cookie parsing — are implemented in-repo rather than added as dependencies. When
one big package already covers the need (`es-toolkit` for case/collection
helpers, for example), it is preferred over a collection of small packages;
large, protocol-level, or rule/data-heavy packages stay external.

The framework dogfoods its own helpers and runtime surfaces wherever it can.

Other frameworks and JavaScript best practices are references, not parity
targets: the API is designed for JSails and for the person reading it.

It is **not** a complete MVC framework. It ships the layers it can own properly and
leaves the rest to the ecosystem.

## Requirements

- Node `>=26.0.0`
- MariaDB (recommended), PostgreSQL, or SQLite for the data layer
- Valkey only if you use jobs or broadcast

## Quick start

```sh
npx jsails@latest create my-app --install
cd my-app
npm run build        # compile TS/assets and export a static site into out/
```

The default starter is a database-free static site. For the server-rendered
presets, add `--admin` or `--blog` and start the backing services:

```sh
npx jsails@latest create my-app --admin --install
cd my-app
npx jsails jamal up   # MariaDB + Valkey for auth/admin
npm run dev           # compile + watch + serve (restarts the backend on changes)
```

`jsails create` scaffolds one of five mutually exclusive presets: the default
static site (`--starter`), the server-rendered `--admin` app, the `--blog` CMS,
the `--saas` app with tenancy and feature flags, and a `--cli` project with no
web surface. [Getting Started](https://jsails.org/docs/getting-started#starter-presets)
describes each one.

## What it gives you

| Area | Summary |
| --- | --- |
| **Data layer** | `@jsails/database`: Active Record models over MariaDB (recommended), PostgreSQL, or SQLite; immutable queries, relation loading, transactions, hooks and validation, attribute encryption, tenant scoping |
| **Data contracts** | `jsails/data` named schemas for validation, input/output JSON Schema, AI tools, and JSON columns; `aiTool` projects the same contract to a model-callable tool |
| **Schema** | Declarative desired-state reconciliation: `jsails db:push` compares the models with the live schema, applies safe operations, and defers blocking and destructive ones until each is approved; `jsails db:diff` previews it |
| **Pages & APIs** | Filesystem-routed pages (Preact SSR) and Hono API routes; route groups `(name)`, nested `layout.js`, optional catch-all routes, error boundaries; on-demand `revalidatePath`/`revalidateTag`; `jsails build` produces a static export |
| **Server components** | Signed, stateless server components with server actions, nested components, forms, uploads, polling, and Turbo soft navigation |
| **Client runtime** | Turbo navigation plus hydrated Preact islands; Hotwire Native path-configuration groundwork (`jsails/client`) |
| **Auth** | First-party Better Auth plugin (`@jsails/auth`): email/password, device authorization, registration, password reset, email verification, OAuth/social providers, magic links, optional 2FA, and revocable API tokens |
| **Support toolkit** | `Str`/`Num`/`Time`/`Arr`/`Async`/`Encoding`/`Url`/`Cryptography` namespaces plus a server addendum (`Files`/`Media`/`Cookie`) |
| **Content** | Markdown/SSG collections, taxonomies, sections, versions, feeds, sitemap, blog helpers (`@jsails/content`) |
| **Editor & media** | General rich-text contract (`jsails/rich-text`), ProseMirror editor with every block kind, inline marks and links (`@jsails/editor`), allowlisted server renderer (`@jsails/editor/server`), and a Disk-backed media library with admin uploads (`@jsails/media`) |
| **Jobs** | Provider-neutral runtime over BullMQ: schedules, overlap control, retries/discards, chains, batches, failed-job store, metrics, lifecycle events, and a dashboard |
| **Broadcast** | Socket.IO transport on the app's own HTTP port, with origin/auth/channel checks |
| **i18n & flags** | Dependency-free translator with pluralization and catalogs; feature flags (`@jsails/flags`) with in-memory/database stores and A/B scopes |
| **Observability** | Record-first logging, in-memory diagnostics with watchers and an exporter seam, deep `/up?deep=1` system checks |
| **Plugins & admin** | Two-source plugin enablement, an admin panel with CRUD resources, and a plugin manager |
| **Tenancy** | Opt-in `@jsails/tenancy` plugin: tenant/membership models (`tenancyModels`) the app lists for `database()` and `db:push`, auth-agnostic actor IDs, and tenant resolution |
| **AI & agents** | `jsails mcp` (MCP server), the provider-neutral `ai()` runtime, `aiTool` data-backed tools, and `jsails agents:setup` for project guidelines/skills |
| **Jamal** | `@jsails/jamal`, a regular app dependency for local services in development and single-host production deploys: local Docker Compose via `jamal up`, deploy/rollback, app/accessory lifecycle verbs over ssh, on-demand TLS, an optional Varnish cache proxy, and image retention (`prune`) |
| **CLI** | `create`, `dev`, `build`, `serve`, `db:push`, `db:diff`, `work`, `schedule`, `seed`, `queue`, `make:<page|api|job|model|command|server-component|serializer|middleware|content>`, `inspect`, `describe`, `explain`, `mcp`, `agents:setup`, `i18n:missing`, `jamal`, `plugins`, plus user-defined commands |

## Testing an app

`jsails test` runs a project's tests against an isolated `*_test` database with
per-test rollback via `withTestTransaction`. The generated `AGENTS.md` in every
starter documents the full test, build, and verification workflow.

## Known limits

This section states plainly what is and is not covered today:

- **Schema subset.** Models use portable column types, single or composite primary
  keys, plain and unique indexes, and foreign keys. Partial, expression, fulltext and
  spatial indexes, database enums, generated columns, and function defaults other than
  the current instant are not declared. There is **no automatic rollback**: a
  destructive change needs approval, and backups remain the operator's responsibility.
- **Some packages still use TypeORM.** The blog, media, notifications, attachment
  and failed-job tables are TypeORM entities behind `legacyEntities`.
- **Live services are opt-in.** The default `check` suite runs in process (including
  SQLite through `node:sqlite`). Live MariaDB/Valkey/Docker coverage comes from
  `jsails test`, `verify:starter`, and `verify:integrations`; CI runs the integrations
  job only when `JSAILS_TEST_*` secrets are configured.
- **Server-component state is public.** Snapshots are signed, not encrypted. There is
  no exactly-once processing, no replay prevention, and no database rollback — actions
  must make their own persistence idempotent.
- **Custom broadcast transports need their own client.** The shipped browser client is
  Socket.IO-specific.
- **On-demand TLS is the app's allow policy.** The app must serve an
  authenticated `GET ?host=<hostname>` allowlist endpoint — an over-permissive
  endpoint can have certificates issued for unauthorized domains.
- **Auth is authentication, not a full authorization kit.** The plugin ships one role
  per user (`requireRole`/`adminOnly`); what it may do is a `definePolicy` of the app's.
- **Glob input is untrusted input.** `Files.glob` interprets its pattern; see
  the [Support](https://jsails.org/docs/support) limits.
- **No live Windows verification.** Windows-compatible teardown code is covered by
  argument/protocol tests only, and the Varnish VCL is verified by construction rather
  than a live `varnish -C` compile.

## Documentation

- [Architecture](https://jsails.org/docs/architecture) — how JSails is assembled: kernel
  vs plugins, the data layer, HTTP/pages/server components, the client runtime,
  the admin and plugin systems, Jamal, the CLI, testing, and security boundaries.
- [Code map](https://github.com/ronald2wing/JSails/blob/main/docs/CODEMAP.md) — an
  annotated source-tree map plus the package export subpaths.
- [Deployment](https://jsails.org/docs/deploy) — Jamal, static hosts, server hardening,
  and on-demand TLS.

## Contributing

The framework is developed in the
[JSails monorepo](https://github.com/ronald2wing/JSails); its
[contributor guide](https://github.com/ronald2wing/JSails/blob/main/AGENTS.md)
covers the layout, commands, and verification gate.

## License

[MIT](./LICENSE)
