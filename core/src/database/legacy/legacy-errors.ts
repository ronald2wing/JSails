/**
 * The codes of the legacy entity bridge, `legacy_entities.*`.
 */

import { defineErrors, type ErrorRegistry } from '../../errors/registry.js';

const LEGACY_ERRORS = {
  invalid_entities: {
    kind: 'internal',
    message: 'legacyEntities takes an array of entity classes',
  },
  table_not_allowed: {
    kind: 'internal',
    message: 'legacyEntities does not serve the table {table}',
    context: { table: 'identifier' },
    suggestion:
      'only entities of first-party packages that are not on the data layer yet may use it; declare an application model with ApplicationRecord from @jsails/database',
  },
  not_attached: {
    kind: 'unavailable',
    message: 'the legacy entities are not attached to a database',
    suggestion:
      'pass the object to database({ legacyEntities }), and use its data source once the plugin is set up',
  },
  already_attached: {
    kind: 'conflict',
    message: 'the legacy entities are attached to a database already',
  },
  unsupported: {
    kind: 'internal',
    message: 'the legacy entity bridge does not support {operation}',
    context: {
      operation: ['result streams', 'isolation levels', 'named parameters', 'a value of this type'],
    },
  },
} as const;

/**
 * Bridge failures: a table outside its allowlist, use while detached, an unsupported operation.
 *
 * @public
 */
export const LegacyErrors: ErrorRegistry<'legacy_entities', typeof LEGACY_ERRORS> = defineErrors(
  'legacy_entities',
  LEGACY_ERRORS,
);
