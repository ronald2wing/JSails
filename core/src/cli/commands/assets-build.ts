/**
 * `assets:build` — the asset build alone: hash every file of the asset roots,
 * write its precompressed copies, and record them in the manifest a production
 * server opens (`dist/assets/`).
 *
 * `jsails build` runs the same pass; this command is for a build that makes
 * its client bundle elsewhere, or that changed `public/` since. It loads the
 * app config for the directories and assembles no app. `--fingerprinted`
 * names a JSON file with the bundler's content-hashed outputs, as URL paths;
 * without it they are the ones the client build recorded.
 */

import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import type { CommandModule } from '../descriptor.js';
import type { ASSETS_BUILD_OPTIONS } from '../manifest.js';

/** The paths in the JSON file `path`, or `undefined` when it holds no array of strings. */
async function readFingerprinted(path: string): Promise<readonly string[] | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path, 'utf8'));
  } catch {
    return undefined; // missing, unreadable, or not JSON: the caller reports one usage error
  }
  return Array.isArray(parsed) && parsed.every((entry) => typeof entry === 'string')
    ? parsed
    : undefined;
}

/** `jsails assets:build`. */
export const assetsBuildCommand: CommandModule<typeof ASSETS_BUILD_OPTIONS, 'app'> = {
  async run(context) {
    const file = context.values.fingerprinted;
    const fingerprinted =
      file === undefined ? undefined : await readFingerprinted(resolve(context.cwd, file));
    if (file !== undefined && fingerprinted === undefined) {
      return context.usage('--fingerprinted takes a JSON file holding an array of asset URL paths');
    }
    const { buildAppAssets, describeAssetBuild } = await import('../../app/app-assets.js');
    const { manifest } = await buildAppAssets(context.app.config, fingerprinted);
    context.stdout(describeAssetBuild(manifest));
    return 0;
  },
};
