/**
 * The Node side of `builtProjectLoader`: whether a built app has its
 * application manifest, and importing it.
 *
 * Kept apart so `jsails/kernel` stays free of Node builtins: the loader
 * imports this module the first time it reads a manifest.
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { importFile } from '../support/project-paths.server.js';
import { BUILT_MANIFEST_PATH } from './project-loader.js';

function manifestFile(rootDir: string): string {
  return join(rootDir, ...BUILT_MANIFEST_PATH.split('/'));
}

/** Whether the app under `rootDir` has a built manifest. */
export function hasBuiltManifest(rootDir: string): boolean {
  return existsSync(manifestFile(rootDir));
}

/**
 * The namespace of the built manifest module under `rootDir`, or `undefined`
 * when the app has none. A module that fails to evaluate rejects with its own
 * error, which the loader wraps.
 */
export async function importBuiltManifest(
  rootDir: string,
): Promise<{ readonly default?: unknown } | undefined> {
  if (!hasBuiltManifest(rootDir)) return undefined;
  return importFile<{ readonly default?: unknown }>(manifestFile(rootDir));
}
