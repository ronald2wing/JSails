/**
 * The files of a new `.jsails` component folder, for `jsails make --mfc`:
 * the generator's single-file template split as `jsails convert` splits it,
 * so a generated folder is the folder its file would convert to.
 */

import { sfcFolderPaths, splitSfc } from '../sfc/layout.js';
import { syncsSidecars } from '../sfc/shadow.js';

/**
 * A file of a planned component folder: its project path and text.
 *
 * @internal
 */
export interface ComponentFolderFile {
  readonly path: string;
  readonly text: string;
}

/**
 * The files of the folder the single-file component `source` at project path
 * `file` splits into (its template, then its script when it has one), or
 * `undefined` when it does not split.
 *
 * @internal
 */
export function planComponentFolder(
  source: string,
  file: string,
): readonly ComponentFolderFile[] | undefined {
  const split = splitSfc(source, file);
  if (!split.ok) return undefined;
  const paths = sfcFolderPaths(file);
  return Object.freeze([
    { path: paths.template, text: split.folder.template },
    ...(split.folder.script === undefined
      ? []
      : [{ path: paths.script, text: split.folder.script }]),
  ]);
}

export { syncsSidecars };
