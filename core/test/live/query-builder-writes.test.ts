/**
 * Grep guard for query-builder writes in core source.
 *
 * A TypeORM `QueryBuilder.insert`/`update`/`delete`/`softDelete` carries no
 * loaded row, so the live capture can only report it as an `invalidate`, which
 * makes every subscriber of the table reload; with listeners off, TypeORM
 * announces nothing and live subscribers never hear of it. Core keeps to the
 * Active Record path, whose writes are reported by key.
 *
 * The guard is syntactic, not semantic — it matches the obvious spelling (a
 * `createQueryBuilder(...)` chain reaching a write terminal within a short
 * span). A query-builder write hidden behind a farther assignment still eludes
 * it. The allowlist below names the only core
 * sources allowed a query-builder write, each with its reason; every other
 * file must keep to the Active Record path.
 */

import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

/** Compiled core source root, reachable from the compiled test bundle. */
const SRC_ROOT = fileURLToPath(new URL('../../src/', import.meta.url));

/**
 * Compiled files allowed a query-builder write, as absolute paths (the scan
 * compares absolute compiled paths, so a relative entry would never match).
 */
const ALLOWLIST: readonly string[] = [
  // Framework bookkeeping UPDATE with listeners off (counter cache / touch).
  // Every counted write would otherwise reload the parent's subscribers.
  join(SRC_ROOT, 'database', 'counter-cache.js'),
];

/**
 * A `createQueryBuilder(...)` chain reaching a write terminal `.insert(`/
 * `.update(`/`.delete(`/`.softDelete(` within a bounded span. The bound covers
 * the usual `.from`/`.into`/`.set`/`.values` interleave but not a longer
 * reassignment, by design.
 */
const WRITE_CHAIN =
  /createQueryBuilder\s*\([\s\S]{0,300}?\.(?:insert|update|delete|softDelete)\s*\(/;

/** Recursively collect every compiled `.js` source file under a directory. */
async function collectJs(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const path = join(dir, entry.name);
    // Skip TypeORM's own emitted declaration maps; only `.js` (not `.js.map`) counts.
    if (entry.isDirectory()) {
      files.push(...(await collectJs(path)));
    } else if (entry.name.endsWith('.js')) {
      files.push(path);
    }
  }
  return files;
}

describe('query-builder writes are absent from core source', () => {
  it('no createQueryBuilder chain performs insert/update/delete/softDelete', async () => {
    const files = await collectJs(SRC_ROOT);
    assert.ok(files.length > 0, 'expected compiled core source files to scan');

    const offenders: string[] = [];
    for (const file of files) {
      if (ALLOWLIST.includes(file)) {
        continue;
      }
      const source = await readFile(file, 'utf8');
      if (WRITE_CHAIN.test(source)) {
        offenders.push(file);
      }
    }

    assert.deepEqual(
      offenders,
      [],
      'a query-builder write reaches live subscribers as a reload at best; use the Active Record path or the allowlist',
    );
  });

  it('allowlists only compiled files that still exist', async () => {
    const files = await collectJs(SRC_ROOT);
    for (const entry of ALLOWLIST)
      assert.ok(files.includes(entry), `stale allowlist entry ${entry}`);
  });
});
