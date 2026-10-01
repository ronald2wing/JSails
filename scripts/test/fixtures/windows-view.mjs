/**
 * A real directory seen as a Windows machine would see it: at `C:\repo`, with
 * `path.win32` rules and file functions that take `C:\repo\...` paths and
 * match names as Windows does (case ignored, trailing dots and spaces
 * dropped). Tooling that takes its path rules and file functions as arguments
 * runs against it on any platform, so Linux CI proves the Windows behaviour.
 */
import nativeFs from 'node:fs';
import nativePath, { win32 } from 'node:path';

const ROOT = 'C:\\repo';

/** How Windows compares a name. */
const fold = (name) => name.replace(/[. ]+$/, '').toLowerCase();

/** `{ root, path, fs, toWindows }` for the real directory `realRoot`. */
export function windowsView(realRoot) {
  const names = new Map();

  /** The names in a real directory by their folded form; empty for a non-directory. */
  const namesIn = (dir) => {
    let known = names.get(dir);
    if (known === undefined) {
      known = new Map();
      if (nativeFs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) {
        for (const name of nativeFs.readdirSync(dir)) known.set(fold(name), name);
      }
      names.set(dir, known);
    }
    return known;
  };

  /** The real path a Windows path names; a missing name is kept as written. */
  const toReal = (path) => {
    const inside = win32.relative(ROOT, path);
    if (!win32.isAbsolute(path) || win32.isAbsolute(inside) || inside.split('\\')[0] === '..') {
      throw new Error('the Windows view was asked for a path outside its root');
    }
    let real = realRoot;
    for (const name of inside === '' ? [] : inside.split('\\')) {
      real = nativePath.join(real, namesIn(real).get(fold(name)) ?? name);
    }
    return real;
  };

  return {
    root: ROOT,
    path: win32,
    /** The Windows spelling of a real path under `realRoot`. */
    toWindows: (real) =>
      win32.join(ROOT, ...nativePath.relative(realRoot, real).split(nativePath.sep)),
    fs: {
      existsSync: (path) => nativeFs.existsSync(toReal(path)),
      readFileSync: (path, options) => nativeFs.readFileSync(toReal(path), options),
      readdirSync: (path, options) => nativeFs.readdirSync(toReal(path), options),
      statSync: (path, options) => nativeFs.statSync(toReal(path), options),
    },
  };
}
