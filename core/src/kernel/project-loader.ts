/**
 * The application manifest and the project loader that hands it to the
 * kernel.
 *
 * The build's project index (`@jsails/dev`) is the only thing that scans a
 * project. It writes one module, the {@link AppManifest}: the files of
 * `pages/` and `api/`, the jobs, commands, server components, the model
 * registry and the convention hooks, each pointing by source id into
 * `modules`, where every project module the runtime may load has one literal
 * `import()` thunk. Nothing at runtime walks a directory or imports a path it
 * computed: routing, server components, models, jobs and commands read the
 * manifest, and `manifest.modules` is the one place a module reference
 * resolves.
 *
 * A {@link ProjectLoader} produces the manifest. {@link staticProjectLoader}
 * serves one built in code (tests, in-memory apps); `builtProjectLoader`
 * (`built-project-loader.ts`) imports a built app's. The development loader
 * arrives with the dev server rework. This module is the contract alone and
 * loads no Node builtin, so the extension runner can import it.
 */

import { defineErrors, type ErrorRegistry } from '../errors/registry.js';
import type { ModuleRef } from '../plugins/contract/module-ref.js';
import type { RouteModuleRef, RouteSource, RouteSources } from '../routing/routes.js';

/**
 * The manifest format version the runtime reads.
 *
 * @public
 */
export const APP_MANIFEST_VERSION = 1;

/**
 * The compiled manifest's path below the application root.
 *
 * @public
 */
export const BUILT_MANIFEST_PATH = 'dist/.jsails/manifest.js';

/**
 * A literal `import()` of one project module.
 *
 * @public
 */
export type ModuleLoader = () => Promise<unknown>;

/**
 * One file of `pages/` or `api/`.
 *
 * @public
 */
export interface ManifestRouteFile {
  /** The posix path below its directory, e.g. `blog/[slug].tsx`. */
  readonly path: string;
  /** The project-relative source id, a key of {@link AppManifest.modules}. */
  readonly file: string;
}

/**
 * A job or command module and the name it is known by.
 *
 * @public
 */
export interface ManifestNamedModule {
  /** The path-derived name (`billing.sendInvoice`, `db:report`). */
  readonly name: string;
  /** The project-relative source id, a key of {@link AppManifest.modules}. */
  readonly file: string;
}

/**
 * A server component the build found under `components/`.
 *
 * @public
 */
export interface ManifestComponent {
  /** The id it is served and signed under: its path below `components/`, kebab-cased. */
  readonly id: string;
  /** The project-relative source id, a key of {@link AppManifest.modules}. */
  readonly file: string;
  /** The export holding its definition. */
  readonly exportName: string;
}

/**
 * Convention modules the app may provide, by source id.
 *
 * @public
 */
export interface ManifestHooks {
  /** `app/access.ts`: the app's default page and API policies. */
  readonly access?: string;
  /** `app/error.ts`: its default export receives every unexpected request failure. */
  readonly error?: string;
  /** `pages/_error.tsx`: its default export renders the HTML error page. */
  readonly errorPage?: string;
}

/**
 * Everything the runtime loads from a project, as the build found it.
 *
 * @public
 */
export interface AppManifest {
  readonly version: typeof APP_MANIFEST_VERSION;
  /** One loader per project module, by project-relative posix source id. */
  readonly modules: Readonly<Record<string, ModuleLoader>>;
  /** The files of `pages/` (routes, layouts, error and not-found pages). */
  readonly pages: readonly ManifestRouteFile[];
  /** The files of `api/`. */
  readonly api: readonly ManifestRouteFile[];
  /** The `*.job.ts` modules under `jobs/`. */
  readonly jobs: readonly ManifestNamedModule[];
  /** The modules under `commands/`. */
  readonly commands: readonly ManifestNamedModule[];
  /** The server components under `components/`. */
  readonly components: readonly ManifestComponent[];
  /** Import the generated model registry; absent when the app has no models. */
  readonly models?: ModuleLoader;
  readonly hooks: ManifestHooks;
}

/**
 * The source of an application's {@link AppManifest}.
 *
 * @public
 */
export interface ProjectLoader {
  /** The manifest; the same value on every call. */
  manifest(): Promise<AppManifest>;
  /** Release what the loader holds (a development loader's watcher). */
  close(): Promise<void>;
}

const PROJECT_ERRORS = {
  invalid_manifest: {
    kind: 'invalid',
    message: 'the application manifest is malformed: {problem}',
    context: {
      problem: [
        'not_an_object',
        'version',
        'modules',
        'pages',
        'api',
        'jobs',
        'commands',
        'components',
        'models',
        'hooks',
        'unknown_module',
      ],
    },
    suggestion: 'rebuild the app (jsails build:meta, then tsc) to regenerate it',
  },
  load_failed: {
    kind: 'internal',
    message: 'the application manifest failed to import',
    suggestion: 'the cause names what failed while it evaluated; rebuild the app',
  },
  unknown_module_ref: {
    kind: 'invalid',
    message: 'a module reference names no module the build found',
    suggestion:
      'a moduleRef id is a path below app/ without its extension, of a file tsconfig.json includes; rebuild after adding it',
  },
  manifest_missing: {
    kind: 'unavailable',
    message: 'the application has no built manifest',
    suggestion: 'build the app first (npm run build), which writes dist/.jsails/manifest.js',
  },
} as const;

/**
 * The project loader's codes, `project.*`: a malformed manifest, one that
 * fails to import, a module reference it does not list, and a command that
 * needs a built app finding none.
 *
 * @public
 */
export const ProjectErrors: ErrorRegistry<'project', typeof PROJECT_ERRORS> = defineErrors(
  'project',
  PROJECT_ERRORS,
);

type ManifestProblem = (typeof PROJECT_ERRORS.invalid_manifest.context.problem)[number];

/**
 * The manifest of a project with nothing in it.
 *
 * @public
 */
export const EMPTY_APP_MANIFEST: AppManifest = Object.freeze({
  version: APP_MANIFEST_VERSION,
  modules: Object.freeze({}),
  pages: Object.freeze([]),
  api: Object.freeze([]),
  jobs: Object.freeze([]),
  commands: Object.freeze([]),
  components: Object.freeze([]),
  hooks: Object.freeze({}),
});

const HOOK_NAMES = [
  'access',
  'error',
  'errorPage',
] as const satisfies readonly (keyof ManifestHooks)[];

/** Every manifest {@link defineAppManifest} returned, so a second check is free. */
const CHECKED = new WeakSet<object>([EMPTY_APP_MANIFEST]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(problem: ManifestProblem): never {
  throw new ProjectErrors.Error('invalid_manifest', { problem });
}

function readList<T>(
  value: unknown,
  problem: ManifestProblem,
  keys: readonly (keyof T & string)[],
  modules: Readonly<Record<string, unknown>>,
): readonly T[] {
  if (!Array.isArray(value)) fail(problem);
  return Object.freeze(
    value.map((item: unknown) => {
      if (!isRecord(item) || !keys.every((key) => typeof item[key] === 'string')) fail(problem);
      if (typeof modules[item['file'] as string] !== 'function') fail('unknown_module');
      return Object.freeze(Object.fromEntries(keys.map((key) => [key, item[key]]))) as T;
    }),
  );
}

/**
 * Check a manifest's shape and freeze it: every list entry names a module
 * `modules` can load. The loaders call it, so a hand-edited or stale file
 * fails when the app is assembled, not on the request that reaches it.
 *
 * @throws `project.invalid_manifest` naming the malformed part.
 * @public
 */
export function defineAppManifest(value: AppManifest): AppManifest {
  const raw: unknown = value;
  if (!isRecord(raw)) fail('not_an_object');
  if (CHECKED.has(raw)) return value;
  if (raw['version'] !== APP_MANIFEST_VERSION) fail('version');
  const modulesValue = raw['modules'];
  if (!isRecord(modulesValue)) fail('modules');
  const modules: Record<string, ModuleLoader> = Object.create(null) as Record<string, ModuleLoader>;
  for (const [id, load] of Object.entries(modulesValue)) {
    if (typeof load !== 'function') fail('modules');
    modules[id] = load as ModuleLoader;
  }
  const models = raw['models'];
  if (models !== undefined && typeof models !== 'function') fail('models');
  const hooks = raw['hooks'];
  if (!isRecord(hooks)) fail('hooks');
  const checkedHooks: Partial<Record<keyof ManifestHooks, string>> = {};
  for (const name of HOOK_NAMES) {
    const file = hooks[name];
    if (file === undefined) continue;
    if (typeof file !== 'string' || modules[file] === undefined) fail('hooks');
    checkedHooks[name] = file;
  }
  const manifest: AppManifest = Object.freeze({
    version: APP_MANIFEST_VERSION,
    modules: Object.freeze(modules),
    pages: readList<ManifestRouteFile>(raw['pages'], 'pages', ['path', 'file'], modules),
    api: readList<ManifestRouteFile>(raw['api'], 'api', ['path', 'file'], modules),
    jobs: readList<ManifestNamedModule>(raw['jobs'], 'jobs', ['name', 'file'], modules),
    commands: readList<ManifestNamedModule>(raw['commands'], 'commands', ['name', 'file'], modules),
    components: readList<ManifestComponent>(
      raw['components'],
      'components',
      ['id', 'file', 'exportName'],
      modules,
    ),
    ...(models === undefined ? {} : { models: models as ModuleLoader }),
    hooks: Object.freeze(checkedHooks),
  });
  CHECKED.add(manifest);
  return manifest;
}

/**
 * The module reference of source id `file`: what route entries and every
 * other manifest consumer load through.
 *
 * @throws `project.invalid_manifest` (`unknown_module`) when the manifest lists no such module.
 * @public
 */
export function manifestModule(manifest: AppManifest, file: string): RouteModuleRef {
  const load = manifest.modules[file];
  if (typeof load !== 'function') fail('unknown_module');
  return Object.freeze({ file, load });
}

/** The source extensions a module reference may stand for, in order. */
const REFERENCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs'] as const;

/**
 * The module of `manifest` that `moduleRef('app/policies/post')` names: the
 * `app/` source file with that path and any module extension.
 *
 * @throws `project.unknown_module_ref` when the build listed no such module.
 * @public
 */
export function resolveModuleRef(manifest: AppManifest, ref: ModuleRef<unknown>): RouteModuleRef {
  for (const extension of REFERENCE_EXTENSIONS) {
    const file = `${ref.id}${extension}`;
    if (manifest.modules[file] !== undefined) return manifestModule(manifest, file);
  }
  throw new ProjectErrors.Error('unknown_module_ref');
}

/**
 * The route files of a manifest, as the route law takes them.
 *
 * @public
 */
export function manifestRouteSources(manifest: AppManifest): RouteSources {
  const sources = (files: readonly ManifestRouteFile[]): readonly RouteSource[] =>
    files.map((entry) => ({ path: entry.path, module: manifestModule(manifest, entry.file) }));
  return { pages: sources(manifest.pages), api: sources(manifest.api) };
}

/**
 * A loader serving `manifest`, checked once.
 *
 * @public
 */
export function staticProjectLoader(manifest: AppManifest): ProjectLoader {
  const checked = defineAppManifest(manifest);
  return Object.freeze({
    manifest: () => Promise.resolve(checked),
    close: () => Promise.resolve(),
  });
}
