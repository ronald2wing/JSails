/**
 * Change classification for the dev loop.
 *
 * A file change can mean three different things, and the dev runtime must
 * respond differently to each. Restarting the server for a CSS edit wastes a
 * full boot; ignoring a CSS edit leaves the browser showing stale styles. This
 * module is the single source of truth for that decision.
 *
 * The rules are ordered and the first match wins. Two orderings are load
 * bearing:
 *
 * - `public/assets/` is checked BEFORE the `public` ignore rule. Vite writes
 *   its bundles there, and those writes are the only signal that a client
 *   change landed. Treating them as ignored would leave a CSS edit with no
 *   reload at all.
 * - `.ts`/`.tsx` are NOT restart triggers. `tsc --watch` emits the `.js` that
 *   already triggers a restart; reacting to the source file too would restart
 *   against a `dist/` that has not been rewritten yet.
 *
 * The compiled build manifest, `dist/.jsails/manifest.js`, is server code like
 * any other `dist/` module, and often the only file a change emits: `tsc`
 * removes nothing from `dist/` when a page is deleted, and it compiles a new
 * page before the manifest that lists it. Only the generated sources in the
 * root `.jsails/` are ignored.
 */

import { INDEXED_DIRECTORIES, isIndexedSource } from '../compiler/conventions.js';

/** What the dev runtime should do in response to a change. */
export type ChangeClass = 'server-restart' | 'client-reload' | 'ignore';

/** Directories whose contents never affect the running app, at any depth. */
const IGNORED_SEGMENTS: ReadonlySet<string> = new Set(['node_modules', '.git']);

/**
 * Directories whose contents never affect the running app, at the project
 * root: deeper, the names are an app's own (`dist/.jsails/`, a page at
 * `pages/out/`).
 */
const IGNORED_ROOTS: ReadonlySet<string> = new Set(['out', '.jsails']);

/** Whether the path of `segments` lies in a directory that never affects the running app. */
function isIgnored(segments: readonly string[]): boolean {
  return (
    IGNORED_ROOTS.has(segments[0] ?? '') || segments.some((name) => IGNORED_SEGMENTS.has(name))
  );
}

/** Vite's output directory, relative to the project root. */
const CLIENT_OUTPUT_PREFIX = 'public/assets/';

/** Extensions that the serve child actually loads. */
const SERVER_EXTENSIONS: ReadonlySet<string> = new Set(['.js', '.mjs', '.cjs']);

/**
 * Classify one changed path: a `/`-separated id relative to the project root
 * (the watcher converts platform separators with `toPosixId`).
 *
 * Absolute paths and paths that escape the root are ignored: the watcher only
 * reports paths under the root, so anything else is a bug or a symlink escape
 * and must not drive a restart.
 */
export function classifyChange(id: string): ChangeClass {
  if (id === '' || id.startsWith('/') || id.startsWith('../')) {
    return 'ignore';
  }

  const segments = id.split('/');
  if (isIgnored(segments)) {
    return 'ignore';
  }

  // Vite output: a client change landed, but the server is unaffected.
  if (id.startsWith(CLIENT_OUTPUT_PREFIX)) {
    return 'client-reload';
  }

  // Hand-copied public files are served live from disk, so a browser refresh
  // already sees them. No restart, no reload.
  if (segments.includes('public')) {
    return 'ignore';
  }

  const extension = extensionOf(id);
  if (SERVER_EXTENSIONS.has(extension)) {
    return 'server-restart';
  }

  return 'ignore';
}

/** The top-level directories `build:meta` scans. */
const META_SOURCE_ROOTS: ReadonlySet<string> = new Set(INDEXED_DIRECTORIES);

/** The compiler config `build:meta` reads: it decides which sources `tsc` emits. */
const COMPILER_CONFIG = 'tsconfig.json';

/**
 * Whether a changed path (a `/`-separated id relative to the project root) is
 * a file `build:meta` reads (a source module, a `.jsails` file, the compiler
 * config), so `.jsails/` must be regenerated. This is separate from
 * {@link classifyChange}: a `.ts` source is not a restart trigger, but an edit
 * only `tsc --watch` sees (a model no client imports) would otherwise leave
 * the generated declarations and registries stale.
 */
export function isMetaSourceChange(id: string): boolean {
  if (id === '' || id.startsWith('/') || id.startsWith('../')) {
    return false;
  }
  if (id === COMPILER_CONFIG) return true;
  const segments = id.split('/');
  if (segments.length < 2 || !META_SOURCE_ROOTS.has(segments[0] ?? '')) return false;
  return !isIgnored(segments) && isIndexedSource(id);
}

/**
 * Collapse the classes seen in one debounce window into the single action to
 * take. A restart re-serves the new client assets anyway, so it subsumes a
 * reload; a reload is strictly more than nothing.
 */
export function mergeChangeClasses(classes: Iterable<ChangeClass>): ChangeClass {
  let merged: ChangeClass = 'ignore';
  for (const change of classes) {
    if (change === 'server-restart') {
      return 'server-restart';
    }
    if (change === 'client-reload') {
      merged = 'client-reload';
    }
  }
  return merged;
}

function extensionOf(filename: string): string {
  const slash = filename.lastIndexOf('/');
  const dot = filename.lastIndexOf('.');
  return dot > slash ? filename.slice(dot) : '';
}
