/**
 * The build toolkit: the core-owned pieces the project index (`@jsails/dev`)
 * scans and emits with, handed over as one value through `jsails/build`'s
 * `loadBuildToolkit()`.
 *
 * The convention table (`CONVENTION_DIRS`, `componentIdFor`, `sfcKind`, the
 * `.jsails` folder rules) stays in core because the compiler and the
 * client/server boundary read it too; the route law, the autoload parse and
 * resolution, the model extractor and the emitters of the core-owned
 * artifacts stay beside the runtime that reads what they write. The index
 * calls them per file and never walks with them. Loading this module pulls
 * the parser in, so `jsails/build` imports it only when the build asks.
 */

import { createRequire } from 'node:module';
import type path from 'node:path';

import { COMMAND_NAME_PATTERN } from '../cli/command-sources.js';
import { createFilesExclusive } from '../cli/exclusive-files.js';
import { DiagnosticBag } from '../compiler/diagnostics.js';
import {
  CONVENTION_DIRS,
  INDEXED_DIRECTORIES,
  camelCase,
  componentIdFor,
  isIndexedSource,
  islandIdFor,
  islandPathIsId,
  pascalCase,
  SFC_KINDS,
  sfcKind,
  type SfcKind,
} from '../compiler/conventions.js';
import {
  directiveAllowedIn,
  directiveSpec,
  EVENT_MODIFIERS,
  HYDRATE_TRIGGERS,
  REMOVED_DIRECTIVE_PREFIXES,
  REMOVED_DIRECTIVES,
  type DirectiveSpec,
} from '../compiler/directives.js';
import { collectFreeReferences } from '../compiler/scope-walker.js';
import { FRAMEWORK_AUTOLOAD } from '../compiler/framework-autoload.js';
import { NO_MODULE_FACTS, readModuleFacts, type ModuleFacts } from '../compiler/eval-references.js';
import {
  compareProviders,
  injectImportsWithMap,
  relativeSpecifier,
} from '../compiler/import-injection.js';
import {
  DEFAULT_STRING_LENGTH,
  extractModels,
  type ExtractedModel,
} from '../compiler/model-extract.js';
import {
  autoloadContextOf,
  isAutoloadablePath,
  readAutoloadExports,
  resolveAutoloadRegistry,
  type AutoloadContext,
  type AutoloadFileExports,
  type AutoloadRegistry,
  type AutoloadSourceFile,
} from '../compiler/project-symbols-scan.js';
import { readDependencyAutoload, type DependencyAutoload } from '../compiler/plugin-autoload.js';
import { readDependencyBuilds, type DependencyBuild } from '../compiler/plugin-builds.js';
import { createSymbolTable, type SymbolEntry, type SymbolTable } from '../compiler/symbol-table.js';
import type { AutoloadName } from '../contracts/autoload.js';
import { isPlatformName } from '../contracts/platform-names.js';
import { validateAssetPath } from '../assets/asset-path.js';
import { walkSortedFiles } from '../compiler/sorted-file-walk.js';
import {
  isSfcComponentPart,
  SFC_FOLDER_SUFFIXES,
  sfcFolderMember,
  type SfcFolderMember,
} from '../routing/component-parts.js';
import { analyzeRoutes, type RouteAnalysis, type RouteSources } from '../routing/routes.js';
import { relativePathInside } from '../support/path-containment.server.js';
import { realPath, relativePathSlot, toPosixId } from '../support/project-paths.server.js';
import { isIslandId } from '../view/island-props.js';
import { cleanBundlePlugin, isServerOnlyModuleId } from './clean-bundle-check.js';
import {
  CODE_INDEX_FILE,
  CODE_INDEX_VERSION,
  computeFingerprint,
  emitCodeIndex,
  isFingerprintInput,
  readCodeIndex,
  type CodeIndex,
  type FingerprintInput,
} from './code-index.js';
import { META_DIR, writeGeneratedFile } from './generated-file.js';
import { serverDirectivePlugin } from './server-directive-plugin.js';

/**
 * One problem the model extractor found in a model module, positioned.
 *
 * @internal
 */
export interface ModelDiagnostic {
  readonly severity: 'error' | 'warning';
  readonly code: string;
  /** Names fields and classes, never source text. */
  readonly message: string;
  readonly line: number;
  readonly column: number;
}

/**
 * A relation read from a field's type alone, positioned: its target must be a
 * model of the project, which one module cannot say.
 *
 * @internal
 */
export interface ModelReference {
  /** The field holding the relation. */
  readonly field: string;
  /** The target class, as written. */
  readonly target: string;
  readonly line: number;
  readonly column: number;
}

/**
 * What the extractor made of one model module.
 *
 * @internal
 */
export interface ModelExtraction {
  /** The models the module declares, in source order. */
  readonly models: readonly ExtractedModel[];
  /** The relations whose target the options do not replace, in source order. */
  readonly references: readonly ModelReference[];
  readonly diagnostics: readonly ModelDiagnostic[];
}

/** Extract the models one module declares, collecting every diagnostic. */
function extractModelSource(source: string, absolute: string): ModelExtraction {
  const bag = new DiagnosticBag({ source, frames: false });
  const models = extractModels(source, absolute, (code, message, subject, start, end) => {
    bag.errorAt(code, message, start, end, undefined, subject);
  });
  const diagnostics = bag.toList().map((diagnostic) =>
    Object.freeze({
      severity: diagnostic.severity === 'error' ? ('error' as const) : ('warning' as const),
      code: diagnostic.code,
      message: diagnostic.message,
      line: diagnostic.range.start.line,
      column: diagnostic.range.start.column,
    }),
  );
  const references: ModelReference[] = [];
  for (const field of models.flatMap((model) => model.fields)) {
    // A relation the options name may be replaced by them, target and all.
    if (field.field !== 'relation' || field.overridden) continue;
    const { line, column } = bag.range(field.start, field.end).start;
    references.push(Object.freeze({ field: field.name, target: field.target, line, column }));
  }
  return Object.freeze({
    models,
    references: Object.freeze(references),
    diagnostics: Object.freeze(diagnostics),
  });
}

/**
 * The path that names the `.jsails` component at `path`: a folder's template
 * (`components/card/card.jsails`) is named `components/card.jsails`, like the
 * single file it is interchangeable with, and every other path names itself.
 */
function sfcComponentPath(path: string): string {
  const member = sfcFolderMember(path);
  return member?.role === 'template' ? member.component : path;
}

/** The folder script (`D/x/x.ts`) that stands for the `<script>` of folder template `path`. */
function sfcFolderScript(path: string): string | undefined {
  return sfcFolderMember(path)?.role === 'template'
    ? `${path.slice(0, -'.jsails'.length)}.ts`
    : undefined;
}

/**
 * Where the framework itself resolves the package import `specifier`: its
 * module URL, and the path `require` gives.
 */
function resolveFrameworkImport(specifier: string): FrameworkImport {
  return Object.freeze({
    get url() {
      return import.meta.resolve(specifier);
    },
    get path() {
      return createRequire(import.meta.url).resolve(specifier);
    },
  });
}

/**
 * A package import as the framework resolves it.
 *
 * @internal
 */
export interface FrameworkImport {
  readonly url: string;
  readonly path: string;
}

/**
 * The build toolkit's members.
 *
 * @internal
 */
export interface BuildToolkit {
  readonly CONVENTION_DIRS: typeof CONVENTION_DIRS;
  readonly INDEXED_DIRECTORIES: readonly string[];
  readonly COMMAND_NAME_PATTERN: RegExp;
  readonly META_DIR: string;
  readonly CODE_INDEX_FILE: string;
  readonly CODE_INDEX_VERSION: number;
  readonly camelCase: (name: string) => string;
  readonly pascalCase: (name: string) => string;
  /** Whether the index reads the file at this path: a source module or a `.jsails` file. */
  readonly isIndexedSource: (posixRelPath: string) => boolean;
  readonly componentIdFor: (posixRelPath: string) => string;
  readonly islandIdFor: (posixRelPath: string) => string;
  readonly sfcKind: (posixRelPath: string) => SfcKind;
  readonly sfcComponentPath: (posixRelPath: string) => string;
  readonly sfcFolderScript: (posixRelPath: string) => string | undefined;
  readonly isSfcComponentPart: (posixRelPath: string, exists: (path: string) => boolean) => boolean;
  /** The folder member a path is named as, or `undefined`. */
  readonly sfcFolderMember: (posixRelPath: string) => SfcFolderMember | undefined;
  /** The file name suffix of each role of a `.jsails` component folder. */
  readonly SFC_FOLDER_SUFFIXES: typeof SFC_FOLDER_SUFFIXES;
  readonly SFC_KINDS: readonly SfcKind[];
  /** Whether an island's path is its id as written (no `index`, no case change). */
  readonly islandPathIsId: (posixRelPath: string) => boolean;
  /** Whether a value is an island id a server marker may carry. */
  readonly isIslandId: (id: unknown) => id is string;
  /** The template directive table the compiler and the client runtime share. */
  readonly directiveSpec: (name: string) => DirectiveSpec | undefined;
  readonly directiveAllowedIn: (name: string, kind: SfcKind) => boolean;
  readonly EVENT_MODIFIERS: readonly string[];
  readonly HYDRATE_TRIGGERS: readonly string[];
  readonly REMOVED_DIRECTIVES: Readonly<Record<string, string>>;
  readonly REMOVED_DIRECTIVE_PREFIXES: Readonly<Record<string, string>>;
  /** The identifiers a parsed program reads without a binding, positioned. */
  readonly collectFreeReferences: typeof collectFreeReferences;
  readonly toPosixId: (relativePath: string, pathApi?: Pick<typeof path, 'sep'>) => string;
  /** A path as an error slot holds it: relative to `cwd`, or a fixed word outside it. */
  readonly relativePathSlot: (filePath: string, cwd?: string) => string;
  /** Create every file or none, never over an existing one. */
  readonly createFilesExclusive: typeof createFilesExclusive;
  /** Every file below `dir`, posix-relative, sorted, symlinks skipped; none when it is absent. */
  readonly walkSortedFiles: (dir: string) => readonly string[];
  /** Whether a decoded URL path may name a file of `public/`. */
  readonly validateAssetPath: (path: string) => boolean;
  readonly analyzeRoutes: (sources: RouteSources) => RouteAnalysis;
  readonly autoloadContextOf: (relative: string) => AutoloadContext | undefined;
  readonly isAutoloadablePath: (relative: string, exists: (path: string) => boolean) => boolean;
  readonly readAutoloadExports: (
    source: string,
    absolute: string,
    relative: string,
    autoloadable: boolean,
  ) => AutoloadFileExports;
  readonly resolveAutoloadRegistry: (files: readonly AutoloadSourceFile[]) => AutoloadRegistry;
  readonly extractModelSource: (source: string, absolute: string) => ModelExtraction;
  /** The length an inferred string column has. */
  readonly DEFAULT_STRING_LENGTH: number;
  /** The framework's bare names. */
  readonly FRAMEWORK_AUTOLOAD: readonly AutoloadName[];
  /** The bare names the project's direct dependencies offer. */
  readonly readDependencyAutoload: (rootDir: string) => DependencyAutoload;
  /** Whether the language or the platform defines a name, so it is never offered bare. */
  readonly isPlatformName: (name: string) => boolean;
  /** The build contributions the project's direct dependencies declare, by package name. */
  readonly readDependencyBuilds: (rootDir: string) => readonly DependencyBuild[];
  readonly createSymbolTable: (entries: readonly SymbolEntry[]) => SymbolTable;
  /** The order injected imports are evaluated in. */
  readonly compareProviders: (a: SymbolEntry, b: SymbolEntry) => number;
  /** Import the bare names a module leaves free, with a map to the module. */
  readonly injectImportsWithMap: typeof injectImportsWithMap;
  /** The posix specifier of one project path from another. */
  readonly relativeSpecifier: (from: string, to: string) => string;
  /** The real path of a path, or the path itself when it has none. */
  readonly realPath: (path: string) => string;
  /** The path of `target` below `root`, or `undefined` when it is not inside. */
  readonly relativePathInside: (root: string, target: string) => string | undefined;
  /** Where the framework itself resolves a package import. */
  readonly resolveFrameworkImport: (specifier: string) => FrameworkImport;
  /** Stubs `'use server'` modules in a client bundle. */
  readonly serverDirectivePlugin: typeof serverDirectivePlugin;
  /** Fails a client bundle a server-only module reached. */
  readonly cleanBundlePlugin: typeof cleanBundlePlugin;
  readonly isServerOnlyModuleId: (id: string) => boolean;
  readonly NO_MODULE_FACTS: ModuleFacts;
  /** What evaluating a module reads; throws when it does not parse. */
  readonly readModuleFacts: (source: string, fileName: string) => ModuleFacts;
  /** Write one file under `.jsails/`, whole, and only when its text changed. */
  readonly writeGeneratedFile: (path: string, text: string) => void;
  readonly isFingerprintInput: (path: string) => boolean;
  readonly computeFingerprint: (inputs: readonly FingerprintInput[]) => string;
  readonly emitCodeIndex: (index: CodeIndex) => string;
  /** Read the index of a tree as introspection does, refusing a stale one. */
  readonly readCodeIndex: (rootDir: string) => CodeIndex;
}

/**
 * The toolkit value.
 *
 * @internal
 */
export const BUILD_TOOLKIT: BuildToolkit = Object.freeze({
  CONVENTION_DIRS,
  INDEXED_DIRECTORIES,
  COMMAND_NAME_PATTERN,
  META_DIR,
  CODE_INDEX_FILE,
  CODE_INDEX_VERSION,
  camelCase,
  pascalCase,
  isIndexedSource,
  componentIdFor,
  islandIdFor,
  sfcKind,
  sfcComponentPath,
  sfcFolderScript,
  isSfcComponentPart,
  sfcFolderMember,
  SFC_FOLDER_SUFFIXES,
  SFC_KINDS,
  islandPathIsId,
  isIslandId,
  directiveSpec,
  directiveAllowedIn,
  EVENT_MODIFIERS,
  HYDRATE_TRIGGERS,
  REMOVED_DIRECTIVES,
  REMOVED_DIRECTIVE_PREFIXES,
  collectFreeReferences,
  toPosixId: (relativePath: string, pathApi?: Pick<typeof path, 'sep'>) =>
    toPosixId(relativePath, pathApi),
  relativePathSlot: (filePath: string, cwd?: string) => relativePathSlot(filePath, cwd),
  createFilesExclusive,
  walkSortedFiles: (dir: string) => walkSortedFiles(dir),
  validateAssetPath,
  analyzeRoutes,
  autoloadContextOf,
  isAutoloadablePath,
  readAutoloadExports,
  resolveAutoloadRegistry,
  extractModelSource,
  DEFAULT_STRING_LENGTH,
  FRAMEWORK_AUTOLOAD,
  readDependencyAutoload,
  readDependencyBuilds,
  isPlatformName,
  createSymbolTable,
  compareProviders,
  injectImportsWithMap,
  relativeSpecifier,
  realPath: (path: string) => realPath(path),
  relativePathInside: (root: string, target: string) => relativePathInside(root, target),
  resolveFrameworkImport,
  serverDirectivePlugin,
  cleanBundlePlugin,
  isServerOnlyModuleId,
  NO_MODULE_FACTS,
  readModuleFacts,
  writeGeneratedFile: (path: string, text: string) => writeGeneratedFile(path, text),
  isFingerprintInput,
  computeFingerprint,
  emitCodeIndex,
  readCodeIndex,
});
