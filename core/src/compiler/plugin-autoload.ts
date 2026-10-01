/**
 * The bare names the app's installed packages offer: the `jsails.autoload`
 * field of each direct dependency's `package.json`.
 *
 * Reads manifests only; no package is imported. A package may offer exports of
 * its own modules and nothing else, so installing one never rebinds a name to
 * another package's code, and no name the language or the platform defines, so
 * none changes what `fetch` means in the app's modules.
 */

import { directDependencies, findPackageManifest, isOwnModule } from '../cli/command-sources.js';
import type { AutoloadName } from '../contracts/autoload.js';
import { isPlatformName } from '../contracts/platform-names.js';
import { isRecord } from '../json/shape.js';

/** What the dependencies offer, and the declarations that were not usable. */
export interface DependencyAutoload {
  readonly names: readonly AutoloadName[];
  /** Value-free: each names a package and a position. */
  readonly problems: readonly string[];
}

const IDENTIFIER = /^[A-Za-z_$][\w$]*$/;

function readName(packageName: string, raw: unknown): AutoloadName | undefined {
  if (!isRecord(raw)) return undefined;
  const { name, from, sides, type } = raw;
  if (typeof name !== 'string' || !IDENTIFIER.test(name) || isPlatformName(name)) return undefined;
  if (typeof from !== 'string') return undefined;
  if (from !== packageName && !isOwnModule(packageName, from)) return undefined;
  if (sides !== 'server' && sides !== 'both') return undefined;
  if (type !== undefined && typeof type !== 'boolean') return undefined;
  return Object.freeze({ name, from, sides, ...(type === true ? { type } : {}) });
}

/** Read the names every direct dependency of the project at `root` offers. */
export function readDependencyAutoload(root: string): DependencyAutoload {
  const names: AutoloadName[] = [];
  const problems: string[] = [];
  for (const packageName of directDependencies(root)) {
    const manifest = findPackageManifest(root, packageName);
    if (!isRecord(manifest) || !isRecord(manifest['jsails'])) continue;
    const declared = manifest['jsails']['autoload'];
    if (declared === undefined) continue;
    if (!Array.isArray(declared)) {
      problems.push(`${packageName}: jsails.autoload is not a list`);
      continue;
    }
    declared.forEach((entry: unknown, index) => {
      const name = readName(packageName, entry);
      if (name === undefined) problems.push(`${packageName}: jsails.autoload[${index}] is invalid`);
      else names.push(name);
    });
  }
  return Object.freeze({ names: Object.freeze(names), problems: Object.freeze(problems) });
}
