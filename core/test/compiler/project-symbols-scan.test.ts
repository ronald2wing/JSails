/**
 * Tests for the project symbol scan: which exports of a module are symbols,
 * on which side, and how a barrel's re-exports count.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  AutoloadError,
  autoloadContextOf,
  isAutoloadablePath,
  parseAutoloadExports,
  resolveAutoloadRegistry,
  type AutoloadRegistry,
} from '../../src/compiler/project-symbols-scan.js';

const ROOT = '/app';

/** The registry of `files`, path to source. */
function registryOf(files: Readonly<Record<string, string>>): AutoloadRegistry {
  return resolveAutoloadRegistry(
    Object.entries(files).map(([relative, source]) => {
      const context = autoloadContextOf(relative);
      assert.ok(context !== undefined, relative);
      const absolute = `${ROOT}/${relative}`;
      return {
        absolute,
        relative,
        context,
        autoloadable: isAutoloadablePath(relative, (path) => path in files),
        exports: parseAutoloadExports(source, absolute, relative),
      };
    }),
  );
}

/** Each symbol as `name@path:context`. */
function symbolsOf(files: Readonly<Record<string, string>>): readonly string[] {
  return registryOf(files).entries.flatMap((entry) =>
    entry.symbols.map((symbol) => `${symbol.name}@${entry.relative}:${symbol.context}`),
  );
}

describe('parseAutoloadExports', () => {
  const names = (source: string): readonly string[] =>
    parseAutoloadExports(source, '/app/a.ts', 'a.ts').names;

  it('holds the named value exports only', () => {
    assert.deepEqual(
      names(`
        export const { a, b: [c] } = x;
        export function f() {}
        export class K {}
        export enum E {}
        export type T = 1;
        export interface I {}
        export declare const d: string;
        export { g as h, type U };
        export * as ns from './x.js';
        export default 1;
      `),
      ['a', 'c', 'f', 'K', 'E', 'h', 'ns'],
    );
  });

  it('refuses a module that does not parse, naming only the file', () => {
    assert.throws(
      () => names('export const secret = ;'),
      (error) =>
        error instanceof AutoloadError &&
        error.code === 'unparseable' &&
        !error.message.includes('secret'),
    );
  });
});

describe('resolveAutoloadRegistry', () => {
  it('gives each symbol the side of its directory, in path order', () => {
    assert.deepEqual(
      symbolsOf({
        'services/mailer.ts': 'export const mailer = 1;',
        'app/utils/format.ts': 'export const format = 1;',
        'app/pages/page.ts': 'export const notASymbol = 1;',
        'server/content.ts': 'export const posts = 1;',
        'ui/nested/ui-card.tsx': 'export const UiCard = 1; export const helper = 1;',
      }),
      [
        'format@app/utils/format.ts:app',
        'posts@server/content.ts:server',
        'mailer@services/mailer.ts:server',
        'UiCard@ui/nested/ui-card.tsx:app',
      ],
    );
  });

  it('does not project the parts of a .jsails component', () => {
    assert.deepEqual(
      symbolsOf({
        'ui/card/card.jsails': '',
        'ui/card/card.ts': 'export const CardPart = 1;',
      }),
      [],
    );
  });

  it('expands export * within the set', () => {
    assert.deepEqual(
      symbolsOf({
        'app/utils/index.ts': "export * from '../lib/deep.js';",
        'app/lib/deep.ts': 'export const deep = 1;',
      }),
      ['deep@app/utils/index.ts:app'],
    );
    assert.deepEqual(
      symbolsOf({
        'app/utils/a.ts': "export * from './b.js'; export const a = 1;",
        'app/utils/b.ts': "export * from './a.js'; export const b = 1;",
      }),
      ['a@app/utils/a.ts:app', 'b@app/utils/b.ts:app'],
    );
  });

  it('counts a symbol a barrel forwards once, at its origin', () => {
    assert.deepEqual(
      symbolsOf({
        'app/utils/index.ts':
          "export * from './a.js'; export { b } from './b.js'; export { b as renamed } from './b.js';",
        'app/utils/a.ts': 'export const a = 1;',
        'app/utils/b.ts': 'export const b = 1;',
      }),
      ['a@app/utils/a.ts:app', 'b@app/utils/b.ts:app', 'renamed@app/utils/index.ts:app'],
    );
  });

  it('is frozen', () => {
    const registry = registryOf({ 'app/utils/a.ts': 'export const a = 1;' });
    assert.ok(Object.isFrozen(registry) && Object.isFrozen(registry.entries));
    assert.ok(registry.entries.every((entry) => Object.isFrozen(entry.symbols)));
  });
});
