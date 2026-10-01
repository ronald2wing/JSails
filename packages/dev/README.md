# @jsails/dev

The build-time half of [JSails](https://jsails.org): the project index that `jsails build:meta` runs before `tsc`. It is a development dependency of the app, never loaded by a running server.

```sh
npm install --save-dev @jsails/dev
```

`jsails build:meta` resolves this package from the project root and calls its `runBuildMeta`. It indexes the tree once (`pages/`, `api/`, `components/`, `jobs/`, `commands/`, `models/`, `islands/`, the autoload directories, and the hooks `app/access.ts`, `app/error.ts` and `pages/_error.tsx`) and refuses to write anything when the index has an error: two route files with one pattern, two components with one id, two jobs, commands or islands with one name, a `.jsails` file beside a module of the same name, a `public/` file at a route's URL, an autoloaded module or a `.jsails` script that does not parse, or a model it cannot read. Each error names every file involved, project-relative, and never quotes source text.

On a clean tree it writes, under `.jsails/`:

- `manifest.ts`: the application manifest, one literal `import()` per route, component, job, command, hook and `app/` module, which the app's `tsc` compiles to `dist/.jsails/manifest.js`. The runtime reads its routes, components, jobs, commands, hooks and models from that file and never lists a directory.
- `register.d.ts`: every route pattern and its kind, so `defineApi` and `definePage` accept only a pattern the tree has.
- `index.json`: the code index the introspection tools read, with a fingerprint of the sources it was built from.
- `models.registry.ts` and the symbol tables (`autoload.json`, the auto-import declarations).

A component's id is its path under `components/` (`components/admin/user-card.tsx` is `admin/user-card`, and so is the folder `components/admin/user-card/user-card.jsails`); a definition does not name itself.

`createProjectIndex(rootDir)` exposes the same index to tools: `update(path, source)` applies one file change, and `snapshot()` equals a fresh scan of the tree after any sequence of changes.

Documentation: <https://jsails.org/docs/conventions>
