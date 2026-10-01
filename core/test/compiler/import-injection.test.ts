/**
 * Tests for import injection: which names are imported, from where and in which
 * order, where the imports go, and that nothing the table offers is left free.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

import { build } from 'rolldown';
import { parseSync } from 'rolldown/utils';

import {
  InjectionErrors,
  compareProviders,
  injectImportsWithMap,
  relativeSpecifier,
  type InjectionOptions,
} from '../../src/compiler/import-injection.js';
import { collectUnmatchedIdentifiers } from '../../src/compiler/scope-walker.js';
import { createSymbolTable, type SymbolEntry } from '../../src/compiler/symbol-table.js';
import { tempDir } from '../../src/testing/index.js';

const entry = (name: string, source: SymbolEntry['source'], sides: SymbolEntry['sides'] = 'both') =>
  ({ name, sides, source, type: false }) satisfies SymbolEntry;

const TABLE = createSymbolTable([
  entry('useState', { package: 'preact/hooks' }),
  entry('useRef', { package: 'preact/hooks' }),
  entry('defineJob', { package: 'jsails/jobs' }, 'server'),
  entry('formatDate', { path: 'shared/format-date.ts' }),
  entry('UiCard', { path: 'ui/card.tsx' }),
  entry('Author', { path: 'models/author.ts' }, 'server'),
]);

const options = (overrides: Partial<InjectionOptions> = {}): InjectionOptions => ({
  file: 'app/a.js',
  table: TABLE,
  side: 'server',
  specifierOf: (path) => relativeSpecifier('app/a.js', path.replace(/\.tsx?$/, '.js')),
  ...overrides,
});

const inject = (code: string, overrides: Partial<InjectionOptions> = {}): string | undefined =>
  injectImportsWithMap(code, options(overrides))?.code;

/** The symbols of the table `code` still leaves free on `side`. */
function freeSymbols(code: string, side: 'server' | 'client'): readonly string[] {
  const { program } = parseSync('m.js', code, { sourceType: 'module' });
  return [...collectUnmatchedIdentifiers(program)].filter(
    (name) => TABLE.lookup(name, side) !== undefined,
  );
}

describe('injectImportsWithMap', () => {
  it('imports what is free, packages first, one line per provider', () => {
    assert.equal(
      inject('useRef(UiCard, formatDate, useState, defineJob);\n'),
      [
        "import { defineJob } from 'jsails/jobs';",
        "import { useRef, useState } from 'preact/hooks';",
        "import { formatDate } from '../shared/format-date.js';",
        "import { UiCard } from '../ui/card.js';",
        'useRef(UiCard, formatDate, useState, defineJob);\n',
      ].join('\n'),
    );
  });

  it('imports a name on the left of a logical operator', () => {
    for (const code of ['formatDate && 1;', 'formatDate || 1;', 'formatDate ?? 1;']) {
      assert.equal(inject(code), `import { formatDate } from '../shared/format-date.js';\n${code}`);
    }
  });

  it('imports nothing that is bound, a property, or offered on the other side only', () => {
    assert.equal(
      inject("import { useState } from 'x'; useState(); o.useRef; ({ UiCard: 1 });"),
      undefined,
    );
    assert.equal(inject('function f(formatDate) { return formatDate; }'), undefined);
    assert.equal(inject('defineJob();', { side: 'client' }), undefined);
    assert.equal(inject('globalThis.useState;'), undefined);
  });

  it('goes below a hashbang and the directive prologue', () => {
    const line = "import { useState } from 'preact/hooks';\n";
    assert.equal(
      inject('#!/usr/bin/env node\nuseState();'),
      `#!/usr/bin/env node\n${line}useState();`,
    );
    assert.equal(
      inject("// note\n'use server';\n'use strict'; // why\nuseState();"),
      `// note\n'use server';\n'use strict'; // why\n${line}useState();`,
    );
    assert.equal(inject("'use server'; useState();"), `'use server';\n${line} useState();`);
  });

  it('orders providers the same way whichever module imports them', () => {
    const sorted = [...TABLE.entries].sort(compareProviders).map((item) => item.name);
    assert.deepEqual(sorted, ['defineJob', 'useRef', 'useState', 'Author', 'formatDate', 'UiCard']);
  });

  it('refuses a module that does not parse, naming only the file', () => {
    assert.throws(
      () => inject('const secret = ;'),
      (error) =>
        InjectionErrors.is(error, 'unparseable') &&
        String(error).includes('app/a.js') &&
        !String(error).includes('secret'),
    );
  });

  it('maps an injected module to its source', () => {
    const result = injectImportsWithMap('let a;\nuseState(a);\n', options());
    assert.ok(result);
    assert.deepEqual(result.injected, [{ name: 'useState', from: 'preact/hooks' }]);
    assert.deepEqual(result.map.sources, ['app/a.js']);
    assert.equal(result.map.mappings.startsWith(';'), true, 'the injected line maps to nothing');
  });
});

describe('a .jsails component', () => {
  it('is imported as the default export of its module', () => {
    const table = createSymbolTable([
      {
        name: 'TagBadge',
        sides: 'both',
        source: { path: 'ui/tag-badge.jsails' },
        type: false,
        export: 'default',
      },
      entry('formatDate', { path: 'shared/format-date.ts' }),
    ]);
    const result = injectImportsWithMap('export const x = [TagBadge, formatDate];\n', {
      file: 'pages/index.tsx',
      table,
      side: 'client',
      specifierOf: (path) => relativeSpecifier('pages/index.tsx', path),
    });
    assert.ok(result !== null);
    assert.match(
      result.code,
      /^import \{ default as TagBadge \} from '\.\.\/ui\/tag-badge\.jsails';$/m,
    );
    assert.match(result.code, /^import \{ formatDate \} from '\.\.\/shared\/format-date\.ts';$/m);
  });
});

describe('what is left after injection', () => {
  it('is no symbol of the module, on the side it is injected for', () => {
    const source = 'export const view = () => useState(formatDate, UiCard);\n';
    for (const side of ['server', 'client'] as const) {
      const code = inject(side === 'server' ? `${source}defineJob(Author);\n` : source, { side });
      assert.ok(code !== undefined);
      assert.deepEqual(freeSymbols(code, side), [], side);
    }
  });
});

describe('the names the framework offers', () => {
  it('bundle only the helper a module names, not what its siblings depend on', async (t) => {
    const dir = tempDir(t);
    const table = createSymbolTable([
      entry('Arr', { package: 'jsails/support' }),
      entry('Time', { package: 'jsails/support' }),
    ]);
    const support = fileURLToPath(new URL('../../src/support/index.js', import.meta.url));
    const bundled = async (source: string): Promise<readonly string[]> => {
      const code = inject(source, { table, side: 'client' });
      assert.ok(code !== undefined);
      const { output } = await build({
        cwd: dir,
        input: 'virtual:entry',
        write: false,
        platform: 'browser',
        resolve: { alias: { 'jsails/support': support } },
        plugins: [
          {
            name: 'entry',
            resolveId: (id) => (id === 'virtual:entry' ? id : undefined),
            load: (id) => (id === 'virtual:entry' ? code : undefined),
          },
        ],
        logLevel: 'silent',
      });
      return output.flatMap((chunk) =>
        chunk.type === 'chunk'
          ? Object.entries(chunk.modules)
              .filter(([, module]) => module.code !== null && module.code !== '')
              .map(([id]) => id)
          : [],
      );
    };
    const usesDateFns = (ids: readonly string[]): boolean =>
      ids.some((id) => /[\\/]date-fns[\\/]/.test(id));
    assert.equal(usesDateFns(await bundled('globalThis.used = Time;')), true, 'the control');
    assert.equal(usesDateFns(await bundled('globalThis.used = Arr;')), false);
  });
});
