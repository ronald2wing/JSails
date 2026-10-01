/**
 * Critic prediction "removing a plugin from `plugins.use` turns its tables
 * into drops, and a single `--allow-destructive` meant for one column also
 * authorises them", and the audit finding "db:push destructive gate is
 * all-or-nothing and one stray table blocks every safe change".
 *
 * The legacy phase plans only the tables of the entities it is given, so the
 * table of a removed plugin is never named by a plan; the data layer's schema
 * core records each table's owner and approves operations one by one. DAT-11
 * plans an orphaned plugin's tables as an explicit owner-scoped action.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { describe, it, type TestContext } from 'node:test';

import { runDbPush, type DbPushCommandOptions } from '../../../src/cli/commands/db.js';

const PLUGIN_TABLE = 'jsails_notifications';

interface Fixture {
  readonly configPath: string;
  readonly withPlugin: string;
  readonly withoutPlugin: string;
  readonly dbPath: string;
}

/**
 * A SQLite app whose database config holds the media entity, with two
 * app configs: one enabling the plugin that owns {@link PLUGIN_TABLE}, one
 * with it removed. It lies inside the build, so packages resolve.
 */
function writeFixture(t: TestContext): Fixture {
  const dir = mkdtempSync(join(fileURLToPath(new URL('..', import.meta.url)), 'plugin-removal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = (name: string, content: string): string => {
    const path = join(dir, name);
    writeFileSync(path, content);
    return path;
  };
  const dbPath = join(dir, 'app_test.sqlite');
  return {
    dbPath,
    configPath: file(
      'jsails.database.mjs',
      `import { mediaEntities } from '@jsails/media';
import { defineSchemaConfig } from '@jsails/database/schema';
import { legacyEntities } from 'jsails/database';
export default defineSchemaConfig({
  database: { file: ${JSON.stringify(dbPath)} },
  legacyEntities: legacyEntities(mediaEntities),
});
`,
    ),
    withPlugin: file(
      'with-plugin.app.mjs',
      `import { notificationEntities } from '@jsails/notifications/database';
const plugin = { name: 'owner', schema: { entities: notificationEntities }, setup() {} };
export default { extensions: [plugin] };
`,
    ),
    withoutPlugin: file('without-plugin.app.mjs', 'export default { plugins: { use: [] } };\n'),
  };
}

function push(fixture: Fixture, options: Partial<DbPushCommandOptions>): Promise<number> {
  return runDbPush(
    fixture.configPath,
    {
      approve: [],
      approveAll: false,
      release: false,
      strict: false,
      json: false,
      allowDestructive: false,
      ...options,
    },
    { JSAILS_ENV: 'development', NODE_ENV: 'development' },
  );
}

function liveTables(dbPath: string): unknown[] {
  const db = new DatabaseSync(dbPath);
  try {
    return db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((row) => row['name']);
  } finally {
    db.close();
  }
}

describe('db:push after a plugin is removed from plugins.use', () => {
  it("a push with nothing destructive of the app's own is not blocked", async (t) => {
    const fixture = writeFixture(t);
    assert.equal(await push(fixture, { appConfigPath: fixture.withPlugin }), 0);
    assert.ok(liveTables(fixture.dbPath).includes(PLUGIN_TABLE));
    assert.equal(
      await push(fixture, { appConfigPath: fixture.withoutPlugin }),
      0,
      "the removed plugin's table blocked a push that changes nothing",
    );
  });

  it("--allow-destructive does not drop the removed plugin's table", async (t) => {
    const fixture = writeFixture(t);
    assert.equal(await push(fixture, { appConfigPath: fixture.withPlugin }), 0);
    const code = await push(fixture, {
      appConfigPath: fixture.withoutPlugin,
      allowDestructive: true,
    });
    assert.equal(code, 0);
    assert.ok(
      liveTables(fixture.dbPath).includes(PLUGIN_TABLE),
      "the app's push dropped the removed plugin's table and its data",
    );
  });
});
