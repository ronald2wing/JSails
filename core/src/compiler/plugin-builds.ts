/**
 * The build contributions the app's installed packages declare: the
 * `jsails.build` field of each direct dependency's `package.json`.
 *
 * Reads manifests only; `@jsails/dev` imports the modules. A package may name
 * a module of its own and nothing else. A declaration that does not is left
 * out here: the manifest's own validation reports it to the package's author.
 */

import { directDependencies, findPackageManifest, isOwnModule } from '../cli/command-sources.js';
import { isRecord } from '../json/shape.js';

/**
 * A package and the module that holds its build contribution.
 *
 * @internal
 */
export interface DependencyBuild {
  readonly package: string;
  readonly module: string;
}

/** Read the contributions of every direct dependency of the project at `root`, by package name. */
export function readDependencyBuilds(root: string): readonly DependencyBuild[] {
  const builds: DependencyBuild[] = [];
  for (const packageName of [...directDependencies(root)].sort()) {
    const manifest = findPackageManifest(root, packageName);
    if (!isRecord(manifest) || !isRecord(manifest['jsails'])) continue;
    const module = manifest['jsails']['build'];
    if (typeof module !== 'string' || !isOwnModule(packageName, module)) continue;
    builds.push(Object.freeze({ package: packageName, module }));
  }
  return Object.freeze(builds);
}
