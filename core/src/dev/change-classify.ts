/**
 * Change classification for the dev loop.
 *
 * A file change means one of three things: the app must be built again (and
 * what the build wrote decides whether the server restarts or the browser only
 * reloads), the server must restart whatever the build writes (a module Node
 * loads as it is: the app config and what it imports), or nothing. This module
 * is the single source of truth for that decision; what the build itself
 * writes is never a change, so a build cannot start another.
 */

import { INDEXED_DIRECTORIES } from '../compiler/conventions.js';

/** What the dev runtime should do in response to a change. */
export type ChangeClass = 'restart' | 'rebuild' | 'ignore';

/** Directories whose contents never affect the running app, at any depth. */
const IGNORED_SEGMENTS: ReadonlySet<string> = new Set(['node_modules', '.git']);

/**
 * Directories at the project root that are output, data, or that the served
 * app does not load: deeper, the names are an app's own (a page at
 * `pages/out/`). `public/` is served from disk, where the asset index follows
 * it; a name that starts with a dot is a tool's.
 */
const IGNORED_ROOTS: ReadonlySet<string> = new Set([
  'coverage',
  'dist',
  'out',
  'playwright-report',
  'public',
  'storage',
  'test',
  'test-results',
]);

/** The files at the project root that decide what a build is. */
const BUILD_CONFIG = /^(?:vite\.config\.[cm]?[jt]s|tsconfig(?:\.client)?\.json)$/;

/** The directories whose modules the build compiles. */
const COMPILED_ROOTS: ReadonlySet<string> = new Set([...INDEXED_DIRECTORIES, 'client']);

/** The extensions Node loads as they are. */
const NATIVE_EXTENSIONS: ReadonlySet<string> = new Set(['.js', '.mjs', '.cjs']);

/** The extensions only a build reads. */
const BUILD_EXTENSIONS: ReadonlySet<string> = new Set([
  '.ts',
  '.tsx',
  '.mts',
  '.jsx',
  '.jsails',
  '.css',
  '.json',
  '.svg',
]);

/**
 * Classify one changed path: a `/`-separated id relative to the project root
 * (the watcher converts platform separators with `toPosixId`).
 *
 * Absolute paths and paths that escape the root are ignored: the watcher only
 * reports paths under the root, so anything else is a bug or a symlink escape
 * and must not drive a build.
 */
export function classifyChange(id: string): ChangeClass {
  if (id === '' || id.startsWith('/') || id.startsWith('../')) return 'ignore';
  const segments = id.split('/');
  const [top = ''] = segments;
  if (
    top.startsWith('.') ||
    IGNORED_ROOTS.has(top) ||
    segments.some((name) => IGNORED_SEGMENTS.has(name))
  ) {
    return 'ignore';
  }
  if (BUILD_CONFIG.test(id)) return 'rebuild';
  const extension = extensionOf(id);
  if (NATIVE_EXTENSIONS.has(extension)) return COMPILED_ROOTS.has(top) ? 'rebuild' : 'restart';
  // A dependency brings bare names and build contributions of its own. Any other
  // file at the root is a tool's config, never a module of the app.
  if (segments.length === 1) return id === 'package.json' ? 'restart' : 'ignore';
  return BUILD_EXTENSIONS.has(extension) && !id.endsWith('.d.ts') ? 'rebuild' : 'ignore';
}

/** Collapse the classes seen in one debounce window into the single action to take. */
export function mergeChangeClasses(classes: Iterable<ChangeClass>): ChangeClass {
  let merged: ChangeClass = 'ignore';
  for (const change of classes) {
    if (change === 'restart') return 'restart';
    if (change === 'rebuild') merged = 'rebuild';
  }
  return merged;
}

function extensionOf(filename: string): string {
  const slash = filename.lastIndexOf('/');
  const dot = filename.lastIndexOf('.');
  return dot > slash ? filename.slice(dot) : '';
}
