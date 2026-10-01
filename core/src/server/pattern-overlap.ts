/**
 * Whether two route patterns can match one path.
 *
 * The answer errs on the side of yes: a parameter is taken to match any
 * segment whatever its expression says, one with an expression any number of
 * segments (`:slug{.+}`, and `:rest{a/b}`, whose expression spans two), and a
 * wildcard any rest. That is the direction the route table needs, which asks
 * whether one route could answer in another's place. So a segment is a literal
 * only when the router can read it as nothing else: the router takes a `:` or
 * a `*` in the middle of one (`b:x`, `a*`) for a parameter or a wildcard, and
 * its regular expression gives braces and `|` a meaning.
 */

import { patternSegments } from './route-meta.js';

/** One step of a pattern: a literal, any one segment, at most one, or any number. */
type Step = { readonly literal: string } | 'one' | 'optional' | 'rest';

function steps(pattern: string): readonly Step[] {
  if (pattern === '/') return [];
  return patternSegments(pattern).flatMap((segment): readonly Step[] => {
    if (segment.includes('{')) return segment.endsWith('?') ? ['rest'] : ['one', 'rest'];
    if (/[*|}]/.test(segment)) return ['rest'];
    if (segment.includes(':')) return [segment.endsWith('?') ? 'optional' : 'one'];
    return [{ literal: segment }];
  });
}

function compatible(left: Step, right: Step): boolean {
  if (typeof left === 'string' || typeof right === 'string') return true;
  return left.literal === right.literal;
}

/** Whether a path exists that both `left` and `right` match. */
export function patternsOverlap(left: string, right: string): boolean {
  const a = steps(left);
  const b = steps(right);
  const visited = new Set<string>();
  const meet = (i: number, j: number): boolean => {
    if (i === a.length && j === b.length) return true;
    const state = `${i}:${j}`;
    if (visited.has(state)) return false;
    visited.add(state);
    const stepA = a[i];
    const stepB = b[j];
    if ((stepA === 'rest' || stepA === 'optional') && meet(i + 1, j)) return true;
    if ((stepB === 'rest' || stepB === 'optional') && meet(i, j + 1)) return true;
    if (stepA === undefined || stepB === undefined || !compatible(stepA, stepB)) return false;
    return meet(stepA === 'rest' ? i : i + 1, stepB === 'rest' ? j : j + 1);
  };
  return meet(0, 0);
}
