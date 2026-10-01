---
title: Bare Names
order: 14
section: Extending
---

# Bare Names

A JSails author writes `export default defineService(...)` or `<Layout>` with no
import. The name is not a global: the build writes the import. Every identifier
a module leaves free is looked up in one table, and a real named import of its
provider is added to the compiled module, server and browser alike.
Nothing is ever put on `globalThis`, so a bare name costs what an import costs,
tree-shakes like one, and means one thing.

## Where names come from

| Provider | Names | Written on |
| --- | --- | --- |
| The framework's catalog | the table below | the side each entry states |
| An installed plugin | the `autoload` list of its [manifest](/docs/plugins) | the side each entry states |
| `app/composables/`, `app/utils/`, `shared/` | every named value export | server and client |
| `ui/` | every PascalCase named value export | server and client |
| `server/`, `models/`, `jobs/`, `commands/`, `services/`, `extensions/`, `components/` | the named value exports | server |

A default export and a type-only export are not bare names. A barrel that
re-exports another provider's symbol is not a second provider of it. `pages/` and
`api/` use bare names and provide none.

The framework's catalog is a short fixed list, not everything the framework
exports: the rest is an explicit import from its subpath.

| From | Side | Names |
| --- | --- | --- |
| `jsails/api` | server | `defineApi`, `definePage`, `publicAccess`, `resourcePolicy` |
| `jsails/api` | server and client | `Respond`, `defineSerializer`, `paginate`, `paginateArray` |
| `jsails/cache` | server | `createCacheTags`, `defineCache`, `withLease` |
| `preact/hooks` | server and client | `useCallback`, `useContext`, `useDebugValue`, `useEffect`, `useErrorBoundary`, `useId`, `useImperativeHandle`, `useLayoutEffect`, `useMemo`, `useReducer`, `useRef`, `useState` |
| `@preact/signals` | server and client | `useComputed`, `useModel`, `useSignal`, `useSignalEffect` |
| `jsails/data` | server and client | `defineData`, `defineDataList` |
| `jsails/extensions` | server and client | `createServiceToken`, `defineEvent`, `defineOperation`, `definePlugin` |
| `jsails/i18n/server` | server | `I18n` |
| `jsails/render-to-string` | server | `renderToString` |
| `jsails/pages` | server | `reply`, `revalidatePath`, `revalidateTag` |
| `jsails/seo` | server | `defineMetadata`, `fontFace`, `imageAttrs`, `jsonLd` |
| `jsails/server-components` | server | `defineAction`, `defineComponent`, `defineForm`, `defineLiveComponent`, `defineNestedComponent`, `defineServerComponent`, `defineStyle`, `download`, `redirect`, `serverAction` |
| `jsails/services` | server | `defineService`, `Service` |
| `jsails/support` | server and client | `Arr`, `Async`, `Encoding`, `Num`, `Str`, `Time`, `Url` |
| `jsails/validation` | server and client | `validateFields` |
| `jsails/zod` | server | `z` |

Types are included: `z.infer<typeof schema>` needs no import. A class
(`Service`) is a type as well as a value. `defineJob` is not in the list: which
package runs an app's jobs is the app's choice, so a job imports its own.

## One provider per name

Two providers of one name fail the build, whichever kinds they are: two project
modules, a project module and a plugin, or a project module and the framework.
The `duplicate_symbol` error names them all, and nothing is written. Rename one,
or stop exporting it.

A name the language or the platform defines (`fetch`, `URL`, `document`, a
reserved word) is never a bare name, so `fetch` means the platform's in every
module that does not say otherwise. A plugin that lists one fails the build
(`invalid_autoload`). A project export that has one (a model `Comment`, a
component `Image`) is imported by the modules that use it.

A name a module binds itself (an import, a parameter, a declaration) is never
looked up, so an explicit import of the same name is always fine.

## What the build does

[The build](/docs/build) imports the bare names, in one transform shared by the
server modules and the client bundle:

- It indexes the project into one table: the framework's names, those of the
  installed plugins, and the project's own exports.
- Each module that leaves a name of the table free gets a real named import of
  its provider, the module's own file for a project export, with the names its
  side may use: the server the whole table, the client only browser-safe ones.
  The source map moves with it, so a stack trace still names your line.
- `jsails sync` (and every build) writes `.jsails/autoload.server.d.ts` and
  `.jsails/autoload.client.d.ts`. The server tsconfig includes the first and the
  client tsconfig the second, so a name that type-checks on a side is one that
  can be imported there.
- `jsails console` puts the table's names into its REPL's own context, from
  `dist/symbols.js`, each bound to the export it is (a `.jsails` component is
  its module's default).

A module the build does not compile imports what it uses: a root `jsails.*.js`
config module, `vite.config.ts` and `jamal.config.ts` (type-checked by their own
`tsconfig.config.json`, where no bare name is declared), a plain Node script.

## Import cycles

Two modules that use each other's names import each other. That is fine for what
a function reads when it is called later. It is not fine for what a module reads
while it evaluates, such as a base class: which of the two runs first depends on
which one is imported first. With the imports the build adds written out:

```text
// services/a.ts
import { Beta } from './b.js';

export class Alpha extends Beta {}
```

```text
// services/b.ts
import { Alpha } from './a.js';

export class Beta {
  make() {
    return new Alpha();
  }
}
```

The build evaluates every import cycle in the order ESM would, from each of its
modules, and reports a read that fails as an `eval_cycle` error at its line. It
follows `extends`, decorators, static members, initializers, and the functions
and classes they call by name. What an `async` function reads after its first
`await` comes later and is not reported, unless a module of the cycle's graph
has a top-level `await`. Read the name inside a function that is called later, or
move one of the two definitions.

## Plugins

A plugin package lists its names in the `jsails` field of its `package.json`:

```json
{
  "name": "@acme/money",
  "jsails": {
    "autoload": [{ "name": "formatMoney", "from": "@acme/money", "sides": "both" }]
  }
}
```

`name` is none the language or the platform defines. `from` is the package or one
of its subpaths. `sides` is `server` or `both`, and
`type: true` marks a class. Only an app's direct dependencies are read.

## Related

- [Conventions](/docs/conventions): the directories that provide names.
- [Plugins](/docs/plugins): the manifest.
- [CLI](/docs/cli): the build commands.
