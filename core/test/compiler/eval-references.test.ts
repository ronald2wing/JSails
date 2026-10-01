/**
 * Tests for readModuleFacts: what a module imports in evaluation order, and
 * which names it reads while it evaluates rather than later.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { readModuleFacts } from '../../src/compiler/eval-references.js';

const reads = (source: string, file = 'a.ts'): readonly string[] =>
  readModuleFacts(source, file).reads.map((read) => (read.called ? `${read.name}()` : read.name));

describe('readModuleFacts reads', () => {
  it('holds what top-level code, initializers and calls read', () => {
    assert.deepEqual(reads('X; const a = Y; f(Z); new C(); tag`${W}`;'), [
      'X',
      'Y',
      'f()',
      'Z',
      'C()',
      'tag()',
      'W',
    ]);
    assert.deepEqual(reads('(X as string).y; g?.(); export default D;'), ['X', 'g()', 'D']);
  });

  it('holds what a class definition reads, not what its instances do', () => {
    assert.deepEqual(
      reads(`
        @Deco
        class A extends Base {
          [Key] = Later;
          static s = Eager;
          static { Block; }
          method(p = Later) { return Later; }
          @Prop(Arg) field = Later;
        }
      `),
      ['Deco()', 'Base', 'Key', 'Eager', 'Block', 'Prop()', 'Arg'],
    );
  });

  it('leaves out function bodies, unless the function is called at once', () => {
    assert.deepEqual(reads('function f() { X; } const g = () => X; const o = { m() { X; } };'), []);
    assert.deepEqual(reads('(() => { X; })(); (function () { Y; })();'), ['X', 'Y']);
  });

  it('follows a function or class a block or function names itself', () => {
    const body = (inner: string): readonly string[] =>
      (readModuleFacts(`function f() { ${inner} }`, 'a.ts').callables.get('f') ?? []).map(
        (read) => read.name,
      );
    assert.deepEqual(body('const g = () => X; return g();'), ['X']);
    assert.deepEqual(body('return g(); function g() { return h(); } function h() { X; }'), ['X']);
    assert.deepEqual(body('class L { v = X; } class M extends L {} new M();'), ['X']);
    assert.deepEqual(body('const g = function () { X; }; g`x`; g();'), ['X']);
    assert.deepEqual(body('const g = (n: number): void => { X; g(n - 1); }; g(1);'), ['X']);
    assert.deepEqual(body('const g = () => X; return g;'), []);
    assert.deepEqual(body('const g = () => X; { const g = () => Y; g(); }'), ['Y']);
    assert.deepEqual(body('const g = () => X; return (g: () => void) => g();'), []);
    assert.deepEqual(body('const g = () => () => X; return g()();'), []);
    assert.deepEqual(reads('{ const g = () => X; g(); }'), ['X']);
  });

  it('takes a `var` of a block for the module binding it is', () => {
    const facts = readModuleFacts('{ var v = () => X; } v(); if (0) for (var w of Y) w;', 'a.ts');
    assert.deepEqual([...facts.free].sort(), ['X', 'Y']);
    assert.deepEqual([...facts.vars].sort(), ['v', 'w']);
    assert.deepEqual(
      facts.callables.get('v')?.map((read) => read.name),
      ['X'],
    );
  });

  it('leaves out types, locals and shadowed names', () => {
    assert.deepEqual(
      reads('let a: X; type T = Y; interface I { z: Z } { const b = 1; b; } const c = 1;'),
      [],
    );
  });

  it('places each read', () => {
    const [read] = readModuleFacts('\n  class A extends Base {}\n', 'a.ts').reads;
    assert.deepEqual([read?.line, read?.column], [2, 19]);
  });
});

describe('readModuleFacts after an await', () => {
  /** What calling `async function f() { body }` reads, a deferred read as `later name`. */
  const called = (body: string): readonly string[] =>
    (readModuleFacts(`async function f() { ${body} }`, 'a.ts').callables.get('f') ?? []).map(
      ({ name, called: call, deferred }) => `${deferred ? 'later ' : ''}${name}${call ? '()' : ''}`,
    );

  it('defers what an async function reads after its first await', () => {
    assert.deepEqual(called('A; await B; C; return D;'), ['A', 'B', 'later C', 'later D']);
    assert.deepEqual(called('const { a = X } = await B; return Y;'), ['B', 'later X', 'later Y']);
    assert.deepEqual(called('return [A, await B, C];'), ['A', 'B', 'later C']);
    assert.deepEqual(called('for await (const x of A) B; C;'), ['A', 'later B', 'later C']);
    assert.deepEqual(called('try { A; await B; } finally { C; } D;'), ['A', 'B', 'C', 'later D']);
    assert.deepEqual(called('if (A) await B; else return C; D;'), ['A', 'B', 'C', 'later D']);
    assert.deepEqual(called('g(); await 0; g(); function g() { X; }'), ['X']);
    assert.deepEqual(called('await 0; g(); function g() { X; }'), ['later X']);
    assert.deepEqual(called('A(await B);'), ['A', 'B', 'later A()']);
  });

  it('counts a read that an await may not come before', () => {
    assert.deepEqual(called('if (A) await B; C;'), ['A', 'B', 'C']);
    assert.deepEqual(called('A && await B; C;'), ['A', 'B', 'C']);
    assert.deepEqual(called('A ? await B : 0; C;'), ['A', 'B', 'C']);
    assert.deepEqual(called('for (const x of A) await B; C;'), ['A', 'B', 'C']);
    assert.deepEqual(called('while (A) { await B; } C;'), ['A', 'B', 'C']);
    assert.deepEqual(called('do { if (A) break; await B; } while (C); D;'), ['A', 'B', 'C', 'D']);
    assert.deepEqual(called('switch (A) { case 1: await B; break; case 2: C; } D;'), [
      'A',
      'B',
      'C',
      'D',
    ]);
    assert.deepEqual(called('try { A(); await B; } catch { C; } D;'), ['A()', 'B', 'C', 'D']);
    assert.deepEqual(called('A?.(await B); C;'), ['A', 'B', 'later A()', 'C']);
    assert.deepEqual(called('let x; x ??= await B; C;'), ['B', 'C']);
  });

  it('does not defer what a function that awaits nothing itself goes on to read', () => {
    assert.deepEqual(
      reads('async function f() { await 0; } f(); X; (async () => { await 0; Y; })(); Z;'),
      ['f()', 'X', 'Y', 'Z'],
    );
    const facts = readModuleFacts('(async () => { await 0; Y; })(); Z;', 'a.ts');
    assert.deepEqual(
      facts.reads.map((read) => read.deferred),
      [true, false],
    );
  });

  it('says whether the module itself awaits', () => {
    const awaits = (source: string): boolean => readModuleFacts(source, 'a.ts').awaits;
    for (const source of [
      'await 0;',
      'const a = f(await b);',
      'for await (const a of b) a;',
      '{ await using a = b; }',
    ]) {
      assert.equal(awaits(source), true, source);
    }
    assert.equal(awaits('async () => { await 0; }; async function f() { await 0; } f();'), false);
    const { reads: after } = readModuleFacts('await 0; X;', 'a.ts');
    assert.deepEqual(
      after.map((read) => read.deferred),
      [false],
    );
  });
});

describe('readModuleFacts callables', () => {
  it('holds what each function and class reads when called', () => {
    const { callables } = readModuleFacts(
      `function f(p = P) { X; }
       const g = () => Y;
       function* gen(q = Q) { Later; }
       class C extends B { field = Z; constructor() { super(); W; } method() { Later; } }`,
      'a.ts',
    );
    const of = (name: string): readonly string[] =>
      (callables.get(name) ?? []).map((read) => read.name);
    assert.deepEqual(of('f'), ['P', 'X']);
    assert.deepEqual(of('g'), ['Y']);
    assert.deepEqual(of('gen'), ['Q']);
    assert.deepEqual(of('C'), ['Z', 'W', 'B']);
  });

  it('says which bindings exist before evaluation', () => {
    const facts = readModuleFacts('function f() {} class C {} var v; let l;', 'a.ts');
    assert.deepEqual([...facts.hoisted], ['f']);
    assert.deepEqual([...facts.vars], ['v']);
  });
});

describe('readModuleFacts modules', () => {
  const SOURCE = `
    import type { T } from './types.js';
    import './effect.js';
    import { used, type U } from './used.js';
    import { unused } from './unused.js';
    import def, * as ns from './ns.js';
    export * from './star.js';
    export { x as y } from './re.js';
    export * as all from './all.js';
    const local = 1;
    export { local as renamed };
    export const direct = 1;
    used(def, ns, free);
  `;

  it('holds the dependencies in order, without the imports TypeScript drops', () => {
    assert.deepEqual(readModuleFacts(SOURCE, 'a.ts').dependencies, [
      './effect.js',
      './used.js',
      './ns.js',
      './star.js',
      './re.js',
      './all.js',
    ]);
    const script = SOURCE.replace('import type { T } from', 'import').replace(', type U', '');
    assert.ok(
      readModuleFacts(script.replace("import './types.js';", ''), 'a.js').dependencies.includes(
        './unused.js',
      ),
    );
  });

  it('holds the bindings of imports and exports', () => {
    const facts = readModuleFacts(SOURCE, 'a.ts');
    assert.deepEqual(facts.imports.get('used'), { specifier: './used.js', imported: 'used' });
    assert.deepEqual(facts.imports.get('def'), { specifier: './ns.js', imported: 'default' });
    assert.deepEqual(facts.imports.get('ns'), { specifier: './ns.js', imported: '*' });
    assert.deepEqual(
      [...facts.exports],
      [
        ['renamed', 'local'],
        ['direct', 'direct'],
      ],
    );
    assert.deepEqual(facts.reexports.get('y'), { specifier: './re.js', imported: 'x' });
    assert.deepEqual(facts.reexports.get('all'), { specifier: './all.js', imported: '*' });
    assert.deepEqual(facts.stars, ['./star.js']);
    assert.deepEqual([...facts.free], ['free']);
  });

  it('refuses a module that does not parse', () => {
    assert.throws(() => readModuleFacts('const = ;', 'a.ts'));
  });
});
