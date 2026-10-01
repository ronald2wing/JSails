/**
 * The framework adds no key to `globalThis`: a fresh process that imports the
 * browser entry without a DOM, and one that assembles and serves an app, end
 * with the globals they started with.
 */

import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import { promisify } from 'node:util';

const root = mkdtempSync(join(tmpdir(), 'jsails-global-keys-'));
after(() => {
  rmSync(root, { recursive: true, force: true });
});

const source = (path: string): string => new URL(`../../src/${path}`, import.meta.url).href;

/** The globals `body` adds in a fresh process, after the dependencies that add their own. */
async function addedBy(body: string): Promise<unknown> {
  // zod and TypeORM (tslib, its metadata storage) define globals of their own.
  const script = `
    await import('zod');
    (await import('typeorm')).getMetadataArgsStorage();
    const before = new Set(Object.getOwnPropertyNames(globalThis));
    ${body}
    const added = Object.getOwnPropertyNames(globalThis).filter((name) => !before.has(name));
    console.log(JSON.stringify(added));
  `;
  const { stdout } = await promisify(execFile)(
    process.execPath,
    ['--input-type=module', '--eval', script],
    { env: { ...process.env, JSAILS_ENV: 'test', NODE_ENV: 'test' } },
  );
  return JSON.parse(stdout.trim().split('\n').at(-1) ?? '');
}

describe('globalThis', () => {
  it('gains nothing from the browser entry', async () => {
    assert.deepEqual(
      await addedBy(`await import(${JSON.stringify(source('client/index.js'))});`),
      [],
    );
  });

  it('gains nothing from assembling and serving an app', async () => {
    const rootDir = mkdtempSync(join(root, 'app-'));
    assert.deepEqual(
      await addedBy(`
        const { createTestApp } = await import(${JSON.stringify(source('testing/index.js'))});
        const app = await createTestApp({
          config: { rootDir: ${JSON.stringify(rootDir)}, port: 0, i18n: { catalogs: { en: {} } } },
        });
        await app.request('/missing');
        await app.close();
      `),
      [],
    );
  });
});
