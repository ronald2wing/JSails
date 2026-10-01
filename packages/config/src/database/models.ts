/**
 * The model of database-backed config: {@link JsailsConfigEntry}, the
 * `jsails_config` table, one row per config set (unique by `name`) holding
 * its active values as a JSON object. The `config` plugin's `schema`
 * contribution declares it.
 */

import { ApplicationRecord } from '@jsails/database';
import { column, defineModel } from '@jsails/database/model';
import type { JsonValue } from 'jsails/plugin-sdk';

/** Column width of a set name; matches the name limit in `defineConfig`. */
export const CONFIG_NAME_LENGTH = 120;

/**
 * One row of the `jsails_config` table: a config set's stored values.
 *
 * @public
 */
export class JsailsConfigEntry extends ApplicationRecord {
  declare id: number;
  declare name: string;
  /** The set's stored values: a JSON object keyed by field. */
  declare values: Record<string, JsonValue>;
  declare updatedAt: Date;
}

defineModel(JsailsConfigEntry, {
  table: 'jsails_config',
  columns: {
    name: column.string(CONFIG_NAME_LENGTH),
    values: column.json(),
    updatedAt: column.timestamp(),
  },
  indexes: [{ columns: ['name'], unique: true }],
});

/**
 * The models an app with a database config store binds: the `models` of
 * `database()` and of `defineSchemaConfig`.
 *
 * @public
 */
export const configModels: readonly [typeof JsailsConfigEntry] = Object.freeze([
  JsailsConfigEntry,
] as const);
