/**
 * The project index's codes, `project_index.*`. The index lists route
 * modules for the route law without ever importing one, so a load of a
 * reference it built is a bug in the caller.
 */

import { defineErrors, type ErrorRegistry } from 'jsails/errors';

const PROJECT_INDEX_ERRORS = {
  route_not_loadable: {
    kind: 'internal',
    message: 'the project index lists route modules and never loads one',
  },
} as const;

/** `project_index.*`. */
export const ProjectIndexErrors: ErrorRegistry<'project_index', typeof PROJECT_INDEX_ERRORS> =
  defineErrors('project_index', PROJECT_INDEX_ERRORS);
