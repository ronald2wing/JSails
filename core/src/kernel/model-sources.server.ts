/**
 * The Node side of `app-models.ts`: whether an application declares models in
 * its sources, and which directory is the application of a config module.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { hasBuiltManifest } from './built-manifest.server.js';

/**
 * Whether a TypeScript module of `models/` names what declares a model. That
 * is every module the build reads a model from, with no parser loaded; a
 * module that only mentions one counts too. A JavaScript module is not looked
 * at: the build compiles one under `allowJs` only, and an application without
 * a build names its models where it binds them.
 */
export async function declaresModels(rootDir: string): Promise<boolean> {
  const directory = join(rootDir, 'models');
  if (!existsSync(directory)) return false;
  // Loaded for an application without a manifest only.
  const [{ MODEL_DECLARATIONS, SOURCE_EXTENSIONS }, { walkSortedFiles }] = await Promise.all([
    import('../compiler/conventions.js'),
    import('../compiler/sorted-file-walk.js'),
  ]);
  const names = Object.values(MODEL_DECLARATIONS);
  const typed = new Set([...SOURCE_EXTENSIONS].filter((extension) => extension.includes('ts')));
  return walkSortedFiles(directory, { extensions: typed }).some((relative) => {
    if (relative.endsWith('.d.ts')) return false;
    const source = readFileSync(join(directory, relative), 'utf8');
    return names.some((name) => source.includes(name));
  });
}

/** `start` and the directories above it up to the nearest with a `package.json`; `start` alone without one. */
function packageDirectories(start: string): readonly string[] {
  const directories: string[] = [];
  for (let directory = start; ; directory = dirname(directory)) {
    directories.push(directory);
    if (existsSync(join(directory, 'package.json'))) return directories;
    if (dirname(directory) === directory) return [start];
  }
}

/** The root `appModelsRoot` answers for the config module at `configPath`. */
export async function nearestModelRoot(configPath: string): Promise<string> {
  const start = dirname(configPath);
  for (const directory of packageDirectories(start)) {
    if (hasBuiltManifest(directory)) return directory;
    if (await declaresModels(directory)) return directory;
  }
  return start;
}
