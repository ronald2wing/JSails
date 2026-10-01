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

import { COMMAND_NAME_PATTERN } from '../cli/command-sources.js';
import { DiagnosticBag } from '../compiler/diagnostics.js';
import {
  CONVENTION_DIRS,
  INDEXED_DIRECTORIES,
  camelCase,
  componentIdFor,
  isIndexedSource,
  islandIdFor,
  pascalCase,
  sfcKind,
  type SfcKind,
} from '../compiler/conventions.js';
import { extractModels, type ExtractedModel } from '../compiler/model-extract.js';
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
import { parseSfcBlocks } from '../compiler/sfc/blocks.js';
import { validateAssetPath } from '../assets/asset-path.js';
import { walkSortedFiles } from '../compiler/sorted-file-walk.js';
import { isSfcComponentPart, sfcFolderMember } from '../routing/component-parts.js';
import { analyzeRoutes, type RouteAnalysis, type RouteSources } from '../routing/routes.js';
import { toPosixId } from '../support/project-paths.server.js';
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
import { META_DIR, emitModelsRegistry, writeSymbolArtifacts } from './generate-meta.js';
import { writeGeneratedFile } from './generated-file.js';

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
 * The value names the `<script>` block of a `.jsails` file exports: the block
 * and script scan only, nothing is lowered.
 *
 * @throws `AutoloadError` (`unparseable`) when the script does not parse.
 */
function readSfcExports(source: string, absolute: string, path: string): readonly string[] {
  const script = parseSfcBlocks(source, path).script;
  if (script === null) return Object.freeze([]);
  return readAutoloadExports(script.content, `${absolute}.ts`, path, true).names;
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
  readonly readSfcExports: (
    source: string,
    absolute: string,
    posixRelPath: string,
  ) => readonly string[];
  readonly isSfcComponentPart: (posixRelPath: string, exists: (path: string) => boolean) => boolean;
  readonly toPosixId: (relativePath: string) => string;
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
  readonly emitModelsRegistry: (models: readonly ExtractedModel[], rootDir: string) => string;
  readonly writeSymbolArtifacts: (autoload: AutoloadRegistry, rootDir: string) => void;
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
  readSfcExports,
  isSfcComponentPart,
  toPosixId: (relativePath: string) => toPosixId(relativePath),
  walkSortedFiles: (dir: string) => walkSortedFiles(dir),
  validateAssetPath,
  analyzeRoutes,
  autoloadContextOf,
  isAutoloadablePath,
  readAutoloadExports,
  resolveAutoloadRegistry,
  extractModelSource,
  emitModelsRegistry,
  writeSymbolArtifacts: (autoload: AutoloadRegistry, rootDir: string) =>
    writeSymbolArtifacts(autoload, rootDir),
  writeGeneratedFile: (path: string, text: string) => writeGeneratedFile(path, text),
  isFingerprintInput,
  computeFingerprint,
  emitCodeIndex,
  readCodeIndex,
});
