/**
 * Puts ESLint's messages on a project with sidecars where the author can act
 * on them (sfc-plan §3.6, docs/design/sfc.md §4).
 *
 * Typed lint runs on the shadows, so a message about a `.jsails` file stands
 * in `.jsails/sfc/…jsails.tsx`. Its range is mapped through the shadow's span
 * table: to the first author position it covers, a Verbatim span mapping
 * exactly and an Alias to its name, so a rule that reports a whole generated
 * JSX container still points at the expression the author wrote. A message
 * that covers no author text at all (only Atoms, the header or the footer),
 * like one in a bridge, a script companion or a shadow this run did not
 * lower, is code the compiler generated: it is left out of what the author
 * sees and returned apart (`generated`), which the repository gate counts as
 * a compiler bug (`sfc_internal`).
 *
 * Any other file's messages pass through. Paths are project ids
 * (`toPosixId`), with an injectable `path` implementation so the Windows
 * branch is testable anywhere.
 */

import path from 'node:path';

import { toPosixId } from '../sfc/framework.js';
import { lineIndex } from '../sfc/line-index.js';
import type { TscPosition } from '../sfc/remap.js';
import { generatedToOriginal, spanIndexAt, SpanKind, type Shadow } from '../sfc/segments.js';
import {
  sourceOfBridgePath,
  sourceOfScriptCompanionPath,
  sourceOfShadowPath,
  type SidecarSource,
} from '../sfc/shadow.js';
import type { EslintMessage, EslintResult } from './eslint-host.js';

/** A lint message on a file the author owns. */
export interface RemappedLintMessage {
  /** `source`: mapped from a shadow; `file`: reported on the file itself. */
  readonly origin: 'file' | 'source';
  /**
   * The project path of the file (`pages/post.jsails`, `ui/card/card.ts`),
   * or the POSIX relative path of a file outside the project.
   */
  readonly file: string;
  /** The 1-based position, or `null` for a message about the whole file. */
  readonly position: TscPosition | null;
  readonly ruleId: string | null;
  readonly severity: 'error' | 'warning';
  readonly message: string;
}

/** A lint message that fell in code the `.jsails` compiler generated. */
export interface GeneratedLintMessage {
  /** The component whose sidecar it is in. */
  readonly file: string;
  /** The sidecar's project path (`.jsails/sfc/pages/post.jsails.tsx`). */
  readonly sidecar: string;
  /** The 1-based position in the sidecar, or `null`. */
  readonly position: TscPosition | null;
  readonly ruleId: string | null;
  readonly message: string;
}

/** Lint results, remapped. */
export interface RemappedLint {
  readonly messages: readonly RemappedLintMessage[];
  readonly generated: readonly GeneratedLintMessage[];
}

/** What {@link remapLintResults} needs besides the results. */
export interface LintRemapOptions {
  /** The project directory, which holds `.jsails/sfc`. */
  readonly root: string;
  /** The lowered files whose sidecars were linted. */
  readonly sources: readonly SidecarSource[];
  /** The `path` implementation of the platform ESLint ran on (default: this one). */
  readonly pathApi?: Pick<typeof path, 'relative' | 'isAbsolute' | 'sep'>;
}

/** Remap every message of `results`; see the module comment. */
export function remapLintResults(
  results: readonly EslintResult[],
  options: LintRemapOptions,
): RemappedLint {
  const pathApi = options.pathApi ?? path;
  const shadows = new Map<string, Shadow>();
  for (const source of options.sources) {
    if (source.shadow !== null) shadows.set(source.file, source.shadow);
  }
  const messages: RemappedLintMessage[] = [];
  const generated: GeneratedLintMessage[] = [];
  // A shadow may copy one source range twice (a live tag's condition is
  // checked in its hoisted mount and in the template): the author sees it once.
  const seen = new Set<string>();
  const report = (entry: RemappedLintMessage): void => {
    const key = JSON.stringify([entry.file, entry.position, entry.ruleId, entry.message]);
    if (seen.has(key)) return;
    seen.add(key);
    messages.push(Object.freeze(entry));
  };
  for (const result of [...results].sort((a, b) => compare(a.filePath, b.filePath))) {
    const relative = pathApi.relative(options.root, result.filePath);
    const id = toPosixId(relative, pathApi);
    const outside = id === '..' || id.startsWith('../') || pathApi.isAbsolute(relative);
    const component = outside
      ? undefined
      : (sourceOfShadowPath(id) ?? sourceOfBridgePath(id) ?? sourceOfScriptCompanionPath(id));
    if (component === undefined) {
      for (const message of result.messages) {
        report({ origin: 'file', file: id, position: positionOf(message), ...about(message) });
      }
      continue;
    }
    const shadow = sourceOfShadowPath(id) === undefined ? undefined : shadows.get(component);
    for (const message of result.messages) {
      const mapped = shadow === undefined ? undefined : authorPosition(shadow, message);
      if (mapped === undefined) {
        generated.push(
          Object.freeze({
            file: component,
            sidecar: id,
            position: positionOf(message),
            ruleId: message.ruleId,
            message: message.message,
          }),
        );
      } else {
        report({ origin: 'source', ...mapped, ...about(message) });
      }
    }
  }
  return Object.freeze({
    messages: Object.freeze(messages),
    generated: Object.freeze(generated),
  });
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function about(
  message: EslintMessage,
): Pick<RemappedLintMessage, 'ruleId' | 'severity' | 'message'> {
  return {
    ruleId: message.ruleId,
    severity: message.severity >= 2 || message.fatal === true ? 'error' : 'warning',
    message: message.message,
  };
}

function positionOf(message: EslintMessage): TscPosition | null {
  return message.line === undefined || message.column === undefined
    ? null
    : { line: message.line, column: message.column };
}

/**
 * The offset of a 1-based line and column in `text`, clamped to the text: a
 * column one past a line's last character (where ESLint ends a range at the
 * line break) is the line break's offset.
 */
function offsetOf(
  lineStarts: readonly number[],
  length: number,
  line: number,
  column: number,
): number {
  const start = lineStarts[Math.min(Math.max(line - 1, 0), lineStarts.length - 1)] ?? 0;
  return Math.min(start + Math.max(column - 1, 0), length);
}

/** The first author position the message's range covers, in its source. */
function authorPosition(
  shadow: Shadow,
  message: EslintMessage,
): { readonly file: string; readonly position: TscPosition } | undefined {
  if (message.line === undefined || message.column === undefined) return undefined;
  const { lineStarts, length } = lineIndex(shadow.text);
  const start = offsetOf(lineStarts, length, message.line, message.column);
  const end =
    message.endLine === undefined || message.endColumn === undefined
      ? start + 1
      : Math.max(offsetOf(lineStarts, length, message.endLine, message.endColumn), start + 1);
  let index = spanIndexAt(shadow, start);
  if (index < 0) {
    // Before the body (the header), the first span may still lie in the range.
    index = start < shadow.bodyStart ? 0 : shadow.spans.length;
  }
  for (; index < shadow.spans.length; index += 1) {
    const span = shadow.spans[index];
    if (span === undefined || span.generatedStart >= end) break;
    if (span.kind === SpanKind.Atom) continue;
    const location = generatedToOriginal(shadow, Math.max(start, span.generatedStart));
    if (location.fidelity === 'none') continue;
    const source = shadow.sources[location.source];
    if (source === undefined) continue;
    const at = lineIndex(source.text).positionAt(location.start);
    return { file: source.name, position: { line: at.line + 1, column: at.column + 1 } };
  }
  return undefined;
}
