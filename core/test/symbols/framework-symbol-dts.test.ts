/**
 * Tests for `generateFrameworkSymbolsDts`: the ambient declaration file for
 * framework symbols.
 */

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

import { generateFrameworkSymbolsDts } from '../../src/compiler/framework-symbol-dts.js';
import type { FrameworkSymbol } from '../../src/symbols/framework-symbols.js';
import { deriveFrameworkSymbols } from '../../src/symbols/framework-symbol-catalog-scan.js';

const ALL = { mode: 'all' } as const;

/** The repo root, so the scan reads the framework's own `src/` barrels. */
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
const tscPath = join(repoRoot, '..', 'node_modules', '@typescript', 'native', 'bin', 'tsc');

describe('generateFrameworkSymbolsDts', () => {
  it('emits a script, so every declaration is global', () => {
    const dts = generateFrameworkSymbolsDts({
      globals: deriveFrameworkSymbols({ rootDir: repoRoot, declaration: ALL }),
    });
    // A top-level `import`/`export` would make this a module and the
    // declarations module-scoped, not global.
    assert.doesNotMatch(dts, /^import /m);
    assert.doesNotMatch(dts, /^export /m);
  });

  it('declares z as a value namespace so z.infer type-checks', () => {
    const dir = mkdtempSync(join(repoRoot, '.tmp-z-dts-'));
    try {
      writeFileSync(
        join(dir, 'framework-symbols.d.ts'),
        generateFrameworkSymbolsDts({
          globals: [{ name: 'z', specifier: 'jsails/zod', target: 'server' }],
        }),
      );
      writeFileSync(
        join(dir, 'use.ts'),
        `const schema = z.object({ name: z.string() });
type User = z.infer<typeof schema>;
const user: User = { name: 'Ada' };
void user;
`,
      );
      const result = spawnSync(
        process.execPath,
        [
          tscPath,
          '--ignoreConfig',
          '--noEmit',
          '--strict',
          '--target',
          'ES2022',
          '--module',
          'NodeNext',
          '--moduleResolution',
          'NodeNext',
          'framework-symbols.d.ts',
          'use.ts',
        ],
        { cwd: dir, encoding: 'utf8' },
      );
      assert.equal(result.status, 0, result.stderr);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('declares every catalog name that wins its bare slot', () => {
    const catalog = deriveFrameworkSymbols({ rootDir: repoRoot, declaration: ALL });
    const dts = generateFrameworkSymbolsDts({ globals: catalog });
    // A name that collides is declared once (first-in-order bare winner) plus a
    // namespace object; a unique name is declared once. So every distinct name
    // appears as a value declaration.
    const names = new Set(catalog.map((entry) => entry.name));
    for (const name of names) {
      assert.match(
        dts,
        new RegExp(`declare const ${name}: `),
        `missing value declaration for ${name}`,
      );
    }
    // Type side rides the value side: `declare type NAME = import(spec).NAME`.
    for (const { name, specifier } of catalog) {
      const escaped = specifier.replace(/[/]/g, '\\/');
      assert.match(
        dts,
        new RegExp(`import\\('${escaped}'\\)\\.${name};`),
        `missing import reference for ${name} from ${specifier}`,
      );
    }
  });

  it('is deterministic', () => {
    const globals = deriveFrameworkSymbols({ rootDir: repoRoot, declaration: ALL });
    assert.equal(
      generateFrameworkSymbolsDts({ globals }),
      generateFrameworkSymbolsDts({ globals }),
    );
  });

  it('emits no namespace object for a collision-free table', () => {
    const globals: readonly FrameworkSymbol[] = [
      { name: 'alpha', specifier: 'testns/a', target: 'both' },
      { name: 'beta', specifier: 'testns/b', target: 'both' },
    ];
    const dts = generateFrameworkSymbolsDts({ globals });
    // No `declare const NAME: {` object type is emitted — only bare pairs.
    assert.doesNotMatch(dts, /declare const [A-Za-z_$][\w$]*: \{/);
  });

  it('emits a real namespace object type on collision, never a dotted key', () => {
    const globals: readonly FrameworkSymbol[] = [
      { name: 'sharedThing', specifier: 'testns/first', target: 'both' },
      { name: 'sharedThing', specifier: 'testns/second', target: 'both' },
    ];
    const dts = generateFrameworkSymbolsDts({ globals });

    // Bare split pair only for the first-in-order entry (the runtime bare-slot
    // winner). The second entry's bare pair must not be declared.
    assert.match(dts, /declare const sharedThing: typeof import\('testns\/first'\)\.sharedThing;/);
    assert.match(dts, /declare type sharedThing = import\('testns\/first'\)\.sharedThing;/);
    assert.doesNotMatch(
      dts,
      /declare const sharedThing: typeof import\('testns\/second'\)\.sharedThing;/,
    );

    // Real namespace object types, reachable as `first.sharedThing` /
    // `second.sharedThing` — a real object type, not a dotted property name.
    assert.match(
      dts,
      /declare const first: \{\n  sharedThing: typeof import\('testns\/first'\)\.sharedThing;\n\};/,
    );
    assert.match(
      dts,
      /declare const second: \{\n  sharedThing: typeof import\('testns\/second'\)\.sharedThing;\n\};/,
    );
    assert.doesNotMatch(dts, /first\.sharedThing/);
    assert.doesNotMatch(dts, /second\.sharedThing/);
  });

  it('is deterministic under collision', () => {
    const globals: readonly FrameworkSymbol[] = [
      { name: 'sharedThing', specifier: 'testns/first', target: 'both' },
      { name: 'sharedThing', specifier: 'testns/second', target: 'both' },
    ];
    assert.equal(
      generateFrameworkSymbolsDts({ globals }),
      generateFrameworkSymbolsDts({ globals }),
    );
  });
});
