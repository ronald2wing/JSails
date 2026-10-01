/**
 * `jsails/build`: the build toolkit `@jsails/dev` builds an app with. Internal
 * to the two packages, which are released together; an app's build is the
 * `jsails()` Vite plugin of `@jsails/dev`.
 *
 * Importing this barrel is inert: the toolkit, and with it the parser, loads
 * when a build asks for it.
 */

import type { BuildToolkit } from './toolkit.js';

export type { BuildToolkit, FrameworkImport, ModelDiagnostic, ModelExtraction } from './toolkit.js';
export type { CodeIndex, FingerprintInput, IndexedRoute } from './code-index.js';
export type {
  ExtractedColumn,
  ExtractedModel,
  ExtractedRelation,
} from '../compiler/model-extract.js';
export type {
  AutoloadContext,
  AutoloadFileExports,
  AutoloadRegistry,
  AutoloadSourceFile,
} from '../compiler/project-symbols-scan.js';
export type { DependencyBuild } from '../compiler/plugin-builds.js';
export type { EvalRead, ImportBinding, ModuleFacts } from '../compiler/eval-references.js';
export type {
  ResolvedSource,
  SymbolEntry,
  SymbolSide,
  SymbolTable,
} from '../compiler/symbol-table.js';
export type { DirectiveSpec, DirectiveValueKind } from '../compiler/directives.js';
export type { FreeReference } from '../compiler/scope-walker.js';
export type { SfcFolderMember, SfcFolderRole } from '../routing/component-parts.js';
export type { NewFile } from '../cli/exclusive-files.js';
export type { AutoloadName, AutoloadSides } from '../contracts/autoload.js';
export type { SfcKind } from '../compiler/conventions.js';

/**
 * The build toolkit the project index (`@jsails/dev`) scans and emits with:
 * the convention table, the route law, the autoload parse and resolution,
 * the model extractor and the emitters of the core-owned `.jsails/`
 * artifacts. Imported on the first call, so importing this subpath loads no
 * parser until a build asks for one.
 *
 * @internal
 */
export async function loadBuildToolkit(): Promise<BuildToolkit> {
  return (await import('./toolkit.js')).BUILD_TOOLKIT;
}
