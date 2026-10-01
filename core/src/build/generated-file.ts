/**
 * Writing one generated file under `.jsails/`.
 *
 * Other processes read these files while `build:meta` runs again under
 * `jsails dev`: `tsc --watch` compiles the manifest and `vite build --watch`
 * rebuilds when the autoload registry changes. So a file is replaced whole, by
 * renaming a sibling over it, and left alone when its text is the same: a
 * reader never sees half a file, and an edit that changes no artifact starts
 * no rebuild.
 */

import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';

import { isErrno } from '../errors/inspect.js';

/** What a Windows rename fails with while another process holds the target open. */
const TARGET_IN_USE = ['EPERM', 'EACCES', 'EBUSY'] as const;

/**
 * Write `text` to `path`, whose directory exists, unless it holds that text
 * already. `rename` is injectable so a test can refuse it.
 */
export function writeGeneratedFile(
  path: string,
  text: string,
  rename: (from: string, to: string) => void = renameSync,
): void {
  if (currentText(path) === text) return;
  const staged = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(staged, text, 'utf8');
    rename(staged, path);
  } catch (error) {
    rmSync(staged, { force: true });
    if (!TARGET_IN_USE.some((code) => isErrno(error, code))) throw error;
    // A reader has the file open: writing in place may hand it half the text,
    // and the write it then watches finish hands it the rest.
    writeFileSync(path, text, 'utf8');
  }
}

/** The text of the file at `path`, or `undefined` when it cannot be read. */
function currentText(path: string): string | undefined {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    // Missing or unreadable: it is written.
    return undefined;
  }
}
