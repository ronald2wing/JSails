/**
 * Tests for the eval-cycle check: the cycles it names, the ones that are fine,
 * and, over generated module graphs, that it reports a graph exactly when
 * importing some module of it first fails.
 */

import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';

import { loadBuildToolkit, type BuildToolkit, type SymbolTable } from 'jsails/build';

import { createInjector } from '../../src/build/transform.js';
import { findEvalCycles, type EvalCycle } from '../../src/symbols/index.js';

const root = mkdtempSync(join(tmpdir(), 'jsails-eval-cycles-'));
let toolkit: BuildToolkit;
before(async () => {
  toolkit = await loadBuildToolkit();
});
after(() => {
  rmSync(root, { recursive: true, force: true });
});

type Sources = Readonly<Record<string, string>>;

/** A table that offers every `export`ed name of `sources`. */
function tableOf(sources: Sources): SymbolTable {
  return toolkit.createSymbolTable(
    Object.entries(sources).flatMap(([path, source]) =>
      [...toolkit.readModuleFacts(source, path).exports.keys()].map((name) => ({
        name,
        sides: 'both' as const,
        source: { path },
        type: false,
      })),
    ),
  );
}

function check(sources: Sources): readonly EvalCycle[] {
  const modules = Object.entries(sources).map(([path, source]) => ({
    path,
    facts: toolkit.readModuleFacts(source, path),
  }));
  return findEvalCycles(modules, {
    table: tableOf(sources),
    resolve: (_path, specifier) => {
      const file = specifier.replace('./', '');
      return file in sources ? file : undefined;
    },
    compareProviders: toolkit.compareProviders,
  });
}

const named = (cycles: readonly EvalCycle[]): readonly string[] =>
  cycles.map(
    (cycle) => `${cycle.file}:${cycle.line}:${cycle.column} ${cycle.name} ${cycle.provider}`,
  );

describe('findEvalCycles', () => {
  it('reports a base class read across an injected cycle, in the module that reads it', () => {
    assert.deepEqual(
      named(
        check({
          'a.js': 'export class A extends B {}',
          'b.js': 'export class B { make() { return new A(); } }',
        }),
      ),
      ['a.js:1:24 B b.js'],
    );
  });

  it('follows the functions and classes evaluation calls', () => {
    assert.deepEqual(
      named(
        check({
          'a.js': 'export const a = make();',
          'b.js': 'export function make() { return new Box(); } export class Box { v = k; }',
          'c.js': 'export const k = 1; export const later = () => a;',
        }),
      ),
      ['a.js:1:18 make c.js', 'a.js:1:18 make b.js'].sort(),
    );
  });

  it('reports a binding of the module itself that a called function reads too early', () => {
    assert.deepEqual(
      named(
        check({
          'a.js': 'export const a = read();\nexport const b = 1;',
          'b.js': 'export function read() { return b; }',
        }),
      ),
      ['a.js:1:18 read a.js'],
    );
  });

  it('accepts cycles whose reads come later, and bindings that exist before evaluation', () => {
    assert.deepEqual(
      check({
        'a.js': 'export const a = () => b();',
        'b.js': 'export const b = () => a();',
      }),
      [],
    );
    assert.deepEqual(
      check({
        'a.js': 'export function a() { return 1; } export const used = b;',
        'b.js': 'export var b = 1; export const later = () => a();',
      }),
      [],
    );
    assert.deepEqual(
      check({ 'a.js': 'export class A extends B {}', 'b.js': 'export class B {}' }),
      [],
    );
  });

  it('follows the helpers a called function declares itself', () => {
    for (const helper of ['const mk = () => Dep;', 'function mk() { return new Dep(); }']) {
      assert.deepEqual(
        named(
          check({
            'a.js': 'export const a = repo();',
            'b.js': `export function repo() { ${helper} return mk(); }`,
            'c.js': 'export class Dep {} export const later = () => a;',
          }),
        ),
        ['a.js:1:18 repo c.js'],
      );
    }
  });

  it('accepts what an async function reads after it awaits, unless a module awaits first', () => {
    const load = 'async function load() { await 0; return B; }';
    const provider = 'export const B = 1; export const later = () => p;';
    const a = `export const p = load(); ${load}`;
    assert.deepEqual(check({ 'a.js': a, 'b.js': provider }), []);
    const cycle = ['a.js:1:18 load b.js'];
    assert.deepEqual(
      named(check({ 'a.js': a.replace('await 0; ', ''), 'b.js': provider })),
      cycle,
      'the control',
    );
    assert.deepEqual(
      named(check({ 'a.js': a.replace('load()', 'await load()'), 'b.js': provider })),
      ['a.js:1:24 load b.js'],
    );
    const slow = 'export const s = await 0;';
    assert.deepEqual(
      named(check({ 'a.js': a, 'b.js': `const t = s; ${provider}`, 'c.js': slow })),
      cycle,
      'microtasks run while b waits for c',
    );
    assert.deepEqual(
      check({ 'a.js': a, 'b.js': provider, 'c.js': `const t = B; ${slow}` }),
      [],
      'c is no part of the evaluation',
    );
  });

  it('follows explicit imports and re-exports', () => {
    assert.deepEqual(
      named(
        check({
          'a.js':
            "import { Base } from './index.js'; class A extends Base {} export { A as default };",
          'index.js': "export * from './base.js'; export { default as A } from './a.js';",
          'base.js': "import './index.js'; export class Base {}",
        }),
      ),
      ['a.js:1:52 Base base.js'],
    );
  });
});

/** A small deterministic generator (mulberry32). */
function randomOf(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

/**
 * A random module graph: every module declares a function, an async function, a
 * class, a `var` and a constant, reading other modules' at evaluation time or
 * later, by bare name or by explicit import, in the body itself or in a helper
 * the function declares. A rejected call is counted on `globalThis`.
 */
function generate(seed: number): Sources {
  const random = randomOf(seed);
  const count = 2 + random(3);
  const sources: Record<string, string> = {};
  for (let index = 0; index < count; index += 1) {
    const imports = new Set<string>();
    const name = (kind: string, module = (index + 1 + random(count - 1)) % count): string => {
      const symbol = `${kind}${module}`;
      if (random(3) === 0) imports.add(`import { ${symbol} } from './m${module}.js';`);
      return symbol;
    };
    // A call goes to a later module only, so evaluation never recurses.
    const call = (text: (module: number) => string): string =>
      index + 1 < count ? text(index + 1 + random(count - index - 1)) : '0';
    const value = (): string => {
      const choices = [
        () => name('fun'),
        () => call((module) => `${name('fun', module)}()`),
        () => name('con'),
        () => name('Cls'),
        () => call((module) => `new ${name('Cls', module)}()`),
        () => `() => ${name('con')}`,
        () => name('vari'),
        () => `(() => ${name('con')})()`,
        () => call((module) => `${name('later', module)}().catch(rejected)`),
        () => `(async () => { await 0; return ${name('con')}; })().catch(rejected)`,
      ];
      return choices[random(choices.length * 3)]?.() ?? '0';
    };
    const helped = (): string =>
      [
        () => `return [${value()}, ${value()}].length;`,
        () => `const help = () => ${value()}; return [help(), ${value()}].length;`,
        () => `function help() { return ${value()}; } help(); return 0;`,
        () => `class Help { field = ${value()}; } return new Help();`,
        () =>
          `const help = () => { const inner = () => ${name('con')}; return inner(); }; return help();`,
      ][random(5)]?.() ?? '';
    const body = [
      'function rejected(error) { globalThis.evalRejections.push(error); }',
      `export function fun${index}() { ${helped()} }`,
      `export async function later${index}() { ${random(2) === 0 ? `${value()};` : ''} await 0; ${helped()} }`,
      `export class Cls${index} ${
        random(8) === 0
          ? call((module) => `extends ${name('Cls', module)} `).replace(/^0$/, '')
          : ''
      }{ ${random(3) === 0 ? 'static ' : ''}field = ${value()}; method() { return ${value()}; } }`,
      `export var vari${index} = ${value()};`,
      `export const con${index} = ${value()};`,
    ];
    sources[`m${index}.js`] = [...imports, ...body, ''].join('\n');
  }
  return sources;
}

/** Whether importing some module of `sources` first, in a fresh copy of the graph, fails. */
async function someEntryFails(sources: Sources, name: string): Promise<boolean> {
  const injected = join(root, name, 'dist');
  mkdirSync(injected, { recursive: true });
  const inject = await createInjector(tableOf(sources));
  for (const [path, source] of Object.entries(sources)) {
    writeFileSync(join(injected, path), inject(source, path, 'server')?.code ?? source);
  }
  for (const path of Object.keys(sources)) {
    const copy = join(root, name, `from-${path}`);
    cpSync(injected, copy, { recursive: true });
    const errors: unknown[] = [];
    Object.assign(globalThis, { evalRejections: errors });
    try {
      await import(pathToFileURL(join(copy, path)).href);
    } catch (error) {
      errors.push(error);
    }
    // What the generated async functions await settles before the next task.
    await new Promise((resolve) => setImmediate(resolve));
    Reflect.deleteProperty(globalThis, 'evalRejections');
    for (const error of errors) assert.ok(error instanceof ReferenceError, String(error));
    if (errors.length > 0) return true;
  }
  return false;
}

/** How many generated graphs the check is compared over. */
const GRAPHS = 120;

describe('the eval-cycle check over random graphs', () => {
  it('reports a graph exactly when importing some module first fails', async () => {
    const seen = { reported: 0, accepted: 0 };
    for (let seed = 1; seed <= GRAPHS; seed += 1) {
      const sources = generate(seed);
      const cycles = check(sources);
      const fails = await someEntryFails(sources, `g${seed}`);
      assert.equal(
        cycles.length > 0,
        fails,
        `seed ${seed}: ${named(cycles).join('; ')}\n${Object.entries(sources)
          .map(([path, source]) => `// ${path}\n${source}`)
          .join('\n')}`,
      );
      seen[fails ? 'reported' : 'accepted'] += 1;
    }
    assert.ok(seen.reported > GRAPHS / 10 && seen.accepted > GRAPHS / 10, JSON.stringify(seen));
  });

  it('reports every graph that fails also when modules await at their top level', async () => {
    let failing = 0;
    for (let seed = 1; seed <= GRAPHS; seed += 1) {
      const random = randomOf(-seed);
      const sources = Object.fromEntries(
        Object.entries(generate(seed)).map(([path, source]) => {
          const lines = source.split('\n');
          if (random(3) === 0) lines.splice(random(lines.length), 0, 'await 0;');
          return [path, lines.join('\n')];
        }),
      );
      if (!(await someEntryFails(sources, `a${seed}`))) continue;
      failing += 1;
      assert.notDeepEqual(
        named(check(sources)),
        [],
        `seed ${seed}:\n${Object.entries(sources)
          .map(([path, source]) => `// ${path}\n${source}`)
          .join('\n')}`,
      );
    }
    assert.ok(failing > GRAPHS / 10, String(failing));
  });
});
