/** The index's diagnostics as the build prints them. */

import type { IndexDiagnostic, ProjectSnapshot } from '../project-index/index.js';

/**
 * One diagnostic as a line: `file:line:column: severity code: message`.
 *
 * @internal
 */
export function formatDiagnostic(diagnostic: IndexDiagnostic): string {
  const position =
    diagnostic.line === undefined ? '' : `:${diagnostic.line}:${diagnostic.column ?? 1}`;
  return `${diagnostic.files[0] ?? '.'}${position}: ${diagnostic.severity} ${diagnostic.code}: ${diagnostic.message}`;
}

/**
 * Print every diagnostic of `snapshot`, and answer how many are errors.
 *
 * @internal
 */
export function reportDiagnostics(
  snapshot: ProjectSnapshot,
  write: (line: string) => void,
): number {
  for (const diagnostic of snapshot.diagnostics) write(formatDiagnostic(diagnostic));
  return snapshot.diagnostics.filter(({ severity }) => severity === 'error').length;
}
