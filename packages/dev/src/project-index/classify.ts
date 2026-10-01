/**
 * What a project file is, decided from its path and the set of paths beside
 * it: a route file, a server component, a job, a command, a model, a
 * convention hook, a module `moduleRef` may name, an autoload module, or a
 * `.jsails` file of some kind.
 *
 * Every rule is core's (`jsails/build`'s toolkit): the directory
 * table, the component id, the `.jsails` folder rules, the autoload scope.
 * This module only applies them to one path, so the build, the compiler and
 * the runtime cannot disagree about a file. Classification reads no source
 * and no file system: whether a path is a part of a `.jsails` component
 * depends only on which other paths exist, which the caller answers, and
 * whether a module is one the runtime loads depends on what the app's
 * compiler emits, which the caller read.
 */

import type { AutoloadContext, BuildToolkit, SfcKind } from 'jsails/build';

import type { AppCompiler } from './app-compiler.js';

/** The extensions of a module `tsc` compiles, mapped to its compiled extension. */
export const COMPILED_EXTENSION: Readonly<Record<string, string>> = Object.freeze({
  '.ts': '.js',
  '.tsx': '.js',
  '.mts': '.mjs',
  '.js': '.js',
  '.jsx': '.js',
  '.mjs': '.mjs',
});

/** The extensions of a JavaScript source, which `tsc` compiles only when told to. */
const JAVASCRIPT_EXTENSIONS: ReadonlySet<string> = new Set(['.js', '.jsx', '.mjs']);

/** The extension of a single-file component. */
const SFC_EXTENSION = '.jsails';

/** A convention hook of the application. */
export type HookName = 'access' | 'error' | 'errorPage';

/** Where each convention hook lives, by path without its extension. */
const HOOK_FILES: Readonly<Record<string, HookName>> = Object.freeze({
  'app/access': 'access',
  'app/error': 'error',
  'pages/_error': 'errorPage',
});

/** A test, browser-only or declaration module: never a module the server loads by reference. */
const UNREFERENCED_MODULE = /\.(?:test|spec|client|d)\.[cm]?[jt]sx?$/;

/** A page or API file: its directory and its path below it. */
export interface RouteFileClass {
  readonly dir: 'pages' | 'api';
  readonly path: string;
}

/** Everything a path is. A path can be several things (a job is also an autoload module). */
export interface PathClass {
  /** The `.jsails` kind, for a `.jsails` file. */
  readonly sfc?: SfcKind;
  /** Whether a runtime loads it as a module of its own: not a `.jsails` file, not a part of one. */
  readonly importable: boolean;
  readonly route?: RouteFileClass;
  readonly component?: { readonly id: string; readonly exportName: string };
  readonly job?: { readonly name: string };
  readonly island?: { readonly id: string };
  /** A command module; `valid` is whether its path-derived name is a command name. */
  readonly command?: { readonly name: string; readonly valid: boolean };
  readonly model?: true;
  readonly hook?: HookName;
  /** An `app/` module a `moduleRef` may name. */
  readonly referable?: true;
  /** A module the app would load by convention, were it one the app's `tsc` compiles. */
  readonly uncompiled?: true;
  readonly autoload?: { readonly context: AutoloadContext; readonly autoloadable: boolean };
}

/** The extension of a posix path (`.ts`), or `''`. */
export function extensionOf(path: string): string {
  const name = path.slice(path.lastIndexOf('/') + 1);
  const dot = name.lastIndexOf('.');
  return dot <= 0 ? '' : name.slice(dot);
}

/** `billing/send-invoice.job.ts` → `billing.sendInvoice`; `undefined` when it is no job module. */
function jobName(toolkit: BuildToolkit, below: string): string | undefined {
  const name = below.slice(below.lastIndexOf('/') + 1);
  if (name.startsWith('.') || name.startsWith('_') || name.startsWith('index.job.')) {
    return undefined;
  }
  const match = /^(.*)\.job\.(?:ts|mts|js|mjs)$/.exec(below);
  if (match === null || match[1] === undefined) return undefined;
  return match[1]
    .split('/')
    .map((segment) => toolkit.camelCase(segment))
    .join('.');
}

/** `db/report.ts` → `db:report`; `undefined` for a test or dot file. */
function commandName(below: string): string | undefined {
  if (UNREFERENCED_MODULE.test(below)) return undefined;
  if (below.split('/').some((segment) => segment.startsWith('.'))) return undefined;
  const withoutExtension = below.slice(0, below.length - extensionOf(below).length);
  return withoutExtension.split('/').join(':');
}

/** The camelCase export a component module holds its definition under (`task-list.tsx` → `taskList`). */
function componentExportName(toolkit: BuildToolkit, below: string): string {
  const name = below.slice(below.lastIndexOf('/') + 1);
  return toolkit.camelCase(name.slice(0, name.length - extensionOf(name).length));
}

/** What a path is by convention, before asking whether the app's `tsc` compiles it. */
type ConventionClass = Pick<
  PathClass,
  'route' | 'component' | 'job' | 'command' | 'model' | 'hook' | 'referable'
>;

/**
 * Classify the project file at posix path `path`. `exists` answers whether
 * another project path is a file (it decides `.jsails` folder membership);
 * `compiler` is the app's, which decides whether a module has a compiled file
 * at all. One without is no route, component, job, hook or model.
 */
export function classifyPath(
  toolkit: BuildToolkit,
  path: string,
  exists: (path: string) => boolean,
  compiler: AppCompiler,
): PathClass {
  const extension = extensionOf(path);
  const isSfc = extension === SFC_EXTENSION;
  const slash = path.indexOf('/');
  const top = slash === -1 ? '' : path.slice(0, slash);
  const below = slash === -1 ? path : path.slice(slash + 1);
  const dirs = toolkit.CONVENTION_DIRS;
  const part = toolkit.isSfcComponentPart(path, exists);
  const importable = !isSfc && !part;
  const convention: { -readonly [K in keyof ConventionClass]: ConventionClass[K] } = {};
  const component = isSfc ? toolkit.sfcComponentPath(path) : path;

  const hook = HOOK_FILES[path.slice(0, path.length - extension.length)];
  if (hook !== undefined) convention.hook = hook;

  if ((top === dirs.pages || top === dirs.api) && slash !== -1 && hook === undefined) {
    convention.route = { dir: top === dirs.pages ? 'pages' : 'api', path: below };
  }
  if (top === dirs.serverComponents && slash !== -1 && !part) {
    convention.component = {
      id: toolkit.componentIdFor(component),
      exportName: componentExportName(toolkit, below),
    };
  }
  if (top === dirs.jobs && importable) {
    const name = jobName(toolkit, below);
    if (name !== undefined) convention.job = { name };
  }
  if (top === dirs.commands && importable && (extension === '.ts' || extension === '.mts')) {
    const name = commandName(below);
    if (name !== undefined)
      convention.command = { name, valid: toolkit.COMMAND_NAME_PATTERN.test(name) };
  }
  if (top === dirs.models && !isSfc) convention.model = true;
  if (top === 'app' && importable && !UNREFERENCED_MODULE.test(path) && compiler.includes(path)) {
    convention.referable = true;
  }

  const compiled =
    COMPILED_EXTENSION[extension] !== undefined &&
    (compiler.javascript || !JAVASCRIPT_EXTENSIONS.has(extension));
  const result: {
    -readonly [K in keyof PathClass]: PathClass[K];
  } = { importable };
  if (isSfc || compiled) {
    Object.assign(result, convention);
  } else if (
    importable &&
    !UNREFERENCED_MODULE.test(path) &&
    Object.keys(convention).some((role) => role !== 'referable')
  ) {
    // A plain `app/` module is nobody's by convention, so it is no surprise.
    result.uncompiled = true;
  }
  if (isSfc) result.sfc = toolkit.sfcKind(component);
  if (result.sfc === 'island') result.island = { id: toolkit.islandIdFor(component) };
  if (!isSfc) {
    const context = toolkit.autoloadContextOf(path);
    if (context !== undefined) {
      result.autoload = { context, autoloadable: toolkit.isAutoloadablePath(path, exists) };
    }
  }
  return Object.freeze(result);
}
