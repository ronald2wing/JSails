/**
 * The model of database-backed feature flags: {@link JsailsFeatureFlag}, the
 * `jsails_feature_flag` table. A row is one flag of one scope, unique by
 * `(scope, key)`; the scope comes first, so the index also serves the read
 * of a whole scope. The global scope is the empty string, never `NULL`, so
 * every lookup is an equality and the unique index covers it.
 */

import { ApplicationRecord } from '@jsails/database';
import { column, defineModel } from '@jsails/database/model';

import { FLAG_KEY_MAX_LENGTH, FLAG_SCOPE_MAX_LENGTH } from '../flags.js';

/**
 * One stored flag value and the time it was last written.
 *
 * @public
 */
export class JsailsFeatureFlag extends ApplicationRecord {
  declare id: number;
  declare key: string;
  declare scope: string;
  declare value: boolean;
  declare updatedAt: Date;
}

defineModel(JsailsFeatureFlag, {
  table: 'jsails_feature_flag',
  columns: {
    key: column.string(FLAG_KEY_MAX_LENGTH),
    scope: column.string(FLAG_SCOPE_MAX_LENGTH),
    value: column.boolean(),
    updatedAt: column.timestamp(),
  },
  indexes: [{ columns: ['scope', 'key'], unique: true, name: 'jsails_feature_flag_scope_key' }],
});

/**
 * The models an app that persists feature flags binds: the `models` of
 * `database()` and of `defineSchemaConfig`.
 *
 * @public
 */
export const flagsModels: readonly [typeof JsailsFeatureFlag] = Object.freeze([
  JsailsFeatureFlag,
] as const);
