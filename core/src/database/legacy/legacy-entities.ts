/**
 * `legacyEntities([...])`: the one bridge between the TypeORM entities of
 * first-party packages that are not on the data layer yet and the data
 * layer's connection. An application declares the set once and hands it to
 * `database({ legacyEntities })`, which attaches it to its engine; the
 * packages' stores take its `getDataSource`:
 *
 * ```js
 * export const legacy = legacyEntities([...blogEntities, ...mediaEntities]);
 * database({ file: 'storage/app.sqlite', legacyEntities: legacy });
 * createDatabaseBlogRepository({ getDataSource: legacy.getDataSource });
 * ```
 *
 * It serves exactly the tables below; an application model extends
 * `ApplicationRecord` of `@jsails/database`. The entry leaves with the
 * package's port, and the bridge with the last one.
 */

import { getMetadataArgsStorage } from 'typeorm';

import type { JsailsDataSource } from '../data-source.js';
import { LegacyDataSource } from './legacy-data-source.js';
import { LegacyErrors } from './legacy-errors.js';
import type { LegacyHost } from './legacy-host.js';

/** The tables of the first-party entities that are not on the data layer yet. */
const LEGACY_TABLES: ReadonlySet<string> = new Set([
  'jsails_blog_content_post',
  'jsails_blog_content_page',
  'jsails_blog_content_category',
  'jsails_blog_content_tag',
  'jsails_blog_content_setting',
  'jsails_blog_content_menu',
  'jsails_blog_content_revision',
  'jsails_media_asset',
  'jsails_notifications',
  'jsails_failed_job',
  'jsails_attachment',
]);

/**
 * A set of legacy entities and, while attached, the data source they are read
 * and written through.
 *
 * @public
 */
export interface LegacyEntities {
  readonly entities: readonly Function[];
  /**
   * The data source of the set, on the engine it is attached to: initialized,
   * which connects to nothing.
   *
   * @throws `legacy_entities.not_attached`.
   */
  readonly getDataSource: () => JsailsDataSource;
  /**
   * Attach the set to `host` and initialize its data source; the result
   * detaches it and closes the data source. The host's engine opens with the
   * first statement, not here.
   *
   * @throws `legacy_entities.already_attached`.
   */
  attach(host: LegacyHost): Promise<() => Promise<void>>;
}

/** The table an entity class declares, or `undefined` for a class that declares none. */
export function legacyTableOf(entity: Function): string | undefined {
  const table = getMetadataArgsStorage().tables.find(({ target }) => target === entity);
  return table?.name;
}

/** Check that `entities` are legacy entity classes, and drop duplicates. */
export function checkLegacyEntities(entities: unknown): readonly Function[] {
  if (!Array.isArray(entities)) throw new LegacyErrors.Error('invalid_entities');
  for (const entity of entities as unknown[]) {
    if (typeof entity !== 'function') throw new LegacyErrors.Error('invalid_entities');
    const table = legacyTableOf(entity);
    if (table === undefined) throw new LegacyErrors.Error('invalid_entities');
    if (!LEGACY_TABLES.has(table)) {
      throw new LegacyErrors.Error('table_not_allowed', { table });
    }
  }
  return Object.freeze([...new Set(entities as Function[])]);
}

/**
 * Declare the legacy entities an application uses.
 *
 * @throws `legacy_entities.invalid_entities`,
 *   `legacy_entities.table_not_allowed`.
 *
 * @public
 */
export function legacyEntities(entities: readonly Function[]): LegacyEntities {
  const checked = checkLegacyEntities(entities);
  let attached: LegacyDataSource | undefined;
  return Object.freeze({
    entities: checked,
    getDataSource(): JsailsDataSource {
      if (attached?.isInitialized !== true) throw new LegacyErrors.Error('not_attached');
      return attached;
    },
    async attach(host: LegacyHost): Promise<() => Promise<void>> {
      if (attached !== undefined) throw new LegacyErrors.Error('already_attached');
      const dataSource = new LegacyDataSource(host, checked);
      attached = dataSource;
      try {
        await dataSource.initialize();
      } catch (error) {
        attached = undefined;
        throw error;
      }
      return async () => {
        if (attached !== dataSource) return;
        attached = undefined;
        if (dataSource.isInitialized) await dataSource.destroy();
      };
    },
  });
}
