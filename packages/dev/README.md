# @jsails/dev

The build of [JSails](https://jsails.org): the `jsails()` Vite plugin, the project index it builds from, and the steps behind `jsails build`, `jsails sync`, `jsails typecheck` and `jsails lint` (the project's own ESLint, `.jsails` components linted through their shadows). It is a development dependency of the app, never loaded by a running server.

```sh
npm install --save-dev @jsails/dev vite
```

```ts
// vite.config.ts
import { jsails } from '@jsails/dev';
import { defineConfig } from 'vite';

export default defineConfig({ plugins: [jsails()] });
```

`jsails()` declares two Vite environments over one read of the project: the server modules, compiled to `dist/` one output file per source, and the client bundle (`client/main.tsx` by default, the `client` option names others), written under hashed names to the folder of the app's public directory that Vite's `base` names (`public/assets/`, served at `/assets/`, by default) and recorded in `dist/client.json`. `jsails build` runs it in a child process before it loads the app, over the `rootDir` and the public directory the app config names, with the Vite config beside the app config; `tsc` only type-checks.

The index reads the tree once (`pages/`, `api/`, `components/`, `jobs/`, `commands/`, `models/`, `islands/`, the autoload directories, and the hooks `app/access.ts`, `app/error.ts` and `pages/_error.tsx`) and refuses the build when it has an error: two route files with one pattern, two components with one id, two jobs, commands or islands with one name, a `.jsails` file beside a module of the same name, a `public/` file at a route's URL, an autoloaded module or a `.jsails` script that does not parse, or a model it cannot read. Each error names every file involved, project-relative, and never quotes source text.

The server environment's generated entries:

- `dist/manifest.js`: the application manifest, one literal `import()` per route, component, job, command, hook, model and `app/` module. The runtime reads what the app registers from it and never lists a directory.
- `dist/symbols.js`: the bare names and a lazy import of each provider, for `jsails console`.

Every app module, on both sides, goes through the build contributions of the installed packages (a package names a module in the `jsails.build` field of its `package.json`, whose default export is `defineBuildContribution({ transform })`) and then the import of the bare names it leaves free.

`jsails sync` writes the editor files under `.jsails/`, each only when its text changes: `register.d.ts` (every route pattern, so `defineApi` and `definePage` accept only a pattern the tree has), `autoload.server.d.ts` and `autoload.client.d.ts` (the bare names of each side), and `index.json` (the code index the introspection tools read). Nothing a running app loads is there.

A component's id is its path under `components/` (`components/admin/user-card.tsx` is `admin/user-card`, and so is the folder `components/admin/user-card/user-card.jsails`); a definition does not name itself.

`createProjectIndex(rootDir)` exposes the same index to tools: `update(path, source)` applies one file change, and `snapshot()` equals a fresh scan of the tree after any sequence of changes.

Documentation: <https://jsails.org/docs/build>
