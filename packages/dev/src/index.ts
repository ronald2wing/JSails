/**
 * `@jsails/dev`: the build of a JSails app.
 *
 * `jsails()` is the Vite plugin that builds one: the server modules and the
 * client bundle, from one scan of the app's convention and autoload directories
 * (`createProjectIndex`), with its `.jsails` components compiled by the
 * compiler that lives here (`sfc/`). Core's `jsails build`, `jsails sync`,
 * `jsails typecheck`, `jsails lint`, `jsails convert` and `jsails make --mfc`
 * resolve this package from the project and run `runBuild`, `runSync`,
 * `runTypecheck`, `runLint`, `runConvert` and `planComponentFolder`. A
 * package adds a transform of its own to the builds of the apps that install
 * it with `defineBuildContribution`. A development dependency of the app:
 * nothing here runs in a served process.
 */

import type { ComponentFolderFile } from './commands/component-folder.js';
import type { ConvertOptions } from './commands/convert.js';
import type { DevLintOptions } from './commands/lint.js';

export { BuildErrors } from './build/build-errors.js';
export { buildProject, type BuildProjectOptions } from './build/build-project.js';
export {
  defineBuildContribution,
  type BuildContribution,
  type ContributedCode,
  type ContributedModule,
} from './build/contributions.js';
export { jsails, type JsailsPluginOptions } from './build/jsails-plugin.js';
export { formatDiagnostic } from './build/report-diagnostics.js';
export { runBuild, type RunBuildOptions } from './build/run-build.js';
export { runSync, type DevCommandOptions } from './commands/sync.js';
export { runTypecheck } from './commands/typecheck.js';
export type { ComponentFolderFile } from './commands/component-folder.js';
export type { ConvertOptions } from './commands/convert.js';
export type { DevLintOptions } from './commands/lint.js';
export {
  codeIndexOf,
  emitAppManifest,
  emitModelsRegistry,
  emitRouteRegister,
  emitSymbols,
  projectSpecifier,
  REGISTER_SOURCE,
} from './manifest/index.js';
export {
  createProjectIndex,
  type IndexChange,
  type IndexDiagnostic,
  type IndexedAutoloadModule,
  type IndexedComponentFile,
  type IndexedIsland,
  type IndexedNamedFile,
  type IndexedRouteFile,
  type IndexedSfcFile,
  type ProjectIndex,
  type ProjectSnapshot,
} from './project-index/index.js';

/**
 * `jsails convert <path>`: toggle the `.jsails` component at `component`
 * (relative to `options.cwd`) between one file and a folder; resolves the
 * exit code. The compiler loads on the first call.
 *
 * @internal
 */
export async function runConvert(component: string, options: ConvertOptions): Promise<number> {
  return (await import('./commands/convert.js')).runConvert(component, options);
}

/**
 * `jsails lint`: ESLint over the project with its own config, each `.jsails`
 * component linted through its shadow and reported at its own position;
 * resolves the exit code. The linter loads on the first call.
 *
 * @internal
 */
export async function runLint(options: DevLintOptions): Promise<number> {
  return (await import('./commands/lint.js')).runLint(options);
}

/**
 * The files of the component folder the single-file component `source` at
 * project path `file` splits into, or `undefined` when it does not split.
 *
 * @internal
 */
export async function planComponentFolder(
  source: string,
  file: string,
): Promise<readonly ComponentFolderFile[] | undefined> {
  return (await import('./commands/component-folder.js')).planComponentFolder(source, file);
}

/**
 * Whether the project at `rootDir` syncs `.jsails` sidecars (`.jsails/sfc`
 * exists), which a component folder needs.
 *
 * @internal
 */
export async function syncsSidecars(rootDir: string): Promise<boolean> {
  return (await import('./commands/component-folder.js')).syncsSidecars(rootDir);
}
