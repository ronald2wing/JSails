/**
 * The `jsails/build` bundler-integration surface: the Vite plugins a starter
 * wires into `vite.config`, plus the guards and transforms they enforce.
 *
 * - `cleanBundlePlugin` — a `generateBundle` hook asserting no server-only
 *   module reached the browser bundle.
 * - `serverDirectivePlugin` — a `transform` hook stubbing `'use server'`
 *   functions in a client chunk.
 * - `autoloadPlugin` — the compiler's auto-import Vite plugin, re-exported
 *   here so a `vite.config` imports the whole plugin set from one subpath.
 *
 * Importing this barrel is inert — nothing is bundled and no bundler code is
 * loaded; the plugins only run when a build tool invokes their hooks.
 */

import type { BuildToolkit } from './toolkit.js';

export {
  CleanBundleError,
  assertCleanClientBundle,
  cleanBundlePlugin,
  findServerOnlyModules,
  isServerOnlyModuleId,
  type CleanBundleErrorCode,
  type CleanBundlePluginOptions,
  type CleanBundleViolation,
  type ClientBundleChunk,
} from './clean-bundle-check.js';

export {
  ServerDirectiveError,
  stripServerDirectives,
  stubServerOnlyModule,
  type ServerDirectiveErrorCode,
  type ServerDirectiveResult,
  type ServerDirectiveSourceMap,
} from './server-directive.js';

export {
  serverDirectivePlugin,
  type ServerDirectiveOutputOptions,
  type ServerDirectivePluginOptions,
} from './server-directive-plugin.js';

export { autoloadPlugin, type AutoloadPluginOptions } from '../compiler/project-symbols-plugin.js';

export {
  DEFAULT_SCOPED_AUTO_IMPORTS,
  ScopedAutoImportError,
  assertNoOutOfScopeAutoImports,
  generateScopedAutoImportsDts,
  injectScopedAutoImports,
  injectScopedAutoImportsInDirectory,
  type InjectScopedAutoImportsOptions,
  type ScopedAutoImportInjection,
  type ScopedAutoImportRule,
} from '../compiler/scoped-auto-imports.js';

export type { BuildMetaRunner } from '../cli/commands/build-meta.js';
export type { BuildToolkit, ModelDiagnostic, ModelExtraction } from './toolkit.js';
export type { CodeIndex, FingerprintInput, IndexedRoute } from './code-index.js';
export type { ExtractedModel } from '../compiler/model-extract.js';
export type {
  AutoloadContext,
  AutoloadFileExports,
  AutoloadRegistry,
  AutoloadSourceFile,
} from '../compiler/project-symbols-scan.js';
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
