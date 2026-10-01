/** The build's own failures, `build.*`: value-free, naming project-relative files only. */

import { defineErrors, type ErrorRegistry } from 'jsails/errors';

const BUILD_ERRORS = {
  index_failed: {
    kind: 'invalid',
    message: 'the project index reports errors; nothing was built',
    suggestion: 'Fix every reported error and build again',
  },
  plugin_missing: {
    kind: 'invalid',
    message: 'the Vite config does not use the jsails() plugin',
    suggestion: "Add it: plugins: [jsails()], with jsails imported from '@jsails/dev'",
  },
  unknown_entry: {
    kind: 'not_found',
    message: 'the client entry {file} does not exist',
    context: { file: 'relative-path' },
  },
  unsupported_base: {
    kind: 'invalid',
    message: 'the Vite base must be a URL path below the site root, such as /assets/',
    suggestion:
      'The client bundle is written below the public directory, into the folder the base names, and served from there; remove base, or set it to a path such as /static/',
  },
  sfc_failed: {
    kind: 'invalid',
    message: 'the .jsails component {file} does not compile',
    context: { file: 'relative-path' },
    suggestion: 'Fix the errors printed above it and build again',
  },
  invalid_contribution: {
    kind: 'invalid',
    message: 'the build contribution of a dependency is not a module that exports one',
    suggestion: 'Report it to the package that declares jsails.build',
  },
} as const;

/**
 * The build's codes.
 *
 * @public
 */
export const BuildErrors: ErrorRegistry<'build', typeof BUILD_ERRORS> = defineErrors(
  'build',
  BUILD_ERRORS,
);
