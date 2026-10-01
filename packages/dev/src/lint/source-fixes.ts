/**
 * ESLint's fixes of a shadow as edits of the files the author wrote
 * (sfc-plan §3.6): a fix is applied only when every range it edits is
 * Verbatim, contiguous source text of one file, so an edit can never land in
 * code the compiler generated (a gap), whose source it does not know. An
 * insertion counts when Verbatim text of one run lies on both sides of it:
 * at the seam between generated and copied text it could belong to either.
 *
 * Where the edit lands is not enough: what it writes is read in the context
 * of the `.jsails` file, which the shadow's copy no longer shows. A bound
 * attribute's code is copied from between its quotes, so a fix that writes
 * that quote (`"adm"` in `:title="…"`) ends the attribute, and one that
 * writes `&amp;` there is decoded to `&`. So every edit is tried before it
 * is kept ({@link verifiedEdits}): the component, lowered again with it,
 * must lower without an error and copy the edit's text Verbatim, as code.
 *
 * Edits apply as ESLint applies its own: in source order, a fix that starts
 * before the previous one ends is dropped (the next pass, after the shadow is
 * lowered again, proposes it afresh).
 */

import {
  generatedRangeToOriginal,
  isVerbatimRange,
  SpanKind,
  type Shadow,
} from '../sfc/segments.js';
import type { EslintMessage } from './eslint-host.js';

/** One replacement in a source file: `[start, end)` becomes `text`. */
export interface SourceEdit {
  /** The source's project path, as the shadow names it (`pages/post.jsails`). */
  readonly file: string;
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

/** Whether the generated range `[start, end)` of `shadow` may be edited. */
export function editsVerbatim(shadow: Shadow, start: number, end: number): boolean {
  if (end > start) return isVerbatimRange(shadow, start, end);
  return start > 0 && isVerbatimRange(shadow, start - 1, start + 1);
}

/**
 * The source edits of the fixes `messages` propose on `shadow`, in generated
 * order; a fix that edits anything but Verbatim text is left out.
 */
export function shadowFixEdits(
  shadow: Shadow,
  messages: readonly EslintMessage[],
): readonly SourceEdit[] {
  const edits: SourceEdit[] = [];
  const fixes = messages
    .flatMap((message) => (message.fix === undefined ? [] : [message.fix]))
    .sort((a, b) => a.range[0] - b.range[0]);
  for (const { range, text } of fixes) {
    const [start, end] = range;
    if (!editsVerbatim(shadow, start, end)) continue;
    const location = generatedRangeToOriginal(shadow, start, end);
    if (location.fidelity === 'none') continue;
    const source = shadow.sources[location.source];
    if (source === undefined) continue;
    edits.push(
      Object.freeze({ file: source.name, start: location.start, end: location.end, text }),
    );
  }
  return Object.freeze(edits);
}

/**
 * Whether `shadow` copies the range `[start, end)` of its source `file`
 * Verbatim; an empty range (where a deletion was) counts when the code
 * unit on each side of it is copied.
 */
function copiesVerbatim(shadow: Shadow, file: string, start: number, end: number): boolean {
  const source = shadow.sources.findIndex((entry) => entry.name === file);
  const [from, to] = end > start ? [start, end] : [start - 1, start + 1];
  if (source < 0 || from < 0) return false;
  const copied = shadow.spans
    .filter((span) => span.kind === SpanKind.Verbatim && span.source === source)
    .sort((a, b) => a.originalStart - b.originalStart);
  let cursor = from;
  for (const span of copied) {
    if (span.originalStart > cursor) break;
    cursor = Math.max(cursor, span.originalEnd);
    if (cursor >= to) return true;
  }
  return false;
}

/**
 * The edits of one component's files that survive lowering it again. They
 * are tried in source order, each on top of those kept so far: `lower`
 * answers the component's shadow with its files' texts (by project path), or
 * `null` when it does not lower without an error, and an edit is kept when
 * the shadow copies the text it writes Verbatim. One that overlaps a kept
 * edit, or changes nothing, is left out, as {@link applySourceEdits} would.
 */
export function verifiedEdits(
  shadow: Shadow,
  edits: readonly SourceEdit[],
  lower: (texts: ReadonlyMap<string, string>) => Shadow | null,
): readonly SourceEdit[] {
  let texts: ReadonlyMap<string, string> = new Map(
    shadow.sources.map((source) => [source.name, source.text]),
  );
  /** Per file: how far kept edits moved later offsets, and where the last one ended. */
  const kept = new Map<string, { readonly delta: number; readonly end: number }>();
  const verified: SourceEdit[] = [];
  for (const edit of [...edits].sort(
    (a, b) => compare(a.file, b.file) || a.start - b.start || a.end - b.end,
  )) {
    const text = texts.get(edit.file);
    const before = kept.get(edit.file) ?? { delta: 0, end: -1 };
    if (text === undefined || edit.start <= before.end) continue;
    const start = edit.start + before.delta;
    const end = edit.end + before.delta;
    if (end > text.length || text.slice(start, end) === edit.text) continue;
    const trial = new Map(texts).set(edit.file, text.slice(0, start) + edit.text + text.slice(end));
    const lowered = lower(trial);
    if (lowered === null || !copiesVerbatim(lowered, edit.file, start, start + edit.text.length)) {
      continue;
    }
    texts = trial;
    kept.set(edit.file, {
      delta: before.delta + edit.text.length - (edit.end - edit.start),
      end: edit.end,
    });
    verified.push(edit);
  }
  return Object.freeze(verified);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * `text` with `edits` (of one file) applied in order; an edit that starts
 * before the previous applied one ends, or where it ends, is dropped, as
 * ESLint drops an overlapping fix, and so is one that changes nothing.
 * Answers the text and how many applied.
 */
export function applySourceEdits(
  text: string,
  edits: readonly SourceEdit[],
): { readonly text: string; readonly applied: number } {
  let output = '';
  let cursor = 0;
  let last = -1;
  let applied = 0;
  for (const edit of [...edits].sort((a, b) => a.start - b.start || a.end - b.end)) {
    if (edit.start <= last || edit.end > text.length) continue;
    // A fix that changes nothing is no fix: counting it would re-lint forever.
    if (text.slice(edit.start, edit.end) === edit.text) continue;
    output += text.slice(cursor, edit.start) + edit.text;
    cursor = edit.end;
    last = edit.end;
    applied += 1;
  }
  return { text: output + text.slice(cursor), applied };
}
