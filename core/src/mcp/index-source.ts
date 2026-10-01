/**
 * The MCP server's view of the code index.
 *
 * A route-reading tool (`jsails_inspect_routes`, `jsails_describe`) answers
 * from the build's code index (`.jsails/index.json`) when it exists, and from
 * the built application manifest otherwise: no tool walks the tree.
 *
 * The fallback is not silent. A tool result carries `source: 'index'` or
 * `source: 'manifest'`, so a client can tell which build artifact answered. A
 * **stale** index is never a fallback: it is a hard error, because a stale
 * answer is worse than no answer.
 */

import { readCodeIndex, type CodeIndex } from '../build/code-index.js';
import { CodeIndexError } from '../build/code-index.js';

/** Where a tool's data came from. */
export type IndexSource = 'index' | 'manifest';

/** A tool result paired with its provenance. */
export interface SourcedResult<T> {
  readonly source: IndexSource;
  readonly data: T;
}

/**
 * Read the index for `rootDir`, or return `undefined` when it does not exist.
 * A stale or corrupt index throws — the caller must not fall back to the
 * manifest, which would answer for a different tree than the one in front of it.
 */
export function tryReadCodeIndex(rootDir: string): CodeIndex | undefined {
  try {
    return readCodeIndex(rootDir);
  } catch (error) {
    if (error instanceof CodeIndexError && error.code === 'missing_index') {
      return undefined;
    }
    throw error;
  }
}

/**
 * Resolve a tool's data from the index when it exists, else from `manifest`,
 * which is only called when the index is absent.
 */
export async function fromIndexOrManifest<T>(
  rootDir: string,
  project: (index: CodeIndex) => T,
  manifest: () => Promise<T> | T,
): Promise<SourcedResult<T>> {
  const index = tryReadCodeIndex(rootDir);
  if (index !== undefined) {
    return { source: 'index', data: project(index) };
  }
  return { source: 'manifest', data: await manifest() };
}
