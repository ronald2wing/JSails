/**
 * The models an application declares: the list the generated registry its
 * manifest names (`AppManifest.models`) exports. Importing the registry
 * defines every model (`defineAppModel`), so whoever binds models to a
 * database reads the list here and the application wires nothing. Core knows
 * no data layer: the elements are opaque to it.
 *
 * An application that declares models and has no built manifest is not one
 * without models. A schema push that took it for one would plan to drop every
 * table those models own, so it is refused: the build emits a manifest for
 * every application, whether it declares models or not.
 *
 * The file system side (`model-sources.server.ts`) loads with the call that
 * needs it, so importing `jsails/kernel` loads no Node builtin.
 */

import { defineErrors, type ErrorRegistry } from '../errors/registry.js';
import { builtProjectLoader } from './built-project-loader.js';
import { EMPTY_APP_MANIFEST, type ProjectLoader } from './project-loader.js';

const APP_MODEL_ERRORS = {
  not_built: {
    kind: 'internal',
    message: 'the application declares models that are not built',
    suggestion:
      'build the application first (npm run build): jsails build:meta writes the manifest and the model registry, and tsc compiles them',
  },
} as const;

/**
 * The codes of reading the application's models, `app_models.*`.
 *
 * @public
 */
export const AppModelErrors: ErrorRegistry<'app_models', typeof APP_MODEL_ERRORS> = defineErrors(
  'app_models',
  APP_MODEL_ERRORS,
);

/**
 * Where {@link loadAppModels} finds the models.
 *
 * @public
 */
export interface LoadAppModelsOptions {
  /** The absolute application root: the app config's directory. */
  readonly rootDir: string;
  /** The manifest source; defaults to the built manifest under {@link rootDir}. */
  readonly project?: ProjectLoader;
}

/**
 * The models of the application at `rootDir`, in name order; empty when it
 * declares none. The registry module is evaluated once per process.
 *
 * @throws `app_models.not_built` when it declares models and has no manifest.
 *
 * @public
 */
export async function loadAppModels(options: LoadAppModelsOptions): Promise<readonly object[]> {
  const project = options.project ?? builtProjectLoader(options.rootDir);
  const manifest = await project.manifest();
  // The empty manifest is what an application without a build has.
  if (manifest === EMPTY_APP_MANIFEST) {
    const { declaresModels } = await import('./model-sources.server.js');
    if (await declaresModels(options.rootDir)) throw new AppModelErrors.Error('not_built');
  }
  const registry = (await manifest.models?.()) as { readonly models?: unknown } | undefined;
  const models = registry?.models;
  return Array.isArray(models)
    ? models.filter(
        (model): model is object =>
          (typeof model === 'object' && model !== null) || typeof model === 'function',
      )
    : [];
}

/**
 * Define the models of the application at `rootDir` when they are built. The
 * commands that build an application load it before it is.
 */
export async function defineBuiltModels(options: LoadAppModelsOptions): Promise<void> {
  const manifest = await builtProjectLoader(options.rootDir).manifest();
  await manifest.models?.();
}

/**
 * The application root of a config module that may be in a subdirectory or in
 * the build output: the nearest directory, from the module's own to the one
 * with its `package.json`, that has a built manifest or declares models; the
 * module's own when none does.
 *
 * @public
 */
export async function appModelsRoot(configPath: string): Promise<string> {
  const { nearestModelRoot } = await import('./model-sources.server.js');
  return nearestModelRoot(configPath);
}
