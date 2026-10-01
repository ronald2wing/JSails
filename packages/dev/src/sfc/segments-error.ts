/**
 * The errors the `.jsails` segment model and column maps raise,
 * `sfc_segment.*`.
 *
 * Two failures exist. `invalid_segment` is a compiler bug: a stage built a
 * segment list that breaks the model's invariants (a Verbatim segment whose
 * text is not its source slice, an empty mapped segment, a span outside its
 * source), so no map built from it could be trusted. `unsupported_sourcemap`
 * is a map handed in from outside (oxc's output map) that the composer cannot
 * read. Both are value-free: the message is the rule that broke, one of a
 * fixed list, never source or map text.
 */

import { defineErrors, type ErrorRegistry } from 'jsails/errors';

// The rule lists are written inside the registry literal, not referenced by
// name, so its exported type is spelled out under --isolatedDeclarations.
const SEGMENT_MAP_ERRORS = {
  invalid_segment: {
    kind: 'internal',
    message: '{rule}',
    // The rules of the segment model a compiler stage may break.
    context: {
      rule: [
        'a source space holds at least one file',
        'an offset lies outside every file of the space',
        'a source range crosses from one file into the next',
        'a source span is [start, end) with 0 <= start <= end',
        'a segment source is named by a normalized POSIX relative path',
        'segment features are SpanFeature bits',
        'a segment span is [start, end) with 0 <= start <= end',
        'a segment span lies outside its source',
        'a mapped segment covers at least one source code unit',
        'a mapped segment has generated text',
        'a segment kind is a SpanKind value',
        'a Verbatim segment equals its source slice',
        'two segment sources share one name',
        'shadow edits are ordered, non-overlapping ranges of the shadow text',
        'a body edit replaces a non-empty range inside one span with text',
        'shadow edits changed the text and the span table differently',
      ],
    },
  },
  unsupported_sourcemap: {
    kind: 'internal',
    message: '{rule}',
    // What the composer requires of a source map handed to it.
    context: {
      rule: [
        'the input map is a version 3 map of one source',
        'an input mapping names a source the map does not have',
        'an input mapping points outside the shadow',
        'source map mappings are malformed',
      ],
    },
  },
} as const;

/** A rule of the segment model (`invalid_segment`). */
export type SegmentRule = (typeof SEGMENT_MAP_ERRORS)['invalid_segment']['context']['rule'][number];

/** A rule of the source maps the composer reads (`unsupported_sourcemap`). */
export type SourceMapRule =
  (typeof SEGMENT_MAP_ERRORS)['unsupported_sourcemap']['context']['rule'][number];

/** The segment model's codes, `sfc_segment.*`. */
export const SegmentMapErrors: ErrorRegistry<'sfc_segment', typeof SEGMENT_MAP_ERRORS> =
  defineErrors('sfc_segment', SEGMENT_MAP_ERRORS);
