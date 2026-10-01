/** The codes of `@jsails/dev`'s commands, `dev.*`. */

import { defineErrors, type ErrorRegistry } from 'jsails/errors';

const DEV_ERRORS = {
  typescript_not_installed: {
    kind: 'unavailable',
    message: 'typescript is not installed in this project',
    suggestion: 'Install it: npm install --save-dev typescript',
  },
  no_program: {
    kind: 'not_found',
    message: 'the project has no tsconfig.json to check',
  },
  eslint_not_installed: {
    kind: 'unavailable',
    message: 'eslint is not installed in this project',
    suggestion: 'Install it with a flat config (eslint.config.js): npm install --save-dev eslint',
  },
  eslint_unsupported: {
    kind: 'unavailable',
    message: 'the installed eslint is older than ESLint 9, which jsails lint needs',
    suggestion: 'Upgrade it: npm install --save-dev eslint@latest',
  },
  shadows_ignored: {
    kind: 'invalid',
    message: 'the ESLint config ignores the .jsails component shadows under .jsails/sfc',
    suggestion:
      "Ignore '**/.jsails/*' rather than the whole .jsails directory, and lint .tsx files there",
  },
} as const;

/** `dev.*`. */
export const DevErrors: ErrorRegistry<'dev', typeof DEV_ERRORS> = defineErrors('dev', DEV_ERRORS);
