/**
 * Audit findings "JsailsFailedJob declares `type: 'datetime'`, which
 * TypeORM rejects on the documented postgres driver" (first raised with the
 * plugin state entity, since deleted with the old installer), widened by the
 * critic to every framework and package entity: nothing built the metadata of
 * every entity on every driver, so the break shipped. Each entity list below
 * gets its tables created on the run's driver through the legacy entity
 * bridge, which is how an application uses them; a guard keeps the lists
 * complete against the source tree. Each list leaves as its package moves
 * onto ModelSpec. `@jsails/blog` depends on this package, so its own suite
 * holds its entities to the same rule
 * (packages/blog/test/persistence/legacy-tables.database.test.ts).
 */

import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import { executeSchemaPlan, reconcileDataSource } from 'jsails';
import { activeStorageEntities, legacyEntities } from 'jsails/database';
import { failedJobEntities } from 'jsails/jobs';
import { mediaEntities } from '@jsails/media';
import { notificationEntities } from '@jsails/notifications/database';

import { dataSourceHost } from '../../src/legacy/data-source-host.js';
import { createTestDataSource, matrixTestDatabase } from '../../src/testing/index.js';

const ENTITY_LISTS: readonly (readonly [string, readonly Function[]])[] = [
  ['jsails/database active storage', activeStorageEntities],
  ['jsails/jobs failed jobs', failedJobEntities],
  ['@jsails/media', mediaEntities],
  ['@jsails/notifications/database', notificationEntities],
];

const repoRoot = fileURLToPath(new URL('../../../../../', import.meta.url));

/** Every `.ts` file under `dir`. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
    .map((entry) => join(entry.parentPath, entry.name));
}

/** The class names of every `@Entity(...)`-decorated class in core and the packages but blog. */
function declaredEntityClasses(): string[] {
  const packagesDir = join(repoRoot, 'packages');
  const sourceDirs = [
    join(repoRoot, 'core', 'src'),
    ...readdirSync(packagesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name !== 'blog')
      .map((entry) => join(packagesDir, entry.name, 'src'))
      .filter((dir) => existsSync(dir)),
  ];
  const names: string[] = [];
  for (const file of sourceDirs.flatMap((dir) => sourceFiles(dir))) {
    const text = readFileSync(file, 'utf8');
    for (const match of text.matchAll(/^@Entity\(.*?^export\s+class\s+(\w+)/gms)) {
      names.push(match[1] as string);
    }
  }
  return names.sort();
}

describe('framework and package entities', () => {
  it('the lists below cover every @Entity class in core and the packages', () => {
    const covered = ENTITY_LISTS.flatMap(([, entities]) => entities.map((entity) => entity.name));
    assert.deepEqual([...covered].sort(), declaredEntityClasses());
  });

  for (const [label, entities] of ENTITY_LISTS) {
    it(`${label}: tables are created on this driver`, async (t) => {
      const host = await createTestDataSource([], { database: matrixTestDatabase() });
      t.after(() => host.close());
      const legacy = legacyEntities(entities);
      await legacy.attach(dataSourceHost(host));
      const dataSource = legacy.getDataSource();
      const expected = entities.map((entity) => dataSource.getMetadata(entity).tableName);
      const liveSchema = () => dataSource.getLiveSchema({ onlyTables: expected });
      const plan = await reconcileDataSource({
        getModelSchema: () => dataSource.getModelSchema(),
        getLiveSchema: liveSchema,
      });
      await executeSchemaPlan(dataSource, plan.operations);

      const live = await liveSchema();
      for (const table of expected) {
        assert.ok(
          live.tables.some((candidate) => candidate.name === table),
          `table ${table} was not created`,
        );
      }
    });
  }
});
