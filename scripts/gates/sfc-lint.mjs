/**
 * Every `.jsails` file passes typed lint through its shadow, nothing lint
 * reports falls in generated code, and every `.jsails` file belongs to a
 * linted project (`scripts/sfc-lint.mjs`).
 */
import { checkSfcLint } from '../sfc-lint.mjs';

export const name = 'sfc-lint';
export const description =
  '.jsails files pass typed lint through their shadows; nothing lands in generated code';
export const needsBuild = true;

export function run({ repoRoot }) {
  return checkSfcLint({ root: repoRoot });
}
