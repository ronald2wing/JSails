/**
 * What the shipped guides say about package tables, held to the code: which
 * tables are still TypeORM entities behind `legacyEntities`, where the tenancy
 * tables come from, and that a config sample enabling the tenancy plugin gives
 * it the data source it requires.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';

import { repoRoot } from '../workspaces.mjs';

const read = (path) => readFileSync(join(repoRoot, path), 'utf8');

/** How the guides name each legacy table. */
const NAMES = new Map([
  [/^jsails_blog_content_/u, 'blog'],
  [/^jsails_media_asset$/u, 'media'],
  [/^jsails_notifications$/u, 'notifications'],
  [/^jsails_failed_job$/u, 'failed-job'],
  [/^jsails_attachment$/u, 'attachment'],
]);

/** The names of the tables the legacy bridge accepts. */
function legacyNames() {
  const source = read('core/src/database/legacy/legacy-entities.ts');
  const [, list] = /const LEGACY_TABLES[^=]*= new Set\(\[([^\]]*)\]\)/u.exec(source) ?? [];
  assert.ok(list !== undefined, 'legacy-entities.ts declares LEGACY_TABLES');
  const tables = [...list.matchAll(/'([^']+)'/gu)].map(([, table]) => table);
  assert.ok(tables.length > 0);
  const names = tables.map((table) => {
    const name = [...NAMES].find(([pattern]) => pattern.test(table))?.[1];
    assert.ok(name !== undefined, `${table} has a name in the guides`);
    return name;
  });
  return [...new Set(names)].sort();
}

/** The names listed by the sentence `The <a>, <b> and <c> tables are`, whitespace apart. */
function listedNames(path, sentence) {
  const text = read(path).replace(/\s+/gu, ' ');
  const [, list] = sentence.exec(text) ?? [];
  assert.ok(list !== undefined, `${path} lists the tables behind legacyEntities`);
  return list.split(/, | and /u).sort();
}

describe('the guides and the data layer', () => {
  it('list exactly the tables the legacy bridge accepts', () => {
    const expected = legacyNames();
    assert.deepEqual(
      listedNames(
        'core/AGENTS.md',
        /- The ([a-z, -]+) tables are still TypeORM entities: list them once in `legacyEntities/u,
      ),
      expected,
    );
    assert.deepEqual(
      listedNames(
        'core/CHANGELOG.md',
        /Until they are ported, the ([a-z, -]+) tables are TypeORM entities behind `legacyEntities`/u,
      ),
      expected,
    );
  });

  it('name the models the tenancy tables come from', () => {
    const row = read('core/README.md')
      .split('\n')
      .find((line) => line.startsWith('| **Tenancy** |'));
    assert.ok(row !== undefined);
    assert.match(row, /`tenancyModels`/u);
    assert.doesNotMatch(row, /discovered/u);
  });

  it('enable the tenancy plugin beside the data source it requires', () => {
    const page = read('website/content/docs/tenancy.md');
    const samples = [...page.matchAll(/```(?:js|ts)[^\n]*\n([\s\S]*?)```/gu)]
      .map(([, code]) => code)
      .filter((code) => /\[\s*'@jsails\/tenancy'/u.test(code));
    assert.ok(samples.length > 0);
    for (const code of samples) {
      assert.match(code, /\bdatabase\(|\bfindAccess\b/u);
      assert.match(code, /models: \(\) => |\bfindAccess\b/u);
    }
    const later = /## Enabling tenancy later\n([\s\S]*?)\n## /u.exec(page)?.[1];
    assert.ok(later !== undefined);
    assert.match(later, /`database\(\)`/u);
    assert.match(later, /`tenancyModels`/u);
  });
});
