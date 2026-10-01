/**
 * The project index: one scan of an app's convention and autoload
 * directories into everything the build emits and reports.
 *
 * `createProjectIndex(rootDir)` walks the tree once and keeps, per file, only
 * what its own bytes decide: its content hash, its parsed autoload exports,
 * and its model extraction. Everything else (what each path is, the route
 * table, component ids, job and command names, the autoload registry, the
 * diagnostics) is derived from those records and the set of paths, by pure
 * functions, whenever a snapshot is asked for. `update(path, source)` replaces
 * one record, so an incremental index equals a fresh scan of the same tree by
 * construction: only per-file facts are cached, and they are keyed by path
 * and recomputed from the new bytes.
 *
 * Every rule comes from core's build toolkit (`jsails/build`), so the
 * build, the compiler and the runtime read one table. Diagnostics are
 * value-free: they name project-relative files, never source text.
 */

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  loadBuildToolkit,
  type AutoloadFileExports,
  type AutoloadRegistry,
  type AutoloadSourceFile,
  type BuildToolkit,
  type ExtractedModel,
  type IndexedRoute,
  type ModelExtraction,
  type SfcKind,
} from 'jsails/build';

import { readAppCompiler, type AppCompiler } from './app-compiler.js';
import { classifyPath, type HookName, type PathClass } from './classify.js';
import { ProjectIndexErrors } from './index-errors.js';

/**
 * One problem the index found, naming every file involved.
 *
 * @internal
 */
export interface IndexDiagnostic {
  readonly severity: 'error' | 'warning';
  /** A stable code: `duplicate_route`, `duplicate_component_id`, `unresolved_model`, ... */
  readonly code: string;
  readonly message: string;
  /** The project-relative files involved, the first one where it was found. */
  readonly files: readonly string[];
  /** The 1-based position in `files[0]`, when the problem has one. */
  readonly line?: number;
  readonly column?: number;
}

/**
 * A route or other module file the manifest lists by path.
 *
 * @internal
 */
export interface IndexedRouteFile {
  /** The posix path below `pages/` or `api/`. */
  readonly path: string;
  /** The project-relative source id. */
  readonly file: string;
}

/**
 * A server component the index found.
 *
 * @internal
 */
export interface IndexedComponentFile {
  readonly id: string;
  readonly file: string;
  readonly exportName: string;
  /** Whether the runtime imports it: a `.jsails` component is not imported until it compiles with the app. */
  readonly importable: boolean;
}

/**
 * A job or command module and its path-derived name.
 *
 * @internal
 */
export interface IndexedNamedFile {
  readonly name: string;
  readonly file: string;
}

/**
 * A `.jsails` file: its kind, and the symbols it defines (its default export
 * under the PascalCase name of its component path, and what its `<script>`
 * exports by name).
 *
 * @internal
 */
export interface IndexedSfcFile {
  readonly file: string;
  readonly kind: SfcKind;
  readonly symbol: string;
  readonly exports: readonly string[];
}

/**
 * A `.jsails` island and the id it hydrates under.
 *
 * @internal
 */
export interface IndexedIsland {
  readonly id: string;
  readonly file: string;
}

/**
 * An autoload module and the symbols it contributes.
 *
 * @internal
 */
export interface IndexedAutoloadModule {
  readonly relative: string;
  readonly context: string;
  readonly autoloadable: boolean;
  readonly symbols: readonly { readonly name: string; readonly context: string }[];
}

/**
 * Everything the index knows about the tree, canonical and frozen: two
 * indexes of the same tree produce deep-equal snapshots.
 *
 * @internal
 */
export interface ProjectSnapshot {
  /** Every indexed file and its content hash, sorted by path. */
  readonly files: readonly { readonly path: string; readonly sha256: string }[];
  /** The content fingerprint of the tree's fingerprint inputs. */
  readonly fingerprint: string;
  /** The route files the runtime loads: `pages/` and `api/`, `.jsails` files and their parts excluded. */
  readonly pages: readonly IndexedRouteFile[];
  readonly api: readonly IndexedRouteFile[];
  /** The route table of the source tree, `.jsails` routes included. */
  readonly routes: readonly IndexedRoute[];
  readonly components: readonly IndexedComponentFile[];
  readonly jobs: readonly IndexedNamedFile[];
  readonly commands: readonly IndexedNamedFile[];
  /** The models, sorted by class name. */
  readonly models: readonly ExtractedModel[];
  /** The convention hooks, by source id. */
  readonly hooks: Readonly<Partial<Record<HookName, string>>>;
  /** The `app/` modules a `moduleRef` may name, by source id. */
  readonly appModules: readonly string[];
  /** Every `.jsails` file. The manifest imports none of them. */
  readonly sfc: readonly IndexedSfcFile[];
  readonly islands: readonly IndexedIsland[];
  readonly autoload: readonly IndexedAutoloadModule[];
  readonly diagnostics: readonly IndexDiagnostic[];
}

/**
 * What one {@link ProjectIndex.update} did.
 *
 * @internal
 */
export type IndexChange = 'added' | 'changed' | 'removed' | 'unchanged' | 'ignored';

/**
 * A live index of one project tree.
 *
 * @internal
 */
export interface ProjectIndex {
  readonly rootDir: string;
  /**
   * Replace the record of the file at project-relative posix path `path`
   * with `source` (its new bytes), or remove it (`null`). A path the index
   * does not read is `ignored`.
   */
  update(path: string, source: string | null): IndexChange;
  /** The current snapshot; the same value until the next change. */
  snapshot(): ProjectSnapshot;
  /** The resolved autoload registry, for the symbol artifacts. */
  autoload(): AutoloadRegistry;
}

/** Parsed autoload exports, or the value-free reason the module did not parse. */
type ExportsRecord =
  | { readonly ok: true; readonly exports: AutoloadFileExports }
  | { readonly ok: false; readonly code: string; readonly message: string };

/** What the index caches for one file: only what its bytes decide. */
interface FileRecord {
  readonly path: string;
  readonly sha256: string;
  readonly exports?: ExportsRecord;
  readonly model?: ModelExtraction;
}

const NO_EXPORTS: AutoloadFileExports = Object.freeze({
  names: Object.freeze([]),
  stars: Object.freeze([]),
});

/** The directory of static files; the index knows their names, never their bytes. */
const PUBLIC_DIR = 'public';

/** A route reference the analysis never loads. */
function unloadable(): Promise<unknown> {
  return Promise.reject(new ProjectIndexErrors.Error('route_not_loadable'));
}

function sha256(source: string): string {
  return createHash('sha256').update(source).digest('hex');
}

function errorCode(error: unknown): string {
  const code = (error as { readonly code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'unparseable';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'the module could not be read';
}

/** The record of one file from its bytes. */
function readRecord(
  toolkit: BuildToolkit,
  rootDir: string,
  path: string,
  source: string,
): FileRecord {
  const absolute = join(rootDir, ...path.split('/'));
  const record: { -readonly [K in keyof FileRecord]: FileRecord[K] } = {
    path,
    sha256: sha256(source),
  };
  const top = path.slice(0, path.indexOf('/'));
  if (path.endsWith('.jsails')) {
    try {
      const names = toolkit.readSfcExports(source, absolute, path);
      record.exports = { ok: true, exports: Object.freeze({ names, stars: NO_EXPORTS.stars }) };
    } catch (error) {
      record.exports = { ok: false, code: errorCode(error), message: errorMessage(error) };
    }
    return Object.freeze(record);
  }
  // A module of no autoload directory is read too when its path may make it
  // the script of a `.jsails` folder; whether it is one depends on its neighbours.
  if (toolkit.autoloadContextOf(path) !== undefined || isFolderScriptPath(path)) {
    try {
      record.exports = {
        ok: true,
        exports: toolkit.readAutoloadExports(source, absolute, path, true),
      };
    } catch (error) {
      record.exports = { ok: false, code: errorCode(error), message: errorMessage(error) };
    }
  }
  if (top === toolkit.CONVENTION_DIRS.models) {
    record.model = toolkit.extractModelSource(source, absolute);
  }
  return Object.freeze(record);
}

/** Whether `path` is named like a `.jsails` folder's script: `D/x/x.ts`. */
function isFolderScriptPath(path: string): boolean {
  const segments = path.split('/');
  return segments.at(-1) === `${segments.at(-2) ?? ''}.ts`;
}

/** Group `items` by `key`, keeping only the keys more than one item shares. */
function duplicates<T>(items: readonly T[], key: (item: T) => string): readonly (readonly T[])[] {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const name = key(item);
    const group = groups.get(name);
    if (group === undefined) groups.set(name, [item]);
    else group.push(item);
  }
  return [...groups.values()].filter((group) => group.length > 1);
}

function byPath(a: { readonly path: string }, b: { readonly path: string }): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

function byString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The extensions a `.jsails` file's script twin would carry. */
const TWIN_EXTENSIONS = ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs'] as const;

/**
 * What no relative import specifier can name: Node reads a specifier as a URL
 * (`%`, `#`, `?` and `\` are not the characters they look like) and `tsc`
 * reads it as a path, so no escaping satisfies both; a line break ends the literal.
 */
const UNIMPORTABLE = /[%#?\\\n\r\u2028\u2029]/;

/** Derive the snapshot and the autoload registry from the records. Pure. */
function derive(
  toolkit: BuildToolkit,
  rootDir: string,
  compiler: AppCompiler,
  records: ReadonlyMap<string, FileRecord>,
  publicFiles: ReadonlySet<string>,
): { readonly snapshot: ProjectSnapshot; readonly autoload: AutoloadRegistry } {
  const paths = [...records.keys()].sort(byString);
  const exists = (path: string): boolean => records.has(path);
  const classes = new Map<string, PathClass>(
    paths.map((path) => [path, classifyPath(toolkit, path, exists, compiler)]),
  );
  const diagnostics: IndexDiagnostic[] = [];

  // Routes: the source table (with `.jsails` routes) for diagnostics and the
  // code index; the runtime list without them, since the runtime imports it.
  const routeSources = { pages: [] as IndexedRouteFile[], api: [] as IndexedRouteFile[] };
  const pages: IndexedRouteFile[] = [];
  const api: IndexedRouteFile[] = [];
  for (const path of paths) {
    const route = classes.get(path)?.route;
    if (route === undefined) continue;
    const entry = Object.freeze({ path: route.path, file: path });
    routeSources[route.dir].push(entry);
    if (classes.get(path)?.importable === true) (route.dir === 'pages' ? pages : api).push(entry);
  }
  const toSource = (entry: IndexedRouteFile) => ({
    path: entry.path,
    module: { file: entry.file, load: unloadable },
  });
  const analysis = toolkit.analyzeRoutes({
    pages: routeSources.pages.map(toSource),
    api: routeSources.api.map(toSource),
  });
  for (const problem of analysis.problems) {
    diagnostics.push({
      severity: 'error',
      code: problem.code,
      message: problem.message,
      files: problem.files,
    });
  }
  const routes: IndexedRoute[] = analysis.manifest.entries.map((entry) =>
    Object.freeze({
      kind: entry.kind,
      route: entry.route,
      dynamic: entry.dynamic,
      catchAll: entry.catchAll,
      optionalCatchAll: entry.optionalCatchAll === true,
      params: Object.freeze([...entry.params]),
      file: entry.file,
      layoutCount: entry.layouts?.length ?? 0,
    }),
  );

  // A static file at a route's own URL would take it, as an app's assembly
  // refuses too: only a literal pattern is one URL.
  for (const route of routes) {
    const file = `${PUBLIC_DIR}${route.route}`;
    if (!route.dynamic && publicFiles.has(file) && toolkit.validateAssetPath(route.route)) {
      diagnostics.push({
        severity: 'error',
        code: 'public_file_shadows_route',
        message: `"${file}" and "${route.file}" answer the same URL`,
        files: [route.file, file],
      });
    }
  }

  // Components, jobs, commands, hooks.
  const components: IndexedComponentFile[] = [];
  const jobs: IndexedNamedFile[] = [];
  const commands: IndexedNamedFile[] = [];
  const hooks: Partial<Record<HookName, string>> = {};
  const hookFiles: { readonly hook: HookName; readonly file: string }[] = [];
  const appModules: string[] = [];
  const sfc: IndexedSfcFile[] = [];
  const islands: IndexedIsland[] = [];
  for (const path of paths) {
    const kind = classes.get(path);
    if (kind === undefined) continue;
    if (kind.uncompiled === true) {
      diagnostics.push({
        severity: 'warning',
        code: 'uncompiled_module',
        message: `"${path}" is not part of the app: its tsc does not compile the file (a JavaScript source needs "allowJs" in tsconfig.json)`,
        files: [path],
      });
    }
    if (kind.component !== undefined) {
      components.push(
        Object.freeze({
          id: kind.component.id,
          file: path,
          exportName: kind.component.exportName,
          importable: kind.importable,
        }),
      );
    }
    if (kind.job !== undefined) jobs.push(Object.freeze({ name: kind.job.name, file: path }));
    if (kind.command !== undefined) {
      if (kind.command.valid) {
        commands.push(Object.freeze({ name: kind.command.name, file: path }));
      } else {
        diagnostics.push({
          severity: 'warning',
          code: 'invalid_command_name',
          message: `"${path}" is not a command: its path is no command name (lowercase words)`,
          files: [path],
        });
      }
    }
    if (kind.hook !== undefined) {
      hookFiles.push({ hook: kind.hook, file: path });
      if (kind.importable) hooks[kind.hook] ??= path;
    }
    if (kind.referable === true) appModules.push(path);
    if (kind.island !== undefined) {
      islands.push(Object.freeze({ id: kind.island.id, file: path }));
    }
    if (kind.sfc !== undefined) {
      const script = toolkit.sfcFolderScript(path);
      const parsed = [path, script]
        .map((source) => (source === undefined ? undefined : records.get(source)?.exports))
        .flatMap((read) => (read?.ok === true ? read.exports.names : []));
      const name = toolkit.sfcComponentPath(path).split('/').at(-1) ?? path;
      sfc.push(
        Object.freeze({
          file: path,
          kind: kind.sfc,
          symbol: toolkit.pascalCase(name.slice(0, -'.jsails'.length)),
          exports: Object.freeze([...new Set(parsed)].sort(byString)),
        }),
      );
      const read = records.get(path)?.exports;
      if (read?.ok === false) {
        diagnostics.push({
          severity: 'error',
          code: `sfc.${read.code}`,
          message: `the <script> of "${path}" is not a module the index can read`,
          files: [path],
        });
      }
    }
  }
  for (const group of duplicates(hookFiles, (entry) => entry.hook)) {
    const files = group.map((entry) => entry.file);
    diagnostics.push({
      severity: 'error',
      code: 'duplicate_hook',
      message: `the ${group[0]?.hook ?? ''} hook is defined by both "${files[0] ?? ''}" and "${files[1] ?? ''}"`,
      files,
    });
  }
  for (const group of duplicates(islands, (island) => island.id)) {
    const files = group.map((island) => island.file);
    diagnostics.push({
      severity: 'error',
      code: 'duplicate_island_id',
      message: `island id "${group[0]?.id ?? ''}" is taken by both "${files[0] ?? ''}" and "${files[1] ?? ''}"`,
      files,
    });
  }
  for (const group of duplicates(components, (component) => component.id)) {
    const files = group.map((component) => component.file);
    diagnostics.push({
      severity: 'error',
      code: 'duplicate_component_id',
      message: `component id "${group[0]?.id ?? ''}" is taken by both "${files[0] ?? ''}" and "${files[1] ?? ''}"`,
      files,
    });
  }
  for (const group of duplicates(jobs, (job) => job.name)) {
    const files = group.map((job) => job.file);
    diagnostics.push({
      severity: 'error',
      code: 'duplicate_job_name',
      message: `job name "${group[0]?.name ?? ''}" is taken by both "${files[0] ?? ''}" and "${files[1] ?? ''}"`,
      files,
    });
  }
  for (const group of duplicates(commands, (command) => command.name)) {
    const files = group.map((command) => command.file);
    diagnostics.push({
      severity: 'error',
      code: 'duplicate_command_name',
      message: `command "${group[0]?.name ?? ''}" is defined by both "${files[0] ?? ''}" and "${files[1] ?? ''}"`,
      files,
    });
  }

  // Every module the emitted manifest or model registry imports by path.
  const imported = new Set<string>([
    ...pages.map((entry) => entry.file),
    ...api.map((entry) => entry.file),
    ...components.filter((entry) => entry.importable).map((entry) => entry.file),
    ...jobs.map((entry) => entry.file),
    ...commands.map((entry) => entry.file),
    ...Object.values(hooks),
    ...appModules,
    ...paths.filter(
      (path) =>
        classes.get(path)?.model === true && (records.get(path)?.model?.models.length ?? 0) > 0,
    ),
  ]);
  for (const path of imported) {
    if (!UNIMPORTABLE.test(path)) continue;
    diagnostics.push({
      severity: 'error',
      code: 'unimportable_path',
      message: `"${path}" cannot be imported: its path holds a character no import specifier can name ("%", "#", "?", a backslash or a line break)`,
      files: [path],
    });
  }

  // A `.jsails` file and a module of the same name in one directory are one
  // name with two definitions; a folder's own script is a part, not a twin.
  for (const path of paths) {
    if (!path.endsWith('.jsails')) continue;
    const base = path.slice(0, -'.jsails'.length);
    for (const extension of TWIN_EXTENSIONS) {
      const twin = `${base}${extension}`;
      if (records.has(twin) && classes.get(twin)?.importable === true) {
        diagnostics.push({
          severity: 'error',
          code: 'sfc_twin',
          message: `"${path}" and "${twin}" define the same module`,
          files: [path, twin],
        });
      }
    }
  }

  // Models.
  const models: ExtractedModel[] = [];
  const declared: { readonly name: string; readonly file: string }[] = [];
  for (const path of paths) {
    const record = records.get(path);
    if (record?.model === undefined || classes.get(path)?.model !== true) continue;
    for (const diagnostic of record.model.diagnostics) {
      diagnostics.push({
        severity: diagnostic.severity,
        code: diagnostic.code,
        message: diagnostic.message,
        files: [path],
        line: diagnostic.line,
        column: diagnostic.column,
      });
    }
    for (const model of record.model.models) {
      models.push(model);
      declared.push({ name: model.className, file: path });
    }
  }
  for (const group of duplicates(declared, (model) => model.name)) {
    const files = group.map((model) => model.file);
    diagnostics.push({
      severity: 'error',
      code: 'duplicate_model',
      message: `model "${group[0]?.name ?? ''}" is declared by both "${files[0] ?? ''}" and "${files[1] ?? ''}"`,
      files,
    });
  }
  const modelNames = new Set(declared.map((model) => model.name));
  for (const path of paths) {
    const record = records.get(path);
    if (record?.model === undefined || classes.get(path)?.model !== true) continue;
    for (const reference of record.model.references) {
      if (modelNames.has(reference.target)) continue;
      diagnostics.push({
        severity: 'error',
        code: 'unresolved_model',
        message: `field '${reference.field}' refers to a type that is not a model of models/; declare it under 'columns' or 'relations' in 'static readonly model'`,
        files: [path],
        line: reference.line,
        column: reference.column,
      });
    }
  }
  models.sort((a, b) => byString(a.className, b.className));

  // Autoload: the registry resolves from the cached exports.
  const autoloadFiles: AutoloadSourceFile[] = [];
  for (const path of paths) {
    const kind = classes.get(path)?.autoload;
    const record = records.get(path);
    if (kind === undefined || record?.exports === undefined) continue;
    let exports = NO_EXPORTS;
    if (record.exports.ok) {
      exports = record.exports.exports;
    } else if (kind.autoloadable) {
      diagnostics.push({
        severity: 'error',
        code: `autoload.${record.exports.code}`,
        message: record.exports.message,
        files: [path],
      });
    }
    autoloadFiles.push({
      absolute: join(rootDir, ...path.split('/')),
      relative: path,
      context: kind.context,
      autoloadable: kind.autoloadable,
      exports,
    });
  }
  const autoload = toolkit.resolveAutoloadRegistry(autoloadFiles);

  // Symbols of `.jsails` files: the default export under the component's name,
  // and what the script exports, where a module's exports would be bare names
  // too. No artifact injects them yet, so they join the collisions only.
  const sfcSources: AutoloadSourceFile[] = [];
  for (const entry of sfc) {
    const context = toolkit.autoloadContextOf(entry.file);
    if (context === undefined || !toolkit.isAutoloadablePath(entry.file, exists)) continue;
    sfcSources.push({
      absolute: join(rootDir, ...entry.file.split('/')),
      relative: entry.file,
      context,
      autoloadable: true,
      exports: { names: [...new Set([entry.symbol, ...entry.exports])], stars: NO_EXPORTS.stars },
    });
  }
  const symbolTable =
    sfcSources.length === 0
      ? autoload
      : toolkit.resolveAutoloadRegistry([...autoloadFiles, ...sfcSources]);
  const relativeOf = new Map(symbolTable.entries.map((entry) => [entry.file, entry.relative]));
  for (const [name, symbols] of symbolTable.collisions) {
    const files = symbols.map((symbol) => relativeOf.get(symbol.file) ?? symbol.file);
    diagnostics.push({
      severity: 'warning',
      code: 'autoload_collision',
      message: files.some((file) => file.endsWith('.jsails'))
        ? `symbol "${name}" is defined by ${files.map((file) => `"${file}"`).join(' and ')}`
        : `autoload symbol "${name}" is exported by both "${files[0] ?? ''}" and "${files[1] ?? ''}"; "${files[0] ?? ''}" wins`,
      files,
    });
  }

  const files = paths.map((path) =>
    Object.freeze({ path, sha256: records.get(path)?.sha256 ?? '' }),
  );
  const fingerprint = toolkit.computeFingerprint(
    files.filter((file) => toolkit.isFingerprintInput(file.path)),
  );
  diagnostics.sort(
    (a, b) =>
      byString(a.files[0] ?? '', b.files[0] ?? '') ||
      (a.line ?? 0) - (b.line ?? 0) ||
      (a.column ?? 0) - (b.column ?? 0) ||
      byString(a.code, b.code) ||
      byString(a.message, b.message),
  );

  const snapshot: ProjectSnapshot = Object.freeze({
    files: Object.freeze(files.sort(byPath)),
    fingerprint,
    pages: Object.freeze(pages),
    api: Object.freeze(api),
    routes: Object.freeze(routes),
    components: Object.freeze(components),
    jobs: Object.freeze(jobs),
    commands: Object.freeze(commands),
    models: Object.freeze(models),
    hooks: Object.freeze(hooks),
    appModules: Object.freeze(appModules),
    sfc: Object.freeze(sfc),
    islands: Object.freeze(islands),
    autoload: Object.freeze(
      autoload.entries.map((entry) =>
        Object.freeze({
          relative: entry.relative,
          context: entry.context,
          autoloadable: entry.autoloadable,
          symbols: Object.freeze(
            entry.symbols.map((symbol) =>
              Object.freeze({ name: symbol.name, context: symbol.context }),
            ),
          ),
        }),
      ),
    ),
    diagnostics: Object.freeze(diagnostics.map((diagnostic) => Object.freeze(diagnostic))),
  });
  return { snapshot, autoload };
}

/**
 * Index the project under `rootDir`: walk its convention, autoload and island
 * directories once and read every source file in them, and list `public/`.
 * The app's compiler config is read here too; a change to it needs a new index.
 *
 * @internal
 */
export async function createProjectIndex(rootDir: string): Promise<ProjectIndex> {
  const toolkit = await loadBuildToolkit();
  const compiler = readAppCompiler(toolkit, rootDir);
  const records = new Map<string, FileRecord>();
  const publicFiles = new Set(
    toolkit.walkSortedFiles(join(rootDir, PUBLIC_DIR)).map((below) => `${PUBLIC_DIR}/${below}`),
  );
  for (const directory of toolkit.INDEXED_DIRECTORIES) {
    for (const below of toolkit.walkSortedFiles(join(rootDir, directory))) {
      const path = `${directory}/${below}`;
      if (!toolkit.isIndexedSource(path)) continue;
      const source = readFileSync(join(rootDir, directory, ...below.split('/')), 'utf8');
      records.set(path, readRecord(toolkit, rootDir, path, source));
    }
  }

  let derived: ReturnType<typeof derive> | undefined;
  const current = (): ReturnType<typeof derive> =>
    (derived ??= derive(toolkit, rootDir, compiler, records, publicFiles));
  const tracked = (path: string): boolean =>
    toolkit.INDEXED_DIRECTORIES.includes(path.slice(0, path.indexOf('/'))) &&
    toolkit.isIndexedSource(path);

  return Object.freeze({
    rootDir,
    update(path: string, source: string | null): IndexChange {
      const id = toolkit.toPosixId(path);
      if (id.startsWith(`${PUBLIC_DIR}/`)) {
        if (publicFiles.has(id) === (source !== null)) return 'unchanged';
        derived = undefined;
        if (source === null) publicFiles.delete(id);
        else publicFiles.add(id);
        return source === null ? 'removed' : 'added';
      }
      if (!tracked(id)) return 'ignored';
      const previous = records.get(id);
      if (source === null) {
        if (previous === undefined) return 'unchanged';
        records.delete(id);
        derived = undefined;
        return 'removed';
      }
      if (previous !== undefined && previous.sha256 === sha256(source)) return 'unchanged';
      records.set(id, readRecord(toolkit, rootDir, id, source));
      derived = undefined;
      return previous === undefined ? 'added' : 'changed';
    },
    snapshot: () => current().snapshot,
    autoload: () => current().autoload,
  });
}
