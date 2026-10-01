/**
 * Removing what an earlier build left in `dist/`.
 *
 * The bundler is never told to empty the directory: the asset pass keeps
 * files of its own there (`dist/assets/`, the precompressed copies of the
 * running release among them), and installed bundles live in `dist/plugins/`.
 */

import { existsSync, readdirSync, rmdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/** What other steps keep below the output directory. */
const KEPT: ReadonlySet<string> = new Set(['assets', 'plugins', 'client.json']);

/** Remove what is not in `written`; answers whether the directory is empty after. */
function pruneBelow(dir: string, prefix: string, written: ReadonlySet<string>): boolean {
  let empty = true;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = `${prefix}${entry.name}`;
    if (KEPT.has(path) || written.has(path)) {
      empty = false;
    } else if (entry.isDirectory()) {
      if (pruneBelow(join(dir, entry.name), `${path}/`, written)) rmdirSync(join(dir, entry.name));
      else empty = false;
    } else {
      rmSync(join(dir, entry.name), { force: true });
    }
  }
  return empty;
}

/**
 * Remove every file below `outDir` that is not one of `written` (posix paths
 * relative to it, the files the bundler is about to write) and the directories that leaves empty. A symbolic link is
 * removed, never followed.
 *
 * @internal
 */
export function pruneOutput(outDir: string, written: Iterable<string>): void {
  if (existsSync(outDir)) pruneBelow(outDir, '', new Set(written));
}
