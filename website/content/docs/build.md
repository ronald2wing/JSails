---
title: The Build
order: 10
section: Building
---

# The Build

A JSails app is built by one Vite build. `jsails()`, the plugin from the
`@jsails/dev` development dependency, reads the project once and declares two
environments over it: the **server** modules, compiled to `dist/`, and the
**client** bundle, written to `public/assets/` under names that hold their
content hash. TypeScript only checks; it emits nothing.

```ts
import { jsails } from '@jsails/dev';
import { defineConfig } from 'vite';

export default defineConfig({ plugins: [jsails()] });
```

Every web starter generates this `vite.config.ts`, with Tailwind's plugin
(`tailwindcss()`) after `jsails()`. `jsails()` goes first; it sets the JSX
runtime (`preact`, on both sides), the environments, their entries and their
output, so the config needs nothing else.

## Commands

| Command                 | What it does                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------- |
| `jsails build`          | Builds both environments, then runs the asset pass and the static export into `out/`                         |
| `jsails build --test`   | Builds the server environment and the project's `test/**/*.test.*` files into `dist/`; no client, no export  |
| `jsails sync`           | Writes the editor files and the `.jsails` sidecars under `.jsails/` (`.jsails/sfc` exists after every sync), printing why a component does not compile; run from every starter's `prepare` |
| `jsails typecheck`      | `jsails sync`, then `tsc --noEmit` over `tsconfig.json`, `tsconfig.client.json` and `tsconfig.config.json`, each `.jsails` error printed at its own position; a component that does not compile fails it too |
| `jsails lint`           | `jsails sync`, then the project's own ESLint and config over `.` and every `.jsails` component that type-checks, each message at its `.jsails` position (see [Lint](/docs/components#lint)) |
| `jsails lint --fix`     | The same, applying ESLint's fixes; in a `.jsails` file only a fix that edits the file's own text and still compiles as code |

`jsails build` runs the bundler in a process of its own, under
`NODE_ENV=production`, before it loads the app: loading the app imports the
modules the build wrote. It first reads where the app's tree is from the app
config, without loading anything built: the build compiles the `rootDir` the
config names (its own folder by default) and writes the client bundle below
the config's public directory, which the runtime then serves, and the Vite
config is the one beside the app config. `jsails dev` reads the same layout
once, when it starts. A build that fails prints the bundler's message (the
module, the position and the code frame of your source) and exits 1, leaving
the previous `dist/` in place.

An index error fails the build before either environment runs, naming every
file involved: two route files for one pattern, two components with one id, a
bare name with two providers. `jsails sync` reports the same errors and writes
nothing.

An app with no page, no `public/` and no plugin (the CLI preset) has nothing
to export, so `jsails build` stops after the modules.

## The server environment

The server environment compiles every module the runtime may load, one output
file per source (`pages/index.tsx` becomes `dist/pages/index.js`, with its
source map), so a stack trace names your file and line. Packages stay imports
that Node resolves; nothing from `node_modules` is copied into `dist/`.

Its entries are generated, never written to disk as source:

- `dist/manifest.js`, the application manifest: one literal `import()` per
  route, component, job, command, model and extension module. `jsails serve`,
  the static export and the CLI read what the app registers from it, and never
  list a directory (see [Routing](/docs/routing)).
- `dist/symbols.js`, the [bare names](/docs/symbols) with a lazy import of each
  provider, which `jsails console` offers at its prompt.

Every app module goes through one transform pipeline, in both environments:
the build contributions of the installed packages, then the import of the bare
names the module leaves free. The output keeps the order in which a module's
imports evaluate in its source.

## The client environment

The client entry is `client/main.tsx` (or `.ts`, `.jsx`, `.js`). Name others
with the `client` option; the first one is the entry a page loads by default:

```ts
import { jsails } from '@jsails/dev';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [jsails({ client: ['client/main.tsx', 'client/admin.ts'] })],
});
```

`client: []` builds no client bundle. Each output file is named
`<name>-<hash>.<ext>`, the stylesheet is one file for the whole bundle, and a
lazy chunk never imports the entry back. The build records what it wrote in
`dist/client.json`: per entry, its scripts, its stylesheets and the modules
they import (for `<link rel="modulepreload">`), and the list of every file
whose name holds its hash. The asset pass serves those files as immutable
(`Cache-Control: public, max-age=31536000, immutable`) at their bare URL.

The bundle lives in the app's public directory, which the runtime serves at
the site root, so its URL path and its folder are one choice: Vite's `base`
(`/assets/` by default) is the URL path, and the bundle is written to the
folder of that name below the public directory (`public/assets/`). Set
`base: '/static/'` and the files are written to `public/static/` and listed
as `/static/<name>-<hash>.js`. The build empties that folder first, so keep
hand-written files out of it. A base that names no folder below the site
root, such as an origin, a relative path or `/` itself, fails the build with
`build.unsupported_base`.

A module that reaches a `*.server.*` module from the client fails the build.

## `.jsails` components in the build

A [`.jsails` component](/docs/components) is lowered and compiled as the first
stage of both environments; a project without one never loads the compiler.
Its module is named by its component path: `pages/about.jsails`, and the
folder `pages/about/`, both become `dist/pages/about.js`, with a source map
that points at the `.jsails` lines. The scope rule resolves the names a
template leaves free from the same table as the [bare names](/docs/symbols):
a component is offered under its PascalCase file name (`ui/card.jsails` as
`Card`), from `ui/`, `islands/`, `components/` and the other autoload
directories. An island and a view resolve on the browser's side of the table,
every other kind on the server's. A component that does not compile fails the
build with each `sfc.*` diagnostic at its `file:line:column`, then
`build.sfc_failed`.

The server modules may import any component; the browser bundle only an
island and a view an island renders (`sfc.client_target` otherwise), compiled
to the same JavaScript as on the server, so the browser's first render of an
island is the server's. The default client entry is generated
(`virtual:jsails/client`): it registers every island of `islands/`, imports
the app's own entry, then the `.jsails` stylesheet (see
[Styles](/docs/view#styles)). `dist/client.json` keeps naming the default
entry by the app's file (`client/main.tsx`); an app with no client entry of
its own but with islands or styles gets one, named `virtual:jsails/client`,
and an entry that only gathers the stylesheet lists no script.

When the server modules are built, each live tag that a page the static
export renders mounts, in the page or a layout above it, is reported at the
tag as the warning `sfc.live_without_static_form`, naming the route, when
its component has neither a `<template static>` block nor
`staticRender: 'initial'`: the static export would refuse the page. The
export renders a page with a default export that does not export
`serverOnly`, has no `route` or one whose access is written
`publicAccess(…)` in its `definePage` call, and is either without
parameters or a dynamic page with `getStaticPaths`; of the not-found pages,
only the root one, as `404.html`. A page with any other access, a nested
not-found page and a dynamic page without paths are served only, so their
live tags are not reported.

`jsails build --test` compiles the components the test files import, so a
test imports `../ui/card.jsails` like a module.

## Linking the bundle: `clientAssets`

A layout links the bundle through `context.clientAssets(entry?)`. The HTTP
layer and the static export both attach it; it answers synchronously, from the
manifest read once per app (and again after a rebuild in development).

```tsx
import type { ComponentChildren } from 'preact';
import type { RequestContext } from 'jsails';

export function Document({
  context,
  children,
}: {
  context: RequestContext;
  children: ComponentChildren;
}) {
  const { scripts, styles, preloads } = context.clientAssets?.() ?? {
    scripts: [],
    styles: [],
    preloads: [],
  };
  return (
    <html lang="en">
      <head>
        {styles.map((href) => (
          <link key={href} rel="stylesheet" href={href} />
        ))}
        {preloads.map((href) => (
          <link key={href} rel="modulepreload" href={href} />
        ))}
        {scripts.map((src) => (
          <script key={src} type="module" src={src} />
        ))}
      </head>
      <body>{children}</body>
    </html>
  );
}
```

A `.jsails` layout, which may not hold a `<script>` element, writes the same
tags with `<ClientAssetTags>` from `jsails/view`: the stylesheets, the module
preloads and the module scripts, in that order, with the soft-navigation
markers (`data-turbo-track="reload"`, and `data-turbo-eval="false"` on a
script). It renders nothing without assets, as in a render with no request
context. The static starter's `pages/layout.jsails` does this:

```jsails path=pages/layout.jsails
<script lang="ts">
import { ClientAssetTags } from 'jsails/view';
</script>

<template>
  <html lang="en">
    <head>
      <meta charset="utf-8" />
      <ClientAssetTags :assets="context.clientAssets?.()" />
    </head>
    <body>
      <slot />
    </body>
  </html>
</template>
```

`nonce` is a prop of its own and never read from the assets: an app that
sends a nonce-based Content-Security-Policy passes
`:nonce="context.clientAssets?.().nonce"`, and every other app leaves the
request's nonce undrawn.

`clientAssets('client/admin.ts')` answers another entry, by its source path;
an entry the build does not have throws `client_assets.unknown_entry`. An app
without a client bundle gets empty lists. On a request the answer also carries
`nonce`, the request's CSP nonce, read only when a template uses it; the
static export has none. `@jsails/admin` loads the bundle on its pages this way,
so an island in admin markup hydrates.

## `.jsails/`

`jsails sync`, and every build, write what editors and the type checker read:

- `autoload.server.d.ts` and `autoload.client.d.ts`, the bare names each side
  may use; the server tsconfig includes the first, the client tsconfig the
  second;
- `register.d.ts`, the route patterns `jsails/api` types links with;
- `index.json`, the code index the introspection tools read;
- `sfc/`, in a project with a `.jsails` component: each component's
  TypeScript twin, its span table, and the declarations that let a `.ts`
  module import it, which the starters' `tsconfig.json` includes (`rootDirs`
  and `allowArbitraryExtensions` let `tsc` resolve `./card.jsails` through
  them). The sidecars of a deleted component are removed.

A file is rewritten only when its text changes, and nothing a running app
loads is there. Ignore the directory in version control; `prepare` writes it
after an install.

## Build contributions

A package adds a transform to the build of every app that installs it. Its
`package.json` names a module of its own in the `jsails.build` field:

```json
{
  "name": "@acme/markers",
  "jsails": { "build": "@acme/markers/build" }
}
```

That module's default export is a contribution:

```ts
import { defineBuildContribution } from '@jsails/dev';

export default defineBuildContribution({
  transform(code, { path, environment }) {
    if (!path.startsWith('pages/') || environment !== 'server') return undefined;
    return { code: code.replace('__BUILT_AT__', JSON.stringify(new Date().toISOString())) };
  },
});
```

The build reads the field of each direct dependency without running the app's
config, imports the declared modules in package-name order, and runs each
`transform` over every app module (below the project root, not under
`node_modules` or `.jsails/`) on both environments, before bare names are
imported. A contribution is a pure function of its arguments; return a `map`
when the rewrite moves lines. A declared module that does not load, or exports
no contribution, fails the build (`build.invalid_contribution`).

## Development

`jsails dev` runs the same build, without the asset pass and the export, then
serves the app and watches the project. A burst of saves starts one build;
saves during a build start exactly one more. When the server modules changed,
the server restarts; when only the client bundle changed, open pages reload. A
failed build is printed, and the running server keeps its code.
