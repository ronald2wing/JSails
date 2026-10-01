/**
 * Typed lint of `.jsails` components through their shadows (sfc-plan §3.6,
 * docs/design/sfc.md §4).
 *
 * `jsails sync` writes each component's shadow, the TSX the build compiles,
 * to `.jsails/sfc/<path>.jsails.tsx`, and the program that checks the app
 * includes it, so typed rules see template expressions with their types. The
 * rest of `.jsails/` is generated declarations and stays ignored, as do the
 * bridges (`*.d.jsails.ts`, fixed re-exports) and the script companions
 * (`*.jsails.script.ts`, declarations for a folder's `x.ts`), which hold no
 * author code. ESLint cannot re-include a file below an ignored directory,
 * so the directory's entries are ignored one level down (`.jsails/*`) and
 * `sfc/` is taken back.
 *
 * A shadow gets the typed rules every `.tsx` file has, the promise rules of
 * shipped code (`eslint/promises.mjs`), and `no-unnecessary-condition`: a
 * template's `js-if`, `js-show` and `??` are conditions the author cannot see
 * the types of while writing markup, so one that is always true or false is
 * a likely bug there in a way it is not across the rest of the repository
 * (which does not enable the rule). A raw `eslint` run reports at
 * shadow positions; `jsails lint` and the `sfc-lint` gate
 * (`scripts/sfc-lint.mjs`) report at the `.jsails` position and lint only
 * components that type-check.
 */
import { SHIPPED_PROMISE_RULES } from './promises.mjs';

/** The global ignores of `.jsails/`: everything but the shadows. */
export const SFC_IGNORES = Object.freeze([
  '**/.jsails/*',
  '!**/.jsails/sfc/',
  '**/*.d.jsails.ts',
  '**/*.jsails.script.ts',
]);

/** The shadows `jsails sync` writes. */
export const SHADOWS = Object.freeze(['**/.jsails/sfc/**/*.jsails.tsx']);

export default [
  { ignores: [...SFC_IGNORES] },
  {
    files: [...SHADOWS],
    rules: {
      ...SHIPPED_PROMISE_RULES,
      '@typescript-eslint/no-unnecessary-condition': 'error',
    },
  },
];
